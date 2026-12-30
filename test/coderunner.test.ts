import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, seedQuestions, seedCandidate } from './helpers';
import { cleanIoTests, parseIoTests, sameOutput } from '../src/lib/coderunner';

/** The code-running server for any language (src/lib/coderunner.ts, docs/CODE-RUNNER.md). */
const KEY = 'runner-key-0123456789abcdef0123456789';
const ON = () => ({ ...env, CODE_RUNNER_URL: 'https://run.test', CODE_RUNNER_KEY: KEY }) as any;
async function call(path: string, init: RequestInit = {}, e: any = ON()): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const post = (cookie: string, body: unknown = {}): RequestInit => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const cookieOf = (r: Response) => (r.headers.get('Set-Cookie') || '').split(';')[0];
const EXAMPLES = '3\n1 2 3\n---\n6\n===\n1\n9\n---\n9';
const HIDDEN = '2\n5 5\n---\n10\n===\n0\n\n---\n0\n===\n3\n-1 -2 -3\n---\n-6';

/** A stand-in Piston: sums the numbers after the first line; "BROKEN" doesn't compile, "SLOW" times out. */
function mockRunner(seen: any[], times: number) {
  fetchMock.get('https://run.test').intercept({ path: '/api/v2/execute', method: 'POST' }).reply((o) => {
    const b = JSON.parse(String(o.body));
    seen.push({ ...b, auth: (o.headers as Record<string, string>).authorization });
    const code = b.files[0].content as string;
    if (code.includes('BROKEN')) return { statusCode: 200, data: { language: b.language, version: '15', compile: { stdout: '', stderr: 'Main.java:1: error: ; expected', code: 1, signal: null }, run: { stdout: '', stderr: '', code: null, signal: null } } };
    if (code.includes('SLOW')) return { statusCode: 200, data: { language: b.language, version: '15', run: { stdout: '', stderr: '', code: null, signal: 'SIGKILL', status: 'TO' } } };
    const nums = String(b.stdin).split('\n').slice(1).join(' ').trim().split(/\s+/).filter(Boolean).map(Number);
    const sum = code.includes('OFF_BY_ONE') ? nums.reduce((a, c) => a + c, 0) + 1 : nums.reduce((a, c) => a + c, 0);
    return { statusCode: 200, data: { language: b.language, version: '15', run: { stdout: `${sum}\n`, stderr: '', code: 0, signal: null } } };
  }).times(times);
}

