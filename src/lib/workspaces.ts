import type { Env } from '../types';
import { json } from './auth';
import { addColumnTo, ensureOnce } from './db';
import { cleanLimits, parseLimits, workspaceUsage, workspaceUsageQuick, ensureUsage, type WorkspaceLimits } from './workspace-limits';
import { sendEmail, emailConfigured, htmlEscape } from './email';
import { relaySettings, handleGoogleRelay } from './google-relay';
const asHtml = (text: string) => text.split('\n\n').map((para) => `<p>${htmlEscape(para).replace(/\n/g, '<br>').replace(/(https:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}</p>`).join('');
import { createInvite, ensureSigninSchema } from './signin';
import { applyWorkspaceSettings } from './workspace-settings';
import { signupLimited } from './ratelimit';
import { ensureBilling, handleBilling, parsePlan } from './billing';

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
/** A company's Writers team database (optional): bound as DB_CW_<NAME>, with the Writers migrations. */
const WRITERS_BINDING_RE = /^DB_CW_[A-Z0-9_]{1,40}$/;
const CACHE_MS = 60_000;

// Settings a company workspace never inherits from Hevo's deploy.
const NOT_INHERITED = [
  'ADMIN_EMAIL', 'ADMIN_PASSWORD', 'PANEL_EMAIL', 'PANEL_PASSWORD', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
  'EMAIL_PROVIDER', 'EMAIL_FROM', 'EMAIL_API_KEY', 'INTERVIEW_TOOL_URL', 'INTERVIEW_TOOL_KEY', 'INTERVIEW_TOOL_WEBHOOK_SECRET',
  'DB_WRITERS', 'COLLEGES', 'TEAM', 'PLATFORM_KEY',
];

export interface WorkspaceRow { slug: string; name: string; db_binding: string; status: string; limits?: string | null; writers_binding?: string | null; contact_email?: string | null }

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
    // Added later: the company's limits (JSON) and who to contact there.
    await addColumnTo(env.DB, 'ALTER TABLE workspaces ADD COLUMN limits TEXT');
    await addColumnTo(env.DB, 'ALTER TABLE workspaces ADD COLUMN contact_email TEXT');
    await addColumnTo(env.DB, 'ALTER TABLE workspaces ADD COLUMN writers_binding TEXT'); // its Writers team, if it has one
  });
}

const cache = new Map<string, { row: WorkspaceRow | null; at: number }>();
async function lookup(env: Env, slug: string): Promise<WorkspaceRow | null> {
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.row;
  await ensureWorkspaceTable(env);
  const row = await env.DB.prepare('SELECT slug, name, db_binding, status, limits, writers_binding, contact_email FROM workspaces WHERE slug = ?').bind(slug).first<WorkspaceRow>();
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
  // Its Writers team (optional): a second database, so the company gets both teams the
  // way Hevo's own Talo has them (lib/teams.ts). Staff and sessions stay in the main one.
  let wdb: unknown = null;
  if (ws.writers_binding) {
    wdb = WRITERS_BINDING_RE.test(ws.writers_binding) ? (env as unknown as Record<string, unknown>)[ws.writers_binding] : null;
    if (!isD1(wdb) || wdb === env.DB || wdb === env.DB_WRITERS || wdb === db) return null;
  }
  const out: Record<string, unknown> = { ...env };
  for (const k of NOT_INHERITED) delete out[k];
  for (const k of Object.keys(out)) if ((!wdb && k.startsWith('WRITERS_')) || k.startsWith('DB_CO_') || k.startsWith('DB_CW_')) delete out[k];
  out.DB = db;
  out.AUTH_DB = db;
  if (wdb) out.DB_WRITERS = wdb; // two teams: no TEAM_ID, so teamEnv() picks the team per request
  else out.TEAM_ID = 'support';
  // The company's first manager (the contact) is its owner: every team, like Hevo's main manager.
  if (ws.contact_email) out.WORKSPACE_OWNER_EMAIL = ws.contact_email;
  out.WORKSPACE_SLUG = ws.slug;
  out.WORKSPACE_NAME = ws.name;
  out.WORKSPACE_LIMITS = JSON.stringify(parseLimits(ws.limits));
  // Google sign-in through Hevo's host, when switched on (lib/google-relay.ts).
  Object.assign(out, relaySettings(env));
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
  const rows = (await env.DB.prepare("SELECT slug, name, db_binding, status, limits, writers_binding, contact_email FROM workspaces WHERE status = 'active'").all<WorkspaceRow>()).results ?? [];
  return rows.map((r) => workspaceEnv(env, r)).filter((e): e is Env => !!e);
}

