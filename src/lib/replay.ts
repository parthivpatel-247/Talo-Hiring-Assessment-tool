import type { Env } from '../types';
import { json } from './auth';
import { addColumnTo, ensureOnce } from './db';
import { isDocs } from './team';

/**
 * Typing replay (Support Part 1, and both Writers parts): how an answer was written, for staff. The test page
 * samples the answer every 2 seconds and, when it changed, records one edit: the
 * characters replaced at one place. Edits ride along with the usual autosave (no extra
 * requests) and are appended to the answer's row (part1_answers.replay), so they are
 * deleted with the answer, the candidate, and by the 15-day clean-up.
 *
 * One edit per line, as JSON: [page, seq, t, start, removed, inserted]
 *   page      a short random id per page load (with seq, it lets a resent edit be ignored)
 *   seq       1, 2, 3 … within that page load
 *   t         seconds since the part started (as the page saw it)
 *   start     where the change begins (characters)
 *   removed   how many characters were replaced
 *   inserted  the new text
 */
export const REPLAY_LIMITS = { maxPerSave: 32_000, maxPerAnswer: 200_000, maxEditsPerSave: 400 };

export async function ensureReplayCol(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'answers.replay', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE part1_answers ADD COLUMN replay TEXT');
    if (isDocs(env)) await addColumnTo(env.DB, 'ALTER TABLE part2_answers ADD COLUMN replay TEXT'); // Writers Part 2 (open book)
  });
}

/** The edits a save carries, checked and re-serialised; '' when there are none or they're malformed. */
export function cleanReplay(v: unknown): string {
  if (typeof v !== 'string' || !v || v.length > REPLAY_LIMITS.maxPerSave) return '';
  const lines = v.split('\n').filter(Boolean);
  if (lines.length > REPLAY_LIMITS.maxEditsPerSave) return '';
  const out: string[] = [];
  for (const l of lines) {
    let e: unknown;
    try { e = JSON.parse(l); } catch { return ''; }
    if (!Array.isArray(e) || e.length !== 6) return '';
    const [page, seq, t, start, removed, inserted] = e;
    if (typeof page !== 'string' || !/^[a-z0-9]{1,8}$/i.test(page) || !Number.isInteger(seq) || seq < 1 || typeof t !== 'number' || t < 0 || t > 86_400
      || !Number.isInteger(start) || start < 0 || !Number.isInteger(removed) || removed < 0 || typeof inserted !== 'string') return '';
    out.push(JSON.stringify([page, seq, Math.round(t * 10) / 10, start, removed, inserted]));
  }
  return out.length ? out.join('\n') + '\n' : '';
}

/** SQL to append a save's edits to the stored ones, up to the per-answer cap (bind the edits twice). */
export const APPEND_REPLAY = `replay = CASE WHEN ?1 = '' OR length(COALESCE(replay, '')) + length(?1) > ${REPLAY_LIMITS.maxPerAnswer} THEN replay ELSE COALESCE(replay, '') || ?1 END`;

/** Staff: GET /api/admin/candidates/:id/replay?q=<question id> → { replay, answer } */
export async function handleReplayAdmin(request: Request, env: Env, path: string): Promise<Response | null> {
  const m = path.match(/^\/api\/admin\/candidates\/([^/]+)\/replay$/);
  if (!m) return null;
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, { status: 405 });
  await ensureReplayCol(env);
  const url = new URL(request.url);
  const q = url.searchParams.get('q') || '';
  const table = isDocs(env) && url.searchParams.get('part') === '2' ? 'part2_answers' : 'part1_answers';
  const row = await env.DB.prepare(`SELECT replay, answer_text FROM ${table} WHERE candidate_id = ? AND question_id = ?`)
    .bind(decodeURIComponent(m[1]), q).first<{ replay: string | null; answer_text: string | null }>();
  if (!row) return json({ error: 'Not found' }, { status: 404 });
  return json({ replay: row.replay || '', answer: row.answer_text || '' });
}
