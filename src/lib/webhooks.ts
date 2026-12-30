import type { Env } from '../types';
import { json } from './auth';
import { ensureManagerEditCols, ensureOnce } from './db';
import { isDocs } from './team';
import { isMultiTeam, isTeamId, teamEnv, type TeamId } from './teams';
import { part1Summary, part2Summary } from './scoring';
import { ensurePipeline } from './pipeline';

/**
 * API keys and webhooks (both teams), for connecting an ATS or other tools.
 *
 * API keys (managers, Access → API and webhooks): `talo_<team>_<secret>`, shown once;
 * only a SHA-256 of it is kept. Read-only:
 *   GET /api/v1/candidates            ?status=&stage=&college=&limit=(≤100)&cursor=
 *   GET /api/v1/candidates/:id        one candidate, with marks by section and the hiring stage
 * Bearer token in Authorization. The team comes from the key.
 *
 * Webhooks (managers): Talo POSTs JSON to an https URL when something happens:
 *   candidate.graded, candidate.decided (shortlisted / rejected),
 *   candidate.stage_changed, interview.booked (booked, changed or cancelled)
 * The body is small: { id, event, at, team, candidate_id, data }; read the rest with the
 * API. Signed like the interview-tool webhook: X-Talo-Timestamp and
 * X-Talo-Signature: sha256=<hex of HMAC-SHA256(secret, "<timestamp>.<body>")>.
 * Events wait in an outbox and are sent right after the request that made them; a
 * failed delivery is tried again (1 min, 5 min, 30 min, 2 h, 6 h, then daily, 8 tries).
 * See docs/API.md.
 */
export const WEBHOOK_EVENTS = ['candidate.graded', 'candidate.decided', 'candidate.stage_changed', 'interview.booked'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
const MAX_HOOKS = 5, MAX_KEYS = 10, MAX_TRIES = 8, FLUSH_BATCH = 5, SEND_TIMEOUT_MS = 8000;
const BACKOFF_S = [60, 300, 1800, 7200, 21600, 86400, 86400, 86400];

export async function ensureIntegrations(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'integrations', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS api_keys (
           id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, last4 TEXT NOT NULL,
           created_by TEXT, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS webhooks (
           id TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL, secret TEXT NOT NULL,
           created_by TEXT, created_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
           last_status INTEGER, last_at TEXT)`
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS webhook_outbox (
           id TEXT PRIMARY KEY, hook_id TEXT NOT NULL, candidate_id TEXT, event TEXT NOT NULL, body TEXT NOT NULL,
           created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL,
           delivered_at TEXT, last_status INTEGER)`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_outbox_due ON webhook_outbox(delivered_at, next_at)'),
    ]);
  });
}

/* ---------- small crypto helpers ---------- */
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = async (s: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const randomSecret = (n = 24) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}
function teamOf(env: Env): TeamId { return isTeamId(env.TEAM_ID) ? env.TEAM_ID : isDocs(env) ? 'writers' : 'support'; }

/** A webhook URL: https on a public host name (no IP addresses, localhost or internal names). */
export function cleanWebhookUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 500) return null;
  let u: URL;
  try { u = new URL(v.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port && u.port !== '443') return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || h === 'localhost' || /\.(local|internal|localhost|lan|home|corp)$/.test(h)) return null;
  return u.toString();
}

/* ---------- emitting and delivering ---------- */
const pending = new Set<Env>(); // databases with events waiting since this isolate's last flush
let hooksKnown: { at: number; db: object; on: boolean }[] = [];

async function anyHooks(env: Env): Promise<boolean> {
  const hit = hooksKnown.find((h) => h.db === env.DB && Date.now() - h.at < 60_000);
  if (hit) return hit.on;
  let on = false;
  try { on = !!(await env.DB.prepare('SELECT 1 FROM webhooks WHERE active = 1 LIMIT 1').first()); } catch { on = false; } // no table: none set up
  hooksKnown = [...hooksKnown.filter((h) => h.db !== env.DB), { at: Date.now(), db: env.DB, on }];
  return on;
}

