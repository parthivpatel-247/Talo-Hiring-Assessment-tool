import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie, candidateCookie } from './helpers';
import { validateWindow, windowState, notOpenMessage, withExtra } from '../src/lib/schedule';

/** Scheduled test window and extra time (src/lib/schedule.ts). */
const send = (cookie: string, body: unknown, method = 'PUT'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const iso = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000).toISOString();

describe('Test schedule and extra time', () => {
  let mgr = '';
  beforeEach(async () => { await migrate(); await seedQuestions(); mgr = await adminCookie(); });

  async function tryStart(id: string) {
    const cookie = (await candidateCookie(`${id}@x.com`)).cookie;
    return req('/api/candidate/part1/start', { method: 'POST', headers: { Cookie: cookie } });
  }

  it('checks windows and words the message', () => {
    const now = Date.parse('2027-01-05T04:00:00.000Z');
    expect(validateWindow({ opensAt: '2027-01-05T05:00:00Z', closesAt: '2027-01-05T04:30:00Z' }, now).ok).toBe(false);
    expect(validateWindow({ opensAt: '2027-01-05T02:00:00Z', closesAt: '2027-01-05T03:00:00Z' }, now).ok).toBe(false); // already over
    expect(validateWindow({ opensAt: 'x', closesAt: '2027-01-05T06:00:00Z' }, now).ok).toBe(false);
    expect(validateWindow({ opensAt: '2027-01-05T04:30:00Z', closesAt: '2027-02-05T06:00:00Z' }, now).ok).toBe(false); // too long
    const v = validateWindow({ opensAt: '2027-01-05T04:30:00Z', closesAt: '2027-01-05T06:30:00Z' }, now);
    expect(v).toEqual({ ok: true, window: { opensAt: '2027-01-05T04:30:00.000Z', closesAt: '2027-01-05T06:30:00.000Z' } });
    if (!v.ok) return;
    expect(windowState(v.window, now)).toBe('before');
    expect(windowState(v.window, now + 3600_000)).toBe('open');
    expect(windowState(v.window, now + 3 * 3600_000)).toBe('after');
    expect(notOpenMessage(env, v.window, now)).toMatch(/opens at Tue, 5 Jan.*10:00 am/i);
    expect(notOpenMessage(env, v.window, now + 3 * 3600_000)).toMatch(/closed at/);
    expect(notOpenMessage(env, null, now)).toMatch(/has not opened yet/);
    expect(withExtra(3600, 25)).toBe(4500);
    expect(withExtra(3600, 0)).toBe(3600);
  });

  it('the schedule opens and closes starting; Open/Close by hand replaces it', async () => {
    await seedCandidate('s1', 's1@x.com'); await seedCandidate('s2', 's2@x.com'); await seedCandidate('s3', 's3@x.com');
    expect((await req('/api/admin/test-window', send(await panelCookie(), { opensAt: iso(60), closesAt: iso(120) }))).status).toBe(403);
    expect((await req('/api/admin/test-window', send(mgr, { opensAt: iso(60), closesAt: iso(30) }))).status).toBe(400);
    const w = await (await req('/api/admin/test-window', send(mgr, { opensAt: iso(60), closesAt: iso(120) }))).json<any>();
    expect(w).toMatchObject({ state: 'before', open: false });
    const cfg = await (await req('/api/admin/config', { headers: { Cookie: mgr } })).json<any>();
    expect(cfg).toMatchObject({ startOpen: false, testWindow: w.window });

    const before = await tryStart('s1');
    expect(before.status).toBe(409);
    expect((await before.json<any>()).error).toMatch(/opens at/);

    // Window running now: starting works.
    await req('/api/admin/test-window', send(mgr, { opensAt: iso(-5), closesAt: iso(60) }));
    expect((await tryStart('s1')).status).toBe(200);

    // Pressing Close by hand removes the schedule.
    await req('/api/admin/start-open', send(mgr, { open: false }, 'POST'));
    const after = await (await req('/api/admin/test-window', { headers: { Cookie: mgr } })).json<any>();
    expect(after).toMatchObject({ window: null, open: false });
    expect((await tryStart('s2')).status).toBe(409);

    // A window that has closed refuses new starts with its own message; Remove schedule goes back to the switch.
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('start_open_window', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify({ opensAt: iso(-120), closesAt: iso(-60) })).run();
    const late = await tryStart('s3');
    expect((await late.json<any>()).error).toMatch(/closed at/);
    await req('/api/admin/test-window', { method: 'DELETE', headers: { Cookie: mgr } });
    await req('/api/admin/start-open', send(mgr, { open: true }, 'POST'));
    expect((await tryStart('s3')).status).toBe(200);
  });

  it('extra time lengthens the clock and hard end time of parts started afterwards', async () => {
    await seedCandidate('x1', 'x1@x.com'); await seedCandidate('x2', 'x2@x.com');
    expect((await req('/api/admin/candidates/x1/extra-time', send(await panelCookie(), { pct: 25 }, 'POST'))).status).toBe(403);
    expect((await req('/api/admin/candidates/x1/extra-time', send(mgr, { pct: 150 }, 'POST'))).status).toBe(400);
    expect((await req('/api/admin/candidates/nobody/extra-time', send(mgr, { pct: 25 }, 'POST'))).status).toBe(404);
    expect(await (await req('/api/admin/candidates/x1/extra-time', send(mgr, { pct: 50 }, 'POST'))).json()).toMatchObject({ ok: true, pct: 50, running: false });

    const plain = await (await tryStart('x2')).json<any>();
    const extra = await (await tryStart('x1')).json<any>();
    expect(extra.durationSeconds).toBe(Math.round(plain.durationSeconds * 1.5));
    const rows = (await env.DB.prepare('SELECT candidate_id AS id, part1_remaining_seconds AS r, part1_deadline_at AS d, part1_started_at AS s FROM attempts ORDER BY candidate_id').all<any>()).results;
    const x1 = rows.find((r: any) => r.id === 'x1'), x2 = rows.find((r: any) => r.id === 'x2');
    expect(x1.r).toBe(Math.round(x2.r * 1.5));
    expect(Date.parse(x1.d) - Date.parse(x2.d)).toBeGreaterThan(x2.r * 500 - 5000);

    // Changing it mid-test doesn't touch the running clock, and says so.
    expect(await (await req('/api/admin/candidates/x1/extra-time', send(mgr, { pct: 0 }, 'POST'))).json()).toMatchObject({ pct: 0, running: true });
    expect((await env.DB.prepare('SELECT part1_remaining_seconds AS r FROM attempts WHERE candidate_id = ?').bind('x1').first<any>()).r).toBe(x1.r);
    const detail = await (await req('/api/admin/candidates/x1', { headers: { Cookie: mgr } })).json<any>();
    expect(detail.candidate.extra_time_pct ?? null).toBeNull();
    // The Test room shows it.
    await req('/api/admin/candidates/x2/extra-time', send(mgr, { pct: 25 }, 'POST'));
    const room = await (await req('/api/admin/proctor', { headers: { Cookie: mgr } })).json<any>();
    expect(room.rows.find((r: any) => r.id === 'x2').extraPct).toBe(25);
  });
});
