import type { Env } from '../types';

/** Small helpers around D1 so route handlers stay readable. */

export function newId(prefix: string): string {
  // e.g. "cand_9f2a1c3d4e5f6789"
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

export async function getCandidateByEmail(env: Env, email: string) {
  return env.DB.prepare('SELECT * FROM candidates WHERE email = ?')
    .bind(email.trim().toLowerCase())
    .first();
}

export async function getCandidateById(env: Env, id: string) {
  return env.DB.prepare('SELECT * FROM candidates WHERE id = ?').bind(id).first();
}

export async function getAttempt(env: Env, candidateId: string) {
  return env.DB.prepare('SELECT * FROM attempts WHERE candidate_id = ?')
    .bind(candidateId)
    .first();
}

export async function ensureAttempt(env: Env, candidateId: string) {
  const existing = await getAttempt(env, candidateId);
  if (existing) return existing;
  await env.DB.prepare('INSERT INTO attempts (candidate_id) VALUES (?)').bind(candidateId).run();
  return getAttempt(env, candidateId);
}

/**
 * Run a self-healing schema check at most ONCE per Worker instance. The checks
 * below used to run a PRAGMA (or CREATE) on every request that touched them —
 * thousands of times during a drive. A schema check that succeeded doesn't need
 * repeating for the life of the instance. A check that throws is NOT marked done,
 * so it retries next time.
 */
// Keyed by database as well as name: one Worker serves two team databases (Support
// and Writers), and a check that ran on one says nothing about the other.
const ensured = new Map<object, Set<string>>();
// Requests that arrive together on a fresh instance share ONE run of the check
// instead of each racing to add the same column.
const inFlight = new Map<object, Map<string, Promise<void>>>();
export async function ensureOnce(db: object, key: string, fn: () => Promise<void>): Promise<void> {
  let done = ensured.get(db);
  if (!done) { done = new Set(); ensured.set(db, done); }
  if (done.has(key)) return;
  let running = inFlight.get(db);
  if (!running) { running = new Map(); inFlight.set(db, running); }
  let p = running.get(key);
  if (!p) {
    const doneSet = done, runningMap = running;
    p = fn().then(() => { doneSet.add(key); }).finally(() => { runningMap.delete(key); });
    running.set(key, p);
  }
  await p;
}
/** Tests reset the database between cases, so they must reset this cache too. */
export function resetEnsureCache(): void {
  ensured.clear();
  inFlight.clear();
}

/**
 * The database that holds staff accounts, sessions, invites, sign-in codes and
 * sign-in counters. With two teams on one Worker, a Writers request runs with the
 * Writers database as DB, and AUTH_DB points back at the main (Support) database,
 * where everyone's account lives.
 */
export function authDb(env: Env): D1Database {
  return env.AUTH_DB ?? env.DB;
}

/**
 * ALTER TABLE … ADD COLUMN that tolerates the column already being there. Two
 * Worker instances starting at the same moment can both see the column missing;
 * the second ALTER then fails with "duplicate column name", which is success.
 */
export async function addColumn(env: Env, sql: string): Promise<void> {
  return addColumnTo(env.DB, sql);
}
export async function addColumnTo(db: D1Database, sql: string): Promise<void> {
  try {
    await db.prepare(sql).run();
  } catch (err) {
    if (!/duplicate column/i.test(String(err))) throw err;
  }
}

/** Self-heal: question_bank gained a `hint` column (migration 0012). Keeps the
 *  candidate flow working even if the deployed DB hasn't had migrations re-applied. */
export async function ensureQuestionHintCol(env: Env): Promise<void> {
  try {
    await ensureOnce(env.DB, 'qb.hint', async () => {
      const cols = await env.DB.prepare('PRAGMA table_info(question_bank)').all<{ name: string }>();
      if (!(cols.results ?? []).some((c) => c.name === 'hint')) {
        await addColumn(env, 'ALTER TABLE question_bank ADD COLUMN hint TEXT');
      }
    });
  } catch { /* best effort */ }
}

/** Ensure question_bank has the soft-delete column (migration 0013). */
export async function ensureQuestionDeletedCol(env: Env): Promise<void> {
  try {
    await ensureOnce(env.DB, 'qb.deleted_at', async () => {
      const cols = await env.DB.prepare('PRAGMA table_info(question_bank)').all<{ name: string }>();
      if (!(cols.results ?? []).some((c) => c.name === 'deleted_at')) {
        await addColumn(env, 'ALTER TABLE question_bank ADD COLUMN deleted_at TEXT');
      }
    });
  } catch { /* best effort */ }
}

/** Ensure question_bank has the checkpoints column (migration 0014). */
export async function ensureQuestionCheckpointsCol(env: Env): Promise<void> {
  try {
    await ensureOnce(env.DB, 'qb.checkpoints', async () => {
      const cols = await env.DB.prepare('PRAGMA table_info(question_bank)').all<{ name: string }>();
      if (!(cols.results ?? []).some((c) => c.name === 'checkpoints')) {
        await addColumn(env, 'ALTER TABLE question_bank ADD COLUMN checkpoints TEXT');
      }
    });
  } catch { /* best effort */ }
}

/** Ensure candidates has the grading-claim columns so concurrent analysis/run
 *  calls can each claim a DISJOINT batch of candidates to grade (no double work). */
export async function ensureGradingClaimCols(env: Env): Promise<void> {
  try {
    await ensureOnce(env.DB, 'candidates.grading_claim', async () => {
      const cols = await env.DB.prepare('PRAGMA table_info(candidates)').all<{ name: string }>();
      const have = new Set((cols.results ?? []).map((c) => c.name));
      if (!have.has('grading_claim')) await addColumn(env, 'ALTER TABLE candidates ADD COLUMN grading_claim TEXT');
      if (!have.has('grading_claimed_at')) await addColumn(env, 'ALTER TABLE candidates ADD COLUMN grading_claimed_at TEXT');
    });
  } catch { /* best effort */ }
}

/** Ensure candidates has the parse-claim columns, so parse requests running at the
 *  same time each take a DISJOINT set of waiting resumes (no resume parsed twice). */
/** Writers: question_bank.required = 1 means every candidate gets the question (added on first use). */
export async function ensureRequiredCol(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'question_bank.required', async () => {
    const cols = await env.DB.prepare('PRAGMA table_info(question_bank)').all<{ name: string }>();
    if (!(cols.results ?? []).some((c) => c.name === 'required')) {
      await addColumn(env, 'ALTER TABLE question_bank ADD COLUMN required INTEGER NOT NULL DEFAULT 0');
    }
  });
}

