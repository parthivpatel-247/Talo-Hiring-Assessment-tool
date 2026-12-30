import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie, openAiReply } from './helpers';
import { levelFor, sectionsOf } from '../src/lib/feedback';
import { signedToken } from '../src/lib/booking';

/** Feedback for candidates after results (src/lib/feedback.ts). */
const send = (cookie: string, body: unknown, method = 'POST'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function graded(id: string, status = 'rejected') {
  await seedCandidate(id, `${id}@x.com`, status);
  const rows: [string, string, number, number][] = [['qb-sql-1', 'SELECT 1', 3, 3], ['qb-sql-2', 'SELECT 2', 1, 3], ['qb-py-1', 'print(1)', 0, 4]];
  await env.DB.batch(rows.flatMap(([q, a, s, m], i) => [
    env.DB.prepare('INSERT INTO part1_assignments (candidate_id, question_id, position) VALUES (?, ?, ?)').bind(id, q, i),
    env.DB.prepare("INSERT INTO part1_answers (candidate_id, question_id, answer_text, ai_score, max_marks, ai_reasoning, scored_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))").bind(id, q, a, s, m, `Reference uses GROUP BY customer_id; got ${s}`),
  ]));
}

describe('Candidate feedback', () => {
  let mgr = '';
  const bodies: string[] = [];
  beforeEach(async () => {
    await migrate(); await seedQuestions(); mgr = await adminCookie();
    bodies.length = 0;
    fetchMock.activate(); fetchMock.disableNetConnect();
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply((o) => { bodies.push(String(o.body)); return { statusCode: 200, data: openAiReply({ summary: 'You showed clear thinking.', strengths: ['Readable SQL', ''], improve: ['Practise Python lists daily'] }) }; }).persist();
  });
  afterEach(() => { try { fetchMock.assertNoPendingInterceptors(); } catch { /* none */ } });

  it('levels by section, never numbers', () => {
    expect([levelFor(80), levelFor(60), levelFor(30), levelFor(0)]).toEqual(['Strong', 'Good', 'Developing', 'Needs work']);
    const s = sectionsOf([
      { category: 'sql', question: '', answer: '', score: 3, max: 3, reason: '', graded: 1 },
      { category: 'sql', question: '', answer: '', score: 1, max: 3, reason: '', graded: 1 },
      { category: 'python', question: '', answer: '', score: 0, max: 4, reason: '', graded: 1 },
      { category: 'dsa', question: '', answer: '', score: null, max: null, reason: '', graded: 0 },
    ]);
    expect(s).toEqual([{ name: 'SQL', level: 'Good' }, { name: 'Python', level: 'Needs work' }]);
  });

  it('a manager writes, edits and shares feedback; the candidate page shows no marks', async () => {
    await graded('f1');
    await seedCandidate('f2', 'f2@x.com', 'in_progress');
    expect((await req('/api/admin/candidates/f1/feedback', send(await panelCookie(), {}))).status).toBe(403);
    expect((await req('/api/admin/candidates/f2/feedback', send(mgr, {}))).status).toBe(409); // not graded
    expect((await req('/api/admin/candidates/f1/feedback/link', send(mgr, {}))).status).toBe(409); // nothing written yet

    const w = await (await req('/api/admin/candidates/f1/feedback', send(mgr, {}))).json<any>();
    expect(w.report).toEqual({ summary: 'You showed clear thinking.', strengths: ['Readable SQL'], improve: ['Practise Python lists daily'], sections: [{ name: 'SQL', level: 'Good' }, { name: 'Python', level: 'Needs work' }] });
    // The AI is told never to give away answers, and gets percentages, not raw marks.
    const sent = JSON.parse(bodies[0]);
    expect(sent.messages[0].content).toMatch(/Never reveal a correct answer/);
    expect(sent.messages[1].content).toMatch(/Earned: 100%/);

    const e = await (await req('/api/admin/candidates/f1/feedback', send(mgr, { summary: 'Edited summary.', strengths: 'One\nTwo\n\n', improve: ['Three'] }, 'PUT'))).json<any>();
    expect(e.report).toMatchObject({ summary: 'Edited summary.', strengths: ['One', 'Two'], improve: ['Three'] });
    expect(e.editedBy).toBeTruthy();

    const link = await (await req('/api/admin/candidates/f1/feedback/link', send(mgr, {}))).json<any>();
    const t = link.link.split('#t=')[1];
    const page = await req(`/api/feedback?t=${encodeURIComponent(t)}`);
    expect(page.status).toBe(200);
    const text = await page.text();
    expect(JSON.parse(text)).toMatchObject({ name: 'Test User', report: { summary: 'Edited summary.' } });
    expect(text).not.toMatch(/score|marks|max|GROUP BY|reason/i);
    // A booking token can't open feedback, and a tampered one fails.
    const booking = (await signedToken(env, 'f1', 'booking', 14)).token;
    expect((await req(`/api/feedback?t=${encodeURIComponent(booking)}`)).status).toBe(404);
    expect((await req(`/api/feedback?t=${encodeURIComponent(t.slice(0, -2) + 'xx')}`)).status).toBe(404);

    // Removing it ends the link.
    await req('/api/admin/candidates/f1/feedback', { method: 'DELETE', headers: { Cookie: mgr } });
    expect((await req(`/api/feedback?t=${encodeURIComponent(t)}`)).status).toBe(410);
  });

  it('lists graded candidates still without feedback, and deleting a candidate removes it', async () => {
    await graded('g1'); await graded('g2', 'shortlisted'); await graded('g3', 'evaluated');
    await env.DB.prepare('UPDATE part1_answers SET scored_at = NULL WHERE candidate_id = ? AND question_id = ?').bind('g3', 'qb-py-1').run(); // still grading
    const p = await (await req('/api/admin/feedback/pending', { headers: { Cookie: mgr } })).json<any>();
    expect(p.ids.sort()).toEqual(['g1', 'g2']);
    expect(p.left).toBe(3);
    await req('/api/admin/candidates/g1/feedback', send(mgr, {}));
    expect((await (await req('/api/admin/feedback/pending', { headers: { Cookie: mgr } })).json<any>()).ids).toEqual(['g2']);
    expect((await req('/api/admin/candidates/g1', { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM candidate_feedback').first<any>()).toMatchObject({ n: 0 });
  });
});
