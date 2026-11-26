import type { Env } from '../types';

/**
 * Two hiring teams on one Talo site.
 *
 * Talo used to be deployed twice from the same code: `talo` (Support) and `talo-docs`
 * (Writers), each with its own database, file bucket, admin and URL. Now one Worker
 * serves both. Each team keeps its OWN database and bucket:
 *
 *   team      database                      bucket                 candidate page
 *   support   DB          (campus-hiring…)  RESUMES                /
 *   writers   DB_WRITERS  (talo-docs-db)    RESUMES_WRITERS        /writers/
 *
 * Every request is for one team. The code below the router is unchanged: it receives
 * an `env` whose DB and RESUMES are that team's, with TEAM = "docs" for Writers (so
 * every writers code path behaves exactly as on the old site). Staff accounts,
 * sessions, invites, sign-in codes and sign-in counters stay in the main database for
 * both teams (AUTH_DB, see authDb in db.ts), so one person has one account and one
 * sign-in for every team they belong to.
 *
 * Without DB_WRITERS bound, the Worker is a single-team site as before, and its team
 * comes from TEAM (that is how the old talo-docs deployment and the tests run).
 */

export type TeamId = 'support' | 'writers';
export const TEAM_IDS: TeamId[] = ['support', 'writers'];
export const TEAM_NAMES: Record<TeamId, string> = { support: 'Support hiring', writers: 'Writers hiring' };

/** One Worker serving both teams (the Writers database is bound and this is not the old docs site). */
export function isMultiTeam(env: Env): boolean {
  return !!env.DB_WRITERS && (env.TEAM || '').trim().toLowerCase() !== 'docs' && !env.TEAM_ID;
}

/** The team a single-team deployment serves. */
export function homeTeam(env: Env): TeamId {
  return (env.TEAM || '').trim().toLowerCase() === 'docs' ? 'writers' : 'support';
}

/** The teams this deployment serves. */
export function teamsOf(env: Env): TeamId[] {
  return isMultiTeam(env) ? TEAM_IDS : [homeTeam(env)];
}

export function isTeamId(v: unknown): v is TeamId {
  return v === 'support' || v === 'writers';
}

/**
 * The environment for one team's request. For Writers: its database and bucket,
 * TEAM = "docs", every WRITERS_<NAME> setting in place of <NAME>, its own candidate
 * cookie, and AUTH_DB pointing at the main database. On a single-team site, or for
 * Support, the environment is returned as it is (with TEAM_ID set).
 */
export function teamEnv(env: Env, team: TeamId): Env {
  if (!isMultiTeam(env) || team === 'support') {
    if (!isMultiTeam(env)) return env;
    return { ...env, TEAM_ID: 'support', AUTH_DB: env.DB };
  }
  const out: Record<string, unknown> = { ...env };
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('WRITERS_') && typeof v === 'string') out[k.slice('WRITERS_'.length)] = v;
  }
  out.TEAM = 'docs';
  out.TEAM_ID = 'writers';
  out.DB = env.DB_WRITERS;
  out.RESUMES = env.RESUMES_WRITERS ?? env.RESUMES;
  out.AUTH_DB = env.DB;
  out.CANDIDATE_COOKIE = 'chs_candidate_w';
  return out as unknown as Env;
}
