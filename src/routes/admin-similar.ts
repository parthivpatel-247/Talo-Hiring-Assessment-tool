import type { Env } from '../types';
import { json } from '../lib/auth';
import { isDocs } from '../lib/team';
import { ensureFeatureCols } from '../lib/features';
import { ensureCodeLangCol } from '../lib/code-langs';

/**
 * Similar answers (both teams, every staff role): GET /api/admin/similar returns every
 * non-empty answer to a bank question, grouped by question, for the staff member's
 * browser to compare (public/admin/similar.js). Comparing hundreds of answers pairwise
 * is too much CPU for one Worker request on the Free plan (about 10 ms), so the server
 * only reads: 4 queries however many candidates. Part 2 questions written for one
 * candidate (from their resume) have nothing to compare with and are left out.
 */
const MAX_CHARS = 6000;

export async function handleSimilarRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== '/api/admin/similar' || request.method !== 'GET') return null;
  await ensureFeatureCols(env); // part, part2_questions.source_question_id
  const docs = isDocs(env);
  if (!docs) await ensureCodeLangCol(env);
  const [qs, p1, p2, cands] = await env.DB.batch([
    env.DB.prepare(`SELECT id, category, ${docs ? "CASE WHEN category = 'part2' THEN 2 ELSE 1 END" : 'COALESCE(part, 1)'} AS part, substr(prompt, 1, 200) AS prompt, reference_answer FROM question_bank WHERE category <> 'mcq'`),
    env.DB.prepare(`SELECT candidate_id AS c, question_id AS q, substr(answer_text, 1, ${MAX_CHARS}) AS t${docs ? '' : ', code_lang AS lang'} FROM part1_answers WHERE TRIM(COALESCE(answer_text, '')) <> ''`),
    env.DB.prepare(
      `SELECT a.candidate_id AS c, pq.source_question_id AS q, substr(a.answer_text, 1, ${MAX_CHARS}) AS t
         FROM part2_answers a JOIN part2_questions pq ON pq.id = a.question_id AND pq.candidate_id = a.candidate_id
        WHERE pq.source_question_id IS NOT NULL AND TRIM(COALESCE(a.answer_text, '')) <> ''`
    ),
    env.DB.prepare("SELECT id, name, CASE WHEN email LIKE 'pending+%' THEN NULL ELSE email END AS email, college, status FROM candidates"),
  ]);
  const questions = (qs.results ?? []) as { id: string; category: string; part: number; prompt: string; reference_answer: string | null }[];
  const known = new Set(questions.map((q) => q.id));
  const answers = [...(p1.results ?? []), ...(p2.results ?? [])].filter((a) => known.has(String((a as { q: string }).q)));
  return json({
    questions: questions.map((q) => ({ id: q.id, category: q.category, part: Number(q.part) || 1, prompt: q.prompt, reference: q.reference_answer || null })),
    answers,
    candidates: cands.results ?? [],
  });
}
