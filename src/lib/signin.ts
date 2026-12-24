import type { Env } from '../types';
import { addColumnTo, authDb, ensureOnce, newId } from './db';
import { b64url, randomToken, sha256b64url } from './google';
import { timingSafeEqual } from './auth';
import { isTeamId, TEAM_IDS, type TeamId } from './teams';

/**
 * Staff sign-in building blocks (both sites): the tables, the sign-in settings,
 * invites and one-time email codes. The routes live in src/routes/admin-auth.ts.
 *
 * Tables are created on first use, like the other self-healing schema in Talo, so a
 * deploy works before any migration is applied:
 *   admin_users.google_sub      Google's permanent id for the account (unique)
 *   admin_users.last_signin_at  when the account last signed in, and how (method)
 *   admin_invites               one-use invite links (only a hash of the secret is kept)
 *   admin_email_codes           the current one-time code per email (only a keyed hash)
 */

export const INVITE_DAYS = 7;
/** How long a password reset link works. */
export const RESET_MINUTES = 60;
export const CODE_MINUTES = 10;
export const CODE_MAX_ATTEMPTS = 5;
export const CODE_SENDS_PER_WINDOW = 3;
export const CODE_WINDOW_MINUTES = 15;
export const MAX_DOMAINS = 10;

export async function ensureSigninSchema(env: Env): Promise<void> {
  await ensureOnce(authDb(env), 'signin.schema', async () => {
    // admin_users itself is created by migration 0007 (or ensureAuthSchema).
    const cols = new Set(((await authDb(env).prepare('PRAGMA table_info(admin_users)').all<{ name: string }>()).results ?? []).map((c) => c.name));
    if (!cols.has('email')) await addColumnTo(authDb(env), 'ALTER TABLE admin_users ADD COLUMN email TEXT');
    if (!cols.has('google_sub')) await addColumnTo(authDb(env), 'ALTER TABLE admin_users ADD COLUMN google_sub TEXT');
    if (!cols.has('last_signin_at')) await addColumnTo(authDb(env), 'ALTER TABLE admin_users ADD COLUMN last_signin_at TEXT');
    if (!cols.has('last_signin_method')) await addColumnTo(authDb(env), 'ALTER TABLE admin_users ADD COLUMN last_signin_method TEXT');
    // Two teams on one site: which team an invite is for (older invites: Support).
    const icols = new Set(((await authDb(env).prepare('PRAGMA table_info(admin_invites)').all<{ name: string }>()).results ?? []).map((c) => c.name));
    if (icols.size && !icols.has('team')) await addColumnTo(authDb(env), "ALTER TABLE admin_invites ADD COLUMN team TEXT NOT NULL DEFAULT 'support'");
    // Password reset links share this table: kind 'reset' rows are for one account
    // (user_id). Older rows, and older releases reading this table, see 'invite'.
    if (icols.size && !icols.has('kind')) await addColumnTo(authDb(env), "ALTER TABLE admin_invites ADD COLUMN kind TEXT NOT NULL DEFAULT 'invite'");
    if (icols.size && !icols.has('user_id')) await addColumnTo(authDb(env), 'ALTER TABLE admin_invites ADD COLUMN user_id TEXT');
    await authDb(env).batch([
      authDb(env).prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_google ON admin_users(google_sub) WHERE google_sub IS NOT NULL'),
      authDb(env).prepare(
        `CREATE TABLE IF NOT EXISTS admin_invites (
           id TEXT PRIMARY KEY,
           token_hash TEXT NOT NULL UNIQUE,
           email TEXT NOT NULL,
           role TEXT NOT NULL,
           invited_by TEXT,
           created_at TEXT NOT NULL,
           expires_at TEXT NOT NULL,
           used_at TEXT,
           used_by TEXT,
           revoked_at TEXT,
           emailed INTEGER NOT NULL DEFAULT 0,
           team TEXT NOT NULL DEFAULT 'support',
           kind TEXT NOT NULL DEFAULT 'invite',
           user_id TEXT)`
      ),
      authDb(env).prepare('CREATE INDEX IF NOT EXISTS idx_admin_invites_email ON admin_invites(email)'),
      authDb(env).prepare(
        `CREATE TABLE IF NOT EXISTS admin_email_codes (
           email TEXT PRIMARY KEY,
           code_hash TEXT NOT NULL,
           expires_at TEXT NOT NULL,
           attempts INTEGER NOT NULL DEFAULT 0,
           sends INTEGER NOT NULL DEFAULT 1,
           window_start TEXT NOT NULL)`
      ),
      authDb(env).prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
    ]);
    // The first release allowed only 'manager' and 'member' invites. SQLite can't change a
    // CHECK, so the table is rebuilt once (one transaction, same name and columns) to
    // allow 'interviewer' too; the code checks the role.
    const def = await authDb(env).prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'admin_invites'").first<{ sql: string }>();
    if (def && /CHECK\s*\(\s*role/i.test(def.sql)) {
      const cols = 'id, token_hash, email, role, invited_by, created_at, expires_at, used_at, used_by, revoked_at, emailed, team, kind, user_id';
      await authDb(env).batch([
        authDb(env).prepare('DROP TABLE IF EXISTS admin_invites_v2'),
        authDb(env).prepare(
          `CREATE TABLE admin_invites_v2 (
             id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, email TEXT NOT NULL, role TEXT NOT NULL,
             invited_by TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, used_by TEXT,
             revoked_at TEXT, emailed INTEGER NOT NULL DEFAULT 0, team TEXT NOT NULL DEFAULT 'support',
             kind TEXT NOT NULL DEFAULT 'invite', user_id TEXT)`
        ),
        authDb(env).prepare(`INSERT INTO admin_invites_v2 (${cols}) SELECT ${cols} FROM admin_invites`),
        authDb(env).prepare('DROP TABLE admin_invites'),
        authDb(env).prepare('ALTER TABLE admin_invites_v2 RENAME TO admin_invites'),
        authDb(env).prepare('CREATE INDEX IF NOT EXISTS idx_admin_invites_email ON admin_invites(email)'),
      ]);
    }
  });
}

/* ------------------------------------------------------------------ *
 * Settings (manager, in Access)
 * ------------------------------------------------------------------ */

export interface SigninSettings {
  /** Staff may sign in with a one-time email code (offered only when email is set up). */
  emailCode: boolean;
  /** People with these email domains may join this team as panel members without an invite. */
  domains: string[];
}

const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** Public email services: joining by one of these would let anyone in. */
const PUBLIC_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'yahoo.co.in', 'ymail.com',
  'icloud.com', 'me.com', 'mac.com', 'proton.me', 'protonmail.com', 'aol.com', 'gmx.com', 'gmx.net', 'mail.com', 'yandex.com',
  'zoho.com', 'zohomail.com', 'rediffmail.com', 'fastmail.com', 'hey.com', 'tutanota.com', 'qq.com', '163.com',
]);

