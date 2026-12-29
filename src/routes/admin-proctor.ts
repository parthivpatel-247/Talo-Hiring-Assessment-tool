import type { Env } from '../types';
import { json } from '../lib/auth';
import { isDocs } from '../lib/team';
import { ensureDocsAttemptCols, testIsOpen, testWindow, openSetting } from './candidate-docs';
import { ensureExtraTimeCol, validateWindow, windowKey, windowState, SCHEDULE_LIMITS } from '../lib/schedule';

/**
 * Test room: who is in the test right now, for invigilators on drive day (both teams).
 *
 *   GET  /api/admin/proctor                       everyone in a part that has started and not closed
 *   POST /api/admin/candidates/:id/add-time       {minutes} more time for one candidate (manager)
 *   POST /api/admin/add-time-all                  {minutes} more time for everyone in the test (manager)
 *   GET/PUT/DELETE /api/admin/test-window         the scheduled opening and closing time (PUT/DELETE manager)
 *   POST /api/admin/candidates/:id/extra-time     {pct} extra time on every part they start (manager)
 *
 * One read for the list (sub-queries run in the database, not the Worker), so it stays
 * cheap enough to refresh every few seconds on the Free plan.
 */

export const PROCTOR_LIMITS = { maxRows: 500, minMinutes: 1, maxMinutes: 60 };

/** Seconds without a heartbeat before a candidate shows as offline (the page syncs every 10 s, writers every 30 s). */
export function offlineAfterSeconds(env: Env): number { return isDocs(env) ? 75 : 30; }

const ms = (t: unknown): number => {
  if (!t) return NaN;
  const s = String(t);
  return Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
};

type Row = Record<string, string | number | null>;

/** The time the candidate's page would show now: frozen while offline, never past the hard end time. */
export function estimateRemaining(row: { remaining: number | null; lastBeat: string | null; deadline: string | null }, now: number, offlineAfter: number) {
  const last = ms(row.lastBeat);
  const ago = Number.isFinite(last) ? Math.max(0, Math.round((now - last) / 1000)) : null;
  const online = ago != null && ago <= offlineAfter;
  let left = Math.max(0, Number(row.remaining ?? 0));
  if (online && ago != null) left = Math.max(0, left - ago);
  const dl = ms(row.deadline);
  if (Number.isFinite(dl)) left = Math.min(left, Math.max(0, Math.round((dl - now) / 1000)));
  return { left, ago, online };
}

function minutesOf(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= PROCTOR_LIMITS.minMinutes && n <= PROCTOR_LIMITS.maxMinutes ? n : null;
}

/** SQL for one part's "add time" (remaining seconds and the hard end time move together). */
function addTimeSql(part: 'part1' | 'part2', where: string): string {
  return `UPDATE attempts SET ${part}_remaining_seconds = COALESCE(${part}_remaining_seconds, 0) + ?1 * 60,
            ${part}_deadline_at = CASE WHEN ${part}_deadline_at IS NULL THEN NULL
              ELSE strftime('%Y-%m-%dT%H:%M:%fZ', max(julianday(${part}_deadline_at), julianday('now')) + ?1 / 1440.0) END
          WHERE ${part}_started_at IS NOT NULL AND ${part}_submitted_at IS NULL AND ${where}`;
}

