import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTaloReceiver, signHex } from '../src/talo-receiver.mjs';
import { memoryStore } from '../src/memory-store.mjs';

const KEY = 'tool-api-key-0123456789', SECRET = 'webhook-secret-0123456789abcdef';
const TALO = 'https://talo.example.com';
const CALLBACK = `${TALO}/api/integrations/interview-tool/result`;
const PDF = Buffer.from('%PDF-1.4\n% test\n').toString('base64');
const body = (over = {}) => JSON.stringify({
  talo_ref: 'support:cand_abc123', team: 'support',
  candidate: { name: 'Asha Rao', email: 'Asha@College.edu', college: 'IIT Bombay' },
  talo: { total: 31, max: 40, skills: ['SQL'] },
  resume: { filename: 'asha.pdf', content_type: 'application/pdf', base64: PDF },
  callback_url: CALLBACK, ...over,
});
const req = (raw, headers = {}) => ({ method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'idempotency-key': 'support:cand_abc123', ...headers }, rawBody: raw });

function setup(createInterview) {
  const store = memoryStore();
  const made = [];
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, init }); return { status: fetchImpl.next.shift() ?? 200 }; };
  fetchImpl.next = [];
  const r = createTaloReceiver({
    apiKey: KEY, webhookSecret: SECRET, taloOrigins: [TALO], store, fetchImpl, log: { error() {} },
    createInterview: createInterview || (async (c) => { made.push(c); return { id: `iv_${made.length}`, interviewUrl: 'https://tool.example.com/i/1' }; }),
  });
  return { r, store, made, sent, fetchImpl };
}

test('accepts a candidate once (idempotent), with the resume', async () => {
  const { r, made } = setup();
  const a = await r.handleCandidate(req(body()));
  assert.equal(a.status, 201);
  assert.deepEqual(a.body, { id: 'iv_1', status: 'invited', interview_url: 'https://tool.example.com/i/1' });
  assert.equal(made[0].email, 'asha@college.edu');
  assert.equal(made[0].team, 'support');
  assert.ok(made[0].resume.bytes.length > 5);
  const b = await r.handleCandidate(req(body()));
  assert.equal(b.status, 200);
  assert.equal(b.body.id, 'iv_1');
  assert.equal(made.length, 1); // never a second interview
});

test('two sends at the same moment make one interview', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const made = [];
  const { r } = setup(async (c) => { made.push(c); await gate; return { id: 'iv_1' }; });
  const p1 = r.handleCandidate(req(body()));
  const p2 = r.handleCandidate(req(body()));
  const second = await p2;
  assert.equal(second.status, 409);
  release();
  assert.equal((await p1).status, 201);
  assert.equal(made.length, 1);
});

test('refuses a wrong key, bad bodies, and a callback that is not Talo', async () => {
  const { r } = setup();
  assert.equal((await r.handleCandidate(req(body(), { authorization: 'Bearer nope' }))).status, 401);
  assert.equal((await r.handleCandidate({ method: 'GET', headers: {}, rawBody: '' })).status, 405);
  assert.equal((await r.handleCandidate(req('not json'))).status, 400);
  assert.equal((await r.handleCandidate(req(body({ talo_ref: 'x' })))).status, 400);
  assert.equal((await r.handleCandidate(req(body({ candidate: { email: 'nope' } })))).status, 400);
  assert.equal((await r.handleCandidate(req(body({ callback_url: 'https://evil.example.com/api/integrations/interview-tool/result' })))).status, 400);
  assert.equal((await r.handleCandidate(req(body({ callback_url: 'http://talo.example.com/api/integrations/interview-tool/result' })))).status, 400);
  assert.equal((await r.handleCandidate(req(body({ resume: { base64: Buffer.from('MZ not a pdf').toString('base64') } })))).status, 400);
  assert.equal((await r.handleCandidate(req(body(), { 'idempotency-key': 'support:other' }))).status, 400);
  assert.equal((await r.handleCandidate(req(body({ resume: null })))).status, 201); // no resume is fine
});

test('a failed create can be sent again', async () => {
  let fail = true;
  const { r } = setup(async () => { if (fail) throw new Error('db down'); return { id: 'iv_9' }; });
  assert.equal((await r.handleCandidate(req(body()))).status, 500);
  fail = false;
  assert.equal((await r.handleCandidate(req(body()))).status, 201);
});

test('notifies Talo, signed the way Talo checks it; retries 5xx, not 4xx', async () => {
  const { r, sent, fetchImpl, store } = setup();
  await r.handleCandidate(req(body()));
  const ok = await r.notifyTalo('support:cand_abc123', 'completed', { score: 7.5, maxScore: 10, verdict: 'Strong on SQL', reportUrl: 'https://tool.example.com/c/1' });
  assert.deepEqual(ok, { ok: true, status: 200 });
  const { url, init } = sent[0];
  assert.equal(url, CALLBACK);
  const payload = JSON.parse(init.body);
  assert.deepEqual(payload, { talo_ref: 'support:cand_abc123', event: 'completed', external_id: 'iv_1', score: 7.5, max_score: 10, verdict: 'Strong on SQL', report_url: 'https://tool.example.com/c/1' });
  const ts = init.headers['X-Talo-Timestamp'];
  assert.equal(init.headers['X-Talo-Signature'], `sha256=${await signHex(SECRET, `${ts}.${init.body}`)}`);
  assert.equal((await store.findByRef('support:cand_abc123')).status, 'completed');
  fetchImpl.next = [404];
  assert.deepEqual(await r.notifyTalo('support:cand_abc123', 'expired'), { ok: false, status: 404 });
  assert.equal(sent.length, 2);
  await assert.rejects(r.notifyTalo('support:cand_abc123', 'hired'));
  await assert.rejects(r.notifyTalo('support:unknown', 'started'));
});
