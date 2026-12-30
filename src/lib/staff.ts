import type { Env } from '../types';
import type { AdminRole } from './auth';
import { addColumnTo, authDb, ensureOnce } from './db';
import { isMultiTeam, isTeamId, TEAM_IDS, type TeamId } from './teams';

/**
 * Which teams each staff account belongs to, and its role in each (main database).
 *
 *   team_members (user_id, team, role)   one row per person per team
 *
 * Used only when one Talo serves both teams (isMultiTeam). A single-team site keeps
 * using admin_users.role as before. admin_users.role stays equal to the person's
 * Support role, so a release from before teams still reads the right role.
 *
 * The first time a two-team Talo starts:
 *   1. every existing account becomes a Support member with its current role;
 *   2. every account from the old writers site (talo-docs-db) is brought over and
 *      made a Writers member with its writers role. Someone with an account on both
 *      sites keeps their Talo account and password and gains Writers access; someone
 *      only on the writers site keeps their writers password.
 * Both steps are safe to run again (rows are inserted only when missing).
 */

const SUPPORT_BACKFILLED = 'teams_support_backfilled';
const WRITERS_IMPORTED = 'teams_writers_imported';

/**
 * A person's role in one team. `manager` runs the team; `interviewer` sees the team's
 * candidates and (with live interview tests) marks the ones assigned to them; `member`
 * is a panel member (view, grade, shortlist, reject, export). For the role gates in
 * the code, an interviewer counts as a member (AdminRole), with fewer rights on top.
 */
export type TeamRole = 'manager' | 'interviewer' | 'member';
export const TEAM_ROLES: TeamRole[] = ['manager', 'interviewer', 'member'];
export function isTeamRole(v: unknown): v is TeamRole { return v === 'manager' || v === 'interviewer' || v === 'member'; }
export function teamRoleOf(v: unknown): TeamRole { return v === 'manager' ? 'manager' : v === 'interviewer' ? 'interviewer' : 'member'; }
/** The gate role for a team role (an interviewer is a member for manager-only checks). */
export function gateRole(r: TeamRole): AdminRole { return r === 'manager' ? 'manager' : 'member'; }

export interface Membership { team: TeamId; role: AdminRole; teamRole: TeamRole }

export async function ensureTeams(env: Env): Promise<void> {
  if (!isMultiTeam(env)) return;
  const db = authDb(env);
  await ensureOnce(db, 'teams.members', async () => {
    await db.batch([
      db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
      db.prepare(
        `CREATE TABLE IF NOT EXISTS team_members (
           user_id TEXT NOT NULL,
           team TEXT NOT NULL,
           role TEXT NOT NULL,
           added_at TEXT NOT NULL,
           PRIMARY KEY (user_id, team))`
      ),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team)'),
    ]);
    // The first release of this table only allowed 'manager' and 'member' (and two team
    // names). SQLite can't change a CHECK, so the table is rebuilt once, in one
    // transaction, without them: the code checks roles and teams. Same name and columns,
    // so an older release keeps working on it (it reads an interviewer as a member).
    const def = await db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_members'").first<{ sql: string }>();
    if (def && /CHECK/i.test(def.sql)) {
      await db.batch([
        db.prepare('DROP TABLE IF EXISTS team_members_v2'),
        db.prepare(`CREATE TABLE team_members_v2 (user_id TEXT NOT NULL, team TEXT NOT NULL, role TEXT NOT NULL, added_at TEXT NOT NULL, PRIMARY KEY (user_id, team))`),
        db.prepare('INSERT INTO team_members_v2 (user_id, team, role, added_at) SELECT user_id, team, role, added_at FROM team_members'),
        db.prepare('DROP TABLE team_members'),
        db.prepare('ALTER TABLE team_members_v2 RENAME TO team_members'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team)'),
      ]);
    }
    // Owners see and run every team (the main manager email always is one).
    const ucols = new Set(((await db.prepare('PRAGMA table_info(admin_users)').all<{ name: string }>()).results ?? []).map((c) => c.name));
    if (ucols.size && !ucols.has('is_owner')) await addColumnTo(db, 'ALTER TABLE admin_users ADD COLUMN is_owner INTEGER NOT NULL DEFAULT 0');
    // 1. Today's accounts are Support members. The flag is written in the same batch,
    //    so this never runs twice (it would make later Writers-only people Support members).
    const done = await db.prepare('SELECT 1 FROM settings WHERE key = ?').bind(SUPPORT_BACKFILLED).first();
    if (!done) {
      const now = new Date().toISOString();
      await db.batch([
        db.prepare(`INSERT OR IGNORE INTO team_members (user_id, team, role, added_at)
                    SELECT id, 'support', CASE WHEN role = 'manager' THEN 'manager' ELSE 'member' END, ? FROM admin_users`).bind(now),
        db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind(SUPPORT_BACKFILLED, now),
      ]);
    }
    // 2. The writers site's accounts.
    const imported = await db.prepare('SELECT 1 FROM settings WHERE key = ?').bind(WRITERS_IMPORTED).first();
    if (!imported && env.DB_WRITERS) {
      await importWritersStaff(env);
      await db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind(WRITERS_IMPORTED, new Date().toISOString()).run();
    }
  });
}

type WriterRow = { id: string; username: string; email: string | null; pass_salt: string; pass_hash: string; role: string; active: number; created_at?: string };

