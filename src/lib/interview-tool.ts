import type { Env, Candidate } from '../types';
import { json } from './auth';
import { ensureOnce } from './db';
import { getFile } from './files';
import { part1Summary, part2Summary, part3Summary } from './scoring';
import { ensurePipeline } from './pipeline';
import { isTeamId, teamEnv, isMultiTeam, type TeamId } from './teams';

/**
 * Handoff to Hevo's interview tool (ScreenAI). Off until all three secrets are set:
 *   INTERVIEW_TOOL_URL             base URL, https (e.g. https://screenai.hevo.internal)
 *   INTERVIEW_TOOL_KEY             API key Talo sends as a Bearer token
 *   INTERVIEW_TOOL_WEBHOOK_SECRET  shared secret the tool signs its results with
 *
 * Send: a manager clicks "Send to the interview tool" on a shortlisted candidate. Talo
 * POSTs {base}/api/v1/talo/candidates with the candidate's name, email, college, resume
 * and Talo marks; Idempotency-Key = the candidate's Talo reference, so sending twice
 * never makes two interviews. The candidate moves to the Interview stage.
 *
 * Results: the tool POSTs /api/integrations/interview-tool/result, signed with HMAC-SHA256
 * over "<timestamp>.<body>" (headers X-Talo-Timestamp, X-Talo-Signature: sha256=<hex>),
 * within 5 minutes. Talo keeps the latest status, score, verdict and report link.
 * The full contract for the interview tool's side: docs/INTERVIEW-TOOL-API.md.
 */
export const HANDOFF_EVENTS = ['invited', 'started', 'completed', 'expired', 'cancelled'] as const;
const SIGNATURE_WINDOW_S = 300;
const SEND_TIMEOUT_MS = 15000;

export function interviewToolOn(env: Env): boolean {
  return !!(env.INTERVIEW_TOOL_URL && env.INTERVIEW_TOOL_KEY && env.INTERVIEW_TOOL_WEBHOOK_SECRET && toolBase(env));
}

