import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { migrate, adminCookie, panelCookie, applySql } from './helpers';

/**
 * Live interviews, phase 3 (src/routes/live-test.ts, src/routes/admin-live-tests.ts):
 * issuing a test, the candidate taking it on the link, and the interviewer's controls.
 */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
vi.setConfig({ testTimeout: 40_000 });

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const send = (method: string, body: unknown, cookie = '') => ({ method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const get = (cookie: string) => ({ headers: { Cookie: cookie } });
const adminOf = (res: Response) => {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  const all = h.getSetCookie ? h.getSetCookie() : (res.headers.get('Set-Cookie') || '').split(/,(?=\s*\w+=)/);
  return (all.find((c) => c.startsWith('chs_admin=') && !c.startsWith('chs_admin=;')) || '').split(';')[0];
};
const login = async (email: string, password: string) => adminOf(await call('/api/admin/login', send('POST', { email, password })));
const idOf = async (email: string) => (await env.DB.prepare('SELECT id FROM admin_users WHERE email = ?').bind(email).first<{ id: string }>())!.id;

const TEMPLATE = {
  slug: 'senior-cxe', role: 'Customer Experience Engineer', level: 'senior', title: 'Senior CXE', duration_minutes: 30, difficulty: ['moderate', 'tough'],
  blueprint: [{ categories: ['incident', 'database'] }, { categories: ['connectivity'], weight: 2 }, { categories: ['escalation'] }], profile: 'Senior CXE.',
};
const rubric = [{ id: 'evidence', label: 'Reads the evidence correctly' }, { id: 'radius', label: 'Establishes blast radius first' }, { label: 'First customer update is accurate' }];
const mkCase = (slug: string, category: string, extra: Record<string, unknown> = {}) => ({
  slug, level: 'senior', category, difficulty: 'moderate', tags: ['postgres'], title: `Case ${slug} about ${category}`, time_hint_min: 10,
  body: 'A customer source stopped syncing at 02:10 UTC. Nothing shipped on our side in 72 hours.',
  exhibits: [{ label: 'Exhibit A', caption: 'connector.log', kind: 'log', content: '02:10 WARN connect ETIMEDOUT' }],
  ask: 'Write your approach and your first update to the customer.', rubric,
  strong: 'SECRET-STRONG ranks reachability first.', red_flags: 'SECRET-RED restarts the connector first.', ...extra,
});
const CASES = [
  mkCase('inc-1', 'incident'), mkCase('inc-2', 'incident'), mkCase('db-1', 'database'),
  mkCase('conn-1', 'connectivity'), mkCase('conn-2', 'connectivity'), mkCase('conn-3', 'connectivity'),
  mkCase('esc-1', 'escalation'), mkCase('esc-2', 'escalation'),
];

let mgr = '';
beforeEach(async () => {
  await migrate();
  for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], env.DB_WRITERS as D1Database);
  mgr = await adminCookie();
  expect((await call('/api/admin/live/import', send('POST', { templates: [TEMPLATE], cases: CASES }, mgr))).status).toBe(200);
});

async function addCand(name: string, extra: Record<string, unknown> = {}) {
  const r = await call('/api/admin/live/candidates', send('POST', { name, role: 'senior-cxe', ...extra }, mgr));
  expect(r.status).toBe(201);
  return (await r.json<{ id: string }>()).id;
}
async function issue(candId: string, cookie = mgr) {
  const r = await call(`/api/admin/live/candidates/${candId}/tests`, send('POST', {}, cookie));
  expect(r.status).toBe(201);
  const b = await r.json<any>();
  return { ...b, token: String(b.link).split('#')[1] as string };
}
const cand = (token: string, sub = '', init: RequestInit = {}) => call(`/api/live/${token}${sub}`, init);
const save = (token: string, position: number, text: string) => cand(token, '/answer', send('PUT', { position, text }));

