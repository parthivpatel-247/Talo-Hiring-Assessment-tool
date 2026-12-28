import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { migrate, migrateDb, seedCandidate } from './helpers';
import { clearWorkspaceCache, slugFromHost } from '../src/lib/workspaces';

/** Company workspaces (src/lib/workspaces.ts): off by default; one database per company. */
const KEY = 'platform-key-for-tests-0123456789abcdef';
const CO = () => env.DB_WRITERS as D1Database; // stands in for a company's own database here
const ON = () => ({ ...env, DB_WRITERS: undefined, DB_CO_ACME: CO(), WORKSPACES_ENABLED: 'true', WORKSPACE_BASE_DOMAIN: 'talo.test', PLATFORM_KEY: KEY }) as any;

async function call(host: string, path: string, init: RequestInit = {}, e: any = ON()): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://${host}${path}`, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const jsonPost = (body: unknown, extra: Record<string, string> = {}): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body) });
const platform = (path: string, body?: unknown, key = KEY) => call('talo.test', `/api/platform${path}`, body === undefined ? { headers: { Authorization: `Bearer ${key}` } } : jsonPost(body, { Authorization: `Bearer ${key}` }));
const cookieOf = (r: Response) => (r.headers.get('Set-Cookie') || '').split(';')[0];

describe('Company workspaces', () => {
  beforeEach(async () => {
    await migrate(); await migrateDb(CO()); clearWorkspaceCache();
    await seedCandidate('hevo1', 'student@hevo-drive.com', 'evaluated');
  });

  it('are off by default: company hosts and platform routes do nothing special', async () => {
    const off = { ...env } as any;
    expect((await call('talo.test', '/api/platform/workspaces', { headers: { Authorization: `Bearer ${KEY}` } }, off)).status).toBe(404);
    expect((await call('acme.talo.test', '/api/health', {}, off)).status).toBe(200);
    expect(slugFromHost('acme.talo.test:443', 'talo.test')).toBe('acme');
    expect(slugFromHost('a.b.talo.test', 'talo.test')).toBeNull();
    expect(slugFromHost('talo.test', 'talo.test')).toBeNull();
  });

  it('platform: register a company, invite its first manager, keep its data apart', async () => {
    expect((await platform('/workspaces', undefined, 'wrong-key-wrong-key-wrong-key')).status).toBe(401);
    expect((await platform('/workspaces', { slug: 'www', name: 'X', binding: 'DB_CO_ACME' })).status).toBe(400);
    expect((await platform('/workspaces', { slug: 'acme', name: 'Acme', binding: 'DB' })).status).toBe(400); // never Hevo's database
    expect((await platform('/workspaces', { slug: 'acme', name: 'Acme', binding: 'DB_CO_NOPE' })).status).toBe(400); // not bound
    expect((await platform('/workspaces', { slug: 'acme', name: 'Acme Corp', binding: 'DB_CO_ACME' })).status).toBe(200);
    expect((await platform('/workspaces', { slug: 'acme2', name: 'Dup', binding: 'DB_CO_ACME' })).status).toBe(409);
    expect((await platform('/workspaces')).status).toBe(200);
    expect((await call('nobody.talo.test', '/api/health')).status).toBe(404);

    // Hevo's own manager login doesn't exist on the company's host.
    const hevoLogin = jsonPost({ email: 'admin@test.local', password: 'test-admin-pass' });
    expect((await call('talo.test', '/api/admin/login', hevoLogin)).status).toBe(200);
    expect((await call('acme.talo.test', '/api/admin/login', jsonPost({ email: 'admin@test.local', password: 'test-admin-pass' }))).status).not.toBe(200);

    // First manager, by a one-use invite.
    const inv = await (await platform('/workspaces/acme/owner-invite', { email: 'owner@acme.com' })).json<any>();
    expect(inv.link).toMatch(/^https:\/\/acme\.talo\.test\/admin\/#invite=/);
    const token = inv.link.split('#invite=')[1];
    const acc = await call('acme.talo.test', '/api/admin/auth/invite/accept', jsonPost({ token, name: 'Acme Owner', password: 'acme-owner-pass-123' }));
    expect(acc.status).toBe(200);
    const co = cookieOf(acc);
    expect(await CO().prepare("SELECT COUNT(*) AS n FROM admin_users WHERE email = 'owner@acme.com'").first('n')).toBe(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_users WHERE email = 'owner@acme.com'").first('n')).toBe(0);

    // Each side sees only its own candidates.
    await CO().prepare("INSERT INTO candidates (id, email, name, resume_r2_key, status) VALUES ('acme1', 'a@acme-campus.edu', 'Acme Student', 'resumes/acme1.pdf', 'evaluated')").run();
    const list = await (await call('acme.talo.test', '/api/admin/candidates', { headers: { Cookie: co } })).json<any>();
    expect(list.candidates.map((c: any) => c.id)).toEqual(['acme1']);
    // The company's session means nothing on Hevo's host.
    expect((await call('talo.test', '/api/admin/candidates', { headers: { Cookie: co } })).status).toBe(401);

    // Paused.
    expect((await platform('/workspaces/acme/status', { status: 'suspended' })).status).toBe(200);
    expect((await call('acme.talo.test', '/api/admin/candidates', { headers: { Cookie: co } })).status).toBe(403);
  });
});
