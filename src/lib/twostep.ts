import type { Env } from '../types';
import { authDb, ensureOnce } from './db';
import { isMultiTeam } from './teams';
import { isOwner, membershipsOf, roleIn } from './staff';
import { json, type AdminContext } from './auth';

/**
 * Two-step sign-in for staff (authenticator app codes, RFC 6238 TOTP: SHA-1, 30 s, 6
 * digits), with 10 one-time backup codes.
 *
 * - Anyone can turn it on for their own account (Access → Your account). After that, a
 *   password, email-code or password-reset sign-in asks for a code before the session
 *   starts. Google sign-in doesn't: Google has its own two-step.
 * - A manager can require it for managers, or for everyone (Access → Sign-in). Anyone
 *   it is required for and who hasn't set it up is asked to as part of signing in.
 * - A manager can turn it off for someone who lost their phone (it is set up again at
 *   their next sign-in if required).
 *
 * Between the password and the code the browser holds a short-lived signed ticket (10
 * minutes), never a session. The secret is stored encrypted with a key derived from
 * SESSION_SECRET. Each code works once; 5 wrong codes pause the account's two-step for
 * 15 minutes.
 */

export const TWO_STEP = { digits: 6, period: 30, window: 1, ticketMinutes: 10, maxFails: 5, lockMinutes: 15, backupCount: 10, settingKey: 'staff_two_step' };

export async function ensureTwoStep(env: Env): Promise<void> {
  await ensureOnce(authDb(env), 'admin_totp', async () => {
    await authDb(env).batch([
      authDb(env).prepare(
        `CREATE TABLE IF NOT EXISTS admin_totp (
           user_id TEXT PRIMARY KEY,
           secret TEXT,
           pending_secret TEXT,
           pending_at TEXT,
           enabled_at TEXT,
           last_step INTEGER NOT NULL DEFAULT 0,
           failed INTEGER NOT NULL DEFAULT 0,
           locked_until TEXT,
           backup TEXT)`
      ),
      authDb(env).prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)'),
    ]);
  });
}

/* ---------- base32 and TOTP ---------- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) { value = (value << 8) | b; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Uint8Array {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) { value = (value << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}

export async function hotp(secret: Uint8Array, counter: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** TWO_STEP.digits).padStart(TWO_STEP.digits, '0');
}

/** The time step a code matches (within ±1 step), if it is newer than lastStep; else null. */
export async function matchTotp(secretB32: string, code: string, lastStep: number, now = Date.now()): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const secret = base32Decode(secretB32);
  const step = Math.floor(now / 1000 / TWO_STEP.period);
  for (let w = -TWO_STEP.window; w <= TWO_STEP.window; w++) {
    const s = step + w;
    if (s > lastStep && (await hotp(secret, s)) === code) return s;
  }
  return null;
}

