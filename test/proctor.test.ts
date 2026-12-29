import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie, candidateCookie } from './helpers';
import { estimateRemaining } from '../src/routes/admin-proctor';

/** Test room (src/routes/admin-proctor.ts). */
const post = (cookie: string, body: unknown): RequestInit => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Test room', () => {
  let mgr = '';
  beforeEach(async () => { await migrate(); await seedQuestions(); mgr = await adminCookie(); });

  async function start(id: string) {
    await seedCandidate(id, `${id}@x.com`, 'part2_ready', 'IIT Test');
    const cookie = (await candidateCookie(`${id}@x.com`)).cookie;
    const s = await (await req('/api/candidate/part1/start', { method: 'POST', headers: { Cookie: cookie } })).json<any>();
    return { cookie, qid: s.questions[0].id as string, seconds: s.durationSeconds as number };
  }

  it('lists who is in the test, with time left, progress and connection state', async () => {
    const a = await start('ra');
    await start('rb');
    await seedCandidate('rw', 'rw@x.com', 'part2_ready'); // not started
    await req('/api/candidate/part1/answer', post(a.cookie, { questionId: a.qid, answerText: 'SELECT 1' }));
    // rb's page stopped checking in 2 minutes ago: shown as connection lost, clock paused.
    await env.DB.prepare('UPDATE attempts SET part1_last_heartbeat_at = ? WHERE candidate_id = ?').bind(new Date(Date.now() - 120_000).toISOString(), 'rb').run();

    const r = await (await req('/api/admin/proctor', { headers: { Cookie: await panelCookie() } })).json<any>();
    expect(r.counts).toMatchObject({ inTest: 2, online: 1, offline: 1, waiting: 1 });
    const ra = r.rows.find((x: any) => x.id === 'ra'), rb = r.rows.find((x: any) => x.id === 'rb');
    expect(ra).toMatchObject({ part: 1, online: true, answered: 1, college: 'IIT Test', leftTest: 0, pastes: 0 });
    expect(ra.questions).toBeGreaterThan(1);
    expect(ra.secondsLeft).toBeGreaterThan(a.seconds - 30);
    expect(rb.online).toBe(false);
    expect(rb.lastSeenSecondsAgo).toBeGreaterThanOrEqual(119);

    // Once submitted, they leave the room and count as finished.
    await req('/api/candidate/part1/submit', { method: 'POST', headers: { Cookie: a.cookie } });
    const r2 = await (await req('/api/admin/proctor', { headers: { Cookie: mgr } })).json<any>();
    expect(r2.rows.map((x: any) => x.id)).toEqual(['rb']);
    expect(r2.counts.finished).toBe(1);
  });

  it('managers give more time to one candidate or everyone; the clock and hard end time move', async () => {
    const a = await start('ta');
    await start('tb');
    const before = await env.DB.prepare('SELECT part1_remaining_seconds AS r, part1_deadline_at AS d FROM attempts WHERE candidate_id = ?').bind('ta').first<any>();

    expect((await req('/api/admin/candidates/ta/add-time', post(await panelCookie(), { minutes: 5 }))).status).toBe(403);
    expect((await req('/api/admin/candidates/ta/add-time', post(mgr, { minutes: 0 }))).status).toBe(400);
    expect((await req('/api/admin/candidates/ta/add-time', post(mgr, { minutes: 61 }))).status).toBe(400);
    expect(await (await req('/api/admin/candidates/ta/add-time', post(mgr, { minutes: 10 }))).json()).toMatchObject({ ok: true, part: 1 });
    const after = await env.DB.prepare('SELECT part1_remaining_seconds AS r, part1_deadline_at AS d FROM attempts WHERE candidate_id = ?').bind('ta').first<any>();
    expect(after.r - before.r).toBe(600);
    expect(Date.parse(after.d) - Date.parse(before.d)).toBe(600_000);
    expect(after.d).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    // The candidate's next heartbeat shows the extra time.
    const hb = await (await req('/api/candidate/part1/heartbeat', { method: 'POST', headers: { Cookie: a.cookie } })).json<any>();
    expect(hb.remainingSeconds).toBeGreaterThan(a.seconds + 500);

    expect(await (await req('/api/admin/add-time-all', post(mgr, { minutes: 5 }))).json()).toMatchObject({ ok: true, count: 2 });
    const tb = await env.DB.prepare('SELECT part1_remaining_seconds AS r FROM attempts WHERE candidate_id = ?').bind('tb').first<any>();
    expect(tb.r).toBeGreaterThanOrEqual(a.seconds + 300 - 5);

    // Not in the test: refused, with a pointer to Resume.
    await req('/api/candidate/part1/submit', { method: 'POST', headers: { Cookie: a.cookie } });
    const res = await req('/api/admin/candidates/ta/add-time', post(mgr, { minutes: 5 }));
    expect(res.status).toBe(409);
    expect((await res.json<any>()).error).toMatch(/Resume/);
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'add_time'").first<any>();
    expect(audit.n).toBe(2);
  });

  it('estimates the clock like the candidate page: counting while online, paused while offline, never past the end time', () => {
    const now = Date.parse('2026-12-29T10:00:00.000Z');
    const at = (s: number) => new Date(now - s * 1000).toISOString();
    expect(estimateRemaining({ remaining: 600, lastBeat: at(8), deadline: null }, now, 30)).toEqual({ left: 592, ago: 8, online: true });
    expect(estimateRemaining({ remaining: 600, lastBeat: at(300), deadline: null }, now, 30)).toEqual({ left: 600, ago: 300, online: false });
    expect(estimateRemaining({ remaining: 600, lastBeat: at(5), deadline: new Date(now + 120_000).toISOString() }, now, 30).left).toBe(120);
  });
});
