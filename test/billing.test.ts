import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { migrate, migrateDb } from './helpers';
import { clearWorkspaceCache } from '../src/lib/workspaces';
import { billFor, cleanPlan, DEFAULT_PLAN } from '../src/lib/billing';
import { MAILTO_ONLY_PDF_B64 as PDF_B64 } from './fixtures/resumes';

/** Bills for company workspaces (src/lib/billing.ts). */
const CO = () => env.DB_WRITERS as D1Database; // a company's database, as in workspace-platform.test.ts
const ON = () => ({ ...env, DB_WRITERS: undefined, DB_CO_POOL1: CO(), WORKSPACES_ENABLED: 'true', WORKSPACE_BASE_DOMAIN: 'talo.test' }) as any;
async function call(host: string, path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://${host}${path}`, init), ON(), ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const send = (body: unknown, cookie = '', method = 'POST'): RequestInit => ({ method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const cookieOf = (r: Response) => (r.headers.get('Set-Cookie') || '').split(';')[0];
const month = (d = 0) => { const t = new Date(); t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() + d); return t.toISOString().slice(0, 7); };

describe('Bills for company workspaces', () => {
  beforeEach(async () => { await migrate(); clearWorkspaceCache(); });

  it('plans are cleaned; a month costs the fee, candidates over the included ones, and shared AI calls', () => {
    expect(cleanPlan({ currency: 'usd', monthlyFee: '1000.555', perCandidate: -5, includedCandidates: '100' })).toEqual({ ...DEFAULT_PLAN, currency: 'USD', monthlyFee: 1000.56, includedCandidates: 100 });
    expect(cleanPlan({ currency: 'BTC' }).currency).toBe('INR');
    const plan = { currency: 'INR', monthlyFee: 5000, includedCandidates: 100, perCandidate: 40, aiPer1000: 150 };
    expect(billFor(plan, 80, 0)).toEqual({ amount: 5000, lines: [{ what: 'Monthly fee', amount: 5000 }] });
    expect(billFor(plan, 130, 2500).amount).toBe(5000 + 30 * 40 + 3 * 150);
  });

  it('candidates are counted as added (the clean-up does not lower the count); bills; paid months keep their figures; owner only', async () => {
    await migrateDb(CO());
    const own = cookieOf(await call('talo.test', '/api/admin/login', send({ email: 'admin@test.local', password: 'test-admin-pass' })));
    await call('talo.test', '/api/admin/platform/workspaces', send({ slug: 'acme', name: 'Acme', contactEmail: 'o@acme.com' }, own));
    const inv = await (await call('talo.test', '/api/admin/platform/workspaces/acme/owner-invite', send({ email: 'o@acme.com' }, own))).json<any>();
    const co = cookieOf(await call('acme.talo.test', '/api/admin/auth/invite/accept', send({ token: inv.link.split('#invite=')[1], name: 'O', password: 'acme-owner-pass-123' })));
    // A company manager can't see or change bills.
    expect((await call('acme.talo.test', '/api/admin/platform/bills', { headers: { Cookie: co } })).status).toBe(403);
    expect((await call('talo.test', '/api/admin/platform/workspaces/acme/billing', send({ plan: { monthlyFee: 1000, includedCandidates: 2, perCandidate: 50 } }, own, 'PUT'))).status).toBe(200);

    const fd = new FormData();
    for (const n of ['a.pdf', 'b.pdf', 'c.pdf']) fd.append('files', new File([Uint8Array.from(atob(PDF_B64), (c) => c.charCodeAt(0))], n, { type: 'application/pdf' }));
    expect((await (await call('acme.talo.test', '/api/admin/resumes/upload', { method: 'POST', headers: { Cookie: co }, body: fd })).json<any>()).uploaded).toHaveLength(3);
    // The 15-day clean-up removes candidates; the month's count stays.
    await CO().prepare('DELETE FROM candidates').run();
    let b = await (await call('talo.test', '/api/admin/platform/bills', { headers: { Cookie: own } })).json<any>();
    expect(b).toMatchObject({ month: month(), current: true, companies: 1 });
    expect(b.bills[0]).toMatchObject({ slug: 'acme', candidates: 3, aiCalls: 0, currency: 'INR', amount: 1050, paidAt: null });
    const ws = await (await call('acme.talo.test', '/api/admin/workspace-settings', { headers: { Cookie: co } })).json<any>();
    expect(ws.usage.candidatesThisMonth).toBe(3); // the allowance isn't given back either

    // This month can't be marked paid yet; last month can, and keeps its figures.
    expect((await call('talo.test', `/api/admin/platform/bills/acme/${month()}`, send({ paid: true }, own))).status).toBe(400);
    expect((await call('talo.test', `/api/admin/platform/bills?month=${month(1)}`, { headers: { Cookie: own } })).status).toBe(400);
    await CO().prepare("INSERT INTO workspace_usage (month, kind, n) VALUES (?, 'cand', 5)").bind(month(-1)).run();
    b = await (await call('talo.test', `/api/admin/platform/bills?month=${month(-1)}`, { headers: { Cookie: own } })).json<any>();
    expect(b.bills[0]).toMatchObject({ candidates: 5, amount: 1150 });
    expect(await (await call('talo.test', `/api/admin/platform/bills/acme/${month(-1)}`, send({ paid: true, note: '=INV-7' }, own))).json()).toMatchObject({ ok: true, amount: 1150 });
    await call('talo.test', '/api/admin/platform/workspaces/acme/billing', send({ plan: { monthlyFee: 9999 } }, own, 'PUT'));
    b = await (await call('talo.test', `/api/admin/platform/bills?month=${month(-1)}`, { headers: { Cookie: own } })).json<any>();
    expect(b.bills[0]).toMatchObject({ amount: 1150, note: '=INV-7' });
    expect(b.bills[0].paidAt).toBeTruthy();
    const csv = await (await call('talo.test', `/api/admin/platform/bills.csv?month=${month(-1)}`, { headers: { Cookie: own } })).text();
    expect(csv.split('\r\n')[1]).toMatch(/^Acme,acme,o@acme\.com,\d{4}-\d\d,5,0,INR,1150\.00,\d{4}-\d\d-\d\d,'=INV-7$/);
    // Undo.
    await call('talo.test', `/api/admin/platform/bills/acme/${month(-1)}`, send({ paid: false }, own));
    b = await (await call('talo.test', `/api/admin/platform/bills?month=${month(-1)}`, { headers: { Cookie: own } })).json<any>();
    expect(b.bills[0]).toMatchObject({ amount: 9999 + 3 * 50, paidAt: null });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action IN ('workspace_billing', 'bill_paid', 'bill_unpaid')").first('n')).toBe(4);
  });
});
