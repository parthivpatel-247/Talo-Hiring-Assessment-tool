import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce } from './db';
import { isDocs } from './team';
import { CODE_LANGS } from './code-langs';
import { runnerOn, runnerLang, runProgram, IO_LIMITS } from './coderunner';

/**
 * Live coding pad (Support live interviews): one code editor shared by the interviewer
 * and the candidate, on the Workers Free plan (no Durable Objects).
 *
 * The interviewer opens a pad for a live candidate and sends them the link
 * (/pad/#<token>). Both pages poll every second or so; an edit is sent half a second
 * after typing stops. Whoever typed last "has the pen" for 4 seconds, and the other
 * side's editor is read-only meanwhile, so two people never overwrite each other.
 * Every edit is checked against the version it started from (no lost updates).
 * Run: Python and JavaScript in the browser that pressed it; any language on Hevo's
 * code-running server when it is set up. The output is shared with both sides.
 * Video and voice stay on Meet or Zoom.
 *
 * Kept with the live candidate and deleted with them (Delete, or live retention).
 *
 * Staff (manager, or the candidate's interviewer):
 *   POST /api/admin/live/pads                       { candidateId, lang, problem } → { id, link }
 *   GET  /api/admin/live/pads?candidate=ID          the candidate's pads
 *   GET  /api/admin/live/pads/:id/state?v=N         (also edit, output, run, close)
 * Candidate (header X-Pad-Token):
 *   GET  /api/pad/state?v=N    POST /api/pad/edit   POST /api/pad/output   POST /api/pad/run
 */
// A candidate's link works for a day at most (an interview is hours), even if nobody closes the pad.
export const PAD_LINK_MS = 24 * 3600_000;
const LEASE_MS = 4000, SNAPSHOT_EVERY_MS = 15000, MAX_CODE = IO_LIMITS.maxCodeChars, MAX_OUTPUT = 8000, MAX_PROBLEM = 8000;
const LANGS = new Set(Object.keys(CODE_LANGS));

export async function ensurePads(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'live_pads', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_pads (
           id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, candidate_id TEXT NOT NULL,
           lang TEXT NOT NULL, problem TEXT, code TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 0,
           lease_by TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
           last_output TEXT, output_by TEXT, output_at INTEGER,
           snap_at INTEGER NOT NULL DEFAULT 0, cand_seen_at INTEGER,
           created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER)`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_live_pads_candidate ON live_pads(candidate_id)'),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_pad_snapshots (
           pad_id TEXT NOT NULL, version INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, code TEXT NOT NULL,
           PRIMARY KEY (pad_id, version))`
      ),
    ]);
  });
}

/** Deletes the pads of these live candidates (Delete and live retention). */
export async function deletePadsFor(env: Env, candidateIds: string[]): Promise<void> {
  if (!candidateIds.length) return;
  if (!(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE name = 'live_pads'").first())) return;
  const ids = JSON.stringify(candidateIds);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM live_pad_snapshots WHERE pad_id IN (SELECT id FROM live_pads WHERE candidate_id IN (SELECT value FROM json_each(?)))').bind(ids),
    env.DB.prepare('DELETE FROM live_pads WHERE candidate_id IN (SELECT value FROM json_each(?))').bind(ids),
  ]);
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = async (s: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

interface PadRow {
  id: string; candidate_id: string; lang: string; problem: string | null; code: string; version: number;
  lease_by: string | null; lease_until: number; last_output: string | null; output_by: string | null; output_at: number | null;
  created_by: string | null; created_at: number; updated_at: number; closed_at: number | null; cand_seen_at: number | null;
}
function view(p: PadRow, me: string, since: number) {
  const now = Date.now();
  const base = {
    version: p.version, closed: !!p.closed_at, lang: p.lang, problem: p.problem,
    pen: p.lease_by && p.lease_until > now && p.lease_by !== me ? p.lease_by : null,
    output: p.last_output, outputBy: p.output_by, outputAt: p.output_at,
  };
  // Unchanged since the caller's version: no need to send the code again.
  return p.version > since ? { ...base, code: p.code } : base;
}

/** One edit, in one statement: only from the version it started from, only with the pen free or held. */
async function applyEdit(env: Env, p: PadRow, by: string, b: Record<string, unknown>): Promise<Response> {
  if (p.closed_at) return json({ error: 'The interviewer closed this pad.', closed: true }, { status: 409 });
  const code = typeof b.code === 'string' ? b.code : null;
  if (code == null || code.length > MAX_CODE) return json({ error: `The code must be under ${MAX_CODE.toLocaleString('en-US')} characters.` }, { status: 400 });
  const lang = typeof b.lang === 'string' && LANGS.has(b.lang) ? b.lang : p.lang;
  const problem = by === 'candidate' || typeof b.problem !== 'string' ? p.problem : b.problem.slice(0, MAX_PROBLEM);
  const base = Number(b.baseVersion);
  const now = Date.now();
  const row = await env.DB.prepare(
    `UPDATE live_pads SET code = ?1, lang = ?2, problem = ?3, version = version + 1, lease_by = ?4, lease_until = ?5, updated_at = ?6
      WHERE id = ?7 AND version = ?8 AND closed_at IS NULL AND (lease_by IS NULL OR lease_by = ?4 OR lease_until < ?6)
      RETURNING version, snap_at`
  ).bind(code, lang, problem, by, now + LEASE_MS, now, p.id, base).first<{ version: number; snap_at: number }>();
  if (!row) {
    const cur = (await env.DB.prepare('SELECT * FROM live_pads WHERE id = ?').bind(p.id).first<PadRow>())!;
    return json({ conflict: true, ...view(cur, by, -1) }, { status: 409 });
  }
  if (now - row.snap_at >= SNAPSHOT_EVERY_MS) {
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO live_pad_snapshots (pad_id, version, at, by, code) VALUES (?, ?, ?, ?, ?)').bind(p.id, row.version, now, by, code),
      env.DB.prepare('UPDATE live_pads SET snap_at = ? WHERE id = ?').bind(now, p.id),
    ]);
  }
  return json({ ok: true, version: row.version });
}

