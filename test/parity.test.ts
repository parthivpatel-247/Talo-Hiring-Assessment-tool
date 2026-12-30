import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, req, adminCookie, panelCookie, candidateCookie, seedQuestions, seedCandidate, openAiReply, applySql } from './helpers';
import { ensureFeatureCols } from '../src/lib/features';
import { resetEnsureCache } from '../src/lib/db';
import m16 from '../migrations-docs/0016_writers_two_part.sql?raw';
import m17 from '../migrations-docs/0017_writers_indexes.sql?raw';
import m18 from '../migrations-docs/0018_rate_limits.sql?raw';

/**
 * Both sites have every feature (Assessment settings, src/lib/features.ts):
 *   word limits per answer, chosen questions last, two parts (closed + open book),
 *   AI-likelihood on every answer, and the AI interview guide on shortlist.
 * Plus: copied question text earns no marks on the support site too.
 *
 * One OpenAI interceptor for the whole file. Its reply carries both shapes (a grade
 * and an interview guide), and every request is counted, so a test can check that
 * the model was or was not asked.
 */
let aiCalls = 0;
let aiBodies: string[] = [];
const AI_REPLY = {
  score: 4, reasoning: 'Solid answer.', deductions: [{ reason: 'Small gap', marks: 1 }], ai_content_percent: 62,
  questions: [{ question: 'Why did you structure the answer this way?', model_answer: 'A strong answer names the reader and the trade-off.', follow_up: 'What would you change?', based_on: 'Assessment' }],
};

const post = (cookie: string, body: unknown = {}) => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const put = (cookie: string, body: unknown = {}) => ({ method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const cookieOf = (res: Response) => (res.headers.get('Set-Cookie') || '').split(';')[0];

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock.get('https://api.openai.com')
    .intercept({ path: '/v1/chat/completions', method: 'POST' })
    .reply(200, (opts) => { aiCalls++; aiBodies.push(String(opts.body ?? '')); return openAiReply(AI_REPLY); })
    .persist();
});

/** Support bank: the 9 Part 1 questions from seedQuestions plus 3 Part 2 (open book) questions. */
async function seedSupportBank() {
  await seedQuestions();
  await ensureFeatureCols(env as any);
  const stmt = env.DB.prepare(
    `INSERT INTO question_bank (id, category, prompt, reference_answer, sample_data, expected_output, rubric, marks, difficulty, status, active, part, word_limit)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'medium', 'active', 1, 2, ?)`
  );
  await env.DB.batch([
    stmt.bind('p2-a', 'scenario', 'Open book: design a retry policy for a flaky API.', 'SECRET-REF-A', null, null, 'SECRET-RUBRIC-A', 6, 1500),
    stmt.bind('p2-b', 'sql', 'Open book: find duplicate customers.', 'SECRET-REF-B', '| id | email |', '| email |', 'SECRET-RUBRIC-B', 6, null),
    stmt.bind('p2-c', 'python', 'Open book: parse a log file and count errors.', 'SECRET-REF-C', null, '3', 'SECRET-RUBRIC-C', 6, null),
  ]);
}

async function supportReady() {
  await migrate();
  resetEnsureCache();
  await seedSupportBank();
  aiCalls = 0; aiBodies = [];
}