/* ---------- encryption of the stored secret ---------- */
const b64u = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
async function aesKey(env: Env): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${env.SESSION_SECRET}::totp`));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function seal(env: Env, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), new TextEncoder().encode(text)));
  return `${b64u(iv)}.${b64u(ct)}`;
}
async function open(env: Env, sealed: string | null): Promise<string | null> {
  if (!sealed) return null;
  try {
    const [iv, ct] = sealed.split('.');
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(iv) }, await aesKey(env), unb64u(ct)));
  } catch { return null; }
}

/* ---------- tickets (between the password and the code) ---------- */
export interface Ticket { uid: string; role: 'manager' | 'member'; team: string | null; method: string; email: string; kind: 'code' | 'setup'; cfg: 'manager' | 'member' | null; exp: number }
async function mac(env: Env, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`${env.SESSION_SECRET}::2step`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text))));
}
export async function makeTicket(env: Env, t: Omit<Ticket, 'exp'>): Promise<string> {
  const body = b64u(new TextEncoder().encode(JSON.stringify({ ...t, exp: Date.now() + TWO_STEP.ticketMinutes * 60_000 })));
  return `${body}.${await mac(env, body)}`;
}
export async function readTicket(env: Env, v: unknown): Promise<Ticket | null> {
  if (typeof v !== 'string' || v.length > 2000) return null;
  const [body, sig] = v.split('.');
  if (!body || !sig) return null;
  const want = await mac(env, body);
  if (want.length !== sig.length) return null;
  let d = 0; for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  if (d) return null;
  try {
    const t = JSON.parse(new TextDecoder().decode(unb64u(body))) as Ticket;
    return t && typeof t.uid === 'string' && t.exp > Date.now() ? t : null;
  } catch { return null; }
}

/* ---------- state ---------- */
type Row = { user_id: string; secret: string | null; pending_secret: string | null; pending_at: string | null; enabled_at: string | null; last_step: number; failed: number; locked_until: string | null; backup: string | null };
async function rowOf(env: Env, uid: string): Promise<Row | null> {
  await ensureTwoStep(env);
  return authDb(env).prepare('SELECT * FROM admin_totp WHERE user_id = ?').bind(uid).first<Row>();
}
export async function twoStepOn(env: Env, uid: string): Promise<boolean> {
  const r = await rowOf(env, uid);
  return !!r?.enabled_at;
}
export type TwoStepRule = 'off' | 'managers' | 'all';
/** Who must use two-step: nobody (optional), managers, or every staff member. */
export async function twoStepRule(env: Env): Promise<TwoStepRule> {
  await ensureTwoStep(env);
  const r = await authDb(env).prepare('SELECT value FROM settings WHERE key = ?').bind(TWO_STEP.settingKey).first<{ value: string }>();
  return r?.value === 'all' ? 'all' : r?.value === 'managers' ? 'managers' : 'off';
}
export async function setTwoStepRule(env: Env, rule: TwoStepRule): Promise<void> {
  await ensureTwoStep(env);
  await authDb(env).prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(TWO_STEP.settingKey, rule === 'off' ? '' : rule).run();
}
export async function requiredForManagers(env: Env): Promise<boolean> {
  return (await twoStepRule(env)) !== 'off';
}
/** Is two-step required for this person under the current rule? */
async function requiredFor(env: Env, uid: string, role: string, owner = false): Promise<boolean> {
  const rule = await twoStepRule(env);
  if (rule === 'all') return true;
  return rule === 'managers' && (owner || (await isManagerAnywhere(env, uid, role)));
}
async function isManagerAnywhere(env: Env, uid: string, role: string): Promise<boolean> {
  if (role === 'manager') return true;
  if (!isMultiTeam(env)) return false;
  return (await membershipsOf(env, uid)).some((m) => m.role === 'manager');
}

/** What a sign-in needs before its session: nothing, a code, or setting two-step up. */
export async function signinGate(env: Env, uid: string | null, role: string): Promise<'code' | 'setup' | null> {
  if (!uid) return null;
  if (await twoStepOn(env, uid)) return 'code';
  if (await requiredFor(env, uid, role)) return 'setup';
  return null;
}

const hashBackup = async (uid: string, code: string) => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${uid}:${code.toLowerCase().replace(/[^a-z0-9]/g, '')}`))));
function newBackupCodes(): string[] {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: TWO_STEP.backupCount }, () => {
    const r = crypto.getRandomValues(new Uint8Array(8));
    const s = Array.from(r, (x) => abc[x % abc.length]).join('');
    return `${s.slice(0, 4)}-${s.slice(4)}`;
  });
}

/** Checks a code (authenticator or backup) for a user with two-step on. */
export async function checkCode(env: Env, uid: string, codeIn: unknown): Promise<'ok' | 'wrong' | 'locked' | 'off'> {
  const r = await rowOf(env, uid);
  if (!r?.enabled_at) return 'off';
  if (r.locked_until && Date.parse(r.locked_until) > Date.now()) return 'locked';
  const code = String(codeIn ?? '').trim().replace(/\s+/g, '');
  const secret = await open(env, r.secret);
  const step = secret ? await matchTotp(secret, code, Number(r.last_step || 0)) : null;
  if (step != null) {
    // Only one sign-in can use this code: the step must still be newer when written.
    const u = await authDb(env).prepare('UPDATE admin_totp SET last_step = ?, failed = 0, locked_until = NULL WHERE user_id = ? AND last_step < ?').bind(step, uid, step).run();
    return u.meta?.changes ? 'ok' : 'wrong';
  }
  if (/^[a-z0-9]{4}-?[a-z0-9]{4}$/i.test(code)) {
    const list: string[] = (() => { try { return JSON.parse(r.backup || '[]'); } catch { return []; } })();
    const h = await hashBackup(uid, code);
    if (list.includes(h)) {
      const left = list.filter((x) => x !== h);
      const u = await authDb(env).prepare('UPDATE admin_totp SET backup = ?, failed = 0, locked_until = NULL WHERE user_id = ? AND backup = ?').bind(JSON.stringify(left), uid, r.backup).run();
      return u.meta?.changes ? 'ok' : 'wrong';
    }
  }
  const fails = Number(r.failed || 0) + 1;
  const lock = fails >= TWO_STEP.maxFails ? new Date(Date.now() + TWO_STEP.lockMinutes * 60_000).toISOString() : null;
  await authDb(env).prepare('UPDATE admin_totp SET failed = ?, locked_until = ? WHERE user_id = ?').bind(lock ? 0 : fails, lock, uid).run();
  return lock ? 'locked' : 'wrong';
}