/** Writers-team databases (DB_CW_*) no company uses yet. */
function freeWritersBindings(env: Env, used: Set<string>): string[] {
  return Object.keys(env as unknown as Record<string, unknown>)
    .filter((k) => WRITERS_BINDING_RE.test(k) && !used.has(k) && isD1((env as unknown as Record<string, unknown>)[k]))
    .sort();
}
/** A Writers database must have the Writers tables (migrations-docs applied). */
async function hasWritersTables(db: D1Database): Promise<boolean> {
  try { await db.prepare('SELECT COUNT(*) FROM attempt_events').first(); await db.prepare('SELECT COUNT(*) FROM candidates').first(); return true; } catch { return false; }
}

/** D1 databases bound as DB_CO_* that no workspace uses yet: the pool new companies get. */
function freeBindings(env: Env, used: Set<string>): string[] {
  return Object.keys(env as unknown as Record<string, unknown>)
    .filter((k) => BINDING_RE.test(k) && !used.has(k) && isD1((env as unknown as Record<string, unknown>)[k]))
    .sort();
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function cleanSlug(v: unknown): string | null {
  const s = String(v ?? '').trim().toLowerCase();
  return SLUG_RE.test(s) && !RESERVED_SLUGS.has(s) ? s : null;
}
const SLUG_HELP = 'The address name: 3–32 lowercase letters, digits or hyphens, starting with a letter (not www, admin, api, …).';

/** A company's database must have Talo's tables (migrations applied) before it is used. */
async function hasTables(db: D1Database): Promise<boolean> {
  try { await db.prepare('SELECT COUNT(*) FROM candidates').first(); return true; } catch { return false; }
}

interface Actor { who: string; origin: string }

/**
 * Everything Hevo's platform admin can do, shared by the Platform page (Hevo's site
 * owner, signed in on Hevo's host: /api/admin/platform/…) and the bearer-key API
 * (/api/platform/…). `sub` is the path after that prefix.
 *
 *   GET  /workspaces                          companies with usage and limits, free databases, sign-up requests
 *   POST /workspaces { slug, name, binding?, contactEmail?, limits? }  add a company (binding: the first free database if not given)
 *   POST /workspaces/:slug/status { status }  active | suspended
 *   PUT  /workspaces/:slug/limits { limits }
 *   POST /workspaces/:slug/owner-invite { email, send? }  a one-use link for the company's first manager
 *   POST /requests/:id/approve { slug?, name?, binding?, limits? }  creates the company and emails its owner invite
 *   POST /requests/:id/decline
 */
async function platformAction(request: Request, env: Env, sub: string, actor: Actor): Promise<Response> {
  await ensureWorkspaceTable(env);
  await ensureSignupTable(env);
  await ensureBilling(env);
  const on = workspacesOn(env);
  const base = baseDomain(env);
  const method = request.method;
  const body = async () => (method === 'GET' ? {} : await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>)));

  if (sub === '/workspaces' && method === 'GET') {
    const rows = (await env.DB.prepare('SELECT slug, name, db_binding, status, limits, writers_binding, contact_email, billing, created_at FROM workspaces ORDER BY created_at').all<WorkspaceRow & { contact_email: string | null; billing: string | null; created_at: string }>()).results ?? [];
    const used = new Set(rows.map((r) => r.db_binding));
    const workspaces = await Promise.all(rows.map(async (r, i) => {
      const wenv = workspaceEnv(env, r);
      let usage = null;
      // One statement per company (the first 30), so the page stays inside the per-request limit.
      if (wenv && i < 30) usage = (await workspaceUsageQuick(wenv)) ?? ((await hasTables(wenv.DB)) ? await workspaceUsage(wenv).catch(() => null) : null);
      return { slug: r.slug, name: r.name, db_binding: r.db_binding, writers_binding: r.writers_binding ?? null, status: r.status, contact_email: r.contact_email, created_at: r.created_at, bound: !!wenv, ready: !!usage, limits: parseLimits(r.limits), billing: parsePlan(r.billing), usage, url: base ? `https://${r.slug}.${base}/admin/` : null };
    }));
    const requests = (await env.DB.prepare("SELECT id, company, slug, contact_name, email, size, note, status, created_at, decided_at, decided_by FROM workspace_requests ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 50").all()).results ?? [];
    return json({
      on, baseDomain: base, enabledFlag: String(env.WORKSPACES_ENABLED || '').toLowerCase() === 'true',
      sharedAi: String(env.WORKSPACE_SHARED_AI || '').toLowerCase() === 'true', emailReady: emailConfigured(env),
      workspaces, free: freeBindings(env, used), requests,
      freeWriters: freeWritersBindings(env, new Set(rows.map((r) => r.writers_binding).filter((x): x is string => !!x))),
    });
  }
  if (!on) return json({ error: 'Company workspaces are not switched on yet: set WORKSPACES_ENABLED = "true" and WORKSPACE_BASE_DOMAIN (docs/WORKSPACES.md).' }, { status: 409 });

  const create = async (b: Record<string, unknown>): Promise<{ ws: WorkspaceRow } | { error: string; status: number }> => {
    const slug = cleanSlug(b.slug);
    const name = String(b.name ?? '').trim().slice(0, 100);
    if (!slug) return { error: SLUG_HELP, status: 400 };
    if (!name) return { error: 'The company name is required.', status: 400 };
    const contact = String(b.contactEmail ?? '').trim().toLowerCase();
    if (contact && (!EMAIL_RE.test(contact) || contact.length > 200)) return { error: 'The contact email looks wrong.', status: 400 };
    const used = new Set(((await env.DB.prepare('SELECT db_binding FROM workspaces').all<{ db_binding: string }>()).results ?? []).map((r) => r.db_binding));
    const binding = b.binding ? String(b.binding) : freeBindings(env, used)[0];
    if (!binding) return { error: 'No free company database. Create one, bind it as DB_CO_<NAME> in wrangler.toml, apply the migrations and deploy (docs/WORKSPACES.md).', status: 409 };
    const ws: WorkspaceRow = { slug, name, db_binding: binding, status: 'active', limits: JSON.stringify(cleanLimits(b.limits)) };
    const wenv = workspaceEnv(env, ws);
    if (!wenv) return { error: "binding must be a D1 database bound to this Worker as DB_CO_<NAME> (not Hevo's own). Add it to wrangler.toml and deploy first.", status: 400 };
    if (!(await hasTables(wenv.DB))) return { error: `${binding} has no Talo tables yet. Run: npx wrangler d1 migrations apply <its database name> --remote`, status: 409 };
    const r = await env.DB.prepare('INSERT OR IGNORE INTO workspaces (slug, name, db_binding, limits, contact_email) VALUES (?, ?, ?, ?, ?)').bind(slug, name, binding, ws.limits, contact || null).run();
    if (!r.meta?.changes) return { error: 'That address name or database is already used by a company.', status: 409 };
    // The tables the Platform page counts from, so its one-statement usage works from day one.
    await ensureSigninSchema(wenv).catch(() => {});
    await ensureUsage(wenv).catch(() => {});
    clearWorkspaceCache();
    return { ws };
  };
  const ownerInvite = async (ws: WorkspaceRow, email: string, send: boolean) => {
    const wenv = workspaceEnv(env, ws)!;
    await ensureSigninSchema(wenv);
    const { invite, token } = await createInvite(wenv, email, 'manager', 'Talo platform');
    const link = `https://${ws.slug}.${base}/admin/#invite=${token}`;
    let emailed = false;
    if (send) {
      // Sent with Hevo's sender: the company has no sender of its own yet.
      const text = `Hello,\n\nYour Talo workspace for ${ws.name} is ready. Open this link to set up your manager account (it works once, for 7 days):\n\n${link}\n\nYour workspace's address is https://${ws.slug}.${base}/admin/.\n\nTalo by Hevo`;
      emailed = await sendEmail(env, { to: email, subject: `Your Talo workspace for ${ws.name} is ready`, text, html: asHtml(text), idempotencyKey: `talo-ws-owner/${ws.slug}/${invite.id}` }).catch(() => false);
    }
    return { link, expiresAt: invite.expires_at, emailed };
  };

  if (sub === '/workspaces' && method === 'POST') {
    const b = await body();
    const made = await create(b);
    if ('error' in made) return json({ error: made.error }, { status: made.status });
    await platformAudit(env, actor, 'workspace_add', `${made.ws.slug} (${made.ws.name}) on ${made.ws.db_binding}`);
    return json({ ok: true, slug: made.ws.slug, binding: made.ws.db_binding, url: `https://${made.ws.slug}.${base}/admin/` });
  }

  const wm = sub.match(/^\/workspaces\/([a-z0-9-]+)\/(status|owner-invite|limits|writers)$/);
  if (wm) {
    const ws = await env.DB.prepare('SELECT slug, name, db_binding, status, limits, writers_binding, contact_email FROM workspaces WHERE slug = ?').bind(wm[1]).first<WorkspaceRow>();
    if (!ws) return json({ error: 'Not found' }, { status: 404 });
    const b = await body();
    if (wm[2] === 'status' && method === 'POST') {
      if (b.status !== 'active' && b.status !== 'suspended') return json({ error: 'status must be active or suspended.' }, { status: 400 });
      await env.DB.prepare('UPDATE workspaces SET status = ? WHERE slug = ?').bind(b.status, ws.slug).run();
      clearWorkspaceCache();
      await platformAudit(env, actor, 'workspace_status', `${ws.slug}: ${b.status}`);
      return json({ ok: true, status: b.status });
    }
    // Give the company a Writers team: the next free DB_CW_* database (or the one named).
    if (wm[2] === 'writers' && method === 'POST') {
      if (ws.writers_binding) return json({ error: 'This company already has a Writers team.' }, { status: 409 });
      const used = new Set(((await env.DB.prepare('SELECT writers_binding FROM workspaces WHERE writers_binding IS NOT NULL').all<{ writers_binding: string }>()).results ?? []).map((r) => r.writers_binding));
      const binding = b.binding ? String(b.binding) : freeWritersBindings(env, used)[0];
      if (!binding) return json({ error: 'No free Writers database. Create one, bind it as DB_CW_<NAME>, apply the Writers migrations (migrations-docs) and deploy (docs/WORKSPACES.md).' }, { status: 409 });
      if (!WRITERS_BINDING_RE.test(binding) || used.has(binding)) return json({ error: 'binding must be a free DB_CW_<NAME> database.' }, { status: 400 });
      const next = { ...ws, writers_binding: binding };
      const wenv = workspaceEnv(env, next);
      if (!wenv) return json({ error: `${binding} is not bound to this Worker as a separate database.` }, { status: 400 });
      if (!(await hasWritersTables(wenv.DB_WRITERS as D1Database))) return json({ error: `${binding} has no Writers tables yet. Run: npx wrangler d1 migrations apply <its database name> --remote (with migrations_dir = "migrations-docs")` }, { status: 409 });
      await env.DB.prepare('UPDATE workspaces SET writers_binding = ? WHERE slug = ? AND writers_binding IS NULL').bind(binding, ws.slug).run();
      clearWorkspaceCache();
      await platformAudit(env, actor, 'workspace_writers_team', `${ws.slug}: Writers team on ${binding}`);
      return json({ ok: true, binding });
    }
    if (wm[2] === 'limits' && method === 'PUT') {
      const limits: WorkspaceLimits = cleanLimits(b.limits, parseLimits(ws.limits));
      await env.DB.prepare('UPDATE workspaces SET limits = ? WHERE slug = ?').bind(JSON.stringify(limits), ws.slug).run();
      clearWorkspaceCache();
      await platformAudit(env, actor, 'workspace_limits', `${ws.slug}: ${limits.candidatesPerMonth} candidates/month, ${limits.staff} staff, ${limits.aiCallsPerMonth} shared AI calls/month`);
      return json({ ok: true, limits });
    }
    if (wm[2] === 'owner-invite' && method === 'POST') {
      const email = String(b.email ?? '').trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 200) return json({ error: 'A valid email is required.' }, { status: 400 });
      if (!workspaceEnv(env, ws)) return json({ error: 'The workspace database is not bound to this Worker.' }, { status: 503 });
      const inv = await ownerInvite(ws, email, b.send === true);
      await env.DB.prepare('UPDATE workspaces SET contact_email = COALESCE(contact_email, ?) WHERE slug = ?').bind(email, ws.slug).run(); // the owner
      clearWorkspaceCache();
      await platformAudit(env, actor, 'workspace_owner_invite', `${ws.slug}: ${email}${inv.emailed ? ' (emailed)' : ''}`);
      return json({ ok: true, ...inv });
    }
  }

  // Bills (lib/billing.ts): plans, monthly figures, paid or not.
  const billRes = await handleBilling(request, env, sub, { companyEnv: (w) => workspaceEnv(env, w as WorkspaceRow), audit: (a, d) => platformAudit(env, actor, a, d), who: actor.who });
  if (billRes) return billRes;

  const rm = sub.match(/^\/requests\/([a-z0-9-]+)\/(approve|decline)$/);
  if (rm && method === 'POST') {
    const req = await env.DB.prepare("SELECT * FROM workspace_requests WHERE id = ? AND status = 'pending'").bind(rm[1]).first<SignupRow>();
    if (!req) return json({ error: 'That request was not found or is already decided.' }, { status: 404 });
    const now = new Date().toISOString();
    if (rm[2] === 'decline') {
      await env.DB.prepare("UPDATE workspace_requests SET status = 'declined', decided_at = ?, decided_by = ? WHERE id = ?").bind(now, actor.who, req.id).run();
      await platformAudit(env, actor, 'workspace_request_declined', `${req.company} (${req.email})`);
      return json({ ok: true });
    }
    const b = await body();
    const made = await create({ slug: b.slug ?? req.slug, name: b.name ?? req.company, binding: b.binding, contactEmail: req.email, limits: b.limits });
    if ('error' in made) return json({ error: made.error }, { status: made.status });
    await env.DB.prepare("UPDATE workspace_requests SET status = 'approved', slug = ?, decided_at = ?, decided_by = ? WHERE id = ?").bind(made.ws.slug, now, actor.who, req.id).run();
    const inv = await ownerInvite(made.ws, req.email, true);
    await platformAudit(env, actor, 'workspace_request_approved', `${req.company} → ${made.ws.slug} on ${made.ws.db_binding}; owner invite to ${req.email}${inv.emailed ? ' (emailed)' : ''}`);
    return json({ ok: true, slug: made.ws.slug, url: `https://${made.ws.slug}.${base}/admin/`, ...inv });
  }
  return json({ error: 'Not found' }, { status: 404 });
}

