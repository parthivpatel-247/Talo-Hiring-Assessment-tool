import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie, candidateCookie, openAiReply } from './helpers';
import { cleanTestInputs, cleanRunExamples } from '../src/lib/pycheck';

/** Test inputs for the Python check (src/lib/pycheck.ts): admin-only, never to candidates. */
const send = (cookie: string, body: unknown, method = 'PUT'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Python check test inputs', () => {
  let mgr = '';
  beforeEach(async () => { await migrate(); await seedQuestions(); mgr = await adminCookie(); fetchMock.activate(); fetchMock.disableNetConnect(); });
  afterEach(() => { try { fetchMock.assertNoPendingInterceptors(); } catch { /* none */ } });

  it('managers set them on Python and DSA questions; they reach the candidate page, not candidates', async () => {
    expect((await req('/api/admin/questions/qb-py-1', send(await panelCookie(), { test_inputs: '[1]' }))).status).toBe(403);
    expect((await req('/api/admin/questions/qb-sql-1', send(mgr, { test_inputs: '[1]' }))).status).toBe(400);
    expect((await req('/api/admin/questions/qb-py-1', send(mgr, { test_inputs: 'x\n'.repeat(21) }))).status).toBe(400);
    expect((await req('/api/admin/questions/qb-py-1', send(mgr, { test_inputs: '  [1, 2, 2]\r\n# a note\n[] -> []  ' }))).status).toBe(200);
    const qs = await (await req('/api/admin/questions', { headers: { Cookie: mgr } })).json<any>();
    expect(qs.questions.find((q: any) => q.id === 'qb-py-1').test_inputs).toBe('[1, 2, 2]\n# a note\n[] -> []');

    await seedCandidate('c1', 'c1@x.com', 'part1_ready');
    const c = (await candidateCookie('c1@x.com')).cookie;
    await env.DB.prepare("INSERT INTO part1_assignments (candidate_id, question_id, position) VALUES ('c1', 'qb-py-1', 1)").run().catch(() => {});
    const start = await req('/api/candidate/part1/start', { method: 'POST', headers: { Cookie: c } });
    const qtext = JSON.stringify(await start.json()) + JSON.stringify(await (await req('/api/candidate/part1/questions', { headers: { Cookie: c } })).json());
    expect(qtext).not.toContain('# a note');
    expect(qtext).not.toContain('test_inputs');
    const detail = await (await req('/api/admin/candidates/c1', { headers: { Cookie: mgr } })).json<any>();
    const py = detail.part1Answers.find((a: any) => a.question_id === 'qb-py-1');
    expect(py.test_inputs).toBe('[1, 2, 2]\n# a note\n[] -> []');
    expect(py.reference_answer).toBeTruthy();
    // Clearing stores '' (so Enrich all doesn't fill it again).
    await req('/api/admin/questions/qb-py-1', send(mgr, { test_inputs: '' }));
    expect(await env.DB.prepare("SELECT test_inputs FROM question_bank WHERE id = 'qb-py-1'").first('test_inputs')).toBe('');
  });

  it('Enrich all fills only the test inputs on an already-enriched Python question', async () => {
    await env.DB.prepare("UPDATE question_bank SET rubric = 'r', expected_output = COALESCE(expected_output, 'e'), sample_data = 's', hint = 'h', checkpoints = 'c'").run();
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, openAiReply({ sample_data: 'NEW', expected_output: 'NEW', rubric: 'NEW', hint: 'NEW', checkpoints: null, test_inputs: '[1, 1]\n[]' })).persist();
    const r = await (await req('/api/admin/questions/enrich-all', { method: 'POST', headers: { Cookie: mgr } })).json<any>();
    expect(r.processed.length).toBeGreaterThan(0);
    const rows = (await env.DB.prepare("SELECT id, sample_data, test_inputs FROM question_bank WHERE category = 'python'").all<any>()).results;
    for (const q of rows) { expect(q.sample_data).toBe('s'); expect(q.test_inputs).toBe('[1, 1]\n[]'); }
    expect(r.remaining).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM question_bank WHERE sample_data = 'NEW'").first('n')).toBe(0);
  });

  it('examples candidates can run: managers set them, every line has its answer, and candidates get them', async () => {
    expect((await req('/api/admin/questions/qb-py-1', send(mgr, { run_examples: '[1, 2]' }))).status).toBe(400); // no "-> answer"
    expect((await req('/api/admin/questions/qb-sql-1', send(mgr, { run_examples: '1 -> 1' }))).status).toBe(400);
    expect((await req('/api/admin/questions/qb-py-1', send(await panelCookie(), { run_examples: '1 -> 1' }))).status).toBe(403);
    expect((await req('/api/admin/questions/qb-py-1', send(mgr, { run_examples: '[1, 1, 2] -> [1, 2]', test_inputs: 'SECRET_INPUT' }))).status).toBe(200);
    await seedCandidate('c2', 'c2@x.com', 'part1_ready');
    await env.DB.prepare("INSERT INTO part1_assignments (candidate_id, question_id, position) VALUES ('c2', 'qb-py-1', 1), ('c2', 'qb-sql-1', 2)").run();
    const c = (await candidateCookie('c2@x.com')).cookie;
    await req('/api/candidate/part1/start', { method: 'POST', headers: { Cookie: c } });
    const body = await (await req('/api/candidate/part1/questions', { headers: { Cookie: c } })).json<any>();
    const qs = body.questions ?? body;
    const py = qs.find((q: any) => q.id === 'qb-py-1');
    expect(py?.runExamples).toBe('[1, 1, 2] -> [1, 2]');
    expect(JSON.stringify(body)).not.toContain('SECRET_INPUT');
    expect(qs.find((q: any) => q.id === 'qb-sql-1')?.runExamples).toBeUndefined();
    // Cleared: no Run button.
    await req('/api/admin/questions/qb-py-1', send(mgr, { run_examples: '' }));
    expect(await env.DB.prepare("SELECT run_examples FROM question_bank WHERE id = 'qb-py-1'").first('run_examples')).toBeNull();
    expect(cleanRunExamples('a -> 1\n'.repeat(9)).ok).toBe(false);
    expect(cleanRunExamples('# note\n"a b" -> 2')).toEqual({ ok: true, value: '# note\n"a b" -> 2' });
  });

  it('cleans test inputs', () => {
    expect(cleanTestInputs('  ')).toEqual({ ok: true, value: null });
    expect(cleanTestInputs(5).ok).toBe(false);
    expect(cleanTestInputs('x'.repeat(1001)).ok).toBe(false);
    expect(cleanTestInputs('# only notes\n' + '[1]\n'.repeat(20))).toEqual({ ok: true, value: '# only notes\n' + '[1]\n'.repeat(19) + '[1]' });
  });
});