async function padAction(request: Request, env: Env, p: PadRow, action: string, by: string): Promise<Response> {
  const url = new URL(request.url);
  if (action === 'state' && request.method === 'GET') {
    // "The candidate is here": written at most every 5 s, not on every poll (D1 writes are counted per day).
    if (by === 'candidate' && Date.now() - (p.cand_seen_at || 0) > 5000) await env.DB.prepare('UPDATE live_pads SET cand_seen_at = ? WHERE id = ?').bind(Date.now(), p.id).run();
    const v = view(p, by, Number(url.searchParams.get('v') ?? -1));
    return json({ ...v, runServer: runnerOn(env), candidateHere: !!p.cand_seen_at && Date.now() - p.cand_seen_at < 12000 });
  }
  if (request.method !== 'POST') return json({ error: 'Not found' }, { status: 404 });
  const b = await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  if (action === 'edit') return applyEdit(env, p, by, b);
  if (action === 'output') { // a run in the browser, shared with the other side
    if (p.closed_at) return json({ error: 'The interviewer closed this pad.' }, { status: 409 });
    const out = typeof b.output === 'string' ? b.output.slice(0, MAX_OUTPUT) : '';
    await env.DB.prepare('UPDATE live_pads SET last_output = ?, output_by = ?, output_at = ? WHERE id = ?').bind(out, by, Date.now(), p.id).run();
    return json({ ok: true });
  }
  if (action === 'run') { // on the code-running server, the pad's current code
    if (p.closed_at) return json({ error: 'The interviewer closed this pad.' }, { status: 409 });
    if (!runnerOn(env) || !runnerLang(p.lang)) return json({ error: 'This language cannot be run here.' }, { status: 400 });
    if (p.output_at && Date.now() - p.output_at < 2000 && p.output_by) return json({ error: 'Wait a couple of seconds between runs.' }, { status: 429 });
    await env.DB.prepare('UPDATE live_pads SET output_at = ?, output_by = ? WHERE id = ?').bind(Date.now(), by, p.id).run();
    const r = await runProgram(env, p.lang, p.code, typeof b.stdin === 'string' ? b.stdin.slice(0, IO_LIMITS.maxBlockChars) : '');
    const out = (r.error ? `Error: ${r.error}` : r.compileError ? `Doesn't compile:\n${r.compileError}` : `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}${r.timedOut ? '\n(stopped: it ran too long)' : ''}`).slice(0, MAX_OUTPUT);
    await env.DB.prepare('UPDATE live_pads SET last_output = ?, output_by = ?, output_at = ? WHERE id = ?').bind(out || '(no output)', by, Date.now(), p.id).run();
    return json({ ok: true, output: out || '(no output)' });
  }
  if (action === 'close' && by !== 'candidate') {
    await env.DB.prepare('UPDATE live_pads SET closed_at = COALESCE(closed_at, ?), lease_by = NULL WHERE id = ?').bind(Date.now(), p.id).run();
    return json({ ok: true });
  }
  return json({ error: 'Not found' }, { status: 404 });
}