async function platformAudit(env: Env, actor: Actor, action: string, detail: string): Promise<void> {
  await env.DB.prepare('INSERT INTO admin_audit (id, action, candidate_id, detail) VALUES (?, ?, NULL, ?)')
    .bind(`aud_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`, action, `${detail} · by ${actor.who}`.slice(0, 1000)).run().catch(() => {});
}

/** The bearer-key API, on Hevo's own host: Authorization: Bearer PLATFORM_KEY. */
export async function handlePlatformRoute(request: Request, env: Env, path: string): Promise<Response> {
  if (!workspacesOn(env) || !env.PLATFORM_KEY || String(env.PLATFORM_KEY).length < 24) return json({ error: 'Not found' }, { status: 404 });
  const auth = request.headers.get('Authorization') || '';
  if (!(await sameSecret(auth, `Bearer ${env.PLATFORM_KEY}`))) return json({ error: 'Unauthorized' }, { status: 401 });
  return platformAction(request, env, path.slice('/api/platform'.length), { who: 'Platform key', origin: new URL(request.url).origin });
}

/** The Platform page in Hevo's admin: only Hevo's site owner, only on Hevo's own host. */
export function platformAllowed(env: Env, owner: boolean): boolean {
  return owner && !env.WORKSPACE_SLUG;
}
export async function handlePlatformAdmin(request: Request, env: Env, path: string, owner: boolean, who: () => Promise<string>): Promise<Response | null> {
  if (!path.startsWith('/api/admin/platform/')) return null;
  if (!platformAllowed(env, owner)) return json({ error: "Only Talo's owner can manage company workspaces." }, { status: 403 });
  return platformAction(request, env, path.slice('/api/admin/platform'.length), { who: await who(), origin: new URL(request.url).origin });
}