/**
 * Queues an event for every active webhook that wants it, for each candidate (one
 * statement however many). Never throws: a webhook must never break the action.
 */
export async function emitEvent(env: Env, event: WebhookEvent, candidateIds: string[], data: Record<string, unknown> = {}): Promise<void> {
  if (!candidateIds.length) return;
  try {
    if (!(await anyHooks(env))) return;
    const at = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO webhook_outbox (id, hook_id, candidate_id, event, body, created_at, next_at)
       SELECT lower(hex(randomblob(12))), h.id, c.value, ?1,
              json_object('id', 'evt_' || lower(hex(randomblob(8))), 'event', ?1, 'at', ?2, 'team', ?3, 'candidate_id', c.value, 'data', json(?4)),
              ?2, ?2
         FROM webhooks h, json_each(?5) c
        WHERE h.active = 1 AND (',' || h.events || ',') LIKE '%,' || ?1 || ',%'`
    ).bind(event, at, teamOf(env), JSON.stringify(data), JSON.stringify(candidateIds)).run();
    pending.add(env);
  } catch (err) { console.error('Webhook event not queued:', err); }
}

/** True when this isolate queued events that haven't been sent yet (index.ts flushes them after the response). */
export function webhooksPending(): boolean { return pending.size > 0; }
export async function flushPending(): Promise<void> {
  const list = [...pending]; pending.clear();
  for (const env of list) await flushOutbox(env).catch((err) => console.error('Webhook delivery failed:', err));
}

/** The daily job: retries due deliveries and forgets the log after 30 days. */
export async function dailyWebhooks(env: Env): Promise<void> {
  if (!(await anyHooks(env)) && !(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE name = 'webhook_outbox'").first())) return;
  await flushOutbox(env, 10);
  await env.DB.prepare("DELETE FROM webhook_outbox WHERE created_at < ?").bind(new Date(Date.now() - 30 * 86400_000).toISOString()).run();
}

/** Sends up to FLUSH_BATCH due events. */
export async function flushOutbox(env: Env, limit = FLUSH_BATCH): Promise<number> {
  await ensureIntegrations(env);
  const now = new Date().toISOString();
  const due = (await env.DB.prepare(
    `SELECT o.id, o.body, o.event, o.attempts, h.id AS hook_id, h.url, h.secret FROM webhook_outbox o JOIN webhooks h ON h.id = o.hook_id
      WHERE o.delivered_at IS NULL AND o.attempts < ? AND o.next_at <= ? AND h.active = 1 ORDER BY o.next_at LIMIT ?`
  ).bind(MAX_TRIES, now, limit).all<{ id: string; body: string; event: string; attempts: number; hook_id: string; url: string; secret: string }>()).results ?? [];
  let sent = 0;
  const stmts: D1PreparedStatement[] = [];
  for (const d of due) {
    const status = await deliver(env, d.url, d.secret, d.event, d.body);
    const ok = status >= 200 && status < 300;
    if (ok) sent++;
    const next = new Date(Date.now() + BACKOFF_S[Math.min(d.attempts, BACKOFF_S.length - 1)] * 1000).toISOString();
    stmts.push(env.DB.prepare('UPDATE webhook_outbox SET attempts = attempts + 1, last_status = ?, delivered_at = ?, next_at = ? WHERE id = ?').bind(status, ok ? now : null, next, d.id));
    stmts.push(env.DB.prepare('UPDATE webhooks SET last_status = ?, last_at = ? WHERE id = ?').bind(status, now, d.hook_id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return sent;
}

async function deliver(env: Env, url: string, secret: string, event: string, body: string): Promise<number> {
  const ts = String(Math.floor(Date.now() / 1000));
  const plain = await openSecret(env, secret);
  if (!plain) return 0;
  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Talo-Webhooks/1', 'X-Talo-Event': event, 'X-Talo-Timestamp': ts, 'X-Talo-Signature': `sha256=${await hmacHex(plain, `${ts}.${body}`)}` },
      body,
    });
    return res.status;
  } catch { return 0; }
}

/* The webhook secret is stored sealed with a key derived from SESSION_SECRET. */
async function aesKey(env: Env): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${env.SESSION_SECRET}::webhooks`));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function sealSecret(env: Env, s: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return `${b64(iv)}.${b64(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), new TextEncoder().encode(s))))}`;
}
async function openSecret(env: Env, sealed: string): Promise<string | null> {
  try { const [iv, ct] = sealed.split('.'); return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await aesKey(env), unb64(ct))); }
  catch { return null; }
}

