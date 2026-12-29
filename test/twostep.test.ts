import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, adminCookie, panelCookie } from './helpers';
import { base32Decode, base32Encode, hotp, matchTotp, TWO_STEP } from '../src/lib/twostep';

/** Two-step sign-in for staff (src/lib/twostep.ts). */
const post = (path: string, body: unknown, cookie = ''): Promise<Response> =>
  req(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const login = (email: string, password: string) => post('/api/admin/login', { email, password });
const cookieOf = (res: Response) => (res.headers.get('Set-Cookie') || '').split(';')[0];
const sessionCookie = (res: Response) => (res.headers.getSetCookie?.() ?? [res.headers.get('Set-Cookie') || '']).map((c) => c.split(';')[0]).find((c) => c.startsWith('chs_admin=')) || '';
/** The code an app would show at a given step (0 = now). */
const codeFor = async (secret: string, stepOffset = 0) => hotp(base32Decode(secret), Math.floor(Date.now() / 1000 / TWO_STEP.period) + stepOffset);

describe('Two-step sign-in', () => {
  beforeEach(async () => { await migrate(); });

  it('matches RFC 6238 and refuses a code twice', async () => {
    const secret = new TextEncoder().encode('12345678901234567890');
    expect(await hotp(secret, 1)).toBe('287082'); // T = 59 s
    expect(await hotp(secret, 0x23523ec)).toBe('081804'); // T = 1111111109 s
    const b32 = base32Encode(secret);
    expect(base32Encode(base32Decode(b32))).toBe(b32);
    const now = 59_000;
    expect(await matchTotp(b32, '287082', 0, now)).toBe(1);
    expect(await matchTotp(b32, '287082', 1, now)).toBeNull(); // already used
    expect(await matchTotp(b32, 'abc', 0, now)).toBeNull();
  });

  it('turn on, sign in with a code or a backup code; wrong codes pause it', async () => {
    const mgr = await adminCookie();
    expect(await (await req('/api/admin/me/2step', { headers: { Cookie: mgr } })).json()).toMatchObject({ on: false, requiredForMe: false });
    const setup = await (await post('/api/admin/me/2step/setup', {}, mgr)).json<any>();
    expect(setup.uri).toMatch(/^otpauth:\/\/totp\/Talo:admin%40test\.local\?secret=[A-Z2-7]+&issuer=Talo/);
    expect((await post('/api/admin/me/2step/confirm', { code: '000000' }, mgr)).status).toBe(400);
    const on = await (await post('/api/admin/me/2step/confirm', { code: await codeFor(setup.secret) }, mgr)).json<any>();
    expect(on.backupCodes).toHaveLength(10);
    // The secret is stored encrypted, never as the key itself.
    const row = await env.DB.prepare('SELECT secret FROM admin_totp').first<any>();
    expect(row.secret).not.toContain(setup.secret);

    // Password alone: a ticket, no session.
    const first = await login('admin@test.local', 'test-admin-pass');
    const t = await first.json<any>();
    expect(t).toMatchObject({ twoStep: 'code', signedIn: false });
    expect(sessionCookie(first)).toBe('');
    expect((await post('/api/admin/auth/2step', { ticket: t.ticket.slice(0, -3) + 'abc', code: await codeFor(setup.secret, 1) })).status).toBe(401);
    expect((await post('/api/admin/auth/2step', { ticket: t.ticket, code: '123456' })).status).toBe(401);
    // The confirm step used this step's code; the next step's code signs in.
    const ok = await post('/api/admin/auth/2step', { ticket: t.ticket, code: await codeFor(setup.secret, 1) });
    expect(ok.status).toBe(200);
    const c2 = cookieOf(ok);
    expect((await req('/api/admin/config', { headers: { Cookie: c2 } })).status).toBe(200);
    // The same code can't be used again.
    const t2 = await (await login('admin@test.local', 'test-admin-pass')).json<any>();
    expect((await post('/api/admin/auth/2step', { ticket: t2.ticket, code: await codeFor(setup.secret, 1) })).status).toBe(401);
    // A backup code works once.
    expect((await post('/api/admin/auth/2step', { ticket: t2.ticket, code: on.backupCodes[0].toUpperCase() })).status).toBe(200);
    expect((await post('/api/admin/auth/2step', { ticket: t2.ticket, code: on.backupCodes[0] })).status).toBe(401);
    // Five wrong codes pause two-step for this account.
    for (let i = 0; i < 3; i++) await post('/api/admin/auth/2step', { ticket: t2.ticket, code: '111111' });
    const locked = await post('/api/admin/auth/2step', { ticket: t2.ticket, code: '111111' });
    expect(locked.status).toBe(429);
    expect((await post('/api/admin/auth/2step', { ticket: t2.ticket, code: on.backupCodes[1] })).status).toBe(429);
    // Turning off needs a code.
    expect((await post('/api/admin/me/2step/off', { code: '222222' }, mgr)).status).toBe(429);
  });

  it('managers can be required to set it up while signing in; a manager can turn it off for someone', async () => {
    const mgr = await adminCookie();
    expect((await req('/api/admin/two-step-settings', { method: 'PUT', headers: { Cookie: await panelCookie(), 'Content-Type': 'application/json' }, body: JSON.stringify({ requireManagers: true }) })).status).toBe(403);
    expect((await req('/api/admin/two-step-settings', { method: 'PUT', headers: { Cookie: mgr, 'Content-Type': 'application/json' }, body: JSON.stringify({ requireManagers: true }) })).status).toBe(200);
    // A panel member isn't asked.
    const panel = await login('panel@test.local', 'test-panel-pass');
    expect(await panel.json()).toMatchObject({ ok: true, role: 'member' });
    // A manager is asked to set it up before the session starts.
    const t = await (await login('admin@test.local', 'test-admin-pass')).json<any>();
    expect(t.twoStep).toBe('setup');
    expect((await post('/api/admin/auth/2step', { ticket: t.ticket, code: '123456' })).status).toBe(409);
    const s = await (await post('/api/admin/auth/2step/setup', { ticket: t.ticket })).json<any>();
    const done = await post('/api/admin/auth/2step/confirm', { ticket: t.ticket, code: await codeFor(s.secret) });
    expect(done.status).toBe(200);
    expect((await done.json<any>()).backupCodes).toHaveLength(10);
    const c = cookieOf(done);
    // It can't be turned off while required.
    expect((await post('/api/admin/me/2step/off', { code: await codeFor(s.secret, 1) }, c)).status).toBe(409);
    // People list shows it; a panel member can't reset it; a manager can.
    const people = await (await req('/api/admin/members', { headers: { Cookie: c } })).json<any>();
    const me = people.members.find((m: any) => m.email === 'admin@test.local');
    expect(me.two_step).toBe(true);
    expect((await post(`/api/admin/users/${me.id}/2step/reset`, {}, await panelCookie())).status).toBe(403);
    expect((await post(`/api/admin/users/${me.id}/2step/reset`, {}, c)).status).toBe(200);
    expect((await (await login('admin@test.local', 'test-admin-pass')).json<any>()).twoStep).toBe('setup');
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action IN ('two_step_rule', 'two_step_on', 'two_step_reset')").first<any>();
    expect(audit.n).toBe(3);
  });

  it('can be required for everyone, panel members included', async () => {
    const mgr = await adminCookie();
    const put = (rule: unknown) => req('/api/admin/two-step-settings', { method: 'PUT', headers: { Cookie: mgr, 'Content-Type': 'application/json' }, body: JSON.stringify({ rule }) });
    expect((await put('sometimes')).status).toBe(400);
    expect(await (await put('all')).json()).toMatchObject({ rule: 'all' });
    expect((await (await login('panel@test.local', 'test-panel-pass')).json<any>()).twoStep).toBe('setup');
    expect(await (await put('managers')).json()).toMatchObject({ rule: 'managers' });
    expect((await (await login('panel@test.local', 'test-panel-pass')).json<any>()).role).toBe('member');
    const s = await (await req('/api/admin/signin-settings', { headers: { Cookie: mgr } })).json<any>();
    expect(s.twoStepRule).toBe('managers');
  });
});
