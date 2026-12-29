import type { Env } from '../types';
import { json } from '../lib/auth';
import { isDocs } from '../lib/team';
import { ensureFeatureCols } from '../lib/features';
import { ensureCodeLangCol } from '../lib/code-langs';
import { ensureOnce } from '../lib/db';

/**
 * Similar answers (both teams, every staff role): GET /api/admin/similar returns every
 * non-empty answer to a bank question, grouped by question, for the staff member's
 * browser to compare (public/admin/similar.js). Comparing hundreds of answers pairwise
 * is too much CPU for one Worker request on the Free plan (about 10 ms), so the server
 * only reads: 4 queries however many candidates. Part 2 questions written for one
 * candidate (from their resume) have nothing to compare with and are left out.
 */
const MAX_CHARS = 6000;

/**
 * Copy check against past drives: after a comparison, the browser sends a fingerprint of
 * each distinctive answer (a MinHash of its own pieces: 64 numbers, from which the answer
 * can't be rebuilt). While the candidate exists it is linked to them; the 15-day clean-up
 * removes the link and keeps only the fingerprint, the question, and a label (college
 * and month), for PRINT_DAYS. Deleting a candidate by hand deletes theirs. Later drives
 * are compared with these.
 *
 *   POST /api/admin/similar/prints { prints: [{ c, q, sig }] }   up to 100 at a time
 */
export const PRINT_DAYS = 730;
const PRINT_BATCH = 100;
export async function ensurePrints(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'answer_prints', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS answer_prints (
           id TEXT PRIMARY KEY,
           candidate_id TEXT,
           question_id TEXT NOT NULL,
           sig TEXT NOT NULL,
           label TEXT,
           created_at TEXT NOT NULL)`
      ),
      env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_prints_candidate ON answer_prints(candidate_id, question_id) WHERE candidate_id IS NOT NULL'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_prints_question ON answer_prints(question_id)'),
    ]);
  });
}

async function savePrints(request: Request, env: Env): Promise<Response> {
  const b = await request.json<{ prints?: unknown }>().catch(() => ({} as { prints?: unknown }));
  if (!Array.isArray(b.prints) || !b.prints.length || b.prints.length > PRINT_BATCH) return json({ error: `Send 1 to ${PRINT_BATCH} fingerprints.` }, { status: 400 });
  const rows: { c: string; q: string; sig: string }[] = [];
  for (const p of b.prints as Record<string, unknown>[]) {
    if (typeof p.c !== 'string' || typeof p.q !== 'string' || typeof p.sig !== 'string' || p.c.length > 80 || p.q.length > 80 || !/^[A-Za-z0-9+/]{342}==$/.test(p.sig)) {
      return json({ error: 'Each fingerprint needs c, q and a 64-number signature.' }, { status: 400 });
    }
    rows.push({ c: p.c, q: p.q, sig: p.sig });
  }
  await ensurePrints(env);
  const now = new Date().toISOString();
  // 20 rows per statement (100 values: D1's limit per statement), so 100 prints are 5 statements.
  const stmts = [];
  for (let i = 0; i < rows.length; i += 20) {
    const part = rows.slice(i, i + 20);
    stmts.push(env.DB.prepare(
      `INSERT INTO answer_prints (id, candidate_id, question_id, sig, label, created_at)
       SELECT v.column1, c.id, v.column3, v.column4,
              COALESCE(NULLIF(c.college, ''), 'No college') || ' · ' || strftime('%Y-%m', COALESCE(c.created_at, 'now')), v.column5
         FROM (VALUES ${part.map(() => '(?, ?, ?, ?, ?)').join(', ')}) v JOIN candidates c ON c.id = v.column2
       WHERE true
       ON CONFLICT (candidate_id, question_id) WHERE candidate_id IS NOT NULL DO UPDATE SET sig = excluded.sig, created_at = excluded.created_at`
    ).bind(...part.flatMap((r) => [crypto.randomUUID(), r.c, r.q, r.sig, now])));
  }
  const res = await env.DB.batch(stmts);
  return json({ ok: true, saved: res.reduce((n, r) => n + Number(r.meta?.changes || 0), 0) });
}

export async function handleSimilarRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path === '/api/admin/similar/prints') {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
    return savePrints(request, env);
  }
  if (path !== '/api/admin/similar' || request.method !== 'GET') return null;
  await ensurePrints(env);
  await ensureFeatureCols(env); // part, part2_questions.source_question_id
  const docs = isDocs(env);
  if (!docs) await ensureCodeLangCol(env);
  const [qs, p1, p2, cands, past] = await env.DB.batch([
    env.DB.prepare(`SELECT id, category, ${docs ? "CASE WHEN category = 'part2' THEN 2 ELSE 1 END" : 'COALESCE(part, 1)'} AS part, substr(prompt, 1, 200) AS prompt, reference_answer FROM question_bank WHERE category <> 'mcq'`),
    env.DB.prepare(`SELECT candidate_id AS c, question_id AS q, substr(answer_text, 1, ${MAX_CHARS}) AS t${docs ? '' : ', code_lang AS lang'} FROM part1_answers WHERE TRIM(COALESCE(answer_text, '')) <> ''`),
    env.DB.prepare(
      `SELECT a.candidate_id AS c, pq.source_question_id AS q, substr(a.answer_text, 1, ${MAX_CHARS}) AS t
         FROM part2_answers a JOIN part2_questions pq ON pq.id = a.question_id AND pq.candidate_id = a.candidate_id
        WHERE pq.source_question_id IS NOT NULL AND TRIM(COALESCE(a.answer_text, '')) <> ''`
    ),
    env.DB.prepare("SELECT id, name, CASE WHEN email LIKE 'pending+%' THEN NULL ELSE email END AS email, college, status FROM candidates"),
    // Fingerprints from earlier drives: no longer linked to a candidate here.
    env.DB.prepare(`SELECT question_id AS q, sig, label, created_at AS at FROM answer_prints p
                     WHERE p.candidate_id IS NULL OR NOT EXISTS (SELECT 1 FROM candidates c WHERE c.id = p.candidate_id) LIMIT 20000`),
  ]);
  const questions = (qs.results ?? []) as { id: string; category: string; part: number; prompt: string; reference_answer: string | null }[];
  const known = new Set(questions.map((q) => q.id));
  const answers = [...(p1.results ?? []), ...(p2.results ?? [])].filter((a) => known.has(String((a as { q: string }).q)));
  return json({
    questions: questions.map((q) => ({ id: q.id, category: q.category, part: Number(q.part) || 1, prompt: q.prompt, reference: q.reference_answer || null })),
    answers,
    candidates: cands.results ?? [],
    past: past.results ?? [],
  });
}
