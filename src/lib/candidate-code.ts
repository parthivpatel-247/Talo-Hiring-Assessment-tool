import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce } from './db';
import { emailConfigured, htmlEscape, sendEmail } from './email';

/**
 * Optional email code at candidate sign-in (both teams). When a manager switches it
 * on (Overview → Emails to candidates) and an email provider is set up, a student who
 * types their email gets a 6-digit code at that address and must type it to sign in.
 * This closes the gap where anyone who knew a student's email could start their test.
 *
 * A code works once, for 10 minutes; 5 wrong tries end it; one student gets at most 3
 * codes per 15 minutes. Only an HMAC of the code is stored, in the team's database.
 */

export const CODE_SETTING = 'candidate_signin_code';
const CODE_MINUTES = 10;
const CODE_TRIES = 5;
const SENDS_PER_WINDOW = 3;
const WINDOW_MINUTES = 15;

async function ensureCodeTable(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'candidate_codes', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS candidate_codes (
           candidate_id TEXT PRIMARY KEY,
           code_hash TEXT NOT NULL,
           expires_at INTEGER NOT NULL,
           attempts INTEGER NOT NULL DEFAULT 0,
           sends INTEGER NOT NULL DEFAULT 1,
           window_start INTEGER NOT NULL)`
      ),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
    ]);
  });
}

/** Whether the manager switched codes on (regardless of email being set up). */
export async function codeSettingOn(env: Env): Promise<boolean> {
  await ensureCodeTable(env);
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(CODE_SETTING).first<{ value: string }>();
  return r?.value === '1';
}

export async function setCodeSetting(env: Env, on: boolean): Promise<void> {
  await ensureCodeTable(env);
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(CODE_SETTING, on ? '1' : '0').run();
}

async function hash(env: Env, candidateId: string, code: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_SECRET || ''), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`talo-candidate-code:${candidateId}:${code}`)));
  return btoa(String.fromCharCode(...sig));
}

function sixDigits(): string {
  const buf = new Uint32Array(1);
  let n: number;
  do { crypto.getRandomValues(buf); n = buf[0]; } while (n >= 4_294_000_000); // no modulo bias
  return String(n % 1_000_000).padStart(6, '0');
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** "asha.kumar@college.edu" → "as•••••••@college.edu" */
export function maskEmail(email: string): string {
  const [user, domain] = email.split('@');
  if (!domain) return email;
  return user.slice(0, 2) + '•'.repeat(Math.max(1, Math.min(8, user.length - 2))) + '@' + domain;
}

/** A new code (replacing any earlier one), or null when this student has had too many lately. */
async function issue(env: Env, candidateId: string): Promise<string | null> {
  const now = Date.now();
  const code = sixDigits();
  const floor = now - WINDOW_MINUTES * 60_000;
  const r = await env.DB.prepare(
    `INSERT INTO candidate_codes (candidate_id, code_hash, expires_at, attempts, sends, window_start) VALUES (?1, ?2, ?3, 0, 1, ?4)
     ON CONFLICT(candidate_id) DO UPDATE SET
       code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0,
       sends = CASE WHEN candidate_codes.window_start > ?5 THEN candidate_codes.sends + 1 ELSE 1 END,
       window_start = CASE WHEN candidate_codes.window_start > ?5 THEN candidate_codes.window_start ELSE excluded.window_start END
     WHERE candidate_codes.window_start <= ?5 OR candidate_codes.sends < ?6`
  ).bind(candidateId, await hash(env, candidateId, code), now + CODE_MINUTES * 60_000, now, floor, SENDS_PER_WINDOW).run();
  return r.meta?.changes ? code : null;
}

async function check(env: Env, candidateId: string, code: string): Promise<'ok' | 'wrong' | 'expired'> {
  if (!/^\d{6}$/.test(code)) return 'wrong';
  const row = await env.DB.prepare('SELECT code_hash, expires_at, attempts FROM candidate_codes WHERE candidate_id = ?').bind(candidateId).first<{ code_hash: string; expires_at: number; attempts: number }>();
  if (!row || row.expires_at <= Date.now() || row.attempts >= CODE_TRIES) return 'expired';
  // Count the try first (atomically), so guesses sent at once share one budget.
  const counted = await env.DB.prepare('UPDATE candidate_codes SET attempts = attempts + 1 WHERE candidate_id = ? AND attempts < ? AND code_hash = ?')
    .bind(candidateId, CODE_TRIES, row.code_hash).run();
  if (!counted.meta?.changes) return 'expired';
  if (!sameText(await hash(env, candidateId, code), row.code_hash)) return 'wrong';
  // Used up: only the request that clears it signs in. The send count stays, so the
  // 3-per-15-minutes limit still holds.
  const used = await env.DB.prepare("UPDATE candidate_codes SET code_hash = 'used', expires_at = 0 WHERE candidate_id = ? AND code_hash = ?").bind(candidateId, row.code_hash).run();
  return used.meta?.changes ? 'ok' : 'expired';
}

/**
 * The code step of a candidate sign-in, after every other check has passed. Returns
 * null to let the sign-in go ahead, or the response to send instead.
 */
export async function candidateCodeStep(env: Env, candidate: { id: string; email: string; name: string | null }, code: unknown): Promise<Response | null> {
  if (!emailConfigured(env) || !(await codeSettingOn(env))) return null;
  const typed = typeof code === 'string' ? code.replace(/\s+/g, '') : '';
  if (!typed) {
    const fresh = await issue(env, candidate.id);
    if (!fresh) {
      return json({ error: `You've asked for ${SENDS_PER_WINDOW} codes in ${WINDOW_MINUTES} minutes. Use the latest one, or wait a few minutes and ask again.`, codeRequired: true, sentTo: maskEmail(candidate.email) }, { status: 429 });
    }
    const first = ((candidate.name || '').trim().split(/\s+/)[0] || 'there').slice(0, 60);
    const text = `Hi ${first},\n\nYour code to start the Hevo assessment is ${fresh}.\n\nIt works once, for ${CODE_MINUTES} minutes. If you didn't ask for it, tell the invigilator.\n\nThe Hevo hiring team`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#111a2e">Hi ${htmlEscape(first)},<br><br>Your code to start the Hevo assessment is<br><b style="font-size:26px;letter-spacing:4px;font-family:monospace">${fresh}</b><br><br>It works once, for ${CODE_MINUTES} minutes. If you didn't ask for it, tell the invigilator.<br><br>The Hevo hiring team</div>`;
    const sent = await sendEmail(env, { to: candidate.email, subject: `${fresh} is your Hevo assessment code`, text, html, idempotencyKey: `talo-candidate-code/${candidate.id}/${Date.now()}` });
    if (!sent) return json({ error: "We couldn't send your code just now. Please tell the invigilator.", codeRequired: true }, { status: 502 });
    return json({ codeRequired: true, sentTo: maskEmail(candidate.email) }, { status: 202 });
  }
  const r = await check(env, candidate.id, typed);
  if (r === 'ok') return null;
  return json({
    error: r === 'wrong' ? 'That code is not right. Check the latest email from Hevo and try again.' : 'That code has expired or been used too many times. Ask for a new one.',
    codeRequired: true, expired: r === 'expired',
  }, { status: 401 });
}

/** Deleted with the candidate and by the nightly clean-up. */
export async function ensureCandidateCodeTable(env: Env): Promise<void> { await ensureCodeTable(env); }
