import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, candidateCookie } from './helpers';

/**
 * A support question bank too small for the set each candidate gets (src/lib/randomize.ts
 * SupportPart1TooSmall, src/routes/candidate.ts): the candidate is told the test isn't
 * ready (409) instead of seeing "Internal error", nothing starts, and once the bank is
 * big enough the same candidate starts normally. The admin config carries the counts the
 * Overview warning is drawn from.
 */
const post = (cookie: string) => ({ method: 'POST', headers: { Cookie: cookie } });

describe('support: a question bank too small for the test', () => {
  beforeEach(async () => { await migrate(); await seedQuestions(); });

  it('tells the candidate the test is not ready, starts nothing, then starts once the bank is fixed', async () => {
    // Each candidate gets 2 SQL questions by default; leave only one active.
    await env.DB.prepare("UPDATE question_bank SET active = 0 WHERE id IN ('qb-sql-2', 'qb-sql-3')").run();
    await seedCandidate('bs', 'bs@x.com', 'part2_ready');
    const { cookie } = await candidateCookie('bs@x.com');

    for (const step of ['prepare', 'start']) {
      const r = await req(`/api/candidate/part1/${step}`, post(cookie));
      expect(r.status).toBe(409);
      const b = await r.json<any>();
      expect(b).toMatchObject({ error: 'Your assessment is not ready yet. Please tell the invigilator.', notReady: true });
      expect(JSON.stringify(b)).not.toMatch(/SQL|bank|Internal/); // the reason is for the manager, not the candidate
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM part1_assignments WHERE candidate_id = 'bs'").first('n')).toBe(0);
    const at = await env.DB.prepare("SELECT part1_started_at FROM attempts WHERE candidate_id = 'bs'").first<any>();
    expect(at?.part1_started_at ?? null).toBeNull();
    expect((await env.DB.prepare("SELECT status FROM candidates WHERE id = 'bs'").first<any>()).status).toBe('part2_ready');

    // The manager sees the shortfall's numbers in the admin config.
    const admin = await adminCookie();
    const cfg = await (await req('/api/admin/config', { headers: { Cookie: admin } })).json<any>();
    expect(cfg.pool.active.sql).toBe(1);
    expect(cfg.questionCounts.sql).toBe(2);

    await env.DB.prepare("UPDATE question_bank SET active = 1 WHERE id = 'qb-sql-2'").run();
    const ok = await req('/api/candidate/part1/start', post(cookie));
    expect(ok.status).toBe(200);
    expect((await ok.json<any>()).questions.length).toBeGreaterThan(0);
  });

  it('too many "every candidate" questions for a type is also "not ready", not an internal error', async () => {
    await env.DB.prepare("UPDATE question_bank SET required = 1 WHERE category = 'python'").run().catch(async () => {
      await env.DB.prepare('ALTER TABLE question_bank ADD COLUMN required INTEGER NOT NULL DEFAULT 0').run();
      await env.DB.prepare("UPDATE question_bank SET required = 1 WHERE category = 'python'").run();
    });
    await seedCandidate('bt', 'bt@x.com', 'part2_ready');
    const { cookie } = await candidateCookie('bt@x.com');
    const r = await req('/api/candidate/part1/start', post(cookie));
    expect(r.status).toBe(409); // 2 Python questions marked for everyone, each candidate gets 1
    expect((await r.json<any>()).notReady).toBe(true);
  });
});
