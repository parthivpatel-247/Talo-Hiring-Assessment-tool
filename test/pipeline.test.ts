import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie } from './helpers';
import { matchesStatusFilter, statusWithStage } from '../src/lib/pipeline';

/** Hiring stages after the test (src/lib/pipeline.ts). */
const post = (cookie: string, body: unknown = {}): RequestInit => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Hiring stages', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate(); await seedQuestions(); mgr = await adminCookie();
    fetchMock.activate(); fetchMock.disableNetConnect();
    await req('/api/admin/features', post(mgr, { interviewGuide: false })); // no AI interview guide on shortlist
    await seedCandidate('s1', 's1@x.com', 'evaluated', 'IIT');
    await seedCandidate('s2', 's2@x.com', 'evaluated', 'NIT');
  });
  const stage = (c: string, id: string, body: unknown) => req(`/api/admin/candidates/${id}/stage`, post(c, body));
  const hist = async (id: string) => (await req(`/api/admin/candidates/${id}/stages`, { headers: { Cookie: mgr } })).json<any>();

  it('moves a shortlisted candidate through the stages, with who and a note', async () => {
    expect((await stage(mgr, 's1', { stage: 'interview' })).status).toBe(409); // not shortlisted yet
    expect((await req('/api/admin/candidates/s1/shortlist', post(mgr))).status).toBe(200);
    const panel = await panelCookie();
    expect((await stage(panel, 's1', { stage: 'interview', note: ' Round 1 on Monday ' })).status).toBe(200); // panel members too, like Shortlist
    expect((await stage(mgr, 's1', { stage: 'boss' })).status).toBe(400);
    expect((await stage(mgr, 's1', { stage: 'offer', note: 5 })).status).toBe(400);
    expect(await (await stage(mgr, 's1', { stage: 'interview' })).json()).toMatchObject({ unchanged: true });
    expect((await stage(mgr, 's1', { stage: 'offer', note: 'x'.repeat(900) })).status).toBe(200);
    expect((await stage(mgr, 's1', { stage: 'hired' })).status).toBe(200);
    const h = await hist('s1');
    expect(h.stage).toBe('hired');
    expect(h.history.map((x: any) => x.stage)).toEqual(['shortlisted', 'interview', 'offer', 'hired']);
    expect(h.history[1].note).toBe('Round 1 on Monday');
    expect(h.history[2].note).toHaveLength(500);
    expect(h.history.every((x: any) => x.by && x.at)).toBe(true);
    const list = await (await req('/api/admin/candidates', { headers: { Cookie: mgr } })).json<any>();
    expect(list.candidates.find((c: any) => c.id === 's1')).toMatchObject({ status: 'shortlisted', stage: 'hired' });
    expect(list.candidates.find((c: any) => c.id === 's2').stage).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'stage'").first('n')).toBe(3);
    // Back to plain Shortlisted.
    expect((await stage(mgr, 's1', { stage: 'shortlisted' })).status).toBe(200);
    expect((await hist('s1')).stage).toBeNull();
  });

  it('a reject clears the stage; exports show and filter by it', async () => {
    for (const id of ['s1', 's2']) await req(`/api/admin/candidates/${id}/shortlist`, post(mgr));
    await stage(mgr, 's1', { stage: 'offer' });
    const csv = await (await req('/api/admin/export.csv?status=offer', { headers: { Cookie: mgr } })).text();
    expect(csv).toContain('s1@x.com'); expect(csv).not.toContain('s2@x.com');
    expect(csv).toContain('shortlisted · Offer');
    expect((await req('/api/admin/candidates/s1/reject', post(mgr))).status).toBe(200);
    const h = await hist('s1');
    expect(h.stage).toBeNull();
    expect(h.history.map((x: any) => x.stage)).toEqual(['shortlisted', 'offer', 'rejected']);
    expect((await stage(mgr, 's1', { stage: 'interview' })).status).toBe(409);
    expect(matchesStatusFilter({ status: 'shortlisted', stage: 'hired' }, 'shortlisted')).toBe(true);
    expect(matchesStatusFilter({ status: 'rejected', stage: 'hired' }, 'hired')).toBe(false);
    expect(statusWithStage({ status: 'evaluated', stage: 'hired' })).toBe('evaluated');
  });

  it('history goes with the candidate and with the nightly clean-up', async () => {
    for (const id of ['s1', 's2']) await req(`/api/admin/candidates/${id}/shortlist`, post(mgr));
    expect((await req('/api/admin/candidates/s1', { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM candidate_stage_log WHERE candidate_id = 's1'").first('n')).toBe(0);
    await env.DB.prepare("UPDATE candidates SET created_at = datetime('now', '-30 days')").run();
    const ctx = createExecutionContext();
    await worker.scheduled!({} as ScheduledController, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM candidate_stage_log').first('n')).toBe(0);
  });
});
