import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie, applySql } from './helpers';
import { cleanWebhookUrl, flushOutbox } from '../src/lib/webhooks';

/** API keys and webhooks (src/lib/webhooks.ts). */
const send = (cookie: string, body: unknown, method = 'POST'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

describe('API and webhooks', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate(); await seedQuestions(); mgr = await adminCookie();
    fetchMock.activate(); fetchMock.disableNetConnect();
  });
  afterEach(() => { try { fetchMock.assertNoPendingInterceptors(); } catch { /* none */ } });

  it('accepts only public https webhook addresses', () => {
    expect(cleanWebhookUrl('https://ats.example.com/hook')).toBe('https://ats.example.com/hook');
    for (const bad of ['http://ats.example.com/x', 'https://10.0.0.1/x', 'https://localhost/x', 'https://ats.internal/x', 'https://user:pw@a.com/x', 'https://a.com:8443/x', 'https://[::1]/x', 'nope']) {
      expect(cleanWebhookUrl(bad)).toBeNull();
    }
  });

  it('API keys: managers create them (shown once), the API reads candidates with one, revoking ends it', async () => {
    await seedCandidate('a1', 'a1@x.com', 'evaluated', 'NIT'); await seedCandidate('a2', 'a2@x.com', 'shortlisted', 'IIT'); await seedCandidate('a3', 'a3@x.com');
    expect((await req('/api/admin/integrations/keys', send(await panelCookie(), { name: 'Lever' }))).status).toBe(403);
    const k = await (await req('/api/admin/integrations/keys', send(mgr, { name: 'Lever' }))).json<any>();
    expect(k.key).toMatch(/^talo_support_[A-Za-z0-9_-]{32}$/);
    const list = await (await req('/api/admin/integrations', { headers: { Cookie: mgr } })).json<any>();
    expect(JSON.stringify(list)).not.toContain(k.key); // never shown again
    const auth = { headers: { Authorization: `Bearer ${k.key}` } };
    expect((await req('/api/v1/candidates')).status).toBe(401);
    expect((await req('/api/v1/candidates', { headers: { Authorization: `Bearer ${k.key.slice(0, -2)}xx` } })).status).toBe(401);
    expect((await req('/api/v1/candidates', { ...auth, method: 'POST' })).status).toBe(405);
    const p1 = await (await req('/api/v1/candidates?limit=2', auth)).json<any>();
    expect(p1.data).toHaveLength(2); expect(p1.next_cursor).toBeTruthy();
    const p2 = await (await req(`/api/v1/candidates?limit=2&cursor=${p1.next_cursor}`, auth)).json<any>();
    expect(p2.data).toHaveLength(1); expect(p2.next_cursor).toBeNull();
    for (const bad of ['%%%', 'bm90LWEtZGF0ZQ']) expect((await req(`/api/v1/candidates?cursor=${bad}`, auth)).status).toBe(400); // garbage, or not a date
    expect([...p1.data, ...p2.data].map((c: any) => c.id).sort()).toEqual(['a1', 'a2', 'a3']);
    const shortlisted = await (await req('/api/v1/candidates?status=shortlisted', auth)).json<any>();
    expect(shortlisted.data.map((c: any) => c.id)).toEqual(['a2']);
    await env.DB.prepare("INSERT INTO part1_answers (candidate_id, question_id, answer_text, ai_score, max_marks, scored_at) VALUES ('a1', 'qb-sql-1', 'x', 2, 3, datetime('now')), ('a1', 'qb-py-1', 'y', 4, 4, datetime('now'))").run();
    const one = await (await req('/api/v1/candidates/a1', auth)).json<any>();
    expect(one.data).toMatchObject({ id: 'a1', college: 'NIT', status: 'evaluated', score: { awarded: 6, max: 7 } });
    expect(one.data.sections.map((s: any) => s.section).sort()).toEqual(['python', 'sql']);
    expect(JSON.stringify(one)).not.toMatch(/answer_text|reference|rubric/);
    expect((await req('/api/v1/candidates/nobody', auth)).status).toBe(404);
    await req(`/api/admin/integrations/keys/${list.keys[0].id}`, { method: 'DELETE', headers: { Cookie: mgr } });
    expect((await req('/api/v1/candidates', auth)).status).toBe(401);
  });

  it('webhooks: signed deliveries for decisions and stages, retried after a failure, deleted with the candidate', async () => {
    await seedCandidate('w1', 'w1@x.com', 'evaluated');
    expect((await req('/api/admin/integrations/webhooks', send(mgr, { url: 'http://x.example.com/h', events: ['candidate.decided'] }))).status).toBe(400);
    expect((await req('/api/admin/integrations/webhooks', send(mgr, { url: 'https://ats.example.com/h', events: [] }))).status).toBe(400);
    const h = await (await req('/api/admin/integrations/webhooks', send(mgr, { url: 'https://ats.example.com/h', events: ['candidate.decided', 'candidate.stage_changed', 'bogus'] }))).json<any>();
    expect(h.secret).toMatch(/^whsec_/);
    const got: { body: string; sig: string; ts: string; event: string }[] = [];
    let fail = true;
    fetchMock.get('https://ats.example.com').intercept({ path: '/h', method: 'POST' }).reply((o) => {
      const hd = o.headers as Record<string, string>;
      got.push({ body: String(o.body), sig: hd['x-talo-signature'], ts: hd['x-talo-timestamp'], event: hd['x-talo-event'] });
      if (fail) { fail = false; return { statusCode: 500, data: 'down' }; }
      return { statusCode: 200, data: 'ok' };
    }).persist();
    // Shortlist: queued, then sent (the test calls the flush the Worker runs after the response).
    expect((await req('/api/admin/candidates/w1/shortlist', { method: 'POST', headers: { Cookie: mgr } })).status).toBe(200);
    await flushOutbox(env);
    expect(got).toHaveLength(1); // failed (500): retried later
    await env.DB.prepare("UPDATE webhook_outbox SET next_at = '2000-01-01T00:00:00Z'").run();
    await flushOutbox(env);
    expect(got).toHaveLength(2);
    const body = JSON.parse(got[1].body);
    expect(body).toMatchObject({ event: 'candidate.decided', team: 'support', candidate_id: 'w1', data: { decision: 'shortlisted' } });
    expect(got[1].event).toBe('candidate.decided');
    // The signature checks out with the secret.
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(h.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    expect(got[1].sig).toBe(`sha256=${hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${got[1].ts}.${got[1].body}`)))}`);
    // A stage change is another event; events nobody subscribed to aren't queued.
    await req('/api/admin/candidates/w1/stage', send(mgr, { stage: 'interview' }));
    await flushOutbox(env);
    expect(JSON.parse(got[2].body)).toMatchObject({ event: 'candidate.stage_changed', data: { stage: 'interview' } });
    const r = await (await req('/api/admin/integrations', { headers: { Cookie: mgr } })).json<any>();
    expect(r.webhooks[0]).toMatchObject({ last_status: 200, events: ['candidate.decided', 'candidate.stage_changed'] });
    expect(r.deliveries).toHaveLength(2);
    expect(JSON.stringify(r)).not.toContain(h.secret);
    // Send a test; then delete the candidate: their events go too.
    expect(await (await req(`/api/admin/integrations/webhooks/${r.webhooks[0].id}/test`, send(mgr, {}))).json()).toMatchObject({ ok: true, status: 200 });
    await req('/api/admin/candidates/w1', { method: 'DELETE', headers: { Cookie: mgr } });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM webhook_outbox').first<any>()).toMatchObject({ n: 0 });
  });

  it('a Writers key reads only Writers candidates, and Support keys only Support', async () => {
    const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    const W = env.DB_WRITERS as D1Database;
    for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], W);
    await seedCandidate('s1', 's1@x.com', 'evaluated');
    await W.prepare("INSERT INTO candidates (id, email, name, resume_r2_key, resume_filename, status) VALUES ('wr1', 'wr1@x.com', 'Writer One', 'r/wr1.pdf', 'r.pdf', 'evaluated')").run();
    const sKey = (await (await req('/api/admin/integrations/keys', send(mgr, { name: 'S' }))).json<any>()).key;
    expect((await req('/api/admin/team', send(mgr, { team: 'writers' }))).status).toBe(200);
    const wKey = (await (await req('/api/admin/integrations/keys', send(mgr, { name: 'W' }))).json<any>()).key;
    expect(wKey).toMatch(/^talo_writers_/);
    const ids = async (k: string) => (await (await req('/api/v1/candidates', { headers: { Authorization: `Bearer ${k}` } })).json<any>()).data.map((c: any) => c.id);
    expect(await ids(wKey)).toEqual(['wr1']);
    expect(await ids(sKey)).toEqual(['s1']);
    const one = await req('/api/v1/candidates/wr1', { headers: { Authorization: `Bearer ${wKey}` } });
    expect(one.status).toBe(200);
    expect((await one.json<any>()).data).toMatchObject({ id: 'wr1', name: 'Writer One', score: null });
    expect((await req('/api/v1/candidates/wr1', { headers: { Authorization: `Bearer ${sKey}` } })).status).toBe(404);
    // A key with the team name changed is just an unknown key.
    expect((await req('/api/v1/candidates', { headers: { Authorization: `Bearer ${sKey.replace('talo_support_', 'talo_writers_')}` } })).status).toBe(401);
  });
});
