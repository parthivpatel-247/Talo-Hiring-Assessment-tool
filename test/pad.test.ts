import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { migrate, applySql, adminCookie, panelCookie } from './helpers';
import { ensureLiveSchema } from '../src/lib/live';
import { resetEnsureCache } from '../src/lib/db';

/** Live coding pad (src/lib/pad.ts): two sides, one editor, on the Free plan. */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const j = (method: string, body: unknown, headers: Record<string, string>): RequestInit => ({ method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('Live coding pad', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate();
    for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], env.DB_WRITERS as D1Database);
    resetEnsureCache();
    await ensureLiveSchema(env);
    await env.DB.prepare("INSERT INTO live_candidates (id, name, email, template_slug, level, focus_note, status, created_by, created_at, updated_at) VALUES ('lc1', 'Ravi K', 'ravi@x.com', 'senior-cxe', 'senior', '', 'active', 'm', 1, 1)").run();
    mgr = await adminCookie();
  });

  it('interviewer and candidate share one editor: versions, the pen, output, close, delete', async () => {
    const staff = { Cookie: mgr };
    // Panel members (not managers, not the interviewer) can't open one.
    expect((await call('/api/admin/live/pads', j('POST', { candidateId: 'lc1' }, { Cookie: await panelCookie() }))).status).toBe(403);
    expect((await call('/api/admin/live/pads', j('POST', { candidateId: 'nobody' }, staff))).status).toBe(404);
    const made = await (await call('/api/admin/live/pads', j('POST', { candidateId: 'lc1', lang: 'java', problem: 'Reverse a string.' }, staff))).json<any>();
    expect(made.link).toMatch(/\/pad\/#[A-Za-z0-9_-]{30,}$/);
    const token = made.link.split('#')[1];
    const cand = { 'X-Pad-Token': token };
    const S = (q = '') => call(`/api/admin/live/pads/${made.id}/state${q}`, { headers: staff });
    const C = (q = '') => call(`/api/pad/state${q}`, { headers: cand });

    expect((await call('/api/pad/state', { headers: { 'X-Pad-Token': 'x'.repeat(30) } })).status).toBe(401);
    const c0 = await (await C('?v=-1')).json<any>();
    expect(c0).toMatchObject({ version: 0, lang: 'java', problem: 'Reverse a string.', code: '', closed: false, pen: null });
    expect((await (await S()).json<any>()).candidateHere).toBe(true);

    // The candidate types: version 1, and the candidate holds the pen.
    expect(await (await call('/api/pad/edit', j('POST', { baseVersion: 0, code: 'class Main {}' }, cand))).json()).toEqual({ ok: true, version: 1 });
    // The interviewer, from the old version and while the pen is held: refused, gets the current code.
    const clash = await call(`/api/admin/live/pads/${made.id}/edit`, j('POST', { baseVersion: 0, code: 'mine' }, staff));
    expect(clash.status).toBe(409);
    expect(await clash.json()).toMatchObject({ conflict: true, version: 1, code: 'class Main {}', pen: 'candidate' });
    // Up to date but the pen is still the candidate's: refused too.
    expect((await call(`/api/admin/live/pads/${made.id}/edit`, j('POST', { baseVersion: 1, code: 'mine' }, staff))).status).toBe(409);
    await env.DB.prepare('UPDATE live_pads SET lease_until = 0').run(); // the pen is free after 4 s
    expect(await (await call(`/api/admin/live/pads/${made.id}/edit`, j('POST', { baseVersion: 1, code: 'class Main { }', problem: 'Reverse a string in place.' }, staff))).json()).toEqual({ ok: true, version: 2 });
    // The candidate can't change the problem; sees the interviewer's pen.
    const c2 = await (await C('?v=1')).json<any>();
    expect(c2).toMatchObject({ version: 2, code: 'class Main { }', problem: 'Reverse a string in place.', pen: 'interviewer' });
    expect((await (await C('?v=2')).json<any>()).code).toBeUndefined(); // nothing new: no code sent again
    // A run in the browser, shared.
    await call('/api/pad/output', j('POST', { output: 'olleh' }, cand));
    expect(await (await S()).json()).toMatchObject({ output: 'olleh', outputBy: 'candidate' });
    // Snapshots for review; a candidate can't close.
    expect((await (await call(`/api/admin/live/pads/${made.id}/history`, { headers: staff })).json<any>()).final.code).toBe('class Main { }');
    expect((await call('/api/pad/close', j('POST', {}, cand))).status).toBe(404);
    expect((await call(`/api/admin/live/pads/${made.id}/close`, j('POST', {}, staff))).status).toBe(200);
    await env.DB.prepare('UPDATE live_pads SET lease_until = 0').run();
    expect((await call('/api/pad/edit', j('POST', { baseVersion: 2, code: 'late' }, cand))).status).toBe(409);
    expect((await (await C()).json<any>()).closed).toBe(true);
    // Listed on the candidate; deleted with them.
    expect((await (await call('/api/admin/live/pads?candidate=lc1', { headers: staff })).json<any>()).pads).toHaveLength(1);
    expect((await call('/api/admin/live/candidates/lc1', { method: 'DELETE', headers: staff })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM live_pads').first('n')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM live_pad_snapshots').first('n')).toBe(0);
  });
});
