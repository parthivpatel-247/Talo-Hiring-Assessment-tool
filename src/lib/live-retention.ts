import type { Env } from '../types';
import { deletePadsFor } from './pad';
import { newId } from './db';
import { deleteFiles } from './files';
import { ensureLiveSchema } from './live';

/**
 * Retention for live interviews (Support). A live candidate, with their resume, tests,
 * answers, snapshots, events, marks, verdicts, AI reviews and AI call log, is deleted
 * LIVE_RETENTION_DAYS (default 180) after the last activity on them: any change to the
 * candidate (the decision included), a test issued, started or handed in, a mark or a
 * verdict. A manager can tick "Keep" on a candidate to exclude them.
 *
 * Runs in the nightly cron. A fixed number of queries however many expire.
 */

export function liveRetentionDays(env: Env): number {
  const n = Math.round(Number(env.LIVE_RETENTION_DAYS));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 3650) : 180;
}

/** Last activity on each live candidate, in ms since 1970. */
const LAST_ACTIVITY = `MAX(
  COALESCE(CAST(strftime('%s', c.updated_at) AS INTEGER) * 1000, 0),
  COALESCE(c.decided_at, 0),
  COALESCE((SELECT MAX(MAX(t.created_at, COALESCE(t.started_at, 0), COALESCE(t.submitted_at, 0))) FROM live_tests t WHERE t.candidate_id = c.id), 0),
  COALESCE((SELECT MAX(m.updated_at) FROM live_marks m JOIN live_tests t ON t.id = m.test_id WHERE t.candidate_id = c.id), 0),
  COALESCE((SELECT MAX(v.submitted_at) FROM live_verdicts v JOIN live_tests t ON t.id = v.test_id WHERE t.candidate_id = c.id), 0)
)`;

/** For the admin: when each candidate would be deleted (ms), or null when kept. */
export function deleteAfterSql(days: number): string {
  return `CASE WHEN COALESCE(c.keep, 0) = 1 THEN NULL ELSE ${LAST_ACTIVITY} + ${days} * 86400000 END`;
}

export async function purgeExpiredLive(env: Env, now = Date.now()): Promise<number> {
  // Nothing to do on a database that has never had a live candidate.
  const has = await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'live_candidates'").first();
  if (!has) return 0;
  await ensureLiveSchema(env); // the keep column, on a database made before it existed
  const days = liveRetentionDays(env);
  const cutoff = now - days * 86400000;
  const expired = (await env.DB.prepare(
    `SELECT c.id, c.name, c.resume_key FROM live_candidates c
     WHERE COALESCE(c.keep, 0) = 0 AND ${LAST_ACTIVITY} < ?`
  ).bind(cutoff).all<{ id: string; name: string; resume_key: string | null }>()).results ?? [];
  if (!expired.length) return 0;

  const ids = JSON.stringify(expired.map((e) => e.id));
  const keys = expired.map((e) => e.resume_key).filter((k): k is string => !!k);
  // Resume files first: if they can't go, nothing goes tonight (the rows point at them).
  try {
    await deleteFiles(env, keys);
  } catch (err) {
    console.error('Live retention postponed: resume files could not be deleted', err);
    await log(env, 'live_retention_postponed', `${expired.length} live candidate(s) past ${days} days kept until tomorrow: their resume files could not be deleted`);
    return 0;
  }
  await deletePadsFor(env, expired.map((e) => e.id)); // coding pads (lib/pad.ts)
  const tests = `(SELECT id FROM live_tests WHERE candidate_id IN (SELECT value FROM json_each(?)))`;
  await env.DB.batch([
    ...['live_test_cases', 'live_answers', 'live_answer_snapshots', 'live_events', 'live_marks', 'live_verdicts', 'live_ai_reviews']
      .map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE test_id IN ${tests}`).bind(ids)),
    env.DB.prepare('DELETE FROM live_tests WHERE candidate_id IN (SELECT value FROM json_each(?))').bind(ids),
    env.DB.prepare('DELETE FROM live_ai_runs WHERE candidate_id IN (SELECT value FROM json_each(?))').bind(ids),
    env.DB.prepare('DELETE FROM live_candidates WHERE id IN (SELECT value FROM json_each(?))').bind(ids),
  ]);
  await log(env, 'live_retention_purge', `${expired.length} live candidate(s) with no activity for ${days} days deleted`);
  return expired.length;
}

async function log(env: Env, action: string, detail: string): Promise<void> {
  try {
    await env.DB.prepare('INSERT INTO admin_audit (id, action, candidate_id, detail) VALUES (?, ?, NULL, ?)')
      .bind(newId('aud'), action, detail.slice(0, 500)).run();
  } catch { /* best effort */ }
}