/* ---------- staff: Access → API and webhooks (managers) ---------- */
export async function handleIntegrationsAdmin(
  request: Request, env: Env, path: string, role: string, who: () => Promise<string>,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>
): Promise<Response | null> {
  if (!path.startsWith('/api/admin/integrations')) return null;
  if (role !== 'manager') return json({ error: 'Only a manager can manage API keys and webhooks.' }, { status: 403 });
  await ensureIntegrations(env);
  const method = request.method;
  const now = new Date().toISOString();

  if (path === '/api/admin/integrations' && method === 'GET') {
    const [keys, hooks, recent] = await env.DB.batch([
      env.DB.prepare('SELECT id, name, last4, created_by, created_at, last_used_at FROM api_keys WHERE revoked_at IS NULL ORDER BY created_at'),
      env.DB.prepare('SELECT id, url, events, created_by, created_at, last_status, last_at FROM webhooks WHERE active = 1 ORDER BY created_at'),
      env.DB.prepare('SELECT o.id, o.event, o.candidate_id, o.created_at, o.attempts, o.delivered_at, o.last_status, h.url FROM webhook_outbox o JOIN webhooks h ON h.id = o.hook_id ORDER BY o.created_at DESC LIMIT 20'),
    ]);
    return json({ keys: keys.results ?? [], webhooks: (hooks.results ?? []).map((h) => ({ ...(h as object), events: String((h as { events: string }).events).split(',') })), deliveries: recent.results ?? [], events: WEBHOOK_EVENTS, team: teamOf(env) });
  }

  if (path === '/api/admin/integrations/keys' && method === 'POST') {
    const b = await request.json<{ name?: unknown }>().catch(() => ({} as { name?: unknown }));
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60) : '';
    if (!name) return json({ error: 'Give the key a name, e.g. "Lever".' }, { status: 400 });
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL').first<{ n: number }>();
    if (Number(n?.n) >= MAX_KEYS) return json({ error: `At most ${MAX_KEYS} keys. Revoke one first.` }, { status: 409 });
    const key = `talo_${teamOf(env)}_${randomSecret(24)}`;
    await env.DB.prepare('INSERT INTO api_keys (id, name, hash, last4, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), name, await sha256(key), key.slice(-4), await who(), now).run();
    await audit(env, 'api_key_created', null, `"${name}" (…${key.slice(-4)})`);
    return json({ ok: true, key }); // shown once
  }
  const keyM = path.match(/^\/api\/admin\/integrations\/keys\/([^/]+)$/);
  if (keyM && method === 'DELETE') {
    const r = await env.DB.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING name, last4').bind(now, keyM[1]).first<{ name: string; last4: string }>();
    if (!r) return json({ error: 'Not found' }, { status: 404 });
    await audit(env, 'api_key_revoked', null, `"${r.name}" (…${r.last4})`);
    return json({ ok: true });
  }

  if (path === '/api/admin/integrations/webhooks' && method === 'POST') {
    const b = await request.json<{ url?: unknown; events?: unknown }>().catch(() => ({} as { url?: unknown; events?: unknown }));
    const url = cleanWebhookUrl(b.url);
    if (!url) return json({ error: 'Use an https address on a public host name (not an IP address or an internal name).' }, { status: 400 });
    const events = Array.isArray(b.events) ? [...new Set(b.events.filter((e): e is WebhookEvent => (WEBHOOK_EVENTS as readonly string[]).includes(String(e))))] : [];
    if (!events.length) return json({ error: 'Pick at least one event.' }, { status: 400 });
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM webhooks WHERE active = 1').first<{ n: number }>();
    if (Number(n?.n) >= MAX_HOOKS) return json({ error: `At most ${MAX_HOOKS} webhooks. Remove one first.` }, { status: 409 });
    const secret = `whsec_${randomSecret(24)}`;
    const id = crypto.randomUUID();
    await env.DB.prepare('INSERT INTO webhooks (id, url, events, secret, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, url, events.join(','), await sealSecret(env, secret), await who(), now).run();
    hooksKnown = hooksKnown.filter((h) => h.db !== env.DB);
    await audit(env, 'webhook_added', null, `${url} · ${events.join(', ')}`);
    return json({ ok: true, id, secret }); // shown once
  }
  const hookM = path.match(/^\/api\/admin\/integrations\/webhooks\/([^/]+)(\/test)?$/);
  if (hookM && method === 'DELETE' && !hookM[2]) {
    const r = await env.DB.prepare('UPDATE webhooks SET active = 0 WHERE id = ? AND active = 1 RETURNING url').bind(hookM[1]).first<{ url: string }>();
    if (!r) return json({ error: 'Not found' }, { status: 404 });
    await env.DB.prepare('DELETE FROM webhook_outbox WHERE hook_id = ? AND delivered_at IS NULL').bind(hookM[1]).run();
    hooksKnown = hooksKnown.filter((h) => h.db !== env.DB);
    await audit(env, 'webhook_removed', null, r.url);
    return json({ ok: true });
  }
  if (hookM && hookM[2] && method === 'POST') {
    const h = await env.DB.prepare('SELECT url, secret FROM webhooks WHERE id = ? AND active = 1').bind(hookM[1]).first<{ url: string; secret: string }>();
    if (!h) return json({ error: 'Not found' }, { status: 404 });
    const body = JSON.stringify({ id: `evt_test_${randomSecret(6)}`, event: 'test', at: now, team: teamOf(env), candidate_id: null, data: { message: 'A test from Talo.' } });
    const status = await deliver(env, h.url, h.secret, 'test', body);
    await env.DB.prepare('UPDATE webhooks SET last_status = ?, last_at = ? WHERE id = ?').bind(status, now, hookM[1]).run();
    return json({ ok: status >= 200 && status < 300, status });
  }
  if (path === '/api/admin/integrations/flush' && method === 'POST') {
    return json({ ok: true, sent: await flushOutbox(env, 10) });
  }
  return json({ error: 'Not found' }, { status: 404 });
}

/* ---------- the read-only API ---------- */
async function keyTeam(env: Env, request: Request): Promise<{ tenv: Env; id: string } | null> {
  const m = /^Bearer\s+(talo_([a-z]+)_[A-Za-z0-9_-]{20,64})$/.exec(request.headers.get('Authorization') || '');
  if (!m) return null;
  const team = m[2];
  if (!isTeamId(team)) return null;
  const tenv = isMultiTeam(env) ? teamEnv(env, team) : teamOf(env) === team ? env : null;
  if (!tenv) return null;
  await ensureIntegrations(tenv);
  const row = await tenv.DB.prepare('SELECT id, last_used_at FROM api_keys WHERE hash = ? AND revoked_at IS NULL').bind(await sha256(m[1])).first<{ id: string; last_used_at: string | null }>();
  if (!row) return null;
  // "Last used", at most once an hour per key (saves a write on every call).
  if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 3600_000) {
    await tenv.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(new Date().toISOString(), row.id).run();
  }
  return { tenv, id: row.id };
}

