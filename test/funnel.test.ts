import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie } from './helpers';
import { computeFunnel } from '../src/routes/admin-funnel';

/** Hiring funnel (src/routes/admin-funnel.ts). */
describe('Hiring funnel', () => {
  it('counts the furthest step each candidate reached, and time in each stage', () => {
    const day = 86_400_000, t0 = Date.parse('2026-12-01T00:00:00Z');
    const at = (d: number) => new Date(t0 + d * day).toISOString().replace('T', ' ').slice(0, 19);
    const f = computeFunnel([
      { id: 'a', college: 'IIT', status: 'part2_ready', stage: null, started: 0 },
      { id: 'b', college: 'IIT', status: 'in_progress', stage: null, started: 1 },
      { id: 'c', college: 'NIT', status: 'evaluated', stage: null, started: 1 },
      { id: 'd', college: 'NIT', status: 'shortlisted', stage: 'hired', started: 1 },
      { id: 'e', college: null, status: 'rejected', stage: null, started: 1 }, // rejected after an interview
      { id: 'g', college: null, status: 'shortlisted', stage: 'withdrew', started: 1 },
      { id: 'h', college: 'IIT', status: 'rejected', stage: null, started: 0, status_before_revoke: 'part2_ready' }, // revoked before testing
    ], [
      { candidate_id: 'd', stage: 'shortlisted', at: at(0) }, { candidate_id: 'd', stage: 'interview', at: at(2) },
      { candidate_id: 'd', stage: 'offer', at: at(5) }, { candidate_id: 'd', stage: 'hired', at: at(6) },
      { candidate_id: 'e', stage: 'shortlisted', at: at(0) }, { candidate_id: 'e', stage: 'interview', at: at(4) }, { candidate_id: 'e', stage: 'rejected', at: at(5) },
      { candidate_id: 'g', stage: 'shortlisted', at: at(1) }, { candidate_id: 'g', stage: 'withdrew', at: at(2) },
    ], t0 + 10 * day);
    expect(f.steps.map((s) => s.reached)).toEqual([7, 5, 4, 3, 2, 1, 1]);
    expect(f.total).toBe(7);
    expect(f.outcomes).toEqual({ rejected: 2, not_selected: 0, withdrew: 1 });
    expect(f.daysInStage.shortlisted).toEqual({ avg: 2.3, n: 3 }); // 2, 4 and 1 days
    expect(f.daysInStage.interview).toEqual({ avg: 2, n: 2 }); // 3 and 1
    expect(f.daysInStage.offer).toEqual({ avg: 1, n: 1 });
    expect(f.colleges.find((c) => c.college === 'Unassigned')!.reached).toEqual([2, 2, 2, 2, 1, 0, 0]);
    expect(f.colleges[0].college).toBe('IIT'); // biggest first, then by name
  });

  describe('route', () => {
    beforeEach(async () => { await migrate(); await seedQuestions(); });
    it('any staff role can read it; two queries', async () => {
      await seedCandidate('x1', 'x1@x.com', 'shortlisted', 'IIT');
      await req('/api/admin/candidates', { headers: { Cookie: await adminCookie() } }); // adds the stage columns
      await env.DB.prepare("UPDATE candidates SET stage = 'offer' WHERE id = 'x1'").run();
      const r = await req('/api/admin/funnel', { headers: { Cookie: await panelCookie() } });
      expect(r.status).toBe(200);
      const f = await r.json<any>();
      expect(f.steps.find((s: any) => s.key === 'offer').reached).toBe(1);
      expect(f.steps.find((s: any) => s.key === 'hired').reached).toBe(0);
      expect((await req('/api/admin/funnel')).status).toBe(401);
    });
  });
});
