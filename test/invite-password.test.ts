import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, adminCookie, panelCookie } from './helpers';
import { sha256b64url } from '../src/lib/google';

/**
 * Joining with a password from an invite link, and password reset links
 * (src/routes/admin-auth.ts). Neither needs Google or an email provider.
 */
const jpost = (body: unknown = {}, cookie = '') => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const adminCookieOf = (res: Response) => {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  const all = h.getSetCookie ? h.getSetCookie() : (res.headers.get('Set-Cookie') || '').split(/,(?=\s*\w+=)/);
  const c = all.find((x) => x.startsWith('chs_admin=') && !x.startsWith('chs_admin=;'));
  return c ? c.split(';')[0] : null;
};
async function invite(mgr: string, email: string, role = 'member') {
  const r = await req('/api/admin/invites', jpost({ email, role }, mgr));
  const body = await r.json<any>();
  return { status: r.status, body, token: String(body.link || '').split('#invite=')[1] || '' };
}
async function login(email: string, password: string) {
  return req('/api/admin/login', jpost({ email, password }));
}
async function config(cookie: string | null) {
  if (!cookie) return null;
  const r = await req('/api/admin/config', { headers: { Cookie: cookie } });
  return r.status === 200 ? r.json<any>() : null;
}
async function addMember(mgr: string, email: string, role = 'member', password = 'a-long-password-1') {
  const r = await req('/api/admin/members', jpost({ name: email.split('@')[0], email, password, role }, mgr));
  expect(r.status).toBe(200);
  return (await env.DB.prepare('SELECT id FROM admin_users WHERE email = ?').bind(email).first<{ id: string }>())!.id;
}
async function resetLink(mgr: string, id: string) {
  const r = await req(`/api/admin/members/${id}/reset-link`, jpost({}, mgr));
  const body = await r.json<any>();
  return { status: r.status, body, token: String(body.link || '').split('#reset=')[1] || '' };
}

beforeEach(async () => { await migrate(); });