/** The settings key for a team's join-by-domain list (Support keeps the original key). */
export function domainsKey(team: TeamId): string {
  return team === 'support' ? 'signin_domains' : `signin_domains_${team}`;
}

/** Sign-in settings. Email codes are for the whole site; the domain list is per team. */
export async function getSigninSettings(env: Env, team: TeamId = 'support'): Promise<SigninSettings> {
  const out: SigninSettings = { emailCode: true, domains: [] };
  const dkey = domainsKey(team);
  try {
    const rows = (await authDb(env).prepare('SELECT key, value FROM settings WHERE key IN (?, ?)').bind('signin_email_code', dkey).all<{ key: string; value: string }>()).results ?? [];
    for (const r of rows) {
      if (r.key === 'signin_email_code') out.emailCode = r.value !== '0';
      if (r.key === dkey) {
        try {
          const a = JSON.parse(r.value);
          if (Array.isArray(a)) out.domains = a.map((d) => String(d).toLowerCase()).filter((d) => DOMAIN_RE.test(d) && !PUBLIC_DOMAINS.has(d));
        } catch { /* keep [] */ }
      }
    }
  } catch { /* settings table not created yet: defaults */ }
  return out;
}

/** Validates and saves the fields present in `b`. Returns an error message or null. */
export async function saveSigninSettings(env: Env, b: Record<string, unknown>, team: TeamId = 'support'): Promise<string | null> {
  const stmts: D1PreparedStatement[] = [];
  const put = authDb(env).prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  if (b.emailCode !== undefined) {
    if (typeof b.emailCode !== 'boolean') return 'Email codes: send true or false.';
    stmts.push(put.bind('signin_email_code', b.emailCode ? '1' : '0'));
  }
  if (b.domains !== undefined) {
    if (!Array.isArray(b.domains)) return 'Domains: send a list.';
    const list = [...new Set(b.domains.map((d) => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
    if (list.length > MAX_DOMAINS) return `At most ${MAX_DOMAINS} domains.`;
    for (const d of list) {
      if (!DOMAIN_RE.test(d)) return `"${d.slice(0, 60)}" is not a domain name (for example yourcompany.com).`;
      if (PUBLIC_DOMAINS.has(d)) return `"${d}" is a public email service, so anyone could join. Use your company's own domain.`;
    }
    stmts.push(put.bind(domainsKey(team), JSON.stringify(list)));
  }
  if (!stmts.length) return 'Nothing to save.';
  await authDb(env).batch(stmts);
  return null;
}

/** The teams whose join-by-domain list includes this email's domain. */
export async function teamsJoinableBy(env: Env, email: string, teams: TeamId[] = TEAM_IDS): Promise<TeamId[]> {
  const domain = emailDomain(email);
  const out: TeamId[] = [];
  for (const t of teams) if ((await getSigninSettings(env, t)).domains.includes(domain)) out.push(t);
  return out;
}

export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

/* ------------------------------------------------------------------ *
 * Invites
 * ------------------------------------------------------------------ */

export interface InviteRow {
  id: string; email: string; role: 'manager' | 'interviewer' | 'member'; team: TeamId; invited_by: string | null;
  created_at: string; expires_at: string; used_at: string | null; used_by: string | null; revoked_at: string | null; emailed: number;
}

/** Creates an invite and returns it with the secret token (shown once, never stored). */
export async function createInvite(env: Env, email: string, role: 'manager' | 'interviewer' | 'member', invitedBy: string, team: TeamId = 'support'): Promise<{ invite: InviteRow; token: string }> {
  const token = randomToken(32);
  const now = new Date();
  const invite: InviteRow = {
    id: newId('inv'), email, role, team, invited_by: invitedBy, created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + INVITE_DAYS * 86400_000).toISOString(),
    used_at: null, used_by: null, revoked_at: null, emailed: 0,
  };
  await authDb(env).prepare('INSERT INTO admin_invites (id, token_hash, email, role, invited_by, created_at, expires_at, team) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(invite.id, await sha256b64url(token), email, role, invitedBy, invite.created_at, invite.expires_at, team).run();
  return { invite, token };
}

/** The invite behind a token if it can still be used (not used, revoked or expired). */
export async function pendingInviteByToken(env: Env, token: unknown): Promise<InviteRow | null> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const row = await authDb(env).prepare("SELECT * FROM admin_invites WHERE token_hash = ? AND COALESCE(kind, 'invite') = 'invite'").bind(await sha256b64url(token)).first<InviteRow>();
  if (!row || row.used_at || row.revoked_at || !(row.expires_at > new Date().toISOString())) return null;
  row.team = isTeamId(row.team) ? row.team : 'support';
  return row;
}

/* ------------------------------------------------------------------ *
 * Password reset links (a manager makes one; the person sets a new password)
 * ------------------------------------------------------------------ */

export interface ResetRow { id: string; user_id: string; email: string; expires_at: string; invited_by: string | null }

/**
 * Makes a one-use reset link for one account and returns its secret token (shown
 * once, never stored). Any older reset link for that account stops working.
 */
export async function createResetLink(env: Env, userId: string, email: string, createdBy: string): Promise<{ token: string; expiresAt: string; id: string }> {
  const token = randomToken(32);
  const now = new Date();
  const id = newId('rst');
  const expiresAt = new Date(now.getTime() + RESET_MINUTES * 60_000).toISOString();
  await authDb(env).batch([
    authDb(env).prepare("UPDATE admin_invites SET revoked_at = ? WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL AND revoked_at IS NULL").bind(now.toISOString(), userId),
    authDb(env).prepare("INSERT INTO admin_invites (id, token_hash, email, role, invited_by, created_at, expires_at, kind, user_id) VALUES (?, ?, ?, 'member', ?, ?, ?, 'reset', ?)")
      .bind(id, await sha256b64url(token), email, createdBy, now.toISOString(), expiresAt, userId),
  ]);
  return { token, expiresAt, id };
}

/** The reset link behind a token if it can still be used. */
export async function pendingResetByToken(env: Env, token: unknown): Promise<ResetRow | null> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const row = await authDb(env).prepare("SELECT id, user_id, email, expires_at, invited_by, used_at, revoked_at FROM admin_invites WHERE token_hash = ? AND kind = 'reset'")
    .bind(await sha256b64url(token)).first<ResetRow & { used_at: string | null; revoked_at: string | null }>();
  if (!row || !row.user_id || row.used_at || row.revoked_at || !(row.expires_at > new Date().toISOString())) return null;
  return { id: row.id, user_id: row.user_id, email: row.email, expires_at: row.expires_at, invited_by: row.invited_by };
}

/** Marks a reset link used, atomically: false if another request used it first. */
export async function useResetLink(env: Env, id: string): Promise<boolean> {
  const now = new Date().toISOString();
  const r = await authDb(env).prepare("UPDATE admin_invites SET used_at = ? WHERE id = ? AND kind = 'reset' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?")
    .bind(now, id, now).run();
  return !!r.meta?.changes;
}

/** Marks the invite used, atomically: false if another request used it first. */
export async function useInvite(env: Env, id: string, userId: string): Promise<boolean> {
  const r = await authDb(env).prepare('UPDATE admin_invites SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?')
    .bind(new Date().toISOString(), userId, id, new Date().toISOString()).run();
  return !!r.meta?.changes;
}

/* ------------------------------------------------------------------ *
 * One-time email codes
 * ------------------------------------------------------------------ */

async function codeHash(env: Env, email: string, code: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_SECRET || ''), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`talo-code:${email}:${code}`))));
}