/**
 * Writers: the database rule on question word limits follows DOCS_LIMITS (50 to
 * 10,000 words). Same as migrations-docs/0019; done here too so a deploy works before
 * the migration is applied. Runs once per Worker instance.
 */
export async function ensureDocsQuestionLimits(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'question_bank.word_limit_10000', async () => {
    const has = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_question_bank_upd'").first<{ sql: string }>();
    if (has && /10000/.test(has.sql)) return; // already up to date
    const when = 'WHEN NEW.marks <= 0 OR (NEW.word_limit IS NOT NULL AND (NEW.word_limit < 50 OR NEW.word_limit > 10000))';
    await env.DB.batch([
      env.DB.prepare('DROP TRIGGER IF EXISTS trg_question_bank_ins'),
      env.DB.prepare(`CREATE TRIGGER trg_question_bank_ins BEFORE INSERT ON question_bank ${when} BEGIN SELECT RAISE(ABORT, 'invalid marks or word limit'); END`),
      env.DB.prepare('DROP TRIGGER IF EXISTS trg_question_bank_upd'),
      env.DB.prepare(`CREATE TRIGGER trg_question_bank_upd BEFORE UPDATE OF marks, word_limit ON question_bank ${when} BEGIN SELECT RAISE(ABORT, 'invalid marks or word limit'); END`),
    ]);
  });
}

