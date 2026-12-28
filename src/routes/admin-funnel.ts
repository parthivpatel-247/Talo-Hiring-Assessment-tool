import type { Env } from '../types';
import { json } from '../lib/auth';
import { ensurePipeline } from '../lib/pipeline';

/**
 * Hiring funnel (both teams, every staff role): how far each candidate got, by college.
 *   GET /api/admin/funnel → { steps, colleges, outcomes, daysInStage, total }
 *
 * "Reached" counts are cumulative: a hired candidate also counts as tested, shortlisted,
 * interviewed and offered. A candidate's furthest step comes from their test status and
 * their stage history (so someone rejected after an interview still counts as
 * interviewed). Days in a stage come from the stage history: the time from entering a
 * stage to the next move (or to now, for candidates still in it).
 * Two queries, whatever the number of candidates.
 */
export const FUNNEL_STEPS = [
  ['uploaded', 'Uploaded'], ['started', 'Started the test'], ['submitted', 'Submitted'],
  ['shortlisted', 'Shortlisted'], ['interview', 'Interview'], ['offer', 'Offer'], ['hired', 'Hired'],
] as const;
const STATUS_LEVEL: Record<string, number> = { in_progress: 1, grading: 2, submitted: 2, evaluated: 2, rejected: 2, shortlisted: 3 };
const STAGE_LEVEL: Record<string, number> = { shortlisted: 3, interview: 4, offer: 5, hired: 6 };
const TIMED = ['shortlisted', 'interview', 'offer'] as const;

interface Row { id: string; college: string | null; status: string; stage: string | null; started: number; status_before_revoke?: string | null }
interface LogRow { candidate_id: string; stage: string; at: string }

const ms = (at: string) => Date.parse(at.includes('T') ? at : at.replace(' ', 'T') + 'Z');

export function computeFunnel(cands: Row[], log: LogRow[], now = Date.now()) {
  const byCand = new Map<string, LogRow[]>();
  for (const l of log) { const a = byCand.get(l.candidate_id) ?? []; a.push(l); byCand.set(l.candidate_id, a); }
  const blank = () => FUNNEL_STEPS.map(() => 0);
  const all = blank();
  const colleges = new Map<string, number[]>();
  const outcomes = { rejected: 0, not_selected: 0, withdrew: 0 };
  const spent: Record<string, number[]> = { shortlisted: [], interview: [], offer: [] };
  for (const c of cands) {
    const hist = byCand.get(c.id) ?? [];
    // Rejected by revoking access before grading: count how far they had got.
    const status = c.status === 'rejected' && c.status_before_revoke ? c.status_before_revoke : c.status;
    let level = STATUS_LEVEL[status] ?? (c.started ? 1 : 0);
    if (c.started && level < 1) level = 1;
    if (c.status === 'shortlisted' && c.stage && STAGE_LEVEL[c.stage]) level = Math.max(level, STAGE_LEVEL[c.stage]);
    for (const h of hist) if (STAGE_LEVEL[h.stage]) level = Math.max(level, STAGE_LEVEL[h.stage]);
    const key = c.college || 'Unassigned';
    const row = colleges.get(key) ?? blank();
    for (let i = 0; i <= level; i++) { all[i]++; row[i]++; }
    colleges.set(key, row);
    if (c.status === 'rejected') outcomes.rejected++;
    else if (c.status === 'shortlisted' && c.stage === 'not_selected') outcomes.not_selected++;
    else if (c.status === 'shortlisted' && c.stage === 'withdrew') outcomes.withdrew++;
    // Time in each stage, from one move to the next.
    for (let i = 0; i < hist.length; i++) {
      const s = hist[i].stage;
      if (!(TIMED as readonly string[]).includes(s)) continue;
      const end = i + 1 < hist.length ? ms(hist[i + 1].at) : (c.status === 'shortlisted' && (c.stage ?? 'shortlisted') === s ? now : NaN);
      const d = (end - ms(hist[i].at)) / 86_400_000;
      if (Number.isFinite(d) && d >= 0) spent[s].push(d);
    }
  }
  const avg = (a: number[]) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 10) / 10 : null);
  return {
    steps: FUNNEL_STEPS.map(([key, label], i) => ({ key, label, reached: all[i] })),
    colleges: [...colleges.entries()].sort((a, b) => b[1][0] - a[1][0] || a[0].localeCompare(b[0]))
      .map(([college, r]) => ({ college, reached: r })),
    outcomes,
    daysInStage: Object.fromEntries(TIMED.map((s) => [s, { avg: avg(spent[s]), n: spent[s].length }])),
    total: cands.length,
  };
}

export async function handleFunnelRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== '/api/admin/funnel' || request.method !== 'GET') return null;
  await ensurePipeline(env);
  const [cands, log] = await env.DB.batch([
    env.DB.prepare(
      `SELECT c.id, c.college, c.status, c.stage, c.status_before_revoke,
              CASE WHEN a.part1_started_at IS NOT NULL OR a.part2_started_at IS NOT NULL THEN 1 ELSE 0 END AS started
       FROM candidates c LEFT JOIN attempts a ON a.candidate_id = c.id`
    ),
    env.DB.prepare('SELECT candidate_id, stage, at FROM candidate_stage_log ORDER BY candidate_id, id'),
  ]);
  return json(computeFunnel((cands.results ?? []) as unknown as Row[], (log.results ?? []) as unknown as LogRow[]));
}
