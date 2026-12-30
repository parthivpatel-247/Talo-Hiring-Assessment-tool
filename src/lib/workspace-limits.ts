import type { Env } from '../types';
import { authDb, ensureOnce } from './db';

/**
 * What each company workspace may use (docs/WORKSPACES.md). Hevo's platform admin sets
 * the numbers per company on the Platform page; Hevo's own Talo has no limits.
 *
 *   candidatesPerMonth  new candidates (resumes uploaded) per calendar month (UTC)
 *   staff               staff accounts plus pending invites
 *   aiCallsPerMonth     AI calls on Hevo's shared key (WORKSPACE_SHARED_AI). A company
 *                       with its own OpenAI key pays for its own and isn't counted.
 */
export interface WorkspaceLimits { candidatesPerMonth: number; staff: number; aiCallsPerMonth: number }
export const DEFAULT_LIMITS: WorkspaceLimits = { candidatesPerMonth: 500, staff: 15, aiCallsPerMonth: 2000 };
const MAX: WorkspaceLimits = { candidatesPerMonth: 100_000, staff: 1000, aiCallsPerMonth: 1_000_000 };

export function cleanLimits(v: unknown, base: WorkspaceLimits = DEFAULT_LIMITS): WorkspaceLimits {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const out = { ...base };
  for (const k of Object.keys(DEFAULT_LIMITS) as (keyof WorkspaceLimits)[]) {
    const n = Math.round(Number(o[k]));
    if (o[k] !== undefined && o[k] !== null && o[k] !== '' && Number.isFinite(n) && n >= 0) out[k] = Math.min(n, MAX[k]);
  }
  return out;
}
export function parseLimits(s: unknown): WorkspaceLimits {
  try { return cleanLimits(typeof s === 'string' && s ? JSON.parse(s) : null); } catch { return { ...DEFAULT_LIMITS }; }
}

/** This company's limits, or null on Hevo's own Talo. */
export function limitsOf(env: Env): WorkspaceLimits | null {
  return env.WORKSPACE_SLUG ? parseLimits(env.WORKSPACE_LIMITS) : null;
}
/** The first moment of this month (UTC) in the two date styles Talo stores. */
function monthStart(): { iso: string; sql: string; key: string } {
  const d = new Date();
  const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return { iso: `${key}-01T00:00:00.000Z`, sql: `${key}-01 00:00:00`, key };
}

export async function ensureUsage(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'workspace_usage', async () => {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS workspace_usage (month TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (month, kind))').run();
  });
}

/** Candidates added this month, counted as they are added (lib/billing.ts countNewCandidates),
 *  so the 15-day clean-up doesn't give the month's allowance back. ?2 = the month key. */
const ADDED = "(SELECT COALESCE(SUM(n), 0) FROM workspace_usage WHERE month = ?2 AND kind = 'cand')";

/** What a company has used this month, in one statement (its own database). */
export async function workspaceUsage(env: Env): Promise<{ candidatesThisMonth: number; staff: number; aiCallsThisMonth: number; month: string }> {
  await ensureUsage(env);
  const m = monthStart();
  const now = new Date().toISOString();
  let staff = 0;
  const r = await env.DB.prepare(
    `SELECT MAX((SELECT COUNT(*) FROM candidates WHERE created_at >= ?1), ${ADDED}) AS c,
            (SELECT COALESCE(SUM(n), 0) FROM workspace_usage WHERE month = ?2 AND kind = 'ai') AS a`
  ).bind(m.sql, m.key).first<{ c: number; a: number }>();
  try {
    const s = await authDb(env).prepare( // staff live in the company's main database
      `SELECT (SELECT COUNT(*) FROM admin_users WHERE COALESCE(active, 1) = 1)
            + (SELECT COUNT(*) FROM admin_invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND COALESCE(kind, 'invite') = 'invite') AS n`
    ).bind(now).first<{ n: number }>();
    staff = Number(s?.n) || 0;
  } catch { staff = 0; } // no staff tables yet: nobody has signed in
  return { candidatesThisMonth: Number(r?.c) || 0, staff, aiCallsThisMonth: Number(r?.a) || 0, month: m.key };
}

/**
 * The same figures in ONE statement, for the Platform page (one per company keeps the page
 * inside the 50-statements-per-request limit). Null if a table it reads doesn't exist yet;
 * the caller then uses workspaceUsage.
 */
export async function workspaceUsageQuick(env: Env): Promise<{ candidatesThisMonth: number; staff: number; aiCallsThisMonth: number; month: string } | null> {
  const m = monthStart();
  try {
    const r = await env.DB.prepare(
      `SELECT MAX((SELECT COUNT(*) FROM candidates WHERE created_at >= ?1), ${ADDED}) AS c,
              (SELECT COALESCE(SUM(n), 0) FROM workspace_usage WHERE month = ?2 AND kind = 'ai') AS a,
              (SELECT COUNT(*) FROM admin_users WHERE COALESCE(active, 1) = 1)
            + (SELECT COUNT(*) FROM admin_invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?3 AND COALESCE(kind, 'invite') = 'invite') AS s`
    ).bind(m.sql, m.key, new Date().toISOString()).first<{ c: number; a: number; s: number }>();
    return { candidatesThisMonth: Number(r?.c) || 0, staff: Number(r?.s) || 0, aiCallsThisMonth: Number(r?.a) || 0, month: m.key };
  } catch { return null; }
}

/** How many more candidates this company may add this month (Infinity on Hevo's Talo). */
export async function candidateRoom(env: Env): Promise<number> {
  const lim = limitsOf(env);
  if (!lim) return Infinity;
  await ensureUsage(env);
  const m = monthStart();
  const u = await env.DB.prepare(`SELECT MAX((SELECT COUNT(*) FROM candidates WHERE created_at >= ?1), ${ADDED}) AS n`).bind(m.sql, m.key).first<{ n: number }>();
  return Math.max(0, lim.candidatesPerMonth - (Number(u?.n) || 0));
}

/** Refuses a new staff invite when the company is at its staff limit (null = fine). */
export async function staffLimitError(env: Env): Promise<string | null> {
  const lim = limitsOf(env);
  if (!lim) return null;
  const u = await workspaceUsage(env);
  return u.staff >= lim.staff ? `This workspace's plan allows ${lim.staff} staff accounts (including pending invites). Remove someone or ask Talo to raise the limit.` : null;
}

/**
 * Counts one AI call on Hevo's shared key, in one statement; throws when the month's
 * allowance is used up. Does nothing on Hevo's Talo or for a company with its own key.
 */
export async function takeSharedAiCall(env: Env): Promise<void> {
  if (env.WORKSPACE_AI_SHARED !== 'true') return;
  const lim = limitsOf(env);
  if (!lim) return;
  await ensureUsage(env);
  const row = await env.DB.prepare(
    `INSERT INTO workspace_usage (month, kind, n) VALUES (?1, 'ai', 1)
     ON CONFLICT (month, kind) DO UPDATE SET n = n + 1 WHERE n < ?2 RETURNING n`
  ).bind(monthStart().key, lim.aiCallsPerMonth).first<{ n: number }>();
  if (!row || lim.aiCallsPerMonth === 0) {
    throw new Error(`This workspace has used its ${lim.aiCallsPerMonth} AI calls for this month on Talo's shared key. A manager can add the company's own OpenAI key in Workspace settings.`);
  }
}
