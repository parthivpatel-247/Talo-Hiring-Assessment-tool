import type { Env } from '../types';

/**
 * Google sign-in for staff (OpenID Connect, authorization-code flow with PKCE).
 *
 *   1. start:    Talo makes a random state, nonce and PKCE verifier, keeps them in a
 *                short-lived signed cookie, and sends the browser to Google.
 *   2. callback: Google sends the browser back with a code and the state. Talo checks
 *                the state against the cookie, swaps the code (with the verifier and the
 *                client secret) for an ID token, and checks the token: signature by
 *                Google's published keys, issuer, audience = our client id, not expired,
 *                the nonce from step 1, and a verified email.
 *
 * The account is then matched by Google's permanent user id (`sub`), not by email:
 * an email address can change hands, the id can't. Nothing here is ever sent to a
 * candidate. Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (wrangler secret put).
 */

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CLOCK_SKEW_SECONDS = 60;

export function googleConfigured(env: Env): boolean {
  return !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

/* ---- base64url helpers ---- */
export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
export async function sha256b64url(text: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

/** The URL that sends the browser to Google's account chooser. */
export async function googleAuthUrl(env: Env, opts: { redirectUri: string; state: string; nonce: string; verifier: string; loginHint?: string | null }): Promise<string> {
  const p = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID || '',
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: opts.state,
    nonce: opts.nonce,
    code_challenge: await sha256b64url(opts.verifier),
    code_challenge_method: 'S256',
    // Shared lab and invigilator laptops: always show the account chooser.
    prompt: 'select_account',
  });
  if (opts.loginHint) p.set('login_hint', opts.loginHint);
  return `${GOOGLE_AUTH_URL}?${p.toString()}`;
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string;
  hd: string | null; // Google Workspace domain, when the account belongs to one
}

export class GoogleSignInError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/** Swap the authorization code for an ID token and check it. */
export async function googleExchange(env: Env, opts: { code: string; verifier: string; redirectUri: string; nonce: string }): Promise<GoogleIdentity> {
  const body = new URLSearchParams({
    code: opts.code,
    client_id: env.GOOGLE_CLIENT_ID || '',
    client_secret: env.GOOGLE_CLIENT_SECRET || '',
    redirect_uri: opts.redirectUri,
    grant_type: 'authorization_code',
    code_verifier: opts.verifier,
  });
  let res: Response;
  try {
    res = await fetch(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  } catch {
    throw new GoogleSignInError('google_failed', 'Could not reach Google.');
  }
  if (!res.ok) {
    // Google's error body names the reason (e.g. invalid_grant); it is logged, never shown.
    console.error('Google token exchange failed', res.status, (await res.text().catch(() => '')).slice(0, 300));
    throw new GoogleSignInError('google_failed', 'Google refused the sign-in.');
  }
  const data = await res.json<{ id_token?: unknown }>().catch(() => ({} as { id_token?: unknown }));
  if (typeof data.id_token !== 'string') throw new GoogleSignInError('google_failed', 'Google sent no ID token.');
  return verifyGoogleIdToken(env, data.id_token, opts.nonce);
}

/* ---- Google's signing keys, cached per Worker instance ---- */
type Jwk = JsonWebKey & { kid?: string; alg?: string };
let jwksCache: { keys: Jwk[]; until: number } | null = null;
export function resetGoogleKeyCache(): void { jwksCache = null; }

async function googleKeys(force = false): Promise<Jwk[]> {
  if (!force && jwksCache && jwksCache.until > Date.now()) return jwksCache.keys;
  const res = await fetch(GOOGLE_JWKS_URL);
  if (!res.ok) throw new GoogleSignInError('google_failed', 'Could not load Google\'s signing keys.');
  const data = await res.json<{ keys?: Jwk[] }>();
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('Cache-Control') || '')?.[1]) || 3600;
  jwksCache = { keys: Array.isArray(data.keys) ? data.keys : [], until: Date.now() + Math.min(maxAge, 6 * 3600) * 1000 };
  return jwksCache.keys;
}

/** Checks a Google ID token completely and returns who it names. Exported for tests. */
export async function verifyGoogleIdToken(env: Env, idToken: string, expectedNonce: string): Promise<GoogleIdentity> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new GoogleSignInError('google_failed', 'Malformed ID token.');
  let header: { alg?: string; kid?: string }, claims: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch {
    throw new GoogleSignInError('google_failed', 'Malformed ID token.');
  }
  if (header.alg !== 'RS256' || !header.kid) throw new GoogleSignInError('google_failed', 'Unexpected token algorithm.');
  let jwk = (await googleKeys()).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await googleKeys(true)).find((k) => k.kid === header.kid); // keys rotate
  if (!jwk) throw new GoogleSignInError('google_failed', 'Unknown signing key.');
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new GoogleSignInError('google_failed', 'Bad token signature.');

  const now = Math.floor(Date.now() / 1000);
  if (!ISSUERS.has(String(claims.iss))) throw new GoogleSignInError('google_failed', 'Wrong token issuer.');
  if (claims.aud !== env.GOOGLE_CLIENT_ID) throw new GoogleSignInError('google_failed', 'Token is for another app.');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS < now) throw new GoogleSignInError('google_failed', 'Token expired.');
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_SECONDS > now) throw new GoogleSignInError('google_failed', 'Token from the future.');
  if (typeof claims.nonce !== 'string' || claims.nonce !== expectedNonce) throw new GoogleSignInError('google_failed', 'Token nonce does not match.');
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  if (typeof claims.sub !== 'string' || !claims.sub || typeof claims.email !== 'string' || !verified) {
    throw new GoogleSignInError('email_unverified', 'Google has not verified this email.');
  }
  return {
    sub: claims.sub,
    email: claims.email.trim().toLowerCase(),
    name: typeof claims.name === 'string' ? claims.name.slice(0, 64) : '',
    hd: typeof claims.hd === 'string' ? claims.hd.toLowerCase() : null,
  };
}
