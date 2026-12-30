import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, adminCookie, panelCookie, openAiReply } from './helpers';
import { APP_VERSION } from '../src/version';

/** Site check (src/lib/site-check.ts): settings at a glance, a live AI call and a code-server run. */
const E = (extra: Record<string, unknown> = {}) => ({ ...env, OPENAI_MODEL: 'gpt-6-luna', OPENAI_FALLBACK_MODEL: 'gpt-4o-mini', ...extra }) as any;
async function call(path: string, init: RequestInit = {}, e: any = E()): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const post = (cookie: string): RequestInit => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });

describe('Site check', () => {
  let mgr = '';
  beforeEach(async () => { await migrate(); mgr = await adminCookie(); fetchMock.activate(); fetchMock.disableNetConnect(); });
  afterEach(() => { fetchMock.deactivate(); });

  it('managers see the settings (never a secret) and the version', async () => {
    expect((await call('/api/admin/site-check', { headers: { Cookie: await panelCookie() } })).status).toBe(403);
    const r = await (await call('/api/admin/site-check', { headers: { Cookie: mgr } })).json<any>();
    expect(r).toMatchObject({ version: APP_VERSION, ai: { key: true, model: 'gpt-6-luna', fallback: 'gpt-4o-mini' }, codeRunner: false, files: 'D1' });
    expect(JSON.stringify(r)).not.toContain('test-openai-key');
  });

  it('the AI test says which model answered, and when the fallback did', async () => {
    let n = 0;
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((o) => {
      n++;
      const model = JSON.parse(String(o.body)).model;
      if (n === 2 && model === 'gpt-6-luna') return { statusCode: 404, data: { error: { message: 'The model `gpt-6-luna` does not exist' } } };
      return { statusCode: 200, data: openAiReply({ ok: true }) };
    }).times(3);
    expect(await (await call('/api/admin/site-check/ai', post(mgr))).json()).toMatchObject({ ok: true, model: 'gpt-6-luna', fallbackUsed: false });
    expect(await (await call('/api/admin/site-check/ai', post(mgr))).json()).toMatchObject({ ok: true, model: 'gpt-4o-mini', configured: 'gpt-6-luna', fallbackUsed: true });
  });

  it('the code-server test runs a program', async () => {
    expect(await (await call('/api/admin/site-check/runner', post(mgr))).json()).toMatchObject({ ok: false });
    fetchMock.get('https://run.test').intercept({ path: '/api/v2/execute', method: 'POST' }).reply(200, { run: { stdout: '42\n', stderr: '', code: 0, signal: null } });
    const on = E({ CODE_RUNNER_URL: 'https://run.test', CODE_RUNNER_KEY: 'k'.repeat(32) });
    expect(await (await call('/api/admin/site-check/runner', post(mgr), on)).json()).toMatchObject({ ok: true });
  });
});
