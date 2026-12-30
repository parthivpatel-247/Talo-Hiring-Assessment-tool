import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce } from './db';
import { isDocs } from './team';
import { draftQuestions } from './openai';

/**
 * AI question drafts (Support, managers): Question bank → Draft questions with AI.
 *
 * A manager picks a type, a topic, a level and how many (1–5); the AI writes original
 * questions with a model answer and topic tags. They wait here as DRAFTS: never in the
 * question bank, never given to a candidate. The manager reads each one, edits it if
 * needed, and Approves it, which adds it to the bank the normal way (with AI enrichment:
 * sample data, rubric, hint), or Discards it.
 *
 *   GET    /api/admin/question-drafts
 *   POST   /api/admin/question-drafts              { category, topic, difficulty, count }
 *   POST   /api/admin/question-drafts/:id/approve  { prompt?, referenceAnswer?, options?, correct?, marks? }
 *   DELETE /api/admin/question-drafts/:id
 */
const CATEGORIES = new Set(['sql', 'python', 'dsa', 'scenario', 'mcq']);
const LEVELS = new Set(['easy', 'medium', 'hard']);
const MAX_WAITING = 50;

async function ensureDrafts(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'question_drafts', async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS question_drafts (
         id TEXT PRIMARY KEY, category TEXT NOT NULL, difficulty TEXT NOT NULL, topic TEXT,
         prompt TEXT NOT NULL, reference_answer TEXT, tags TEXT, options_json TEXT, correct_option INTEGER,
         created_by TEXT, created_at TEXT NOT NULL)`
    ).run();
  });
}

export async function handleQuestionDrafts(
  request: Request, env: Env, path: string, role: string, who: () => Promise<string>,
  addQuestion: (body: Record<string, unknown>) => Promise<Response>,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>
): Promise<Response | null> {
  if (!path.startsWith('/api/admin/question-drafts')) return null;
  if (isDocs(env)) return json({ error: 'Not found' }, { status: 404 });
  if (role !== 'manager') return json({ error: 'Only a manager can draft questions.' }, { status: 403 });
  await ensureDrafts(env);
  const list = async () => {
    const rows = (await env.DB.prepare('SELECT * FROM question_drafts ORDER BY created_at DESC, id').all<Record<string, unknown>>()).results ?? [];
    return rows.map((r) => ({ ...r, tags: r.tags ? String(r.tags).split(',') : [], options: r.options_json ? JSON.parse(String(r.options_json)) : null }));
  };

  if (path === '/api/admin/question-drafts' && request.method === 'GET') return json({ drafts: await list() });

  if (path === '/api/admin/question-drafts' && request.method === 'POST') {
    const b = await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const category = String(b.category ?? '');
    const difficulty = String(b.difficulty ?? 'medium');
    const topic = String(b.topic ?? '').trim().slice(0, 120);
    const count = Math.round(Number(b.count ?? 3));
    if (!CATEGORIES.has(category)) return json({ error: 'Pick a question type.' }, { status: 400 });
    if (!LEVELS.has(difficulty)) return json({ error: 'Level must be easy, medium or hard.' }, { status: 400 });
    if (!Number.isInteger(count) || count < 1 || count > 5) return json({ error: 'Draft 1 to 5 at a time.' }, { status: 400 });
    const waiting = await env.DB.prepare('SELECT COUNT(*) AS n FROM question_drafts').first<{ n: number }>();
    if (Number(waiting?.n) + count > MAX_WAITING) return json({ error: `At most ${MAX_WAITING} drafts can wait. Approve or discard some first.` }, { status: 409 });
    // The AI sees the first line of up to 40 questions of this type, so it doesn't repeat them.
    const avoid = ((await env.DB.prepare('SELECT prompt FROM question_bank WHERE category = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 40').bind(category).all<{ prompt: string }>().catch(() => ({ results: [] as { prompt: string }[] }))).results ?? [])
      .map((r) => r.prompt.split('\n')[0].slice(0, 140));
    let drafted;
    try { drafted = await draftQuestions(env, category as 'sql', topic, difficulty as 'easy', count, avoid); }
    catch (err) { return json({ error: `The AI could not draft questions: ${err instanceof Error ? err.message : String(err)}` }, { status: 502 }); }
    if (!drafted.length) return json({ error: 'The AI returned no usable questions. Try again, or name a narrower topic.' }, { status: 502 });
    const by = await who();
    const now = new Date().toISOString();
    await env.DB.batch(drafted.map((q) => env.DB.prepare(
      'INSERT INTO question_drafts (id, category, difficulty, topic, prompt, reference_answer, tags, options_json, correct_option, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(`qd_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`, category, difficulty, topic || null, q.prompt, q.reference_answer || null,
      q.tags.join(',') || null, q.options ? JSON.stringify(q.options) : null, q.correct ?? null, by, now)));
    await audit(env, 'questions_drafted', null, `${drafted.length} ${category.toUpperCase()} (${difficulty})${topic ? ` · ${topic}` : ''}`);
    return json({ ok: true, added: drafted.length, drafts: await list() });
  }

  const m = path.match(/^\/api\/admin\/question-drafts\/([^/]+)(\/approve)?$/);
  if (!m) return json({ error: 'Not found' }, { status: 404 });
  const d = await env.DB.prepare('SELECT * FROM question_drafts WHERE id = ?').bind(m[1]).first<Record<string, string | number | null>>();
  if (!d) return json({ error: 'That draft is gone (approved or discarded).' }, { status: 404 });

  if (!m[2] && request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM question_drafts WHERE id = ?').bind(d.id).run();
    await audit(env, 'question_draft_discarded', null, String(d.prompt).slice(0, 120));
    return json({ ok: true });
  }
  if (m[2] && request.method === 'POST') {
    const b = await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    // The manager's edits win; otherwise the draft as written. Added the normal way:
    // the same checks, AI enrichment and audit line as "Add a question".
    const res = await addQuestion({
      category: d.category,
      prompt: typeof b.prompt === 'string' && b.prompt.trim() ? b.prompt : d.prompt,
      referenceAnswer: typeof b.referenceAnswer === 'string' ? b.referenceAnswer : d.reference_answer ?? undefined,
      difficulty: d.difficulty,
      tags: d.tags ? String(d.tags).split(',') : [],
      ...(b.marks != null ? { marks: b.marks } : {}),
      ...(d.category === 'mcq' ? { options: Array.isArray(b.options) ? b.options : JSON.parse(String(d.options_json || '[]')), correct: b.correct ?? d.correct_option } : {}),
    });
    const out = await res.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    if (!res.ok) return json(out, { status: res.status });
    await env.DB.prepare('DELETE FROM question_drafts WHERE id = ?').bind(d.id).run();
    return json({ ok: true, questionId: out.id, enrichError: out.enrichError ?? null });
  }
  return json({ error: 'Not found' }, { status: 404 });
}