/** Starts setting up: a new secret, kept as pending until a code confirms it. */
export async function beginSetup(env: Env, uid: string, label: string, issuer: string): Promise<{ secret: string; uri: string }> {
  await ensureTwoStep(env);
  const secret = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
  await authDb(env).prepare(
    `INSERT INTO admin_totp (user_id, pending_secret, pending_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET pending_secret = excluded.pending_secret, pending_at = excluded.pending_at`
  ).bind(uid, await seal(env, secret), new Date().toISOString()).run();
  const enc = encodeURIComponent;
  return { secret, uri: `otpauth://totp/${enc(issuer)}:${enc(label)}?secret=${secret}&issuer=${enc(issuer)}&algorithm=SHA1&digits=6&period=30` };
}

/** Confirms setup with a code from the app. Returns the backup codes (shown once). */
export async function confirmSetup(env: Env, uid: string, codeIn: unknown): Promise<{ ok: true; backupCodes: string[] } | { ok: false; error: string }> {
  const r = await rowOf(env, uid);
  const pending = await open(env, r?.pending_secret ?? null);
  if (!r || !pending || !r.pending_at || Date.now() - Date.parse(r.pending_at) > 30 * 60_000) return { ok: false, error: 'Start the setup again: it lasts 30 minutes.' };
  const step = await matchTotp(pending, String(codeIn ?? '').trim().replace(/\s+/g, ''), 0);
  if (step == null) return { ok: false, error: 'That code is not right. Check the time on your phone is set automatically, and try the newest code.' };
  const codes = newBackupCodes();
  const hashes = await Promise.all(codes.map((c) => hashBackup(uid, c)));
  await authDb(env).prepare(
    'UPDATE admin_totp SET secret = pending_secret, pending_secret = NULL, pending_at = NULL, enabled_at = ?, last_step = ?, failed = 0, locked_until = NULL, backup = ? WHERE user_id = ?'
  ).bind(new Date().toISOString(), step, JSON.stringify(hashes), uid).run();
  return { ok: true, backupCodes: codes };
}

export async function newBackupSet(env: Env, uid: string): Promise<string[]> {
  const codes = newBackupCodes();
  const hashes = await Promise.all(codes.map((c) => hashBackup(uid, c)));
  await authDb(env).prepare('UPDATE admin_totp SET backup = ? WHERE user_id = ?').bind(JSON.stringify(hashes), uid).run();
  return codes;
}

export async function backupLeft(env: Env, uid: string): Promise<number> {
  const r = await rowOf(env, uid);
  try { return JSON.parse(r?.backup || '[]').length; } catch { return 0; }
}

export async function turnOff(env: Env, uid: string): Promise<void> {
  await ensureTwoStep(env);
  await authDb(env).prepare('DELETE FROM admin_totp WHERE user_id = ?').bind(uid).run();
}

/** Who has two-step on (for the Access list). */
export async function twoStepUsers(env: Env): Promise<Set<string>> {
  await ensureTwoStep(env);
  const rows = (await authDb(env).prepare('SELECT user_id FROM admin_totp WHERE enabled_at IS NOT NULL').all<{ user_id: string }>()).results ?? [];
  return new Set(rows.map((r) => r.user_id));
}

/* ---------- signed-in routes ---------- */

/**
 *   GET  /api/admin/me/2step                  {on, backupLeft, requiredForManagers, requiredForMe}
 *   POST /api/admin/me/2step/setup            a new secret to scan
 *   POST /api/admin/me/2step/confirm {code}   turns it on; returns the backup codes (once)
 *   POST /api/admin/me/2step/backup  {code}   a new set of backup codes
 *   POST /api/admin/me/2step/off     {code}   turns it off (not while required for you)
 *   PUT  /api/admin/two-step-settings {requireManagers}   (manager)
 *   POST /api/admin/users/:id/2step/reset     turns it off for someone who lost their phone (manager)
 */
