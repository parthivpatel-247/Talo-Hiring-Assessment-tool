import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie, candidateCookie } from './helpers';

/** Candidates rate the test (src/lib/rating.ts). */
const rate = (body: unknown) => req('/api/rating', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Rating the test', () => {
  beforeEach(async () => { await migrate(); await seedQuestions(); });

  it('a candidate rates once after submitting; staff see the average and comments', async () => {
    await seedCandidate('r1', 'r1@x.com', 'part2_ready', 'NIT Surat');
    const cookie = (await candidateCookie('r1@x.com')).cookie;
    const start = await (await req('/api/candidate/part1/start', { method: 'POST', headers: { Cookie: cookie } })).json<any>();
    expect(start.rateToken).toBeTruthy();
    expect((await rate({ t: start.rateToken, stars: 4 })).status).toBe(409); // not submitted yet
    await req('/api/candidate/part1/submit', { method: 'POST', headers: { Cookie: cookie } });
    expect((await rate({ t: start.rateToken, stars: 0 })).status).toBe(400);
    expect((await rate({ t: start.rateToken.slice(0, -2) + 'xx', stars: 4 })).status).toBe(404);
    expect((await rate({ t: start.rateToken, stars: 2, comment: 'first' })).status).toBe(200);
    expect((await rate({ t: start.rateToken, stars: 4, comment: '  The SQL table was unclear.  ' })).status).toBe(200); // replaces
    const r = await (await req('/api/admin/ratings', { headers: { Cookie: await panelCookie() } })).json<any>();
    expect(r).toMatchObject({ count: 1, average: 4, byStars: [0, 0, 0, 1, 0] });
    expect(r.recent[0]).toMatchObject({ stars: 4, comment: 'The SQL table was unclear.', name: 'Test User', college: 'NIT Surat' });
    // Deleting the candidate removes the rating.
    const mgr = await adminCookie();
    expect((await req('/api/admin/candidates/r1', { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM candidate_ratings').first<any>()).toMatchObject({ n: 0 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM attempts').first<any>()).toMatchObject({ n: 0 });
  });
});
