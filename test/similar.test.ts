import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, candidateCookie } from './helpers';

/** Similar answers data (src/routes/admin-similar.ts): read-only, compared in the browser. */
describe('Similar answers', () => {
  beforeEach(async () => {
    await migrate(); await seedQuestions();
    for (const id of ['s1', 's2']) await seedCandidate(id, `${id}@x.com`, 'evaluated', 'IIT');
  });
  it('returns non-empty answers to bank questions, for staff only', async () => {
    const admin = await adminCookie();
    await req('/api/admin/candidates', { headers: { Cookie: admin } }); // columns ready
    await env.DB.batch([
      env.DB.prepare("INSERT INTO part1_answers (candidate_id, question_id, answer_text) VALUES ('s1', 'qb-py-1', 'def f(x): return list(dict.fromkeys(x))'), ('s2', 'qb-py-1', '   '), ('s2', 'qb-dsa-1', 'class A {}')"),
    ]);
    await req('/api/admin/similar', { headers: { Cookie: admin } }); // adds the language column
    await env.DB.prepare("UPDATE part1_answers SET code_lang = 'java' WHERE question_id = 'qb-dsa-1'").run();
    const r = await (await req('/api/admin/similar', { headers: { Cookie: admin } })).json<any>();
    expect(r.answers.map((a: any) => `${a.c}:${a.q}`).sort()).toEqual(['s1:qb-py-1', 's2:qb-dsa-1']);
    expect(r.answers.find((a: any) => a.q === 'qb-dsa-1').lang).toBe('java');
    expect(r.questions.find((q: any) => q.id === 'qb-py-1')).toMatchObject({ category: 'python', part: 1 });
    expect(r.candidates.find((c: any) => c.id === 's1')).toMatchObject({ college: 'IIT' });
    const cand = (await candidateCookie('s1@x.com')).cookie;
    expect((await req('/api/admin/similar', { headers: { Cookie: cand } })).status).toBe(401);
  });
});