describe('Joining with a password from an invite', () => {
  it('a new person sets their name and password, joins in the invited role, and can sign in again', async () => {
    const mgr = await adminCookie();
    const inv = await invite(mgr, 'Priya@Corp.Example', 'manager');
    expect(inv.status).toBe(200);
    const look = await (await req('/api/admin/auth/invite/lookup', jpost({ token: inv.token }))).json<any>();
    expect(look).toMatchObject({ email: 'priya@corp.example', role: 'manager', team: 'support', account: 'none', google: false });

    const res = await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, name: '  Priya   Sharma ', password: 'priya-password-1' }));
    expect(res.status).toBe(200);
    const cookie = adminCookieOf(res);
    expect((await config(cookie))?.role).toBe('manager');
    const u = await env.DB.prepare("SELECT username, role, active, google_sub, last_signin_method FROM admin_users WHERE email = 'priya@corp.example'").first<any>();
    expect(u).toMatchObject({ username: 'Priya Sharma', role: 'manager', active: 1, google_sub: null, last_signin_method: 'password' });
    expect((await env.DB.prepare("SELECT tm.team AS team, tm.role AS role FROM team_members tm JOIN admin_users u ON u.id = tm.user_id WHERE u.email = 'priya@corp.example'").all()).results)
      .toEqual([{ team: 'support', role: 'manager' }]);
    // The password works on the normal sign-in page.
    expect((await login('priya@corp.example', 'priya-password-1')).status).toBe(200);
    // The link worked once.
    expect((await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, name: 'X', password: 'another-password' }))).status).toBe(404);
    const list = await (await req('/api/admin/invites', { headers: { Cookie: mgr } })).json<any>();
    expect(list.invites[0].status).toBe('used');
    const log = await env.DB.prepare("SELECT detail FROM admin_audit WHERE action = 'invite_accept'").first<any>();
    expect(log.detail).toContain('(password)');
  });

  it('checks the name and password before using up the invite', async () => {
    const mgr = await adminCookie();
    const inv = await invite(mgr, 'ravi@corp.example');
    expect((await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, name: 'Ravi', password: 'short' }))).status).toBe(400);
    expect((await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, name: '   ', password: 'long-enough-pass' }))).status).toBe(400);
    expect((await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, name: 'R'.repeat(65), password: 'long-enough-pass' }))).status).toBe(400);
    expect((await req('/api/admin/auth/invite/lookup', jpost({ token: inv.token }))).status).toBe(200);
    expect(await env.DB.prepare("SELECT 1 FROM admin_users WHERE email = 'ravi@corp.example'").first()).toBeNull();
    expect((await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, name: 'Ravi', password: 'long-enough-pass' }))).status).toBe(200);
  });

  it('a person who already has an account confirms with its password, and the invite adds the team', async () => {
    const mgr = await adminCookie();
    const id = await addMember(mgr, 'meera@corp.example', 'member', 'meera-old-pass-1');
    // Meera is in Writers only (not Support), so Support can invite her.
    await env.DB.prepare("UPDATE team_members SET team = 'writers' WHERE user_id = ?").bind(id).run();
    const inv = await invite(mgr, 'meera@corp.example', 'manager');
    expect(inv.status).toBe(200);
    const look = await (await req('/api/admin/auth/invite/lookup', jpost({ token: inv.token }))).json<any>();
    expect(look.account).toBe('password');
    // A wrong password does not use the invite; the name is ignored for an existing account.
    const bad = await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, password: 'wrong-password-1' }));
    expect(bad.status).toBe(401);
    expect((await req('/api/admin/auth/invite/lookup', jpost({ token: inv.token }))).status).toBe(200);
    const ok = await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, name: 'Someone Else', password: 'meera-old-pass-1' }));
    expect(ok.status).toBe(200);
    const teams = (await env.DB.prepare('SELECT team, role FROM team_members WHERE user_id = ? ORDER BY team').bind(id).all()).results;
    expect(teams).toEqual([{ team: 'support', role: 'manager' }, { team: 'writers', role: 'member' }]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM admin_users WHERE email = ?').bind('meera@corp.example').first<any>()).n).toBe(1);
    expect((await env.DB.prepare('SELECT username FROM admin_users WHERE id = ?').bind(id).first<any>()).username).toBe('meera');
  });

  it('an account linked to Google is sent to Google, and a turned-off account is refused', async () => {
    const mgr = await adminCookie();
    const id = await addMember(mgr, 'g@corp.example');
    await env.DB.prepare("UPDATE team_members SET team = 'writers' WHERE user_id = ?").bind(id).run();
    await env.DB.prepare("UPDATE admin_users SET google_sub = 'g-1' WHERE id = ?").bind(id).run();
    const inv = await invite(mgr, 'g@corp.example');
    expect((await (await req('/api/admin/auth/invite/lookup', jpost({ token: inv.token }))).json<any>()).account).toBe('google');
    const r = await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, password: 'a-long-password-1' }));
    expect(r.status).toBe(409);
    expect((await r.json<any>()).code).toBe('use_google');
    await env.DB.prepare('UPDATE admin_users SET google_sub = NULL, active = 0 WHERE id = ?').bind(id).run();
    expect((await req('/api/admin/auth/invite/accept', jpost({ token: inv.token, password: 'a-long-password-1' }))).status).toBe(403);
  });

  it('wrong links are refused, and a network opening too many is paused', async () => {
    expect((await req('/api/admin/auth/invite/accept', jpost({ token: 'x'.repeat(43), name: 'A', password: 'long-enough-pass' }))).status).toBe(404);
    expect((await req('/api/admin/auth/invite/lookup', jpost({ token: 42 }))).status).toBe(404);
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await req('/api/admin/auth/invite/lookup', jpost({ token: 'y'.repeat(43) }))).status;
    expect(last).toBe(429);
    expect((await req('/api/admin/auth/reset/lookup', jpost({ token: 'z'.repeat(43) }))).status).toBe(429);
  });
});

