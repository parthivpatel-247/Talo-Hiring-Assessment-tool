import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { migrate, adminCookie, applySql } from './helpers';
import { resetEnsureCache } from '../src/lib/db';

/**
 * Access roles across teams (src/lib/staff.ts, src/lib/auth.ts, src/routes/admin.ts):
 * owners see every team; a manager sees only their own team's people and chips; an
 * interviewer can look but not change or export.
 */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const W = () => env.DB_WRITERS as D1Database;
// Several password sign-ins (PBKDF2) per test: give them room when the whole suite runs at once.
vi.setConfig({ testTimeout: 40_000 });

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const jpost = (body: unknown = {}, cookie = '') => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const get = (cookie: string) => ({ headers: { Cookie: cookie } });
const adminOf = (res: Response) => {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  const all = h.getSetCookie ? h.getSetCookie() : (res.headers.get('Set-Cookie') || '').split(/,(?=\s*\w+=)/);
  return (all.find((c) => c.startsWith('chs_admin=') && !c.startsWith('chs_admin=;')) || '').split(';')[0];
};
async function login(email: string, password: string) { return adminOf(await call('/api/admin/login', jpost({ email, password }))); }
async function config(cookie: string) { return (await call('/api/admin/config', get(cookie))).json<any>(); }
async function switchTeam(cookie: string, team: string) { return call('/api/admin/team', jpost({ team }, cookie)); }
async function add(cookie: string, email: string, role: string, password = 'a-long-password-1') {
  const r = await call('/api/admin/members', jpost({ name: email.split('@')[0], email, password, role }, cookie));
  expect(r.status).toBe(200);
}
async function members(cookie: string) { return (await (await call('/api/admin/members', get(cookie))).json<any>()).members as any[]; }
const idOf = async (email: string) => (await env.DB.prepare('SELECT id FROM admin_users WHERE email = ?').bind(email).first<{ id: string }>())!.id;

beforeEach(async () => {
  await migrate();
  for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], W());
});

/** The main manager (owner) puts `lead` in Support as manager and `wri` in both teams. */
async function setup() {
  const owner = await adminCookie();
  await add(owner, 'lead@x.com', 'manager', 'lead-pass-1234');
  await add(owner, 'both@x.com', 'member');
  await switchTeam(owner, 'writers');
  await add(owner, 'both@x.com', 'manager');
  await add(owner, 'wonly@x.com', 'member');
  await switchTeam(owner, 'support');
  return { owner, lead: await login('lead@x.com', 'lead-pass-1234') };
}

describe('A manager sees only their own team', () => {
  it('no chips, people or switching for a team they are not in', async () => {
    const { owner, lead } = await setup();
    const c = await config(lead);
    expect(c).toMatchObject({ owner: false, teamRole: 'manager', teamId: 'support' });
    expect(c.teams.map((t: any) => t.id)).toEqual(['support']);
    expect((await switchTeam(lead, 'writers')).status).toBe(403);
    const list = await members(lead);
    expect(list.map((m) => m.email).sort()).toEqual(['admin@test.local', 'both@x.com', 'lead@x.com']);
    // Someone also in Writers shows only their Support role to a Support-only manager.
    expect(list.find((m) => m.email === 'both@x.com').teams).toBe('support:member');
    // The owner sees both.
    const all = await members(owner);
    expect(String(all.find((m) => m.email === 'both@x.com').teams).split(',').sort()).toEqual(['support:member', 'writers:manager']);
    expect(all.find((m) => m.email === 'admin@test.local').owner).toBe(1);
    expect(all.find((m) => m.email === 'lead@x.com').owner).toBe(0);
  });

  it('a manager cannot change an account that is also in a team they do not run', async () => {
    const { lead } = await setup();
    const both = await idOf('both@x.com');
    expect((await call(`/api/admin/members/${both}`, jpost({ active: false }, lead))).status).toBe(403);
    // But can take them out of Support.
    expect((await call(`/api/admin/members/${both}`, { method: 'DELETE', headers: { Cookie: lead } })).status).toBe(200);
  });
});