export async function handleTwoStepAdmin(
  request: Request, env: Env, path: string, actx: AdminContext, who: () => Promise<string>,
  audit: (action: string, detail: string) => Promise<void>
): Promise<Response | null> {
  const resetM = path.match(/^\/api\/admin\/users\/([^/]+)\/2step\/reset$/);
  if (!path.startsWith('/api/admin/me/2step') && path !== '/api/admin/two-step-settings' && !resetM) return null;
  await ensureTwoStep(env);
  const uid = actx.userId;
  const manager = actx.role === 'manager' || actx.owner;

  if (path === '/api/admin/two-step-settings') {
    if (request.method !== 'PUT') return json({ error: 'Method not allowed' }, { status: 405 });
    if (!manager) return json({ error: 'Only a manager can change this.' }, { status: 403 });
    const b = await request.json<{ rule?: unknown; requireManagers?: unknown }>().catch(() => ({} as { rule?: unknown; requireManagers?: unknown }));
    const rule: TwoStepRule | null = b.rule === 'off' || b.rule === 'managers' || b.rule === 'all' ? b.rule
      : typeof b.requireManagers === 'boolean' ? (b.requireManagers ? 'managers' : 'off') : null;
    if (!rule) return json({ error: "Send rule: 'off', 'managers' or 'all'." }, { status: 400 });
    await setTwoStepRule(env, rule);
    await audit('two_step_rule', rule === 'all' ? 'two-step sign-in required for everyone' : rule === 'managers' ? 'two-step sign-in required for managers' : 'two-step sign-in optional for everyone');
    return json({ ok: true, rule, requiredForManagers: rule !== 'off' });
  }

  if (resetM) {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
    if (!manager) return json({ error: 'Only a manager can do this.' }, { status: 403 });
    const id = decodeURIComponent(resetM[1]);
    const u = await authDb(env).prepare('SELECT username, email FROM admin_users WHERE id = ?').bind(id).first<{ username: string; email: string | null }>();
    if (!u) return json({ error: 'Not found' }, { status: 404 });
    // A team's manager resets only their own team's people (as on the Access list); owners reset anyone.
    if (!actx.owner && isMultiTeam(env) && !(await roleIn(env, id, actx.team))) return json({ error: 'This person is not in this team.' }, { status: 404 });
    if (!actx.owner && (await isOwner(env, id))) return json({ error: "Only an owner can change an owner's sign-in." }, { status: 403 });
    await turnOff(env, id);
    await audit('two_step_reset', `${await who()} turned off two-step sign-in for ${u.username}${u.email ? ` <${u.email}>` : ''}`);
    return json({ ok: true });
  }

  if (!uid) return json({ error: 'Sign in with your own account to use two-step sign-in.' }, { status: 400 });
  const me = await authDb(env).prepare('SELECT username, email FROM admin_users WHERE id = ?').bind(uid).first<{ username: string; email: string | null }>();
  const label = me?.email || me?.username || 'staff';
  const required = await requiredFor(env, uid, actx.role, actx.owner);

  if (path === '/api/admin/me/2step' && request.method === 'GET') {
    const rule = await twoStepRule(env);
    return json({ on: await twoStepOn(env, uid), backupLeft: await backupLeft(env, uid), rule, requiredForManagers: rule !== 'off', requiredForMe: required });
  }
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
  const b = await request.json<{ code?: unknown }>().catch(() => ({} as { code?: unknown }));

  if (path === '/api/admin/me/2step/setup') {
    if (await twoStepOn(env, uid)) return json({ error: 'Two-step sign-in is already on.' }, { status: 409 });
    return json({ ok: true, ...(await beginSetup(env, uid, label, 'Talo')) });
  }
  if (path === '/api/admin/me/2step/confirm') {
    if (await twoStepOn(env, uid)) return json({ error: 'Two-step sign-in is already on.' }, { status: 409 });
    const r = await confirmSetup(env, uid, b.code);
    if (!r.ok) return json({ error: r.error }, { status: 400 });
    await audit('two_step_on', `${label} turned on two-step sign-in`);
    return json({ ok: true, backupCodes: r.backupCodes });
  }
  if (path === '/api/admin/me/2step/backup' || path === '/api/admin/me/2step/off') {
    if (path === '/api/admin/me/2step/off' && required) return json({ error: 'Two-step sign-in is required for you here, so it can\u2019t be turned off.' }, { status: 409 });
    const c = await checkCode(env, uid, b.code);
    if (c === 'off') return json({ error: 'Two-step sign-in is not on.' }, { status: 409 });
    if (c === 'locked') return json({ error: 'Too many wrong codes. Wait 15 minutes.' }, { status: 429 });
    if (c === 'wrong') return json({ error: 'That code is not right.' }, { status: 401 });
    if (path === '/api/admin/me/2step/off') {
      await turnOff(env, uid);
      await audit('two_step_off', `${label} turned off two-step sign-in`);
      return json({ ok: true });
    }
    return json({ ok: true, backupCodes: await newBackupSet(env, uid) });
  }
  return json({ error: 'Not found' }, { status: 404 });
}