describe('Issuing a test', () => {
  it('draws one case per slot, makes a link, and allows one open test at a time', async () => {
    const id = await addCand('Asha Rao');
    const t = await issue(id);
    expect(t.link).toMatch(/^https:\/\/test\.local\/live\/#[A-Za-z0-9_-]{43}$/);
    expect(t.reference).toMatch(/^LT-[A-Z2-9]{6}$/);
    expect(t.cases.map((c: any) => c.category)).toEqual([expect.stringMatching(/incident|database/), 'connectivity', 'escalation']);
    const again = await call(`/api/admin/live/candidates/${id}/tests`, send('POST', {}, mgr));
    expect(again.status).toBe(409);
    expect((await again.json<any>()).error).toMatch(/already has an open test/);
    const list = await (await call('/api/admin/live/candidates', get(mgr))).json<any>();
    expect(list.candidates[0]).toMatchObject({ test_status: 'issued', test_reference: t.reference });
    expect((await env.DB.prepare("SELECT SUM(used_count) AS n FROM live_cases").first('n'))).toBe(3);
  });

  it('never shows a candidate a case they have already seen', async () => {
    const id = await addCand('Ben Ode');
    const first = await issue(id);
    await cand(first.token, '/start', send('POST', {}));
    await cand(first.token, '/submit', send('POST', {}));
    const second = await issue(id);
    const firstIds = new Set(first.cases.map((c: any) => c.title));
    expect(second.cases.every((c: any) => !firstIds.has(c.title))).toBe(true);
    await cand(second.token, '/start', send('POST', {}));
    await cand(second.token, '/submit', send('POST', {}));
    // Escalation has only 2 cases: a third test can't fill that slot.
    const third = await call(`/api/admin/live/candidates/${id}/tests`, send('POST', {}, mgr));
    expect(third.status).toBe(409);
    expect((await third.json<any>()).error).toMatch(/already seen every active case/);
  });
});

describe('The candidate takes the test', () => {
  it('sees no cases before Begin and never the rubric, strong response or red flags; saves, logs and hands in', async () => {
    const id = await addCand('Chen Li');
    const t = await issue(id);
    const before = await (await cand(t.token)).json<any>();
    expect(before).toMatchObject({ status: 'issued', candidate_name: 'Chen Li', role: 'Senior CXE', duration_sec: 1800, case_count: 3, cases: [] });

    const started = await (await cand(t.token, '/start', send('POST', {}))).json<any>();
    expect(started.status).toBe('started');
    expect(started.cases).toHaveLength(3);
    expect(started.deadline - started.started_at).toBe(1_800_000);
    const raw = JSON.stringify(started);
    expect(raw).not.toMatch(/SECRET-STRONG|SECRET-RED|rubric|Reads the evidence|strong_md|red_flags/);

    expect((await save(t.token, 1, 'Check reachability first.')).status).toBe(200);
    expect((await save(t.token, 1, 'Check reachability first, then blast radius.')).status).toBe(200);
    expect((await save(t.token, 9, 'x')).status).toBe(400);
    expect((await save(t.token, 2, 'x'.repeat(20_001))).status).toBe(413);
    expect((await cand(t.token, '/event', send('POST', { type: 'paste_blocked', meta: { chars: 512, position: 1, evil: { a: 1 }, BAD: 'x' } }))).status).toBe(200);
    expect((await cand(t.token, '/event', send('POST', { type: 'submit' }))).status).toBe(400); // the server writes those
    await cand(t.token, '/event', send('POST', { type: 'blur', meta: { position: 1 } }));

    const reload = await (await cand(t.token)).json<any>();
    expect(reload.answers).toEqual([expect.objectContaining({ position: 1, text: 'Check reachability first, then blast radius.' })]);

    const done = await (await cand(t.token, '/submit', send('POST', {}))).json<any>();
    expect(done).toMatchObject({ status: 'submitted', submit_reason: 'candidate', cases: [], answers: [] });
    expect(done.recap[0]).toMatchObject({ position: 1, words: 6 });
    expect((await save(t.token, 1, 'late')).status).toBe(409);

    const full = await (await call(`/api/admin/live/tests/${t.id}`, get(mgr))).json<any>();
    expect(full.cases[0].strong_md).toContain('SECRET-STRONG'); // the interviewer has it all
    expect(full.answers[0].word_count).toBe(6);
    const types = full.events.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['issued', 'opened', 'started', 'paste_blocked', 'blur', 'submit']));
    expect(full.events.find((e: any) => e.type === 'paste_blocked').meta).toEqual({ chars: 512, position: 1 });
    expect(full.snapshots.length).toBeGreaterThanOrEqual(2); // first save, and on hand-in
  });

  it('closes itself when time runs out, and an unused link expires', async () => {
    const id = await addCand('Dee Fay');
    const t = await issue(id);
    await cand(t.token, '/start', send('POST', {}));
    await save(t.token, 1, 'Some words here.');
    await env.DB.prepare('UPDATE live_tests SET started_at = started_at - 1900000 WHERE id = ?').bind(t.id).run();
    expect((await save(t.token, 1, 'more')).status).toBe(409);
    const s = await (await cand(t.token)).json<any>();
    expect(s).toMatchObject({ status: 'submitted', submit_reason: 'timeout' });

    const id2 = await addCand('Eve Gal');
    const t2 = await issue(id2);
    await env.DB.prepare('UPDATE live_tests SET link_expires_at = 1 WHERE id = ?').bind(t2.id).run();
    expect((await (await cand(t2.token)).json<any>()).status).toBe('expired');
    expect((await (await cand(t2.token, '/start', send('POST', {}))).json<any>()).status).toBe('expired');
    // A fresh link for a test never started; the old one stops working.
    const re = await (await call(`/api/admin/live/tests/${t2.id}/reissue`, send('POST', {}, mgr))).json<any>();
    const fresh = String(re.link).split('#')[1];
    expect(fresh).not.toBe(t2.token);
    expect((await cand(t2.token)).status).toBe(404);
    expect((await (await cand(fresh)).json<any>()).status).toBe('issued');
    expect((await cand('not-a-token')).status).toBe(404);
  });
});

