import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce, newId } from './db';
import { emailConfigured, sendEmail, htmlEscape } from './email';
import { ensurePipeline } from './pipeline';
import { isMultiTeam, isTeamId, teamEnv, type TeamId } from './teams';
import { emitEvent } from './webhooks';

/**
 * Interview slot booking (both teams). Managers add interview slots (a time, length,
 * interviewer and place or meeting link); a shortlisted candidate gets a private link
 * (/book/#t=…) to pick one free slot, change it, or cancel. Booking moves them to the
 * Interview stage and emails both sides (if email is set up).
 *
 * The link is signed, not stored: HMAC of team, candidate and expiry with a key derived
 * from SESSION_SECRET, valid 14 days. Making a new link doesn't end the old one (they
 * point at the same candidate); rejecting the candidate does (only shortlisted
 * candidates can book).
 */
export const SLOT_LIMITS = { minMinutes: 10, maxMinutes: 240, maxSeries: 20, maxText: 300, changeCutoffMs: 2 * 3600_000 };
const LINK_DAYS = 14;
const TZ_DEFAULT = 'Asia/Kolkata';

export async function ensureSlots(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'interview_slots', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS interview_slots (
           id TEXT PRIMARY KEY,
           starts_at TEXT NOT NULL,
           minutes INTEGER NOT NULL,
           interviewer TEXT,
           place TEXT,
           candidate_id TEXT,
           booked_at TEXT,
           created_by TEXT,
           created_at TEXT NOT NULL DEFAULT (datetime('now')))`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_slots_time ON interview_slots(starts_at)'),
      env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_slots_candidate ON interview_slots(candidate_id) WHERE candidate_id IS NOT NULL'),
    ]);
  });
}

const b64u = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function sign(env: Env, text: string, purpose = 'booking'): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`${env.SESSION_SECRET}::${purpose}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)))).slice(0, 32);
}
function teamOf(env: Env): TeamId { return isTeamId(env.TEAM_ID) ? env.TEAM_ID : env.TEAM === 'docs' ? 'writers' : 'support'; }

export async function bookingToken(env: Env, candidateId: string): Promise<{ token: string; expiresAt: string }> {
  return signedToken(env, candidateId, 'booking', LINK_DAYS);
}
const readToken = (env: Env, token: unknown) => readSignedToken(env, token, 'booking');