export async function ensureParseClaimCols(env: Env): Promise<void> {
  try {
    await ensureOnce(env.DB, 'candidates.parse_claim', async () => {
      const cols = await env.DB.prepare('PRAGMA table_info(candidates)').all<{ name: string }>();
      const have = new Set((cols.results ?? []).map((c) => c.name));
      if (!have.has('parse_claim')) await addColumn(env, 'ALTER TABLE candidates ADD COLUMN parse_claim TEXT');
      if (!have.has('parse_claimed_at')) await addColumn(env, 'ALTER TABLE candidates ADD COLUMN parse_claimed_at TEXT');
      if (!have.has('parse_attempts')) await addColumn(env, 'ALTER TABLE candidates ADD COLUMN parse_attempts INTEGER NOT NULL DEFAULT 0');
      await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_candidates_parse_claim ON candidates(parse_claim)').run();
    });
  } catch { /* best effort */ }
}

/**
 * Performance schema (also in migrations/0015_perf.sql — this self-heals it if
 * that file was never run):
 *   - idx_audit_action_cand: the Flags panel counts duplicate-login events per
 *     candidate; without this index every count scanned the whole audit table.
 *   - idx_qbank_deleted_cat: the deleted-question count and the category list
 *     read just the index instead of every question row.
 *   - part1_seen: every question a candidate has ever been assigned (survives retakes).
 *   - question_usage: how many students have seen each question — a small counter
 *     the rotation reads (one row per question) instead of re-counting all history.
 * The one-time backfills only run when the target table is still empty.
 */
export async function ensurePerfSchema(env: Env): Promise<void> {
  try {
    await ensureOnce(env.DB, 'perf', async () => {
      await env.DB.batch([
        env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_audit_action_cand ON admin_audit(action, candidate_id)'),
        env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_qbank_deleted_cat ON question_bank(deleted_at, category)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS part1_seen (candidate_id TEXT NOT NULL, question_id TEXT NOT NULL, PRIMARY KEY (candidate_id, question_id))'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS question_usage (question_id TEXT PRIMARY KEY, uses INTEGER NOT NULL DEFAULT 0)'),
      ]);
      const seenAny = await env.DB.prepare('SELECT 1 FROM part1_seen LIMIT 1').first();
      if (!seenAny) {
        await env.DB.prepare(
          'INSERT OR IGNORE INTO part1_seen (candidate_id, question_id) SELECT candidate_id, question_id FROM part1_assignments'
        ).run();
      }
      const usageAny = await env.DB.prepare('SELECT 1 FROM question_usage LIMIT 1').first();
      if (!usageAny) {
        await env.DB.prepare(
          'INSERT OR IGNORE INTO question_usage (question_id, uses) SELECT question_id, COUNT(*) FROM part1_seen GROUP BY question_id'
        ).run();
      }
    });
  } catch { /* best effort — the rotation falls back gracefully if these are missing */ }
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Manual marks (both sites): a manager can change the marks of one answer, or the
 * candidate's final total, with an optional reason. The AI's score stays in ai_score;
 * the manual value wins wherever marks are added up, and grading again never touches
 * it. Columns are added at runtime (never in a migration, see docs/VERSION-CONTROL.md).
 */
export async function ensureManagerEditCols(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'manual_marks', async () => {
    const cols = ['manual_score REAL', 'manual_reason TEXT', 'manual_by TEXT', 'manual_at TEXT'];
    for (const table of ['part1_answers', 'part2_answers', 'part3_answers']) {
      let have: Set<string>;
      try {
        have = new Set(((await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results ?? []).map((c) => c.name));
      } catch { continue; }
      if (!have.size) continue; // table not created on this site (writers has no Part 3)
      for (const col of cols) if (!have.has(col.split(' ')[0])) await addColumn(env, `ALTER TABLE ${table} ADD COLUMN ${col}`);
    }
    const cand = new Set(((await env.DB.prepare('PRAGMA table_info(candidates)').all<{ name: string }>()).results ?? []).map((c) => c.name));
    for (const col of ['manual_total REAL', 'manual_total_reason TEXT', 'manual_total_by TEXT', 'manual_total_at TEXT', 'status_before_revoke TEXT']) {
      if (!cand.has(col.split(' ')[0])) await addColumn(env, `ALTER TABLE candidates ADD COLUMN ${col}`);
    }
  });
}