describe('Assessment settings (feature switches)', () => {
  beforeEach(supportReady);

  it('starts with the defaults that keep each site as it was', async () => {
    const a = await adminCookie();
    const cfg = await (await req('/api/admin/config', { headers: { Cookie: a } })).json<any>();
    expect(cfg.features).toEqual({ twoPart: false, part2Questions: 2, part2Minutes: expect.any(Number), pinnedLast: false, wordLimit: 1000, aiLikelihoodAll: false, interviewGuide: true, runCode: false });
    expect(cfg.part2Pool).toEqual({ active: 3, required: 0 });
    // Part 2 questions are not counted in Part 1's bank.
    expect(cfg.pool.active).toEqual({ sql: 3, python: 2, dsa: 2, scenario: 2, mcq: 0 });
    const pub = await (await req('/api/candidate/config')).json<any>();
    expect(pub).toMatchObject({ twoPart: false, wordLimit: 1000, questions: 5 });
    expect(pub.parts).toBeUndefined();
  });

  it('a manager saves the switches; panel members and bad values are refused', async () => {
    const a = await adminCookie();
    const r = await req('/api/admin/features', post(a, { twoPart: true, part2Questions: 2, part2Minutes: 20, pinnedLast: true, wordLimit: 600, aiLikelihoodAll: true, interviewGuide: false }));
    expect(r.status).toBe(200);
    expect((await r.json<any>()).features).toEqual({ twoPart: true, part2Questions: 2, part2Minutes: 20, pinnedLast: true, wordLimit: 600, aiLikelihoodAll: true, interviewGuide: false, runCode: false });
    const pub = await (await req('/api/candidate/config')).json<any>();
    expect(pub).toMatchObject({ twoPart: true, wordLimit: 600, parts: { part2: { questions: 2, minutes: 20 } } });
    const audit = await env.DB.prepare("SELECT detail FROM admin_audit WHERE action = 'edit_features'").first<any>();
    expect(audit.detail).toContain('twoPart: false → true');

    expect((await req('/api/admin/features', post(await panelCookie(), { twoPart: true }))).status).toBe(403);
    for (const bad of [{ twoPart: 'yes' }, { part2Questions: 0 }, { part2Minutes: 500 }, { wordLimit: 10 }, { wordLimit: 1.5 }, {}]) {
      expect((await req('/api/admin/features', post(a, bad))).status).toBe(400);
    }
    // Part 2 can't be smaller than its "every candidate" questions.
    await env.DB.prepare("UPDATE question_bank SET required = 1 WHERE id IN ('p2-a','p2-b')").run();
    expect((await req('/api/admin/features', post(a, { part2Questions: 1 }))).status).toBe(400);
  });
});

