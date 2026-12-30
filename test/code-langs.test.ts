import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, candidateCookie, openAiReply } from './helpers';
import { answerLang, cleanCodeLang } from '../src/lib/code-langs';

/** DSA answers in any language (src/lib/code-langs.ts). */
const post = (cookie: string, body: unknown = {}) => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Programming language of an answer', () => {
  let cookie = '';
  beforeEach(async () => {
    await migrate(); await seedQuestions(); await seedCandidate('L1', 'l1@x.com', 'part2_ready');
    cookie = (await candidateCookie('l1@x.com')).cookie;
    fetchMock.activate(); fetchMock.disableNetConnect();
  });
  afterEach(() => { try { fetchMock.assertNoPendingInterceptors(); } catch { /* none */ } });

  it('is saved with a DSA answer, kept on later saves, sent back on resume, shown to staff and given to the grader', async () => {
    const st = await (await req('/api/candidate/part1/start', post(cookie))).json<any>();
    const dsa = st.questions.find((q: any) => q.category === 'dsa');
    const py = st.questions.find((q: any) => q.category === 'python');
    expect(dsa && py).toBeTruthy();
    expect((await req('/api/candidate/part1/answer', post(cookie, { questionId: dsa.id, answerText: 'class Main {}', lang: 'java' }))).status).toBe(200);
    expect((await req('/api/candidate/part1/answer', post(cookie, { questionId: dsa.id, answerText: 'class Main { int x; }' }))).status).toBe(200); // no lang: kept
    expect((await req('/api/candidate/part1/answer', post(cookie, { questionId: py.id, answerText: 'x = 1', lang: 'java' }))).status).toBe(200); // ignored: a Python question
    const rows = (await env.DB.prepare("SELECT question_id, answer_text, code_lang FROM part1_answers WHERE candidate_id = 'L1'").all<any>()).results;
    expect(rows.find((r: any) => r.question_id === dsa.id)).toMatchObject({ answer_text: 'class Main { int x; }', code_lang: 'java' });
    expect(rows.find((r: any) => r.question_id === py.id).code_lang).toBeNull();
    // A made-up language is not stored.
    expect((await req('/api/candidate/part1/answer', post(cookie, { questionId: dsa.id, answerText: 'class Main { boolean valid(String s) { Deque<Character> st = new ArrayDeque<>(); return st.isEmpty(); } }', lang: 'cobol<script>' }))).status).toBe(200);
    expect(await env.DB.prepare('SELECT code_lang FROM part1_answers WHERE question_id = ?').bind(dsa.id).first('code_lang')).toBe('java');
    // Resume: the questions come back with the chosen language.
    const qs = await (await req('/api/candidate/part1/questions', { headers: { Cookie: cookie } })).json<any>();
    expect(qs.questions.find((q: any) => q.id === dsa.id).lang).toBe('java');
    expect(qs.questions.find((q: any) => q.id === py.id).lang).toBeUndefined();

    await req('/api/candidate/part1/submit', post(cookie));
    const admin = await adminCookie();
    const detail = await (await req('/api/admin/candidates/L1', { headers: { Cookie: admin } })).json<any>();
    expect(detail.part1Answers.find((a: any) => a.question_id === dsa.id).code_lang).toBe('java');
    const csv = await (await req('/api/admin/export.csv?format=full', { headers: { Cookie: admin } })).text();
    expect(csv).toContain('dsa (Java)');

    const bodies: string[] = [];
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply((o) => { bodies.push(String(o.body)); return { statusCode: 200, data: openAiReply({ score: 1, reasoning: 'ok', deductions: [] }) }; }).persist();
    expect((await req('/api/admin/candidates/L1/grade', post(admin))).status).toBe(200);
    const dsaPrompt = bodies.find((b) => b.includes(JSON.stringify(dsa.prompt).slice(1, -1)));
    expect(dsaPrompt).toContain('Language the candidate chose: Java');
    expect(bodies.filter((b) => b.includes('Language the candidate chose')).length).toBe(1);
  });

  it('helpers', () => {
    expect(cleanCodeLang('cpp')).toBe('cpp');
    expect(cleanCodeLang('toString')).toBeNull();
    expect(answerLang('sql', 'java')).toBe('sql');
    expect(answerLang('dsa', null)).toBeNull();
    expect(answerLang('scenario', 'python')).toBeNull();
  });
});