/** The candidate's side, by the token in the link. */
export async function handlePadPublic(request: Request, env: Env, path: string): Promise<Response> {
  if (isDocs(env)) return json({ error: 'Not found' }, { status: 404 });
  const token = request.headers.get('X-Pad-Token') || '';
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return json({ error: 'This pad link is not valid.' }, { status: 401 });
  await ensurePads(env);
  const p = await env.DB.prepare('SELECT * FROM live_pads WHERE token_hash = ?').bind(await sha256(token)).first<PadRow>();
  if (!p) return json({ error: 'This pad link is not valid.' }, { status: 401 });
  if ((p.closed_at && Date.now() - p.closed_at > 3600_000) || Date.now() - p.created_at > PAD_LINK_MS) return json({ error: 'This pad is closed.' }, { status: 410 });
  const m = path.match(/^\/api\/pad\/(state|edit|output|run)$/);
  return m ? padAction(request, env, p, m[1], 'candidate') : json({ error: 'Not found' }, { status: 404 });
}

/** The staff side: managers, and the interviewer the live candidate is assigned to. */
export async function handlePadAdmin(
  request: Request, env: Env, path: string, who: { role: string; teamRole: string; userId: string | null; name: () => Promise<string> },
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>
): Promise<Response | null> {
  if (!path.startsWith('/api/admin/live/pads')) return null;
  if (isDocs(env)) return json({ error: 'Not found' }, { status: 404 });
  const isManager = who.role === 'manager';
  if (!isManager && who.teamRole !== 'interviewer') return json({ error: 'Coding pads are for managers and the candidate\'s interviewer.' }, { status: 403 });
  await ensurePads(env);
  const allowed = async (candidateId: string) => {
    const c = await env.DB.prepare('SELECT id, name, interviewer_id FROM live_candidates WHERE id = ?').bind(candidateId).first<{ id: string; name: string; interviewer_id: string | null }>().catch(() => null);
    return c && (isManager || (!!who.userId && c.interviewer_id === who.userId)) ? c : null;
  };
  const url = new URL(request.url);
  if (path === '/api/admin/live/pads' && request.method === 'GET') {
    const c = await allowed(url.searchParams.get('candidate') || '');
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    const pads = (await env.DB.prepare('SELECT id, lang, version, created_by, created_at, updated_at, closed_at FROM live_pads WHERE candidate_id = ? ORDER BY created_at DESC').bind(c.id).all()).results ?? [];
    return json({ pads });
  }
  if (path === '/api/admin/live/pads' && request.method === 'POST') {
    const b = await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const c = await allowed(String(b.candidateId ?? ''));
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    const lang = typeof b.lang === 'string' && LANGS.has(b.lang) ? b.lang : 'python';
    const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const id = `pad_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = Date.now();
    const by = await who.name();
    await env.DB.prepare('INSERT INTO live_pads (id, token_hash, candidate_id, lang, problem, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, await sha256(token), c.id, lang, typeof b.problem === 'string' ? b.problem.slice(0, MAX_PROBLEM) : null, by, now, now).run();
    await audit(env, 'live_pad_open', null, `${c.name} · ${CODE_LANGS[lang] || lang}`);
    return json({ ok: true, id, link: `${url.origin}/pad/#${token}`, staffLink: `${url.origin}/pad/?pad=${id}` });
  }
  const m = path.match(/^\/api\/admin\/live\/pads\/([^/]+)\/(state|edit|output|run|close|history)$/);
  if (!m) return json({ error: 'Not found' }, { status: 404 });
  const p = await env.DB.prepare('SELECT * FROM live_pads WHERE id = ?').bind(m[1]).first<PadRow>();
  if (!p || !(await allowed(p.candidate_id))) return json({ error: 'Not found' }, { status: 404 });
  if (m[2] === 'history' && request.method === 'GET') {
    const snaps = (await env.DB.prepare('SELECT version, at, by, code FROM live_pad_snapshots WHERE pad_id = ? ORDER BY version').bind(p.id).all()).results ?? [];
    return json({ snapshots: snaps, final: { version: p.version, at: p.updated_at, code: p.code } });
  }
  const res = await padAction(request, env, p, m[2], 'interviewer');
  if (m[2] === 'close' && res.ok) await audit(env, 'live_pad_close', null, p.id);
  return res;
}
