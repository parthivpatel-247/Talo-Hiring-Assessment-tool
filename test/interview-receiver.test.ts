import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, seedQuestions, seedCandidate, adminCookie } from './helpers';
// The interview tool's side, as shipped for hevoio/hire-interview-tool.
// @ts-expect-error plain JavaScript module without types
import { createTaloReceiver } from '../integrations/interview-tool-receiver/src/talo-receiver.mjs';
// @ts-expect-error plain JavaScript module without types
import { memoryStore } from '../integrations/interview-tool-receiver/src/memory-store.mjs';

/** Contract test: Talo's real handoff against the receiver kit (integrations/interview-tool-receiver/). */
const KEY = 'tool-api-key-for-tests-0123', SECRET = 'webhook-secret-for-tests-0123456789';
const ON = { ...env, INTERVIEW_TOOL_URL: 'https://tool.test', INTERVIEW_TOOL_KEY: KEY, INTERVIEW_TOOL_WEBHOOK_SECRET: SECRET } as any;
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://talo.test' + path, init), ON, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe('Interview tool receiver kit ↔ Talo', () => {
  beforeEach(async () => {
    await migrate(); await seedQuestions();
    await seedCandidate('cand_k1', 'k1@x.com', 'shortlisted', 'NIT');
    fetchMock.activate(); fetchMock.disableNetConnect();
  });
  afterEach(() => { fetchMock.deactivate(); });

  it("Talo's Send is accepted once, and the kit's signed results land on the candidate's page", async () => {
    const created: any[] = [];
    const store = memoryStore();
    const receiver = createTaloReceiver({
      apiKey: KEY, webhookSecret: SECRET, taloOrigins: ['https://talo.test'], store, log: { error() {} },
      createInterview: async (c: any) => { created.push(c); return { id: 'iv_42', interviewUrl: 'https://tool.test/i/42' }; },
      // The kit calls Talo's real Worker.
      fetchImpl: (url: string, init: RequestInit) => call(new URL(url).pathname, init),
    });
    // fetchMock answers synchronously, so the kit's answer is worked out between two Sends.
    const seen: { headers: Record<string, string>; body: string }[] = [];
    let answer: { status: number; body: unknown } = { status: 503, body: { error: 'not yet' } };
    fetchMock.get('https://tool.test').intercept({ path: '/api/v1/talo/candidates', method: 'POST' })
      .reply((o) => { seen.push({ headers: o.headers as Record<string, string>, body: String(o.body) }); return { statusCode: answer.status, data: answer.body as object }; }).times(2);
    const mgr = await adminCookie();
    const send = () => call('/api/admin/candidates/cand_k1/interview-tool/send', { method: 'POST', headers: { Cookie: mgr } });
    await send(); // Talo's real request, recorded
    answer = await receiver.handleCandidate({ method: 'POST', headers: seen[0].headers, rawBody: seen[0].body });
    expect(answer.status).toBe(201);
    expect(await (await send()).json()).toMatchObject({ ok: true, status: 'invited', externalId: 'iv_42' }); // Talo takes the kit's answer
    const again = await receiver.handleCandidate({ method: 'POST', headers: seen[1].headers, rawBody: seen[1].body });
    expect(again).toEqual({ status: 200, body: { id: 'iv_42', status: 'invited', interview_url: 'https://tool.test/i/42' } });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ taloRef: 'support:cand_k1', email: 'k1@x.com', college: 'NIT', team: 'support' });

    expect(await receiver.notifyTalo('support:cand_k1', 'completed', { score: 8, maxScore: 10, verdict: 'Clear and calm', reportUrl: 'https://tool.test/c/42' })).toEqual({ ok: true, status: 200 });
    const h = await env.DB.prepare("SELECT status, score, max_score, verdict, report_url, external_id FROM interview_handoffs WHERE candidate_id = 'cand_k1'").first();
    expect(h).toEqual({ status: 'completed', score: 8, max_score: 10, verdict: 'Clear and calm', report_url: 'https://tool.test/c/42', external_id: 'iv_42' });
  });
});