describe("The interviewer's controls", () => {
  it('watch, add time (30 minutes at most), swap only an untouched case, close and revoke', async () => {
    const id = await addCand('Faye Ho');
    const t = await issue(id);
    // Before the start any case can be swapped.
    const opts = await (await call(`/api/admin/live/tests/${t.id}/options?position=2`, get(mgr))).json<any>();
    expect(opts.same_slot.every((q: any) => q.category === 'connectivity')).toBe(true);
    expect(opts.same_slot).toHaveLength(2); // 3 connectivity cases, one in the test
    const sw = await call(`/api/admin/live/tests/${t.id}/swap`, send('POST', { position: 2, case_id: opts.same_slot[0].id }, mgr));
    expect(sw.status).toBe(200);
    expect((await sw.json<any>()).title).toBe(opts.same_slot[0].title);

    await cand(t.token, '/start', send('POST', {}));
    await save(t.token, 1, 'Started on this one.');
    await cand(t.token, '/event', send('POST', { type: 'view', meta: { position: 1 } }));
    await cand(t.token, '/event', send('POST', { type: 'blur', meta: { position: 1 } }));
    const w = await (await call(`/api/admin/live/tests/${t.id}/watch`, get(mgr))).json<any>();
    expect(w).toMatchObject({ tab_switches: 1, blocked: 0, on_case: 1, away: true });
    expect(w.answers[0].text).toBe('Started on this one.');
    expect(w.test.link).toBeNull(); // the link isn't shown once started

    expect((await call(`/api/admin/live/tests/${t.id}/swap`, send('POST', { position: 1 }, mgr))).status).toBe(409); // written on
    const auto = await call(`/api/admin/live/tests/${t.id}/swap`, send('POST', { position: 3 }, mgr));
    expect(auto.status).toBe(200);
    const s = await (await cand(t.token)).json<any>();
    expect(s.cases[2].title).toBe((await auto.json<any>()).title);

    const before = s.deadline;
    expect((await call(`/api/admin/live/tests/${t.id}/extend`, send('POST', { minutes: 5 }, mgr))).status).toBe(200);
    expect((await (await cand(t.token)).json<any>()).deadline).toBe(before + 300_000);
    expect((await call(`/api/admin/live/tests/${t.id}/extend`, send('POST', { minutes: 26 }, mgr))).status).toBe(409);

    expect((await call(`/api/admin/live/tests/${t.id}/force-submit`, send('POST', {}, mgr))).status).toBe(200);
    expect((await (await cand(t.token)).json<any>())).toMatchObject({ status: 'submitted', submit_reason: 'interviewer' });
    expect((await call(`/api/admin/live/tests/${t.id}/revoke`, send('POST', {}, mgr))).status).toBe(409);

    const id2 = await addCand('Gil Ito');
    const t2 = await issue(id2);
    expect((await call(`/api/admin/live/tests/${t2.id}/revoke`, send('POST', {}, mgr))).status).toBe(200);
    expect((await (await cand(t2.token)).json<any>()).status).toBe('revoked');
    expect((await cand(t2.token, '/start', send('POST', {}))).status).toBe(200);
    expect((await (await cand(t2.token)).json<any>()).status).toBe('revoked');
  });

  it('the assigned interviewer runs the test; another interviewer and panel members cannot', async () => {
    const add = async (email: string) => {
      expect((await call('/api/admin/members', send('POST', { name: email.split('@')[0], email, password: 'iv-pass-12345', role: 'interviewer' }, mgr))).status).toBe(200);
      return idOf(email);
    };
    const ivId = await add('iv@x.com');
    await add('other@x.com');
    const id = await addCand('Hana Jo', { interviewer_id: ivId });
    const iv = await login('iv@x.com', 'iv-pass-12345');
    const other = await login('other@x.com', 'iv-pass-12345');
    const t = await issue(id, iv);
    expect((await call(`/api/admin/live/tests/${t.id}/watch`, get(iv))).status).toBe(200);
    expect((await call(`/api/admin/live/tests/${t.id}`, get(other))).status).toBe(404);
    expect((await call(`/api/admin/live/candidates/${id}/tests`, send('POST', {}, other))).status).toBe(404);
    expect((await call(`/api/admin/live/tests/${t.id}/revoke`, send('POST', {}, other))).status).toBe(404);
    const panel = await panelCookie();
    expect((await call(`/api/admin/live/tests/${t.id}`, get(panel))).status).toBe(403);
    expect((await call(`/api/admin/live/tests/${t.id}/revoke`, send('POST', {}, iv))).status).toBe(200);
  });

  it('removing a candidate removes their tests', async () => {
    const id = await addCand('Ivo Ka');
    const t = await issue(id);
    await cand(t.token, '/start', send('POST', {}));
    await save(t.token, 1, 'words');
    expect((await call(`/api/admin/live/candidates/${id}`, { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    for (const tbl of ['live_tests', 'live_test_cases', 'live_answers', 'live_answer_snapshots', 'live_events']) {
      expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).first('n')).toBe(0);
    }
    expect((await cand(t.token)).status).toBe(404);
  });
});
