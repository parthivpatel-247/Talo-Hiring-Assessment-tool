import type { Env } from '../types';
import { staffLimitError } from '../lib/workspace-limits';
import {
  clearAdminSession, clearOAuthCookie, createAdminSession, createOAuthCookie, hashPassword, json, readOAuthCookie,
  revokeUserSessions, timingSafeEqual, verifyPassword, withCookie, adminWho, type AdminRole,
} from '../lib/auth';
import { googleAuthUrl, googleConfigured, googleExchange, GoogleSignInError, randomToken } from '../lib/google';
import { relayState } from '../lib/google-relay';
import { ssoConfig, ssoAuthUrl, ssoExchange, SsoError, SSO_CALLBACK_PATH } from '../lib/sso';
import { emailConfigured, htmlEscape, sendEmail } from '../lib/email';
import {
  checkEmailCode, CODE_MINUTES, createInvite, emailDomain, ensureSigninSchema, getSigninSettings, INVITE_DAYS, issueEmailCode,
  createResetLink, pendingInviteByToken, pendingResetByToken, RESET_MINUTES, saveSigninSettings, teamsJoinableBy, useInvite, useResetLink, type InviteRow,
} from '../lib/signin';
import { homeTeam, isMultiTeam, teamEnv, teamsOf, TEAM_NAMES, type TeamId } from '../lib/teams';
import { ensureTeams, gateRole, isOwner, membershipsOf, roleIn, setMembership, teamRoleOf, type TeamRole } from '../lib/staff';
import { authDb, newId } from '../lib/db';
import { isDocs } from '../lib/team';
import { beginSetup, checkCode, confirmSetup, makeTicket, readTicket, requiredForManagers, signinGate, twoStepRule, type Ticket } from '../lib/twostep';
import {
  adminSigninBegin, adminSigninFailed, adminSigninSucceeded, bucket, ensureRateLimitTable, longestBlock, recordFailure, signinNetwork,
  tooMany, unlockAdminAccount, waitText,
} from '../lib/ratelimit';

/**
 * Staff sign-in routes (both sites): Google sign-in, one-time email codes and invite links.
 *
 * Signed out (handled before the admin session check):
 *   GET  /api/admin/auth/options          which sign-in methods this site offers
 *   POST /api/admin/auth/google/start     → { url } of Google's account chooser
 *   GET  /api/admin/auth/google/callback  Google sends the browser back here
 *   POST /api/admin/auth/invite/lookup    who an invite link is for (and whether that email has an account)
 *   POST /api/admin/auth/invite/accept    { token, name, password } joins with a new password account,
 *                                         or { token, password } adds the team to an existing account
 *   POST /api/admin/auth/reset/lookup     who a password reset link is for
 *   POST /api/admin/auth/reset            { token, password } sets a new password and signs in
 *   POST /api/admin/auth/email/start      { email, invite? } → emails a 6-digit code (same answer either way)
 *   POST /api/admin/auth/email/verify     { email, code, invite? } → signs in
 *
 * Manager only:
 *   GET  /api/admin/invites               recent invites (never their links)
 *   POST /api/admin/invites               { email, role } → a one-use link, emailed if email is set up
 *   POST /api/admin/invites/:id/revoke    withdraw a pending invite
 *   POST /api/admin/invites/:id/resend    replace it with a fresh link (the old one stops working)
 *   GET/POST /api/admin/signin-settings   the email-code switch and the join-by-domain list
 *   POST /api/admin/members/:id/reset-link a one-use password reset link (1 hour), emailed if email is set up
 *
 * Accounts are matched by Google's permanent id (sub) once linked. An existing
 * account is linked by email only when Google is the authority for that address
 * (a Gmail address, or a Google Workspace account on the address's own domain);
 * anyone else joins through an invite. The shared panel login never links to one
 * person's Google account. An email code proves the person reads that inbox right
 * now; it signs in to an existing account, or joins through an invite. People on a
 * domain the manager allows may also join as panel members without an invite (a
 * Google account must be a Workspace account on that domain). Whether an
 * email has access is never revealed: a code is "sent" either way. A candidate
 * never reaches any of this.
 */