/** A private candidate link token for one purpose ('booking', 'feedback'): signed, not stored. */
export async function signedToken(env: Env, candidateId: string, purpose: string, days: number): Promise<{ token: string; expiresAt: string }> {
  const exp = Math.floor(Date.now() / 1000) + days * 86400;
  const body = `${teamOf(env)}.${candidateId}.${exp}`;
  return { token: `${body}.${await sign(env, body, purpose)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/** The candidate a token names (team environment and id), or null. */
export async function readSignedToken(env: Env, token: unknown, purpose: string): Promise<{ tenv: Env; candidateId: string } | null> {
  if (typeof token !== 'string' || token.length > 300) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [team, id, exp, mac] = parts;
  if (!isTeamId(team) || !/^[\w-]{1,80}$/.test(id) || !/^\d{9,11}$/.test(exp) || Number(exp) < Date.now() / 1000) return null;
  const want = await sign(env, `${team}.${id}.${exp}`, purpose);
  if (want.length !== mac.length) return null;
  let d = 0; for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ mac.charCodeAt(i);
  if (d !== 0) return null;
  const tenv = isMultiTeam(env) ? teamEnv(env, team) : env;
  if (!isMultiTeam(env) && teamOf(env) !== team) return null;
  return { tenv, candidateId: id };
}

export function whenText(env: Env, iso: string, minutes: number): string {
  const tz = (env as unknown as { TIME_ZONE?: string }).TIME_ZONE || TZ_DEFAULT;
  try {
    const d = new Date(iso);
    const s = d.toLocaleString('en-IN', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    const zone = new Intl.DateTimeFormat('en-IN', { timeZone: tz, timeZoneName: 'short' }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value || tz;
    return `${s} ${zone} (${minutes} minutes)`;
  } catch { return `${iso} UTC (${minutes} minutes)`; }
}

const linkify = (s: string) => htmlEscape(s).replace(/https:\/\/[^\s<]+/g, (u) => `<a href="${u}">${u}</a>`);
async function mail(env: Env, to: string, subject: string, text: string, key: string): Promise<boolean> {
  if (!emailConfigured(env) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return false;
  return sendEmail(env, { to, subject, text, html: `<div style="font-family:sans-serif;white-space:pre-wrap">${linkify(text)}</div>`, idempotencyKey: key });
}

type Slot = { id: string; starts_at: string; minutes: number; interviewer: string | null; place: string | null; candidate_id: string | null; booked_at: string | null };
const cleanText = (v: unknown) => (typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').trim().slice(0, SLOT_LIMITS.maxText) || null : null);

/** Staff: GET/POST /api/admin/slots, DELETE /api/admin/slots/:id, POST /api/admin/candidates/:id/booking-link */
export async function handleSlotsAdmin(
  request: Request, env: Env, path: string, role: string, who: () => Promise<string>,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>
): Promise<Response | null> {
  const linkM = path.match(/^\/api\/admin\/candidates\/([^/]+)\/booking-link$/);
  if (!path.startsWith('/api/admin/slots') && !linkM) return null;
  await ensureSlots(env);
  if (path === '/api/admin/slots' && request.method === 'GET') {
    const rows = (await env.DB.prepare(
      `SELECT s.*, c.name AS candidate_name, CASE WHEN c.email LIKE 'pending+%' THEN NULL ELSE c.email END AS candidate_email
         FROM interview_slots s LEFT JOIN candidates c ON c.id = s.candidate_id
        WHERE s.starts_at >= ? ORDER BY s.starts_at LIMIT 300`
    ).bind(new Date(Date.now() - 7 * 86400_000).toISOString()).all()).results ?? [];
    return json({ slots: rows, email: emailConfigured(env) });
  }
  if (path === '/api/admin/slots' && request.method === 'POST') {
    if (role !== 'manager') return json({ error: 'Adding interview slots needs manager access.' }, { status: 403 });
    const b = await request.json<{ startsAt?: unknown; minutes?: unknown; count?: unknown; interviewer?: unknown; place?: unknown }>().catch(() => ({} as Record<string, unknown>));
    const start = Date.parse(String(b.startsAt || ''));
    const minutes = Number(b.minutes), count = b.count == null ? 1 : Number(b.count);
    if (!Number.isFinite(start) || start < Date.now() - 60_000) return json({ error: 'Pick a start time in the future.' }, { status: 400 });
    if (!Number.isInteger(minutes) || minutes < SLOT_LIMITS.minMinutes || minutes > SLOT_LIMITS.maxMinutes) return json({ error: `Length must be ${SLOT_LIMITS.minMinutes} to ${SLOT_LIMITS.maxMinutes} minutes.` }, { status: 400 });
    if (!Number.isInteger(count) || count < 1 || count > SLOT_LIMITS.maxSeries) return json({ error: `Add 1 to ${SLOT_LIMITS.maxSeries} slots at a time.` }, { status: 400 });
    const place = cleanText(b.place);
    if (place && /^[a-z]+:/i.test(place) && !/^https:\/\//i.test(place)) return json({ error: 'A meeting link must start with https://.' }, { status: 400 });
    const interviewer = cleanText(b.interviewer), by = await who();
    const stmt = env.DB.prepare('INSERT INTO interview_slots (id, starts_at, minutes, interviewer, place, created_by) VALUES (?, ?, ?, ?, ?, ?)');
    await env.DB.batch(Array.from({ length: count }, (_, i) => stmt.bind(newId('slot'), new Date(start + i * minutes * 60_000).toISOString(), minutes, interviewer, place, by)));
    await audit(env, 'slots_add', null, `${count} slot(s) from ${new Date(start).toISOString()} · ${minutes} min${interviewer ? ` · ${interviewer}` : ''}`);
    return json({ ok: true, added: count });
  }
  const delM = path.match(/^\/api\/admin\/slots\/([^/]+)$/);
  if (delM && request.method === 'DELETE') {
    if (role !== 'manager') return json({ error: 'Removing interview slots needs manager access.' }, { status: 403 });
    const s = await env.DB.prepare('SELECT * FROM interview_slots WHERE id = ?').bind(delM[1]).first<Slot>();
    if (!s) return json({ error: 'Not found' }, { status: 404 });
    await env.DB.prepare('DELETE FROM interview_slots WHERE id = ?').bind(s.id).run();
    if (s.candidate_id) {
      const c = await env.DB.prepare('SELECT email, name FROM candidates WHERE id = ?').bind(s.candidate_id).first<{ email: string; name: string | null }>();
      if (c) await mail(env, c.email, 'Your interview time was cancelled', `Hello ${c.name || ''},\n\nThe interview slot you booked (${whenText(env, s.starts_at, s.minutes)}) was cancelled by the hiring team. Please pick another time from the link you were sent, or reply to this email.\n`, `talo-slot-cancel/${s.id}`);
    }
    await audit(env, 'slot_remove', s.candidate_id, `${s.starts_at}${s.candidate_id ? ' (was booked; the candidate was told if email is set up)' : ''}`);
    if (s.candidate_id) await emitEvent(env, 'interview.booked', [s.candidate_id], { action: 'cancelled', by: 'hiring team', starts_at: s.starts_at, minutes: s.minutes });
    return json({ ok: true, wasBooked: !!s.candidate_id });
  }
  if (linkM && request.method === 'POST') {
    if (role !== 'manager') return json({ error: 'Booking links need manager access.' }, { status: 403 });
    const c = await env.DB.prepare('SELECT id, name, email, status FROM candidates WHERE id = ?').bind(linkM[1]).first<{ id: string; name: string | null; email: string; status: string }>();
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    if (c.status !== 'shortlisted') return json({ error: 'Only a shortlisted candidate can book an interview.' }, { status: 409 });
    const b = await request.json<{ send?: unknown }>().catch(() => ({} as { send?: unknown }));
    const { token, expiresAt } = await bookingToken(env, c.id);
    const link = `${new URL(request.url).origin}/book/#t=${token}`;
    let emailed = false;
    if (b.send === true) {
      if (!emailConfigured(env)) return json({ error: "Email isn't set up, so the link wasn't sent. Copy it and send it yourself." , link, expiresAt }, { status: 409 });
      emailed = await mail(env, c.email, 'Pick a time for your interview', `Hello ${c.name || ''},\n\nCongratulations, you have been shortlisted. Please pick a time for your interview here:\n\n${link}\n\nThe link works for ${LINK_DAYS} days. You can change or cancel your time there too.\n`, `talo-booking-link/${c.id}/${expiresAt.slice(0, 10)}`);
    }
    await audit(env, 'booking_link', c.id, emailed ? 'emailed' : 'made');
    return json({ ok: true, link, expiresAt, emailed });
  }
  return null;
}

