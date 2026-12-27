import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { purgeExpiredLive } from '../src/lib/live-retention';
import { migrate, adminCookie, panelCookie, applySql } from './helpers';

/** Live-interview retention (src/lib/live-retention.ts): 180 days after the last activity. */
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


const DAY = 86400000;
const count = async (t: string) => Number(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first('n'));
/** Moves every timestamp about a candidate back by `days`, as if that long had passed. */
async function age(id: string, days: number) {
  const ms = days * DAY;
  await env.DB.batch([
    env.DB.prepare("UPDATE live_candidates SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, ?), created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, ?), decided_at = decided_at - ? WHERE id = ?").bind(`-${days} days`, `-${days} days`, ms, id),
    env.DB.prepare('UPDATE live_tests SET created_at = created_at - ?, started_at = started_at - ?, submitted_at = submitted_at - ? WHERE candidate_id = ?').bind(ms, ms, ms, id),
    env.DB.prepare('UPDATE live_marks SET updated_at = updated_at - ? WHERE test_id IN (SELECT id FROM live_tests WHERE candidate_id = ?)').bind(ms, id),
  ]);
}
async function cron() {
  const ctx = createExecutionContext();
  await worker.scheduled!({} as ScheduledController, env, ctx);
  await waitOnExecutionContext(ctx);
}

describe('Live-interview retention', () => {
  it('deletes a candidate and everything about them 180 days after the last activity, and logs it', async () => {
    const old = await addCand('Old Case');
    const fresh = await addCand('Fresh Case');
    const t = await issue(old);
    await cand(t.token, '/start', send('POST', {}));
    await save(t.token, 1, 'my answer words');
    await env.DB.prepare("INSERT INTO live_ai_runs (kind, candidate_id, model, prompt_chars, output_json, run_by, at) VALUES ('probes', ?, 'm', 1, '{}', 'x', '2026-01-01')").bind(old).run();
    await age(old, 181);
    await age(fresh, 179);
    await cron();
    const left = (await env.DB.prepare('SELECT id FROM live_candidates').all<{ id: string }>()).results!.map((r) => r.id);
    expect(left).toEqual([fresh]);
    for (const tbl of ['live_tests', 'live_test_cases', 'live_answers', 'live_answer_snapshots', 'live_events', 'live_ai_runs']) expect(await count(tbl)).toBe(0);
    expect(await env.DB.prepare("SELECT detail FROM admin_audit WHERE action = 'live_retention_purge'").first('detail')).toBe('1 live candidate(s) with no activity for 180 days deleted');
    expect((await cand(t.token)).status).toBe(404);
  });

  it('recent activity on an old candidate keeps them: a mark or a new test moves the date on', async () => {
    const id = await addCand('Busy Case');
    await age(id, 300);
    const t = await issue(id); // a test issued today
    expect(await purgeExpiredLive(env)).toBe(0);
    await age(id, 181);
    expect(await purgeExpiredLive(env)).toBe(1);
    expect(t.token).toBeTruthy();
  });

  it('a manager can keep a candidate; the page shows when they would go', async () => {
    const id = await addCand('Kept Case');
    let c = (await (await call(`/api/admin/live/candidates/${id}`, get(mgr))).json<any>()).candidate;
    expect(c.keep).toBe(false);
    expect(c.retention_days).toBe(180);
    expect(c.delete_after - Date.now()).toBeGreaterThan(179 * DAY);
    expect((await call(`/api/admin/live/candidates/${id}/keep`, send('POST', { keep: true }, mgr))).status).toBe(200);
    c = (await (await call(`/api/admin/live/candidates/${id}`, get(mgr))).json<any>()).candidate;
    expect(c.keep).toBe(true);
    expect(c.delete_after).toBeNull();
    await age(id, 400);
    expect(await purgeExpiredLive(env)).toBe(0);
    expect((await call(`/api/admin/live/candidates/${id}/keep`, send('POST', { keep: false }, mgr))).status).toBe(200);
    await age(id, 400); // the change above counts as activity
    expect(await purgeExpiredLive(env)).toBe(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'live_candidate_keep'").first('n')).toBe(2);
  });

  it('only a manager can keep; bad input is refused; LIVE_RETENTION_DAYS changes the period', async () => {
    const id = await addCand('Rules Case');
    const panel = await panelCookie();
    expect((await call(`/api/admin/live/candidates/${id}/keep`, send('POST', { keep: true }, panel))).status).toBe(403);
    expect((await call(`/api/admin/live/candidates/${id}/keep`, send('POST', { keep: 'yes' }, mgr))).status).toBe(400);
    await age(id, 40);
    expect(await purgeExpiredLive({ ...env, LIVE_RETENTION_DAYS: '60' } as any)).toBe(0);
    expect(await purgeExpiredLive({ ...env, LIVE_RETENTION_DAYS: '30' } as any)).toBe(1);
  });

  it('a site with no live interviews is left alone', async () => {
    await env.DB.exec('DROP TABLE IF EXISTS live_candidates');
    expect(await purgeExpiredLive(env)).toBe(0);
  });
});
