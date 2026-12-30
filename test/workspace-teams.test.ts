import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { migrate, migrateDb, applySql } from './helpers';
import { clearWorkspaceCache } from '../src/lib/workspaces';
import { clearWorkspaceSettingsCache } from '../src/lib/workspace-settings';
import { resetEnsureCache } from '../src/lib/db';

/** A company with a Writers team too (src/lib/workspaces.ts): two databases, both teams, its first manager the owner. */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const KEY = 'platform-key-for-tests-0123456789abcdef';
const CO = () => env.DB_WRITERS as D1Database;
const CW = () => (env as any).DB_CW_TEST as D1Database;
const ON = () => ({ ...env, DB_WRITERS: undefined, DB_CW_TEST: undefined, DB_CO_ACME: CO(), DB_CW_ACME: CW(), WORKSPACES_ENABLED: 'true', WORKSPACE_BASE_DOMAIN: 'talo.test', PLATFORM_KEY: KEY }) as any;
async function call(url: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init), ON(), ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const jpost = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const plat = (path: string, body: unknown) => call(`https://talo.test/api/platform${path}`, jpost(body, { Authorization: `Bearer ${KEY}` }));
const cookieOf = (r: Response) => (r.headers.get('Set-Cookie') || '').split(';')[0];

describe('Company workspace with a Writers team', () => {
  beforeEach(async () => {
    await migrate(); await migrateDb(CO());
    for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], CW());
    resetEnsureCache(); clearWorkspaceCache(); clearWorkspaceSettingsCache();
  });

  it('adds a Writers team from the pool; the owner runs both teams; Writers candidates sign in on /writers', async () => {
    expect((await plat('/workspaces', { slug: 'acme', name: 'Acme', contactEmail: 'owner@acme.com' })).status).toBe(200);
    const list = await (await call('https://talo.test/api/platform/workspaces', { headers: { Authorization: `Bearer ${KEY}` } })).json<any>();
    expect(list.freeWriters).toEqual(['DB_CW_ACME']);
    expect((await plat('/workspaces/acme/writers', { binding: 'DB_CO_ACME' })).status).toBe(400); // not a Writers database
    expect(await (await plat('/workspaces/acme/writers', {})).json()).toMatchObject({ ok: true, binding: 'DB_CW_ACME' });
    expect((await plat('/workspaces/acme/writers', {})).status).toBe(409); // already has one
    clearWorkspaceCache();

    const inv = await (await plat('/workspaces/acme/owner-invite', { email: 'owner@acme.com' })).json<any>();
    const acc = await call('https://acme.talo.test/api/admin/auth/invite/accept', jpost({ token: inv.link.split('#invite=')[1], name: 'Owner', password: 'acme-owner-pass-123' }));
    expect(acc.status).toBe(200);
    const co = cookieOf(acc);
    const cfg = await (await call('https://acme.talo.test/api/admin/config', { headers: { Cookie: co } })).json<any>();
    expect(cfg.owner).toBe(true);
    expect(cfg.teams.map((t: any) => t.id)).toEqual(['support', 'writers']);
    expect((await call('https://acme.talo.test/api/admin/team', jpost({ team: 'writers' }, { Cookie: co }))).status).toBe(200);
    expect((await (await call('https://acme.talo.test/api/admin/config', { headers: { Cookie: co } })).json<any>()).team).toBe('docs');
    // Company settings stay in the main database, whichever team is open.
    const put = await call('https://acme.talo.test/api/admin/workspace-settings', { method: 'PUT', headers: { Cookie: co, 'Content-Type': 'application/json' }, body: JSON.stringify({ openaiKey: 'sk-acme-own-key-0123456789abcdef' }) });
    expect(put.status).toBe(200);
    expect(await CO().prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'workspace'").first('n')).toBe(1);
    // A Writers candidate (in the Writers database) signs in on the company's /writers page.
    await CW().prepare("INSERT INTO candidates (id, email, name, resume_r2_key, resume_filename, status) VALUES ('w1', 'w1@college.edu', 'Writer', 'r/w1.pdf', 'r.pdf', 'part2_ready')").run();
    expect((await call('https://acme.talo.test/api/writers/candidate/login', jpost({ email: 'w1@college.edu' }))).status).toBe(200);
    expect((await call('https://acme.talo.test/api/candidate/login', jpost({ email: 'w1@college.edu' }))).status).not.toBe(200); // not a Support candidate
    // Hevo's own databases are never touched.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'workspaces'").first('n')).toBe(1);
  });
});