const CANDIDATE_COLS = `c.id, c.name, CASE WHEN c.email LIKE 'pending+%' THEN NULL ELSE c.email END AS email, c.college, c.status, c.stage, c.stage_at, c.created_at`;

export async function handleApiV1(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'The API is read-only.' }, { status: 405 });
  const auth = await keyTeam(env, request);
  if (!auth) return json({ error: 'A valid API key is required: Authorization: Bearer talo_…' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
  const tenv = auth.tenv;
  await ensurePipeline(tenv);
  await ensureManagerEditCols(tenv);
  const url = new URL(request.url);

  if (path === '/api/v1/candidates') {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const cursor = url.searchParams.get('cursor') || '';
    let cAt = '', cId = '';
    if (cursor) {
      try { [cAt, cId = ''] = atob(cursor.replace(/-/g, '+').replace(/_/g, '/')).split('|'); }
      catch { return json({ error: 'That cursor is not valid. Start again without one.' }, { status: 400 }); }
      if (!/^\d{4}-\d{2}-\d{2}/.test(cAt)) return json({ error: 'That cursor is not valid. Start again without one.' }, { status: 400 });
    }
    const where: string[] = []; const binds: unknown[] = [];
    for (const [param, col] of [['status', 'c.status'], ['stage', 'c.stage'], ['college', 'c.college']] as const) {
      const v = url.searchParams.get(param);
      if (v) { where.push(`${col} = ?`); binds.push(v.slice(0, 100)); }
    }
    if (cAt) { where.push('(c.created_at > ? OR (c.created_at = ? AND c.id > ?))'); binds.push(cAt, cAt, cId || ''); }
    const rows = (await tenv.DB.prepare(`SELECT ${CANDIDATE_COLS} FROM candidates c${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY c.created_at, c.id LIMIT ?`)
      .bind(...binds, limit + 1).all<Record<string, string | null>>()).results ?? [];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const next = rows.length > limit && last ? btoa(`${last.created_at}|${last.id}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : null;
    return json({ data: page, next_cursor: next });
  }

  const m = path.match(/^\/api\/v1\/candidates\/([^/]+)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const c = await tenv.DB.prepare(`SELECT ${CANDIDATE_COLS}, c.manual_total FROM candidates c WHERE c.id = ?`).bind(id).first<Record<string, unknown>>();
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    const [p1, p2] = await Promise.all([part1Summary(tenv, id), part2Summary(tenv, id)]);
    const sections = (await tenv.DB.prepare(
      `SELECT qb.category AS section, SUM(COALESCE(a.manual_score, a.ai_score)) AS awarded, SUM(a.max_marks) AS max
         FROM part1_answers a JOIN question_bank qb ON qb.id = a.question_id
        WHERE a.candidate_id = ? AND (a.scored_at IS NOT NULL OR a.manual_score IS NOT NULL) GROUP BY qb.category`
    ).bind(id).all<{ section: string; awarded: number; max: number }>()).results ?? [];
    const awarded = p1.awarded + p2.awarded, max = p1.max + p2.max;
    const stages = (await tenv.DB.prepare('SELECT stage, note, by_name AS by, at FROM candidate_stage_log WHERE candidate_id = ? ORDER BY id').bind(id).all()).results ?? [];
    let interview: unknown = null;
    try {
      interview = await tenv.DB.prepare('SELECT starts_at, minutes, interviewer, place FROM interview_slots WHERE candidate_id = ?').bind(id).first();
    } catch { /* no slots table yet */ }
    const { manual_total, ...rest } = c;
    return json({
      data: {
        ...rest,
        score: max ? { awarded: manual_total != null ? Number(manual_total) : awarded, max, graded: p1.graded + p2.graded, questions: p1.total + p2.total, set_by_manager: manual_total != null } : null,
        sections,
        stage_history: stages,
        interview,
      },
    });
  }
  return json({ error: 'Not found' }, { status: 404 });
}