/** Helpers that live in admin.ts, passed in so the two files don't import each other. */
export interface AuthDeps {
  ensureAuthSchema(env: Env): Promise<void>;
  ensureConfigAccount(env: Env, email: string, role: AdminRole): Promise<{ id: string; role: AdminRole }>;
  audit(env: Env, action: string, candidateId: string | null, detail?: string): Promise<void>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLE_TEXT: Record<TeamRole, string> = { manager: 'manager', interviewer: 'interviewer', member: 'panel member' };
const CALLBACK_PATH = '/api/admin/auth/google/callback';

/** Messages for the codes the sign-in page shows (the page has the same text). */
export const SIGNIN_ERRORS: Record<string, string> = {
  google_failed: 'Google sign-in did not complete. Please try again.',
  google_cancelled: 'Google sign-in was cancelled.',
  email_unverified: 'Google has not verified this email address.',
  expired_attempt: 'That sign-in took too long or was started in another tab. Please try again.',
  no_access: 'This account has no access to Talo admin. Ask a manager to send you an invite.',
  disabled: 'This account is disabled. Ask a manager to enable it.',
  invite_invalid: 'This invite link has expired, been used or been withdrawn. Ask a manager for a new one.',
  invite_email_mismatch: 'This invite is for a different email address. Sign in with the account for the invited email.',
  account_mismatch: 'This email is already linked to a different Google account.',
  google_in_use: 'This Google account is already linked to another Talo account.',
  shared_account: 'The shared panel login cannot sign in this way. Ask a manager for your own invite.',
  not_authoritative: 'Google cannot confirm this address belongs to you (it is not a Gmail or Google Workspace address). Ask a manager to send you an invite.',
  not_configured: 'Google sign-in is not set up on this site.',
  code_off: 'Sign-in with an emailed code is not available on this site.',
  code_wrong: 'That code is wrong or has expired. Use the code in the latest email, or send a new one.',
  reset_invalid: 'This reset link has expired, been used or been replaced. Ask a manager for a new one.',
  use_google: 'This account signs in with Google. Use "Continue with Google" to accept the invite.',
  sso_failed: 'Single sign-on did not complete. Please try again.',
  sso_cancelled: 'Single sign-on was cancelled.',
  sso_no_email: 'Your sign-in provider did not send an email address. Ask your IT team to include the email claim.',
  sso_domain: 'Your email is not in a domain this site\u2019s single sign-on is set up for.',
  sso_off: 'Single sign-on is not set up on this site.',
};

// Invite and reset links, per network: wrong or dead links opened in 15 minutes
// before that network is paused for 15 minutes (a link has 256 random bits, so this
// only slows down someone poking at the endpoint).
export const LINK_FAILS_PER_NETWORK = 30;
const LINK_NET_WINDOW = 15 * 60;
const LINK_PAUSED = (s: number) => `Too many invalid links were opened from this network. Please wait ${waitText(s)}.`;

/** Refuse while this network is paused for bad links. Returns the bucket to count failures in. */
async function linkGuard(env: Env, request: Request): Promise<{ refused: Response } | { bucket: string }> {
  await ensureRateLimitTable(env);
  const b = await bucket(env, 'adm-link-fail', signinNetwork(request));
  const paused = await longestBlock(env, [b]);
  if (paused > 0) return { refused: tooMany(LINK_PAUSED(paused), paused) };
  return { bucket: b };
}
async function linkFailed(env: Env, b: string, code: 'invite_invalid' | 'reset_invalid'): Promise<Response> {
  const r = await recordFailure(env, b, LINK_FAILS_PER_NETWORK, LINK_NET_WINDOW, LINK_NET_WINDOW);
  if (r.locked) return tooMany(LINK_PAUSED(LINK_NET_WINDOW), LINK_NET_WINDOW);
  return json({ error: SIGNIN_ERRORS[code], code }, { status: 404 });
}
function passwordProblem(p: unknown): string | null {
  if (typeof p !== 'string' || p.length < 10 || p.length > 256) return 'Use a password of 10 to 256 characters.';
  return null;
}

// Email codes, per network (a whole campus can share one): codes asked for, and
// wrong codes typed, in 15 minutes before that network is paused for 15 minutes.
export const CODE_SENDS_PER_NETWORK = 30;
export const CODE_FAILS_PER_NETWORK = 30;
const CODE_NET_WINDOW = 15 * 60;

/** Is the email-code sign-in offered right now? (Email set up, and not switched off in Access.) */
export async function emailCodeAvailable(env: Env): Promise<boolean> {
  return emailConfigured(env) && (await getSigninSettings(env)).emailCode;
}

function siteName(env: Env): string {
  return isDocs(env) ? 'Writers hiring' : 'Support hiring';
}
function cfgEmail(v: string | undefined): string {
  return (v || '').trim().toLowerCase();
}
function nameFromEmail(email: string): string {
  const local = email.split('@')[0] || email;
  const name = local.split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
  return (name || email).slice(0, 64);
}
function redirect(location: string, cookies: string[] = []): Response {
  const r = new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  for (const c of cookies) r.headers.append('Set-Cookie', c);
  return r;
}
function signinErrorRedirect(code: string): Response {
  return redirect(`/admin/?signin_error=${encodeURIComponent(code)}`, [clearOAuthCookie()]);
}

/** Is Google the authority for this address, so its "verified" means the person owns it now? */
function googleAuthoritative(email: string, hd: string | null): boolean {
  return email.endsWith('@gmail.com') || (!!hd && emailDomain(email) === hd);
}

/* ------------------------------------------------------------------ *
 * Signing in (shared by every method)
 * ------------------------------------------------------------------ */

export interface SigninIdentity {
  email: string;           // lower-cased, verified by the method
  sub: string | null;      // Google's id (null for methods without one)
  name: string;
  hd: string | null;       // Google Workspace domain, if any
  method: 'google' | 'email' | 'sso'; // sso: the company's own provider, the authority for its domains (lib/sso.ts)
}
type Outcome = { ok: true; role: AdminRole; userId: string; team?: TeamId } | { ok: false; code: string };
type UserRow = { id: string; username: string; email: string | null; role: string; active: number; google_sub: string | null };

const USER_COLS = 'id, username, email, role, active, google_sub';

/**
 * Creates the account, unless one with this email (or this Google id) appeared in the
 * meantime: two sign-ins at once must not make two accounts. Returns null then.
 */
async function createAccount(env: Env, ident: SigninIdentity, role: AdminRole, team: TeamId = 'support'): Promise<string | null> {
  // admin_users.role is the Support role: someone joining Writers only is not a Support manager.
  if (isMultiTeam(env) && team !== 'support') role = 'member';
  const id = newId('usr');
  const { salt, hash } = await hashPassword(crypto.randomUUID() + crypto.randomUUID()); // unusable: signs in with Google
  let name = (ident.name || '').trim().slice(0, 64) || nameFromEmail(ident.email);
  if (await authDb(env).prepare('SELECT 1 FROM admin_users WHERE username = ?').bind(name).first()) name = `${name} (${ident.email})`.slice(0, 64);
  if (await authDb(env).prepare('SELECT 1 FROM admin_users WHERE username = ?').bind(name).first()) name = `${name.slice(0, 55)} ${id.slice(-8)}`;
  try {
    const r = await authDb(env).prepare(
      `INSERT INTO admin_users (id, username, email, pass_salt, pass_hash, role, active, google_sub)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, 1, ?7 WHERE NOT EXISTS (SELECT 1 FROM admin_users WHERE email = ?3)`
    ).bind(id, name, ident.email, salt, hash, role, ident.sub).run();
    return r.meta?.changes ? id : null;
  } catch (err) {
    // The unique Google id or display name was taken by a sign-in running at the same moment.
    if (/UNIQUE|constraint/i.test(String(err))) return null;
    throw err;
  }
}

/** A new account that signs in with its own password (invite accepted with a password). */
async function createPasswordAccount(env: Env, email: string, name: string, password: string, role: AdminRole): Promise<string | null> {
  const id = newId('usr');
  const { salt, hash } = await hashPassword(password);
  let display = name.slice(0, 64);
  if (await authDb(env).prepare('SELECT 1 FROM admin_users WHERE username = ?').bind(display).first()) display = `${display} (${email})`.slice(0, 64);
  if (await authDb(env).prepare('SELECT 1 FROM admin_users WHERE username = ?').bind(display).first()) display = `${display.slice(0, 55)} ${id.slice(-8)}`;
  try {
    const r = await authDb(env).prepare(
      `INSERT INTO admin_users (id, username, email, pass_salt, pass_hash, role, active)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, 1 WHERE NOT EXISTS (SELECT 1 FROM admin_users WHERE email = ?3)`
    ).bind(id, display, email, salt, hash, role).run();
    return r.meta?.changes ? id : null;
  } catch (err) {
    if (/UNIQUE|constraint/i.test(String(err))) return null;
    throw err;
  }
}

/**
 * Decides whether this verified identity may sign in, and as which account.
 * Creates or links the account when an invite (or the main manager email) allows it.
 */
export async function finishSignIn(env: Env, deps: AuthDeps, ident: SigninIdentity, inviteToken: string | null): Promise<Outcome> {
  await deps.ensureAuthSchema(env);
  await ensureSigninSchema(env);
  await ensureTeams(env); // two teams: the writers site's accounts are here before any lookup
  const fail = (code: string): Outcome => ({ ok: false, code });
  const adminEmail = cfgEmail(env.ADMIN_EMAIL);
  const panelEmail = cfgEmail(env.PANEL_EMAIL);
  if (panelEmail && ident.email === panelEmail) return fail('shared_account');

  const bySub = ident.sub ? await authDb(env).prepare(`SELECT ${USER_COLS} FROM admin_users WHERE google_sub = ?`).bind(ident.sub).first<UserRow>() : null;
  // Older accounts may have their email only as the display name.
  const byEmail = await authDb(env).prepare(`SELECT ${USER_COLS} FROM admin_users WHERE email = ? OR (email IS NULL AND lower(username) = ?) ORDER BY email IS NULL LIMIT 1`)
    .bind(ident.email, ident.email).first<UserRow>();

  // ---- With an invite: the invite decides the role. ----
  if (inviteToken) {
    const inv = await pendingInviteByToken(env, inviteToken);
    if (!inv) return fail('invite_invalid');
    if (inv.email !== ident.email) return fail('invite_email_mismatch');
    if (bySub && (!byEmail || bySub.id !== byEmail.id)) return fail('google_in_use');
    if (byEmail && ident.sub && byEmail.google_sub && byEmail.google_sub !== ident.sub) return fail('account_mismatch');
    if (byEmail && panelEmail && cfgEmail(byEmail.email || '') === panelEmail) return fail('shared_account');
    // Claim the invite first, atomically: of two tabs accepting at once, one wins.
    if (!(await useInvite(env, inv.id, ident.email))) return fail('invite_invalid');
    const multi = isMultiTeam(env);
    let target = byEmail;
    let userId = target ? target.id : await createAccount(env, ident, gateRole(inv.role), inv.team);
    if (!userId) {
      // Created by another sign-in a moment ago: take that account.
      target = await authDb(env).prepare(`SELECT ${USER_COLS} FROM admin_users WHERE email = ?`).bind(ident.email).first<UserRow>();
      if (!target) return fail('expired_attempt');
      userId = target.id;
    }
    if (target) {
      // Two teams: the invite sets the role in its own team only (team_members below).
      const r = await authDb(env).prepare(`UPDATE admin_users SET ${multi ? '' : 'role = ?, '}active = 1, email = ?, google_sub = COALESCE(?, google_sub) WHERE id = ? AND (google_sub IS NULL OR ? IS NULL OR google_sub = ?)`)
        .bind(...(multi ? [] : [gateRole(inv.role)]), ident.email, ident.sub, target.id, ident.sub, ident.sub).run();
      if (!r.meta?.changes) return fail('account_mismatch');
    }
    if (multi) await setMembership(env, userId, inv.team, inv.role);
    await authDb(env).prepare('UPDATE admin_invites SET used_by = ? WHERE id = ?').bind(userId, inv.id).run();
    await deps.audit(teamEnv(env, inv.team), 'invite_accept', null, `${ident.email} joined as ${ROLE_TEXT[teamRoleOf(inv.role)]} (${ident.method})`);
    return { ok: true, role: gateRole(inv.role), userId, team: inv.team };
  }

  // ---- Without an invite: an account that already exists. ----
  const viaGoogle = ident.method === 'google';
  let row: UserRow | null = bySub;
  let link = false;
  if (!row && byEmail) {
    if (viaGoogle) {
      if (byEmail.google_sub) return fail('account_mismatch'); // linked to another Google account
      if (!googleAuthoritative(ident.email, ident.hd)) return fail('not_authoritative');
      link = true;
    }
    row = byEmail; // an email code proves the inbox, which is what the account is keyed by
  }
  if (!row && adminEmail && ident.email === adminEmail) {
    // The main manager (ADMIN_EMAIL) may use Google or a code before ever using the password.
    if (viaGoogle && !googleAuthoritative(ident.email, ident.hd)) return fail('not_authoritative');
    const acct = await deps.ensureConfigAccount(env, ident.email, 'manager');
    row = await authDb(env).prepare(`SELECT ${USER_COLS} FROM admin_users WHERE id = ?`).bind(acct.id).first<UserRow>();
    link = viaGoogle;
  }
  if (!row) {
    // Join by domain: a new panel member, if the manager allows this email's domain.
    // (A disabled account never gets here: it exists, so it stays out.)
    const domain = emailDomain(ident.email);
    const joinable = await teamsJoinableBy(env, ident.email, teamsOf(env));
    if (!joinable.length) return fail('no_access');
    if (viaGoogle && ident.hd !== domain) return fail('not_authoritative');
    const userId = await createAccount(env, ident, 'member', joinable[0]);
    if (!userId) return fail('expired_attempt'); // another sign-in made it a moment ago: sign in again
    if (isMultiTeam(env)) for (const t of joinable) await setMembership(env, userId, t, 'member');
    for (const t of joinable) await deps.audit(teamEnv(env, t), 'domain_join', null, `${ident.email} joined as panel member (${domain}, ${ident.method})`);
    return { ok: true, role: 'member', userId, team: joinable[0] };
  }
  if (!row.active) return fail('disabled');
  if (panelEmail && cfgEmail(row.email || '') === panelEmail) return fail('shared_account');
  // Two teams: an account must be in at least one team. Someone in none may still join
  // a team whose domain list has their address (same proof rules as a new account).
  if (isMultiTeam(env) && !(await membershipsOf(env, row.id)).length) {
    const joinable = await teamsJoinableBy(env, ident.email, teamsOf(env));
    if (!joinable.length || (viaGoogle && ident.hd !== emailDomain(ident.email))) return fail('no_access');
    for (const t of joinable) await setMembership(env, row.id, t, 'member');
  }
  if (link && ident.sub) {
    const r = await authDb(env).prepare('UPDATE admin_users SET google_sub = ?, email = COALESCE(email, ?) WHERE id = ? AND google_sub IS NULL')
      .bind(ident.sub, ident.email, row.id).run();
    if (!r.meta?.changes) return fail('account_mismatch');
    await deps.audit(env, 'google_linked', null, `${row.username} <${ident.email}> now signs in with Google`);
  }
  return { ok: true, role: row.role === 'manager' ? 'manager' : 'member', userId: row.id };
}

/** Starts the session for a successful sign-in. Returns the Set-Cookie for it. */
async function startSession(env: Env, request: Request, deps: AuthDeps, out: { role: AdminRole; userId: string; team?: TeamId }, method: string, email: string, viaConfig: AdminRole | null = null): Promise<string> {
  await authDb(env).prepare('UPDATE admin_users SET last_signin_at = ?, last_signin_method = ? WHERE id = ?')
    .bind(new Date().toISOString(), method, out.userId).run();
  // This browser's earlier admin session (another person on a shared laptop) ends here.
  await clearAdminSession(env, request);
  const { cookie } = await createAdminSession(env, out.role, out.userId, viaConfig, out.team ?? null);
  await deps.audit(env, `signin_${method}`, null, `${email} signed in (${out.role === 'manager' ? 'manager' : 'panel member'})`);
  return cookie;
}

/**
 * Two-step sign-in (lib/twostep.ts): if the account has it on, or must set it up, the
 * browser gets a short-lived ticket instead of a session, and finishes at
 * /api/admin/auth/2step. Otherwise the session starts now.
 */
async function sessionOrTwoStep(env: Env, request: Request, deps: AuthDeps, out: { role: AdminRole; userId: string; team?: TeamId }, method: string, email: string, body: Record<string, unknown>): Promise<Response> {
  const gate = await signinGate(env, out.userId, out.role);
  if (gate) {
    const ticket = await makeTicket(env, { uid: out.userId, role: out.role, team: out.team ?? null, method, email, kind: gate, cfg: null });
    return json({ ...body, ok: true, signedIn: false, twoStep: gate, ticket });
  }
  const cookie = await startSession(env, request, deps, out, method, email);
  return withCookie(json(body), cookie);
}

/** Finishes a sign-in held by a two-step ticket (the account must still be active). */
async function finishTicket(env: Env, request: Request, deps: AuthDeps, t: Ticket, extra: Record<string, unknown> = {}): Promise<Response> {
  const u = await authDb(env).prepare('SELECT active FROM admin_users WHERE id = ?').bind(t.uid).first<{ active: number }>();
  if (!u || !u.active) return json({ error: SIGNIN_ERRORS.disabled || 'This account is disabled.', code: 'disabled' }, { status: 403 });
  const cookie = await startSession(env, request, deps, { role: t.role, userId: t.uid, team: (t.team as TeamId) || undefined }, t.method, t.email, t.cfg);
  return withCookie(json({ ok: true, role: t.role, ...extra }), cookie);
}

/* ------------------------------------------------------------------ *
 * Signed-out routes
 * ------------------------------------------------------------------ */

export async function handleAdminAuthRoute(request: Request, env: Env, path: string, deps: AuthDeps, ctx: ExecutionContext): Promise<Response | null> {
  if (!path.startsWith('/api/admin/auth/')) return null;

  // Two-step sign-in: the code after the password (or setting it up when required).
  if (path === '/api/admin/auth/2step' || path === '/api/admin/auth/2step/setup' || path === '/api/admin/auth/2step/confirm') {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
    const b = await request.json<{ ticket?: unknown; code?: unknown }>().catch(() => ({} as { ticket?: unknown; code?: unknown }));
    const t = await readTicket(env, b.ticket);
    if (!t) return json({ error: 'This sign-in has expired. Please sign in again.', code: 'expired_attempt' }, { status: 401 });
    if (path === '/api/admin/auth/2step') {
      if (t.kind !== 'code') return json({ error: 'Set up two-step sign-in first.' }, { status: 409 });
      const r = await checkCode(env, t.uid, b.code);
      if (r === 'locked') return json({ error: 'Too many wrong codes. Wait 15 minutes, or ask a manager to turn two-step off for you.', code: 'locked' }, { status: 429 });
      if (r === 'wrong') return json({ error: 'That code is not right. Use the newest code from your app, or a backup code.', code: 'code_wrong' }, { status: 401 });
      if (r === 'off' && (await signinGate(env, t.uid, t.role)) === 'setup') return json({ error: 'Set up two-step sign-in first. Please sign in again.' }, { status: 409 });
      return finishTicket(env, request, deps, t);
    }
    if (t.kind !== 'setup') return json({ error: 'Two-step sign-in is already on for this account.' }, { status: 409 });
    if (path === '/api/admin/auth/2step/setup') return json({ ok: true, ...(await beginSetup(env, t.uid, t.email, isMultiTeam(env) ? 'Talo' : siteName(env))) });
    const done = await confirmSetup(env, t.uid, b.code);
    if (!done.ok) return json({ error: done.error }, { status: 400 });
    await deps.audit(env, 'two_step_on', null, `${t.email} turned on two-step sign-in`);
    return finishTicket(env, request, deps, t, { backupCodes: done.backupCodes });
  }

  if (path === '/api/admin/auth/options' && request.method === 'GET') {
    const sso = await ssoConfig(env).catch(() => null);
    return json({ google: googleConfigured(env), emailCode: await emailCodeAvailable(env), sso: sso ? sso.label : null, siteName: isMultiTeam(env) ? 'Talo' : siteName(env) });
  }

  if (path === '/api/admin/auth/email/start' && request.method === 'POST') {
    if (!(await emailCodeAvailable(env))) return json({ error: SIGNIN_ERRORS.code_off, code: 'code_off' }, { status: 404 });
    const b = await request.json<{ email?: unknown; invite?: unknown }>().catch(() => ({} as { email?: unknown; invite?: unknown }));
    const email = String(b.email ?? '').trim().toLowerCase();
    if (!email || email.length > 200 || !EMAIL_RE.test(email)) return json({ error: 'Enter a valid email address.' }, { status: 400 });
    await ensureRateLimitTable(env);
    const netBucket = await bucket(env, 'adm-code-send', signinNetwork(request));
    const paused = await longestBlock(env, [netBucket]);
    if (paused > 0) return tooMany(`Too many sign-in codes were asked for from this network. Please wait ${waitText(paused)}.`, paused);
    const counted = await recordFailure(env, netBucket, CODE_SENDS_PER_NETWORK, CODE_NET_WINDOW, CODE_NET_WINDOW);
    if (counted.count > CODE_SENDS_PER_NETWORK) return tooMany(`Too many sign-in codes were asked for from this network. Please wait ${waitText(CODE_NET_WINDOW)}.`, CODE_NET_WINDOW);
    const invite = typeof b.invite === 'string' && b.invite ? b.invite : null;
    // Decided and sent after the answer, so neither the answer nor its timing says
    // whether this email has access.
    ctx.waitUntil(sendSigninCode(env, deps, email, invite).catch((err) => console.error('Sign-in code not sent:', err)));
    return json({ ok: true, minutes: CODE_MINUTES });
  }

  if (path === '/api/admin/auth/email/verify' && request.method === 'POST') {
    if (!(await emailCodeAvailable(env))) return json({ error: SIGNIN_ERRORS.code_off, code: 'code_off' }, { status: 404 });
    const b = await request.json<{ email?: unknown; code?: unknown; invite?: unknown }>().catch(() => ({} as { email?: unknown; code?: unknown; invite?: unknown }));
    const email = String(b.email ?? '').trim().toLowerCase();
    if (!email || email.length > 200 || !EMAIL_RE.test(email)) return json({ error: 'Enter a valid email address.' }, { status: 400 });
    await ensureRateLimitTable(env);
    const failBucket = await bucket(env, 'adm-code-fail', signinNetwork(request));
    const paused = await longestBlock(env, [failBucket]);
    if (paused > 0) return tooMany(`Too many wrong codes from this network. Please wait ${waitText(paused)}.`, paused);
    await deps.ensureAuthSchema(env);
    await ensureSigninSchema(env);
    const result = await checkEmailCode(env, email, b.code);
    if (result !== 'ok') {
      const r = await recordFailure(env, failBucket, CODE_FAILS_PER_NETWORK, CODE_NET_WINDOW, CODE_NET_WINDOW);
      if (r.locked) return tooMany(`Too many wrong codes from this network. Please wait ${waitText(CODE_NET_WINDOW)}.`, CODE_NET_WINDOW);
      return json({ error: SIGNIN_ERRORS.code_wrong, code: 'code_wrong' }, { status: 401 });
    }
    const invite = typeof b.invite === 'string' && b.invite ? b.invite : null;
    const out = await finishSignIn(env, deps, { email, sub: null, name: '', hd: null, method: 'email' }, invite);
    if (!out.ok) return json({ error: SIGNIN_ERRORS[out.code] || SIGNIN_ERRORS.no_access, code: out.code }, { status: 403 });
    return sessionOrTwoStep(env, request, deps, out, 'email', email, { ok: true, role: out.role });
  }

  if (path === '/api/admin/auth/invite/lookup' && request.method === 'POST') {
    const b = await request.json<{ token?: unknown }>().catch(() => ({} as { token?: unknown }));
    await deps.ensureAuthSchema(env);
    await ensureSigninSchema(env);
    const guard = await linkGuard(env, request);
    if ('refused' in guard) return guard.refused;
    const inv = await pendingInviteByToken(env, b.token);
    if (!inv) return linkFailed(env, guard.bucket, 'invite_invalid');
    await ensureTeams(env);
    const acct = await authDb(env).prepare('SELECT active, google_sub FROM admin_users WHERE email = ? OR (email IS NULL AND lower(username) = ?) ORDER BY email IS NULL LIMIT 1')
      .bind(inv.email, inv.email).first<{ active: number; google_sub: string | null }>();
    return json({
      email: inv.email, role: inv.role, team: inv.team, expiresAt: inv.expires_at, invitedBy: inv.invited_by,
      siteName: isMultiTeam(env) ? TEAM_NAMES[inv.team] : siteName(env), google: googleConfigured(env), emailCode: await emailCodeAvailable(env),
      // What the invite page offers: a new account sets a name and password; an existing
      // account confirms with its password (or Google, when it is linked to Google).
      account: acct ? (acct.active ? (acct.google_sub ? 'google' : 'password') : 'disabled') : 'none',
    });
  }

  if (path === '/api/admin/auth/invite/accept' && request.method === 'POST') {
    const b = await request.json<{ token?: unknown; name?: unknown; password?: unknown }>().catch(() => ({} as { token?: unknown; name?: unknown; password?: unknown }));
    await deps.ensureAuthSchema(env);
    await ensureSigninSchema(env);
    await ensureTeams(env);
    const guard = await linkGuard(env, request);
    if ('refused' in guard) return guard.refused;
    const inv = await pendingInviteByToken(env, b.token);
    if (!inv) return linkFailed(env, guard.bucket, 'invite_invalid');
    const panelEmail = cfgEmail(env.PANEL_EMAIL);
    if (panelEmail && inv.email === panelEmail) return json({ error: SIGNIN_ERRORS.shared_account, code: 'shared_account' }, { status: 403 });
    const password = typeof b.password === 'string' ? b.password : '';
    const multi = isMultiTeam(env);
    const existing = await authDb(env).prepare(`SELECT ${USER_COLS}, pass_salt, pass_hash FROM admin_users WHERE email = ? OR (email IS NULL AND lower(username) = ?) ORDER BY email IS NULL LIMIT 1`)
      .bind(inv.email, inv.email).first<UserRow & { pass_salt: string; pass_hash: string }>();
    let userId: string;
    let deviceCookie: string | null = null;
    if (existing) {
      // Already has a Talo account (for example in the other team): prove it is theirs.
      if (!existing.active) return json({ error: SIGNIN_ERRORS.disabled, code: 'disabled' }, { status: 403 });
      if (existing.google_sub) return json({ error: SIGNIN_ERRORS.use_google, code: 'use_google' }, { status: 409 });
      if (!password || password.length > 1024) return json({ error: 'Enter the password of your Talo account.' }, { status: 400 });
      const account = `u:${existing.id}`;
      const begun = await adminSigninBegin(env, request, account);
      if ('refused' in begun) return begun.refused;
      if (!(await verifyPassword(password, existing.pass_salt, existing.pass_hash))) {
        return adminSigninFailed(env, begun.state, inv.email, newId);
      }
      if (!(await useInvite(env, inv.id, inv.email))) return linkFailed(env, guard.bucket, 'invite_invalid');
      if (multi) await setMembership(env, existing.id, inv.team, inv.role);
      else await authDb(env).prepare('UPDATE admin_users SET role = ?, email = COALESCE(email, ?) WHERE id = ?').bind(gateRole(inv.role), inv.email, existing.id).run();
      deviceCookie = await adminSigninSucceeded(env, request, begun.state, account);
      userId = existing.id;
    } else {
      const name = String(b.name ?? '').trim().replace(/\s+/g, ' ');
      if (!name || name.length > 64) return json({ error: 'Enter your name (up to 64 characters).' }, { status: 400 });
      const bad = passwordProblem(b.password);
      if (bad) return json({ error: bad }, { status: 400 });
      // Claim the invite first, atomically: of two tabs accepting at once, one wins.
      if (!(await useInvite(env, inv.id, inv.email))) return linkFailed(env, guard.bucket, 'invite_invalid');
      const made = await createPasswordAccount(env, inv.email, name, password, multi && inv.team !== 'support' ? 'member' : gateRole(inv.role));
      if (!made) return json({ error: SIGNIN_ERRORS.expired_attempt, code: 'expired_attempt' }, { status: 409 });
      userId = made;
      if (multi) await setMembership(env, userId, inv.team, inv.role);
    }
    await authDb(env).prepare('UPDATE admin_invites SET used_by = ? WHERE id = ?').bind(userId, inv.id).run();
    await deps.audit(teamEnv(env, inv.team), 'invite_accept', null, `${inv.email} joined as ${ROLE_TEXT[teamRoleOf(inv.role)]} (${existing ? 'existing account' : 'password'})`);
    const res = await sessionOrTwoStep(env, request, deps, { role: gateRole(inv.role), userId, team: multi ? inv.team : undefined }, 'password', inv.email, { ok: true, role: gateRole(inv.role), teamRole: teamRoleOf(inv.role), team: inv.team });
    return deviceCookie ? withCookie(res, deviceCookie) : res;
  }

  if (path === '/api/admin/auth/reset/lookup' && request.method === 'POST') {
    const b = await request.json<{ token?: unknown }>().catch(() => ({} as { token?: unknown }));
    await deps.ensureAuthSchema(env);
    await ensureSigninSchema(env);
    const guard = await linkGuard(env, request);
    if ('refused' in guard) return guard.refused;
    const r = await pendingResetByToken(env, b.token);
    if (!r) return linkFailed(env, guard.bucket, 'reset_invalid');
    const u = await authDb(env).prepare('SELECT username, active FROM admin_users WHERE id = ?').bind(r.user_id).first<{ username: string; active: number }>();
    if (!u?.active) return json({ error: SIGNIN_ERRORS.disabled, code: 'disabled' }, { status: 403 });
    return json({ email: r.email, name: u.username, expiresAt: r.expires_at, siteName: isMultiTeam(env) ? 'Talo' : siteName(env) });
  }

  if (path === '/api/admin/auth/reset' && request.method === 'POST') {
    const b = await request.json<{ token?: unknown; password?: unknown }>().catch(() => ({} as { token?: unknown; password?: unknown }));
    await deps.ensureAuthSchema(env);
    await ensureSigninSchema(env);
    await ensureTeams(env);
    const guard = await linkGuard(env, request);
    if ('refused' in guard) return guard.refused;
    const r = await pendingResetByToken(env, b.token);
    if (!r) return linkFailed(env, guard.bucket, 'reset_invalid');
    const bad = passwordProblem(b.password);
    if (bad) return json({ error: bad }, { status: 400 });
    const u = await authDb(env).prepare('SELECT id, role, active, email FROM admin_users WHERE id = ?').bind(r.user_id).first<{ id: string; role: string; active: number; email: string | null }>();
    if (!u?.active) return json({ error: SIGNIN_ERRORS.disabled, code: 'disabled' }, { status: 403 });
    const cfg = [cfgEmail(env.ADMIN_EMAIL), cfgEmail(env.PANEL_EMAIL)].filter(Boolean);
    if (cfg.includes(cfgEmail(u.email || ''))) return json({ error: SIGNIN_ERRORS.reset_invalid, code: 'reset_invalid' }, { status: 404 });
    if (!(await useResetLink(env, r.id))) return linkFailed(env, guard.bucket, 'reset_invalid');
    const { salt, hash } = await hashPassword(b.password as string);
    // A new password switches the account to password sign-in (as when a manager sets one).
    await authDb(env).prepare('UPDATE admin_users SET pass_salt = ?, pass_hash = ?, google_sub = NULL WHERE id = ?').bind(salt, hash, u.id).run();
    await revokeUserSessions(env, u.id); // every other browser is signed out
    await unlockAdminAccount(env, `u:${u.id}`).catch(() => {});
    const multi = isMultiTeam(env);
    const mem = multi ? await membershipsOf(env, u.id) : [];
    for (const t of multi ? mem.map((m) => m.team) : [homeTeam(env)]) {
      await deps.audit(teamEnv(env, t), 'password_reset', null, `${r.email} set a new password with a reset link`);
    }
    if (multi && !mem.length) return json({ ok: true, signedIn: false, message: 'Your password is saved. You are not in any team yet: ask a manager to add you.' });
    const role: AdminRole = multi ? (mem[0].role === 'manager' ? 'manager' : 'member') : (u.role === 'manager' ? 'manager' : 'member');
    return sessionOrTwoStep(env, request, deps, { role, userId: u.id, team: multi ? mem[0].team : undefined }, 'password', r.email, { ok: true, signedIn: true, role });
  }

  if (path === '/api/admin/auth/google/start' && request.method === 'POST') {
    if (!googleConfigured(env)) return json({ error: SIGNIN_ERRORS.not_configured, code: 'not_configured' }, { status: 404 });
    const b = await request.json<{ invite?: unknown }>().catch(() => ({} as { invite?: unknown }));
    let invite: string | null = null;
    let loginHint: string | null = null;
    if (b.invite !== undefined && b.invite !== null && b.invite !== '') {
      await deps.ensureAuthSchema(env);
      await ensureSigninSchema(env);
      const inv = await pendingInviteByToken(env, b.invite);
      if (!inv) return json({ error: SIGNIN_ERRORS.invite_invalid, code: 'invite_invalid' }, { status: 400 });
      invite = String(b.invite);
      loginHint = inv.email;
    }
    const trip = { state: randomToken(32), nonce: randomToken(32), verifier: randomToken(48), invite };
    // A company host goes through Hevo's registered address (lib/google-relay.ts).
    const viaRelay = !!(env.WORKSPACE_SLUG && env.GOOGLE_REDIRECT_URI && env.GOOGLE_RELAY_SECRET);
    const url = await googleAuthUrl(env, {
      redirectUri: viaRelay ? String(env.GOOGLE_REDIRECT_URI) : new URL(request.url).origin + CALLBACK_PATH,
      state: viaRelay ? await relayState(env, trip.state) : trip.state, nonce: trip.nonce, verifier: trip.verifier, loginHint,
    });
    return withCookie(json({ url }), await createOAuthCookie(env, trip));
  }

  if (path === CALLBACK_PATH && request.method === 'GET') {
    if (!googleConfigured(env)) return signinErrorRedirect('not_configured');
    const u = new URL(request.url);
    const trip = await readOAuthCookie(env, request);
    const state = u.searchParams.get('state') || '';
    // The state must be the one this browser started with (stops a forged callback).
    if (!trip || !state || !timingSafeEqual(state, trip.state)) return signinErrorRedirect('expired_attempt');
    const gErr = u.searchParams.get('error');
    if (gErr) return signinErrorRedirect(gErr === 'access_denied' ? 'google_cancelled' : 'google_failed');
    const code = u.searchParams.get('code');
    if (!code || code.length > 2048) return signinErrorRedirect('google_failed');
    let ident;
    try {
      const viaRelay = !!(env.WORKSPACE_SLUG && env.GOOGLE_REDIRECT_URI && env.GOOGLE_RELAY_SECRET);
      ident = await googleExchange(env, { code, verifier: trip.verifier, redirectUri: viaRelay ? String(env.GOOGLE_REDIRECT_URI) : u.origin + CALLBACK_PATH, nonce: trip.nonce });
    } catch (err) {
      return signinErrorRedirect(err instanceof GoogleSignInError ? err.code : 'google_failed');
    }
    const out = await finishSignIn(env, deps, { ...ident, method: 'google' }, trip.invite);
    if (!out.ok) return signinErrorRedirect(out.code);
    const cookie = await startSession(env, request, deps, out, 'google', ident.email);
    return redirect('/admin/', [clearOAuthCookie(), cookie]);
  }

  // Single sign-on with the company's own provider (lib/sso.ts). Like Google: the provider
  // runs its own two-step, and the email must be in a domain it is set up for.
  if (path === '/api/admin/auth/sso/start' && request.method === 'POST') {
    const cfg = await ssoConfig(env);
    if (!cfg) return json({ error: SIGNIN_ERRORS.sso_off, code: 'sso_off' }, { status: 404 });
    const trip = { state: randomToken(32), nonce: randomToken(32), verifier: randomToken(48), invite: null };
    const url = await ssoAuthUrl(cfg, { redirectUri: new URL(request.url).origin + SSO_CALLBACK_PATH, state: trip.state, nonce: trip.nonce, verifier: trip.verifier });
    return withCookie(json({ url }), await createOAuthCookie(env, trip));
  }
  if (path === SSO_CALLBACK_PATH && request.method === 'GET') {
    const cfg = await ssoConfig(env);
    if (!cfg) return signinErrorRedirect('sso_off');
    const u = new URL(request.url);
    const trip = await readOAuthCookie(env, request);
    const state = u.searchParams.get('state') || '';
    if (!trip || !state || !timingSafeEqual(state, trip.state)) return signinErrorRedirect('expired_attempt');
    const pErr = u.searchParams.get('error');
    if (pErr) return signinErrorRedirect(pErr === 'access_denied' ? 'sso_cancelled' : 'sso_failed');
    const code = u.searchParams.get('code');
    if (!code || code.length > 4096) return signinErrorRedirect('sso_failed');
    let ident;
    try { ident = await ssoExchange(cfg, { code, verifier: trip.verifier, redirectUri: u.origin + SSO_CALLBACK_PATH, nonce: trip.nonce }); }
    catch (err) { return signinErrorRedirect(err instanceof SsoError ? err.code : 'sso_failed'); }
    // The account is found by email (as with an emailed code); the provider's id isn't stored.
    const out = await finishSignIn(env, deps, { email: ident.email, sub: null, name: ident.name, hd: null, method: 'sso' }, null);
    if (!out.ok) return signinErrorRedirect(out.code);
    const cookie = await startSession(env, request, deps, out, 'sso', ident.email);
    return redirect('/admin/', [clearOAuthCookie(), cookie]);
  }

  return json({ error: 'Not found' }, { status: 404 });
}

/**
 * Emails a sign-in code, but only to an email that could sign in with it: a pending
 * invite for that email, or an existing active account, or the main manager email.
 */
async function sendSigninCode(env: Env, deps: AuthDeps, email: string, inviteToken: string | null): Promise<void> {
  await deps.ensureAuthSchema(env);
  await ensureSigninSchema(env);
  await ensureTeams(env);
  if (!(await mayGetCode(env, email, inviteToken))) return;
  const code = await issueEmailCode(env, email);
  if (!code) return; // this email had its codes for now
  const site = siteName(env);
  await sendEmail(env, {
    to: email,
    subject: `Your Talo admin sign-in code`,
    text: `Your sign-in code for Talo admin (${site}) is ${code}\n\nIt works once, for ${CODE_MINUTES} minutes. If you did not ask for it, you can ignore this email: nobody can sign in without the code.`,
    html: `<p>Your sign-in code for Talo admin (${htmlEscape(site)}) is</p><p style="font-size:26px;font-weight:700;letter-spacing:4px;font-family:monospace">${code}</p><p>It works once, for ${CODE_MINUTES} minutes. If you did not ask for it, you can ignore this email: nobody can sign in without the code.</p>`,
    idempotencyKey: `talo-code/${randomToken(12)}`,
  });
}

async function mayGetCode(env: Env, email: string, inviteToken: string | null): Promise<boolean> {
  const panelEmail = cfgEmail(env.PANEL_EMAIL);
  if (panelEmail && email === panelEmail) return false;
  if (inviteToken) {
    const inv = await pendingInviteByToken(env, inviteToken);
    return !!inv && inv.email === email;
  }
  const row = await authDb(env).prepare('SELECT active FROM admin_users WHERE email = ? OR (email IS NULL AND lower(username) = ?) ORDER BY email IS NULL LIMIT 1')
    .bind(email, email).first<{ active: number }>();
  const joinable = (await teamsJoinableBy(env, email, teamsOf(env))).length > 0;
  if (row) return !!row.active;
  if (cfgEmail(env.ADMIN_EMAIL) && email === cfgEmail(env.ADMIN_EMAIL)) return true;
  return joinable;
}

/* ------------------------------------------------------------------ *
 * Manager routes: invites
 * ------------------------------------------------------------------ */

function inviteStatus(r: InviteRow, nowIso: string): 'pending' | 'used' | 'revoked' | 'expired' {
  if (r.used_at) return 'used';
  if (r.revoked_at) return 'revoked';
  return r.expires_at > nowIso ? 'pending' : 'expired';
}
function publicInvite(r: InviteRow, nowIso: string) {
  return { id: r.id, email: r.email, role: r.role, team: r.team ?? 'support', invitedBy: r.invited_by, createdAt: r.created_at, expiresAt: r.expires_at, usedAt: r.used_at, revokedAt: r.revoked_at, emailed: !!r.emailed, status: inviteStatus(r, nowIso) };
}

async function howToJoin(env: Env, email: string): Promise<string> {
  const google = googleConfigured(env);
  const code = await emailCodeAvailable(env);
  const ways = [google ? `the Google account for ${email}` : '', code ? 'a code we email to that address' : ''].filter(Boolean);
  return ways.length ? `Set your own password on the page, or sign in with ${ways.join(' or ')}.` : 'Set your name and your own password on the page.';
}

async function sendInviteEmail(env: Env, invite: InviteRow, link: string, inviter: string): Promise<boolean> {
  if (!emailConfigured(env)) return false;
  const roleText = invite.role === 'manager' ? 'a manager' : invite.role === 'interviewer' ? 'an interviewer' : 'a panel member';
  const site = isMultiTeam(env) ? TEAM_NAMES[invite.team] : siteName(env);
  const text = [
    `${inviter} invited you to Talo admin (${site}) as ${roleText}.`,
    '',
    `Open this link within ${INVITE_DAYS} days to join:`,
    link,
    '',
    `${await howToJoin(env, invite.email)} The link works once.`,
    'If you were not expecting this, you can ignore this email.',
  ].join('\n');
  const html = `<p>${htmlEscape(inviter)} invited you to <strong>Talo admin (${htmlEscape(site)})</strong> as ${roleText}.</p>
<p><a href="${htmlEscape(link)}">Join Talo admin</a> (the link works once, for ${INVITE_DAYS} days).</p>
<p>${htmlEscape(await howToJoin(env, invite.email))}</p>
<p style="color:#777">If you were not expecting this, you can ignore this email.</p>`;
  const sent = await sendEmail(env, { to: invite.email, subject: `You're invited to Talo admin (${site})`, text, html, idempotencyKey: `talo-invite/${invite.id}` });
  if (sent) await authDb(env).prepare('UPDATE admin_invites SET emailed = 1 WHERE id = ?').bind(invite.id).run();
  return sent;
}

async function issueInvite(env: Env, request: Request, email: string, role: TeamRole, team: TeamId) {
  const inviter = await adminWho(env, request);
  // One live link per email and team: an older pending invite stops working.
  await authDb(env).prepare("UPDATE admin_invites SET revoked_at = ? WHERE email = ? AND COALESCE(team, 'support') = ? AND COALESCE(kind, 'invite') = 'invite' AND used_at IS NULL AND revoked_at IS NULL")
    .bind(new Date().toISOString(), email, team).run();
  const { invite, token } = await createInvite(env, email, role, inviter, team);
  const link = `${new URL(request.url).origin}/admin/#invite=${token}`;
  const emailed = await sendInviteEmail(env, invite, link, inviter);
  invite.emailed = emailed ? 1 : 0;
  return { invite, link, emailed };
}

/** Already in this team (two teams), or already has an active account (one team). */
async function alreadyHasAccess(env: Env, email: string, team: TeamId): Promise<boolean> {
  const u = await authDb(env).prepare('SELECT id, active FROM admin_users WHERE email = ?').bind(email).first<{ id: string; active: number }>();
  if (!u?.active) return false;
  return isMultiTeam(env) ? !!(await roleIn(env, u.id, team)) : true;
}

/**
 * Manager routes for invites and sign-in options. `env` is the main environment
 * (accounts and invites live there), `team` the team the manager is working in, and
 * `tenv` that team's environment (its Activity log gets the entries).
 */
export async function handleSigninManagerRoute(request: Request, env: Env, path: string, role: AdminRole, deps: AuthDeps, team: TeamId = homeTeam(env), tenv: Env = env): Promise<Response | null> {
  const isInvites = path === '/api/admin/invites';
  const inviteAction = path.match(/^\/api\/admin\/invites\/([^/]+)\/(revoke|resend)$/);
  const isSettings = path === '/api/admin/signin-settings';
  if (!isInvites && !inviteAction && !isSettings) return null;
  if (role !== 'manager') return json({ error: 'Manager access required.' }, { status: 403 });
  await deps.ensureAuthSchema(env);
  await ensureSigninSchema(env);
  const nowIso = new Date().toISOString();

  if (isSettings && request.method === 'GET') {
    return json({ settings: await getSigninSettings(env, team), team, twoStepManagers: await requiredForManagers(env), twoStepRule: await twoStepRule(env), ...signinInfo(env) });
  }
  if (isSettings && request.method === 'POST') {
    const b = await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'Send the settings as a JSON object.' }, { status: 400 });
    const before = await getSigninSettings(env, team);
    const err = await saveSigninSettings(env, b, team);
    if (err) return json({ error: err }, { status: 400 });
    const after = await getSigninSettings(env, team);
    const changes: string[] = [];
    if (before.emailCode !== after.emailCode) changes.push(`email codes: ${before.emailCode ? 'on' : 'off'} → ${after.emailCode ? 'on' : 'off'}`);
    if (before.domains.join(',') !== after.domains.join(',')) changes.push(`join by domain: ${before.domains.join(', ') || 'none'} → ${after.domains.join(', ') || 'none'}`);
    await deps.audit(tenv, 'edit_signin_settings', null, changes.join(' · ') || 'no change');
    return json({ ok: true, settings: after, team, ...signinInfo(env) });
  }

  if (isInvites && request.method === 'GET') {
    const since = new Date(Date.now() - 30 * 86400_000).toISOString();
    const rows = (await authDb(env).prepare("SELECT * FROM admin_invites WHERE created_at > ? AND COALESCE(team, 'support') = ? AND COALESCE(kind, 'invite') = 'invite' ORDER BY created_at DESC LIMIT 100").bind(since, team).all<InviteRow>()).results ?? [];
    return json({ invites: rows.map((r) => publicInvite(r, nowIso)), team, methods: { google: googleConfigured(env), email: emailConfigured(env), emailCode: await emailCodeAvailable(env) } });
  }

  if (isInvites && request.method === 'POST') {
    const b = await request.json<{ email?: unknown; role?: unknown }>().catch(() => ({} as { email?: unknown; role?: unknown }));
    const email = String(b.email ?? '').trim().toLowerCase();
    const r: TeamRole = teamRoleOf(b.role);
    if (!email || email.length > 200 || !EMAIL_RE.test(email)) return json({ error: 'A valid email address is required.' }, { status: 400 });
    if ([cfgEmail(env.ADMIN_EMAIL), cfgEmail(env.PANEL_EMAIL)].filter(Boolean).includes(email)) {
      return json({ error: 'That email is a config sign-in for this site; it does not need an invite.' }, { status: 400 });
    }
    if (await alreadyHasAccess(env, email, team)) return json({ error: 'This person already has access. Change their access in the Members list.' }, { status: 409 });
    const overStaff = await staffLimitError(env); // a company workspace's plan (lib/workspace-limits.ts)
    if (overStaff) return json({ error: overStaff }, { status: 409 });
    const { invite, link, emailed } = await issueInvite(env, request, email, r, team);
    await deps.audit(tenv, 'invite_create', null, `${email} as ${ROLE_TEXT[r]}${emailed ? ' (emailed)' : ''}`);
    return json({ ok: true, invite: publicInvite(invite, nowIso), link, emailed });
  }

  if (inviteAction && request.method === 'POST') {
    const id = inviteAction[1];
    const row = await authDb(env).prepare("SELECT * FROM admin_invites WHERE id = ? AND COALESCE(team, 'support') = ? AND COALESCE(kind, 'invite') = 'invite'").bind(id, team).first<InviteRow>();
    if (!row) return json({ error: 'Invite not found.' }, { status: 404 });
    row.team = team;
    if (inviteStatus(row, nowIso) !== 'pending' && inviteAction[2] === 'revoke') {
      return json({ error: `This invite is already ${inviteStatus(row, nowIso)}.` }, { status: 409 });
    }
    if (inviteAction[2] === 'revoke') {
      await authDb(env).prepare('UPDATE admin_invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL').bind(nowIso, id).run();
      await deps.audit(tenv, 'invite_revoke', null, row.email);
      return json({ ok: true });
    }
    // resend: a used invite is done; a revoked or expired one may be sent again.
    if (row.used_at) return json({ error: 'This invite was already used.' }, { status: 409 });
    if (await alreadyHasAccess(env, row.email, team)) return json({ error: 'This person already has access.' }, { status: 409 });
    const { invite, link, emailed } = await issueInvite(env, request, row.email, teamRoleOf(row.role), team);
    await deps.audit(tenv, 'invite_resend', null, `${row.email}${emailed ? ' (emailed)' : ''}`);
    return json({ ok: true, invite: publicInvite(invite, nowIso), link, emailed });
  }

  return json({ error: 'Method not allowed' }, { status: 405 });
}