/** The tool's base URL, https only (http only for localhost), without a trailing slash. */
function toolBase(env: Env): string | null {
  try {
    const u = new URL(String(env.INTERVIEW_TOOL_URL || ''));
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return null;
    if (u.username || u.password) return null;
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch { return null; }
}

export async function ensureHandoffTable(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'interview_handoffs', async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS interview_handoffs (
         candidate_id TEXT PRIMARY KEY,
         external_id TEXT,
         status TEXT NOT NULL,
         score REAL,
         max_score REAL,
         verdict TEXT,
         report_url TEXT,
         interview_url TEXT,
         sent_at TEXT,
         sent_by TEXT,
         last_error TEXT,
         event_ts INTEGER NOT NULL DEFAULT 0,
         updated_at TEXT NOT NULL DEFAULT (datetime('now')))`
    ).run();
  });
}

function teamOf(env: Env): TeamId {
  return isTeamId(env.TEAM_ID) ? env.TEAM_ID : env.TEAM === 'docs' ? 'writers' : 'support';
}

/** Only an https link is kept (it is shown to staff as a link). */
function httpsUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2000) return null;
  try { const u = new URL(v); return u.protocol === 'https:' ? u.toString() : null; } catch { return null; }
}
function score(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10000 ? Math.round(v * 100) / 100 : null;
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * Staff routes (team environment):
 *   GET  /api/admin/interview-tool                       → { on }
 *   GET  /api/admin/candidates/:id/interview-tool        → { on, handoff }
 *   POST /api/admin/candidates/:id/interview-tool/send   (manager)
 */
export async function handleInterviewToolAdmin(
  request: Request, env: Env, path: string, role: string, who: () => Promise<string>,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>
): Promise<Response | null> {
  if (path === '/api/admin/interview-tool' && request.method === 'GET') return json({ on: interviewToolOn(env) });
  const m = path.match(/^\/api\/admin\/candidates\/([^/]+)\/interview-tool(\/send)?$/);
  if (!m) return null;
  const id = m[1];
  await ensureHandoffTable(env);
  if (!m[2] && request.method === 'GET') {
    const h = await env.DB.prepare('SELECT external_id, status, score, max_score, verdict, report_url, interview_url, sent_at, sent_by, last_error, updated_at FROM interview_handoffs WHERE candidate_id = ?').bind(id).first();
    return json({ on: interviewToolOn(env), handoff: h ?? null });
  }
  if (!m[2] || request.method !== 'POST') return null;
  if (role !== 'manager') return json({ error: 'Sending a candidate to the interview tool needs manager access.' }, { status: 403 });
  if (!interviewToolOn(env)) return json({ error: 'The interview tool is not connected. Set INTERVIEW_TOOL_URL, INTERVIEW_TOOL_KEY and INTERVIEW_TOOL_WEBHOOK_SECRET (docs/INTERVIEW-TOOL-API.md).' }, { status: 409 });
  const c = (await env.DB.prepare('SELECT * FROM candidates WHERE id = ?').bind(id).first()) as (Candidate & { stage?: string | null }) | null;
  if (!c) return json({ error: 'Not found' }, { status: 404 });
  if (c.status !== 'shortlisted') return json({ error: 'Only a shortlisted candidate can be sent to the interview tool.' }, { status: 409 });
  if (!c.email || c.email.startsWith('pending+')) return json({ error: 'This candidate has no email yet. Fix the email first.' }, { status: 409 });

  const [p1, p2, p3] = await Promise.all([part1Summary(env, id), part2Summary(env, id), part3Summary(env, id)]);
  const aiTotal = p1.awarded + p2.awarded + p3.awarded;
  const resume = c.resume_r2_key ? await getFile(env, c.resume_r2_key) : null;
  const team = teamOf(env);
  const ref = `${team}:${id}`;
  const parse = (v: unknown) => { try { return v ? JSON.parse(String(v)) : []; } catch { return []; } };
  const body = {
    talo_ref: ref,
    team,
    candidate: { name: c.name || null, email: c.email, college: c.college ?? null },
    talo: {
      total: c.manual_total != null ? Number(c.manual_total) : aiTotal,
      max: p1.max + p2.max + p3.max,
      parts: { part1: { awarded: p1.awarded, max: p1.max }, part2: { awarded: p2.awarded, max: p2.max }, part3: { awarded: p3.awarded, max: p3.max } },
      skills: parse(c.skills),
    },
    resume: resume ? { filename: c.resume_filename || 'resume.pdf', content_type: 'application/pdf', base64: toBase64(resume) } : null,
    callback_url: new URL('/api/integrations/interview-tool/result', request.url).toString(),
  };
  const by = await who();
  let res: Response;
  try {
    res = await fetch(`${toolBase(env)}/api/v1/talo/candidates`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.INTERVIEW_TOOL_KEY}`, 'Idempotency-Key': ref, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    return await failed(env, id, by, `Could not reach the interview tool (${err instanceof Error ? err.name : 'error'}).`);
  }
  const out = await res.json<{ id?: unknown; status?: unknown; interview_url?: unknown }>().catch(() => ({} as { id?: unknown; status?: unknown; interview_url?: unknown }));
  if (!res.ok) return await failed(env, id, by, `The interview tool answered ${res.status}.`);
  const externalId = typeof out.id === 'string' || typeof out.id === 'number' ? String(out.id).slice(0, 200) : null;
  const status = typeof out.status === 'string' && (HANDOFF_EVENTS as readonly string[]).includes(out.status) ? out.status : 'sent';
  await ensurePipeline(env);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO interview_handoffs (candidate_id, external_id, status, interview_url, sent_at, sent_by, last_error, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'), ?, NULL, datetime('now'))
       ON CONFLICT(candidate_id) DO UPDATE SET external_id = COALESCE(excluded.external_id, external_id),
         status = CASE WHEN interview_handoffs.status IN ('sent', 'failed') THEN excluded.status ELSE interview_handoffs.status END,
         interview_url = COALESCE(excluded.interview_url, interview_url), sent_at = COALESCE(sent_at, excluded.sent_at),
         sent_by = COALESCE(sent_by, excluded.sent_by), last_error = NULL, updated_at = datetime('now')`
    ).bind(id, externalId, status, httpsUrl(out.interview_url), by),
    // Just shortlisted → Interview, with a line in the stage history.
    env.DB.prepare("UPDATE candidates SET stage = 'interview', stage_at = datetime('now') WHERE id = ? AND status = 'shortlisted' AND stage IS NULL").bind(id),
    env.DB.prepare("INSERT INTO candidate_stage_log (candidate_id, stage, note, by_name) SELECT ?, 'interview', 'Sent to the interview tool', ? WHERE changes() > 0").bind(id, by),
  ]);
  await audit(env, 'interview_tool_send', id, externalId ? `interview tool id ${externalId}` : '');
  return json({ ok: true, status, externalId });
}

async function failed(env: Env, id: string, by: string, message: string): Promise<Response> {
  await env.DB.prepare(
    `INSERT INTO interview_handoffs (candidate_id, status, sent_by, last_error, updated_at) VALUES (?, 'failed', ?, ?, datetime('now'))
     ON CONFLICT(candidate_id) DO UPDATE SET last_error = excluded.last_error, updated_at = datetime('now')`
  ).bind(id, by, message).run();
  return json({ error: `${message} Nothing was sent twice: try again later (the same candidate is never sent as two interviews).` }, { status: 502 });
}

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** POST /api/integrations/interview-tool/result — called by the interview tool, signed. */
export async function handleInterviewToolWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
  if (!interviewToolOn(env)) return json({ error: 'Not found' }, { status: 404 });
  const raw = await request.text();
  if (raw.length > 20000) return json({ error: 'Too large' }, { status: 413 });
  const ts = Number(request.headers.get('X-Talo-Timestamp'));
  const sig = (request.headers.get('X-Talo-Signature') || '').replace(/^sha256=/, '').toLowerCase();
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(ts) || Math.abs(now - ts) > SIGNATURE_WINDOW_S) return json({ error: 'Stale or missing timestamp' }, { status: 401 });
  if (!sameText(sig, await hmacHex(String(env.INTERVIEW_TOOL_WEBHOOK_SECRET), `${ts}.${raw}`))) return json({ error: 'Bad signature' }, { status: 401 });
  let b: Record<string, unknown>;
  try { b = JSON.parse(raw); } catch { return json({ error: 'Body must be JSON' }, { status: 400 }); }
  const ref = typeof b.talo_ref === 'string' ? b.talo_ref : '';
  const [team, id] = ref.split(':');
  if (!isTeamId(team) || !id) return json({ error: 'Unknown talo_ref' }, { status: 400 });
  if (!(HANDOFF_EVENTS as readonly string[]).includes(String(b.event))) return json({ error: `event must be one of ${HANDOFF_EVENTS.join(', ')}` }, { status: 400 });
  const tenv = isMultiTeam(env) ? teamEnv(env, team) : env;
  if (!isMultiTeam(env) && teamOf(env) !== team) return json({ error: 'Unknown talo_ref' }, { status: 404 });
  await ensureHandoffTable(tenv);
  const verdict = typeof b.verdict === 'string' ? b.verdict.trim().slice(0, 300) || null : null;
  // Only a candidate Talo sent, and never an older event over a newer one.
  const r = await tenv.DB.prepare(
    `UPDATE interview_handoffs SET status = ?, score = COALESCE(?, score), max_score = COALESCE(?, max_score), verdict = COALESCE(?, verdict),
       report_url = COALESCE(?, report_url), interview_url = COALESCE(?, interview_url), external_id = COALESCE(external_id, ?),
       event_ts = ?, last_error = NULL, updated_at = datetime('now')
     WHERE candidate_id = ? AND event_ts <= ?`
  ).bind(String(b.event), score(b.score), score(b.max_score), verdict, httpsUrl(b.report_url), httpsUrl(b.interview_url),
    typeof b.external_id === 'string' ? b.external_id.slice(0, 200) : null, ts, id, ts).run();
  if (!r.meta?.changes) {
    const known = await tenv.DB.prepare('SELECT 1 FROM interview_handoffs WHERE candidate_id = ?').bind(id).first();
    if (!known) return json({ error: 'Talo did not send this candidate' }, { status: 404 });
    return json({ ok: true, ignored: 'older than the last event' });
  }
  try {
    await tenv.DB.prepare("INSERT INTO admin_audit (id, action, candidate_id, detail) VALUES (?, 'interview_tool_result', ?, ?)")
      .bind(`aud_${crypto.randomUUID()}`, id, `${b.event}${verdict ? ` · ${verdict.slice(0, 200)}` : ''}`).run();
  } catch { /* auditing never blocks */ }
  return json({ ok: true });
}