/* ---------- sign-up requests from the product page ---------- */
interface SignupRow { id: string; company: string; slug: string | null; contact_name: string; email: string; size: string | null; note: string | null; status: string; created_at: string }
const MAX_PENDING = 100;
const SIZES = new Set(['under 100', '100-500', '500-2000', 'over 2000']);

async function ensureSignupTable(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'workspace_requests', async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS workspace_requests (
         id TEXT PRIMARY KEY, company TEXT NOT NULL, slug TEXT, contact_name TEXT NOT NULL, email TEXT NOT NULL,
         size TEXT, note TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
         decided_at TEXT, decided_by TEXT)`
    ).run();
  });
}

/**
 * GET  /api/signup → { open }: whether the product page shows "Use Talo for your company".
 * POST /api/signup { company, slug?, name, email, size?, note?, website (must be empty) }
 * Hevo's own host only. A request waits for Hevo's platform admin on the Platform page.
 */
export async function handleSignupPublic(request: Request, env: Env): Promise<Response> {
  const open = workspacesOn(env) && !env.WORKSPACE_SLUG;
  if (request.method === 'GET') return json({ open });
  if (!open) return json({ error: 'Not found' }, { status: 404 });
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
  const b = await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const thanks = json({ ok: true, message: "Thanks. We'll email you when your workspace is ready, usually within two working days." });
  if (typeof b.website === 'string' && b.website.trim()) return thanks; // the hidden field: a form-filling bot
  const company = String(b.company ?? '').trim().slice(0, 100);
  const name = String(b.name ?? '').trim().slice(0, 100);
  const email = String(b.email ?? '').trim().toLowerCase();
  const slug = b.slug ? cleanSlug(b.slug) : null;
  if (!company || !name) return json({ error: 'Add your company and your name.' }, { status: 400 });
  if (!EMAIL_RE.test(email) || email.length > 200) return json({ error: 'Add a valid work email.' }, { status: 400 });
  if (b.slug && !slug) return json({ error: SLUG_HELP }, { status: 400 });
  const size = SIZES.has(String(b.size)) ? String(b.size) : null;
  const note = String(b.note ?? '').trim().slice(0, 1000) || null;
  const limited = await signupLimited(env, request);
  if (limited) return limited;
  await ensureSignupTable(env);
  await ensureWorkspaceTable(env);
  const [pending, dup] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS n FROM workspace_requests WHERE status = 'pending'"),
    env.DB.prepare("SELECT 1 AS x FROM workspace_requests WHERE status = 'pending' AND email = ?").bind(email),
  ]);
  if ((dup.results ?? []).length) return thanks; // already waiting: no second row
  if (Number((pending.results?.[0] as { n?: number })?.n) >= MAX_PENDING) return json({ error: 'We have a lot of requests right now. Please try again in a few days.' }, { status: 503 });
  if (slug && (await env.DB.prepare('SELECT 1 FROM workspaces WHERE slug = ?').bind(slug).first())) return json({ error: 'That address name is taken. Pick another.' }, { status: 409 });
  const id = `wsr-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  await env.DB.prepare('INSERT INTO workspace_requests (id, company, slug, contact_name, email, size, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, company, slug, name, email, size, note, new Date().toISOString()).run();
  // Tell Hevo's owner (ADMIN_EMAIL), if email is set up.
  const owner = String(env.ADMIN_EMAIL || '').trim();
  if (owner && EMAIL_RE.test(owner)) {
    const text = `${name} (${email}) asked for a Talo workspace for ${company}${slug ? ` at ${slug}` : ''}${size ? `, ${size} candidates a year` : ''}.\n${note ? `\n${note}\n` : ''}\nApprove or decline it in Talo admin → Platform.\n`;
    await sendEmail(env, { to: owner, subject: `Talo workspace request: ${company}`, text, html: asHtml(text), idempotencyKey: `talo-ws-request/${id}` }).catch(() => false);
  }
  return thanks;
}

/** Decided sign-up requests are forgotten after 180 days (the daily clean-up). */
export async function purgeSignupRequests(env: Env): Promise<void> {
  if (!(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE name = 'workspace_requests'").first())) return;
  await env.DB.prepare("DELETE FROM workspace_requests WHERE status <> 'pending' AND decided_at < ?").bind(new Date(Date.now() - 180 * 86400_000).toISOString()).run();
}

async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))));
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

/** Hevo's host: forwards Google's answer to a company's own callback (lib/google-relay.ts). */
export async function handleWorkspaceGoogleRelay(request: Request, env: Env): Promise<Response> {
  if (!workspacesOn(env) || !Object.keys(relaySettings(env)).length) return json({ error: 'Not found' }, { status: 404 });
  return handleGoogleRelay(request, env, async (slug) => {
    if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) return null;
    const ws = await lookup(env, slug);
    return ws && ws.status === 'active' ? `${slug}.${baseDomain(env)}` : null;
  });
}
