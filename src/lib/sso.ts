import type { Env } from '../types';
import { authDb, ensureOnce } from './db';
import { json } from './auth';
import { b64url, b64urlDecode, sha256b64url } from './google';

/**
 * Single sign-on with the company's own identity provider (OpenID Connect): Microsoft
 * Entra ID (Azure AD), Okta, OneLogin, JumpCloud, Auth0, Google Workspace, Keycloak and
 * most others. Staff click "Continue with <name>" and sign in at their company.
 *
 * Why OpenID Connect and not SAML: every provider above offers both, and OIDC is checked
 * with one signed token (JWT) and standard keys. SAML needs XML signature checking,
 * which is a well-known source of sign-in bypasses when written by hand, and there is
 * no small, safe XML-signature library for Workers. docs/SSO.md.
 *
 * The site's owner sets it up (Access → Single sign-on): the provider's issuer URL, the
 * app's client id and secret, and the email domains the provider is the authority for.
 * Only emails in those domains are accepted. Signing in then follows the same rules as
 * an emailed code: an existing account with that email, an invite, or a domain allowed
 * to join. Two-step sign-in still applies.
 *
 *   GET    /api/admin/sso       the settings (never the secret), and the redirect address to register
 *   PUT    /api/admin/sso       { label, issuer, clientId, clientSecret?, domains }   (owner)
 *   DELETE /api/admin/sso       turns it off (owner)
 *   POST   /api/admin/auth/sso/start     → { url }                     (admin-auth.ts)
 *   GET    /api/admin/auth/sso/callback  the provider sends the browser back here
 */
export const SSO_CALLBACK_PATH = '/api/admin/auth/sso/callback';
const KEY = 'sso_oidc';
const CLOCK_SKEW = 60;
// Addresses anyone can create: a provider must never be the authority for these.
const PUBLIC_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'yahoo.co.in', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'aol.com', 'rediffmail.com', 'zoho.com', 'gmx.com', 'mail.com', 'yandex.com']);

export interface SsoConfig {
  label: string; issuer: string; clientId: string; clientSecret: string; domains: string[];
  authorizationEndpoint: string; tokenEndpoint: string; jwksUri: string;
}
export class SsoError extends Error { constructor(public code: string, message: string) { super(message); } }

/* ---------- storage: the settings table, the secret sealed ---------- */
async function ensureSettings(env: Env): Promise<void> {
  await ensureOnce(authDb(env), 'settings-table', async () => {
    await authDb(env).prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  });
}
async function aesKey(env: Env): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(env.SESSION_SECRET)), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('talo-sso'), info: new TextEncoder().encode('client-secret') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(env: Env, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), new TextEncoder().encode(text)));
  return `${b64url(iv)}.${b64url(ct)}`;
}
async function unseal(env: Env, s: string): Promise<string | null> {
  try {
    const [iv, ct] = s.split('.');
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64urlDecode(iv) }, await aesKey(env), b64urlDecode(ct)));
  } catch { return null; }
}

const cache = new Map<string, { cfg: SsoConfig | null; at: number }>();
export function clearSsoCache(): void { cache.clear(); }
/** The site's SSO settings (secret opened), or null when it is off. Cached for a minute. */
export async function ssoConfig(env: Env): Promise<SsoConfig | null> {
  const ck = String(env.WORKSPACE_SLUG || '');
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.at < 60_000) return hit.cfg;
  await ensureSettings(env);
  const row = await authDb(env).prepare('SELECT value FROM settings WHERE key = ?').bind(KEY).first<{ value: string }>();
  let cfg: SsoConfig | null = null;
  if (row) {
    try {
      const s = JSON.parse(row.value) as SsoConfig & { sealed: string };
      const secret = await unseal(env, s.sealed);
      if (secret) cfg = { label: s.label, issuer: s.issuer, clientId: s.clientId, clientSecret: secret, domains: s.domains, authorizationEndpoint: s.authorizationEndpoint, tokenEndpoint: s.tokenEndpoint, jwksUri: s.jwksUri };
    } catch { cfg = null; }
  }
  cache.set(ck, { cfg, at: Date.now() });
  return cfg;
}