describe('support: two parts (closed book, then open book)', () => {
  beforeEach(supportReady);

  async function twoPartOn() {
    const a = await adminCookie();
    expect((await req('/api/admin/features', post(a, { twoPart: true, part2Questions: 2, part2Minutes: 20 }))).status).toBe(200);
    return a;
  }

  it('runs Part 1, then Part 2, and only then is the test finished', async () => {
    const a = await twoPartOn();
    await seedCandidate('t1', 't1@x.com');
    let c = (await candidateCookie('t1@x.com')).cookie;
    const me0 = await (await req('/api/candidate/me', { headers: { Cookie: c } })).json<any>();
    expect(me0.twoPart).toBe(true);

    const st = await (await req('/api/candidate/part1/start', post(c))).json<any>();
    expect(st.questions).toHaveLength(5);
    expect(st.questions.some((q: any) => q.id.startsWith('p2-'))).toBe(false); // Part 2 questions stay out of Part 1
    const at = await env.DB.prepare("SELECT two_part FROM attempts WHERE candidate_id = 't1'").first<any>();
    expect(at.two_part).toBe(1);

    // Part 2 can't start before Part 1 is closed.
    expect((await req('/api/candidate/part2/start', post(c))).status).toBe(409);

    await req('/api/candidate/part1/answer', post(c, { questionId: st.questions[0].id, answerText: 'my part one answer' }));
    const sub1 = await req('/api/candidate/part1/submit', post(c));
    expect(await sub1.json<any>()).toEqual({ ok: true, next: 'part2' });
    expect(sub1.headers.get('Set-Cookie')).toBeNull(); // still signed in for Part 2
    expect((await env.DB.prepare("SELECT status FROM candidates WHERE id = 't1'").first<any>()).status).toBe('in_progress');

    // Between the parts, signing in again is allowed (the one re-login window).
    const again = await candidateCookie('t1@x.com');
    expect(again.res.status).toBe(200);
    c = again.cookie;

    const p2 = await req('/api/candidate/part2/start', post(c));
    expect(p2.status).toBe(200);
    const text = await p2.text();
    for (const secret of ['SECRET-REF', 'SECRET-RUBRIC', 'reference_answer', 'rubric', '"marks"']) expect(text.includes(secret), secret).toBe(false);
    const body = JSON.parse(text);
    expect(body.durationSeconds).toBe(20 * 60);
    expect(body.questions).toHaveLength(2);
    for (const q of body.questions) expect(Object.keys(q).sort()).toEqual(['answer', 'category', 'hint', 'id', 'prompt', 'sampleData', 'wordLimit']);

    // Open book: pastes are logged (not blocked), answers save.
    const q0 = body.questions[0];
    expect((await req('/api/candidate/part2/tab-switch', post(c, { type: 'paste', chars: 120, questionId: q0.id }))).status).toBe(200);
    expect((await req('/api/candidate/part2/answer', post(c, { questionId: q0.id, answerText: 'my open book answer' }))).status).toBe(200);
    const log = JSON.parse((await env.DB.prepare("SELECT part2_tab_switch_log FROM attempts WHERE candidate_id = 't1'").first<any>()).part2_tab_switch_log);
    expect(log[0]).toMatchObject({ type: 'paste', chars: 120, questionId: q0.id });

    // A question from someone else's test is refused.
    expect((await req('/api/candidate/part2/answer', post(c, { questionId: 'p2-a', answerText: 'x' }))).status).toBe(403);

    const done = await req('/api/candidate/part2/submit', post(c));
    expect(done.status).toBe(200);
    expect(done.headers.get('Set-Cookie') || '').toContain('Max-Age=0');
    const fin = await env.DB.prepare("SELECT a.part1_submitted_at, a.part2_submitted_at, c.status FROM attempts a JOIN candidates c ON c.id = a.candidate_id WHERE a.candidate_id = 't1'").first<any>();
    expect(fin.part1_submitted_at).toBeTruthy();
    expect(fin.part2_submitted_at).toBeTruthy();
    expect(fin.status).toBe('submitted');
    expect((await candidateCookie('t1@x.com')).res.status).toBe(403); // one sitting

    // Grading: Part 2 is graded open book, with the bank's reference answer, and its
    // AI-likelihood is stored for the panel.
    const g = await req('/api/admin/candidates/t1/grade', post(a));
    expect(g.status).toBe(200);
    const p2a = await env.DB.prepare("SELECT ai_score, ai_content_pct FROM part2_answers WHERE candidate_id = 't1' AND answer_text = 'my open book answer'").first<any>();
    expect(p2a.ai_score).toBe(4);
    expect(p2a.ai_content_pct).toBe(62);
    expect(aiBodies.some((b) => b.includes('OPEN-BOOK Part 2') && b.includes('SECRET-REF'))).toBe(true);
    const detail = await (await req('/api/admin/candidates/t1', { headers: { Cookie: a } })).json<any>();
    expect(detail.part2Answers).toHaveLength(2);
    expect(detail.part2Answers.some((x: any) => x.ai_content_pct === 62)).toBe(true);
  });

  it('cannot be graded until Part 2 is closed', async () => {
    const a = await twoPartOn();
    await seedCandidate('t2', 't2@x.com');
    const c = (await candidateCookie('t2@x.com')).cookie;
    await req('/api/candidate/part1/start', post(c));
    await req('/api/candidate/part1/submit', post(c));
    expect((await req('/api/admin/candidates/t2/grade', post(a))).status).toBe(409);
  });

  it('switching it on or off mid-drive never changes a test already running', async () => {
    const a = await adminCookie();
    await seedCandidate('s1', 's1@x.com');
    const c = (await candidateCookie('s1@x.com')).cookie;
    await req('/api/candidate/part1/start', post(c)); // started single-part
    await req('/api/admin/features', post(a, { twoPart: true }));
    const sub = await req('/api/candidate/part1/submit', post(c));
    expect((await sub.json<any>()).next).toBeUndefined();
    expect((await env.DB.prepare("SELECT status FROM candidates WHERE id = 's1'").first<any>()).status).toBe('submitted');
    expect((await req('/api/candidate/part2/start', post(c))).status).not.toBe(200);
  });

  it('Part 2 routes are switched off on a single-part test', async () => {
    await seedCandidate('s2', 's2@x.com');
    const c = (await candidateCookie('s2@x.com')).cookie;
    await req('/api/candidate/part1/start', post(c));
    expect((await req('/api/candidate/part2/start', post(c))).status).toBe(404);
  });

  it('Resume reopens Part 2 only when Part 2 was cut off', async () => {
    const a = await twoPartOn();
    await seedCandidate('r1', 'r1@x.com');
    const c = (await candidateCookie('r1@x.com')).cookie;
    await req('/api/candidate/part1/start', post(c));
    await req('/api/candidate/part1/submit', post(c));
    await req('/api/candidate/part2/start', post(c));
    await req('/api/admin/candidates/r1/force-submit', post(a));
    const r = await req('/api/admin/candidates/r1/resume', post(a));
    expect((await r.json<any>()).message).toContain('Part 2 reopened');
    const at = await env.DB.prepare("SELECT part1_submitted_at, part2_started_at, part2_submitted_at FROM attempts WHERE candidate_id = 'r1'").first<any>();
    expect(at.part1_submitted_at).toBeTruthy();
    expect(at.part2_started_at).toBeNull();
    expect(at.part2_submitted_at).toBeNull();
    // They sign in again (between the parts) and continue Part 2 with the same questions.
    const again = await candidateCookie('r1@x.com');
    expect(again.res.status).toBe(200);
    expect((await req('/api/candidate/part2/start', post(again.cookie))).status).toBe(200);
  });

  it('the stale sweep closes a candidate who never started Part 2', async () => {
    const a = await twoPartOn();
    await seedCandidate('w1', 'w1@x.com');
    const c = (await candidateCookie('w1@x.com')).cookie;
    await req('/api/candidate/part1/start', post(c));
    await req('/api/candidate/part1/submit', post(c));
    await env.DB.prepare("UPDATE attempts SET part1_submitted_at = datetime('now', '-3 hours') WHERE candidate_id = 'w1'").run();
    const st = await (await req('/api/admin/analysis/status', { headers: { Cookie: a } })).json<any>();
    expect(st.autoClosed).toBe(1);
    expect((await env.DB.prepare("SELECT status FROM candidates WHERE id = 'w1'").first<any>()).status).toBe('submitted');
  });

  it('a question can be moved to Part 2 and pinned there within Part 2\'s size', async () => {
    const a = await adminCookie();
    await req('/api/admin/features', post(a, { part2Questions: 1 }));
    expect((await req('/api/admin/questions/qb-sql-1', put(a, { part: 2 }))).status).toBe(200);
    expect((await req('/api/admin/questions/qb-sql-1', put(a, { required: true }))).status).toBe(200);
    expect((await req('/api/admin/questions/p2-a', put(a, { required: true }))).status).toBe(409); // Part 2 holds 1
    expect((await req('/api/admin/questions/qb-sql-2', put(a, { part: 3 }))).status).toBe(400);
    const list = (await (await req('/api/admin/questions', { headers: { Cookie: a } })).json<any>()).questions;
    expect(list.find((q: any) => q.id === 'qb-sql-1').part).toBe(2);
    // New questions can go straight into Part 2, with a word limit.
    const add = await req('/api/admin/questions', post(a, { category: 'scenario', prompt: 'Open book task', part: 2, wordLimit: 300, enrich: false }));
    expect(add.status).toBe(200);
    const row = await env.DB.prepare('SELECT part, word_limit FROM question_bank WHERE id = ?').bind((await add.json<any>()).id).first<any>();
    expect(row).toEqual({ part: 2, word_limit: 300 });
    const bulk = await req('/api/admin/questions/bulk-import', post(a, { questions: [{ category: 'dsa', prompt: 'Bulk open book', part: 2, wordLimit: 400 }, { category: 'dsa', prompt: 'Bad part', part: 7 }] }));
    expect(await bulk.json<any>()).toMatchObject({ imported: 1, skipped: 1 });
  });
});

