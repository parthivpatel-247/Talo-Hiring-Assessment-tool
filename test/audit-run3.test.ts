import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { migrate, applySql, req, adminCookie, seedQuestions, seedCandidate } from './helpers';
import { ensureLiveSchema } from '../src/lib/live';
import { resetEnsureCache } from '../src/lib/db';
import { handleTwoStepAdmin, ensureTwoStep } from '../src/lib/twostep';
import { ensureTeams, setMembership } from '../src/lib/staff';
import { PAD_LINK_MS } from '../src/lib/pad';
import { ensureSigninSchema } from '../src/lib/signin';
import { SIGNUPS_PER_NETWORK_DAY } from '../src/lib/ratelimit';

/** Security audit run 3 (docs/SECURITY-AUDIT-3.md): one test per fix. */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
async function call(url: string, init: RequestInit = {}, e: any = env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url.startsWith('http') ? url : 'https://test.local' + url, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const j = (method: string, body: unknown, headers: Record<string, string> = {}): RequestInit => ({ method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('Security audit run 3', () => {
  beforeEach(async () => { await migrate(); resetEnsureCache(); });

  it('F1: a team manager resets two-step sign-in only for people in their own team', async () => {
    await ensureSigninSchema(env as any); await ensureTeams(env as any); await ensureTwoStep(env as any);
    await env.DB.prepare("INSERT INTO admin_users (id, username, email, pass_salt, pass_hash, role, active) VALUES ('u-sup', 'Sam', 'sam@x.com', 's', 'h', 'manager', 1)").run();
    await setMembership(env as any, 'u-sup', 'support', 'manager');
    await env.DB.prepare("INSERT INTO admin_totp (user_id, secret, enabled_at, last_step) VALUES ('u-sup', 'x', '2026-01-01', 0)").run();
    const reset = (team: 'support' | 'writers') => handleTwoStepAdmin(
      new Request('https://test.local/api/admin/users/u-sup/2step/reset', { method: 'POST' }), env as any, '/api/admin/users/u-sup/2step/reset',
      { role: 'manager', userId: 'u-other', team, teamRole: 'manager', owner: false }, async () => 'Wendy', async () => {});
    expect((await reset('writers'))!.status).toBe(404);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_totp WHERE user_id = 'u-sup'").first('n')).toBe(1);
    expect((await reset('support'))!.status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_totp WHERE user_id = 'u-sup'").first('n')).toBe(0);
  });

  it('F2: the booking page never shows a staff email', async () => {
    await seedQuestions(); await seedCandidate('b1', 'b1@x.com', 'shortlisted');
    const mgr = await adminCookie();
    const at = new Date(Date.now() + 86400_000).toISOString();
    await req('/api/admin/slots', j('POST', { startsAt: at, minutes: 30, interviewer: 'priya@hevodata.com' }, { Cookie: mgr }));
    await req('/api/admin/slots', j('POST', { startsAt: new Date(Date.now() + 2 * 86400_000).toISOString(), minutes: 30, interviewer: 'Priya' }, { Cookie: mgr }));
    const t = (await (await req('/api/admin/candidates/b1/booking-link', j('POST', {}, { Cookie: mgr }))).json<any>()).link.split('#t=')[1];
    const v = await (await req(`/api/booking?t=${encodeURIComponent(t)}`)).json<any>();
    expect(v.free.map((s: any) => s.interviewer)).toEqual([null, 'Priya']);
    expect(JSON.stringify(v)).not.toContain('@hevodata.com');
  });

  it('F3: a pad link stops working after a day, and output can’t be posted to a closed pad', async () => {
    for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], env.DB_WRITERS as D1Database);
    resetEnsureCache();
    await ensureLiveSchema(env as any);
    await env.DB.prepare("INSERT INTO live_candidates (id, name, email, template_slug, level, focus_note, status, created_by, created_at, updated_at) VALUES ('lc1', 'Ravi K', 'ravi@x.com', 'senior-cxe', 'senior', '', 'active', 'm', 1, 1)").run();
    const mgr = await adminCookie();
    const made = await (await call('/api/admin/live/pads', j('POST', { candidateId: 'lc1' }, { Cookie: mgr }))).json<any>();
    const cand = { 'X-Pad-Token': made.link.split('#')[1] };
    expect((await call('/api/pad/state', { headers: cand })).status).toBe(200);
    await call(`/api/admin/live/pads/${made.id}/close`, j('POST', {}, { Cookie: mgr }));
    expect((await call('/api/pad/output', j('POST', { output: 'x' }, cand))).status).toBe(409);
    await env.DB.prepare('UPDATE live_pads SET closed_at = NULL, created_at = ? WHERE id = ?').bind(Date.now() - PAD_LINK_MS - 1000, made.id).run();
    expect((await call('/api/pad/state', { headers: cand })).status).toBe(410);
  });

  it('F4: one network can send only a few workspace sign-up requests a day', async () => {
    const on = { ...env, WORKSPACES_ENABLED: 'true', WORKSPACE_BASE_DOMAIN: 'talo.test' } as any;
    const ask = (i: number, ip = '203.0.113.9') => call('https://talo.test/api/signup', { ...j('POST', { company: `Co ${i}`, name: 'N', email: `n${i}@co${i}.com` }), headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip } }, on);
    for (let i = 0; i < SIGNUPS_PER_NETWORK_DAY; i++) expect((await ask(i)).status).toBe(200);
    expect((await ask(99)).status).toBe(429);
    expect((await ask(100, '198.51.100.7')).status).toBe(200); // another network
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM workspace_requests').first('n')).toBe(SIGNUPS_PER_NETWORK_DAY + 1);
  });
});
