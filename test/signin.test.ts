import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, req, adminCookie, panelCookie, applySql } from './helpers';
import m16 from '../migrations-docs/0016_writers_two_part.sql?raw';
import m17 from '../migrations-docs/0017_writers_indexes.sql?raw';
import m18 from '../migrations-docs/0018_rate_limits.sql?raw';
import { b64url, sha256b64url, resetGoogleKeyCache } from '../src/lib/google';

/**
 * Staff sign-in with Google and invite links (both sites, src/routes/admin-auth.ts).
 *
 * Google is played by fetchMock: its signing keys come from an RSA key made here,
 * and its token endpoint hands back whatever ID token the test signed last. Every
 * check on the token (signature, issuer, audience, expiry, nonce, verified email)
 * and on the round trip (state cookie, PKCE) is exercised for real.
 */
const CID = 'test-client.apps.googleusercontent.com';
const GENV = { ...env, GOOGLE_CLIENT_ID: CID, GOOGLE_CLIENT_SECRET: 'test-google-secret' } as any;
const DOCS_GENV = { ...GENV, TEAM: 'docs' } as any;
// Email set up (Resend), Google not: invites are accepted with an emailed code.
const EENV = { ...env, EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Talo <talo@test.local>', EMAIL_API_KEY: 're_test_key' } as any;
const BOTH = { ...GENV, EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Talo <talo@test.local>', EMAIL_API_KEY: 're_test_key' } as any;
let sentEmails: { to: string; subject: string; text: string; html: string }[] = [];

let googleKey: CryptoKeyPair;
let otherKey: CryptoKeyPair;
let nextIdToken = '';
let tokenCalls: string[] = [];
const tokensByCode: Record<string, string> = {};

async function greq(path: string, init: RequestInit = {}, e: any = GENV): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const jpost = (body: unknown = {}, cookie = '') => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
function setCookies(res: Response): string[] {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  return h.getSetCookie ? h.getSetCookie() : (res.headers.get('Set-Cookie') || '').split(/,(?=\s*\w+=)/);
}
const cookieNamed = (res: Response, name: string) => setCookies(res).find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`));

async function signJwt(key: CryptoKey, claims: Record<string, unknown>, kid = 'k1'): Promise<string> {
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ alg: 'RS256', kid, typ: 'JWT' });
  const body = enc(claims);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

interface SignInOpts { invite?: string; state?: string; noCookie?: boolean; key?: CryptoKey; claims?: (nonce: string) => Record<string, unknown>; query?: string; env?: any }

/** One full round trip: start → (Google) → callback. */
async function googleSignIn(claims: Record<string, unknown>, opts: SignInOpts = {}) {
  const e = opts.env ?? GENV;
  const start = await greq('/api/admin/auth/google/start', jpost(opts.invite ? { invite: opts.invite } : {}), e);
  expect(start.status).toBe(200);
  const url = new URL((await start.json<{ url: string }>()).url);
  const trip = cookieNamed(start, 'chs_oauth')!.split(';')[0];
  const now = Math.floor(Date.now() / 1000);
  const nonce = url.searchParams.get('nonce')!;
  const base = { iss: 'https://accounts.google.com', aud: CID, iat: now, exp: now + 600, nonce, email_verified: true, name: 'Test Person' };
  nextIdToken = await signJwt(opts.key ?? googleKey.privateKey, opts.claims ? opts.claims(nonce) : { ...base, ...claims });
  const state = opts.state ?? url.searchParams.get('state')!;
  const res = await greq(`/api/admin/auth/google/callback?${opts.query ?? `code=test-code&state=${encodeURIComponent(state)}`}`, { headers: opts.noCookie ? {} : { Cookie: trip } }, e);
  const admin = cookieNamed(res, 'chs_admin');
  return { res, url, location: res.headers.get('Location') || '', admin: admin ? admin.split(';')[0] : null, base };
}

async function roleOf(cookie: string | null): Promise<string | null> {
  if (!cookie) return null;
  const r = await greq('/api/admin/config', { headers: { Cookie: cookie } });
  return r.status === 200 ? (await r.json<{ role: string }>()).role : null;
}
async function addMember(mgr: string, email: string, role = 'member', name = email.split('@')[0]) {
  const r = await req('/api/admin/members', jpost({ name, email, password: 'a-long-password-1', role }, mgr));
  expect(r.status).toBe(200);
}
async function userByEmail(email: string) {
  return env.DB.prepare('SELECT * FROM admin_users WHERE email = ?').bind(email).first<any>();
}
async function invite(mgr: string, email: string, role = 'member') {
  const r = await greq('/api/admin/invites', jpost({ email, role }, mgr));
  const b = await r.json<any>();
  return { status: r.status, body: b, token: b.link ? new URL(b.link).hash.replace('#invite=', '') : '' };
}

beforeAll(async () => {
  const gen = () => crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;
  googleKey = await gen();
  otherKey = await gen();
  const jwk = await crypto.subtle.exportKey('jwk', googleKey.publicKey) as JsonWebKey;
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock.get('https://www.googleapis.com').intercept({ path: '/oauth2/v3/certs', method: 'GET' })
    .reply(200, JSON.stringify({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } })
    .persist();
  fetchMock.get('https://oauth2.googleapis.com').intercept({ path: '/token', method: 'POST' })
    .reply(200, (opts) => {
      const body = String(opts.body ?? '');
      tokenCalls.push(body);
      const code = new URLSearchParams(body).get('code') || '';
      return JSON.stringify({ id_token: tokensByCode[code] ?? nextIdToken, access_token: 'unused' });
    })
    .persist();
  fetchMock.get('https://api.resend.com').intercept({ path: '/emails', method: 'POST' })
    .reply(200, (opts) => {
      const b = JSON.parse(String(opts.body ?? '{}'));
      sentEmails.push({ to: b.to[0], subject: b.subject, text: b.text, html: b.html });
      return JSON.stringify({ id: 'email-' + sentEmails.length });
    })
    .persist();
});
beforeEach(async () => { await migrate(); tokenCalls = []; sentEmails = []; resetGoogleKeyCache(); });

describe('Google sign-in: the round trip', () => {
  it('is offered only when the Google client is set up, on both sites', async () => {
    expect((await (await req('/api/admin/auth/options')).json<any>()).google).toBe(false);
    expect(await (await greq('/api/admin/auth/options')).json()).toEqual({ google: true, emailCode: false, sso: null, siteName: 'Talo' });
    expect((await (await greq('/api/admin/auth/options', {}, DOCS_GENV)).json<any>()).siteName).toBe('Writers hiring');
    expect((await req('/api/admin/auth/google/start', jpost())).status).toBe(404);
  });

  it('sends the browser to Google with state, nonce, PKCE (S256) and the account chooser', async () => {
    const start = await greq('/api/admin/auth/google/start', jpost());
    const url = new URL((await start.json<{ url: string }>()).url);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe(CID);
    expect(url.searchParams.get('redirect_uri')).toBe('https://test.local/api/admin/auth/google/callback');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('openid email profile');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(url.searchParams.get('state')!.length).toBeGreaterThanOrEqual(40);
    expect(url.searchParams.get('nonce')!.length).toBeGreaterThanOrEqual(40);
    const c = cookieNamed(start, 'chs_oauth')!;
    expect(c).toMatch(/HttpOnly/); expect(c).toMatch(/Secure/); expect(c).toMatch(/SameSite=Lax/);
    expect(c).toMatch(/Path=\/api\/admin\/auth;/); expect(c).toMatch(/Max-Age=600/);
    // The client secret and the PKCE verifier never go to the browser.
    expect(url.toString()).not.toContain('test-google-secret');
  });

  it('swaps the code with the PKCE verifier that matches the challenge, then clears the round-trip cookie', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@gmail.com');
    const { url, location, admin, res } = await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' });
    expect(location).toBe('/admin/');
    expect(admin).toBeTruthy();
    const body = new URLSearchParams(tokenCalls[0]);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('test-code');
    expect(body.get('client_secret')).toBe('test-google-secret');
    expect(await sha256b64url(body.get('code_verifier')!)).toBe(url.searchParams.get('code_challenge'));
    expect(setCookies(res).some((c) => c.startsWith('chs_oauth=;') && /Max-Age=0/.test(c))).toBe(true);
  });

  it('refuses a callback whose state does not match, or with no round-trip cookie (forged callback)', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@gmail.com');
    const forged = await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' }, { state: 'not-the-state' });
    expect(forged.location).toBe('/admin/?signin_error=expired_attempt');
    expect(forged.admin).toBeNull();
    const noCookie = await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' }, { noCookie: true });
    expect(noCookie.location).toBe('/admin/?signin_error=expired_attempt');
    expect(tokenCalls.length).toBe(0); // the code was never even exchanged
  });

  it('a cancelled Google screen comes back as a clear message', async () => {
    const r = await googleSignIn({}, { query: '' });
    expect(r.location).toBe('/admin/?signin_error=expired_attempt');
    const start = await greq('/api/admin/auth/google/start', jpost());
    const state = new URL((await start.json<{ url: string }>()).url).searchParams.get('state')!;
    const trip = cookieNamed(start, 'chs_oauth')!.split(';')[0];
    const res = await greq(`/api/admin/auth/google/callback?error=access_denied&state=${encodeURIComponent(state)}`, { headers: { Cookie: trip } });
    expect(res.headers.get('Location')).toBe('/admin/?signin_error=google_cancelled');
  });
});

describe('Google sign-in: the ID token is checked completely', () => {
  beforeEach(async () => { await addMember(await adminCookie(), 'asha@gmail.com'); });
  const bad = async (opts: SignInOpts, extra: Record<string, unknown> = {}) =>
    (await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com', ...extra }, opts)).location;

  it('signed by a key that is not Google\'s', async () => {
    expect(await bad({ key: otherKey.privateKey })).toBe('/admin/?signin_error=google_failed');
  });
  it('for another app (audience)', async () => {
    expect(await bad({}, { aud: 'someone-else.apps.googleusercontent.com' })).toBe('/admin/?signin_error=google_failed');
  });
  it('from another issuer', async () => {
    expect(await bad({}, { iss: 'https://evil.example' })).toBe('/admin/?signin_error=google_failed');
  });
  it('expired', async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    expect(await bad({}, { iat: past - 600, exp: past })).toBe('/admin/?signin_error=google_failed');
  });
  it('with a nonce from another sign-in (replayed token)', async () => {
    expect(await bad({}, { nonce: 'some-other-nonce' })).toBe('/admin/?signin_error=google_failed');
  });
  it('with an email Google has not verified', async () => {
    expect(await bad({}, { email_verified: false })).toBe('/admin/?signin_error=email_unverified');
  });
});

describe('Google sign-in: which account', () => {
  it('links an existing account by email (Gmail), then signs in by Google id even if the email changes', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@gmail.com');
    const first = await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' });
    expect(await roleOf(first.admin)).toBe('member');
    expect((await userByEmail('asha@gmail.com')).google_sub).toBe('g-asha');
    const again = await googleSignIn({ sub: 'g-asha', email: 'asha.new@gmail.com' });
    expect(await roleOf(again.admin)).toBe('member');
    const audit = await env.DB.prepare("SELECT action FROM admin_audit WHERE action IN ('google_linked','signin_google') ORDER BY created_at").all<any>();
    expect(audit.results.map((r: any) => r.action)).toEqual(expect.arrayContaining(['google_linked', 'signin_google']));
  });

  it('a Google Workspace account links on its own domain; a non-Google address needs an invite', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'ravi@corp.example');
    const noHd = await googleSignIn({ sub: 'g-ravi', email: 'ravi@corp.example' });
    expect(noHd.location).toBe('/admin/?signin_error=not_authoritative');
    const otherHd = await googleSignIn({ sub: 'g-ravi', email: 'ravi@corp.example', hd: 'elsewhere.example' });
    expect(otherHd.location).toBe('/admin/?signin_error=not_authoritative');
    const ok = await googleSignIn({ sub: 'g-ravi', email: 'ravi@corp.example', hd: 'corp.example' });
    expect(await roleOf(ok.admin)).toBe('member');
  });

  it('an email already linked to another Google account is refused', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@gmail.com');
    await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' });
    const other = await googleSignIn({ sub: 'g-impostor', email: 'asha@gmail.com' });
    expect(other.location).toBe('/admin/?signin_error=account_mismatch');
    expect(other.admin).toBeNull();
  });

  it('nobody gets in without an account or invite', async () => {
    const r = await googleSignIn({ sub: 'g-stranger', email: 'stranger@gmail.com' });
    expect(r.location).toBe('/admin/?signin_error=no_access');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM admin_users WHERE email = ?').bind('stranger@gmail.com').first<any>()).toEqual({ n: 0 });
  });

  it('a disabled account stays out, linked or not', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@gmail.com');
    await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' });
    const id = (await userByEmail('asha@gmail.com')).id;
    await req(`/api/admin/members/${id}`, jpost({ active: false }, mgr));
    expect((await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' })).location).toBe('/admin/?signin_error=disabled');
  });

  it('the shared panel login never signs in with Google', async () => {
    await panelCookie(); // creates its row
    const r = await googleSignIn({ sub: 'g-panel', email: 'panel@test.local', hd: 'test.local' });
    expect(r.location).toBe('/admin/?signin_error=shared_account');
  });

  it('the main manager (ADMIN_EMAIL) can use Google from the start; the config password still works', async () => {
    const r = await googleSignIn({ sub: 'g-admin', email: 'admin@test.local', hd: 'test.local' });
    expect(await roleOf(r.admin)).toBe('manager');
    expect((await userByEmail('admin@test.local')).google_sub).toBe('g-admin');
    expect(await roleOf(await adminCookie())).toBe('manager'); // recovery login unchanged
  });

  it('a Google-linked account no longer signs in with its old password; a new password switches it back', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@gmail.com');
    await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' });
    const pw = await req('/api/admin/login', jpost({ email: 'asha@gmail.com', password: 'a-long-password-1' }));
    expect(pw.status).toBe(401);
    expect((await pw.json<any>()).error).toMatch(/signs in with Google/);
    // Members list says how each person signs in, never the Google id itself.
    const list = await (await req('/api/admin/members', { headers: { Cookie: mgr } })).json<any>();
    const row = list.members.find((m: any) => m.email === 'asha@gmail.com');
    expect(row.google).toBe(1);
    expect(row.last_signin_method).toBe('google');
    expect(JSON.stringify(list)).not.toContain('g-asha');
    await req(`/api/admin/members/${row.id}`, jpost({ password: 'brand-new-password-2' }, mgr));
    expect((await userByEmail('asha@gmail.com')).google_sub).toBeNull();
    expect((await req('/api/admin/login', jpost({ email: 'asha@gmail.com', password: 'brand-new-password-2' }))).status).toBe(200);
  });

  it('signing in on a shared laptop ends the earlier admin session in that browser', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@gmail.com');
    const start = await greq('/api/admin/auth/google/start', jpost());
    const url = new URL((await start.json<{ url: string }>()).url);
    const trip = cookieNamed(start, 'chs_oauth')!.split(';')[0];
    const now = Math.floor(Date.now() / 1000);
    nextIdToken = await signJwt(googleKey.privateKey, { iss: 'accounts.google.com', aud: CID, iat: now, exp: now + 600, nonce: url.searchParams.get('nonce'), email_verified: true, sub: 'g-asha', email: 'asha@gmail.com' });
    const res = await greq(`/api/admin/auth/google/callback?code=c&state=${encodeURIComponent(url.searchParams.get('state')!)}`, { headers: { Cookie: `${trip}; ${mgr}` } });
    expect(res.headers.get('Location')).toBe('/admin/');
    expect(await roleOf(mgr)).toBeNull();
  });
});

describe('Invite links', () => {
  it('work without Google or email (the person sets a password), and only a manager can make or see them', async () => {
    const mgr = await adminCookie();
    expect((await req('/api/admin/invites', jpost({ email: 'new@gmail.com' }, mgr))).status).toBe(200);
    const pnl = await panelCookie();
    expect((await greq('/api/admin/invites', { headers: { Cookie: pnl } })).status).toBe(403);
    expect((await greq('/api/admin/invites', jpost({ email: 'new@gmail.com' }, pnl))).status).toBe(403);
  });

  it('a manager invites by email; the person joins with Google in the invited role, once', async () => {
    const mgr = await adminCookie();
    const inv = await invite(mgr, 'Neha@Corp.Example', 'manager');
    expect(inv.status).toBe(200);
    expect(inv.body.link).toMatch(/^https:\/\/test\.local\/admin\/#invite=[A-Za-z0-9_-]{40,}$/);
    expect(inv.body.emailed).toBe(false); // no email provider in tests
    expect(inv.body.invite).toMatchObject({ email: 'neha@corp.example', role: 'manager', status: 'pending' });
    // Only a hash of the link's secret is stored.
    const stored = await env.DB.prepare('SELECT token_hash FROM admin_invites').first<any>();
    expect(stored.token_hash).not.toContain(inv.token);
    expect(stored.token_hash).toBe(await sha256b64url(inv.token));
    // The landing page can show who it is for.
    const look = await greq('/api/admin/auth/invite/lookup', jpost({ token: inv.token }));
    expect(await look.json()).toMatchObject({ email: 'neha@corp.example', role: 'manager', google: true });
    // Joining: an address Google is not the authority for is fine with an invite.
    const r = await googleSignIn({ sub: 'g-neha', email: 'neha@corp.example', name: 'Neha Rao' }, { invite: inv.token });
    expect(r.url.searchParams.get('login_hint')).toBe('neha@corp.example');
    expect(r.location).toBe('/admin/');
    expect(await roleOf(r.admin)).toBe('manager');
    const u = await userByEmail('neha@corp.example');
    expect(u).toMatchObject({ username: 'Neha Rao', role: 'manager', active: 1, google_sub: 'g-neha' });
    const list = await (await greq('/api/admin/invites', { headers: { Cookie: mgr } })).json<any>();
    expect(list.invites[0]).toMatchObject({ status: 'used' });
    expect(JSON.stringify(list)).not.toContain(inv.token);
    // The same link again does nothing.
    expect((await greq('/api/admin/auth/invite/lookup', jpost({ token: inv.token }))).status).toBe(404);
    expect((await greq('/api/admin/auth/google/start', jpost({ invite: inv.token }))).status).toBe(400);
  });

  it('an invite only works for the invited email', async () => {
    const mgr = await adminCookie();
    const inv = await invite(mgr, 'neha@gmail.com');
    const r = await googleSignIn({ sub: 'g-x', email: 'someone.else@gmail.com' }, { invite: inv.token });
    expect(r.location).toBe('/admin/?signin_error=invite_email_mismatch');
    expect(await userByEmail('someone.else@gmail.com')).toBeNull();
    // Still usable by the right person.
    expect(await roleOf((await googleSignIn({ sub: 'g-neha', email: 'neha@gmail.com' }, { invite: inv.token })).admin)).toBe('member');
  });

  it('withdrawn, replaced and expired links stop working', async () => {
    const mgr = await adminCookie();
    const a = await invite(mgr, 'neha@gmail.com');
    expect((await greq(`/api/admin/invites/${a.body.invite.id}/revoke`, jpost({}, mgr))).status).toBe(200);
    expect((await greq('/api/admin/auth/invite/lookup', jpost({ token: a.token }))).status).toBe(404);
    // Resend makes a fresh link; a new invite for the same email replaces the last one.
    const b = await greq(`/api/admin/invites/${a.body.invite.id}/resend`, jpost({}, mgr));
    const bTok = new URL((await b.json<any>()).link).hash.replace('#invite=', '');
    expect((await greq('/api/admin/auth/invite/lookup', jpost({ token: bTok }))).status).toBe(200);
    const c = await invite(mgr, 'neha@gmail.com');
    expect((await greq('/api/admin/auth/invite/lookup', jpost({ token: bTok }))).status).toBe(404);
    expect((await greq('/api/admin/auth/invite/lookup', jpost({ token: c.token }))).status).toBe(200);
    // Expired.
    await env.DB.prepare('UPDATE admin_invites SET expires_at = ? WHERE id = ?').bind(new Date(Date.now() - 1000).toISOString(), c.body.invite.id).run();
    expect((await greq('/api/admin/auth/invite/lookup', jpost({ token: c.token }))).status).toBe(404);
    const late = await googleSignIn({ sub: 'g-neha', email: 'neha@gmail.com' });
    expect(late.location).toBe('/admin/?signin_error=no_access');
  });

  it('a link that expires between start and callback is refused at the callback', async () => {
    const mgr = await adminCookie();
    const inv = await invite(mgr, 'neha@gmail.com');
    const r = await googleSignIn({ sub: 'g-neha', email: 'neha@gmail.com' }, { invite: inv.token });
    expect(r.location).toBe('/admin/'); // control: works when nothing changes
    const inv2 = await invite(mgr, 'priya@gmail.com');
    const start = await greq('/api/admin/auth/google/start', jpost({ invite: inv2.token }));
    const url = new URL((await start.json<{ url: string }>()).url);
    const trip = cookieNamed(start, 'chs_oauth')!.split(';')[0];
    await greq(`/api/admin/invites/${inv2.body.invite.id}/revoke`, jpost({}, mgr));
    const now = Math.floor(Date.now() / 1000);
    nextIdToken = await signJwt(googleKey.privateKey, { iss: 'accounts.google.com', aud: CID, iat: now, exp: now + 600, nonce: url.searchParams.get('nonce'), email_verified: true, sub: 'g-priya', email: 'priya@gmail.com' });
    const res = await greq(`/api/admin/auth/google/callback?code=c&state=${encodeURIComponent(url.searchParams.get('state')!)}`, { headers: { Cookie: trip } });
    expect(res.headers.get('Location')).toBe('/admin/?signin_error=invite_invalid');
  });

  it('no invite for a config sign-in or for someone who already has access', async () => {
    const mgr = await adminCookie();
    expect((await invite(mgr, 'admin@test.local')).status).toBe(400);
    expect((await invite(mgr, 'panel@test.local')).status).toBe(400);
    await addMember(mgr, 'asha@gmail.com');
    expect((await invite(mgr, 'asha@gmail.com')).status).toBe(409);
    expect((await invite(mgr, 'not-an-email')).status).toBe(400);
  });

  it('an invite brings a disabled account back, in the invited role, linked to Google', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@corp.example', 'manager');
    const id = (await userByEmail('asha@corp.example')).id;
    await req(`/api/admin/members/${id}`, jpost({ active: false }, mgr));
    const inv = await invite(mgr, 'asha@corp.example', 'member');
    expect(inv.status).toBe(200);
    const r = await googleSignIn({ sub: 'g-asha', email: 'asha@corp.example' }, { invite: inv.token });
    expect(await roleOf(r.admin)).toBe('member');
    expect(await userByEmail('asha@corp.example')).toMatchObject({ id, active: 1, role: 'member', google_sub: 'g-asha' });
  });

  it('a Google account already linked elsewhere cannot take an invite for another email', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@gmail.com');
    await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' });
    const inv = await invite(mgr, 'asha.work@gmail.com');
    // Same Google id, now claiming the invited email (e.g. a renamed account).
    const r = await googleSignIn({ sub: 'g-asha', email: 'asha.work@gmail.com' }, { invite: inv.token });
    expect(r.location).toBe('/admin/?signin_error=google_in_use');
  });

  it('daily clean-up removes invites finished more than 30 days ago', async () => {
    const mgr = await adminCookie();
    const a = await invite(mgr, 'old@gmail.com');
    const b = await invite(mgr, 'fresh@gmail.com');
    const old = new Date(Date.now() - 31 * 86400_000).toISOString();
    await env.DB.prepare('UPDATE admin_invites SET revoked_at = ? WHERE id = ?').bind(old, a.body.invite.id).run();
    const { purgeSigninLeftovers } = await import('../src/lib/signin');
    await purgeSigninLeftovers(env as any);
    const left = (await env.DB.prepare('SELECT email FROM admin_invites').all<any>()).results.map((r: any) => r.email);
    expect(left).toEqual(['fresh@gmail.com']);
    expect(b.status).toBe(200);
  });
});

describe('Writers site', () => {
  it('invites and Google sign-in work the same way, and a panel member gets member rights only', async () => {
    await applySql(m16); await applySql(m17); await applySql(m18);
    const login = await greq('/api/admin/login', jpost({ email: 'admin@test.local', password: 'test-admin-pass' }), DOCS_GENV);
    const mgr = cookieNamed(login, 'chs_admin')!.split(';')[0];
    const r = await greq('/api/admin/invites', jpost({ email: 'writer.lead@gmail.com', role: 'member' }, mgr), DOCS_GENV);
    expect(r.status).toBe(200);
    const token = new URL((await r.json<any>()).link).hash.replace('#invite=', '');
    const s = await googleSignIn({ sub: 'g-wl', email: 'writer.lead@gmail.com' }, { invite: token, env: DOCS_GENV });
    expect(s.location).toBe('/admin/');
    const cfg = await greq('/api/admin/config', { headers: { Cookie: s.admin! } }, DOCS_GENV);
    expect(await cfg.json()).toMatchObject({ role: 'member', team: 'docs', signin: { google: true, email: false } });
    // Manager-only routes stay closed to the new member.
    expect((await greq('/api/admin/invites', { headers: { Cookie: s.admin! } }, DOCS_GENV)).status).toBe(403);
    expect((await greq('/api/admin/features', jpost({}, s.admin!), DOCS_GENV)).status).toBe(403);
  });
});

describe('Email codes', () => {
  const start = (email: string, extra: Record<string, unknown> = {}, e: any = EENV) => greq('/api/admin/auth/email/start', jpost({ email, ...extra }), e);
  const verify = (email: string, code: string, extra: Record<string, unknown> = {}, e: any = EENV) => greq('/api/admin/auth/email/verify', jpost({ email, code, ...extra }), e);
  const codeIn = (to: string) => {
    const m = [...sentEmails].reverse().find((x) => x.to === to);
    return m ? /\b(\d{6})\b/.exec(m.text)![1] : null;
  };

  it('are offered only when email is set up, and a manager can switch them off', async () => {
    expect((await (await greq('/api/admin/auth/options')).json<any>()).emailCode).toBe(false);
    expect((await (await greq('/api/admin/auth/options', {}, EENV)).json<any>()).emailCode).toBe(true);
    expect((await start('x@gmail.com', {}, GENV)).status).toBe(404);
    const mgr = await adminCookie();
    const pnl = await panelCookie();
    expect((await greq('/api/admin/signin-settings', jpost({ emailCode: false }, pnl), EENV)).status).toBe(403);
    const off = await greq('/api/admin/signin-settings', jpost({ emailCode: false }, mgr), EENV);
    expect(await off.json()).toMatchObject({ ok: true, settings: { emailCode: false }, email: true });
    expect((await (await greq('/api/admin/auth/options', {}, EENV)).json<any>()).emailCode).toBe(false);
    expect((await start('admin@test.local')).status).toBe(404);
    expect((await greq('/api/admin/signin-settings', jpost({ emailCode: 'yes' }, mgr), EENV)).status).toBe(400);
    const audit = await env.DB.prepare("SELECT detail FROM admin_audit WHERE action = 'edit_signin_settings'").first<any>();
    expect(audit.detail).toBe('email codes: on → off');
  });

  it('an existing member signs in with the code, once; only a keyed hash of it is stored', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'ravi@corp.example');
    const r = await start('Ravi@Corp.Example');
    expect(await r.json()).toEqual({ ok: true, minutes: 10 });
    const code = codeIn('ravi@corp.example')!;
    expect(code).toMatch(/^\d{6}$/);
    expect(sentEmails[0].subject).toBe('Your Talo admin sign-in code');
    const stored = await env.DB.prepare('SELECT code_hash FROM admin_email_codes').first<any>();
    expect(stored.code_hash).not.toContain(code);
    const ok = await verify('ravi@corp.example', code);
    expect(ok.status).toBe(200);
    expect(await roleOf(cookieNamed(ok, 'chs_admin')!.split(';')[0])).toBe('member');
    expect((await userByEmail('ravi@corp.example')).last_signin_method).toBe('email');
    expect((await verify('ravi@corp.example', code)).status).toBe(401); // used up
  });

  it('the answer is the same for an email with no access, and nothing is sent', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'gone@corp.example');
    const id = (await userByEmail('gone@corp.example')).id;
    await req(`/api/admin/members/${id}`, jpost({ active: false }, mgr));
    await panelCookie();
    for (const email of ['stranger@corp.example', 'gone@corp.example', 'panel@test.local']) {
      const r = await start(email);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ok: true, minutes: 10 });
    }
    expect(sentEmails).toEqual([]);
    expect((await verify('stranger@corp.example', '123456')).status).toBe(401);
  });

  it('five wrong tries end a code; three codes per email per 15 minutes', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'ravi@corp.example');
    await start('ravi@corp.example');
    const code = codeIn('ravi@corp.example')!;
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await verify('ravi@corp.example', wrong)).status).toBe(401);
    expect((await verify('ravi@corp.example', code)).status).toBe(401); // dead now
    await start('ravi@corp.example');
    await start('ravi@corp.example');
    await start('ravi@corp.example'); // 4th in the window: not sent
    expect(sentEmails.length).toBe(3);
    expect((await verify('ravi@corp.example', codeIn('ravi@corp.example')!)).status).toBe(200); // the latest still works
  });

  it('a new code replaces the earlier one', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'ravi@corp.example');
    await start('ravi@corp.example');
    const first = codeIn('ravi@corp.example')!;
    await start('ravi@corp.example');
    const second = codeIn('ravi@corp.example')!;
    if (first !== second) expect((await verify('ravi@corp.example', first)).status).toBe(401);
    expect((await verify('ravi@corp.example', second)).status).toBe(200);
  });

  it('one network is paused after too many code requests or wrong codes', async () => {
    const { CODE_SENDS_PER_NETWORK, CODE_FAILS_PER_NETWORK } = await import('../src/routes/admin-auth');
    for (let i = 0; i < CODE_SENDS_PER_NETWORK; i++) expect((await start(`p${i}@corp.example`)).status).toBe(200);
    expect((await start('one.more@corp.example')).status).toBe(429);
    for (let i = 0; i < CODE_FAILS_PER_NETWORK - 1; i++) expect((await verify(`p${i}@corp.example`, '123456')).status).toBe(401);
    expect((await verify('last@corp.example', '123456')).status).toBe(429);
    expect((await verify('last@corp.example', '123456')).status).toBe(429);
  });

  it('an invite can be accepted with a code (no Google on the site), in the invited role', async () => {
    const mgr = await adminCookie();
    const inv = await greq('/api/admin/invites', jpost({ email: 'neha@corp.example', role: 'manager' }, mgr), EENV);
    expect(inv.status).toBe(200);
    const ib = await inv.json<any>();
    expect(ib.emailed).toBe(true);
    const token = new URL(ib.link).hash.replace('#invite=', '');
    const invMail = sentEmails.find((m) => m.to === 'neha@corp.example')!;
    expect(invMail.subject).toBe("You're invited to Talo admin (Support hiring)");
    expect(invMail.text).toContain(ib.link);
    expect(invMail.text).toContain('Set your own password on the page, or sign in with a code we email to that address.');
    expect(invMail.html).toContain(ib.link.replace(/&/g, '&amp;'));
    // No code without the invite (no account yet), nor for another email with it.
    await start('neha@corp.example');
    await start('other@corp.example', { invite: token });
    expect(sentEmails.length).toBe(1);
    await start('neha@corp.example', { invite: token });
    const code = codeIn('neha@corp.example')!;
    const r = await verify('neha@corp.example', code, { invite: token });
    expect(r.status).toBe(200);
    expect(await roleOf(cookieNamed(r, 'chs_admin')!.split(';')[0])).toBe('manager');
    expect(await userByEmail('neha@corp.example')).toMatchObject({ role: 'manager', active: 1, google_sub: null });
  });

  it('the main manager can use a code; a Google-linked account can too', async () => {
    await start('admin@test.local', {}, BOTH);
    const r = await verify('admin@test.local', codeIn('admin@test.local')!, {}, BOTH);
    expect(await roleOf(cookieNamed(r, 'chs_admin')!.split(';')[0])).toBe('manager');
    const mgr = await adminCookie();
    await addMember(mgr, 'asha@gmail.com');
    await googleSignIn({ sub: 'g-asha', email: 'asha@gmail.com' }, { env: BOTH });
    await start('asha@gmail.com', {}, BOTH);
    const r2 = await verify('asha@gmail.com', codeIn('asha@gmail.com')!, {}, BOTH);
    expect(r2.status).toBe(200);
    expect((await userByEmail('asha@gmail.com')).google_sub).toBe('g-asha'); // still linked
  });

  it('daily clean-up removes expired codes', async () => {
    const mgr = await adminCookie();
    await addMember(mgr, 'ravi@corp.example');
    await start('ravi@corp.example');
    await env.DB.prepare('UPDATE admin_email_codes SET expires_at = ?').bind(new Date(Date.now() - 1000).toISOString()).run();
    const { purgeSigninLeftovers } = await import('../src/lib/signin');
    await purgeSigninLeftovers(env as any);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM admin_email_codes').first<any>()).toEqual({ n: 0 });
  });
});

describe('Join by email domain', () => {
  const setDomains = async (mgr: string, domains: unknown, e: any = BOTH) => greq('/api/admin/signin-settings', jpost({ domains }, mgr), e);
  const codeIn = (to: string) => {
    const m = [...sentEmails].reverse().find((x) => x.to === to);
    return m ? /\b(\d{6})\b/.exec(m.text)![1] : null;
  };

  it('a manager sets the domains; public email services and bad names are refused', async () => {
    const mgr = await adminCookie();
    expect((await setDomains(mgr, ['gmail.com'])).status).toBe(400);
    expect((await setDomains(mgr, ['not a domain'])).status).toBe(400);
    expect((await setDomains(mgr, 'corp.example')).status).toBe(400);
    expect((await setDomains(mgr, Array.from({ length: 11 }, (_, i) => `d${i}.example`))).status).toBe(400);
    const ok = await setDomains(mgr, ['@Corp.Example', 'corp.example', ' team.example ']);
    expect((await ok.json<any>()).settings.domains).toEqual(['corp.example', 'team.example']);
    expect((await greq('/api/admin/signin-settings', jpost({ domains: ['x.example'] }, await panelCookie()), BOTH)).status).toBe(403);
    const audit = await env.DB.prepare("SELECT detail FROM admin_audit WHERE action = 'edit_signin_settings'").first<any>();
    expect(audit.detail).toBe('join by domain: none → corp.example, team.example');
  });

  it('a Workspace account on an allowed domain joins as a panel member; other domains and plain accounts do not', async () => {
    const mgr = await adminCookie();
    await setDomains(mgr, ['corp.example']);
    const joined = await googleSignIn({ sub: 'g-new', email: 'new.hire@corp.example', hd: 'corp.example', name: 'New Hire' }, { env: BOTH });
    expect(joined.location).toBe('/admin/');
    expect(await roleOf(joined.admin)).toBe('member');
    expect(await userByEmail('new.hire@corp.example')).toMatchObject({ role: 'member', google_sub: 'g-new', username: 'New Hire' });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'domain_join'").first<any>()).n).toBe(1);
    // Not a Workspace account of that domain (a personal Google account using that address).
    expect((await googleSignIn({ sub: 'g-p', email: 'personal@corp.example' }, { env: BOTH })).location).toBe('/admin/?signin_error=not_authoritative');
    // Another domain.
    expect((await googleSignIn({ sub: 'g-o', email: 'x@other.example', hd: 'other.example' }, { env: BOTH })).location).toBe('/admin/?signin_error=no_access');
    // Never as a manager: the domain only gives panel member access.
    expect((await greq('/api/admin/invites', { headers: { Cookie: joined.admin! } }, BOTH)).status).toBe(403);
  });

  it('with an emailed code, the inbox is the proof', async () => {
    const mgr = await adminCookie();
    await setDomains(mgr, ['corp.example']);
    await greq('/api/admin/auth/email/start', jpost({ email: 'writer@corp.example' }), BOTH);
    await greq('/api/admin/auth/email/start', jpost({ email: 'writer@other.example' }), BOTH);
    expect(sentEmails.map((m) => m.to)).toEqual(['writer@corp.example']);
    const r = await greq('/api/admin/auth/email/verify', jpost({ email: 'writer@corp.example', code: codeIn('writer@corp.example') }), BOTH);
    expect(r.status).toBe(200);
    expect(await roleOf(cookieNamed(r, 'chs_admin')!.split(';')[0])).toBe('member');
  });

  it('a disabled person on an allowed domain stays out; emptying the list stops new joins', async () => {
    const mgr = await adminCookie();
    await setDomains(mgr, ['corp.example']);
    await googleSignIn({ sub: 'g-new', email: 'new.hire@corp.example', hd: 'corp.example' }, { env: BOTH });
    const id = (await userByEmail('new.hire@corp.example')).id;
    await req(`/api/admin/members/${id}`, jpost({ active: false }, mgr));
    expect((await googleSignIn({ sub: 'g-new', email: 'new.hire@corp.example', hd: 'corp.example' }, { env: BOTH })).location).toBe('/admin/?signin_error=disabled');
    sentEmails = [];
    await greq('/api/admin/auth/email/start', jpost({ email: 'new.hire@corp.example' }), BOTH);
    expect(sentEmails).toEqual([]);
    await setDomains(mgr, []);
    expect((await googleSignIn({ sub: 'g-2', email: 'second@corp.example', hd: 'corp.example' }, { env: BOTH })).location).toBe('/admin/?signin_error=no_access');
  });
});

describe('Two sign-ins at the same moment', () => {
  it('make one account, not two', async () => {
    const mgr = await adminCookie();
    await greq('/api/admin/signin-settings', jpost({ domains: ['corp.example'] }, mgr));
    const prep = async (i: number) => {
      const start = await greq('/api/admin/auth/google/start', jpost());
      const url = new URL((await start.json<{ url: string }>()).url);
      const now = Math.floor(Date.now() / 1000);
      tokensByCode[`c${i}`] = await signJwt(googleKey.privateKey, { iss: 'accounts.google.com', aud: CID, iat: now, exp: now + 600, nonce: url.searchParams.get('nonce'), email_verified: true, sub: 'g-twin', email: 'twin@corp.example', hd: 'corp.example' });
      return { trip: cookieNamed(start, 'chs_oauth')!.split(';')[0], state: url.searchParams.get('state')! };
    };
    const a = await prep(1), b = await prep(2);
    const [ra, rb] = await Promise.all([
      greq(`/api/admin/auth/google/callback?code=c1&state=${encodeURIComponent(a.state)}`, { headers: { Cookie: a.trip } }),
      greq(`/api/admin/auth/google/callback?code=c2&state=${encodeURIComponent(b.state)}`, { headers: { Cookie: b.trip } }),
    ]);
    expect([ra.status, rb.status]).toEqual([302, 302]);
    expect([ra.headers.get('Location'), rb.headers.get('Location')]).toContain('/admin/');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM admin_users WHERE email = ?').bind('twin@corp.example').first<any>()).n).toBe(1);
  });
});
