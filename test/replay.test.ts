import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, candidateCookie } from './helpers';
import { cleanReplay } from '../src/lib/replay';

/** Typing replay (src/lib/replay.ts). */
const post = (cookie: string, body: unknown) => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const ed = (seq: number, t: number, s: number, d: number, ins: string, page = 'ab12') => JSON.stringify([page, seq, t, s, d, ins]);

describe('Typing replay', () => {
  beforeEach(async () => { await migrate(); await seedQuestions(); });

  it('checks edits strictly', () => {
    expect(cleanReplay([ed(1, 2, 0, 0, 'SELECT'), ed(2, 4.04, 6, 0, ' 1')].join('\n'))).toBe(`${ed(1, 2, 0, 0, 'SELECT')}\n${ed(2, 4, 6, 0, ' 1')}\n`);
    expect(cleanReplay(ed(1, 2, -1, 0, 'x'))).toBe('');
    expect(cleanReplay('[1,2,3]')).toBe('');
    expect(cleanReplay(JSON.stringify(['bad page!', 1, 1, 0, 0, 'x']))).toBe('');
    expect(cleanReplay('not json')).toBe('');
    expect(cleanReplay('x'.repeat(40_000))).toBe('');
    expect(cleanReplay(undefined)).toBe('');
  });

  it('appends edits to the answer with each save; staff can read them; a retake clears them', async () => {
    await seedCandidate('t1', 't1@x.com');
    const c = (await candidateCookie('t1@x.com')).cookie;
    const st = await (await req('/api/candidate/part1/start', post(c, {}))).json<any>();
    const q = st.questions.find((x: any) => x.category === 'sql');
    await req('/api/candidate/part1/answer', post(c, { questionId: q.id, answerText: 'SELECT', replay: ed(1, 2, 0, 0, 'SELECT') }));
    await req('/api/candidate/part1/answer', post(c, { questionId: q.id, answerText: 'SELECT 1', replay: ed(2, 6, 6, 0, ' 1') }));
    await req('/api/candidate/part1/answer', post(c, { questionId: q.id, answerText: 'SELECT 2', replay: 'garbage' })); // saved, edits dropped
    await req('/api/candidate/part1/answer', post(c, { questionId: q.id, answerText: 'SELECT 2' }));
    const admin = await adminCookie();
    const detail = await (await req('/api/admin/candidates/t1', { headers: { Cookie: admin } })).json<any>();
    const a = detail.part1Answers.find((x: any) => x.question_id === q.id);
    expect(a.replay_size).toBeGreaterThan(10);
    expect(a.replay).toBeUndefined(); // only on request
    const r = await (await req(`/api/admin/candidates/t1/replay?q=${q.id}`, { headers: { Cookie: admin } })).json<any>();
    expect(r.replay.trim().split('\n')).toEqual([ed(1, 2, 0, 0, 'SELECT'), ed(2, 6, 6, 0, ' 1')]);
    expect(r.answer).toBe('SELECT 2');
    expect((await req('/api/admin/candidates/t1/replay?q=nope', { headers: { Cookie: admin } })).status).toBe(404);
    // Retake deletes the answers, and the replay with them.
    await req('/api/admin/candidates/t1/retake', { method: 'POST', headers: { Cookie: admin } });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM part1_answers WHERE replay IS NOT NULL').first<any>()).toMatchObject({ n: 0 });
  });
});