/* ---------- checking the provider ---------- */
const httpsUrl = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 500) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname.includes('.') && !/^[\d.]+$/.test(u.hostname) && !u.hostname.includes(':') ? u.toString() : null;
  } catch { return null; }
};
/** Reads the provider's discovery document; its issuer must be exactly the one given. */
export async function discover(issuerIn: string): Promise<{ issuer: string; authorizationEndpoint: string; tokenEndpoint: string; jwksUri: string }> {
  const issuer = issuerIn.trim().replace(/\/+$/, '');
  if (!httpsUrl(issuer)) throw new SsoError('bad_issuer', 'The issuer must be an https address, such as https://login.microsoftonline.com/<tenant id>/v2.0 or https://acme.okta.com.');
  let res: Response;
  try { res = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: 'manual', headers: { Accept: 'application/json' } }); }
  catch { throw new SsoError('discovery', `Could not reach ${issuer}/.well-known/openid-configuration.`); }
  if (!res.ok) throw new SsoError('discovery', `${issuer}/.well-known/openid-configuration answered ${res.status}.`);
  const d = await res.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  if (typeof d.issuer !== 'string' || d.issuer.replace(/\/+$/, '') !== issuer) throw new SsoError('discovery', 'The provider names a different issuer: check the address.');
  const a = httpsUrl(d.authorization_endpoint), t = httpsUrl(d.token_endpoint), j = httpsUrl(d.jwks_uri);
  if (!a || !t || !j) throw new SsoError('discovery', 'The provider\'s discovery document is missing its sign-in, token or key addresses.');
  return { issuer: d.issuer, authorizationEndpoint: a, tokenEndpoint: t, jwksUri: j };
}

export function cleanDomains(v: unknown): string[] | string {
  const list = (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,]+/) : []).map((x) => String(x).trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  if (!list.length) return 'Add at least one email domain the provider is the authority for, such as acme.com.';
  if (list.length > 10) return 'At most 10 domains.';
  for (const d of list) {
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) || d.length > 100) return `"${d.slice(0, 60)}" is not a domain.`;
    if (PUBLIC_DOMAINS.has(d)) return `${d} is a public email service: anyone can have an address there, so a sign-in provider can't vouch for it.`;
  }
  return [...new Set(list)];
}

/* ---------- signing in ---------- */
export async function ssoAuthUrl(cfg: SsoConfig, o: { redirectUri: string; state: string; nonce: string; verifier: string; loginHint?: string | null }): Promise<string> {
  const u = new URL(cfg.authorizationEndpoint);
  u.searchParams.set('client_id', cfg.clientId);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'openid email profile');
  u.searchParams.set('redirect_uri', o.redirectUri);
  u.searchParams.set('state', o.state);
  u.searchParams.set('nonce', o.nonce);
  u.searchParams.set('code_challenge', await sha256b64url(o.verifier));
  u.searchParams.set('code_challenge_method', 'S256');
  if (o.loginHint) u.searchParams.set('login_hint', o.loginHint);
  return u.toString();
}

type Jwk = JsonWebKey & { kid?: string };
const jwksCache = new Map<string, { keys: Jwk[]; until: number }>();
export function resetSsoKeyCache(): void { jwksCache.clear(); }
async function keysOf(uri: string, force = false): Promise<Jwk[]> {
  const hit = jwksCache.get(uri);
  if (!force && hit && hit.until > Date.now()) return hit.keys;
  const res = await fetch(uri, { redirect: 'manual' }).catch(() => null);
  if (!res || !res.ok) throw new SsoError('sso_failed', 'Could not load the provider\'s signing keys.');
  const d = await res.json<{ keys?: Jwk[] }>().catch(() => ({} as { keys?: Jwk[] }));
  const keys = Array.isArray(d.keys) ? d.keys : [];
  jwksCache.set(uri, { keys, until: Date.now() + 3600_000 });
  return keys;
}

export interface SsoIdentity { sub: string; email: string; name: string }

/** Exchanges the code and checks the ID token completely. */
export async function ssoExchange(cfg: SsoConfig, o: { code: string; verifier: string; redirectUri: string; nonce: string }): Promise<SsoIdentity> {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code: o.code, redirect_uri: o.redirectUri, client_id: cfg.clientId, client_secret: cfg.clientSecret, code_verifier: o.verifier });
  const res = await fetch(cfg.tokenEndpoint, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body }).catch(() => null);
  if (!res) throw new SsoError('sso_failed', 'Could not reach the sign-in provider.');
  if (!res.ok) { console.error('SSO token exchange failed', res.status, (await res.text().catch(() => '')).slice(0, 300)); throw new SsoError('sso_failed', 'The provider refused the sign-in.'); }
  const d = await res.json<{ id_token?: unknown }>().catch(() => ({} as { id_token?: unknown }));
  if (typeof d.id_token !== 'string') throw new SsoError('sso_failed', 'The provider sent no ID token.');
  return verifySsoIdToken(cfg, d.id_token, o.nonce);
}