/** Candidates: GET /api/booking?t=… (free times and their booking), POST { t, slotId } to book or change, DELETE { t } to cancel. */
export async function handleBookingPublic(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const body = request.method === 'GET' ? {} : await request.json<{ t?: unknown; slotId?: unknown }>().catch(() => ({} as { t?: unknown; slotId?: unknown }));
  const who = await readToken(env, request.method === 'GET' ? url.searchParams.get('t') : body.t);
  if (!who) return json({ error: 'This booking link is not valid or has expired. Ask the hiring team for a new one.' }, { status: 404 });
  const { tenv, candidateId } = who;
  await ensureSlots(tenv);
  await ensurePipeline(tenv);
  const c = await tenv.DB.prepare('SELECT id, name, email, status, stage FROM candidates WHERE id = ?').bind(candidateId).first<{ id: string; name: string | null; email: string; status: string; stage: string | null }>();
  if (!c || c.status !== 'shortlisted' || c.stage === 'not_selected' || c.stage === 'withdrew') return json({ error: 'This booking link is no longer active. Contact the hiring team.' }, { status: 410 });
  const now = new Date().toISOString();
  const mine = () => tenv.DB.prepare('SELECT * FROM interview_slots WHERE candidate_id = ?').bind(c.id).first<Slot>();
  // The interviewer field may hold a staff email (for the booking emails): candidates see names only.
  const shown = (v: string | null) => (v && !v.includes('@') ? v : null);
  const view = (s: Slot | null) => s && { id: s.id, startsAt: s.starts_at, minutes: s.minutes, interviewer: shown(s.interviewer), place: s.place };

  if (request.method === 'GET') {
    const free = (await tenv.DB.prepare('SELECT id, starts_at, minutes, interviewer FROM interview_slots WHERE candidate_id IS NULL AND starts_at > ? ORDER BY starts_at LIMIT 200')
      .bind(new Date(Date.now() + 30 * 60_000).toISOString()).all<Slot>()).results ?? [];
    return json({ name: c.name, booked: view(await mine()), free: free.map((s) => ({ id: s.id, startsAt: s.starts_at, minutes: s.minutes, interviewer: shown(s.interviewer) })) });
  }
  const current = await mine();
  if (current && Date.parse(current.starts_at) - Date.now() < SLOT_LIMITS.changeCutoffMs) {
    return json({ error: 'Your interview starts within 2 hours, so it can no longer be changed here. Contact the hiring team.' }, { status: 409 });
  }
  if (request.method === 'DELETE') {
    if (!current) return json({ ok: true, booked: null });
    await tenv.DB.prepare('UPDATE interview_slots SET candidate_id = NULL, booked_at = NULL WHERE id = ? AND candidate_id = ?').bind(current.id, c.id).run();
    await tenv.DB.prepare("INSERT INTO admin_audit (id, action, candidate_id, detail) VALUES (?, 'slot_cancel', ?, ?)").bind(newId('aud'), c.id, `by the candidate: ${current.starts_at}`).run().catch(() => {});
    await emitEvent(tenv, 'interview.booked', [c.id], { action: 'cancelled', by: 'candidate', starts_at: current.starts_at, minutes: current.minutes });
    if (current.interviewer) await mail(tenv, current.interviewer, `Interview cancelled: ${c.name || c.email}`, `${c.name || c.email} cancelled their interview at ${whenText(tenv, current.starts_at, current.minutes)}.\n`, `talo-slot-cancelled/${current.id}/${c.id}`);
    return json({ ok: true, booked: null });
  }
  if (request.method !== 'POST' || typeof body.slotId !== 'string') return json({ error: 'Pick a time.' }, { status: 400 });
  // One statement: the slot must still be free and in the future. The candidate's old
  // slot (if any) is freed only after the new one is theirs.
  let changed = 0;
  try {
    const take = await tenv.DB.prepare(
      `UPDATE interview_slots SET candidate_id = ?, booked_at = datetime('now')
        WHERE id = ? AND candidate_id IS NULL AND starts_at > ?`
    ).bind(c.id + (current ? '#new' : ''), body.slotId, now).run();
    changed = take.meta?.changes ?? 0;
  } catch { // the one-booking-per-candidate index: a second booking sent at the same moment
    return json({ error: 'You already have a time booked. Reload the page.' }, { status: 409 });
  }
  if (!changed) return json({ error: 'Sorry, someone has just taken that time. Pick another.' }, { status: 409 });
  if (current) {
    await tenv.DB.batch([
      tenv.DB.prepare('UPDATE interview_slots SET candidate_id = NULL, booked_at = NULL WHERE id = ?').bind(current.id),
      tenv.DB.prepare('UPDATE interview_slots SET candidate_id = ? WHERE id = ? AND candidate_id = ?').bind(c.id, body.slotId, `${c.id}#new`),
    ]);
  }
  const s = (await mine())!;
  // Shortlisted → Interview, with a line in the stage history.
  await tenv.DB.batch([
    tenv.DB.prepare("UPDATE candidates SET stage = 'interview', stage_at = datetime('now') WHERE id = ? AND status = 'shortlisted' AND stage IS NULL").bind(c.id),
    tenv.DB.prepare("INSERT INTO candidate_stage_log (candidate_id, stage, note, by_name) SELECT ?, 'interview', ?, 'The candidate' WHERE changes() > 0").bind(c.id, `Booked ${s.starts_at}`),
  ]);
  await tenv.DB.prepare("INSERT INTO admin_audit (id, action, candidate_id, detail) VALUES (?, 'slot_book', ?, ?)").bind(newId('aud'), c.id, `${current ? 'changed to' : 'booked'} ${s.starts_at}`).run().catch(() => {});
  await emitEvent(tenv, 'interview.booked', [c.id], { action: current ? 'changed' : 'booked', starts_at: s.starts_at, minutes: s.minutes, interviewer: s.interviewer });
  const when = whenText(tenv, s.starts_at, s.minutes);
  await mail(tenv, c.email, `Your interview: ${when}`, `Hello ${c.name || ''},\n\nYour interview is booked for ${when}.${s.place ? `\nWhere: ${s.place}` : ''}${s.interviewer && !/@/.test(s.interviewer) ? `\nWith: ${s.interviewer}` : ''}\n\nTo change or cancel it, use the same booking link (up to 2 hours before).\n`, `talo-slot-booked/${s.id}/${c.id}/${s.booked_at}`);
  if (s.interviewer) await mail(tenv, s.interviewer, `Interview booked: ${c.name || c.email}, ${when}`, `${c.name || c.email} (${c.email}) booked your interview slot: ${when}.${s.place ? `\nWhere: ${s.place}` : ''}\n`, `talo-slot-booked-int/${s.id}/${c.id}/${s.booked_at}`);
  return json({ ok: true, booked: view(s) });
}
