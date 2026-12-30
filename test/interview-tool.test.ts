import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, seedQuestions, seedCandidate, adminCookie, panelCookie } from './helpers';

/** Handoff to the interview tool (src/lib/interview-tool.ts, docs/INTERVIEW-TOOL-API.md). */
const SECRET = 'webhook-secret-for-tests-0123456789';
const ON = { ...env, INTERVIEW_TOOL_URL: 'https://tool.test/', INTERVIEW_TOOL_KEY: 'tool-key', INTERVIEW_TOOL_WEBHOOK_SECRET: SECRET } as any;

async function call(path: string, init: RequestInit = {}, e: any = ON): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://talo.test' + path, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
async function sign(body: string, ts = Math.floor(Date.now() / 1000), secret = SECRET) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${body}`))), (b) => b.toString(16).padStart(2, '0')).join('');
  return { 'Content-Type': 'application/json', 'X-Talo-Timestamp': String(ts), 'X-Talo-Signature': `sha256=${sig}` };
}
const hook = async (payload: unknown, ts?: number, secret?: string) => {
  const body = JSON.stringify(payload);
  return call('/api/integrations/interview-tool/result', { method: 'POST', body, headers: await sign(body, ts, secret) });
};

describe('Interview tool handoff', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate(); await seedQuestions(); mgr = await adminCookie();
    await seedCandidate('t1', 't1@x.com', 'shortlisted', 'IIT');
    await seedCandidate('t2', 't2@x.com', 'evaluated');
    fetchMock.activate(); fetchMock.disableNetConnect();
  });
  afterEach(() => { try { fetchMock.assertNoPendingInterceptors(); } catch { /* none */ } });
  const send = (id: string, cookie = mgr, e: any = ON) => call(`/api/admin/candidates/${id}/interview-tool/send`, { method: 'POST', headers: { Cookie: cookie } }, e);

  it('is off until all three secrets are set', async () => {
    expect(await (await call('/api/admin/interview-tool', { headers: { Cookie: mgr } }, env)).json()).toEqual({ on: false });
    expect((await send('t1', mgr, env)).status).toBe(409);
    expect((await send('t1', mgr, { ...ON, INTERVIEW_TOOL_URL: 'http://tool.test' })).status).toBe(409); // https only
    expect((await call('/api/integrations/interview-tool/result', { method: 'POST', body: '{}' }, env)).status).toBe(404);
  });

  it('sends a shortlisted candidate once, moves them to Interview, and takes signed results', async () => {
    const bodies: any[] = []; const heads: any[] = [];
    fetchMock.get('https://tool.test').intercept({ path: '/api/v1/talo/candidates', method: 'POST' })
      .reply((o) => { bodies.push(JSON.parse(String(o.body))); heads.push(o.headers); return { statusCode: 201, data: { id: 'c_9', status: 'invited', interview_url: 'javascript:alert(1)' } }; }).times(2);
    expect((await send('t1', await panelCookie())).status).toBe(403); // managers only
    expect((await send('t2')).status).toBe(409); // not shortlisted
    const r = await send('t1');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, status: 'invited', externalId: 'c_9' });
    expect(bodies[0]).toMatchObject({ talo_ref: 'support:t1', team: 'support', candidate: { email: 't1@x.com', college: 'IIT' }, callback_url: 'https://talo.test/api/integrations/interview-tool/result' });
    expect(JSON.stringify(heads[0])).toContain('support:t1'); // Idempotency-Key
    expect(JSON.stringify(heads[0])).toContain('Bearer tool-key');
    const stages = await (await call('/api/admin/candidates/t1/stages', { headers: { Cookie: mgr } })).json<any>();
    expect(stages.stage).toBe('interview');
    expect(stages.history.at(-1)).toMatchObject({ stage: 'interview', note: 'Sent to the interview tool' });
    // Sending again: same reference, no second stage line.
    expect((await send('t1')).status).toBe(200);
    expect(bodies[1].talo_ref).toBe('support:t1');
    expect((await (await call('/api/admin/candidates/t1/stages', { headers: { Cookie: mgr } })).json<any>()).history.filter((h: any) => h.stage === 'interview')).toHaveLength(1);

    // Results: signature, window, order, links.
    const now = Math.floor(Date.now() / 1000);
    expect((await hook({ talo_ref: 'support:t1', event: 'completed' }, now, 'wrong-secret')).status).toBe(401);
    expect((await hook({ talo_ref: 'support:t1', event: 'completed' }, now - 600)).status).toBe(401);
    expect((await hook({ talo_ref: 'support:t1', event: 'hired' }, now)).status).toBe(400);
    expect((await hook({ talo_ref: 'support:t2', event: 'invited' }, now)).status).toBe(404); // never sent
    expect((await hook({ talo_ref: 'support:t1', event: 'completed', score: 7.5, max_score: 10, verdict: ' Strong on SQL ', report_url: 'https://tool.test/c/9' }, now)).status).toBe(200);
    expect(await (await hook({ talo_ref: 'support:t1', event: 'started' }, now - 60)).json()).toMatchObject({ ignored: expect.any(String) });
    expect((await hook({ talo_ref: 'support:t1', event: 'completed', report_url: 'javascript:alert(1)' }, now + 1)).status).toBe(200);
    const h = (await (await call('/api/admin/candidates/t1/interview-tool', { headers: { Cookie: await panelCookie() } })).json<any>()).handoff;
    expect(h).toMatchObject({ status: 'completed', score: 7.5, max_score: 10, verdict: 'Strong on SQL', report_url: 'https://tool.test/c/9', external_id: 'c_9', interview_url: null });
    // A raw unsigned request is refused.
    expect((await call('/api/integrations/interview-tool/result', { method: 'POST', body: JSON.stringify({ talo_ref: 'support:t1', event: 'completed' }) })).status).toBe(401);
  });

  it('a failed send is shown and can be tried again; handoffs go with the candidate', async () => {
    fetchMock.get('https://tool.test').intercept({ path: '/api/v1/talo/candidates', method: 'POST' }).reply(500, { error: 'down' });
    const r = await send('t1');
    expect(r.status).toBe(502);
    const h = (await (await call('/api/admin/candidates/t1/interview-tool', { headers: { Cookie: mgr } })).json<any>()).handoff;
    expect(h).toMatchObject({ status: 'failed', last_error: expect.stringContaining('500') });
    expect((await (await call('/api/admin/candidates/t1/stages', { headers: { Cookie: mgr } })).json<any>()).stage).toBeNull();
    expect((await call('/api/admin/candidates/t1', { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM interview_handoffs').first('n')).toBe(0);
  });
});
