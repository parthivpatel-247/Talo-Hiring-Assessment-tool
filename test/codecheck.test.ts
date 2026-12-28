import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env, fetchMock } from 'cloudflare:test';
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
    expect((await (await req('/api/admin/code-checks/status', { headers: { Cookie: admin } })).json<any>())).toEqual({ pending: 1, done: 0 });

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
    expect(pyBody).toContain('1 of 2 hidden test inputs gave the same result as the model answer');
    expect(bodies.filter((b) => b.includes('hidden test inputs')).length).toBe(1);
  });
});