export async function handleProctorRoute(
  request: Request, env: Env, path: string, role: string,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>
): Promise<Response | null> {
  const oneM = path.match(/^\/api\/admin\/candidates\/([^/]+)\/add-time$/);
  const extraM = path.match(/^\/api\/admin\/candidates\/([^/]+)\/extra-time$/);
  if (path === '/api/admin/test-window') return testWindowRoute(request, env, role, audit);
  if (extraM) return extraTimeRoute(request, env, decodeURIComponent(extraM[1]), role, audit);
  if (path !== '/api/admin/proctor' && path !== '/api/admin/add-time-all' && !oneM) return null;
  await ensureDocsAttemptCols(env);
  await ensureExtraTimeCol(env);
  const docs = isDocs(env);

  if (path === '/api/admin/proctor') {
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, { status: 405 });
    const pastes = docs
      ? "(SELECT COUNT(*) FROM attempt_events e WHERE e.candidate_id = a.candidate_id AND e.type = 'paste')"
      : "(CASE WHEN json_valid(a.part2_tab_switch_log) THEN (SELECT COUNT(*) FROM json_each(a.part2_tab_switch_log) WHERE json_extract(value, '$.type') = 'paste') ELSE 0 END)";
    const since = new Date(Date.now() - 3 * 3600_000).toISOString();
    const [rowsRes, countsRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT c.id, c.name, CASE WHEN c.email LIKE 'pending+%' THEN NULL ELSE c.email END AS email, c.college, c.access_revoked, c.extra_time_pct,
                a.part1_started_at, a.part1_remaining_seconds, a.part1_last_heartbeat_at, a.part1_deadline_at, a.part1_submitted_at, a.part1_tab_switch_count,
                a.part2_started_at, a.part2_remaining_seconds, a.part2_last_heartbeat_at, a.part2_deadline_at, a.part2_tab_switch_count,
                (SELECT COUNT(*) FROM part1_assignments x WHERE x.candidate_id = a.candidate_id) AS p1_total,
                (SELECT COUNT(*) FROM part1_answers x WHERE x.candidate_id = a.candidate_id AND TRIM(COALESCE(x.answer_text, '')) <> '') AS p1_done,
                (SELECT COUNT(*) FROM part2_questions x WHERE x.candidate_id = a.candidate_id) AS p2_total,
                (SELECT COUNT(*) FROM part2_answers x WHERE x.candidate_id = a.candidate_id AND TRIM(COALESCE(x.answer_text, '')) <> '') AS p2_done,
                ${pastes} AS pastes
           FROM attempts a JOIN candidates c ON c.id = a.candidate_id
          WHERE (a.part1_started_at IS NOT NULL AND a.part1_submitted_at IS NULL)
             OR (a.part2_started_at IS NOT NULL AND a.part2_submitted_at IS NULL)
          ORDER BY c.name COLLATE NOCASE LIMIT ${PROCTOR_LIMITS.maxRows}`
      ),
      env.DB.prepare(
        `SELECT (SELECT COUNT(*) FROM candidates WHERE status = 'part2_ready') AS waiting,
                (SELECT COUNT(*) FROM attempts WHERE julianday(COALESCE(part2_submitted_at, part1_submitted_at)) >= julianday(?1)
                    AND NOT ((part1_started_at IS NOT NULL AND part1_submitted_at IS NULL) OR (part2_started_at IS NOT NULL AND part2_submitted_at IS NULL))) AS finished`
      ).bind(since),
    ]);
    const now = Date.now(), offlineAfter = offlineAfterSeconds(env);
    const rows = ((rowsRes.results ?? []) as Row[]).map((r) => {
      const inPart2 = !!r.part2_started_at && !(r.part1_started_at && !r.part1_submitted_at);
      const p = inPart2 ? 'part2' : 'part1';
      const est = estimateRemaining({ remaining: r[`${p}_remaining_seconds`] as number | null, lastBeat: r[`${p}_last_heartbeat_at`] as string | null, deadline: r[`${p}_deadline_at`] as string | null }, now, offlineAfter);
      return {
        id: r.id, name: r.name, email: r.email, college: r.college, revoked: !!r.access_revoked, extraPct: Number(r.extra_time_pct || 0),
        part: inPart2 ? 2 : 1, startedAt: r[`${p}_started_at`],
        secondsLeft: est.left, lastSeenSecondsAgo: est.ago, online: est.online,
        answered: Number(inPart2 ? r.p2_done : r.p1_done) || 0, questions: Number(inPart2 ? r.p2_total : r.p1_total) || 0,
        leftTest: Number(r.part1_tab_switch_count || 0) + Number(r.part2_tab_switch_count || 0),
        pastes: Number(r.pastes || 0),
      };
    });
    const c = ((countsRes.results ?? [])[0] ?? {}) as Row;
    return json({
      now: new Date(now).toISOString(), open: await testIsOpen(env), window: await testWindow(env), offlineAfter,
      counts: { inTest: rows.length, online: rows.filter((r) => r.online).length, offline: rows.filter((r) => !r.online).length, waiting: Number(c.waiting || 0), finished: Number(c.finished || 0) },
      truncated: rows.length >= PROCTOR_LIMITS.maxRows,
      rows,
    });
  }

  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
  if (role !== 'manager') return json({ error: 'Only a manager can give more time.' }, { status: 403 });
  const b = await request.json<{ minutes?: unknown }>().catch(() => ({} as { minutes?: unknown }));
  const minutes = minutesOf(b.minutes);
  if (minutes == null) return json({ error: `Give between ${PROCTOR_LIMITS.minMinutes} and ${PROCTOR_LIMITS.maxMinutes} minutes.` }, { status: 400 });

  if (oneM) {
    const id = decodeURIComponent(oneM[1]);
    const res = await env.DB.batch([
      env.DB.prepare(addTimeSql('part2', 'candidate_id = ?2 AND NOT (part1_started_at IS NOT NULL AND part1_submitted_at IS NULL)')).bind(minutes, id),
      env.DB.prepare(addTimeSql('part1', 'candidate_id = ?2')).bind(minutes, id),
    ]);
    const p2 = Number(res[0].meta?.changes || 0), p1 = Number(res[1].meta?.changes || 0);
    if (!p1 && !p2) return json({ error: 'This candidate is not in the test right now. If their test closed early, use Resume on their page.' }, { status: 409 });
    await audit(env, 'add_time', id, `+${minutes} min (Part ${p1 ? 1 : 2})`);
    return json({ ok: true, minutes, part: p1 ? 1 : 2 });
  }

  const res = await env.DB.batch([
    env.DB.prepare(addTimeSql('part2', 'NOT (part1_started_at IS NOT NULL AND part1_submitted_at IS NULL)')).bind(minutes),
    env.DB.prepare(addTimeSql('part1', '1 = 1')).bind(minutes),
  ]);
  const n = Number(res[0].meta?.changes || 0) + Number(res[1].meta?.changes || 0);
  await audit(env, 'add_time', null, `+${minutes} min for everyone in the test (${n})`);
  return json({ ok: true, minutes, count: n });
}

type Audit = (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>;

async function testWindowRoute(request: Request, env: Env, role: string, audit: Audit): Promise<Response> {
  const key = windowKey(openSetting(env).key);
  if (request.method === 'GET') {
    const w = await testWindow(env);
    return json({ window: w, state: w ? windowState(w) : null, open: await testIsOpen(env) });
  }
  if (request.method !== 'PUT' && request.method !== 'DELETE') return json({ error: 'Method not allowed' }, { status: 405 });
  if (role !== 'manager') return json({ error: 'Only a manager can schedule the test.' }, { status: 403 });
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
    await audit(env, 'test_schedule', null, 'schedule removed');
    return json({ ok: true, window: null, state: null, open: await testIsOpen(env) });
  }
  const b = await request.json<unknown>().catch(() => ({}));
  const v = validateWindow(b);
  if (!v.ok) return json({ error: v.error }, { status: 400 });
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, JSON.stringify(v.window)).run();
  await audit(env, 'test_schedule', null, `opens ${v.window.opensAt}, closes ${v.window.closesAt}`);
  return json({ ok: true, window: v.window, state: windowState(v.window), open: await testIsOpen(env) });
}

async function extraTimeRoute(request: Request, env: Env, id: string, role: string, audit: Audit): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
  if (role !== 'manager') return json({ error: 'Only a manager can give extra time.' }, { status: 403 });
  const b = await request.json<{ pct?: unknown }>().catch(() => ({} as { pct?: unknown }));
  const pct = Number(b.pct);
  if (!Number.isInteger(pct) || pct < 0 || pct > SCHEDULE_LIMITS.maxExtraPct) return json({ error: `Extra time is a whole percentage from 0 to ${SCHEDULE_LIMITS.maxExtraPct}.` }, { status: 400 });
  await ensureExtraTimeCol(env);
  await ensureDocsAttemptCols(env);
  const r = await env.DB.prepare('UPDATE candidates SET extra_time_pct = ? WHERE id = ?').bind(pct || null, id).run();
  if (!Number(r.meta?.changes || 0)) return json({ error: 'Not found' }, { status: 404 });
  const at = await env.DB.prepare('SELECT part1_started_at, part1_submitted_at, part2_started_at, part2_submitted_at FROM attempts WHERE candidate_id = ?').bind(id).first<Record<string, string | null>>();
  const running = !!at && ((!!at.part1_started_at && !at.part1_submitted_at) || (!!at.part2_started_at && !at.part2_submitted_at));
  await audit(env, 'extra_time', id, pct ? `${pct}% extra time` : 'extra time removed');
  return json({ ok: true, pct, running });
}
