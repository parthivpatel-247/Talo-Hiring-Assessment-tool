import type { Env } from '../types';
import { emitEvent } from '../lib/webhooks';
import { json } from '../lib/auth';
import { ensureManagerEditCols } from '../lib/db';
import { ensurePipeline, STAGES, STAGE_LABEL, STAGE_NOTE_MAX } from '../lib/pipeline';

/**
 * Bulk actions on many candidates at once (both teams; any staff role except
 * Interviewer, the same as one at a time):
 *   POST /api/admin/candidates/bulk { action: 'shortlist' | 'reject', ids }
 *   POST /api/admin/candidates/bulk { action: 'stage', stage, note?, ids }
 *
 * The same rules as one candidate: only graded candidates are shortlisted or
 * rejected (never one testing again or revoked before grading), only shortlisted ones
 * change stage, and a reject clears the stage. Set-based: a fixed handful of queries
 * however many candidates (the Free plan allows 50 per request). The AI interview guide
 * isn't written in bulk; it's on each candidate's page.
 */
export const BULK_MAX = 200;

export async function handleBulkRoute(
  request: Request, env: Env, path: string, who: () => Promise<string>,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>
): Promise<Response | null> {
  if (path !== '/api/admin/candidates/bulk' || request.method !== 'POST') return null;
  const b = await request.json<{ action?: unknown; ids?: unknown; stage?: unknown; note?: unknown }>().catch(() => ({} as Record<string, unknown>));
  if (!Array.isArray(b.ids) || !b.ids.length || b.ids.some((x) => typeof x !== 'string' || !x || x.length > 100)) return json({ error: 'Select at least one candidate.' }, { status: 400 });
  const ids = [...new Set(b.ids as string[])];
  if (ids.length > BULK_MAX) return json({ error: `At most ${BULK_MAX} candidates at a time.` }, { status: 400 });
  const list = JSON.stringify(ids);
  await ensurePipeline(env);
  await ensureManagerEditCols(env);
  const by = await who();

  if (b.action === 'shortlist' || b.action === 'reject') {
    const to = b.action === 'shortlist' ? 'shortlisted' : 'rejected';
    const changed = ((await env.DB.prepare(
      `UPDATE candidates SET status = ?, status_before_revoke = NULL${to === 'rejected' ? ", stage = NULL, stage_at = datetime('now')" : ''}
        WHERE id IN (SELECT value FROM json_each(?)) AND status <> ?
          AND status IN ('evaluated','shortlisted','rejected')
          AND (status_before_revoke IS NULL OR status_before_revoke IN ('evaluated','shortlisted','rejected'))
        RETURNING id`
    ).bind(to, list, to).all<{ id: string }>()).results ?? []).map((r) => r.id);
    const done = JSON.stringify(changed);
    const already = ((await env.DB.prepare('SELECT id FROM candidates WHERE id IN (SELECT value FROM json_each(?)) AND status = ? AND id NOT IN (SELECT value FROM json_each(?))')
      .bind(list, to, done).all<{ id: string }>()).results ?? []).map((r) => r.id);
    if (changed.length) {
      await env.DB.prepare('INSERT INTO candidate_stage_log (candidate_id, stage, by_name) SELECT value, ?, ? FROM json_each(?)').bind(to, by, done).run();
      await audit(env, `bulk_${b.action}`, null, `${changed.length} candidate(s): ${changed.slice(0, 40).join(', ')}${changed.length > 40 ? '…' : ''}`);
      await emitEvent(env, 'candidate.decided', changed, { decision: to });
    }
    return json({ ok: true, changed: changed.length, already: already.length, skipped: ids.length - changed.length - already.length });
  }

  if (b.action === 'stage') {
    const stage = b.stage === 'shortlisted' ? null : (STAGES as readonly string[]).includes(String(b.stage)) ? String(b.stage) : undefined;
    if (stage === undefined) return json({ error: 'Pick a stage.' }, { status: 400 });
    if (b.note != null && typeof b.note !== 'string') return json({ error: 'The note must be text.' }, { status: 400 });
    const note = typeof b.note === 'string' ? b.note.trim().slice(0, STAGE_NOTE_MAX) || null : null;
    const changed = ((await env.DB.prepare(
      `UPDATE candidates SET stage = ?, stage_at = datetime('now')
        WHERE id IN (SELECT value FROM json_each(?)) AND status = 'shortlisted' AND COALESCE(stage, '') <> COALESCE(?, '')
        RETURNING id`
    ).bind(stage, list, stage).all<{ id: string }>()).results ?? []).map((r) => r.id);
    if (changed.length) {
      await env.DB.prepare('INSERT INTO candidate_stage_log (candidate_id, stage, note, by_name) SELECT value, ?, ?, ? FROM json_each(?)')
        .bind(stage ?? 'shortlisted', note, by, JSON.stringify(changed)).run();
      await audit(env, 'bulk_stage', null, `${STAGE_LABEL[stage ?? 'shortlisted']} · ${changed.length} candidate(s)${note ? ` · ${note.slice(0, 120)}` : ''}`);
      await emitEvent(env, 'candidate.stage_changed', changed, { stage: stage ?? 'shortlisted' });
    }
    const shortlisted = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM candidates WHERE id IN (SELECT value FROM json_each(?)) AND status = 'shortlisted'").bind(list).first<{ n: number }>())?.n) || 0;
    return json({ ok: true, changed: changed.length, already: shortlisted - changed.length, skipped: ids.length - shortlisted });
  }
  return json({ error: 'Choose Shortlist, Reject or Move to a stage.' }, { status: 400 });
}
