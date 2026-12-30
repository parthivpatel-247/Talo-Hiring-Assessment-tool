import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, migrateDb, openAiReply } from './helpers';
import { clearWorkspaceCache } from '../src/lib/workspaces';
import { clearWorkspaceSettingsCache } from '../src/lib/workspace-settings';
import { cleanLimits, DEFAULT_LIMITS } from '../src/lib/workspace-limits';
import { MAILTO_ONLY_PDF_B64 as PDF_B64 } from './fixtures/resumes';

/** Company workspaces switched on: the Platform page, sign-up requests, a database pool and limits. */
const CO = () => env.DB_WRITERS as D1Database; // stands in for a company's database (as in workspaces.test.ts)
const ON = (extra: Record<string, unknown> = {}) => ({ ...env, DB_WRITERS: undefined, DB_CO_POOL1: CO(), WORKSPACES_ENABLED: 'true', WORKSPACE_BASE_DOMAIN: 'talo.test', ...extra }) as any;

async function call(host: string, path: string, init: RequestInit = {}, e: any = ON()): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://${host}${path}`, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const send = (body: unknown, cookie = '', method = 'POST'): RequestInit => ({ method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const cookieOf = (r: Response) => (r.headers.get('Set-Cookie') || '').split(';')[0];
async function hevoOwner(e: any = ON()): Promise<string> {
  return cookieOf(await call('talo.test', '/api/admin/login', send({ email: 'admin@test.local', password: 'test-admin-pass' }), e));
}
function pdfFile(name: string) { return new File([Uint8Array.from(atob(PDF_B64), (c) => c.charCodeAt(0))], name, { type: 'application/pdf' }); }

