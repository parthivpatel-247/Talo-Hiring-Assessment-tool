import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce } from './db';
import { createInvite, ensureSigninSchema } from './signin';
import { applyWorkspaceSettings } from './workspace-settings';

/**
 * Company workspaces (outside companies), OFF unless WORKSPACES_ENABLED = "true".
 * Design and the steps to add a company: docs/WORKSPACES.md.
 *
 * Each company gets its own D1 database, bound to this Worker as DB_CO_<NAME> in
 * wrangler.toml, and its own host: <slug>.<WORKSPACE_BASE_DOMAIN>. The `workspaces`
 * table in Hevo's main database maps the slug to the binding. A request on a company
 * host runs with that company's database for everything: its candidates, questions,
 * staff accounts and sessions. Hevo's own settings that must not reach another
 * company (Hevo's manager and panel logins, Google sign-in, Hevo's email sender, the
 * Writers database, the interview tool) are removed from its environment.
 *
 * Off (the default): resolveWorkspace returns null without touching the database, and
 * Talo behaves exactly as before.
 */
export const RESERVED_SLUGS = new Set(['www', 'admin', 'api', 'app', 'staging', 'talo', 'hevo', 'mail', 'static']);
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const BINDING_RE = /^DB_CO_[A-Z0-9_]{1,40}$/;
const CACHE_MS = 60_000;

// Settings a company workspace never inherits from Hevo's deploy.
const NOT_INHERITED = [
  'ADMIN_EMAIL', 'ADMIN_PASSWORD', 'PANEL_EMAIL', 'PANEL_PASSWORD', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
  'EMAIL_PROVIDER', 'EMAIL_FROM', 'EMAIL_API_KEY', 'INTERVIEW_TOOL_URL', 'INTERVIEW_TOOL_KEY', 'INTERVIEW_TOOL_WEBHOOK_SECRET',
  'DB_WRITERS', 'COLLEGES', 'TEAM', 'PLATFORM_KEY',
];

export interface WorkspaceRow { slug: string; name: string; db_binding: string; status: string }

export function workspacesOn(env: Env): boolean {
  return String(env.WORKSPACES_ENABLED || '').toLowerCase() === 'true' && !!baseDomain(env);
}
function baseDomain(env: Env): string | null {
  const d = String(env.WORKSPACE_BASE_DOMAIN || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) ? d : null;
}

/** The workspace slug a host names, or null for Hevo's own host. */
export function slugFromHost(host: string, base: string): string | null {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  if (!h.endsWith('.' + base)) return null;
  const sub = h.slice(0, -(base.length + 1));
  return sub && !sub.includes('.') ? sub : null;
}

