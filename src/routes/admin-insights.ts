import type { Env } from '../types';
import { json } from '../lib/auth';
import { ensureFeatureCols } from '../lib/features';
import { ensurePerfSchema } from '../lib/db';
import { isDocs } from '../lib/team';

/**
 * Question insights (both teams, every staff role can read them): how each question in
 * the bank is doing, from the graded answers in the database, and results by college.
 *
 * Per question: how many candidates it has gone to (lifetime, from question_usage, and
 * in the current cohort), how many graded answers, the average share of its marks,
 * how many answers were blank, and how well it separates strong from weak candidates:
 * the correlation between the question's score and the candidate's score on the rest
 * of the test (a "discrimination index"; near 0 or below means the question doesn't
 * tell candidates apart). A handful of queries, whatever the cohort size.
 */

export type QuestionInsight = {
  id: string; category: string; part: number; prompt: string; active: boolean; marks: number;
  seenEver: number; inCohort: number; graded: number; avgPct: number | null; blankPct: number | null;
  separation: number | null; flag: 'easy' | 'hard' | 'flat' | 'few' | null;
};

export const MIN_ANSWERS = 5;     // fewer graded answers than this: "not enough answers yet"
export const MIN_FOR_SEPARATION = 8;

type Row = { candidate_id: string; question_id: string; score: number; max: number; blank: number };

