import type { Env } from '../types';
import { json } from './auth';

/**
 * Google sign-in on company hosts (acme.<base>), with ONE redirect address registered in
 * Google: Hevo's own host. Google can't take a wildcard, so the company host sends the
 * browser to Google with redirect_uri = https://<GOOGLE_RELAY_HOST>/api/admin/auth/google/relay
 * and a state that says which company it is (signed). The relay checks the signature
 * and sends the browser on to that company's own callback with the code. The company
 * host then finishes exactly as Hevo's host does: its own state cookie, its own PKCE
 * verifier (so a code that leaks on the way is useless), its own staff accounts.
 *
 * On when WORKSPACE_GOOGLE = "true", GOOGLE_RELAY_HOST names Hevo's host, and Google is set
 * up on Hevo's site. docs/WORKSPACES.md has the one line to add in Google's console.
 */
const RELAY_PATH = '/api/admin/auth/google/relay';
const CALLBACK_PATH = '/api/admin/auth/google/callback';
const enc = new TextEncoder();
const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function mac(secret: string, text: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', k, enc.encode(text)));
}
export const relaySecret = (env: Env) => `${env.SESSION_SECRET}::google-relay`;

/** For workspaceEnv: what a company host needs to use the relay, or {} when it is off. */
export function relaySettings(env: Env): Record<string, string> {
  const host = String(env.GOOGLE_RELAY_HOST || '').trim().toLowerCase();
  if (String(env.WORKSPACE_GOOGLE || '').toLowerCase() !== 'true' || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return {};
  return {
    GOOGLE_CLIENT_ID: String(env.GOOGLE_CLIENT_ID), GOOGLE_CLIENT_SECRET: String(env.GOOGLE_CLIENT_SECRET),
    GOOGLE_REDIRECT_URI: `https://${host}${RELAY_PATH}`, GOOGLE_RELAY_SECRET: relaySecret(env),
  };
}

/** The state Google carries for a company host: "<slug>.<inner state>.<signature>". */
export async function relayState(env: Env, innerState: string): Promise<string> {
  const slug = String(env.WORKSPACE_SLUG);
  return `${slug}.${innerState}.${await mac(String(env.GOOGLE_RELAY_SECRET), `${slug}.${innerState}`)}`;
}

/** On Hevo's host: Google's answer for a company, forwarded to that company's callback. */
export async function handleGoogleRelay(request: Request, env: Env, companyHost: (slug: string) => Promise<string | null>): Promise<Response> {
  const bad = (why: string) => json({ error: why }, { status: 400 });
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, { status: 405 });
  const u = new URL(request.url);
  const m = /^([a-z][a-z0-9-]{1,30}[a-z0-9])\.([A-Za-z0-9_-]{20,100})\.([A-Za-z0-9_-]{43})$/.exec(u.searchParams.get('state') || '');
  if (!m) return bad('This sign-in link is not valid. Start again from your company\'s Talo page.');
  const [, slug, inner, sig] = m;
  const want = await mac(relaySecret(env), `${slug}.${inner}`);
  if (want.length !== sig.length || !crypto.subtle.timingSafeEqual(enc.encode(want), enc.encode(sig))) return bad('This sign-in link is not valid. Start again from your company\'s Talo page.');
  const host = await companyHost(slug);
  if (!host) return bad('That company workspace was not found.');
  const out = new URLSearchParams({ state: inner });
  for (const k of ['code', 'error']) { const v = u.searchParams.get(k); if (v) out.set(k, v.slice(0, 2048)); }
  return new Response(null, { status: 302, headers: { Location: `https://${host}${CALLBACK_PATH}?${out}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