export async function verifySsoIdToken(cfg: SsoConfig, token: string, nonce: string): Promise<SsoIdentity> {
  const bad = (why: string) => new SsoError('sso_failed', why);
  const parts = token.split('.');
  if (parts.length !== 3) throw bad('Malformed ID token.');
  let header: { alg?: string; kid?: string }, claims: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch { throw bad('Malformed ID token.'); }
  const algs: Record<string, { imp: Parameters<typeof crypto.subtle.importKey>[2]; ver: Parameters<typeof crypto.subtle.verify>[0]; kty: string }> = {
    RS256: { imp: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, ver: 'RSASSA-PKCS1-v1_5', kty: 'RSA' },
    ES256: { imp: { name: 'ECDSA', namedCurve: 'P-256' }, ver: { name: 'ECDSA', hash: 'SHA-256' }, kty: 'EC' },
  };
  const alg = algs[String(header.alg)];
  if (!alg) throw bad('Unexpected token algorithm.'); // never "none", never HS256 with a public key
  const pick = (keys: Jwk[]) => keys.find((k) => k.kty === alg.kty && (header.kid ? k.kid === header.kid : true) && (!k.use || k.use === 'sig'));
  let jwk = pick(await keysOf(cfg.jwksUri));
  if (!jwk) jwk = pick(await keysOf(cfg.jwksUri, true)); // keys rotate
  if (!jwk) throw bad('Unknown signing key.');
  const { kid: _k, use: _u, key_ops: _o, alg: _a, ...pub } = jwk as Jwk & { use?: string };
  const key = await crypto.subtle.importKey('jwk', { ...pub, ext: true }, alg.imp, false, ['verify']).catch(() => null);
  if (!key) throw bad('Unusable signing key.');
  const ok = await crypto.subtle.verify(alg.ver, key, b64urlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw bad('Bad token signature.');

  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== cfg.issuer) throw bad('Wrong token issuer.');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(cfg.clientId) || (aud.length > 1 && claims.azp !== cfg.clientId)) throw bad('Token is for another app.');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW < now) throw bad('Token expired.');
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW > now) throw bad('Token from the future.');
  if (typeof claims.nonce !== 'string' || claims.nonce !== nonce) throw bad('Token nonce does not match.');
  if (typeof claims.sub !== 'string' || !claims.sub) throw bad('Token names nobody.');
  // The address: "email", or Entra's sign-in name when it is an address.
  const raw = typeof claims.email === 'string' ? claims.email : typeof claims.preferred_username === 'string' ? claims.preferred_username : '';
  const email = raw.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new SsoError('sso_no_email', 'The provider sent no email address.');
  if (claims.email_verified === false || claims.email_verified === 'false') throw new SsoError('email_unverified', 'The provider has not verified this email.');
  if (!cfg.domains.includes(email.split('@')[1])) throw new SsoError('sso_domain', 'This email is not in a domain the sign-in provider is set up for.');
  return { sub: claims.sub, email, name: typeof claims.name === 'string' ? claims.name.slice(0, 64) : '' };
}

/* ---------- settings (the site's owner) ---------- */
export async function handleSsoSettings(request: Request, env: Env, path: string, owner: boolean, audit: (action: string, detail: string) => Promise<void>): Promise<Response | null> {
  if (path !== '/api/admin/sso') return null;
  const redirectUri = new URL(request.url).origin + SSO_CALLBACK_PATH;
  if (request.method === 'GET') {
    const c = await ssoConfig(env);
    return json({ on: !!c, redirectUri, canEdit: owner, ...(c ? { label: c.label, issuer: c.issuer, clientId: c.clientId, domains: c.domains } : {}) });
  }
  // Setting up a provider decides who can sign in as anyone in its domains: owners only.
  if (!owner) return json({ error: 'Only an owner can set up single sign-on.' }, { status: 403 });
  await ensureSettings(env);
  if (request.method === 'DELETE') {
    await authDb(env).prepare('DELETE FROM settings WHERE key = ?').bind(KEY).run();
    clearSsoCache();
    await audit('sso_off', 'Single sign-on turned off');
    return json({ ok: true, on: false });
  }
  if (request.method !== 'PUT') return json({ error: 'Method not allowed' }, { status: 405 });
  const b = await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const label = String(b.label ?? '').trim().slice(0, 40) || 'your company';
  const clientId = String(b.clientId ?? '').trim();
  if (!clientId || clientId.length > 300) return json({ error: 'Add the app\'s client id.' }, { status: 400 });
  const domains = cleanDomains(b.domains);
  if (typeof domains === 'string') return json({ error: domains }, { status: 400 });
  const cur = await ssoConfig(env);
  const secret = typeof b.clientSecret === 'string' && b.clientSecret.trim() ? b.clientSecret.trim() : cur?.clientSecret || '';
  if (!secret || secret.length > 1000) return json({ error: 'Add the app\'s client secret.' }, { status: 400 });
  let found;
  try { found = await discover(String(b.issuer ?? '')); }
  catch (err) { return json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 }); }
  const stored = { label, issuer: found.issuer, clientId, domains, authorizationEndpoint: found.authorizationEndpoint, tokenEndpoint: found.tokenEndpoint, jwksUri: found.jwksUri, sealed: await seal(env, secret) };
  await authDb(env).prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(KEY, JSON.stringify(stored)).run();
  clearSsoCache();
  await audit('sso_on', `Single sign-on with ${label} (${found.issuer}) for ${domains.join(', ')}`);
  return json({ ok: true, on: true, label, issuer: found.issuer, clientId, domains, redirectUri });
}