/** Brings the old writers site's staff accounts into the main database (step 2 above). */
async function importWritersStaff(env: Env): Promise<void> {
  const wdb = env.DB_WRITERS!;
  const db = authDb(env);
  let rows: WriterRow[] = [];
  try {
    const cols = new Set(((await wdb.prepare('PRAGMA table_info(admin_users)').all<{ name: string }>()).results ?? []).map((c) => c.name));
    if (!cols.size) return; // no accounts table: nothing to bring over
    const email = cols.has('email') ? 'email' : 'NULL AS email';
    rows = (await wdb.prepare(`SELECT id, username, ${email}, pass_salt, pass_hash, role, active, created_at FROM admin_users`).all<WriterRow>()).results ?? [];
  } catch (err) {
    console.error('Writers staff import: could not read the writers accounts', err);
    throw err; // not marked done: tried again on the next request
  }
  const now = new Date().toISOString();
  for (const w of rows) {
    const email = String(w.email || (w.username.includes('@') ? w.username : '')).trim().toLowerCase();
    if (!email) { console.warn(`Writers staff import: account ${w.id} has no email, skipped`); continue; }
    const role: AdminRole = w.role === 'manager' ? 'manager' : 'member';
    const existing = await db.prepare('SELECT id FROM admin_users WHERE email = ?').bind(email).first<{ id: string }>();
    let userId = existing?.id ?? null;
    if (!userId) {
      // Same id as on the writers site, so two instances importing at once insert it once.
      for (const name of [w.username, `${w.username} (Writers)`.slice(0, 64), `${w.username.slice(0, 50)} ${w.id.slice(-8)}`]) {
        const r = await db.prepare(
          `INSERT OR IGNORE INTO admin_users (id, username, email, pass_salt, pass_hash, role, active, created_at)
           VALUES (?, ?, ?, ?, ?, 'member', ?, ?)`
        ).bind(w.id, name, email, w.pass_salt, w.pass_hash, w.active ? 1 : 0, w.created_at || now).run();
        if (r.meta?.changes) { userId = w.id; break; }
        if (await db.prepare('SELECT 1 FROM admin_users WHERE id = ?').bind(w.id).first()) { userId = w.id; break; }
        // else: the display name is taken by someone else; try the next spelling
      }
    }
    if (!userId) { console.error(`Writers staff import: could not bring over ${email}`); continue; }
    await db.prepare('INSERT OR IGNORE INTO team_members (user_id, team, role, added_at) VALUES (?, \'writers\', ?, ?)').bind(userId, role, now).run();
  }
}

export async function membershipsOf(env: Env, userId: string): Promise<Membership[]> {
  await ensureTeams(env);
  const rows = (await authDb(env).prepare('SELECT team, role FROM team_members WHERE user_id = ?').bind(userId).all<{ team: string; role: string }>()).results ?? [];
  return rows.filter((r) => isTeamId(r.team)).map((r): Membership => { const t = teamRoleOf(r.role); return { team: r.team as TeamId, role: gateRole(t), teamRole: t }; })
    .sort((a, b) => TEAM_IDS.indexOf(a.team) - TEAM_IDS.indexOf(b.team));
}

export async function roleIn(env: Env, userId: string, team: TeamId): Promise<AdminRole | null> {
  const t = await teamRoleIn(env, userId, team);
  return t ? gateRole(t) : null;
}

export async function teamRoleIn(env: Env, userId: string, team: TeamId): Promise<TeamRole | null> {
  await ensureTeams(env);
  const r = await authDb(env).prepare('SELECT role FROM team_members WHERE user_id = ? AND team = ?').bind(userId, team).first<{ role: string }>();
  return r ? teamRoleOf(r.role) : null;
}

/** Is this account an owner (every team)? The main manager email always is. */
export async function isOwner(env: Env, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  await ensureTeams(env);
  const u = await authDb(env).prepare('SELECT email, is_owner FROM admin_users WHERE id = ?').bind(userId).first<{ email: string | null; is_owner?: number }>()
    .catch(() => null);
  if (!u) return false;
  const main = (env.ADMIN_EMAIL || '').trim().toLowerCase();
  const coOwner = (env.WORKSPACE_OWNER_EMAIL || '').trim().toLowerCase(); // a company's first manager (lib/workspaces.ts)
  const email = (u.email || '').trim().toLowerCase();
  return !!u.is_owner || (!!main && email === main) || (!!coOwner && email === coOwner);
}

/** Adds the person to a team, or changes their role there. Support keeps admin_users.role in step. */
export async function setMembership(env: Env, userId: string, team: TeamId, role: TeamRole | AdminRole): Promise<void> {
  await ensureTeams(env);
  const db = authDb(env);
  const t = teamRoleOf(role);
  const stmts = [
    db.prepare(`INSERT INTO team_members (user_id, team, role, added_at) VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id, team) DO UPDATE SET role = excluded.role`).bind(userId, team, t, new Date().toISOString()),
  ];
  // admin_users.role keeps the two values older releases know.
  if (team === 'support') stmts.push(db.prepare('UPDATE admin_users SET role = ? WHERE id = ?').bind(gateRole(t), userId));
  await db.batch(stmts);
}

/** Takes the person out of one team. Returns how many teams they are still in. */
export async function removeMembership(env: Env, userId: string, team: TeamId): Promise<number> {
  await ensureTeams(env);
  const db = authDb(env);
  await db.prepare('DELETE FROM team_members WHERE user_id = ? AND team = ?').bind(userId, team).run();
  const r = await db.prepare('SELECT COUNT(*) AS n FROM team_members WHERE user_id = ?').bind(userId).first<{ n: number }>();
  return Number(r?.n ?? 0);
}
