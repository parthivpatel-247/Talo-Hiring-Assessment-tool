import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, candidateCookie } from './helpers';

/** Similar answers data (src/routes/admin-similar.ts): read-only, compared in the browser. */
describe('Similar answers', () => {
  beforeEach(async () => {
    await migrate(); await seedQuestions();
    for (const id of ['s1', 's2']) await seedCandidate(id, `${id}@x.com`, 'evaluated', 'IIT');
  });
  it('returns non-empty answers to bank questions, for staff only', async () => {
    const admin = await adminCookie();
    await req('/api/admin/candidates', { headers: { Cookie: admin } }); // columns ready
    await env.DB.batch([
      env.DB.prepare("INSERT INTO part1_answers (candidate_id, question_id, answer_text) VALUES ('s1', 'qb-py-1', 'def f(x): return list(dict.fromkeys(x))'), ('s2', 'qb-py-1', '   '), ('s2', 'qb-dsa-1', 'class A {}')"),
    ]);
    await req('/api/admin/similar', { headers: { Cookie: admin } }); // adds the language column
    await env.DB.prepare("UPDATE part1_answers SET code_lang = 'java' WHERE question_id = 'qb-dsa-1'").run();
    const r = await (await req('/api/admin/similar', { headers: { Cookie: admin } })).json<any>();
    expect(r.answers.map((a: any) => `${a.c}:${a.q}`).sort()).toEqual(['s1:qb-py-1', 's2:qb-dsa-1']);
    expect(r.answers.find((a: any) => a.q === 'qb-dsa-1').lang).toBe('java');
    expect(r.questions.find((q: any) => q.id === 'qb-py-1')).toMatchObject({ category: 'python', part: 1 });
    expect(r.candidates.find((c: any) => c.id === 's1')).toMatchObject({ college: 'IIT' });
    const cand = (await candidateCookie('s1@x.com')).cookie;
    expect((await req('/api/admin/similar', { headers: { Cookie: cand } })).status).toBe(401);
  });

  it('keeps fingerprints: linked while the candidate exists, kept unlinked after the clean-up, deleted with a hand-deleted candidate', async () => {
    const admin = await adminCookie();
    const sig = 'A'.repeat(342) + '==';
    const post = (prints: unknown) => req('/api/admin/similar/prints', { method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ prints }) });
    expect((await post([{ c: 's1', q: 'qb-py-1', sig: 'short' }])).status).toBe(400);
    expect((await post(Array(101).fill({ c: 's1', q: 'qb-py-1', sig }))).status).toBe(400);
    expect(await (await post([{ c: 's1', q: 'qb-py-1', sig }, { c: 's2', q: 'qb-py-1', sig }, { c: 'nobody', q: 'qb-py-1', sig }])).json()).toMatchObject({ saved: 2 });
    expect(await (await post([{ c: 's1', q: 'qb-py-1', sig: 'B' + sig.slice(1) }])).json()).toMatchObject({ saved: 1 }); // replaces, no duplicate
    const rows = (await env.DB.prepare('SELECT candidate_id, label FROM answer_prints ORDER BY candidate_id').all<any>()).results;
    expect(rows.map((r: any) => r.candidate_id)).toEqual(['s1', 's2']);
    expect(rows[0].label).toMatch(/^IIT · \d{4}-\d\d$/);
    // Linked to current candidates: not "past" yet.
    expect((await (await req('/api/admin/similar', { headers: { Cookie: admin } })).json<any>()).past).toHaveLength(0);
    // The 15-day clean-up for s1: the fingerprint stays, without the link.
    await env.DB.prepare("UPDATE candidates SET created_at = datetime('now', '-30 days') WHERE id = 's1'").run();
    const { default: worker } = await import('../src/index');
    const { createExecutionContext, waitOnExecutionContext } = await import('cloudflare:test');
    const ctx = createExecutionContext();
    await worker.scheduled!({} as ScheduledController, env, ctx);
    await waitOnExecutionContext(ctx);
    const after = (await env.DB.prepare('SELECT candidate_id FROM answer_prints ORDER BY candidate_id').all<any>()).results;
    expect(after.map((r: any) => r.candidate_id)).toEqual([null, 's2']);
    const r = await (await req('/api/admin/similar', { headers: { Cookie: admin } })).json<any>();
    expect(r.past).toHaveLength(1);
    expect(r.past[0]).toMatchObject({ q: 'qb-py-1', label: expect.stringMatching(/^IIT/) });
    expect(r.past[0].candidate_id).toBeUndefined();
    // Deleting s2 by hand deletes theirs.
    await req('/api/admin/candidates/s2', { method: 'DELETE', headers: { Cookie: admin } });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM answer_prints').first<any>()).toMatchObject({ n: 1 });
  });
});