describe('Password reset links', () => {
  it('a manager makes a one-use link; the person sets a new password, is signed in, and every old session ends', async () => {
    const mgr = await adminCookie();
    const id = await addMember(mgr, 'asha@corp.example', 'member', 'asha-old-pass-1');
    const oldSession = adminCookieOf(await login('asha@corp.example', 'asha-old-pass-1'));
    expect(await config(oldSession)).not.toBeNull();

    const link = await resetLink(mgr, id);
    expect(link.status).toBe(200);
    expect(link.body).toMatchObject({ emailed: false, minutes: 60 });
    expect(link.body.link).toMatch(/^https:\/\/test\.local\/admin\/#reset=[A-Za-z0-9_-]{40,}$/);
    const stored = await env.DB.prepare("SELECT token_hash, kind, user_id, expires_at FROM admin_invites WHERE kind = 'reset'").first<any>();
    expect(stored).toMatchObject({ kind: 'reset', user_id: id, token_hash: await sha256b64url(link.token) });
    expect(Date.parse(stored.expires_at) - Date.now()).toBeLessThanOrEqual(60 * 60_000);
    // Reset links are not invites: they are not listed and an invite page can't use one.
    expect((await (await req('/api/admin/invites', { headers: { Cookie: mgr } })).json<any>()).invites).toEqual([]);
    expect((await req('/api/admin/auth/invite/lookup', jpost({ token: link.token }))).status).toBe(404);

    expect(await (await req('/api/admin/auth/reset/lookup', jpost({ token: link.token }))).json()).toMatchObject({ email: 'asha@corp.example', name: 'asha' });
    expect((await req('/api/admin/auth/reset', jpost({ token: link.token, password: 'short' }))).status).toBe(400);
    const res = await req('/api/admin/auth/reset', jpost({ token: link.token, password: 'asha-new-pass-22' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, signedIn: true, role: 'member' });
    expect(await config(adminCookieOf(res))).not.toBeNull();
    expect(await config(oldSession)).toBeNull();
    expect((await login('asha@corp.example', 'asha-old-pass-1')).status).toBe(401);
    expect((await login('asha@corp.example', 'asha-new-pass-22')).status).toBe(200);
    expect((await req('/api/admin/auth/reset', jpost({ token: link.token, password: 'asha-third-pass' }))).status).toBe(404);
    expect(await env.DB.prepare("SELECT 1 FROM admin_audit WHERE action = 'password_reset'").first()).not.toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM admin_audit WHERE action = 'reset_link_create'").first()).not.toBeNull();
  });

  it('a new link replaces the older one, and an expired link is refused', async () => {
    const mgr = await adminCookie();
    const id = await addMember(mgr, 'kiran@corp.example');
    const a = await resetLink(mgr, id);
    const b = await resetLink(mgr, id);
    expect((await req('/api/admin/auth/reset/lookup', jpost({ token: a.token }))).status).toBe(404);
    expect((await req('/api/admin/auth/reset/lookup', jpost({ token: b.token }))).status).toBe(200);
    await env.DB.prepare("UPDATE admin_invites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'reset'").run();
    expect((await req('/api/admin/auth/reset', jpost({ token: b.token, password: 'kiran-new-pass-1' }))).status).toBe(404);
  });

  it('switches a Google-linked account to its new password', async () => {
    const mgr = await adminCookie();
    const id = await addMember(mgr, 'dev@corp.example');
    await env.DB.prepare("UPDATE admin_users SET google_sub = 'g-dev' WHERE id = ?").bind(id).run();
    const link = await resetLink(mgr, id);
    expect((await req('/api/admin/auth/reset', jpost({ token: link.token, password: 'dev-new-pass-11' }))).status).toBe(200);
    expect((await env.DB.prepare('SELECT google_sub FROM admin_users WHERE id = ?').bind(id).first<any>()).google_sub).toBeNull();
    expect((await login('dev@corp.example', 'dev-new-pass-11')).status).toBe(200);
  });

  it('who may make one: managers only, never for config sign-ins, and another manager only by the main manager', async () => {
    const mgr = await adminCookie();
    const member = await addMember(mgr, 'm1@corp.example');
    const lead = await addMember(mgr, 'lead@corp.example', 'manager', 'lead-pass-123');
    const lead2 = await addMember(mgr, 'lead2@corp.example', 'manager', 'lead2-pass-123');
    const pnl = await panelCookie();
    expect((await resetLink(pnl, member)).status).toBe(403);
    const adminRow = await env.DB.prepare("SELECT id FROM admin_users WHERE email = 'admin@test.local'").first<any>();
    expect((await resetLink(mgr, adminRow.id)).status).toBe(400);
    const panelRow = await env.DB.prepare("SELECT id FROM admin_users WHERE email = 'panel@test.local'").first<any>();
    expect((await resetLink(mgr, panelRow.id)).status).toBe(400);
    // Another manager (not the main one) can reset a panel member, not a manager.
    const leadCookie = adminCookieOf(await login('lead@corp.example', 'lead-pass-123'))!;
    expect((await resetLink(leadCookie, member)).status).toBe(200);
    expect((await resetLink(leadCookie, lead2)).status).toBe(403);
    expect((await resetLink(leadCookie, lead)).status).toBe(200); // their own
    expect((await resetLink(mgr, lead2)).status).toBe(200);
    // Not in this team, unknown, or turned off.
    expect((await resetLink(mgr, 'usr_nobody')).status).toBe(404);
    await env.DB.prepare('UPDATE admin_users SET active = 0 WHERE id = ?').bind(member).run();
    expect((await resetLink(mgr, member)).status).toBe(409);
  });
});