/** Pearson correlation; null when either side doesn't vary. */
export function correlation(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** The figures for each question, from graded answer rows (pure, for tests). */
export function computeInsights(rows: Row[]): Map<string, { graded: number; avgPct: number | null; blankPct: number | null; separation: number | null }> {
  const byCand = new Map<string, { score: number; max: number }>();
  for (const r of rows) {
    const c = byCand.get(r.candidate_id) ?? { score: 0, max: 0 };
    c.score += r.score; c.max += r.max; byCand.set(r.candidate_id, c);
  }
  const byQ = new Map<string, Row[]>();
  for (const r of rows) { const l = byQ.get(r.question_id); if (l) l.push(r); else byQ.set(r.question_id, [r]); }
  const out = new Map<string, { graded: number; avgPct: number | null; blankPct: number | null; separation: number | null }>();
  for (const [qid, list] of byQ) {
    const valid = list.filter((r) => r.max > 0);
    const pct = valid.map((r) => r.score / r.max);
    // The rest of the test: the candidate's total without this question.
    const rest = valid.map((r) => { const c = byCand.get(r.candidate_id)!; const m = c.max - r.max; return m > 0 ? (c.score - r.score) / m : NaN; });
    const pairs = pct.map((p, i) => [p, rest[i]] as const).filter(([, y]) => Number.isFinite(y));
    out.set(qid, {
      graded: valid.length,
      avgPct: valid.length ? pct.reduce((a, b) => a + b, 0) / valid.length : null,
      blankPct: list.length ? list.filter((r) => r.blank).length / list.length : null,
      separation: pairs.length >= MIN_FOR_SEPARATION ? correlation(pairs.map((p) => p[0]), pairs.map((p) => p[1])) : null,
    });
  }
  return out;
}

export function flagFor(graded: number, avgPct: number | null, separation: number | null): QuestionInsight['flag'] {
  if (graded < MIN_ANSWERS || avgPct == null) return 'few';
  if (avgPct >= 0.9) return 'easy';
  if (avgPct <= 0.2) return 'hard';
  if (separation != null && separation < 0.1) return 'flat';
  return null;
}

const round = (v: number | null, d = 2) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

export async function handleInsightsRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== '/api/admin/insights' || request.method !== 'GET') return null;
  await ensureFeatureCols(env);
  await ensurePerfSchema(env); // question_usage
  const graded = '(a.scored_at IS NOT NULL OR a.manual_score IS NOT NULL)';
  const [qs, usage, cohort, p1, p2, colleges] = await env.DB.batch([
    // Writers: the part is the category (part1 / part2); Support has a part column.
    env.DB.prepare(`SELECT id, category, ${isDocs(env) ? "CASE WHEN category = 'part2' THEN 2 ELSE 1 END" : 'COALESCE(part, 1)'} AS part, prompt, active, marks FROM question_bank WHERE deleted_at IS NULL ORDER BY category, created_at`),
    env.DB.prepare('SELECT question_id, uses FROM question_usage'),
    env.DB.prepare('SELECT question_id, COUNT(*) AS n FROM part1_assignments GROUP BY question_id'),
    env.DB.prepare(
      `SELECT a.candidate_id, a.question_id, COALESCE(a.manual_score, a.ai_score) AS score, a.max_marks AS max,
              CASE WHEN TRIM(COALESCE(a.answer_text, '')) = '' THEN 1 ELSE 0 END AS blank
         FROM part1_answers a WHERE ${graded}`
    ),
    // Part 2 copies point back at their bank question.
    env.DB.prepare(
      `SELECT a.candidate_id, pq.source_question_id AS question_id, COALESCE(a.manual_score, a.ai_score) AS score, a.max_marks AS max,
              CASE WHEN TRIM(COALESCE(a.answer_text, '')) = '' THEN 1 ELSE 0 END AS blank
         FROM part2_answers a JOIN part2_questions pq ON pq.id = a.question_id AND pq.candidate_id = a.candidate_id
        WHERE ${graded} AND pq.source_question_id IS NOT NULL`
    ),
    env.DB.prepare(
      `SELECT COALESCE(c.college, '') AS college, COUNT(*) AS candidates,
              SUM(CASE WHEN c.status IN ('submitted','grading','evaluated','shortlisted','rejected') THEN 1 ELSE 0 END) AS finished,
              SUM(CASE WHEN c.status = 'shortlisted' THEN 1 ELSE 0 END) AS shortlisted
         FROM candidates c GROUP BY COALESCE(c.college, '') ORDER BY college`
    ),
  ]);
  type Q = { id: string; category: string; part: number; prompt: string; active: number; marks: number };
  const answerRows = [...((p1.results ?? []) as Row[]), ...((p2.results ?? []) as Row[])].map((r) => ({ ...r, score: Number(r.score) || 0, max: Number(r.max) || 0, blank: Number(r.blank) || 0 }));
  const stats = computeInsights(answerRows);
  const useMap = new Map(((usage.results ?? []) as { question_id: string; uses: number }[]).map((u) => [u.question_id, Number(u.uses) || 0]));
  const cohortMap = new Map(((cohort.results ?? []) as { question_id: string; n: number }[]).map((u) => [u.question_id, Number(u.n) || 0]));
  const questions: QuestionInsight[] = ((qs.results ?? []) as Q[]).map((q) => {
    const s = stats.get(q.id) ?? { graded: 0, avgPct: null, blankPct: null, separation: null };
    return {
      id: q.id, category: q.category, part: Number(q.part) === 2 ? 2 : 1, prompt: String(q.prompt).slice(0, 160), active: Number(q.active) === 1, marks: Number(q.marks) || 0,
      seenEver: useMap.get(q.id) ?? 0, inCohort: cohortMap.get(q.id) ?? 0, graded: s.graded,
      avgPct: round(s.avgPct), blankPct: round(s.blankPct), separation: round(s.separation),
      flag: flagFor(s.graded, s.avgPct, s.separation),
    };
  });

  // Results by college: the average total share among graded candidates.
  const totals = new Map<string, { score: number; max: number }>();
  for (const r of answerRows) { const t = totals.get(r.candidate_id) ?? { score: 0, max: 0 }; t.score += r.score; t.max += r.max; totals.set(r.candidate_id, t); }
  const candCollege = (await env.DB.prepare("SELECT id, COALESCE(college, '') AS college, manual_total FROM candidates").all<{ id: string; college: string; manual_total: number | null }>()).results ?? [];
  const byCollege = new Map<string, number[]>();
  for (const c of candCollege) {
    const t = totals.get(c.id);
    if (!t || t.max <= 0) continue;
    const pct = c.manual_total != null ? Math.min(1, Number(c.manual_total) / t.max) : t.score / t.max;
    const l = byCollege.get(c.college); if (l) l.push(pct); else byCollege.set(c.college, [pct]);
  }
  const collegeRows = ((colleges.results ?? []) as { college: string; candidates: number; finished: number; shortlisted: number }[]).map((c) => {
    const l = byCollege.get(c.college) ?? [];
    return { college: c.college || null, candidates: Number(c.candidates) || 0, finished: Number(c.finished) || 0, graded: l.length, shortlisted: Number(c.shortlisted) || 0, avgPct: l.length ? round(l.reduce((a, b) => a + b, 0) / l.length) : null };
  });

  return json({ questions, colleges: collegeRows, thresholds: { minAnswers: MIN_ANSWERS, minForSeparation: MIN_FOR_SEPARATION, easy: 0.9, hard: 0.2, flat: 0.1 } });
}
