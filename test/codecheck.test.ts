import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, candidateCookie, openAiReply } from './helpers';

/** Auto-check on hidden tests (src/routes/admin-codecheck.ts). */
const post = (cookie: string, body: unknown = {}) => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Hidden-test results', () => {
  let admin = '';
  beforeEach(async () => {
    await migrate(); await seedQuestions(); admin = await adminCookie();
    await seedCandidate('k1', 'k1@x.com', 'part2_ready');
    fetchMock.activate(); fetchMock.disableNetConnect();
  });
  afterEach(() => { try { fetchMock.assertNoPendingInterceptors(); } catch { /* none */ } });

  it('lists finished Python answers with test inputs, stores results for that version only, and grading uses them', async () => {
    await req('/api/admin/questions/qb-py-1', { method: 'PUT', headers: { Cookie: admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ test_inputs: '[1, 1, 2]\n[]' }) });
    const c = (await candidateCookie('k1@x.com')).cookie;
    const st = await (await req('/api/candidate/part1/start', post(c))).json<any>();
    const py = st.questions.find((q: any) => q.id === 'qb-py-1') || st.questions.find((q: any) => q.category === 'python');
    await env.DB.prepare("UPDATE question_bank SET test_inputs = '[1, 1, 2]\n[]' WHERE id = ?").bind(py.id).run();
    await req('/api/candidate/part1/answer', post(c, { questionId: py.id, answerText: 'def dedupe(x):\n    return list(dict.fromkeys(x))' }));
    // Not finished yet: nothing to check.
    expect((await (await req('/api/admin/code-checks/pending', { headers: { Cookie: admin } })).json<any>()).items).toHaveLength(0);
    await req('/api/candidate/part1/submit', post(c));
    const { items } = await (await req('/api/admin/code-checks/pending', { headers: { Cookie: admin } })).json<any>();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ candidateId: 'k1', questionId: py.id, testInputs: '[1, 1, 2]\n[]' });
    expect(items[0].reference).toBeTruthy();
    expect((await (await req('/api/admin/code-checks/status', { headers: { Cookie: admin } })).json<any>())).toMatchObject({ pending: 1, done: 0 });

    // Bad results are refused; a stale version is ignored; the right one is stored.
    expect((await req('/api/admin/code-checks', post(admin, { results: [{ candidateId: 'k1', questionId: py.id, version: items[0].version, passed: 3, total: 2 }] }))).status).toBe(400);
    expect(await (await req('/api/admin/code-checks', post(admin, { results: [{ candidateId: 'k1', questionId: py.id, version: '1999-01-01 00:00:00', passed: 2, total: 2 }] }))).json()).toMatchObject({ saved: 0 });
    expect(await (await req('/api/admin/code-checks', post(admin, { results: [{ candidateId: 'k1', questionId: py.id, version: items[0].version, passed: 1, total: 2, summary: 'pass, error (IndexError)' }] }))).json()).toMatchObject({ saved: 1 });
    expect((await (await req('/api/admin/code-checks/pending', { headers: { Cookie: admin } })).json<any>()).items).toHaveLength(0);
    const detail = await (await req('/api/admin/candidates/k1', { headers: { Cookie: admin } })).json<any>();
    expect(detail.part1Answers.find((a: any) => a.question_id === py.id)).toMatchObject({ tests_passed: 1, tests_total: 2 });

    const bodies: string[] = [];
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply((o) => { bodies.push(String(o.body)); return { statusCode: 200, data: openAiReply({ score: 2, reasoning: 'ok', deductions: [] }) }; }).persist();
    expect((await req('/api/admin/candidates/k1/grade', post(admin))).status).toBe(200);
    const pyBody = bodies.find((b) => b.includes('dict.fromkeys'));
    expect(pyBody).toContain('1 of 2 hidden tests gave the same result as the model answer');
    expect(bodies.filter((b) => b.includes('hidden tests gave')).length).toBe(1);
  });

  it('lists JavaScript DSA and SQL answers too, and SQL questions take hidden datasets', async () => {
    const put = (id: string, body: unknown) => req(`/api/admin/questions/${id}`, { method: 'PUT', headers: { Cookie: admin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await put('qb-sql-1', { test_inputs: 'no table here' })).status).toBe(400);
    expect((await put('qb-sql-1', { test_inputs: Array(6).fill('orders\n| id | amount |\n| 1 | 5 |').join('\n===\n') })).status).toBe(400);
    expect((await put('qb-sql-1', { test_inputs: 'orders\n| id | amount |\n| 1 | 5 |\n===\norders\n| id | amount |' })).status).toBe(200);
    expect((await put('qb-scn-1', { test_inputs: '[1]' })).status).toBe(400); // scenario: no test inputs
    await env.DB.prepare("UPDATE question_bank SET test_inputs = '[[2, 7], 9]' WHERE category = 'dsa'").run();
    const c = (await candidateCookie('k1@x.com')).cookie;
    const st = await (await req('/api/candidate/part1/start', post(c))).json<any>();
    const sql = st.questions.find((q: any) => q.category === 'sql');
    const dsa = st.questions.find((q: any) => q.category === 'dsa');
    await env.DB.prepare('UPDATE question_bank SET test_inputs = ? WHERE id = ?').bind('orders\n| id | amount |\n| 1 | 5 |', sql.id).run();
    await req('/api/candidate/part1/answer', post(c, { questionId: sql.id, answerText: 'SELECT 1' }));
    await req('/api/candidate/part1/answer', post(c, { questionId: dsa.id, answerText: 'function f(a, t) { return [0, 1]; }', lang: 'javascript' }));
    await req('/api/candidate/part1/submit', post(c));
    const { items } = await (await req('/api/admin/code-checks/pending', { headers: { Cookie: admin } })).json<any>();
    const s = items.find((x: any) => x.questionId === sql.id), j = items.find((x: any) => x.questionId === dsa.id);
    expect(s).toMatchObject({ kind: 'sql', testInputs: 'orders\n| id | amount |\n| 1 | 5 |' });
    expect(s.sampleData).toBeTruthy();
    expect(j).toMatchObject({ kind: 'javascript', testInputs: '[[2, 7], 9]' });
    expect(j.sampleData).toBeNull();
    expect(await (await req('/api/admin/code-checks', post(admin, { results: [{ candidateId: 'k1', questionId: sql.id, version: s.version, passed: 1, total: 2, summary: 'pass, fail' }] }))).json()).toMatchObject({ saved: 1 });
    // Code quality (Python answers): stored with the result and shown with the answer; out-of-range values are dropped.
    const py = st.questions.find((q: any) => q.category === 'python');
    await env.DB.prepare("UPDATE question_bank SET test_inputs = '[1]' WHERE id = ?").bind(py.id).run();
    await env.DB.prepare("INSERT INTO part1_answers (candidate_id, question_id, answer_text) VALUES ('k1', ?, 'def f(x):\n    return x') ON CONFLICT DO UPDATE SET answer_text = excluded.answer_text").bind(py.id).run();
    const pv = (await env.DB.prepare('SELECT updated_at FROM part1_answers WHERE candidate_id = ? AND question_id = ?').bind('k1', py.id).first<any>()).updated_at;
    await req('/api/admin/code-checks', post(admin, { results: [{ candidateId: 'k1', questionId: py.id, version: pv, passed: 1, total: 1, quality: 3.7, qualityNotes: 'clarity: x is set but never used' }] }));
    await req('/api/admin/code-checks', post(admin, { results: [{ candidateId: 'k1', questionId: dsa.id, version: j.version, passed: 1, total: 1, quality: 9 }] }));
    const d = await (await req('/api/admin/candidates/k1', { headers: { Cookie: admin } })).json<any>();
    expect(d.part1Answers.find((a: any) => a.question_id === py.id)).toMatchObject({ code_quality: 3.5, code_quality_notes: 'clarity: x is set but never used' });
    expect(d.part1Answers.find((a: any) => a.question_id === dsa.id).code_quality).toBeNull();
  });
});
