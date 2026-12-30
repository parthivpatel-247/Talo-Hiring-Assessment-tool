import type { Env } from '../types';
import { limitsOf, workspaceUsage } from './workspace-limits';
import { json } from './auth';
import { ensureOnce, authDb } from './db';

/**
 * A company workspace's own settings (src/lib/workspaces.ts), kept in its own database:
 *   - its OpenAI key (Talo's AI features run on the company's account),
 *   - its email provider, sender and key (invites, codes and results come from them),
 *   - its logo, shown with its name on its candidate and staff pages.
 * Keys are stored encrypted (AES-GCM, with a key derived from Talo's session secret and
 * the company's slug) and never sent back to a browser: the page sees only "set" and the
 * last 4 characters. Changing SESSION_SECRET makes stored keys unreadable: the company
 * enters them again.
 *
 *   GET /api/admin/workspace-settings   (manager, company hosts only)
 *   PUT /api/admin/workspace-settings   { openaiKey?, email?: { provider, from, key? } | null, logo?: dataURL | null }
 */
const CACHE_MS = 60_000;
const LOGO_MAX_BYTES = 80_000;
const PROVIDERS = new Set(['resend', 'sendgrid', 'gmail']);

interface Stored { openai?: string; email?: { provider: string; from: string; key: string }; logo?: string }
interface Plain { openaiKey: string | null; email: { provider: string; from: string; key: string } | null; logo: string | null }

async function ensureSettings(env: Env): Promise<void> {
  // The company's main database (staff and settings), also when its Writers team is open.
  await ensureOnce(authDb(env), 'settings-table', async () => {
    await authDb(env).prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  });
}

async function aesKey(env: Env): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(env.SESSION_SECRET)), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('talo-workspace-settings'), info: new TextEncoder().encode(String(env.WORKSPACE_SLUG)) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function seal(env: Env, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), new TextEncoder().encode(text)));
  return `v1.${b64(iv)}.${b64(ct)}`;
}
async function open(env: Env, sealed: string | undefined): Promise<string | null> {
  if (!sealed) return null;
  const [v, iv, ct] = sealed.split('.');
  if (v !== 'v1' || !iv || !ct) return null;
  try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await aesKey(env), unb64(ct))); }
  catch { return null; } // the session secret changed: the key has to be entered again
}

async function readStored(env: Env): Promise<Stored> {
  await ensureSettings(env);
  const row = await authDb(env).prepare("SELECT value FROM settings WHERE key = 'workspace'").first<{ value: string }>();
  try { return row ? JSON.parse(row.value) as Stored : {}; } catch { return {}; }
}

const cache = new Map<string, { at: number; plain: Plain }>();
export function clearWorkspaceSettingsCache(): void { cache.clear(); }

async function loadPlain(env: Env): Promise<Plain> {
  const slug = String(env.WORKSPACE_SLUG);
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.plain;
  const s = await readStored(env);
  const emailKey = s.email ? await open(env, s.email.key) : null;
  const plain: Plain = {
    openaiKey: await open(env, s.openai),
    email: s.email && emailKey ? { provider: s.email.provider, from: s.email.from, key: emailKey } : null,
    logo: s.logo ?? null,
  };
  cache.set(slug, { at: Date.now(), plain });
  return plain;
}

/** A company's environment with its own AI key and email sender in place. */
export async function applyWorkspaceSettings(env: Env): Promise<Env> {
  const p = await loadPlain(env);
  const out: Record<string, unknown> = { ...env };
  if (p.openaiKey) out.OPENAI_API_KEY = p.openaiKey;
  else if (String(env.WORKSPACE_SHARED_AI || '').toLowerCase() !== 'true') delete out.OPENAI_API_KEY;
  else out.WORKSPACE_AI_SHARED = 'true'; // counted against the company's monthly AI allowance
  if (p.email) { out.EMAIL_PROVIDER = p.email.provider; out.EMAIL_FROM = p.email.from; out.EMAIL_API_KEY = p.email.key; }
  return out as unknown as Env;
}

/** Name and logo for a company's pages (null on Hevo's own Talo). */
export async function workspaceBrand(env: Env): Promise<{ name: string; logo: string | null } | null> {
  if (!env.WORKSPACE_SLUG) return null;
  return { name: String(env.WORKSPACE_NAME || env.WORKSPACE_SLUG), logo: (await loadPlain(env)).logo };
}

const last4 = (s: string | null | undefined) => (s ? `…${s.slice(-4)}` : null);

function cleanLogo(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v !== 'string') return undefined;
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(v);
  if (!m) return undefined;
  let bytes: Uint8Array;
  try { bytes = unb64(m[2]); } catch { return undefined; }
  if (bytes.length < 50 || bytes.length > LOGO_MAX_BYTES) return undefined;
  const sig = (...b: number[]) => b.every((x, i) => bytes[i] === x);
  const ok = m[1] === 'png' ? sig(0x89, 0x50, 0x4e, 0x47) : m[1] === 'jpeg' ? sig(0xff, 0xd8, 0xff) : sig(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57;
  return ok ? v : undefined;
}

