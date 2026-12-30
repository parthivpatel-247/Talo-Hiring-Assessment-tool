import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import { enrichQuestion, aiModel } from '../src/lib/openai';
import { openAiReply } from './helpers';

/** The model change (gpt-4o-mini retires on 14 Jan 2027): fallback model, and parameters a newer model refuses. */
const E = (extra: Record<string, string> = {}) => ({ ...env, OPENAI_MODEL: 'gpt-6-luna', OPENAI_FALLBACK_MODEL: 'gpt-4o-mini', ...extra }) as any;
const OK = openAiReply({ sample_data: 's', expected_output: 'e', rubric: 'r', hint: 'h', checkpoints: null, test_inputs: null });

describe('AI model', () => {
  beforeEach(() => { fetchMock.activate(); fetchMock.disableNetConnect(); });
  afterEach(() => { fetchMock.deactivate(); });

  it('defaults to gpt-6-luna', () => {
    expect(aiModel({ ...env, OPENAI_MODEL: '' } as any)).toBe('gpt-6-luna');
  });

  it('falls back when the model is refused, and drops a temperature the model rejects', async () => {
    const sent: any[] = [];
    let n = 0;
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((o) => {
      const b = JSON.parse(String(o.body)); sent.push(b); n++;
      if (n === 1) return { statusCode: 400, data: { error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } } };
      if (n === 2) return { statusCode: 404, data: { error: { code: 'model_not_found', message: 'The model `gpt-6-luna` does not exist or you do not have access to it.' } } };
      return { statusCode: 200, data: OK };
    }).times(3);
    const r = await enrichQuestion(E(), 'sql', 'Count rows.', 'SELECT COUNT(*) FROM t');
    expect(r.rubric).toBe('r');
    expect(sent.map((b) => [b.model, 'temperature' in b])).toEqual([['gpt-6-luna', true], ['gpt-6-luna', false], ['gpt-4o-mini', false]]);
  });

  it('without a fallback, a refused model is an error that names the model', async () => {
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(404, { error: { code: 'model_not_found', message: 'The model does not exist' } });
    await expect(enrichQuestion(E({ OPENAI_FALLBACK_MODEL: '' }), 'sql', 'Count rows.', null)).rejects.toThrow(/check the model name/);
  });
});
