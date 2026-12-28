import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie } from './helpers';

/** Interview slots and booking (src/lib/booking.ts). */
const send = (cookie: string, body: unknown, method = 'POST'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const pub = (method: string, body?: unknown, t?: string): Promise<Response> =>
  req(method === 'GET' ? `/api/booking?t=${encodeURIComponent(t || '')}` : '/api/booking', method === 'GET' ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Interview slot booking', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate(); await seedQuestions(); mgr = await adminCookie();
    await seedCandidate('b1', 'b1@x.com', 'shortlisted'); await seedCandidate('b2', 'b2@x.com', 'shortlisted'); await seedCandidate('b3', 'b3@x.com', 'evaluated');
  });
  const tomorrow = () => new Date(Date.now() + 86400_000).toISOString();

  it('managers add slots; a shortlisted candidate books, changes and cancels; others are refused', async () => {
    expect((await req('/api/admin/slots', send(await panelCookie(), { startsAt: tomorrow(), minutes: 30 }))).status).toBe(403);
    expect((await req('/api/admin/slots', send(mgr, { startsAt: '2020-01-01T10:00:00Z', minutes: 30 }))).status).toBe(400);
    expect((await req('/api/admin/slots', send(mgr, { startsAt: tomorrow(), minutes: 30, place: 'javascript:alert(1)' }))).status).toBe(400);
    expect(await (await req('/api/admin/slots', send(mgr, { startsAt: tomorrow(), minutes: 30, count: 3, interviewer: 'Priya', place: 'https://meet.example.com/x' }))).json()).toMatchObject({ added: 3 });
    const slots = (await (await req('/api/admin/slots', { headers: { Cookie: mgr } })).json<any>()).slots;
    expect(slots).toHaveLength(3);
    expect(Date.parse(slots[1].starts_at) - Date.parse(slots[0].starts_at)).toBe(30 * 60_000);

    expect((await req('/api/admin/candidates/b3/booking-link', send(mgr, {}))).status).toBe(409); // not shortlisted
    const l1 = await (await req('/api/admin/candidates/b1/booking-link', send(mgr, {}))).json<any>();
    const t1 = l1.link.split('#t=')[1];
    const t2 = (await (await req('/api/admin/candidates/b2/booking-link', send(mgr, {}))).json<any>()).link.split('#t=')[1];
    expect((await pub('GET', undefined, t1.slice(0, -2) + 'xx')).status).toBe(404); // tampered
    const v = await (await pub('GET', undefined, t1)).json<any>();
    expect(v.free).toHaveLength(3);
    expect(v.free[0].place).toBeUndefined(); // the place is shown only once booked
    expect(v.booked).toBeNull();

    expect((await pub('POST', { t: t1, slotId: slots[0].id })).status).toBe(200);
    expect((await pub('POST', { t: t2, slotId: slots[0].id })).status).toBe(409); // taken
    const mine = await (await pub('GET', undefined, t1)).json<any>();
    expect(mine.booked).toMatchObject({ id: slots[0].id, place: 'https://meet.example.com/x' });
    expect(mine.free).toHaveLength(2);
    // Booking moved b1 to Interview, with a history line.
    const stages = await (await req('/api/admin/candidates/b1/stages', { headers: { Cookie: mgr } })).json<any>();
    expect(stages.stage).toBe('interview');
    expect(stages.history.at(-1)).toMatchObject({ stage: 'interview', by: 'The candidate' });
    // Change to another slot: the old one is free again.
    expect((await pub('POST', { t: t1, slotId: slots[2].id })).status).toBe(200);
    const after = (await (await req('/api/admin/slots', { headers: { Cookie: mgr } })).json<any>()).slots;
    expect(after.filter((s: any) => s.candidate_id === 'b1').map((s: any) => s.id)).toEqual([slots[2].id]);
    expect(after.find((s: any) => s.id === slots[0].id).candidate_id).toBeNull();
    // Cancel.
    expect(await (await pub('DELETE', { t: t1 })).json()).toMatchObject({ booked: null });
    // Not selected: the link stops working.
    await req('/api/admin/candidates/b1/stage', send(mgr, { stage: 'not_selected' }));
    expect((await pub('GET', undefined, t1)).status).toBe(410);
  });

  it('removing a booked slot or deleting the candidate frees things up', async () => {
    await req('/api/admin/slots', send(mgr, { startsAt: tomorrow(), minutes: 45, count: 2 }));
    const slots = (await (await req('/api/admin/slots', { headers: { Cookie: mgr } })).json<any>()).slots;
    const t2 = (await (await req('/api/admin/candidates/b2/booking-link', send(mgr, {}))).json<any>()).link.split('#t=')[1];
    await pub('POST', { t: t2, slotId: slots[1].id });
    expect(await (await req(`/api/admin/slots/${slots[1].id}`, { method: 'DELETE', headers: { Cookie: mgr } })).json()).toMatchObject({ wasBooked: true });
    await pub('POST', { t: t2, slotId: slots[0].id });
    expect((await req('/api/admin/candidates/b2', { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect(await env.DB.prepare('SELECT candidate_id FROM interview_slots WHERE id = ?').bind(slots[0].id).first('candidate_id')).toBeNull();
  });
});