describe('Owners', () => {
  it('see and switch to every team, even one they are not a member of', async () => {
    const { owner, lead } = await setup();
    const leadId = await idOf('lead@x.com');
    // Only an owner gives owner rights.
    expect((await call(`/api/admin/members/${leadId}`, jpost({ owner: true }, lead))).status).toBe(403);
    expect((await call(`/api/admin/members/${leadId}`, jpost({ owner: true }, owner))).status).toBe(200);
    const c = await config(lead);
    expect(c.owner).toBe(true);
    expect(c.teams.map((t: any) => t.id)).toEqual(['support', 'writers']);
    expect((await switchTeam(lead, 'writers')).status).toBe(200);
    expect((await members(lead)).map((m) => m.email).sort()).toEqual(['admin@test.local', 'both@x.com', 'wonly@x.com']);
    expect(await env.DB.prepare("SELECT 1 FROM admin_audit WHERE action = 'owner_change'").first()).not.toBeNull();
  });

  it("an owner's account is protected from managers, and the main owner stays an owner", async () => {
    const { owner } = await setup();
    await add(owner, 'boss@x.com', 'manager', 'boss-pass-1234');
    const boss = await login('boss@x.com', 'boss-pass-1234');
    const adminId = await idOf('admin@test.local');
    expect((await call(`/api/admin/members/${adminId}`, jpost({ active: false }, boss))).status).toBe(403);
    expect((await call(`/api/admin/members/${adminId}`, jpost({ password: 'another-pass-123' }, boss))).status).toBe(403);
    expect((await call(`/api/admin/members/${adminId}/reset-link`, jpost({}, boss))).status).toBeGreaterThanOrEqual(400);
    // The main manager email can't lose owner rights, and nobody removes their own.
    const bossId = await idOf('boss@x.com');
    await call(`/api/admin/members/${bossId}`, jpost({ owner: true }, owner));
    const boss2 = await login('boss@x.com', 'boss-pass-1234');
    expect((await call(`/api/admin/members/${adminId}`, jpost({ owner: false }, boss2))).status).toBe(400);
    expect((await call(`/api/admin/members/${bossId}`, jpost({ owner: false }, boss2))).status).toBe(400);
    expect((await call(`/api/admin/members/${bossId}`, jpost({ owner: false }, owner))).status).toBe(200);
    expect((await config(await login('boss@x.com', 'boss-pass-1234'))).owner).toBe(false);
  });
});

describe('Interviewers', () => {
  it('see the team, but change nothing and export nothing', async () => {
    const { owner } = await setup();
    await add(owner, 'int@x.com', 'interviewer', 'int-pass-12345');
    const iv = await login('int@x.com', 'int-pass-12345');
    const c = await config(iv);
    expect(c).toMatchObject({ role: 'member', teamRole: 'interviewer', owner: false });
    expect(c.teams).toEqual([{ id: 'support', name: 'Support hiring', role: 'member', teamRole: 'interviewer' }]);
    expect((await call('/api/admin/candidates', get(iv))).status).toBe(200);
    expect((await call('/api/admin/export.csv', get(iv))).status).toBe(403);
    expect((await call('/api/admin/candidates/c1/shortlist', jpost({}, iv))).status).toBe(403);
    expect((await call('/api/admin/members', get(iv))).status).toBe(403);
    const row = (await members(owner)).find((m) => m.email === 'int@x.com');
    expect(row.role).toBe('interviewer');
    // A role change in the row menu.
    expect((await call(`/api/admin/members/${row.id}`, jpost({ role: 'member' }, owner))).status).toBe(200);
    expect((await config(iv)).teamRole).toBe('member');
  });

  it('can be invited, and join with a password as an interviewer', async () => {
    const { owner } = await setup();
    const inv = await (await call('/api/admin/invites', jpost({ email: 'new.int@x.com', role: 'interviewer' }, owner))).json<any>();
    expect(inv.invite.role).toBe('interviewer');
    const token = String(inv.link).split('#invite=')[1];
    const res = await call('/api/admin/auth/invite/accept', jpost({ token, name: 'New Int', password: 'new-int-pass-1' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ role: 'member', teamRole: 'interviewer' });
    expect((await config(adminOf(res))).teamRole).toBe('interviewer');
    expect((await env.DB.prepare("SELECT role FROM admin_users WHERE email = 'new.int@x.com'").first<any>()).role).toBe('member');
  });
});

describe('Tables from the first release', () => {
  it('team_members and admin_invites with role CHECKs are rebuilt once, keeping every row', async () => {
    await env.DB.prepare('DROP TABLE IF EXISTS team_members').run();
    await env.DB.prepare(`CREATE TABLE team_members (user_id TEXT NOT NULL, team TEXT NOT NULL CHECK (team IN ('support','writers')),
      role TEXT NOT NULL CHECK (role IN ('manager','member')), added_at TEXT NOT NULL, PRIMARY KEY (user_id, team))`).run();
    await env.DB.prepare(`CREATE TABLE admin_invites (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, email TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('manager','member')), invited_by TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
      used_at TEXT, used_by TEXT, revoked_at TEXT, emailed INTEGER NOT NULL DEFAULT 0, team TEXT NOT NULL DEFAULT 'support')`).run();
    await env.DB.prepare("INSERT INTO admin_invites (id, token_hash, email, role, created_at, expires_at) VALUES ('inv_old', 'h', 'old@x.com', 'member', '2026-01-01', '2099-01-01')").run();
    resetEnsureCache();
    const owner = await adminCookie();
    await add(owner, 'int2@x.com', 'interviewer');
    expect((await env.DB.prepare("SELECT tm.role AS role FROM team_members tm JOIN admin_users u ON u.id = tm.user_id WHERE u.email = 'int2@x.com'").first<any>()).role).toBe('interviewer');
    expect((await call('/api/admin/invites', jpost({ email: 'i3@x.com', role: 'interviewer' }, owner))).status).toBe(200);
    expect((await env.DB.prepare("SELECT kind, team FROM admin_invites WHERE id = 'inv_old'").first<any>())).toEqual({ kind: 'invite', team: 'support' });
    for (const t of ['team_members', 'admin_invites']) {
      const def = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(t).first<any>();
      expect(def.sql).not.toMatch(/CHECK/i);
    }
  });
});