export async function ensureWorkspaceTable(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'workspaces', async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS workspaces (
         slug TEXT PRIMARY KEY,
         name TEXT NOT NULL,
         db_binding TEXT NOT NULL UNIQUE,
         status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
         created_at TEXT NOT NULL DEFAULT (datetime('now')))`
    ).run();
  });
}

const cache = new Map<string, { row: WorkspaceRow | null; at: number }>();
async function lookup(env: Env, slug: string): Promise<WorkspaceRow | null> {
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.row;
  await ensureWorkspaceTable(env);
  const row = await env.DB.prepare('SELECT slug, name, db_binding, status FROM workspaces WHERE slug = ?').bind(slug).first<WorkspaceRow>();
  cache.set(slug, { row: row ?? null, at: Date.now() });
  return row ?? null;
}
export function clearWorkspaceCache(): void { cache.clear(); }

function isD1(v: unknown): v is D1Database {
  return !!v && typeof (v as D1Database).prepare === 'function' && typeof (v as D1Database).batch === 'function';
}

/** The environment for one company: its database for everything, Hevo-only settings removed. */
export function workspaceEnv(env: Env, ws: WorkspaceRow): Env | null {
  if (!BINDING_RE.test(ws.db_binding)) return null;
  const db = (env as unknown as Record<string, unknown>)[ws.db_binding];
  if (!isD1(db) || db === env.DB || db === env.DB_WRITERS) return null; // never Hevo's own databases
  const out: Record<string, unknown> = { ...env };
  for (const k of NOT_INHERITED) delete out[k];
  for (const k of Object.keys(out)) if (k.startsWith('WRITERS_') || k.startsWith('DB_CO_')) delete out[k];
  out.DB = db;
  out.AUTH_DB = db;
  out.TEAM_ID = 'support';
  out.WORKSPACE_SLUG = ws.slug;
  out.WORKSPACE_NAME = ws.name;
  // Sessions and candidate tokens signed for one company are worthless on another.
  out.SESSION_SECRET = `${env.SESSION_SECRET}::workspace::${ws.slug}`;
  return out as unknown as Env;
}

/**
 * For a request: null = Hevo's own Talo (or workspaces off); a Response = refuse
 * (unknown or suspended company); an Env = run the request as that company.
 */
export async function resolveWorkspace(request: Request, env: Env): Promise<Env | Response | null> {
  if (!workspacesOn(env)) return null;
  const slug = slugFromHost(new URL(request.url).host, baseDomain(env)!);
  if (!slug) return null;
  const notFound = () => json({ error: 'No Talo workspace here.' }, { status: 404 });
  if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) return notFound();
  const ws = await lookup(env, slug);
  if (!ws) return notFound();
  if (ws.status !== 'active') return json({ error: 'This workspace is paused. Contact Talo support.' }, { status: 403 });
  const wenv = workspaceEnv(env, ws);
  if (!wenv) return json({ error: 'This workspace is not set up yet.' }, { status: 503 });
  // Its own AI key and email sender (src/lib/workspace-settings.ts); Hevo's AI key only
  // if WORKSPACE_SHARED_AI = "true".
  return applyWorkspaceSettings(wenv);
}

/** Every active company, for the nightly clean-up. */
export async function activeWorkspaceEnvs(env: Env): Promise<Env[]> {
  if (!workspacesOn(env)) return [];
  await ensureWorkspaceTable(env);
  const rows = (await env.DB.prepare("SELECT slug, name, db_binding, status FROM workspaces WHERE status = 'active'").all<WorkspaceRow>()).results ?? [];
  return rows.map((r) => workspaceEnv(env, r)).filter((e): e is Env => !!e);
}

/**
 * Hevo's platform routes, on Hevo's own host, with Authorization: Bearer PLATFORM_KEY:
 *   GET  /api/platform/workspaces                       list
 *   POST /api/platform/workspaces { slug, name, binding } register a company (its database must already be bound)
 *   POST /api/platform/workspaces/:slug/status { status: active|suspended }
 *   POST /api/platform/workspaces/:slug/owner-invite { email } → a one-use link for the company's first manager
 */
export async function handlePlatformRoute(request: Request, env: Env, path: string): Promise<Response> {
  if (!workspacesOn(env) || !env.PLATFORM_KEY || String(env.PLATFORM_KEY).length < 24) return json({ error: 'Not found' }, { status: 404 });
  const auth = request.headers.get('Authorization') || '';
  if (!(await sameSecret(auth, `Bearer ${env.PLATFORM_KEY}`))) return json({ error: 'Unauthorized' }, { status: 401 });
  await ensureWorkspaceTable(env);
  if (path === '/api/platform/workspaces' && request.method === 'GET') {
    const rows = (await env.DB.prepare('SELECT slug, name, db_binding, status, created_at FROM workspaces ORDER BY created_at').all()).results ?? [];
    return json({ workspaces: rows.map((r) => ({ ...r, bound: isD1((env as unknown as Record<string, unknown>)[String(r.db_binding)]) })) });
  }
  if (path === '/api/platform/workspaces' && request.method === 'POST') {
    const b = await request.json<{ slug?: unknown; name?: unknown; binding?: unknown }>().catch(() => ({} as Record<string, unknown>));
    const slug = String(b.slug || '').toLowerCase(), name = String(b.name || '').trim().slice(0, 100), binding = String(b.binding || '');
    if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) return json({ error: 'slug: 3–32 lowercase letters, digits or hyphens, starting with a letter, not reserved.' }, { status: 400 });
    if (!name) return json({ error: 'name is required.' }, { status: 400 });
    if (!workspaceEnv(env, { slug, name, db_binding: binding, status: 'active' })) return json({ error: `binding must be a D1 database bound to this Worker as DB_CO_<NAME> (not Hevo's own). Add it to wrangler.toml and deploy first.` }, { status: 400 });
    const r = await env.DB.prepare('INSERT OR IGNORE INTO workspaces (slug, name, db_binding) VALUES (?, ?, ?)').bind(slug, name, binding).run();
    if (!r.meta?.changes) return json({ error: 'That slug or database is already used by a workspace.' }, { status: 409 });
    clearWorkspaceCache();
    return json({ ok: true, slug, url: `https://${slug}.${baseDomain(env)}/admin/` });
  }
  const m = path.match(/^\/api\/platform\/workspaces\/([a-z0-9-]+)\/(status|owner-invite)$/);
  if (m && request.method === 'POST') {
    const ws = await env.DB.prepare('SELECT slug, name, db_binding, status FROM workspaces WHERE slug = ?').bind(m[1]).first<WorkspaceRow>();
    if (!ws) return json({ error: 'Not found' }, { status: 404 });
    const b = await request.json<{ status?: unknown; email?: unknown }>().catch(() => ({} as Record<string, unknown>));
    if (m[2] === 'status') {
      if (b.status !== 'active' && b.status !== 'suspended') return json({ error: 'status must be active or suspended.' }, { status: 400 });
      await env.DB.prepare('UPDATE workspaces SET status = ? WHERE slug = ?').bind(b.status, ws.slug).run();
      clearWorkspaceCache();
      return json({ ok: true, status: b.status });
    }
    const email = String(b.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return json({ error: 'A valid email is required.' }, { status: 400 });
    const wenv = workspaceEnv(env, ws);
    if (!wenv) return json({ error: 'The workspace database is not bound to this Worker.' }, { status: 503 });
    await ensureSigninSchema(wenv);
    const { invite, token } = await createInvite(wenv, email, 'manager', 'Talo platform');
    return json({ ok: true, link: `https://${ws.slug}.${baseDomain(env)}/admin/#invite=${token}`, expiresAt: invite.expires_at });
  }
  return json({ error: 'Not found' }, { status: 404 });
}

async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))));
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