/** A uniformly random 6-digit code. */
function sixDigits(): string {
  const buf = new Uint32Array(1);
  let n: number;
  do { crypto.getRandomValues(buf); n = buf[0]; } while (n >= 4_294_000_000); // no modulo bias
  return String(n % 1_000_000).padStart(6, '0');
}

/**
 * Makes a new code for `email`, replacing any earlier one. Returns null when this
 * email has had too many codes in the current window (the caller still answers as
 * if a code was sent, so the response never says whether the email has access).
 */
export async function issueEmailCode(env: Env, email: string): Promise<string | null> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const windowFloor = new Date(now - CODE_WINDOW_MINUTES * 60_000).toISOString();
  const code = sixDigits();
  // One statement, so two requests at once can't both slip under the limit: the
  // update only happens while this email has codes left in its window.
  const r = await authDb(env).prepare(
    `INSERT INTO admin_email_codes (email, code_hash, expires_at, attempts, sends, window_start) VALUES (?1, ?2, ?3, 0, 1, ?4)
     ON CONFLICT(email) DO UPDATE SET
       code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0,
       sends = CASE WHEN admin_email_codes.window_start > ?5 THEN admin_email_codes.sends + 1 ELSE 1 END,
       window_start = CASE WHEN admin_email_codes.window_start > ?5 THEN admin_email_codes.window_start ELSE excluded.window_start END
     WHERE admin_email_codes.window_start <= ?5 OR admin_email_codes.sends < ?6`
  ).bind(email, await codeHash(env, email, code), new Date(now + CODE_MINUTES * 60_000).toISOString(), nowIso, windowFloor, CODE_SENDS_PER_WINDOW).run();
  return r.meta?.changes ? code : null;
}

