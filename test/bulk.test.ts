import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie } from './helpers';

/** Bulk Shortlist / Reject / Move stage (src/routes/admin-bulk.ts). */
const post = (cookie: string, body: unknown): RequestInit => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Bulk actions', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate(); await seedQuestions(); mgr = await adminCookie();
    for (let i = 1; i <= 5; i++) await seedCandidate(`b${i}`, `b${i}@x.com`, 'evaluated');
    await seedCandidate('b6', 'b6@x.com', 'in_progress'); // still testing
    await seedCandidate('b7', 'b7@x.com', 'rejected');
    await req('/api/admin/candidates', { headers: { Cookie: mgr } }); // adds the revoke columns
    await env.DB.prepare("UPDATE candidates SET status_before_revoke = 'in_progress', access_revoked = 1 WHERE id = 'b7'").run(); // revoked before grading
  });
  const bulk = (body: unknown, c = mgr) => req('/api/admin/candidates/bulk', post(c, body));

  it('shortlists and rejects only graded candidates, with history, in a fixed number of queries', async () => {
    expect((await bulk({ action: 'shortlist', ids: [] })).status).toBe(400);
    expect((await bulk({ action: 'shortlist', ids: Array.from({ length: 201 }, (_, i) => `x${i}`) })).status).toBe(400);
    expect((await bulk({ action: 'delete', ids: ['b1'] })).status).toBe(400);
    const r = await (await bulk({ action: 'shortlist', ids: ['b1', 'b2', 'b3', 'b6', 'b7', 'nobody', 'b1'] }, await panelCookie())).json<any>();
    expect(r).toEqual({ ok: true, changed: 3, already: 0, skipped: 3 });
    expect((await (await bulk({ action: 'shortlist', ids: ['b1', 'b4'] })).json<any>())).toMatchObject({ changed: 1, already: 1 });
    const st = (await env.DB.prepare("SELECT id, status FROM candidates ORDER BY id").all<any>()).results.map((x: any) => `${x.id}:${x.status}`);
    expect(st).toEqual(['b1:shortlisted', 'b2:shortlisted', 'b3:shortlisted', 'b4:shortlisted', 'b5:evaluated', 'b6:in_progress', 'b7:rejected']);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM candidate_stage_log WHERE stage = 'shortlisted'").first('n')).toBe(4);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'bulk_shortlist'").first('n')).toBe(2);

    // Stages: shortlisted only; then a reject clears the stage.
    expect(await (await bulk({ action: 'stage', stage: 'interview', note: 'Round 1', ids: ['b1', 'b2', 'b5'] })).json()).toMatchObject({ changed: 2, already: 0, skipped: 1 });
    expect(await (await bulk({ action: 'stage', stage: 'interview', ids: ['b1'] })).json()).toMatchObject({ changed: 0, already: 1 });
    expect((await bulk({ action: 'stage', stage: 'boss', ids: ['b1'] })).status).toBe(400);
    expect(await env.DB.prepare("SELECT note FROM candidate_stage_log WHERE candidate_id = 'b2' AND stage = 'interview'").first('note')).toBe('Round 1');
    expect(await (await bulk({ action: 'reject', ids: ['b1', 'b7'] })).json()).toMatchObject({ changed: 1, already: 1 });
    expect(await env.DB.prepare("SELECT stage FROM candidates WHERE id = 'b1'").first('stage')).toBeNull();
    expect(await env.DB.prepare("SELECT status_before_revoke FROM candidates WHERE id = 'b7'").first('status_before_revoke')).toBe('in_progress'); // untouched
  });

  it('handles 200 at once within the Free plan request limits', async () => {
    const stmts = Array.from({ length: 200 }, (_, i) => env.DB.prepare("INSERT INTO candidates (id, email, name, resume_r2_key, status) VALUES (?, ?, 'N', 'r', 'evaluated')").bind(`m${i}`, `m${i}@x.com`));
    await env.DB.batch(stmts);
    const r = await (await bulk({ action: 'shortlist', ids: Array.from({ length: 200 }, (_, i) => `m${i}`) })).json<any>();
    expect(r.changed).toBe(200);
  });
});
