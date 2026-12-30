import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, migrateDb } from './helpers';
import { b64url } from '../src/lib/google';
import { clearWorkspaceCache } from '../src/lib/workspaces';

/** Google sign-in on a company host through Hevo's one registered address (src/lib/google-relay.ts). */
const CID = 'test-client.apps.googleusercontent.com';
const KEY = 'platform-key-for-tests-0123456789abcdef';
const CO = () => env.DB_WRITERS as D1Database;
const ON = () => ({ ...env, DB_WRITERS: undefined, DB_CO_ACME: CO(), WORKSPACES_ENABLED: 'true', WORKSPACE_BASE_DOMAIN: 'talo.test', PLATFORM_KEY: KEY,
  GOOGLE_CLIENT_ID: CID, GOOGLE_CLIENT_SECRET: 'test-google-secret', WORKSPACE_GOOGLE: 'true', GOOGLE_RELAY_HOST: 'hevo.talo-host.test' }) as any;
async function call(url: string, init: RequestInit = {}, e: any = ON()): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const jpost = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const cookie = (r: Response, name: string) => ((r.headers as any).getSetCookie?.() ?? [r.headers.get('Set-Cookie') || '']).find((c: string) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))?.split(';')[0] ?? '';

let key: CryptoKeyPair; let nextToken = ''; const tokenBodies: string[] = [];
async function signJwt(claims: Record<string, unknown>): Promise<string> {
  const e = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = e({ alg: 'RS256', kid: 'k1', typ: 'JWT' }), body = e(claims);
  return `${head}.${body}.${b64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(`${head}.${body}`))))}`;
}

describe('Google sign-in for company workspaces', () => {
  beforeAll(async () => {
    key = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey('jwk', key.publicKey) as JsonWebKey;
    fetchMock.activate(); fetchMock.disableNetConnect();
    fetchMock.get('https://www.googleapis.com').intercept({ path: '/oauth2/v3/certs', method: 'GET' })
      .reply(200, JSON.stringify({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] }), { headers: { 'Content-Type': 'application/json' } }).persist();
    fetchMock.get('https://oauth2.googleapis.com').intercept({ path: '/token', method: 'POST' })
      .reply(200, (o) => { tokenBodies.push(String(o.body)); return JSON.stringify({ id_token: nextToken, access_token: 'x' }); }).persist();
  });
  beforeEach(async () => { await migrate(); await migrateDb(CO()); clearWorkspaceCache(); });

  it('a company host signs in with Google via the relay; a forged or foreign state is refused', async () => {
    await call('https://talo.test/api/platform/workspaces', jpost({ slug: 'acme', name: 'Acme', binding: 'DB_CO_ACME' }, { Authorization: `Bearer ${KEY}` }));
    const inv = await (await call('https://talo.test/api/platform/workspaces/acme/owner-invite', jpost({ email: 'owner@acme.com' }, { Authorization: `Bearer ${KEY}` }))).json<any>();
    const token = inv.link.split('#invite=')[1];
    const start = await call('https://acme.talo.test/api/admin/auth/google/start', jpost({ invite: token }));
    expect(start.status).toBe(200);
    const g = new URL((await start.json<any>()).url);
    expect(g.searchParams.get('redirect_uri')).toBe('https://hevo.talo-host.test/api/admin/auth/google/relay');
    const relayState = g.searchParams.get('state')!;
    expect(relayState.startsWith('acme.')).toBe(true);
    const trip = cookie(start, 'chs_oauth');
    // Hevo's host forwards Google's answer to the company.
    const hop = await call(`https://hevo.talo-host.test/api/admin/auth/google/relay?code=c-1&state=${encodeURIComponent(relayState)}`);
    expect(hop.status).toBe(302);
    const to = new URL(hop.headers.get('Location')!);
    expect(to.origin + to.pathname).toBe('https://acme.talo.test/api/admin/auth/google/callback');
    // Forged: another company's name with this signature, or a changed signature.
    const [, inner, sig] = relayState.split('.');
    expect((await call(`https://hevo.talo-host.test/api/admin/auth/google/relay?code=c-1&state=${encodeURIComponent(`globex.${inner}.${sig}`)}`)).status).toBe(400);
    expect((await call(`https://hevo.talo-host.test/api/admin/auth/google/relay?code=c-1&state=${encodeURIComponent(`acme.${inner}.${'A'.repeat(43)}`)}`)).status).toBe(400);
    // The company finishes with its own cookie and the relay address as redirect_uri.
    const now = Math.floor(Date.now() / 1000);
    nextToken = await signJwt({ iss: 'https://accounts.google.com', aud: CID, iat: now, exp: now + 600, nonce: g.searchParams.get('nonce'), sub: 'g-owner-1', email: 'owner@acme.com', email_verified: true, hd: 'acme.com', name: 'Acme Owner' });
    const done = await call(to.toString(), { headers: { Cookie: trip } });
    expect(done.status).toBe(302);
    expect(done.headers.get('Location')).toBe('/admin/');
    const session = cookie(done, 'chs_admin');
    expect(session).toBeTruthy();
    expect(new URLSearchParams(tokenBodies.at(-1)).get('redirect_uri')).toBe('https://hevo.talo-host.test/api/admin/auth/google/relay');
    expect(await CO().prepare("SELECT google_sub FROM admin_users WHERE email = 'owner@acme.com'").first('google_sub')).toBe('g-owner-1');
    expect((await call('https://acme.talo.test/api/admin/config', { headers: { Cookie: session } })).status).toBe(200);
    // Without the setting, a company host has no Google, and the relay doesn't exist.
    const off = { ...ON(), WORKSPACE_GOOGLE: '' };
    expect((await call('https://acme.talo.test/api/admin/auth/google/start', jpost({}), off)).status).toBe(404);
    expect((await call(`https://hevo.talo-host.test/api/admin/auth/google/relay?state=x`, {}, off)).status).toBe(404);
  });
});