/** What the admin page shows about sign-in (both sites). */
export function signinInfo(env: Env): { google: boolean; email: boolean } {
  return { google: googleConfigured(env), email: emailConfigured(env) };
}

/**
 * Manager: a one-use password reset link for one person (POST /api/admin/members/:id/reset-link).
 * Same rules as a manager setting a password: the person must be in this team, and on
 * a two-team site the manager must manage every team the person is in (an owner may
 * act on anyone). A manager's or owner's link can only be made by an owner. Config sign-ins (the main
 * manager and the shared panel login) keep their password in the Worker's secrets.
 */
export async function handleResetLinkRoute(
  request: Request, env: Env, path: string, deps: AuthDeps,
  who: { role: AdminRole; userId: string | null; team: TeamId; tenv: Env },
): Promise<Response | null> {
  const m = path.match(/^\/api\/admin\/members\/([^/]+)\/reset-link$/);
  if (!m) return null;
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
  if (who.role !== 'manager') return json({ error: 'Manager access required.' }, { status: 403 });
  await deps.ensureAuthSchema(env);
  await ensureSigninSchema(env);
  const id = m[1];
  const target = await authDb(env).prepare('SELECT id, username, email, role, active FROM admin_users WHERE id = ?').bind(id)
    .first<{ id: string; username: string; email: string | null; role: string; active: number }>();
  const multi = isMultiTeam(env);
  if (!target || (multi && !(await roleIn(env, id, who.team)))) return json({ error: 'This person is not in this team.' }, { status: 404 });
  const email = cfgEmail(target.email || '');
  if (!email) return json({ error: 'This account has no email address, so it cannot get a reset link. Set a password for it instead.' }, { status: 400 });
  if ([cfgEmail(env.ADMIN_EMAIL), cfgEmail(env.PANEL_EMAIL)].filter(Boolean).includes(email)) {
    return json({ error: "This is a config sign-in: its password is the Worker secret (ADMIN_PASSWORD or PANEL_PASSWORD), so change it with wrangler secret put." }, { status: 400 });
  }
  if (!target.active) return json({ error: 'This account is turned off. Turn it on first.' }, { status: 409 });
  const mem = multi ? await membershipsOf(env, id) : [];
  const iAmOwner = await isOwner(env, who.userId);
  if (multi && !iAmOwner) {
    for (const x of mem) {
      if (!who.userId || (await roleIn(env, who.userId, x.team)) !== 'manager') {
        return json({ error: `This person is also in ${TEAM_NAMES[x.team]}, where you are not a manager. Ask a manager of ${TEAM_NAMES[x.team]}.` }, { status: 403 });
      }
    }
  }
  // A manager's or an owner's link: only an owner makes it (anyone may make their own).
  const targetIsManager = multi ? mem.some((x) => x.role === 'manager') : target.role === 'manager';
  if ((targetIsManager || (await isOwner(env, id))) && who.userId !== id && !iAmOwner) {
    return json({ error: 'Only an owner can make a reset link for a manager or an owner.' }, { status: 403 });
  }
  const inviter = await adminWho(env, request);
  const { token, expiresAt } = await createResetLink(env, id, email, inviter);
  const link = `${new URL(request.url).origin}/admin/#reset=${token}`;
  let emailed = false;
  if (emailConfigured(env)) {
    emailed = await sendEmail(env, {
      to: email,
      subject: 'Set a new password for Talo admin',
      text: `${inviter} made a link for you to set a new Talo admin password:\n\n${link}\n\nIt works once, for ${RESET_MINUTES} minutes. Setting a new password signs you out on every other device. If you did not ask for this, ignore this email and tell your manager.`,
      html: `<p>${htmlEscape(inviter)} made a link for you to set a new Talo admin password.</p><p><a href="${htmlEscape(link)}">Set a new password</a> (works once, for ${RESET_MINUTES} minutes).</p><p style="color:#777">Setting a new password signs you out on every other device. If you did not ask for this, ignore this email and tell your manager.</p>`,
      idempotencyKey: `talo-reset/${randomToken(12)}`,
    }).catch(() => false);
  }
  await deps.audit(who.tenv, 'reset_link_create', null, `${target.username} <${email}>${emailed ? ' (emailed)' : ''}`);
  return json({ ok: true, link, expiresAt, emailed, minutes: RESET_MINUTES });
}
