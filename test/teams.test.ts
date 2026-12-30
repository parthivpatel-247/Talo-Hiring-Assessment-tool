import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext, createScheduledController } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, req, adminCookie, panelCookie, applySql } from './helpers';
import { hashPassword } from '../src/lib/auth';
import { resetEnsureCache } from '../src/lib/db';
import { MAILTO_ONLY_PDF_B64 as PDF_B64 } from './fixtures/resumes';
import { putFile, getFile } from '../src/lib/files';

/**
 * Both teams on one Talo (src/lib/teams.ts). The test Worker has the Writers database
 * bound (DB_WRITERS from wrangler.toml), migrated here
 * with the real writers migrations, so every check runs against the real schema.
 */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const W = () => env.DB_WRITERS as D1Database;

async function migrateWriters() {
  for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], W());
}
async function call(path: string, init: RequestInit = {}, e: any = env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const jpost = (body: unknown = {}, cookie = '') => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const get = (cookie: string) => ({ headers: { Cookie: cookie } });
function setCookies(res: Response): string[] {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  return h.getSetCookie ? h.getSetCookie() : (res.headers.get('Set-Cookie') || '').split(/,(?=\s*\w+=)/);
}
const cookieNamed = (res: Response, name: string) => (setCookies(res).find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`)) || '').split(';')[0];

async function seedCand(db: D1Database, id: string, email: string, name: string, status = 'part2_ready', createdAt?: string) {
  await db.prepare(`INSERT INTO candidates (id, email, name, resume_r2_key, resume_filename, status${createdAt ? ', created_at' : ''}) VALUES (?, ?, ?, ?, ?, ?${createdAt ? ', ?' : ''})`)
    .bind(id, email, name, `resumes/${id}.pdf`, 'resume.pdf', status, ...(createdAt ? [createdAt] : [])).run();
}
async function seedWriterAccount(id: string, email: string, password: string, role: string, name: string) {
  const { salt, hash } = await hashPassword(password);
  await W().prepare('INSERT INTO admin_users (id, username, email, pass_salt, pass_hash, role, active) VALUES (?, ?, ?, ?, ?, ?, 1)')
    .bind(id, name, email, salt, hash, role).run();
}
async function login(email: string, password: string) {
  const r = await req('/api/admin/login', jpost({ email, password }));
  return { status: r.status, body: await r.json<any>(), cookie: cookieNamed(r, 'chs_admin') };
}
async function config(cookie: string) {
  return (await call('/api/admin/config', get(cookie))).json<any>();
}
async function switchTeam(cookie: string, team: string) {
  return call('/api/admin/team', jpost({ team }, cookie));
}
async function candidateEmails(cookie: string): Promise<string[]> {
  const r = await (await call('/api/admin/candidates', get(cookie))).json<any>();
  return (r.candidates || r).map((c: any) => c.email).sort();
}

beforeEach(async () => {
  await migrate();
  await migrateWriters();
  await seedCand(env.DB, 'sup-1', 's1@x.com', 'Support Student');
  await seedCand(W(), 'wri-1', 'w1@x.com', 'Writers Student');
  await seedCand(env.DB, 'sup-b', 'both@x.com', 'Both (support)');
  await seedCand(W(), 'wri-b', 'both@x.com', 'Both (writers)');
});

describe('Candidates: each team has its own page, list and sign-in', () => {
  it('the Writers page signs in only Writers students, with their own cookie', async () => {
    const w = await call('/api/writers/candidate/login', jpost({ email: 'w1@x.com' }));
    expect(w.status).toBe(200);
    const wc = cookieNamed(w, 'chs_candidate_w');
    expect(wc).toBeTruthy();
    expect((await call('/api/candidate/login', jpost({ email: 'w1@x.com' }))).status).not.toBe(200);
    expect((await call('/api/writers/candidate/login', jpost({ email: 's1@x.com' }))).status).not.toBe(200);
    const cfg = await (await call('/api/writers/candidate/config')).json<any>();
    expect(cfg.team).toBe('docs');
    expect(cfg.parts.part1.minutes).toBe(30); // WRITERS_PART1_DURATION_MINUTES
  });

  it('one student in both teams keeps two separate sign-ins in one browser', async () => {
    const s = cookieNamed(await call('/api/candidate/login', jpost({ email: 'both@x.com' })), 'chs_candidate');
    const w = cookieNamed(await call('/api/writers/candidate/login', jpost({ email: 'both@x.com' })), 'chs_candidate_w');
    const both = `${s}; ${w}`;
    expect((await (await call('/api/candidate/me', get(both))).json<any>()).candidate.name).toBe('Both (support)');
    expect((await (await call('/api/writers/candidate/me', get(both))).json<any>()).candidate.name).toBe('Both (writers)');
    // A Writers cookie alone means nothing to the Support routes, and the other way round.
    expect((await call('/api/candidate/me', get(w))).status).toBe(401);
    expect((await call('/api/writers/candidate/me', get(s))).status).toBe(401);
  });

  it('only candidate routes exist under /api/writers/', async () => {
    const mgr = await adminCookie();
    expect((await call('/api/writers/admin/config', get(mgr))).status).toBe(404);
  });
});

describe('Admin: one sign-in, a team switcher, each team its own data', () => {
  it('the main manager manages both teams and switches between them', async () => {
    const mgr = await adminCookie();
    const c1 = await config(mgr);
    expect(c1.teamId).toBe('support');
    expect(c1.teams.map((t: any) => [t.id, t.role])).toEqual([['support', 'manager'], ['writers', 'manager']]);
    expect(await candidateEmails(mgr)).toEqual(['both@x.com', 's1@x.com']);
    expect((await switchTeam(mgr, 'writers')).status).toBe(200);
    const c2 = await config(mgr);
    expect(c2.teamId).toBe('writers');
    expect(c2.team).toBe('docs'); // the writers admin page
    expect(c2.docs.part1.minutes).toBe(30);
    expect(await candidateEmails(mgr)).toEqual(['both@x.com', 'w1@x.com']);
    await switchTeam(mgr, 'support');
    expect((await config(mgr)).teamId).toBe('support');
  });

  it('a change in the Writers team lands in the Writers database only, with its own Activity log', async () => {
    const mgr = await adminCookie();
    await switchTeam(mgr, 'writers');
    expect((await call('/api/admin/start-open', jpost({ open: true }, mgr))).status).toBe(200);
    expect(await W().prepare("SELECT value FROM settings WHERE key = 'docs_start_open'").first()).toEqual({ value: '1' });
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'docs_start_open'").first()).toBeNull();
    expect((await W().prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'test_opened'").first<any>()).n).toBe(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'test_opened'").first<any>()).n).toBe(0);
  });

  it('runtime schema checks run on each team database (not once for both)', async () => {
    const mgr = await adminCookie();
    await call('/api/admin/config', get(mgr)); // Support request: manual-marks columns on the main database
    await switchTeam(mgr, 'writers');
    await call('/api/admin/config', get(mgr)); // Writers request: and on the writers database
    const cols = ((await W().prepare('PRAGMA table_info(part1_answers)').all<{ name: string }>()).results ?? []).map((c) => c.name);
    expect(cols).toContain('manual_score');
    const ccols = ((await W().prepare('PRAGMA table_info(candidates)').all<{ name: string }>()).results ?? []).map((c) => c.name);
    expect(ccols).toContain('status_before_revoke');
  });

  it('a Writers resume upload is stored in the Writers database', async () => {
    const mgr = await adminCookie();
    await switchTeam(mgr, 'writers');
    const form = new FormData();
    form.append('files', new File([Uint8Array.from(atob(PDF_B64), (c) => c.charCodeAt(0))], 'asha.pdf', { type: 'application/pdf' }));
    const up = await (await call('/api/admin/resumes/upload', { method: 'POST', headers: { Cookie: mgr }, body: form })).json<any>();
    expect(up.uploaded).toHaveLength(1);
    // Stored in the Writers database (src/lib/files.ts), not the Support one.
    expect((await W().prepare('SELECT COUNT(*) AS n FROM resume_files').first<any>()).n).toBeGreaterThan(0);
    const sup = await env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'resume_files'").first();
    if (sup) expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM resume_files').first<any>()).n).toBe(0);
  });

  it('a Support-only panel member cannot reach the Writers team', async () => {
    const pnl = await panelCookie();
    const c = await config(pnl);
    expect(c.teams.map((t: any) => t.id)).toEqual(['support']);
    expect((await switchTeam(pnl, 'writers')).status).toBe(403);
    expect(await candidateEmails(pnl)).toEqual(['both@x.com', 's1@x.com']);
  });

  it('a session whose team the person has left falls back to a team they are still in', async () => {
    const mgr = await adminCookie();
    // A manager of both teams who is not an owner (the main manager email is one).
    await call('/api/admin/members', jpost({ name: 'Lead', email: 'lead@x.com', password: 'lead-pass-1234', role: 'manager' }, mgr));
    await switchTeam(mgr, 'writers');
    await call('/api/admin/members', jpost({ name: 'Lead', email: 'lead@x.com', role: 'manager' }, mgr));
    const lr = await call('/api/admin/login', jpost({ email: 'lead@x.com', password: 'lead-pass-1234' }));
    const lead = (lr.headers.get('Set-Cookie') || '').split(';')[0];
    await switchTeam(lead, 'writers');
    expect((await config(lead)).teamId).toBe('writers');
    const me = await env.DB.prepare("SELECT id FROM admin_users WHERE email = 'lead@x.com'").first<{ id: string }>();
    await env.DB.prepare("DELETE FROM team_members WHERE user_id = ? AND team = 'writers'").bind(me!.id).run();
    expect((await config(lead)).teamId).toBe('support');
  });
});

describe('Writers staff accounts come over from the old site', () => {
  beforeEach(async () => {
    // Both live databases have admin_users.email (added at runtime long ago); the
    // migrations alone don't, so add it here as production has it.
    await W().prepare('ALTER TABLE admin_users ADD COLUMN email TEXT').run();
    await env.DB.prepare('ALTER TABLE admin_users ADD COLUMN email TEXT').run();
    // On the old writers site: a writers lead, and someone with accounts on both sites.
    await seedWriterAccount('usr_writerlead', 'writer.lead@corp.example', 'writers-pass-123', 'manager', 'Writer Lead');
    await seedWriterAccount('usr_bothw', 'both.staff@corp.example', 'old-writers-pass', 'member', 'Both Staff');
    // On Talo (before the merge): the same person, as a Support manager.
    const { salt, hash } = await hashPassword('talo-pass-1234');
    await env.DB.prepare("INSERT INTO admin_users (id, username, email, pass_salt, pass_hash, role, active) VALUES ('usr_boths', 'Both Staff', 'both.staff@corp.example', ?, ?, 'manager', 1)").bind(salt, hash).run();
  });

  it('a writers-only person signs in with their writers password and lands in Writers', async () => {
    const r = await login('writer.lead@corp.example', 'writers-pass-123');
    expect(r.status).toBe(200);
    const c = await config(r.cookie);
    expect(c.teamId).toBe('writers');
    expect(c.teams.map((t: any) => [t.id, t.role])).toEqual([['writers', 'manager']]);
    expect(await candidateEmails(r.cookie)).toEqual(['both@x.com', 'w1@x.com']);
    expect((await switchTeam(r.cookie, 'support')).status).toBe(403);
    // Not a Support manager by accident.
    expect(await env.DB.prepare("SELECT role FROM admin_users WHERE email = 'writer.lead@corp.example'").first()).toEqual({ role: 'member' });
  });

  it('someone on both sites keeps their Talo account and password and gains Writers', async () => {
    expect((await login('both.staff@corp.example', 'old-writers-pass')).status).toBe(401);
    const r = await login('both.staff@corp.example', 'talo-pass-1234');
    expect(r.status).toBe(200);
    const c = await config(r.cookie);
    expect(c.teams.map((t: any) => [t.id, t.role])).toEqual([['support', 'manager'], ['writers', 'member']]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_users WHERE email = 'both.staff@corp.example'").first<any>()).n).toBe(1);
  });

  it('the import runs once, even if started again', async () => {
    await adminCookie();
    await config(await adminCookie());
    resetEnsureCache();
    await config(await adminCookie());
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_users WHERE email = 'writer.lead@corp.example'").first<any>()).n).toBe(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM team_members WHERE user_id = 'usr_writerlead'").first<any>()).n).toBe(1);
  });
});

describe('Access: members, roles and invites are per team', () => {
  it('a manager sees and changes only their own team\'s members; accounts are shared', async () => {
    const mgr = await adminCookie();
    await panelCookie(); // the shared panel login: Support only
    // Support member Asha, created in Support.
    expect((await call('/api/admin/members', jpost({ name: 'Asha', email: 'asha@corp.example', password: 'asha-pass-1234', role: 'member' }, mgr))).status).toBe(200);
    await switchTeam(mgr, 'writers');
    let list = (await (await call('/api/admin/members', get(mgr))).json<any>()).members.map((m: any) => m.email).sort();
    expect(list).toEqual(['admin@test.local']);
    // Add Asha (existing account) to Writers as a manager: no new password.
    const add = await (await call('/api/admin/members', jpost({ name: 'Asha', email: 'asha@corp.example', role: 'manager' }, mgr))).json<any>();
    expect(add.added).toBe(true);
    const asha = await env.DB.prepare("SELECT id, role FROM admin_users WHERE email = 'asha@corp.example'").first<{ id: string; role: string }>();
    expect(asha!.role).toBe('member'); // her Support role is unchanged
    const ashaRow = (await (await call('/api/admin/members', get(mgr))).json<any>()).members.find((m: any) => m.email === 'asha@corp.example');
    expect(ashaRow.role).toBe('manager'); // her role in Writers, the team being viewed
    expect(String(ashaRow.teams).split(',').sort()).toEqual(['support:member', 'writers:manager']);
    // Asha signs in: manager in Writers, member in Support.
    const a = await login('asha@corp.example', 'asha-pass-1234');
    // A password sign-in is recorded as the last sign-in (shown in Access).
    expect(await env.DB.prepare("SELECT last_signin_method FROM admin_users WHERE email = 'asha@corp.example'").first()).toEqual({ last_signin_method: 'password' });
    expect((await config(a.cookie)).teams.map((t: any) => [t.id, t.role])).toEqual([['support', 'member'], ['writers', 'manager']]);
    // Removing her from Writers keeps her account and Support access.
    const del = await (await call(`/api/admin/members/${asha!.id}`, { method: 'DELETE', headers: { Cookie: mgr } })).json<any>();
    expect(del.removedFromTeam).toBe(true);
    expect((await config(a.cookie)).teams.map((t: any) => t.id)).toEqual(['support']);
    // A Writers manager cannot act on someone who is only in Support.
    const panelRow = await env.DB.prepare("SELECT id FROM admin_users WHERE email = 'panel@test.local'").first<{ id: string }>();
    expect((await call(`/api/admin/members/${panelRow!.id}`, jpost({ role: 'manager' }, mgr))).status).toBe(404);
  });

  it('a Writers-only manager cannot switch off or re-password someone who is also in Support', async () => {
    const mgr = await adminCookie();
    // Wendy: manager in Writers only. Sam: Support manager who is also a Writers member.
    expect((await call('/api/admin/members', jpost({ name: 'Sam', email: 'sam@corp.example', password: 'sam-pass-12345', role: 'manager' }, mgr))).status).toBe(200);
    await switchTeam(mgr, 'writers');
    await call('/api/admin/members', jpost({ name: 'Wendy', email: 'wendy@corp.example', password: 'wendy-pass-1234', role: 'manager' }, mgr));
    await call('/api/admin/members', jpost({ name: 'Sam', email: 'sam@corp.example', role: 'member' }, mgr));
    const wendy = (await login('wendy@corp.example', 'wendy-pass-1234')).cookie;
    const sam = await env.DB.prepare("SELECT id FROM admin_users WHERE email = 'sam@corp.example'").first<{ id: string }>();
    expect((await call(`/api/admin/members/${sam!.id}`, jpost({ active: false }, wendy))).status).toBe(403);
    expect((await call(`/api/admin/members/${sam!.id}`, jpost({ password: 'new-pass-123456' }, wendy))).status).toBe(403);
    // Her own team's role for Sam, and removing him from Writers, are hers to change.
    expect((await call(`/api/admin/members/${sam!.id}`, jpost({ role: 'manager' }, wendy))).status).toBe(200);
    expect((await (await call(`/api/admin/members/${sam!.id}`, { method: 'DELETE', headers: { Cookie: wendy } })).json<any>()).removedFromTeam).toBe(true);
    expect((await login('sam@corp.example', 'sam-pass-12345')).status).toBe(200);
  });

  it('an invite made in the Writers team joins Writers only', async () => {
    const GENV = { ...env, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec' };
    const mgr = await adminCookie();
    await switchTeam(mgr, 'writers');
    const inv = await (await call('/api/admin/invites', jpost({ email: 'new.writer@corp.example', role: 'member' }, mgr), GENV)).json<any>();
    expect(inv.invite.team).toBe('writers');
    const token = new URL(inv.link).hash.replace('#invite=', '');
    const look = await (await call('/api/admin/auth/invite/lookup', jpost({ token }), GENV)).json<any>();
    expect(look.siteName).toBe('Writers hiring');
    // Support's invite list does not show it.
    await switchTeam(mgr, 'support');
    expect((await (await call('/api/admin/invites', get(mgr), GENV)).json<any>()).invites).toEqual([]);
  });
});

describe('Email codes and domains with two teams', () => {
  let sent: { to: string; text: string }[] = [];
  const EENV = { ...env, EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Talo <t@test.local>', EMAIL_API_KEY: 'k' } as any;
  beforeAll(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
    fetchMock.get('https://api.resend.com').intercept({ path: '/emails', method: 'POST' })
      .reply(200, (o) => { const b = JSON.parse(String(o.body)); sent.push({ to: b.to[0], text: b.text }); return '{}'; }).persist();
  });
  beforeEach(() => { sent = []; });
  const code = (to: string) => /\b(\d{6})\b/.exec([...sent].reverse().find((m) => m.to === to)!.text)![1];

  it('a domain listed for Writers lets people join Writers only, as panel members', async () => {
    const mgr = await adminCookie();
    await switchTeam(mgr, 'writers');
    expect((await call('/api/admin/signin-settings', jpost({ domains: ['corp.example'] }, mgr), EENV)).status).toBe(200);
    await switchTeam(mgr, 'support');
    expect((await (await call('/api/admin/signin-settings', get(mgr), EENV)).json<any>()).settings.domains).toEqual([]);
    await call('/api/admin/auth/email/start', jpost({ email: 'joiner@corp.example' }), EENV);
    const r = await call('/api/admin/auth/email/verify', jpost({ email: 'joiner@corp.example', code: code('joiner@corp.example') }), EENV);
    expect(r.status).toBe(200);
    const c = await config(cookieNamed(r, 'chs_admin'));
    expect(c.teams.map((t: any) => [t.id, t.role])).toEqual([['writers', 'member']]);
    expect(c.teamId).toBe('writers');
  });
});

describe('The nightly jobs', () => {
  it('the nightly retention sweep runs for the Writers team too', async () => {
    const old = new Date(Date.now() - 40 * 86400_000).toISOString().replace('T', ' ').slice(0, 19);
    await seedCand(W(), 'wri-old', 'old@x.com', 'Old Writer', 'evaluated', old);
    await seedCand(env.DB, 'sup-old', 'old@x.com', 'Old Support', 'evaluated', old);
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '0 3 * * *' }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await W().prepare("SELECT 1 FROM candidates WHERE id = 'wri-old'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM candidates WHERE id = 'sup-old'").first()).toBeNull();
    expect(await W().prepare("SELECT 1 FROM candidates WHERE id = 'wri-1'").first()).not.toBeNull();
  });
});
