import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, candidateCookie, openAiReply } from './helpers';
import { validateMcq, markMcq, choiceLabel } from '../src/lib/mcq';

/** Multiple-choice questions on the Support test (src/lib/mcq.ts). */
const post = (cookie: string, body: unknown, method = 'POST'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const SQL_OPTS = ['Every row of the left table', 'Only rows in both tables', 'Every row of both tables'];

let aiCalls = 0;
describe('Multiple-choice questions', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate();
    await seedQuestions();
    aiCalls = 0;
    fetchMock.activate();
    fetchMock.disableNetConnect();
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, () => { aiCalls++; return openAiReply({ score: 2, reasoning: 'ok', deductions: [] }); }).persist();
    mgr = await adminCookie();
  });

  async function addMcq(prompt: string, correct = 0, extra: Record<string, unknown> = {}) {
    const r = await req('/api/admin/questions', post(mgr, { category: 'mcq', prompt, options: SQL_OPTS, correct, ...extra }));
    return r;
  }

  it('adds, checks and edits a question; never enriched by AI', async () => {
    const r = await addMcq('What does a LEFT JOIN keep?');
    expect(r.status).toBe(200);
    const { id, enrichError } = await r.json<any>();
    expect(enrichError).toBeNull();
    expect(aiCalls).toBe(0);
    const row = await env.DB.prepare('SELECT options_json, correct_option, marks, part FROM question_bank WHERE id = ?').bind(id).first<any>();
    expect(JSON.parse(row.options_json)).toEqual(SQL_OPTS);
    expect(row.correct_option).toBe(0);
    expect(row.marks).toBe(2); // MCQ_MARKS
    expect(row.part).toBe(1);
    const bad = async (body: Record<string, unknown>) => (await req('/api/admin/questions', post(mgr, { category: 'mcq', prompt: 'Q', ...body }))).status;
    expect(await bad({ options: ['Only one'], correct: 0 })).toBe(400);
    expect(await bad({ options: ['A', 'a'], correct: 0 })).toBe(400);
    expect(await bad({ options: ['A', 'B'], correct: 2 })).toBe(400);
    expect(await bad({ options: ['A', 'B'] })).toBe(400);
    expect(await bad({ options: ['A', 'B'], correct: 1, part: 2 })).toBe(400);
    expect((await req(`/api/admin/questions/${id}/enrich`, post(mgr, {}))).status).toBe(400);
    // Edit the options and the right one.
    expect((await req(`/api/admin/questions/${id}`, post(mgr, { options: ['Yes', 'No'], correct: 1 }, 'PUT'))).status).toBe(200);
    const after = await env.DB.prepare('SELECT options_json, correct_option FROM question_bank WHERE id = ?').bind(id).first<any>();
    expect(JSON.parse(after.options_json)).toEqual(['Yes', 'No']);
    expect(after.correct_option).toBe(1);
    expect((await req(`/api/admin/questions/${id}`, post(mgr, { correct: 5 }, 'PUT'))).status).toBe(400);
    expect((await req(`/api/admin/questions/${id}`, post(mgr, { part: 2 }, 'PUT'))).status).toBe(400);
  });

  it('the first MCQ widens the bank safely: every row, column, index, trigger and reference is kept', async () => {
    // A bank as production has it: questions with Worker-added columns, assignments and answers pointing at them.
    await seedCandidate('k1', 'k1@x.com');
    const c = (await candidateCookie('k1@x.com')).cookie;
    const qs = (await (await req('/api/candidate/part1/start', post(c, {}))).json<any>()).questions as any[];
    await req('/api/candidate/part1/answer', post(c, { questionId: qs[0].id, answerText: 'kept answer' }));
    await env.DB.exec("CREATE TRIGGER trg_keep_me BEFORE INSERT ON question_bank WHEN NEW.prompt = 'blocked' BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    const cols = async () => ((await env.DB.prepare('PRAGMA table_info(question_bank)').all<any>()).results ?? []).map((r: any) => r.name).sort();
    const beforeCols = await cols();
    const beforeRows = await env.DB.prepare('SELECT rowid AS r, * FROM question_bank ORDER BY id').all<any>();
    const beforeIdx = ((await env.DB.prepare("SELECT name FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name = 'question_bank' AND sql IS NOT NULL ORDER BY name").all<any>()).results ?? []).map((r: any) => r.name);
    expect(beforeIdx).toContain('trg_keep_me');

    expect((await addMcq('First MCQ')).status).toBe(200);

    expect(await cols()).toEqual(beforeCols);
    const afterRows = await env.DB.prepare("SELECT rowid AS r, * FROM question_bank WHERE category <> 'mcq' ORDER BY id").all<any>();
    expect(afterRows.results).toEqual(beforeRows.results);
    const afterIdx = ((await env.DB.prepare("SELECT name FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name = 'question_bank' AND sql IS NOT NULL ORDER BY name").all<any>()).results ?? []).map((r: any) => r.name);
    expect(afterIdx).toEqual(beforeIdx);
    expect((await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = 'question_bank'").first<any>()).sql).toMatch(/'mcq'/);
    // References still join.
    const joined = await env.DB.prepare("SELECT COUNT(*) AS n FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id WHERE pa.candidate_id = 'k1'").first<any>();
    expect(joined.n).toBe(qs.length);
    expect((await env.DB.prepare("SELECT answer_text FROM part1_answers WHERE candidate_id = 'k1'").first<any>()).answer_text).toBe('kept answer');
    // The trigger still works, and a second MCQ doesn't rebuild again.
    expect((await req('/api/admin/questions', post(mgr, { category: 'sql', prompt: 'blocked', enrich: false }))).status).toBe(500);
    expect((await addMcq('Second MCQ')).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM question_bank WHERE category = 'mcq'").first('n')).toBe(2);
  });

  it('bulk import takes multiple choice with options and a right answer', async () => {
    const r = await (await req('/api/admin/questions/bulk-import', post(mgr, { questions: [
      { category: 'mcq', prompt: 'Imported MCQ', options: ['A1', 'B1', 'C1'], correct: 2 },
      { category: 'mcq', prompt: 'No options' },
      { category: 'mcq', prompt: 'Part 2 MCQ', options: ['x', 'y'], correct: 0, part: 2 },
    ] }))).json<any>();
    expect(r).toMatchObject({ imported: 1, skipped: 2 });
    const row = await env.DB.prepare("SELECT options_json, correct_option FROM question_bank WHERE prompt = 'Imported MCQ'").first<any>();
    expect(JSON.parse(row.options_json)).toEqual(['A1', 'B1', 'C1']);
    expect(row.correct_option).toBe(2);
  });

  it('a candidate gets the options but never the answer, picks one, and is marked instantly', async () => {
    await addMcq('What does a LEFT JOIN keep?', 0);
    await addMcq('Which is a Python list method?', 1, { options: ['push', 'append', 'add'] });
    const len = await req('/api/admin/assessment-length', post(mgr, { counts: { sql: 1, python: 0, dsa: 0, scenario: 0, mcq: 2 } }));
    expect(len.status).toBe(200);
    await seedCandidate('m1', 'm1@x.com');
    const c = (await candidateCookie('m1@x.com')).cookie;
    const start = await req('/api/candidate/part1/start', post(c, {}));
    const raw = await start.text();
    expect(raw).not.toMatch(/correct/i);
    const qs = JSON.parse(raw).questions as any[];
    expect(qs).toHaveLength(3);
    const mcqs = qs.filter((q) => q.category === 'mcq');
    expect(mcqs).toHaveLength(2);
    for (const q of mcqs) expect(q.options.length).toBeGreaterThanOrEqual(2);
    expect(qs.find((q) => q.category === 'sql').options).toBeUndefined();
    const join = mcqs.find((q) => q.prompt.includes('LEFT JOIN'));
    const list = mcqs.find((q) => q.prompt.includes('Python'));
    const save = (q: any, text: string) => req('/api/candidate/part1/answer', post(c, { questionId: q.id, answerText: text }));
    expect((await save(join, '7')).status).toBe(400);
    expect((await save(join, 'Every row')).status).toBe(400);
    expect((await save(join, '0')).status).toBe(200); // right
    expect((await save(list, '2')).status).toBe(200); // wrong (right is 1)
    await save(qs.find((q) => q.category === 'sql'), 'SELECT 1');
    await req('/api/candidate/part1/submit', post(c, {}));
    while ((await (await req('/api/admin/analysis/run', post(mgr, {}))).json<any>()).remaining > 0) { /* grade */ }
    expect(aiCalls).toBe(1); // only the SQL answer went to AI
    const marks = (await env.DB.prepare("SELECT qb.prompt, a.ai_score, a.ai_reasoning FROM part1_answers a JOIN question_bank qb ON qb.id = a.question_id WHERE qb.category = 'mcq'").all<any>()).results!;
    expect(marks.find((m: any) => m.prompt.includes('LEFT JOIN'))).toMatchObject({ ai_score: 2, ai_reasoning: 'Chose A, the right answer.' });
    expect(marks.find((m: any) => m.prompt.includes('Python'))).toMatchObject({ ai_score: 0, ai_reasoning: 'Chose C. add. The right answer is B. append.' });
    // Staff see the chosen option, in the detail and the export.
    const d = await (await req('/api/admin/candidates/m1', { headers: { Cookie: mgr } })).json<any>();
    const dj = d.part1Answers.find((a: any) => a.prompt.includes('LEFT JOIN'));
    expect(dj.answer_text).toBe('A. Every row of the left table');
    expect(dj.correct_option).toBe(0);
    const csv = await (await req('/api/admin/export.csv?format=full', { headers: { Cookie: mgr } })).text();
    expect(csv).toContain('C. add');
  });

  it('a bank short of multiple-choice questions says the test is not ready', async () => {
    await addMcq('Only one MCQ');
    await req('/api/admin/assessment-length', post(mgr, { counts: { sql: 1, python: 0, dsa: 0, scenario: 0, mcq: 2 } }));
    await seedCandidate('m2', 'm2@x.com');
    const c = (await candidateCookie('m2@x.com')).cookie;
    const r = await req('/api/candidate/part1/start', post(c, {}));
    expect(r.status).toBe(409);
    expect((await r.json<any>()).notReady).toBe(true);
  });

  it('an older page that leaves MCQ out of Assessment length keeps its count', async () => {
    await req('/api/admin/assessment-length', post(mgr, { counts: { sql: 1, python: 1, dsa: 1, scenario: 1, mcq: 3 } }));
    expect((await req('/api/admin/assessment-length', post(mgr, { counts: { sql: 2, python: 1, dsa: 1, scenario: 1 } }))).status).toBe(200);
    expect((await env.DB.prepare("SELECT value FROM settings WHERE key = 'support_q_mcq'").first<any>()).value).toBe('3');
  });
});

describe('MCQ helpers', () => {
  it('validate, mark and label', () => {
    expect(validateMcq([' a ', 'b'], '1')).toEqual({ ok: true, options: ['a', 'b'], correct: 1 });
    expect(validateMcq(['a', ''], 0).ok).toBe(false);
    expect(validateMcq('a,b', 0).ok).toBe(false);
    expect(markMcq('1', ['a', 'b'], 1, 3).score).toBe(3);
    expect(markMcq('', ['a', 'b'], 1, 3)).toMatchObject({ score: 0, reasoning: 'No option chosen. The right answer is B. b.' });
    expect(markMcq('0', ['a', 'b'], null, 3).score).toBe(0);
    expect(choiceLabel('1', '["x","y"]')).toBe('B. y');
    expect(choiceLabel('9', '["x","y"]')).toBe('');
  });
});