export async function handleWorkspaceSettingsRoute(
  request: Request, env: Env, path: string, role: string,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>
): Promise<Response | null> {
  if (path !== '/api/admin/workspace-settings') return null;
  if (!env.WORKSPACE_SLUG) return json({ error: 'Not found' }, { status: 404 });
  if (role !== 'manager') return json({ error: 'Workspace settings need manager access.' }, { status: 403 });
  if (request.method === 'GET') {
    const p = await loadPlain(env);
    return json({
      workspace: { slug: env.WORKSPACE_SLUG, name: env.WORKSPACE_NAME || env.WORKSPACE_SLUG },
      ai: { own: !!p.openaiKey, last4: last4(p.openaiKey), shared: !p.openaiKey && String(env.WORKSPACE_SHARED_AI || '').toLowerCase() === 'true' },
      email: p.email ? { provider: p.email.provider, from: p.email.from, keyLast4: last4(p.email.key) } : null,
      logo: p.logo,
      limits: limitsOf(env),
      usage: await workspaceUsage(env).catch(() => null),
    });
  }
  if (request.method !== 'PUT') return null;
  const b = await request.json<{ openaiKey?: unknown; email?: unknown; logo?: unknown }>().catch(() => ({} as Record<string, unknown>));
  const s = await readStored(env);
  const changed: string[] = [];
  if (b.openaiKey !== undefined) {
    if (b.openaiKey === null || b.openaiKey === '') { delete s.openai; changed.push('AI key removed'); }
    else if (typeof b.openaiKey !== 'string' || !/^sk-[A-Za-z0-9_\-]{16,300}$/.test(b.openaiKey.trim())) return json({ error: 'That doesn\'t look like an OpenAI API key (it starts with "sk-").' }, { status: 400 });
    else { s.openai = await seal(env, b.openaiKey.trim()); changed.push('AI key set'); }
  }
  if (b.email !== undefined) {
    if (b.email === null) { delete s.email; changed.push('email sender removed'); }
    else {
      const e = b.email as { provider?: unknown; from?: unknown; key?: unknown };
      const provider = String(e.provider || '').toLowerCase();
      const from = typeof e.from === 'string' ? e.from.trim() : '';
      if (!PROVIDERS.has(provider)) return json({ error: 'Email provider must be resend, sendgrid or gmail.' }, { status: 400 });
      if (!/^([^<>\r\n]{0,80}<)?[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>?$/.test(from) || from.length > 200) return json({ error: 'Sender must be an address, e.g. Hiring <hiring@acme.com>.' }, { status: 400 });
      let sealedKey = s.email?.key;
      if (typeof e.key === 'string' && e.key.trim()) {
        const key = e.key.trim();
        if (provider === 'gmail') {
          // Gmail: the JSON of a refresh token ({client_id, client_secret, refresh_token}) or of a service account key (docs/GO-LIVE.md).
          let k: Record<string, unknown> | null = null;
          try { k = key.length <= 6000 ? JSON.parse(key) : null; } catch { k = null; }
          const ok = !!k && ((typeof k.client_id === 'string' && typeof k.client_secret === 'string' && typeof k.refresh_token === 'string')
            || (typeof k.client_email === 'string' && typeof k.private_key === 'string'));
          if (!ok) return json({ error: 'For Gmail, paste the JSON with client_id, client_secret and refresh_token (or a service account key).' }, { status: 400 });
        } else if (key.length < 10 || key.length > 300) return json({ error: 'That email API key looks wrong.' }, { status: 400 });
        sealedKey = await seal(env, key);
      }
      // A key saved for another provider can't be reused for this one.
      if (sealedKey && s.email && s.email.provider !== provider && !(typeof e.key === 'string' && e.key.trim())) sealedKey = undefined;
      if (!sealedKey) return json({ error: 'Add the email provider\'s API key.' }, { status: 400 });
      s.email = { provider, from, key: sealedKey };
      changed.push(`email sender ${from}`);
    }
  }
  if (b.logo !== undefined) {
    const logo = cleanLogo(b.logo);
    if (logo === undefined) return json({ error: `The logo must be a PNG, JPEG or WebP under ${LOGO_MAX_BYTES / 1000} KB.` }, { status: 400 });
    if (logo === null) delete s.logo; else s.logo = logo;
    changed.push(logo ? 'logo set' : 'logo removed');
  }
  await authDb(env).prepare("INSERT INTO settings (key, value) VALUES ('workspace', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(s)).run();
  cache.delete(String(env.WORKSPACE_SLUG));
  await audit(env, 'workspace_settings', null, changed.join(', ') || 'no change');
  return json({ ok: true });
}
