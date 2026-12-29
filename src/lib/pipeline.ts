import type { Env } from '../types';
import { emitEvent } from './webhooks';
import { json } from './auth';
import { addColumnTo, ensureOnce } from './db';

/**
 * Hiring stages after the test (both teams). A shortlisted candidate moves through
 * Interview → Offer → Hired, or ends as Not selected or Withdrew. `candidates.stage`
 * holds the current one (NULL = just shortlisted); `candidate_stage_log` keeps every
 * move with who made it, when, and an optional note, shortlisting and rejecting included.
 * The test's own `status` is unchanged: stages apply only while status = 'shortlisted'.
 */
export const STAGES = ['interview', 'offer', 'hired', 'not_selected', 'withdrew'] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABEL: Record<string, string> = {
  shortlisted: 'Shortlisted', interview: 'Interview', offer: 'Offer', hired: 'Hired', not_selected: 'Not selected', withdrew: 'Withdrew', rejected: 'Rejected',
};
export const STAGE_NOTE_MAX = 500;

export async function ensurePipeline(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'pipeline', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE candidates ADD COLUMN stage TEXT');
    await addColumnTo(env.DB, 'ALTER TABLE candidates ADD COLUMN stage_at TEXT');
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS candidate_stage_log (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           candidate_id TEXT NOT NULL,
           stage TEXT NOT NULL,
           note TEXT,
           by_name TEXT,
           at TEXT NOT NULL DEFAULT (datetime('now')))`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_stage_log_candidate ON candidate_stage_log(candidate_id, id)'),
    ]);
  });
}

/** Record a decision on the test (shortlisted / rejected) in the stage history; a reject clears the stage. */
export async function logDecision(env: Env, candidateId: string, decision: 'shortlisted' | 'rejected', by: string): Promise<void> {
  await ensurePipeline(env);
  const log = env.DB.prepare('INSERT INTO candidate_stage_log (candidate_id, stage, by_name) VALUES (?, ?, ?)').bind(candidateId, decision, by);
  await env.DB.batch(decision === 'rejected'
    ? [env.DB.prepare("UPDATE candidates SET stage = NULL, stage_at = datetime('now') WHERE id = ?").bind(candidateId), log]
    : [log]);
}

/**
 * POST /api/admin/candidates/:id/stage  { stage, note? }  — any staff role (like Shortlist).
 * GET  /api/admin/candidates/:id/stages — the history, oldest first.
 */
export async function handlePipelineRoute(
  request: Request, env: Env, path: string, who: () => Promise<string>,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>
): Promise<Response | null> {
  const m = path.match(/^\/api\/admin\/candidates\/([^/]+)\/(stage|stages)$/);
  if (!m) return null;
  const [, id, what] = m;
  await ensurePipeline(env);
  if (what === 'stages' && request.method === 'GET') {
    const c = await env.DB.prepare('SELECT status, stage FROM candidates WHERE id = ?').bind(id).first<{ status: string; stage: string | null }>();
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    const log = await env.DB.prepare('SELECT stage, note, by_name AS "by", at FROM candidate_stage_log WHERE candidate_id = ? ORDER BY id').bind(id).all();
    return json({ status: c.status, stage: c.stage, history: log.results ?? [] });
  }
  if (what !== 'stage' || request.method !== 'POST') return null;
  const b = await request.json<{ stage?: unknown; note?: unknown }>().catch(() => ({} as { stage?: unknown; note?: unknown }));
  const stage = b.stage === 'shortlisted' ? null : (STAGES as readonly string[]).includes(String(b.stage)) ? String(b.stage) : undefined;
  if (stage === undefined) return json({ error: 'Pick a stage: Shortlisted, Interview, Offer, Hired, Not selected or Withdrew.' }, { status: 400 });
  if (b.note != null && typeof b.note !== 'string') return json({ error: 'The note must be text.' }, { status: 400 });
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, STAGE_NOTE_MAX) || null : null;
  const by = await who();
  // One batch: the move happens only for a shortlisted candidate, and the history line
  // is written only if the move happened.
  const [moved] = await env.DB.batch([
    env.DB.prepare("UPDATE candidates SET stage = ?, stage_at = datetime('now') WHERE id = ? AND status = 'shortlisted' AND COALESCE(stage, '') <> COALESCE(?, '')").bind(stage, id, stage),
    env.DB.prepare(
      `INSERT INTO candidate_stage_log (candidate_id, stage, note, by_name)
       SELECT ?, ?, ?, ? WHERE changes() > 0`
    ).bind(id, stage ?? 'shortlisted', note, by),
  ]);
  if (!moved.meta?.changes) {
    const c = await env.DB.prepare('SELECT status, stage FROM candidates WHERE id = ?').bind(id).first<{ status: string; stage: string | null }>();
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    if (c.status !== 'shortlisted') return json({ error: 'Only a shortlisted candidate has hiring stages. Shortlist them first.' }, { status: 409 });
    return json({ ok: true, stage: c.stage, unchanged: true });
  }
  await audit(env, 'stage', id, `${STAGE_LABEL[stage ?? 'shortlisted']}${note ? ` · ${note.slice(0, 200)}` : ''}`);
  await emitEvent(env, 'candidate.stage_changed', [id], { stage: stage ?? 'shortlisted' });
  return json({ ok: true, stage });
}

/** The Status filter (candidate list and exports): a stage name picks shortlisted candidates at that stage. */
export function matchesStatusFilter(c: { status: string; stage?: string | null }, f: string): boolean {
  if (f === 'all') return true;
  if ((STAGES as readonly string[]).includes(f)) return c.status === 'shortlisted' && c.stage === f;
  return c.status === f;
}

/** Status as written in exports: "shortlisted · Interview" once a stage is set. */
export function statusWithStage(c: { status: string; stage?: string | null }): string {
  return c.status === 'shortlisted' && c.stage ? `shortlisted · ${STAGE_LABEL[c.stage] ?? c.stage}` : c.status;
}