/**
 * Checks a typed code. Wrong codes count against the code; after CODE_MAX_ATTEMPTS
 * (or once it expires) it is dead and a new one is needed. A right code is used up.
 */
export async function checkEmailCode(env: Env, email: string, code: unknown): Promise<'ok' | 'wrong' | 'expired'> {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) return 'wrong';
  const row = await authDb(env).prepare('SELECT code_hash, expires_at, attempts FROM admin_email_codes WHERE email = ?').bind(email).first<{ code_hash: string; expires_at: string; attempts: number }>();
  if (!row || !(row.expires_at > new Date().toISOString()) || row.attempts >= CODE_MAX_ATTEMPTS) return 'expired';
  // Count the attempt first (atomically), so parallel guesses can't share one budget.
  const counted = await authDb(env).prepare('UPDATE admin_email_codes SET attempts = attempts + 1 WHERE email = ? AND attempts < ? AND code_hash = ?')
    .bind(email, CODE_MAX_ATTEMPTS, row.code_hash).run();
  if (!counted.meta?.changes) return 'expired';
  if (!timingSafeEqual(await codeHash(env, email, code.trim()), row.code_hash)) return 'wrong';
  // Used up: only the request that deletes the row signs in.
  const del = await authDb(env).prepare('DELETE FROM admin_email_codes WHERE email = ? AND code_hash = ?').bind(email, row.code_hash).run();
  return del.meta?.changes ? 'ok' : 'expired';
}

/** Daily clean-up: expired codes, and invites finished more than 30 days ago. */
export async function purgeSigninLeftovers(env: Env): Promise<void> {
  try {
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 30 * 86400_000).toISOString();
    await authDb(env).batch([
      authDb(env).prepare('DELETE FROM admin_email_codes WHERE expires_at < ?').bind(now),
      authDb(env).prepare('DELETE FROM admin_invites WHERE (used_at IS NOT NULL AND used_at < ?) OR (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?').bind(old, old, old),
    ]);
  } catch { /* tables not created yet */ }
}
