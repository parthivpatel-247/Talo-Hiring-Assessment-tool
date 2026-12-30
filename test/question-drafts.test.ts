import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import { migrate, req, seedQuestions, adminCookie, panelCookie, openAiReply } from './helpers';

/** AI question drafts (src/lib/question-drafts.ts): reviewed by a manager before reaching the bank. */
const send = (cookie: string, body: unknown = {}, method = 'POST'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const DRAFTS = { questions: [
  { prompt: 'Table orders(id, customer_id, amount). Return each customer whose total is above 1000.', reference_answer: 'SELECT customer_id FROM orders GROUP BY customer_id HAVING SUM(amount) > 1000', tags: ['Group By', 'having'] },
  { prompt: 'Table events(id, user_id, ts). Mark the first event of each user.', reference_answer: 'SELECT id, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY ts) = 1 AS first FROM events', tags: ['window functions'] },
  { prompt: 'short', reference_answer: 'x', tags: [] }, // dropped: too short to be a question
] };

describe('AI question drafts', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate(); await seedQuestions(); mgr = await adminCookie();
    fetchMock.activate(); fetchMock.disableNetConnect();
  });
  afterEach(() => { fetchMock.deactivate(); });

  it('drafts wait outside the bank; approve adds one the normal way; discard drops one', async () => {
    const asked: string[] = [];
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply((o) => { asked.push(String(o.body)); return { statusCode: 200, data: openAiReply(DRAFTS) }; });
    expect((await req('/api/admin/question-drafts', send(await panelCookie(), { category: 'sql', count: 2 }))).status).toBe(403);
    expect((await req('/api/admin/question-drafts', send(mgr, { category: 'essay' }))).status).toBe(400);
    expect((await req('/api/admin/question-drafts', send(mgr, { category: 'sql', count: 9 }))).status).toBe(400);
    const r = await (await req('/api/admin/question-drafts', send(mgr, { category: 'sql', topic: 'aggregation', difficulty: 'easy', count: 3 }))).json<any>();
    expect(r.added).toBe(2);
    expect(asked[0]).toContain('Topic: aggregation');
    expect(asked[0]).toContain('Table: orders. Total per customer.'); // existing questions to avoid
    expect(r.drafts.map((d: any) => d.tags)).toEqual(expect.arrayContaining([['group by', 'having']]));
    // Not in the bank: no candidate can get a draft.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM question_bank WHERE prompt LIKE '%above 1000%'").first('n')).toBe(0);

    const first = r.drafts.find((d: any) => d.prompt.includes('above 1000'));
    const second = r.drafts.find((d: any) => d.prompt.includes('first event'));
    // Approve with an edit: enrichment runs as for any new question.
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, openAiReply({ sample_data: 'orders\n| id | customer_id | amount |\n|---|---|---|\n| 1 | 7 | 1200 |', expected_output: '| customer_id |\n|---|\n| 7 |', rubric: 'r', hint: 'h', checkpoints: null }));
    const ap = await (await req(`/api/admin/question-drafts/${first.id}/approve`, send(mgr, { prompt: `${first.prompt} Sort by customer_id.` }))).json<any>();
    expect(ap.ok).toBe(true);
    const q = await env.DB.prepare('SELECT category, prompt, difficulty, tags, sample_data, active FROM question_bank WHERE id = ?').bind(ap.questionId).first<any>();
    expect(q).toMatchObject({ category: 'sql', difficulty: 'easy', tags: 'group by,having', active: 1 });
    expect(q.prompt).toMatch(/Sort by customer_id\.$/);
    expect(q.sample_data).toContain('orders');
    expect((await req(`/api/admin/question-drafts/${first.id}/approve`, send(mgr))).status).toBe(404); // gone once approved
    expect((await req(`/api/admin/question-drafts/${second.id}`, { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect((await (await req('/api/admin/question-drafts', { headers: { Cookie: mgr } })).json<any>()).drafts).toEqual([]);
    const log = (await env.DB.prepare("SELECT action FROM admin_audit WHERE action IN ('questions_drafted', 'add_question', 'question_draft_discarded')").all<any>()).results.map((x: any) => x.action);
    expect(log.sort()).toEqual(['add_question', 'question_draft_discarded', 'questions_drafted']);
  });

  it('multiple choice drafts keep their options; a bad AI answer is refused', async () => {
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, openAiReply({ questions: [
        { prompt: 'Which isolation level prevents dirty reads but allows non-repeatable reads?', reference_answer: 'Read committed.', tags: ['transactions'], options: ['Read uncommitted', 'Read committed', 'Repeatable read', 'Serializable'], correct: 1 },
        { prompt: 'A question with only two options, which must be dropped.', reference_answer: 'x', options: ['a', 'b'], correct: 0 },
      ] }));
    const r = await (await req('/api/admin/question-drafts', send(mgr, { category: 'mcq', count: 2 }))).json<any>();
    expect(r.added).toBe(1);
    expect(r.drafts[0]).toMatchObject({ options: ['Read uncommitted', 'Read committed', 'Repeatable read', 'Serializable'], correct_option: 1 });
    const ap = await (await req(`/api/admin/question-drafts/${r.drafts[0].id}/approve`, send(mgr, { correct: 2 }))).json<any>();
    expect(ap.ok).toBe(true);
    expect(await env.DB.prepare('SELECT correct_option FROM question_bank WHERE id = ?').bind(ap.questionId).first('correct_option')).toBe(2);
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, openAiReply({ nothing: true }));
    expect((await req('/api/admin/question-drafts', send(mgr, { category: 'dsa', count: 1 }))).status).toBe(502);
  });
});