describe('support: word limits per answer', () => {
  beforeEach(supportReady);

  it('each question carries its word limit, and the server caps the answer to match', async () => {
    const a = await adminCookie();
    await req('/api/admin/features', post(a, { wordLimit: 400 }));
    await env.DB.prepare("UPDATE question_bank SET word_limit = 3000 WHERE category = 'sql'").run();
    await seedCandidate('wl', 'wl@x.com');
    const c = (await candidateCookie('wl@x.com')).cookie;
    const qs = (await (await req('/api/candidate/part1/start', post(c))).json<any>()).questions;
    for (const q of qs) expect(q.wordLimit).toBe(q.category === 'sql' ? 3000 : 400);
    const sql = qs.find((q: any) => q.category === 'sql'), py = qs.find((q: any) => q.category === 'python');
    const long = 'word '.repeat(6000); // 30,000 characters
    await req('/api/candidate/part1/answer', post(c, { questionId: sql.id, answerText: long }));
    await req('/api/candidate/part1/answer', post(c, { questionId: py.id, answerText: long }));
    const len = async (id: string) => (await env.DB.prepare("SELECT LENGTH(answer_text) AS n FROM part1_answers WHERE candidate_id = 'wl' AND question_id = ?").bind(id).first<any>()).n;
    expect(await len(sql.id)).toBe(30000); // 3,000-word limit: cap 30,000
    expect(await len(py.id)).toBe(15000); // 400-word limit: the 15,000 floor
  });
});

