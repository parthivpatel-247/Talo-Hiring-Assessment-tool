import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import { migrate, req, adminCookie, panelCookie } from './helpers';
import { clearSsoCache, resetSsoKeyCache, verifySsoIdToken, cleanDomains, type SsoConfig } from '../src/lib/sso';

/** Single sign-on with a company's own provider (src/lib/sso.ts), against a fake provider. */
const ISS = 'https://idp.example.com/tenant-1/v2.0';
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = (o: unknown) => b64u(new TextEncoder().encode(JSON.stringify(o)));
let keys: CryptoKeyPair; let jwk: JsonWebKey;
async function token(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', kid: 'k1' }, signWith = keys.privateKey) {
  const body = `${enc(header)}.${enc(claims)}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signWith, new TextEncoder().encode(body));
  return `${body}.${b64u(sig)}`;
}
const now = () => Math.floor(Date.now() / 1000);
const good = (nonce: string, extra: Record<string, unknown> = {}) => ({ iss: ISS, aud: 'talo-app', sub: 'u-123', email: 'admin@test.local', name: 'Admin', nonce, iat: now(), exp: now() + 300, ...extra });
const CFG: SsoConfig = { label: 'Acme', issuer: ISS, clientId: 'talo-app', clientSecret: 's', domains: ['test.local'], authorizationEndpoint: 'https://idp.example.com/authorize', tokenEndpoint: 'https://idp.example.com/token', jwksUri: 'https://idp.example.com/keys' };
const idp = () => fetchMock.get('https://idp.example.com');
const send = (cookie: string, body: unknown, method = 'PUT'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Single sign-on (OpenID Connect)', () => {
  beforeEach(async () => {
    await migrate(); clearSsoCache(); resetSsoKeyCache();
    keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)) as JsonWebKey, kid: 'k1', use: 'sig' } as JsonWebKey;
    fetchMock.activate(); fetchMock.disableNetConnect();
  });
  afterEach(() => { fetchMock.deactivate(); });

  it('ID tokens are checked completely', async () => {
    idp().intercept({ path: '/keys' }).reply(200, { keys: [jwk] });
    expect(await verifySsoIdToken(CFG, await token(good('n1')), 'n1')).toEqual({ sub: 'u-123', email: 'admin@test.local', name: 'Admin' });
    const fails = async (t: string, nonce = 'n1') => { await expect(verifySsoIdToken(CFG, t, nonce)).rejects.toThrow(); };
    await fails(await token(good('n1')), 'other');                                  // nonce
    await fails(await token(good('n1', { iss: 'https://evil.example.com' })));     // issuer
    await fails(await token(good('n1', { aud: 'another-app' })));                  // audience
    await fails(await token(good('n1', { aud: ['talo-app', 'x'] })));              // several audiences, no azp
    await fails(await token(good('n1', { exp: now() - 600 })));                    // expired
    await fails(await token(good('n1', { email: 'someone@other.com' })));          // a domain it isn't set up for
    await fails(await token(good('n1', { email_verified: false })));
    await fails(`${enc({ alg: 'none' })}.${enc(good('n1'))}.`);                    // no signature
    const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    await fails(await token(good('n1'), undefined, other.privateKey));             // signed by someone else
    // Entra: the address in preferred_username.
    const e = await verifySsoIdToken(CFG, await token(good('n1', { email: undefined, preferred_username: 'Admin@Test.local' })), 'n1');
    expect(e.email).toBe('admin@test.local');
    expect(cleanDomains('gmail.com')).toMatch(/public email/);
    expect(cleanDomains('@Acme.com, acme.in acme.com')).toEqual(['acme.com', 'acme.in']);
  });

  it('only an owner sets it up; staff then sign in with the provider', async () => {
    const owner = await adminCookie();
    expect((await req('/api/admin/sso', send(await panelCookie(), { issuer: ISS }))).status).toBe(403);
    expect((await (await req('/api/admin/sso', { headers: { Cookie: owner } })).json<any>())).toMatchObject({ on: false, canEdit: true, redirectUri: 'https://test.local/api/admin/auth/sso/callback' });
    const body = { label: 'Acme', issuer: ISS, clientId: 'talo-app', clientSecret: 'shh-secret', domains: 'test.local' };
    expect((await req('/api/admin/sso', send(owner, { ...body, domains: 'gmail.com' }))).status).toBe(400);
    idp().intercept({ path: '/tenant-1/v2.0/.well-known/openid-configuration' }).reply(200, { issuer: 'https://idp.example.com/other', authorization_endpoint: CFG.authorizationEndpoint, token_endpoint: CFG.tokenEndpoint, jwks_uri: CFG.jwksUri });
    expect((await req('/api/admin/sso', send(owner, body))).status).toBe(400); // the provider names another issuer
    idp().intercept({ path: '/tenant-1/v2.0/.well-known/openid-configuration' }).reply(200, { issuer: ISS, authorization_endpoint: CFG.authorizationEndpoint, token_endpoint: CFG.tokenEndpoint, jwks_uri: CFG.jwksUri });
    expect((await req('/api/admin/sso', send(owner, body))).status).toBe(200);
    const stored = String(await env.DB.prepare("SELECT value FROM settings WHERE key = 'sso_oidc'").first('value'));
    expect(stored).not.toContain('shh-secret'); // the secret is sealed
    expect(await (await req('/api/admin/auth/options')).json()).toMatchObject({ sso: 'Acme' });

    // Start: PKCE and a nonce; the browser keeps the round trip in a cookie.
    const st = await req('/api/admin/auth/sso/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const url = new URL((await st.json<any>()).url);
    expect(url.origin + url.pathname).toBe(CFG.authorizationEndpoint);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const trip = (st.headers.get('Set-Cookie') || '').split(';')[0];
    const back = (q: string, cookie = trip) => req(`/api/admin/auth/sso/callback?${q}`, { headers: { Cookie: cookie }, redirect: 'manual' });
    // A forged callback (no round trip) is refused.
    expect((await back(`state=${url.searchParams.get('state')}&code=x`, '')).headers.get('Location')).toMatch(/signin_error=expired_attempt/);
    idp().intercept({ path: '/token', method: 'POST' }).reply(200, { id_token: await token(good(url.searchParams.get('nonce')!)) });
    idp().intercept({ path: '/keys' }).reply(200, { keys: [jwk] });
    const ok = await back(`state=${url.searchParams.get('state')}&code=abc`);
    expect(ok.status).toBe(302);
    expect(ok.headers.get('Location')).toBe('/admin/');
    const session = ((ok.headers as any).getSetCookie?.() as string[]).find((c) => c.startsWith('chs_admin=') && !c.startsWith('chs_admin=;'))!.split(';')[0];
    expect((await req('/api/admin/config', { headers: { Cookie: session } })).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action IN ('sso_on', 'signin_sso')").first('n')).toBe(2);
    // Turning it off.
    expect((await req('/api/admin/sso', { method: 'DELETE', headers: { Cookie: owner } })).status).toBe(200);
    expect(await (await req('/api/admin/auth/options')).json()).toMatchObject({ sso: null });
  });
});
