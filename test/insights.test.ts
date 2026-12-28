import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, adminCookie, panelCookie } from './helpers';
import { correlation, computeInsights, flagFor } from '../src/routes/admin-insights';
import { ensurePerfSchema } from '../src/lib/db';

/** Question insights and results by college (src/routes/admin-insights.ts). */
async function candidate(id: string, college: string | null, status = 'evaluated') {
  await env.DB.prepare("INSERT INTO candidates (id, email, name, resume_r2_key, resume_filename, status, college) VALUES (?, ?, 'X', ?, 'r.pdf', ?, ?)")
    .bind(id, `${id}@x.com`, `resumes/${id}.pdf`, status, college).run();
}
async function answer(cid: string, qid: string, score: number | null, max: number, text = 'answer') {
  await env.DB.prepare('INSERT INTO part1_assignments (candidate_id, question_id, position) VALUES (?, ?, (SELECT COUNT(*) FROM part1_assignments WHERE candidate_id = ?))').bind(cid, qid, cid).run();
  await env.DB.prepare("INSERT INTO part1_answers (candidate_id, question_id, answer_text, ai_score, max_marks, scored_at) VALUES (?, ?, ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END)")
    .bind(cid, qid, text, score, max, score).run();
}

describe('Question insights', () => {
  beforeEach(async () => { await migrate(); await seedQuestions(); await ensurePerfSchema({ ...env } as any); });

  it('shows difficulty, blanks, separation and flags per question, and results by college', async () => {
    // 10 graded candidates. qb-sql-1: everyone gets full marks (very easy).
    // qb-py-1: strong candidates (on the rest of the test) do well, weak ones badly (separates).
    // qb-dsa-1: almost nobody scores (very hard). qb-scn-1: random against the rest (doesn't separate).
    const scn = [5, 0, 5, 0, 5, 0, 5, 0, 5, 0];
    for (let i = 0; i < 10; i++) {
      const id = `c${i}`;
      await candidate(id, i < 5 ? 'College Name 1' : null, i === 0 ? 'shortlisted' : 'evaluated');
      const strength = i / 9; // 0 … 1
      await answer(id, 'qb-sql-1', 3, 3);
      await answer(id, 'qb-sql-2', Math.round(strength * 3 * 4) / 4, 3);
      await answer(id, 'qb-py-1', Math.round(strength * 4 * 4) / 4, 4);
      await answer(id, 'qb-dsa-1', i === 9 ? 1 : 0, 5, i < 3 ? '' : 'tried');
      await answer(id, 'qb-scn-1', scn[i] ? 1 : 0, 1); // small, so it adds little to "the rest"
    }
    await candidate('n1', 'College Name 1', 'part2_ready'); // not started
    const mgr = await adminCookie();
    const r = await req('/api/admin/insights', { headers: { Cookie: mgr } });
    expect(r.status).toBe(200);
    const body = await r.json<any>();
    const q = (id: string) => body.questions.find((x: any) => x.id === id);
    expect(q('qb-sql-1')).toMatchObject({ graded: 10, avgPct: 1, flag: 'easy', inCohort: 10 });
    expect(q('qb-dsa-1')).toMatchObject({ graded: 10, avgPct: 0.02, blankPct: 0.3, flag: 'hard' });
    expect(q('qb-py-1').separation).toBeGreaterThan(0.5);
    expect(q('qb-py-1').flag).toBeNull();
    expect(q('qb-scn-1').separation).toBeLessThan(0.1);
    expect(q('qb-scn-1').flag).toBe('flat');
    expect(q('qb-py-2')).toMatchObject({ graded: 0, avgPct: null, flag: 'few' });
    const col1 = body.colleges.find((c: any) => c.college === 'College Name 1');
    expect(col1).toMatchObject({ candidates: 6, finished: 5, graded: 5, shortlisted: 1 });
    const none = body.colleges.find((c: any) => c.college === null);
    expect(none).toMatchObject({ candidates: 5, graded: 5 });
    expect(none.avgPct).toBeGreaterThan(col1.avgPct); // c5…c9 are the stronger half
    // Every staff role can read it.
    expect((await req('/api/admin/insights', { headers: { Cookie: await panelCookie() } })).status).toBe(200);
  });

  it('ungraded answers are left out', async () => {
    await candidate('u1', null, 'submitted');
    await answer('u1', 'qb-sql-1', null, 3);
    const body = await (await req('/api/admin/insights', { headers: { Cookie: await adminCookie() } })).json<any>();
    expect(body.questions.find((x: any) => x.id === 'qb-sql-1')).toMatchObject({ graded: 0, inCohort: 1, flag: 'few' });
  });
});

describe('insight maths', () => {
  it('correlation, separation and flags', () => {
    expect(correlation([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1);
    expect(correlation([1, 2, 3, 4], [8, 6, 4, 2])).toBeCloseTo(-1);
    expect(correlation([1, 1, 1], [1, 2, 3])).toBeNull();
    const rows = Array.from({ length: 4 }, (_, i) => ({ candidate_id: `c${i}`, question_id: 'q', score: 1, max: 2, blank: 0 }));
    expect(computeInsights(rows).get('q')).toMatchObject({ graded: 4, avgPct: 0.5, separation: null });
    expect(flagFor(4, 1, null)).toBe('few');
    expect(flagFor(5, 0.95, 0.5)).toBe('easy');
    expect(flagFor(5, 0.1, 0.5)).toBe('hard');
    expect(flagFor(9, 0.5, 0.05)).toBe('flat');
    expect(flagFor(9, 0.5, 0.4)).toBeNull();
  });
});