describe('support: chosen questions last', () => {
  beforeEach(supportReady);

  it('off: the pinned question can be anywhere; on: it is always last', async () => {
    const a = await adminCookie();
    await req('/api/admin/questions/qb-sql-3', put(a, { required: true }));
    await req('/api/admin/features', post(a, { pinnedLast: true }));
    for (let n = 1; n <= 4; n++) {
      await seedCandidate(`o${n}`, `o${n}@x.com`);
      const c = (await candidateCookie(`o${n}@x.com`)).cookie;
      const qs = (await (await req('/api/candidate/part1/start', post(c))).json<any>()).questions;
      expect(qs[qs.length - 1].id).toBe('qb-sql-3');
    }
  });
});

describe('support: AI-likelihood on every answer', () => {
  beforeEach(supportReady);

  async function finishedCandidate(id: string) {
    await seedCandidate(id, `${id}@x.com`);
    const c = (await candidateCookie(`${id}@x.com`)).cookie;
    const qs = (await (await req('/api/candidate/part1/start', post(c))).json<any>()).questions;
    for (const q of qs) await req('/api/candidate/part1/answer', post(c, { questionId: q.id, answerText: `my own answer to ${q.category} with a join and a loop` }));
    await req('/api/candidate/part1/submit', post(c));
  }

  it('off (default): no estimate is stored on Part 1 answers', async () => {
    const a = await adminCookie();
    await finishedCandidate('ai0');
    expect((await req('/api/admin/candidates/ai0/grade', post(a))).status).toBe(200);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM part1_answers WHERE candidate_id = 'ai0' AND ai_content_pct IS NOT NULL").first<any>();
    expect(n.n).toBe(0);
  });

  it('on: every Part 1 answer gets an estimate, SQL and Python included', async () => {
    const a = await adminCookie();
    await req('/api/admin/features', post(a, { aiLikelihoodAll: true }));
    await finishedCandidate('ai1');
    expect((await req('/api/admin/candidates/ai1/grade', post(a))).status).toBe(200);
    const rows = (await env.DB.prepare("SELECT qb.category, a.ai_content_pct FROM part1_answers a JOIN question_bank qb ON qb.id = a.question_id WHERE a.candidate_id = 'ai1'").all<any>()).results;
    expect(rows).toHaveLength(5);
    for (const r of rows) expect(r.ai_content_pct).toBe(62);
    expect(aiBodies.some((b) => b.includes('must NOT change the score'))).toBe(true); // SQL/Python: panel only
    const csv = await (await req('/api/admin/export.csv?format=full', { headers: { Cookie: a } })).text();
    expect(csv).toContain('[AI-likelihood ~62%]');
  });
});