describe('Company workspaces: Platform page, sign-ups and limits', () => {
  beforeEach(async () => { await migrate(); clearWorkspaceCache(); clearWorkspaceSettingsCache(); });

  it('limits are cleaned', () => {
    expect(cleanLimits({ candidatesPerMonth: '50', staff: -1, aiCallsPerMonth: 'x' })).toEqual({ ...DEFAULT_LIMITS, candidatesPerMonth: 50 });
    expect(cleanLimits({ staff: 99999999 }).staff).toBe(1000);
  });

  it('only the owner sees the Platform page; it shows setup state before the domain is set', async () => {
    const offEnv = ON({ WORKSPACE_BASE_DOMAIN: '' });
    const own = await hevoOwner(offEnv);
    expect((await (await call('talo.test', '/api/admin/config', { headers: { Cookie: own } }, offEnv)).json<any>()).platform).toBe(true);
    const r = await (await call('talo.test', '/api/admin/platform/workspaces', { headers: { Cookie: own } }, offEnv)).json<any>();
    expect(r).toMatchObject({ on: false, enabledFlag: true, baseDomain: null, free: ['DB_CO_POOL1'], workspaces: [] });
    expect((await call('talo.test', '/api/admin/platform/workspaces', send({ slug: 'acme', name: 'Acme' }, own), offEnv)).status).toBe(409);
    expect((await (await call('talo.test', '/api/signup', {}, offEnv)).json<any>()).open).toBe(false);
    // The panel login is not the owner.
    const panel = cookieOf(await call('talo.test', '/api/admin/login', send({ email: 'panel@test.local', password: 'test-panel-pass' }), offEnv));
    expect((await (await call('talo.test', '/api/admin/config', { headers: { Cookie: panel } }, offEnv)).json<any>()).platform).toBe(false);
    expect((await call('talo.test', '/api/admin/platform/workspaces', { headers: { Cookie: panel } }, offEnv)).status).toBe(403);
  });

  it('sign-up request → approve: a company on the next free database, its owner invited; the pool and limits', async () => {
    expect((await (await call('talo.test', '/api/signup')).json<any>()).open).toBe(true);
    expect((await call('acme.talo.test', '/api/signup')).status).toBe(404); // not a company yet
    // Validation, honeypot, duplicates.
    expect((await call('talo.test', '/api/signup', send({ company: 'Acme', name: 'Asha', email: 'nope' }))).status).toBe(400);
    expect((await call('talo.test', '/api/signup', send({ company: 'Acme', name: 'Asha', email: 'asha@acme.com', slug: 'www' }))).status).toBe(400);
    expect((await call('talo.test', '/api/signup', send({ company: 'Bot', name: 'B', email: 'b@bot.com', website: 'spam.example' }))).status).toBe(200);
    const ok = await call('talo.test', '/api/signup', send({ company: 'Acme Corp', name: 'Asha Rao', email: 'Asha@Acme.com', slug: 'acme', size: '100-500', note: 'Two drives a year' }));
    expect(ok.status).toBe(200);
    await call('talo.test', '/api/signup', send({ company: 'Acme Corp', name: 'Asha Rao', email: 'asha@acme.com' }));
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM workspace_requests').first('n')).toBe(1); // no bot row, no duplicate

    const own = await hevoOwner();
    let r = await (await call('talo.test', '/api/admin/platform/workspaces', { headers: { Cookie: own } })).json<any>();
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]).toMatchObject({ company: 'Acme Corp', email: 'asha@acme.com', slug: 'acme', size: '100-500', status: 'pending' });
    expect(r.free).toEqual(['DB_CO_POOL1']);
    // The pool database has no tables yet: approve refuses and says why.
    const reqId = r.requests[0].id;
    const noTables = await call('talo.test', `/api/admin/platform/requests/${reqId}/approve`, send({}, own));
    expect(noTables.status).toBe(409);
    expect((await noTables.json<any>()).error).toMatch(/migrations apply/);
    await migrateDb(CO());
    const ap = await (await call('talo.test', `/api/admin/platform/requests/${reqId}/approve`, send({}, own))).json<any>();
    expect(ap).toMatchObject({ ok: true, slug: 'acme', url: 'https://acme.talo.test/admin/' });
    expect(ap.link).toMatch(/^https:\/\/acme\.talo\.test\/admin\/#invite=/);
    r = await (await call('talo.test', '/api/admin/platform/workspaces', { headers: { Cookie: own } })).json<any>();
    expect(r.free).toEqual([]);
    expect(r.requests[0]).toMatchObject({ status: 'approved', decided_by: expect.any(String) });
    expect(r.workspaces[0]).toMatchObject({ slug: 'acme', name: 'Acme Corp', db_binding: 'DB_CO_POOL1', contact_email: 'asha@acme.com', ready: true, limits: DEFAULT_LIMITS, usage: { candidatesThisMonth: 0, staff: 1 } });
    // No more free databases.
    expect((await call('talo.test', '/api/admin/platform/workspaces', send({ slug: 'beta', name: 'Beta' }, own))).status).toBe(409);
    // A request for a taken address name is refused at sign-up.
    expect((await call('talo.test', '/api/signup', send({ company: 'Other', name: 'O', email: 'o@other.com', slug: 'acme' }))).status).toBe(409);

    // The company's manager signs up through the invite.
    const acc = await call('acme.talo.test', '/api/admin/auth/invite/accept', send({ token: ap.link.split('#invite=')[1], name: 'Asha Rao', password: 'acme-owner-pass-123' }));
    expect(acc.status).toBe(200);
    const co = cookieOf(acc);
    expect((await (await call('acme.talo.test', '/api/admin/config', { headers: { Cookie: co } })).json<any>()).platform).toBe(false);
    expect((await call('acme.talo.test', '/api/admin/platform/workspaces', { headers: { Cookie: co } })).status).toBe(403);

    // Limits: 2 candidates a month, 2 staff, 1 shared AI call.
    expect((await call('talo.test', '/api/admin/platform/workspaces/acme/limits', send({ limits: { candidatesPerMonth: 2, staff: 2, aiCallsPerMonth: 1 } }, own, 'PUT'))).status).toBe(200);
    clearWorkspaceCache();
    const fd = new FormData();
    for (const n of ['a.pdf', 'b.pdf', 'c.pdf']) fd.append('files', pdfFile(n));
    const up = await (await call('acme.talo.test', '/api/admin/resumes/upload', { method: 'POST', headers: { Cookie: co }, body: fd })).json<any>();
    expect(up.uploaded).toHaveLength(2);
    expect(up.skipped).toEqual([{ filename: 'c.pdf', reason: "over this workspace's monthly candidate limit" }]);
    expect((await call('acme.talo.test', '/api/admin/invites', send({ email: 'two@acme.com', role: 'member' }, co))).status).toBe(200);
    const third = await call('acme.talo.test', '/api/admin/invites', send({ email: 'three@acme.com', role: 'member' }, co));
    expect(third.status).toBe(409);
    expect((await third.json<any>()).error).toMatch(/allows 2 staff/);
    const ws = await (await call('acme.talo.test', '/api/admin/workspace-settings', { headers: { Cookie: co } })).json<any>();
    expect(ws).toMatchObject({ limits: { candidatesPerMonth: 2, staff: 2, aiCallsPerMonth: 1 }, usage: { candidatesThisMonth: 2, staff: 2 } });
    // Hevo's own site has no limits.
    const hfd = new FormData();
    for (const n of ['a.pdf', 'b.pdf', 'c.pdf']) hfd.append('files', pdfFile(n));
    expect((await (await call('talo.test', '/api/admin/resumes/upload', { method: 'POST', headers: { Cookie: own }, body: hfd })).json<any>()).uploaded).toHaveLength(3);
  });

  it("shared AI calls are counted against the company's allowance; its own key is not", async () => {
    await migrateDb(CO());
    const e = ON({ WORKSPACE_SHARED_AI: 'true' });
    const own = await hevoOwner(e);
    await call('talo.test', '/api/admin/platform/workspaces', send({ slug: 'acme', name: 'Acme', limits: { aiCallsPerMonth: 1 } }, own), e);
    const inv = await (await call('talo.test', '/api/admin/platform/workspaces/acme/owner-invite', send({ email: 'o@acme.com' }, own), e)).json<any>();
    const co = cookieOf(await call('acme.talo.test', '/api/admin/auth/invite/accept', send({ token: inv.link.split('#invite=')[1], name: 'O', password: 'acme-owner-pass-123' }), e));
    await CO().prepare("INSERT INTO question_bank (id, category, prompt, reference_answer, marks, difficulty, status, active) VALUES ('cq1', 'sql', 'Count rows.', 'SELECT COUNT(*) FROM t', 3, 'easy', 'active', 1)").run();
    fetchMock.activate(); fetchMock.disableNetConnect();
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, openAiReply({ sample_data: 's', expected_output: 'e', rubric: 'r', hint: 'h', checkpoints: null })).times(2);
    const enrich = () => call('acme.talo.test', '/api/admin/questions/cq1/enrich', { method: 'POST', headers: { Cookie: co } }, e);
    expect((await enrich()).status).toBe(200);
    const over = await enrich();
    expect(over.status).toBe(502);
    expect((await over.json<any>()).error).toMatch(/used its 1 AI calls/);
    expect((await (await call('acme.talo.test', '/api/admin/workspace-settings', { headers: { Cookie: co } }, e)).json<any>()).usage.aiCallsThisMonth).toBe(1);
    // With its own key, no allowance applies.
    await call('acme.talo.test', '/api/admin/workspace-settings', send({ openaiKey: 'sk-acme-own-key-0123456789abcdef' }, co, 'PUT'), e);
    expect((await enrich()).status).toBe(200);
  });

  it('decline, pause and resume are logged; decided requests are forgotten after 180 days', async () => {
    await call('talo.test', '/api/signup', send({ company: 'Zed', name: 'Z', email: 'z@zed.com' }));
    const own = await hevoOwner();
    const r = await (await call('talo.test', '/api/admin/platform/workspaces', { headers: { Cookie: own } })).json<any>();
    expect((await call('talo.test', `/api/admin/platform/requests/${r.requests[0].id}/decline`, send({}, own))).status).toBe(200);
    expect((await call('talo.test', `/api/admin/platform/requests/${r.requests[0].id}/decline`, send({}, own))).status).toBe(404);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'workspace_request_declined'").first('n')).toBe(1);
    await env.DB.prepare("UPDATE workspace_requests SET decided_at = '2020-01-01T00:00:00Z'").run();
    const { purgeSignupRequests } = await import('../src/lib/workspaces');
    await purgeSignupRequests(env);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM workspace_requests').first('n')).toBe(0);
  });
});