describe('Code-running server', () => {
  beforeEach(async () => {
    await migrate(); await seedQuestions(); await seedCandidate('R1', 'r1@x.com');
    await env.DB.prepare('ALTER TABLE question_bank ADD COLUMN io_examples TEXT').run().catch(() => {});
    await env.DB.prepare('ALTER TABLE question_bank ADD COLUMN io_tests TEXT').run().catch(() => {});
    await env.DB.prepare("UPDATE question_bank SET io_examples = ?, io_tests = ? WHERE category = 'dsa'").bind(EXAMPLES, HIDDEN).run();
    fetchMock.activate(); fetchMock.disableNetConnect();
  });
  afterEach(() => { fetchMock.deactivate(); });

  it('program tests: parsing, checking and comparing output', () => {
    expect(parseIoTests(EXAMPLES)).toEqual([{ input: '3\n1 2 3\n', expected: '6' }, { input: '1\n9\n', expected: '9' }]);
    expect(parseIoTests('---\nhello')).toEqual([{ input: '', expected: 'hello' }]);
    expect(cleanIoTests('1\n2', 3)).toMatchObject({ ok: false });
    expect(cleanIoTests('a\n---\nb\n===\nc\n---\nd\n===\ne\n---\nf\n===\ng\n---\nh', 3)).toMatchObject({ ok: false });
    expect(cleanIoTests('  ', 3)).toEqual({ ok: true, value: null });
    expect(sameOutput('6', '6  \n\n')).toBe(true);
    expect(sameOutput('a\nb', 'a \r\nb\n')).toBe(true);
    expect(sameOutput('6', '7')).toBe(false);
  });

  it('candidates run any language on the examples and on their own input; counted; never the hidden tests', async () => {
    const off = { ...env } as any;
    expect((await (await call('/api/candidate/config', {}, off)).json<any>()).runServer).toBeUndefined();
    expect((await (await call('/api/candidate/config')).json<any>()).runServer).toContain('java');
    const cookie = cookieOf(await call('/api/candidate/login', post('', { email: 'r1@x.com' })));
    const st = await (await call('/api/candidate/part1/start', post(cookie))).json<any>();
    const dsa = st.questions.find((q: any) => q.category === 'dsa');
    expect(dsa.ioExamples).toEqual([{ input: '3\n1 2 3\n', expected: '6' }, { input: '1\n9\n', expected: '9' }]);
    expect(JSON.stringify(st)).not.toContain('-1 -2 -3'); // hidden tests stay on the server
    const seen: any[] = [];
    mockRunner(seen, 7); // exactly the runs below, so none are left for the next test
    const run = (body: unknown, e?: any) => call('/api/candidate/part1/run', post(cookie, { questionId: dsa.id, lang: 'java', ...(body as object) }), e);
    const again = () => env.DB.prepare('UPDATE code_runs SET last_at = 0').run();

    const r1 = await (await run({ code: 'public class Main { /* sums */ }' })).json<any>();
    expect(r1.results.map((x: any) => [x.stdout.trim(), x.pass])).toEqual([['6', true], ['9', true]]);
    expect(seen[0]).toMatchObject({ language: 'java', version: '*', files: [{ name: 'Main.java' }], stdin: '3\n1 2 3\n', run_timeout: 3000, auth: `Bearer ${KEY}` });
    // Too soon after the last run.
    expect((await run({ code: 'public class Main {}' })).status).toBe(429);
    await again();
    const r2 = await (await run({ code: 'class Main { OFF_BY_ONE }' })).json<any>();
    expect(r2.results.map((x: any) => x.pass)).toEqual([false, false]);
    await again();
    const own = await (await run({ code: 'class Main {}', stdin: '2\n40 2' })).json<any>();
    expect(own.results).toHaveLength(1);
    expect(own.results[0]).toMatchObject({ stdout: '42\n', pass: null });
    await again();
    const broken = await (await run({ code: 'BROKEN' })).json<any>();
    expect(broken.results).toHaveLength(1); // stops after a compile error
    expect(broken.results[0].compileError).toContain('expected');
    await again();
    expect((await (await run({ code: 'SLOW' })).json<any>()).results[0].timedOut).toBe(true);
    await again();
    // Refused: a language the server doesn't have, the runner off, nothing written.
    expect((await run({ code: 'x', lang: 'text' })).status).toBe(400);
    expect((await run({ code: '   ' })).status).toBe(400);
    expect((await run({ code: 'x' }, { ...env })).status).toBe(404);
    // A Python question is Python only.
    const py = st.questions.find((q: any) => q.category === 'python');
    expect((await call('/api/candidate/part1/run', post(cookie, { questionId: py.id, lang: 'java', code: 'x' }))).status).toBe(400);
    // The test's limit.
    await env.DB.prepare("UPDATE code_runs SET n = 100, last_at = 0 WHERE candidate_id = 'R1'").run();
    const over = await run({ code: 'x' });
    expect(over.status).toBe(429);
    expect((await over.json<any>()).error).toMatch(/all 100 runs/);
    // After submit: closed.
    await call('/api/candidate/part1/submit', post(cookie));
    await env.DB.prepare("UPDATE code_runs SET n = 0").run();
    expect((await run({ code: 'x' })).status).toBe(409);
  });

  it('staff check program tests on the server after the test; the grader gets the result', async () => {
    const cookie = cookieOf(await call('/api/candidate/login', post('', { email: 'r1@x.com' })));
    const st = await (await call('/api/candidate/part1/start', post(cookie))).json<any>();
    const dsa = st.questions.find((q: any) => q.category === 'dsa');
    await call('/api/candidate/part1/answer', post(cookie, { questionId: dsa.id, answerText: 'public class Main { OFF_BY_ONE? no }', lang: 'go' }));
    await call('/api/candidate/part1/submit', post(cookie));
    const admin = cookieOf(await call('/api/admin/login', post('', { email: 'admin@test.local', password: 'test-admin-pass' })));
    const status = async (e?: any) => (await call('/api/admin/code-checks/status', { headers: { Cookie: admin } }, e)).json<any>();
    expect(await status()).toMatchObject({ serverPending: 1, server: true });
    expect((await status({ ...env })).serverPending).toBe(0);
    // Server down: nothing saved, still pending.
    fetchMock.get('https://run.test').intercept({ path: '/api/v2/execute', method: 'POST' }).reply(502, 'bad gateway');
    expect((await call('/api/admin/code-checks/run-server', post(admin))).status).toBe(502);
    expect((await status()).serverPending).toBe(1);
    const seen: any[] = [];
    mockRunner(seen, 6);
    const r = await (await call('/api/admin/code-checks/run-server', post(admin))).json<any>();
    expect(r).toMatchObject({ ok: true, checked: 1, remaining: 0 });
    expect(seen.map((s) => s.language)).toEqual(['go', 'go', 'go']);
    // "OFF_BY_ONE? no" contains OFF_BY_ONE: every test off by one.
    const cc = await env.DB.prepare("SELECT passed, total, summary FROM code_checks WHERE candidate_id = 'R1'").first<any>();
    expect(cc).toMatchObject({ passed: 0, total: 3 });
    expect(cc.summary).toContain('wrong output');
    const { codeCheckEvidence } = await import('../src/routes/admin-codecheck');
    expect((await codeCheckEvidence(env, 'R1')).get(dsa.id)).toMatch(/^0 of 3 hidden tests/);
    // A new answer version is pending again; a correct program passes.
    await env.DB.prepare("UPDATE part1_answers SET answer_text = 'package main // sums', updated_at = datetime('now', '+1 minute') WHERE candidate_id = 'R1' AND question_id = ?").bind(dsa.id).run();
    await call('/api/admin/code-checks/run-server', post(admin));
    expect(await env.DB.prepare("SELECT passed, total FROM code_checks WHERE candidate_id = 'R1'").first()).toEqual({ passed: 3, total: 3 });
    // Retake gives the runs back; deleting the candidate removes the count.
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS code_runs (candidate_id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, last_at INTEGER NOT NULL DEFAULT 0)').run();
    await env.DB.prepare("INSERT INTO code_runs (candidate_id, n, last_at) VALUES ('R1', 5, 0) ON CONFLICT (candidate_id) DO UPDATE SET n = 5").run();
    await call('/api/admin/candidates/R1/retake', post(admin));
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM code_runs WHERE candidate_id = 'R1'").first('n')).toBe(0);
  });
});