describe('support: copied question text earns no marks', () => {
  beforeEach(supportReady);

  it('an answer that only repeats the question scores 0 without asking the model', async () => {
    const a = await adminCookie();
    const prompt = 'A delivery company stores every parcel scan in a table. Find the parcels that were scanned at more than one warehouse on the same day, and explain how you would handle missing warehouse codes before you count them.';
    await env.DB.prepare("UPDATE question_bank SET prompt = ? WHERE category = 'scenario'").bind(prompt).run();
    await seedCandidate('cp', 'cp@x.com');
    const c = (await candidateCookie('cp@x.com')).cookie;
    const qs = (await (await req('/api/candidate/part1/start', post(c))).json<any>()).questions;
    const scn = qs.find((q: any) => q.category === 'scenario');
    await req('/api/candidate/part1/answer', post(c, { questionId: scn.id, answerText: prompt }));
    await req('/api/candidate/part1/submit', post(c));
    aiBodies = [];
    expect((await req('/api/admin/candidates/cp/grade', post(a))).status).toBe(200);
    const row = await env.DB.prepare("SELECT ai_score, ai_reasoning FROM part1_answers WHERE candidate_id = 'cp' AND question_id = ?").bind(scn.id).first<any>();
    expect(row.ai_score).toBe(0);
    expect(row.ai_reasoning).toContain('Copied question text earns no marks');
    expect(aiBodies.some((b) => b.includes('scanned at more than one warehouse'))).toBe(false);
  });

  it('reusing given code or table rows is not copying', async () => {
    const { questionProse, copiedFromQuestion } = await import('../src/lib/openai');
    const prompt = 'Fix the bug in this function so it returns the largest value.\n```python\ndef largest(values):\n    best = 0\n    for v in values:\n        if v > best:\n            best = v\n    return best\n```\nInput: [-3, -1, -7]\nOutput: -1';
    const answer = 'def largest(values):\n    best = values[0]\n    for v in values:\n        if v > best:\n            best = v\n    return best';
    expect(copiedFromQuestion(questionProse(prompt), answer).ratio).toBe(0);
  });
});

describe('support: interview guide switch', () => {
  beforeEach(supportReady);

  it('on by default; off stops it on shortlist and on Generate', async () => {
    const a = await adminCookie();
    await env.DB.prepare("INSERT INTO candidates (id,email,name,resume_r2_key,status,skills,projects) VALUES ('iv','iv@x.com','IV','resumes/iv.pdf','evaluated','[\"SQL\"]','[]')").run();
    expect((await req('/api/admin/candidates/iv/interview', post(a))).status).toBe(200);
    await req('/api/admin/features', post(a, { interviewGuide: false }));
    expect((await req('/api/admin/candidates/iv/interview', post(a))).status).toBe(409);
    const detail = await (await req('/api/admin/candidates/iv', { headers: { Cookie: a } })).json<any>();
    expect(detail.interviewGuide).toBe(false);
    aiCalls = 0;
    expect((await req('/api/admin/candidates/iv/shortlist', post(a))).status).toBe(200);
    expect(aiCalls).toBe(0);
  });
});

/* ------------------------------------------------------------------ *
 * Writers site
 * ------------------------------------------------------------------ */

