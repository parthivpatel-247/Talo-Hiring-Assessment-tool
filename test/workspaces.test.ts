import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, migrateDb, seedCandidate, openAiReply } from './helpers';
import { clearWorkspaceCache, slugFromHost } from '../src/lib/workspaces';
import { clearWorkspaceSettingsCache } from '../src/lib/workspace-settings';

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
    await migrate(); await migrateDb(CO()); clearWorkspaceCache(); clearWorkspaceSettingsCache();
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

  it("a company's own AI key, email sender and logo; its name on its pages", async () => {
    await platform('/workspaces', { slug: 'acme', name: 'Acme Corp', binding: 'DB_CO_ACME' });
    const inv = await (await platform('/workspaces/acme/owner-invite', { email: 'owner@acme.com' })).json<any>();
    const acc = await call('acme.talo.test', '/api/admin/auth/invite/accept', jsonPost({ token: inv.link.split('#invite=')[1], name: 'Acme Owner', password: 'acme-owner-pass-123' }));
    const co = cookieOf(acc);
    const put = (body: unknown) => call('acme.talo.test', '/api/admin/workspace-settings', { method: 'PUT', headers: { Cookie: co, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const get = async () => (await call('acme.talo.test', '/api/admin/workspace-settings', { headers: { Cookie: co } })).json<any>();
    // Hevo's own host has no such settings.
    const hevo = cookieOf(await call('talo.test', '/api/admin/login', jsonPost({ email: 'admin@test.local', password: 'test-admin-pass' })));
    expect((await call('talo.test', '/api/admin/workspace-settings', { headers: { Cookie: hevo } })).status).toBe(404);

    await CO().prepare("INSERT INTO question_bank (id, category, prompt, reference_answer, marks, difficulty, status, active) VALUES ('cq1', 'sql', 'Count rows.', 'SELECT COUNT(*) FROM t', 3, 'easy', 'active', 1)").run();
    fetchMock.activate(); fetchMock.disableNetConnect();
    const auths: string[] = [];
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply((o: any) => { auths.push(JSON.stringify(o.headers)); return { statusCode: 200, data: openAiReply({ sample_data: 's', expected_output: 'e', rubric: 'r', hint: 'h', checkpoints: null }) }; }).persist();
    // No key of its own: AI is off for the company (Hevo's key isn't lent by default).
    expect((await get()).ai).toMatchObject({ own: false, shared: false });
    expect((await call('acme.talo.test', '/api/admin/questions/cq1/enrich', { method: 'POST', headers: { Cookie: co } })).status).toBe(502);
    expect(auths).toHaveLength(0);
    expect((await put({ openaiKey: 'not-a-key' })).status).toBe(400);
    expect((await put({ openaiKey: 'sk-acme-own-key-0123456789abcdef' })).status).toBe(200);
    const g = await get();
    expect(g.ai).toMatchObject({ own: true, last4: '…cdef' });
    expect(JSON.stringify(g)).not.toContain('sk-acme-own-key');
    expect(JSON.stringify(await CO().prepare("SELECT value FROM settings WHERE key = 'workspace'").first())).not.toContain('sk-acme'); // stored encrypted
    expect((await call('acme.talo.test', '/api/admin/questions/cq1/enrich', { method: 'POST', headers: { Cookie: co } })).status).toBe(200);
    expect(auths.at(-1)).toContain('sk-acme-own-key-0123456789abcdef');
    expect(auths.at(-1)).not.toContain('test-openai-key');
    // Email sender, and a logo.
    expect((await put({ email: { provider: 'mailchimp', from: 'a@b.co', key: 'k'.repeat(20) } })).status).toBe(400);
    expect((await put({ email: { provider: 'resend', from: 'Acme Hiring <hiring@acme.com>' } })).status).toBe(400); // no key yet
    expect((await put({ email: { provider: 'resend', from: 'Acme Hiring <hiring@acme.com>', key: 're_' + 'x'.repeat(20) } })).status).toBe(200);
    expect((await get()).email).toMatchObject({ provider: 'resend', from: 'Acme Hiring <hiring@acme.com>', keyLast4: '…xxxx' });
    // Gmail: the refresh-token JSON; switching provider needs its own key.
    expect((await put({ email: { provider: 'gmail', from: 'hiring@acme.com' } })).status).toBe(400);
    expect((await put({ email: { provider: 'gmail', from: 'hiring@acme.com', key: '{"nope":1}' } })).status).toBe(400);
    expect((await put({ email: { provider: 'gmail', from: 'hiring@acme.com', key: JSON.stringify({ client_id: 'id.apps.googleusercontent.com', client_secret: 'cs', refresh_token: '1//rt' }) } })).status).toBe(200);
    expect((await get()).email).toMatchObject({ provider: 'gmail', from: 'hiring@acme.com' });
    const png = new Uint8Array(64); png.set([0x89, 0x50, 0x4e, 0x47]);
    const logo = 'data:image/png;base64,' + btoa(String.fromCharCode(...png));
    expect((await put({ logo: 'data:image/svg+xml;base64,PHN2Zz4=' })).status).toBe(400);
    expect((await put({ logo })).status).toBe(200);
    const cfg = await (await call('acme.talo.test', '/api/candidate/config')).json<any>();
    expect(cfg.brand).toEqual({ name: 'Acme Corp', logo });
    expect((await (await call('talo.test', '/api/candidate/config')).json<any>()).brand).toBeUndefined();
    // Its host opens on sign-in.
    const home = await call('acme.talo.test', '/');
    expect(home.status).toBe(302);
    expect(home.headers.get('Location')).toBe('https://acme.talo.test/admin/');
  });
});