const docsEnv = {
  ...env, TEAM: 'docs', PART1_DURATION_MINUTES: '30', PART2_DURATION_MINUTES: '45',
  DOCS_PART1_QUESTIONS: '2', DOCS_PART2_QUESTIONS: '1', DOCS_PART1_MARKS: '5', DOCS_PART2_MARKS: '10', DOCS_WORD_LIMIT: '1000',
} as typeof env;
async function dreq(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://docs.test' + path, init), docsEnv as any, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
async function docsReady() {
  await migrate();
  await applySql(m16); await applySql(m17); await applySql(m18);
  resetEnsureCache();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('docs_start_open', '1')").run();
  const stmt = env.DB.prepare(`INSERT INTO question_bank (id, category, prompt, marks, word_limit, status, active) VALUES (?, ?, ?, ?, ?, 'active', 1)`);
  await env.DB.batch([
    stmt.bind('d1-0', 'part1', 'Rewrite this error message for a new user: "ERR 42".', 5, 200),
    stmt.bind('d1-1', 'part1', 'Fix the grammar in this sentence: "The data are load quick."', 5, 200),
    stmt.bind('d2-0', 'part2', 'Write a setup guide for the connector described below.', 10, 800),
  ]);
  aiCalls = 0; aiBodies = [];
}
async function docsAdmin() {
  const res = await dreq('/api/admin/login', post('', { email: 'admin@test.local', password: 'test-admin-pass' }));
  return cookieOf(res);
}
async function docsFinished(id: string) {
  await seedCandidate(id, `${id}@x.com`);
  const c = cookieOf(await dreq('/api/candidate/login', post('', { email: `${id}@x.com` })));
  const p1 = (await (await dreq('/api/candidate/part1/start', post(c))).json<any>()).questions;
  for (const q of p1) await dreq('/api/candidate/part1/answer', post(c, { questionId: q.id, answerText: 'Something went wrong while saving. Try again in a minute.' }));
  await dreq('/api/candidate/part1/submit', post(c));
  const p2 = (await (await dreq('/api/candidate/part2/start', post(c))).json<any>()).questions;
  await dreq('/api/candidate/part2/answer', post(c, { questionId: p2[0].id, answerText: 'Step 1: open the connector page and add your key.' }));
  await dreq('/api/candidate/part2/submit', post(c));
}

describe('writers: the shared switches', () => {
  beforeEach(docsReady);

  it('shows two parts, word limits and the order as built in; ignores changes to them', async () => {
    const a = await docsAdmin();
    const cfg = await (await dreq('/api/admin/config', { headers: { Cookie: a } })).json<any>();
    expect(cfg.features).toMatchObject({ twoPart: true, pinnedLast: true, aiLikelihoodAll: false, interviewGuide: false });
    // Built-in switches are ignored here; only the shared ones are saved.
    const r = await dreq('/api/admin/features', post(a, { twoPart: false, pinnedLast: false, aiLikelihoodAll: true }));
    expect(r.status).toBe(200);
    expect((await r.json<any>()).features).toMatchObject({ twoPart: true, pinnedLast: true, aiLikelihoodAll: true });
  });

  it('AI-likelihood on every answer adds the estimate to Part 1', async () => {
    const a = await docsAdmin();
    await docsFinished('wa0');
    expect((await dreq('/api/admin/candidates/wa0/grade', post(a))).status).toBe(200);
    const off = await env.DB.prepare("SELECT COUNT(*) AS n FROM part1_answers WHERE candidate_id = 'wa0' AND ai_content_pct IS NOT NULL").first<any>();
    expect(off.n).toBe(0);
    expect((await env.DB.prepare("SELECT ai_content_pct FROM part2_answers WHERE candidate_id = 'wa0'").first<any>()).ai_content_pct).toBe(62); // Part 2 always

    await dreq('/api/admin/features', post(a, { aiLikelihoodAll: true }));
    await docsFinished('wa1');
    expect((await dreq('/api/admin/candidates/wa1/grade', post(a))).status).toBe(200);
    const rows = (await env.DB.prepare("SELECT ai_content_pct FROM part1_answers WHERE candidate_id = 'wa1'").all<any>()).results;
    expect(rows.length).toBe(2);
    for (const r of rows) expect(r.ai_content_pct).toBe(62);
    const detail = await (await dreq('/api/admin/candidates/wa1', { headers: { Cookie: a } })).json<any>();
    expect(detail.part1Answers[0].ai_content_pct).toBe(62);
  });

  it('the AI interview guide, once switched on, is written on shortlist and shown in the detail', async () => {
    const a = await docsAdmin();
    await docsFinished('wi');
    await dreq('/api/admin/candidates/wi/grade', post(a));
    await dreq('/api/admin/features', post(a, { interviewGuide: true }));
    aiBodies = [];
    expect((await dreq('/api/admin/candidates/wi/shortlist', post(a))).status).toBe(200);
    expect(aiBodies.some((b) => b.includes('technical writer / documentation'))).toBe(true);
    const detail = await (await dreq('/api/admin/candidates/wi', { headers: { Cookie: a } })).json<any>();
    expect(detail.interviewGuide).toBe(true);
    expect(detail.interviewQuestions[0].model_answer).toContain('strong answer');
    // A Retake drops the old guide.
    await dreq('/api/admin/candidates/wi/retake', post(a));
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM interview_questions WHERE candidate_id = 'wi'").first<any>()).n).toBe(0);
  });
});
