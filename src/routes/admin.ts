import type { Env, Candidate, QuestionBankRow, ParsedResume } from '../types';
import { adminWho, configCredentialTag, createAdminSession, getAdminContext, setSessionTeam, type AdminContext, hashPassword, verifyPassword, clearAdminSession, json, withCookie, secretEqual, revokeUserSessions, type AdminRole } from '../lib/auth';
import { newId, nowIso, ensureQuestionHintCol, ensureQuestionDeletedCol, ensureGradingClaimCols, ensureParseClaimCols, ensureQuestionCheckpointsCol, ensureOnce, ensurePerfSchema, addColumn, ensureRequiredCol, ensureManagerEditCols, authDb, addColumnTo } from '../lib/db';
import { extractResumeText, emailsInText } from '../lib/resume';
import {
  parseResume,
  enrichQuestion,
  gradeWrittenAnswer,
  generateInterviewQuestions,
  normalizeParsed,
} from '../lib/openai';
import { part1Summary, part2Summary, part3Summary, cohortSummaries, EMPTY_SUMMARY } from '../lib/scoring';
import { ensurePart3Schema, seedDefaultPart3 } from '../lib/part3bank';
import { getAssessmentMinutes } from '../lib/timer';
import { isDocs } from '../lib/team';
import { isManagerOnlyRoute, MANAGER_ONLY_MESSAGE } from '../lib/roles';
import { handleAdminAuthRoute, handleResetLinkRoute, handleSigninManagerRoute, signinInfo, type AuthDeps } from './admin-auth';
import { handleLiveAdminRoute } from './admin-live';
import { handleCandidateMailRoute, ensureMailSchema } from './admin-mail';
import { handleInsightsRoute } from './admin-insights';
import { handleSimilarRoute } from './admin-similar';
import { handleProctorRoute } from './admin-proctor';
import { handleFeedbackAdmin } from '../lib/feedback';
import { handleRatingsAdmin } from '../lib/rating';
import { handleReplayAdmin, ensureReplayCol } from '../lib/replay';
import { handleIntegrationsAdmin, emitEvent } from '../lib/webhooks';
import { candidateRoom, staffLimitError, limitsOf, ensureUsage } from '../lib/workspace-limits';
import { countNewCandidates } from '../lib/billing';
import { resetCandidateRuns, cleanIoTests, ensureIoCols, IO_LIMITS } from '../lib/coderunner';
import { cleanDataFiles } from '../lib/notebook';
import { handleQuestionDrafts } from '../lib/question-drafts';
import { handlePadAdmin } from '../lib/pad';
import { handleSiteCheck } from '../lib/site-check';
import { handleSsoSettings } from '../lib/sso';
import { handleAdminVideoRoute, deleteVideosFor } from '../lib/videos';
import { handlePlatformAdmin, platformAllowed } from '../lib/workspaces';
import { signinGate, makeTicket, handleTwoStepAdmin, turnOff, twoStepUsers } from '../lib/twostep';
import { handleCodeCheckRoute, codeCheckEvidence, ensureCodeChecks } from './admin-codecheck';
import { handleBulkRoute } from './admin-bulk';
import { handleSlotsAdmin, ensureSlots } from '../lib/booking';
import { handleFunnelRoute } from './admin-funnel';
import { handleWorkspaceSettingsRoute, workspaceBrand } from '../lib/workspace-settings';
import { ensureHandoffTable, handleInterviewToolAdmin } from '../lib/interview-tool';
import { ensurePipeline, handlePipelineRoute, logDecision, matchesStatusFilter, statusWithStage } from '../lib/pipeline';
import { photoCheckOn, setPhotoCheck, handleAdminPhotoRoute, ensurePhotoTable } from '../lib/photos';
import { ensureCandidateCodeTable } from '../lib/candidate-code';
import { ensureSigninSchema } from '../lib/signin';
import { isMultiTeam, isTeamId, teamEnv, TEAM_IDS, TEAM_NAMES } from '../lib/teams';
import { ensureTeams, isOwner, membershipsOf, roleIn, setMembership, removeMembership, teamRoleOf, isTeamRole, type TeamRole } from '../lib/staff';
import { decideCandidate } from '../lib/decisions';
import { ensureCodeLangCol, answerLang, CODE_LANGS } from '../lib/code-langs';
import { ensureTagsCol, cleanTags, getPaperRules, validateRules, savePaperRules, ruleMatches, RULE_CATEGORIES } from '../lib/paper-rules';
import { ensureTestInputsCol, cleanTestInputs, cleanSqlDatasets, PYCHECK_CATEGORIES, ensureRunExamplesCol, cleanRunExamples } from '../lib/pycheck';
import { MCQ, ensureMcqCols, ensureMcqAllowed, validateMcq, parseOptions, markMcq, choiceLabel } from '../lib/mcq';
import { pinnedLimitError } from '../lib/pinned';
import { SUPPORT_CATEGORIES, SUPPORT_LIMITS, getSupportCounts, saveSupportCounts, supportPoolCounts, supportPart2Pool, totalQuestions, type SupportCounts } from '../lib/supportconfig';
import { getFeatures, saveFeatures, ensureFeatureCols, FEATURE_LIMITS, type Features } from '../lib/features';
import { handleDocsAdminRoute, docsAdminConfig, gradeDocsCandidate, closeTimedOutDocs } from './admin-docs';
import { ensureDocsAttemptCols, testIsOpen, testWindow, openSetting } from './candidate-docs';
import { windowKey } from '../lib/schedule';
import { adminSigninBegin, adminSigninFailed, adminSigninSucceeded, unlockAdminAccount, liftAllPauses, activePauses } from '../lib/ratelimit';
import { deleteFiles, getFile, MAX_RESUME_BYTES, putFile, fileStore, fileUsage, moveFilesToS3 } from '../lib/files';

const PROCESS_BATCH_LIMIT = 20;

/** A question's marks: a whole number from 1 to 100, or null if invalid. */
function marksValue(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}
const DIFFICULTIES = new Set(['easy', 'medium', 'hard']);

/**
 * Run `fn` over every item with at most `limit` in flight at once, preserving
 * input order in the results. Lets us parse/upload many resumes concurrently
 * (overlapping the slow OpenAI / R2 round-trips) without firing all N at once,
 * which would blow past OpenAI rate limits and the Worker's subrequest budget.
 */
export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Single source of truth for the question-bank sections. Add one entry here and
 * it appears automatically in the admin "Add a question" Type dropdown, the marks
 * default, and validation — no other change needed. (Also: any extra category
 * already present in the bank is surfaced too; see questionCategories().)
 */
const QUESTION_CATEGORIES: { value: string; label: string; fallbackMarks: number }[] = [
  { value: 'sql', label: 'SQL', fallbackMarks: 3 },
  { value: 'python', label: 'Python', fallbackMarks: 4 },
  { value: 'dsa', label: 'DSA', fallbackMarks: 5 },
  { value: 'scenario', label: 'Scenario', fallbackMarks: 5 },
  { value: 'mcq', label: 'MCQ', fallbackMarks: 2 }, // multiple choice, marked instantly (src/lib/mcq.ts)
];
function defaultMarks(env: Env, category: string): number {
  const envMarks: Record<string, string | undefined> = {
    sql: env.SQL_MARKS, python: env.PYTHON_MARKS, dsa: env.DSA_MARKS, scenario: env.SCENARIO_MARKS, mcq: env.MCQ_MARKS,
  };
  const cat = QUESTION_CATEGORIES.find((c) => c.value === category);
  return Number(envMarks[category]) || (cat ? cat.fallbackMarks : 4);
}
/** The sections offered in the UI: the defined ones, plus any extra category
 *  already present in the bank (so adding a type to the bank surfaces it). */
async function questionCategories(env: Env): Promise<{ value: string; label: string; marks: number }[]> {
  const base = QUESTION_CATEGORIES.map((c) => ({ value: c.value, label: c.label, marks: defaultMarks(env, c.value) }));
  const have = new Set(base.map((c) => c.value));
  try {
    const rows = await env.DB.prepare('SELECT DISTINCT category FROM question_bank WHERE deleted_at IS NULL').all<{ category: string }>();
    for (const r of rows.results ?? []) {
      if (r.category && !have.has(r.category)) {
        base.push({ value: r.category, label: r.category.toUpperCase(), marks: defaultMarks(env, r.category) });
        have.add(r.category);
      }
    }
  } catch { /* bank may not exist yet */ }
  return base;
}

/** Default college names from the COLLEGES env var (used before any edit). */
function defaultColleges(env: Env): string[] {
  return (env.COLLEGES || 'College Name 1')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Make sure the college feature's schema exists even if migrations 0005/0006
 * weren't applied to this database yet — so editing colleges, uploading with a
 * college, and setting a candidate's college never fail with a raw 500.
 */
async function ensureCollegeSchema(env: Env): Promise<void> {
  try {
    await ensureOnce(env.DB, 'college', async () => {
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
      const cols = await env.DB.prepare('PRAGMA table_info(candidates)').all<{ name: string }>();
      const hasCollege = (cols.results ?? []).some((c) => c.name === 'college');
      if (!hasCollege) {
        await addColumn(env, 'ALTER TABLE candidates ADD COLUMN college TEXT');
      }
    });
  } catch { /* best effort — reads already tolerate a missing table/column */ }
}

/** Ensure the named-admin-accounts table exists (self-heal if migration 0007 wasn't run). */
async function ensureAuthSchema(env: Env): Promise<void> {
  try {
    await ensureOnce(authDb(env), 'auth', async () => {
      await authDb(env).prepare(
        `CREATE TABLE IF NOT EXISTS admin_users (
          id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pass_salt TEXT NOT NULL,
          pass_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
          active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))`
      ).run();
      // Self-heal: panel members are identified by a real email (added later).
      const cols = await authDb(env).prepare('PRAGMA table_info(admin_users)').all<{ name: string }>();
      if (!(cols.results ?? []).some((c) => c.name === 'email')) {
        await addColumnTo(authDb(env), 'ALTER TABLE admin_users ADD COLUMN email TEXT');
      }
    });
  } catch { /* best effort */ }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** "parthiv.patel@x.com" -> "Parthiv Patel" */
function nameFromEmail(email: string): string {
  const local = email.split('@')[0] || email;
  const name = local.split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
  return (name || email).slice(0, 64);
}

/**
 * The admin_users row behind a config sign-in, created on first use. The main
 * manager's row is kept active and a manager, so the config password can always get
 * back in (it is the recovery login). The row's own password is random and unusable
 * until a manager sets one with Reset password.
 *
 * The shared panel login is different: once a manager disables, deletes or
 * re-passwords that row in Access, the panel password in force at that moment is
 * retired (see retirePanelCredential) and this function is not reached for it again
 * until PANEL_PASSWORD is rotated.
 */
async function ensureConfigAccount(env: Env, email: string, role: AdminRole): Promise<{ id: string; role: AdminRole }> {
  const acct = await ensureConfigAccountRow(env, email, role);
  // Two teams: the main manager (ADMIN_EMAIL) manages every team; the shared panel
  // login is a Support panel member.
  if (isMultiTeam(env)) {
    if (role === 'manager') { for (const t of TEAM_IDS) await setMembership(env, acct.id, t, 'manager'); }
    else if (!(await roleIn(env, acct.id, 'support'))) await setMembership(env, acct.id, 'support', 'member');
  }
  return acct;
}
async function ensureConfigAccountRow(env: Env, email: string, role: AdminRole): Promise<{ id: string; role: AdminRole }> {
  const existing = await authDb(env).prepare('SELECT id, role, active FROM admin_users WHERE email = ?').bind(email).first<{ id: string; role: string; active: number }>();
  if (existing) {
    if (role === 'manager' && (existing.role !== 'manager' || !existing.active)) {
      await authDb(env).prepare("UPDATE admin_users SET role = 'manager', active = 1 WHERE id = ?").bind(existing.id).run();
      return { id: existing.id, role: 'manager' };
    }
    if (!existing.active) await authDb(env).prepare('UPDATE admin_users SET active = 1 WHERE id = ?').bind(existing.id).run();
    return { id: existing.id, role: existing.role === 'manager' ? 'manager' : 'member' };
  }
  const id = newId('usr');
  const { salt, hash } = await hashPassword(crypto.randomUUID() + crypto.randomUUID()); // unusable
  let name = nameFromEmail(email);
  if (await authDb(env).prepare('SELECT 1 FROM admin_users WHERE username = ?').bind(name).first()) name = `${name} (${email})`.slice(0, 64);
  if (await authDb(env).prepare('SELECT 1 FROM admin_users WHERE username = ?').bind(name).first()) name = `${name.slice(0, 55)} ${id.slice(-8)}`;
  await authDb(env).prepare('INSERT OR IGNORE INTO admin_users (id, username, email, pass_salt, pass_hash, role, active) VALUES (?,?,?,?,?,?,1)')
    .bind(id, name, email, salt, hash, role).run();
  const row = await authDb(env).prepare('SELECT id, role FROM admin_users WHERE email = ?').bind(email).first<{ id: string; role: string }>();
  if (!row) throw new Error('Could not create the account for the config sign-in.');
  await audit(env, 'member_add', null, `${name} <${email}> (${role}) — created at first sign-in with the config password`);
  return { id: row.id, role: row.role === 'manager' ? 'manager' : 'member' };
}

/** The account helpers the staff sign-in routes (admin-auth.ts) use. */
const AUTH_DEPS: AuthDeps = {
  ensureAuthSchema: (env) => ensureAuthSchema(env),
  ensureConfigAccount: (env, email, role) => ensureConfigAccount(env, email, role),
  audit: (env, action, candidateId, detail) => audit(env, action, candidateId, detail),
};

/**
 * Retiring the shared panel password: a manager who disables, deletes or sets a new
 * password on the PANEL_EMAIL account stops the panel password in force at that
 * moment from signing in again (it would otherwise re-enable or re-create the row).
 * Rotating PANEL_PASSWORD, or enabling the account again in Access, lifts it.
 */
const PANEL_RETIRED_KEY = 'panel_config_retired';
async function panelCredentialRetired(env: Env): Promise<boolean> {
  try {
    const row = await authDb(env).prepare('SELECT value FROM settings WHERE key = ?').bind(PANEL_RETIRED_KEY).first<{ value: string }>();
    if (!row?.value) return false;
    const tag = await configCredentialTag(env, 'member');
    return !!tag && (await secretEqual(tag, row.value));
  } catch { return false; }
}
async function retirePanelCredential(env: Env, retire: boolean): Promise<void> {
  await authDb(env).prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  if (!retire) { await authDb(env).prepare('DELETE FROM settings WHERE key = ?').bind(PANEL_RETIRED_KEY).run(); return; }
  const tag = await configCredentialTag(env, 'member');
  if (!tag) return;
  await authDb(env).prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(PANEL_RETIRED_KEY, tag).run();
}
/** Is this admin_users row the shared panel login (PANEL_EMAIL)? */
function isPanelConfigRow(env: Env, row: { email?: string | null } | null): boolean {
  const panelEmail = (env.PANEL_EMAIL || '').trim().toLowerCase();
  return !!panelEmail && String(row?.email || '').trim().toLowerCase() === panelEmail;
}
/** Is this admin_users row a config login (ADMIN_EMAIL or PANEL_EMAIL)? */
function configEmailOf(env: Env, row: { email?: string | null } | null): string | null {
  const e = String(row?.email || '').trim().toLowerCase();
  if (!e) return null;
  const cfg = [(env.ADMIN_EMAIL || '').trim().toLowerCase(), (env.PANEL_EMAIL || '').trim().toLowerCase()].filter(Boolean);
  return cfg.includes(e) ? e : null;
}

/** Self-heal the Part 2 AI-content column (migration 0009) so grading can store it. */
async function ensurePart2AiCol(env: Env): Promise<void> {
  try {
    await ensureOnce(env.DB, 'part2.ai', async () => {
      const cols = await env.DB.prepare('PRAGMA table_info(part2_answers)').all<{ name: string }>();
      if (!(cols.results ?? []).some((c) => c.name === 'ai_content_pct')) {
        await addColumn(env, 'ALTER TABLE part2_answers ADD COLUMN ai_content_pct REAL');
      }
    });
  } catch { /* best effort */ }
}

/** Self-heal: interview_questions gained a model_answer column (migration 0011). */
async function ensureInterviewAnswerCol(env: Env): Promise<void> {
  try {
    await ensureOnce(env.DB, 'interview.model_answer', async () => {
      const cols = await env.DB.prepare('PRAGMA table_info(interview_questions)').all<{ name: string }>();
      if (!(cols.results ?? []).some((c) => c.name === 'model_answer')) {
        await addColumn(env, 'ALTER TABLE interview_questions ADD COLUMN model_answer TEXT');
      }
    });
  } catch { /* best effort */ }
}

/** The candidate's assigned questions + their (latest-trial) answers — the context
 *  the interview-question generator uses. Part 1 answers are per-trial (a retake
 *  clears them), so this is always the latest attempt. */
async function assessmentQAForInterview(env: Env, candidateId: string) {
  await ensureMcqCols(env);
  const raw = await env.DB.prepare(
    `SELECT qb.prompt AS question, qb.category AS category, a.answer_text AS answer, COALESCE(a.manual_score, a.ai_score) AS score, qb.options_json
     FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id
     LEFT JOIN part1_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
     WHERE pa.candidate_id = ? ORDER BY pa.position`
  ).bind(candidateId).all<{ question: string; category: string | null; answer: string | null; score: number | null; options_json: string | null }>();
  // Multiple choice: the question with its options, and the option chosen.
  const rows = { results: (raw.results ?? []).map((r) => r.category === MCQ
    ? { question: `${r.question}\nOptions: ${parseOptions(r.options_json).map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join(' | ')}`, category: r.category, answer: choiceLabel(r.answer, r.options_json) || '(no option chosen)', score: r.score }
    : r) };
  // Part 2 (open book) answers too, on either site.
  const p2 = await env.DB.prepare(
    `SELECT pq.prompt AS question, 'part2' AS category, a.answer_text AS answer, COALESCE(a.manual_score, a.ai_score) AS score
     FROM part2_questions pq LEFT JOIN part2_answers a ON a.question_id = pq.id AND a.candidate_id = pq.candidate_id
     WHERE pq.candidate_id = ? ORDER BY pq.position`
  ).bind(candidateId).all<{ question: string; category: string | null; answer: string | null; score: number | null }>().catch(() => ({ results: [] as { question: string; category: string | null; answer: string | null; score: number | null }[] }));
  return [...(rows.results ?? []), ...(p2.results ?? [])].map((r) => ({ question: r.question, category: r.category, answer: r.answer ?? '', score: r.score }));
}

/** Support question part: 1 (closed book, the default) or 2 (open book); null if invalid. */
function supportPartOf(v: unknown): 1 | 2 | null {
  if (v === undefined || v === null || v === '') return 1;
  const t = String(v).trim().toLowerCase().replace(/\s+/g, '');
  if (t === '1' || t === 'part1' || t === 'p1') return 1;
  if (t === '2' || t === 'part2' || t === 'p2') return 2;
  return null;
}
/** A per-question word limit: undefined = invalid, null = use the default, else the limit. */
function wordLimitValue(v: unknown): number | null | undefined {
  if (v === null || v === '') return null;
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n >= FEATURE_LIMITS.minWords && n <= FEATURE_LIMITS.maxWords ? n : undefined;
}

/**
 * Resume for a two-part support attempt (Assessment settings → Two parts), with the
 * same rules as the writers' site: reopen the part that was cut off, keep the same
 * questions and saved answers, and drop the old marks. Returns null for a single-part
 * attempt or one that never started (the usual Resume handles those).
 */
async function resumeTwoPartSupport(env: Env, id: string): Promise<Response | null> {
  if (isDocs(env)) return null;
  const at = await env.DB.prepare('SELECT * FROM attempts WHERE candidate_id = ?').bind(id).first<Record<string, string | number | null>>();
  if (!at || Number(at.two_part) !== 1 || !at.part1_started_at) return null;
  const now = nowIso();
  const reopenUntil = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const ms = (t: unknown) => (t ? Date.parse(String(t).includes('T') ? String(t) : String(t).replace(' ', 'T') + 'Z') : NaN);
  const restore = (status: string) => env.DB.prepare(
    "UPDATE candidates SET status = ?, retake_granted = 1, access_revoked = 0, grading_claim = NULL, manual_total = NULL, manual_total_reason = NULL, manual_total_by = NULL, manual_total_at = NULL, status_before_revoke = NULL WHERE id = ?"
  ).bind(status, id);
  const unscore1 = env.DB.prepare('UPDATE part1_answers SET ai_score = NULL, ai_reasoning = NULL, deductions = NULL, ai_content_pct = NULL, scored_at = NULL, manual_score = NULL, manual_reason = NULL, manual_by = NULL, manual_at = NULL WHERE candidate_id = ?').bind(id);
  const unscore2 = env.DB.prepare('UPDATE part2_answers SET ai_score = NULL, ai_reasoning = NULL, deductions = NULL, ai_content_pct = NULL, scored_at = NULL, manual_score = NULL, manual_reason = NULL, manual_by = NULL, manual_at = NULL WHERE candidate_id = ?').bind(id);
  const dropGuide = env.DB.prepare('DELETE FROM interview_questions WHERE candidate_id = ?').bind(id);
  const p1Closed = ms(at.part1_submitted_at), allClosed = ms(at.part2_submitted_at), p1Deadline = ms(at.part1_deadline_at);
  const p1TimedOut = Number.isFinite(p1Closed) && Number.isFinite(p1Deadline) && p1Closed + 1000 >= p1Deadline;
  const closedBetween = !!at.part1_submitted_at && !at.part2_started_at && !p1TimedOut
    && (!at.part2_submitted_at || (Number.isFinite(p1Closed) && Number.isFinite(allClosed) && allClosed - p1Closed >= 1000));
  let message: string;
  if (at.part2_started_at) {
    // Cut off in Part 2: reopen Part 2 only; Part 1 (and any marks a manager set there) stays.
    await env.DB.batch([
      env.DB.prepare('UPDATE attempts SET part2_started_at = NULL, part2_remaining_seconds = NULL, part2_last_heartbeat_at = NULL, part2_submitted_at = NULL, part2_deadline_at = NULL, resumed_at = ?, login_count = 0, part2_sid = NULL, sessions_valid_after = ? WHERE candidate_id = ?').bind(now, now, id),
      restore('in_progress'), unscore2, dropGuide,
    ]);
    await audit(env, 'resume', id, 'reopened Part 2');
    message = 'Part 2 reopened with the same questions and saved answers. The candidate signs in again to continue.';
  } else if (closedBetween) {
    await env.DB.batch([
      env.DB.prepare('UPDATE attempts SET part2_submitted_at = NULL, resumed_at = ?, login_count = 0, part2_sid = NULL, sessions_valid_after = ? WHERE candidate_id = ?').bind(now, now, id),
      restore('in_progress'), unscore1, unscore2, dropGuide,
    ]);
    await audit(env, 'resume', id, 'between parts — can sign in again');
    message = 'Part 1 is already closed and Part 2 has not started. The candidate can sign in again and start Part 2.';
  } else {
    // Cut off during Part 1: reopen Part 1 (startable for 3 hours even while closed).
    await env.DB.batch([
      env.DB.prepare('UPDATE attempts SET part1_started_at = NULL, part1_remaining_seconds = NULL, part1_last_heartbeat_at = NULL, part1_submitted_at = NULL, part1_deadline_at = NULL, part2_submitted_at = NULL, part1_reopen_until = ?, resumed_at = ?, login_count = 0, part1_sid = NULL, part2_sid = NULL, sessions_valid_after = ? WHERE candidate_id = ?').bind(reopenUntil, now, now, id),
      restore('part2_ready'), unscore1, unscore2, dropGuide,
    ]);
    await audit(env, 'resume', id, 'reopened Part 1');
    message = 'Part 1 reopened with the same questions and saved answers. The candidate signs in again to continue.';
  }
  return json({ ok: true, message });
}

/** JSON.parse that falls back instead of throwing on malformed stored data. */
function jsonOr<T>(text: string | null | undefined, fallback: T): unknown {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

/** Generate personalised interview questions (with model answers) for a candidate
 *  from their resume + latest answers, REPLACING any previous set. Returns the count. */
async function generateAndStoreInterview(env: Env, candidate: Candidate): Promise<number> {
  await ensureInterviewAnswerCol(env);
  const parsed: ParsedResume = normalizeParsed({
    name: candidate.name ?? '', email: candidate.email,
    skills: jsonOr(candidate.skills, []),
    projects: jsonOr(candidate.projects, []),
  });
  // The attempt this guide is built from: if a Retake or Resume starts a new attempt
  // while the model is writing, the guide is dropped instead of stored on it.
  await ensureDocsAttemptCols(env);
  const at = await env.DB.prepare('SELECT resumed_at FROM attempts WHERE candidate_id = ?').bind(candidate.id).first<{ resumed_at: string | null }>();
  const attemptMark = at?.resumed_at ?? null;
  const qa = await assessmentQAForInterview(env, candidate.id);
  const generated = await generateInterviewQuestions(env, parsed, qa, isDocs(env) ? 'writer' : 'support');
  const same = 'EXISTS (SELECT 1 FROM attempts WHERE candidate_id = ? AND resumed_at IS ?) OR NOT EXISTS (SELECT 1 FROM attempts WHERE candidate_id = ?)';
  const stmts = [env.DB.prepare(`DELETE FROM interview_questions WHERE candidate_id = ? AND (${same})`).bind(candidate.id, candidate.id, attemptMark, candidate.id)];
  const ins = env.DB.prepare(
    `INSERT INTO interview_questions (id, candidate_id, position, question, model_answer, follow_up, based_on)
     SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${same}`
  );
  generated.forEach((q, i) => stmts.push(ins.bind(newId('iq'), candidate.id, i, q.question, q.model_answer ?? null, q.follow_up ?? null, q.based_on ?? null, candidate.id, attemptMark, candidate.id)));
  const res = await env.DB.batch(stmts);
  if (generated.length && !res.slice(1).some((r) => r.meta?.changes)) throw new Error('The candidate started a new attempt while the interview guide was being written; generate it again.');
  return generated.length;
}

/** Current college list: manager-edited value from settings, else env default. */
async function getColleges(env: Env): Promise<string[]> {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'colleges'").first<{ value: string }>();
    if (row?.value) {
      const arr = JSON.parse(row.value);
      // Return the stored list even when EMPTY — colleges are optional, and an
      // explicit "no colleges" must stick rather than snapping back to defaults.
      // Only fall through to the defaults when nothing was ever configured.
      if (Array.isArray(arr)) return arr.map((s) => String(s).trim()).filter(Boolean);
    }
  } catch { /* settings table may not exist yet (pre-migration) */ }
  return defaultColleges(env);
}

/**
 * The parsed name, but only if it actually comes from the resume: at least one
 * word of it (3+ letters) must appear in the extracted text. Guards against the AI
 * inventing a placeholder like "John Doe" for a PDF it couldn't read properly.
 */
function nameFromResume(name: string | null | undefined, text: string): string | null {
  const n = (name || '').trim();
  if (!n) return null;
  const hay = text.toLowerCase();
  const words = n.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
  return words.some((w) => hay.includes(w)) ? n : null;
}

export async function handleAdminRoute(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  path: string
): Promise<Response> {
  // Staff sign-in with Google and invite links (signed out; see admin-auth.ts).
  const authRes = await handleAdminAuthRoute(request, env, path, AUTH_DEPS, _ctx);
  if (authRes) return authRes;

  if (path === '/api/admin/login' && request.method === 'POST') {
    const body = await request.json<{ email?: string; username?: string; password?: string }>().catch(() => ({} as { email?: string; username?: string; password?: string }));
    // BOTH email and password are required — there is no password-only login.
    const loginEmail = String(body.email || body.username || '').trim().toLowerCase().slice(0, 254);
    const pass = typeof body.password === 'string' ? body.password : '';
    if (pass.length > 1024) return json({ error: 'Wrong email or password' }, { status: 401 });
    if (!loginEmail || !pass) return json({ error: 'Email and password are both required.' }, { status: 400 });

    let loginRole: AdminRole | null = null;
    let loginUserId: string | null = null;
    await ensureAuthSchema(env);
    // Two teams: bring the old writers site's accounts over before looking anyone up,
    // so a writer's first sign-in on Talo finds their account.
    await ensureTeams(env);
    // 1) Named account created in the Access section (keyed by email).
    const row = await authDb(env).prepare('SELECT * FROM admin_users WHERE (email = ? OR username = ?) AND active = 1').bind(loginEmail, loginEmail).first<any>();

    // Sign-in limits (src/lib/ratelimit.ts). This attempt is counted, and a paused
    // account or network refused, BEFORE the password is checked, so guessing can't
    // continue during a pause and a burst of simultaneous guesses can't slip past.
    const adminEmailCfg = (env.ADMIN_EMAIL || '').trim().toLowerCase();
    const panelEmailCfg = (env.PANEL_EMAIL || '').trim().toLowerCase();
    // The config emails keep one stable key (their account row is created at first
    // sign-in, and the trusted-browser cookie must keep matching after that).
    const isConfigEmail = !!loginEmail && (loginEmail === adminEmailCfg || loginEmail === panelEmailCfg);
    // The config account's row can also be reached by its display name: it shares the
    // email's counters, so the two spellings never get separate guessing budgets.
    const rowEmail = String(row?.email || '').trim().toLowerCase();
    const rowIsConfig = !!rowEmail && (rowEmail === adminEmailCfg || rowEmail === panelEmailCfg);
    const account = isConfigEmail ? `e:${loginEmail}` : rowIsConfig ? `e:${rowEmail}` : row ? `u:${row.id}` : null;
    const begun = await adminSigninBegin(env, request, account);
    if ('refused' in begun) return begun.refused;

    let viaConfig: AdminRole | null = null;
    if (row && (await verifyPassword(pass, row.pass_salt, row.pass_hash))) {
      // An account linked to Google signs in with Google only, so removing someone
      // from the company's Google accounts also ends their Talo access. (The main
      // manager's config password below still works: it is the recovery login.)
      if (row.google_sub) return json({ error: 'This account signs in with Google. Use "Continue with Google".', google: true }, { status: 401 });
      loginRole = row.role === 'manager' ? 'manager' : 'member';
      loginUserId = row.id;
    } else {
      // 2) The config sign-in (ADMIN_EMAIL + the ADMIN_PASSWORD secret, or the panel
      // pair): the email must match too, not just the password.
      const adminEmail = (env.ADMIN_EMAIL || '').trim().toLowerCase();
      const panelEmail = (env.PANEL_EMAIL || '').trim().toLowerCase();
      if (adminEmail && loginEmail === adminEmail && env.ADMIN_PASSWORD && (await secretEqual(pass, env.ADMIN_PASSWORD))) viaConfig = 'manager';
      else if (panelEmail && loginEmail === panelEmail && env.PANEL_PASSWORD && (await secretEqual(pass, env.PANEL_PASSWORD))
        && !(await panelCredentialRetired(env))) viaConfig = 'member';
      if (viaConfig) {
        // Every login is a real account: the config sign-in signs in to (and on first
        // use creates) the admin_users row for that email, so it is listed in Access
        // like everyone else. Its password stays the secret until a manager sets one.
        const acct = await ensureConfigAccount(env, loginEmail, viaConfig);
        // The shared panel password always signs in as a panel member (getAdminRole
        // caps its sessions the same way).
        loginRole = viaConfig === 'member' ? 'member' : acct.role;
        loginUserId = acct.id;
      }
    }
    if (!loginRole) return adminSigninFailed(env, begun.state, loginEmail, newId);
    // Two teams: a right password for an account in no team gets in nowhere.
    if (isMultiTeam(env) && loginUserId && !(await membershipsOf(env, loginUserId)).length) {
      return json({ error: 'This account is not in any team yet. Ask a manager to add you.' }, { status: 403 });
    }
    // A good sign-in gives its count back and marks this browser as trusted for the
    // account (see adminSigninSucceeded).
    const deviceCookie = await adminSigninSucceeded(env, request, begun.state, account ?? `u:${loginUserId}`);
    // Two-step sign-in (lib/twostep.ts): a code (or setting it up) before the session.
    const gate = await signinGate(env, loginUserId, loginRole);
    if (gate && loginUserId) {
      const ticket = await makeTicket(env, { uid: loginUserId, role: loginRole, team: null, method: 'password', email: loginEmail, kind: gate, cfg: viaConfig });
      return withCookie(json({ ok: true, signedIn: false, twoStep: gate, ticket }), deviceCookie);
    }
    // This browser's previous admin session (e.g. manager, now signing in as a panel
    // member on a shared laptop) ends here instead of living on until it expires.
    await clearAdminSession(env, request);
    const { cookie } = await createAdminSession(env, loginRole, loginUserId, viaConfig);
    // "Last sign-in" in Access (Google and email-code sign-ins record it too).
    if (loginUserId) {
      await ensureSigninSchema(env);
      await authDb(env).prepare("UPDATE admin_users SET last_signin_at = ?, last_signin_method = 'password' WHERE id = ?")
        .bind(new Date().toISOString(), loginUserId).run().catch(() => {});
    }
    return withCookie(withCookie(json({ ok: true, role: loginRole }), cookie), deviceCookie);
  }

  // Logout — clears the admin session so you can sign back in as a different role
  // (manager <-> panel member). Allowed without a valid session (idempotent).
  if (path === '/api/admin/logout' && request.method === 'POST') {
    const cookie = await clearAdminSession(env, request);
    return withCookie(json({ ok: true }), cookie);
  }

  const actx = await getAdminContext(env, request);
  if (!actx) return json({ error: 'Not authenticated as admin' }, { status: 401 });
  const role = actx.role;
  // Two teams on one site (src/lib/teams.ts): staff, sessions and invites live in the
  // main database (env); everything about the team's test runs with tenv, whose
  // database is the team's own.
  const team = actx.team;
  const multi = isMultiTeam(env);
  const tenv = teamEnv(env, team);
  const mainEnv = env;
  // For the admin page: the team in use and every team this person can switch to.
  // An owner can switch to every team; everyone else to the teams they are in.
  const teamInfo = async (c: AdminContext) => {
    const mine = multi && c.userId ? await membershipsOf(mainEnv, c.userId) : [{ team: c.team, role: c.role, teamRole: c.teamRole }];
    const list = c.owner ? TEAM_IDS.map((t) => mine.find((m) => m.team === t) ?? { team: t, role: 'manager' as AdminRole, teamRole: 'manager' as TeamRole }) : mine;
    return {
      teamId: c.team, teamName: TEAM_NAMES[c.team], userId: c.userId, owner: c.owner, teamRole: c.teamRole,
      teams: list.map((m) => ({ id: m.team, name: TEAM_NAMES[m.team], role: m.role, teamRole: m.teamRole })),
    };
  };

  // Company workspaces: Hevo's Platform page (site owner, Hevo's host). See lib/workspaces.ts.
  // The owner: on a two-team site, actx.owner; on a one-team site, the main manager account.
  const platformOwner = async () => {
    if (actx.owner) return true;
    if (multi || env.WORKSPACE_SLUG || !actx.userId || actx.role !== 'manager') return false;
    const main = String(env.ADMIN_EMAIL || '').trim().toLowerCase();
    const u = main ? await authDb(env).prepare('SELECT email FROM admin_users WHERE id = ?').bind(actx.userId).first<{ email: string | null }>().catch(() => null) : null;
    return !!u && (u.email || '').trim().toLowerCase() === main;
  };
  const platformRes = path.startsWith('/api/admin/platform/') ? await handlePlatformAdmin(request, mainEnv, path, await platformOwner(), () => adminWho(mainEnv, request)) : null;
  if (platformRes) return platformRes;

  // Switch the team this browser works in (any team the person belongs to).
  if (path === '/api/admin/team' && request.method === 'POST') {
    const b = await request.json<{ team?: unknown }>().catch(() => ({} as { team?: unknown }));
    if (!multi) return json({ error: 'This site has one team.' }, { status: 400 });
    if (!isTeamId(b.team)) return json({ error: 'Choose a team.' }, { status: 400 });
    if (!actx.userId || (!actx.owner && !(await roleIn(env, actx.userId, b.team)))) return json({ error: 'You are not in that team. Ask its manager to add you.' }, { status: 403 });
    await setSessionTeam(env, request, b.team);
    return json({ ok: true, team: b.team });
  }

  // Interviewers see the team's candidates and results; they change nothing in the
  // campus test and take no bulk export. (With live interview tests they will mark
  // the candidates assigned to them.)
  // Live interview routes check interviewers themselves (admin-live*.ts): they make the
  // AI probes for their own candidates.
  if (actx.teamRole === 'interviewer' && (request.method !== 'GET' || path === '/api/admin/export.csv') && !path.startsWith('/api/admin/live/') && !path.startsWith('/api/admin/me/2step')) {
    return json({ error: 'Interviewers can view this team, but not change it or export from it. Ask a manager.' }, { status: 403 });
  }

  // Lift every sign-in pause (both sites, manager only): for when a pause on the
  // campus network, or on an account, is getting in the way during a drive.
  if (path === '/api/admin/signin-pauses/clear' && request.method === 'POST') {
    if (role !== 'manager') return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
    const cleared = await liftAllPauses(env);
    await audit(tenv, 'signin_pauses_lifted', null, `${cleared} sign-in counter(s) cleared`);
    return json({ ok: true, cleared });
  }

  // Invite links and sign-in options (both sites, manager only): see admin-auth.ts.
  const signinRes = await handleSigninManagerRoute(request, env, path, role, AUTH_DEPS, team, tenv);
  if (signinRes) return signinRes;

  // ---- Staff accounts (manager only). On a two-team site: the members of the team
  // being worked in; accounts themselves (name, email, password, on/off) are shared. ----
  if (path === '/api/admin/members' && request.method === 'GET') {
    if (role !== 'manager') return json({ error: 'Manager access required.' }, { status: 403 });
    await ensureAuthSchema(env);
    await ensureSigninSchema(env);
    // "google" says whether the account signs in with Google; the Google id itself never leaves the server.
    if (multi) {
      await ensureTeams(env);
      // Each person's other teams are listed only where the viewer is in that team too
      // (an owner sees them all): a manager sees nothing about teams they don't run.
      const mainEmail = (env.ADMIN_EMAIL || '').trim().toLowerCase();
      const rows = await authDb(env).prepare(
        `SELECT u.id, u.username, u.email, tm.role AS role, u.active, u.created_at, (u.google_sub IS NOT NULL) AS google,
                u.last_signin_at, u.last_signin_method,
                (COALESCE(u.is_owner, 0) = 1 OR (?1 <> '' AND lower(u.email) = ?1)) AS owner,
                (SELECT GROUP_CONCAT(t2.team || ':' || t2.role) FROM team_members t2 WHERE t2.user_id = u.id
                   AND (?2 = 1 OR t2.team IN (SELECT t3.team FROM team_members t3 WHERE t3.user_id = ?3))) AS teams
         FROM team_members tm JOIN admin_users u ON u.id = tm.user_id WHERE tm.team = ?4 ORDER BY u.created_at`
      ).bind(mainEmail, actx.owner ? 1 : 0, actx.userId ?? '', team).all();
      const ts = await twoStepUsers(env);
      return json({ members: (rows.results ?? []).map((m) => ({ ...m, two_step: ts.has(String(m.id)) })), team });
    }
    const rows = await authDb(env).prepare('SELECT id, username, email, role, active, created_at, (google_sub IS NOT NULL) AS google, last_signin_at, last_signin_method FROM admin_users ORDER BY created_at').all();
    const ts = await twoStepUsers(env);
    return json({ members: (rows.results ?? []).map((m) => ({ ...m, two_step: ts.has(String(m.id)) })) });
  }
  if (path === '/api/admin/members' && request.method === 'POST') {
    if (role !== 'manager') return json({ error: 'Manager access required.' }, { status: 403 });
    await ensureAuthSchema(env);
    const overStaff = await staffLimitError(env); // a company workspace's plan
    if (overStaff) return json({ error: overStaff }, { status: 409 });
    const b = await request.json<{ name?: string; username?: string; email?: string; password?: string; role?: string }>().catch(() => ({} as any));
    // "username" column stores the display NAME; panel members sign in with EMAIL.
    const name = (b.name || b.username || '').trim();
    const email = (b.email || '').trim().toLowerCase();
    const password = b.password || '';
    const r: TeamRole = teamRoleOf(b.role);
    if (!name || name.length > 64) return json({ error: 'A name (up to 64 characters) is required.' }, { status: 400 });
    if (!email || !EMAIL_RE.test(email) || email.length > 200) return json({ error: 'A valid email address is required.' }, { status: 400 });
    if (multi) {
      // Already has a Talo account (in another team): add them to this team, no new password.
      const existing = await authDb(env).prepare('SELECT id, username FROM admin_users WHERE email = ?').bind(email).first<{ id: string; username: string }>();
      if (existing) {
        if (await roleIn(env, existing.id, team)) return json({ error: 'This person is already in this team.' }, { status: 409 });
        await setMembership(env, existing.id, team, r);
        await audit(tenv, 'member_add', null, `${existing.username} <${email}> (${r}) — existing account added to ${TEAM_NAMES[team]}`);
        return json({ ok: true, added: true });
      }
    }
    if (password.length < 10 || password.length > 256) return json({ error: 'Password must be 10 to 256 characters.' }, { status: 400 });
    const exists = await authDb(env).prepare('SELECT 1 FROM admin_users WHERE email = ? OR username = ?').bind(email, name).first();
    if (exists) return json({ error: 'A member with that email or name already exists.' }, { status: 409 });
    const { salt, hash } = await hashPassword(password);
    const newUserId = newId('usr');
    // admin_users.role is the Support role; someone added only to Writers is not a Support manager.
    await authDb(env).prepare('INSERT INTO admin_users (id, username, email, pass_salt, pass_hash, role, active) VALUES (?,?,?,?,?,?,1)')
      .bind(newUserId, name, email, salt, hash, multi && team !== 'support' ? 'member' : (r === 'manager' ? 'manager' : 'member')).run();
    if (multi) await setMembership(env, newUserId, team, r);
    await audit(tenv, 'member_add', null, `${name} <${email}> (${r})`);
    return json({ ok: true });
  }
  // A one-use password reset link for one person (manager; see admin-auth.ts).
  const resetRes = await handleResetLinkRoute(request, env, path, AUTH_DEPS, { role, userId: actx.userId ?? null, team, tenv });
  if (resetRes) return resetRes;
  const memberMatch = path.match(/^\/api\/admin\/members\/([^/]+)$/);
  if (memberMatch && (request.method === 'POST' || request.method === 'DELETE')) {
    if (role !== 'manager') return json({ error: 'Manager access required.' }, { status: 403 });
    await ensureAuthSchema(env);
    const id = memberMatch[1];
    const target = await authDb(env).prepare('SELECT email FROM admin_users WHERE id = ?').bind(id).first<{ email: string | null }>();
    // On a two-team site a manager acts on the members of their own team only.
    if (multi && !(await roleIn(env, id, team))) return json({ error: 'This person is not in this team.' }, { status: 404 });
    // An owner's account (sign-in, status, owner rights) is changed only by an owner.
    const targetOwner = await isOwner(env, id);
    const ownerOnly = json({ error: "Only an owner can change an owner's account." }, { status: 403 });
    if (request.method === 'DELETE') {
      // Two teams: take them out of this team; the account goes only when they are in no team.
      if (multi && (await removeMembership(env, id, team)) > 0) {
        await audit(tenv, 'member_delete', null, `${id} removed from ${TEAM_NAMES[team]}`);
        return json({ ok: true, removedFromTeam: true });
      }
      if (targetOwner && !actx.owner) return ownerOnly;
      if (isPanelConfigRow(env, target)) await retirePanelCredential(env, true);
      await authDb(env).prepare('DELETE FROM admin_users WHERE id = ?').bind(id).run();
      await revokeUserSessions(env, id); // signed-in sessions of a deleted account end now
      await turnOff(env, id); // and its two-step secret goes
      await audit(tenv, 'member_delete', null, id);
      return json({ ok: true });
    }
    const b = await request.json<{ role?: string; active?: boolean; password?: string; owner?: boolean }>().catch(() => ({} as any));
    const accountWide = typeof b.active === 'boolean' || (typeof b.password === 'string' && !!b.password);
    if (targetOwner && !actx.owner && (accountWide || typeof b.owner === 'boolean')) return ownerOnly;
    // Owner rights: given and taken only by an owner. The main manager email always has them.
    if (typeof b.owner === 'boolean') {
      if (!multi) return json({ error: 'Owners are for a site with several teams.' }, { status: 400 });
      if (!actx.owner) return json({ error: 'Only an owner can make someone an owner.' }, { status: 403 });
      const mainEmail = (env.ADMIN_EMAIL || '').trim().toLowerCase();
      if (!b.owner && mainEmail && (target?.email || '').trim().toLowerCase() === mainEmail) {
        return json({ error: 'The main manager email (ADMIN_EMAIL) is always an owner.' }, { status: 400 });
      }
      if (!b.owner && id === actx.userId) return json({ error: "You can't remove your own owner rights. Ask another owner." }, { status: 400 });
      await ensureTeams(env);
      await authDb(env).prepare('UPDATE admin_users SET is_owner = ? WHERE id = ?').bind(b.owner ? 1 : 0, id).run();
      await audit(tenv, 'owner_change', null, `${id} ${b.owner ? 'is now an owner' : 'is no longer an owner'}`);
      if (b.role === undefined && !accountWide) return json({ ok: true });
    }
    // Two teams: switching an account off, or setting its password, affects every team
    // it is in, so only a manager of all of those teams (or an owner) may do it.
    // Otherwise the manager can take the person out of their own team.
    if (multi && accountWide && !actx.owner) {
      for (const m of await membershipsOf(env, id)) {
        if (!actx.userId || (await roleIn(env, actx.userId, m.team)) !== 'manager') {
          return json({ error: `This person is also in ${TEAM_NAMES[m.team]}, where you are not a manager. Remove them from this team instead, or ask a manager of ${TEAM_NAMES[m.team]}.` }, { status: 403 });
        }
      }
    }
    const sets: string[] = [];
    const binds: unknown[] = [];
    const newRole: TeamRole | null = isTeamRole(b.role) ? b.role : null;
    if (newRole && !multi) { sets.push('role = ?'); binds.push(newRole === 'manager' ? 'manager' : 'member'); }
    if (typeof b.active === 'boolean') { sets.push('active = ?'); binds.push(b.active ? 1 : 0); }
    if (typeof b.password === 'string' && b.password) {
      if (b.password.length < 10 || b.password.length > 256) return json({ error: 'Password must be 10 to 256 characters.' }, { status: 400 });
      const { salt, hash } = await hashPassword(b.password);
      // A new password switches the account to password sign-in (unlinks Google).
      await ensureSigninSchema(env);
      sets.push('pass_salt = ?', 'pass_hash = ?', 'google_sub = NULL'); binds.push(salt, hash);
    }
    if (!sets.length && !(newRole && multi)) return json({ error: 'Nothing to update.' }, { status: 400 });
    // Two teams: the role is this team's role only.
    if (newRole && multi) await setMembership(env, id, team, newRole);
    if (sets.length) {
      binds.push(id);
      await authDb(env).prepare(`UPDATE admin_users SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
    }
    // A new password or deactivation signs the account out everywhere. (Role changes
    // apply on the next request anyway, because the session reads the current role.)
    if (b.password || b.active === false) await revokeUserSessions(env, id);
    // The shared panel account: disabling it or giving it its own password retires the
    // panel password in force now; enabling it again lifts that.
    if (isPanelConfigRow(env, target)) {
      if (b.password || b.active === false) await retirePanelCredential(env, true);
      else if (b.active === true) await retirePanelCredential(env, false);
    }
    // A manager setting a new password also lifts any sign-in pause on the account
    // (a config login's pauses are counted under its email).
    if (b.password) {
      await unlockAdminAccount(env, `u:${id}`).catch(() => {});
      const cfgEmail = configEmailOf(env, target);
      if (cfgEmail) await unlockAdminAccount(env, `e:${cfgEmail}`).catch(() => {});
    }
    await audit(tenv, 'member_update', null, id);
    return json({ ok: true });
  }

  // From here on every route is about the team's own test: its database and bucket.
  env = tenv;
  // Indexes + rotation tables (runs once per Worker instance, then is a no-op).
  await ensurePerfSchema(env);
  await ensureManagerEditCols(env); // manual marks + revoke status (once per instance)

  // Live interviews (Support): hiring roles, the case bank, the AI prompts and the candidates. See admin-live*.ts.
  // Live coding pads (Support live interviews). See lib/pad.ts.
  const padRes = await handlePadAdmin(request, env, path, { role: actx.role, teamRole: actx.teamRole, userId: actx.userId, name: () => adminWho(mainEnv, request) }, audit);
  if (padRes) return padRes;
  const liveRes = await handleLiveAdminRoute(request, env, mainEnv, path, actx, audit);
  if (liveRes) return liveRes;

  // Photo check: the switch (manager), and a candidate's photos (staff). See lib/photos.ts.
  if (path === '/api/admin/photo-check') {
    if (request.method === 'GET') return json({ on: await photoCheckOn(env) });
    if (request.method === 'PUT') {
      if (role !== 'manager') return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
      const b = await request.json<{ on?: unknown }>().catch(() => ({} as { on?: unknown }));
      if (typeof b.on !== 'boolean') return json({ error: 'Say whether to turn the photo check on or off.' }, { status: 400 });
      await setPhotoCheck(env, b.on);
      await audit(env, 'photo_check', null, b.on ? 'Photo check on: candidates are asked for camera photos during the test' : 'Photo check off');
      return json({ ok: true, on: b.on });
    }
  }
  const photoRes = await handleAdminPhotoRoute(request, env, path);
  if (photoRes) return photoRes;
  const videoRes = await handleAdminVideoRoute(request, env, path, role, audit); // video clips (S3 only): lib/videos.ts
  if (videoRes) return videoRes;
  // Where files are kept (D1, or Amazon S3) and moving older files to S3. See lib/files.ts.
  if (path === '/api/admin/storage' && request.method === 'GET') {
    const s3 = fileStore(env);
    const u = await fileUsage(env);
    return json({ store: s3 ? 's3' : 'd1', bucket: s3 ? s3.bucket : null, inD1: u });
  }
  if (path === '/api/admin/storage/move' && request.method === 'POST') {
    if (role !== 'manager') return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
    if (!fileStore(env)) return json({ error: 'Files are not set to go to S3 (docs/STORAGE.md).' }, { status: 409 });
    try {
      const r = await moveFilesToS3(env, 5);
      if (r.moved) await audit(env, 'files_moved_to_s3', null, `${r.moved} file(s) moved; ${r.left} left in D1`);
      return json({ ok: true, ...r });
    } catch (err) { return json({ error: `Could not move files: ${err instanceof Error ? err.message : String(err)}` }, { status: 502 }); }
  }

  // Question insights and results by college (both teams, every staff role). See admin-insights.ts.
  const insightsRes = await handleInsightsRoute(request, env, path);
  if (insightsRes) return insightsRes;

  // Similar answers: the answers, for the staff member's browser to compare. See admin-similar.ts.
  const similarRes = await handleSimilarRoute(request, env, path);
  if (similarRes) return similarRes;

  // Paper rules (Support): constraints on each candidate's Part 1 inside Assessment length. See lib/paper-rules.ts.
  if (path === '/api/admin/paper-rules' && !isDocs(env)) {
    await ensureTagsCol(env);
    await ensureFeatureCols(env);
    if (request.method === 'PUT') {
      if (role !== 'manager') return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
      const b = await request.json<{ rules?: unknown }>().catch(() => ({} as { rules?: unknown }));
      const v = validateRules(b.rules ?? [], await getSupportCounts(env));
      if (!v.ok) return json({ error: v.error }, { status: 400 });
      await savePaperRules(env, v.rules);
      await audit(env, 'paper_rules', null, v.rules.length ? v.rules.map((r) => `${r.count} ${r.category}${r.difficulty ? ` ${r.difficulty}` : ''}${r.tag ? ` #${r.tag}` : ''}`).join('; ') : 'cleared');
    } else if (request.method !== 'GET') return json({ error: 'Method not allowed' }, { status: 405 });
    const [rules, counts] = await Promise.all([getPaperRules(env), getSupportCounts(env)]);
    const qs = (await env.DB.prepare(
      "SELECT category, difficulty, tags FROM question_bank WHERE active = 1 AND deleted_at IS NULL AND COALESCE(part, 1) = 1 AND category IN ('sql','python','dsa','scenario','mcq')"
    ).all<{ category: string; difficulty: string | null; tags: string | null }>()).results ?? [];
    const tagCount = new Map<string, number>();
    for (const q of qs) for (const t of String(q.tags || '').split(',').filter(Boolean)) tagCount.set(t, (tagCount.get(t) || 0) + 1);
    return json({
      rules, counts, categories: RULE_CATEGORIES,
      available: rules.map((r) => qs.filter((q) => q.category === r.category && ruleMatches(r, q)).length),
      tags: [...tagCount.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([tag, n]) => ({ tag, n })),
    });
  }

  // Test room: who is in the test now, and more time (both teams). See admin-proctor.ts.
  const proctorRes = await handleProctorRoute(request, env, path, role, audit);
  if (proctorRes) return proctorRes;

  // Two-step sign-in: your own setup, the managers' rule, and turning it off for someone. See lib/twostep.ts.
  const twoStepRes = await handleTwoStepAdmin(request, mainEnv, path, actx, () => adminWho(mainEnv, request), (a, d) => audit(env, a, null, d));
  // Single sign-on with the company's own provider (owners; lib/sso.ts).
  const ssoRes = await handleSsoSettings(request, mainEnv, path, actx.owner, (a, d) => audit(env, a, null, d));
  if (ssoRes) return ssoRes;
  if (twoStepRes) return twoStepRes;

  // API keys and webhooks (both teams, managers). See lib/webhooks.ts.
  // Site check (managers): settings at a glance, and live AI and code-server tests. See lib/site-check.ts.
  const siteRes = await handleSiteCheck(request, env, mainEnv, path, role);
  if (siteRes) return siteRes;

  // AI question drafts (Support, managers): reviewed before they reach the bank. See lib/question-drafts.ts.
  const draftsRes = await handleQuestionDrafts(request, env, path, role, () => adminWho(mainEnv, request),
    (body) => handleAdminRoute(new Request(new URL('/api/admin/questions', request.url), {
      method: 'POST', headers: { Cookie: request.headers.get('Cookie') || '', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }), mainEnv, _ctx, '/api/admin/questions'), audit);
  if (draftsRes) return draftsRes;

  const integrationsRes = await handleIntegrationsAdmin(request, env, path, role, () => adminWho(mainEnv, request), audit);
  if (integrationsRes) return integrationsRes;

  // Typing replay of one answer (Support, staff). See lib/replay.ts.
  const replayRes = await handleReplayAdmin(request, env, path);
  if (replayRes) return replayRes;

  // Candidates' ratings of the test (both teams, every staff role). See lib/rating.ts.
  const ratingsRes = await handleRatingsAdmin(request, env, path);
  if (ratingsRes) return ratingsRes;

  // Feedback for candidates after results (both teams). See lib/feedback.ts.
  const feedbackRes = await handleFeedbackAdmin(request, env, path, role, () => adminWho(mainEnv, request), audit);
  if (feedbackRes) return feedbackRes;

  // Interview slots and booking links (both teams). See lib/booking.ts.
  const slotsRes = await handleSlotsAdmin(request, env, path, role, () => adminWho(mainEnv, request), audit);
  if (slotsRes) return slotsRes;

  // Auto-check on hidden tests: answers to check, and the results (run in the browser). See admin-codecheck.ts.
  const codeCheckRes = await handleCodeCheckRoute(request, env, path, () => adminWho(mainEnv, request));
  if (codeCheckRes) return codeCheckRes;

  // Hiring stages after the test: Interview, Offer, Hired… (both teams, every staff role). See lib/pipeline.ts.
  const pipelineRes = await handlePipelineRoute(request, env, path, () => adminWho(mainEnv, request), audit);
  if (pipelineRes) return pipelineRes;

  // Bulk Shortlist / Reject / Move stage on many candidates (both teams). See admin-bulk.ts.
  const bulkRes = await handleBulkRoute(request, env, path, () => adminWho(mainEnv, request), audit);
  if (bulkRes) return bulkRes;
  const funnelRes = await handleFunnelRoute(request, env, path);
  if (funnelRes) return funnelRes;
  // A company workspace's own AI key, email sender and logo (company hosts only, manager).
  const wsRes = await handleWorkspaceSettingsRoute(request, mainEnv, path, role, audit); // the company's main database, whichever team is open
  if (wsRes) return wsRes;

  // Handoff to the interview tool (ScreenAI): send (manager), see the result (staff). See lib/interview-tool.ts.
  const toolRes = await handleInterviewToolAdmin(request, env, path, role, () => adminWho(mainEnv, request), audit);
  if (toolRes) return toolRes;

  // Emails to campus candidates: invite, reminder, result (both teams, manager only). See admin-mail.ts.
  if (path.startsWith('/api/admin/candidate-mail')) {
    return (await handleCandidateMailRoute(request, env, path, role, await adminWho(mainEnv, request), audit))!;
  }

  // Open / close the test (both sites, manager only). Closed = nobody NEW can start;
  // candidates already in the test carry on. Writers starts closed, support open.
  if (path === '/api/admin/start-open' && request.method === 'POST') {
    if (role !== 'manager') return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
    const b = await request.json<{ open?: unknown }>().catch(() => ({} as { open?: unknown }));
    if (typeof b.open !== 'boolean') return json({ error: 'Send open: true or false.' }, { status: 400 });
    await ensureCollegeSchema(env); // guarantees the settings table exists
    // Opening or closing by hand replaces any schedule (lib/schedule.ts).
    await env.DB.batch([
      env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind(openSetting(env).key, b.open ? '1' : '0'),
      env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(windowKey(openSetting(env).key)),
    ]);
    await audit(env, b.open ? 'test_opened' : 'test_closed', null, b.open ? 'Candidates can start the test' : 'Starting the test is closed');
    return json({ ok: true, startOpen: b.open });
  }

  // Assessment settings (both sites, manager only): the feature switches that give
  // both sites the same features. See src/lib/features.ts.
  if (path === '/api/admin/features' && request.method === 'POST') {
    if (role !== 'manager') return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
    const b = await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'Send the settings as a JSON object.' }, { status: 400 });
    await ensureCollegeSchema(env); // guarantees the settings table exists
    await ensureFeatureCols(env);
    const before = await getFeatures(env);
    // Part 2 must be able to give every candidate their "every candidate" questions.
    if (!isDocs(env)) {
      const p2q = b.part2Questions !== undefined ? Number(b.part2Questions) : before.part2Questions;
      const pool2 = await supportPart2Pool(env);
      if (Number.isInteger(p2q) && pool2.required > p2q) {
        return json({ error: `Part 2 has ${pool2.required} questions every candidate must get, so it needs at least ${pool2.required} questions.` }, { status: 400 });
      }
    }
    const err = await saveFeatures(env, b);
    if (err) return json({ error: err }, { status: 400 });
    const after = await getFeatures(env);
    const changed = (Object.keys(after) as (keyof Features)[]).filter((k) => after[k] !== before[k]).map((k) => `${k}: ${before[k]} → ${after[k]}`);
    await audit(env, 'edit_features', null, changed.join(' · ') || 'no change');
    return json({ ok: true, features: after, ...(isDocs(env) ? {} : { part2Pool: await supportPart2Pool(env) }) });
  }

  // Writers site (TEAM = "docs"): the routes that differ for its two-part writing
  // test are handled in admin-docs.ts; everything else below is shared.
  if (isDocs(env)) {
    // Same manager-only rule as below, applied before any writers route runs.
    if (isManagerOnlyRoute(path, request.method) && role !== 'manager') {
      return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
    }
    const docsRes = await handleDocsAdminRoute(request, env, path, role);
    if (docsRes) return docsRes;
  }

  // Who am I + college list — used by the frontend to tailor the UI (both roles).
  if (path === '/api/admin/config' && request.method === 'GET') {
    if (isDocs(env)) {
      return json({ role, colleges: await getColleges(env), signinPauses: await activePauses(env), startOpen: await testIsOpen(env), testWindow: await testWindow(env), features: await getFeatures(env), featureLimits: FEATURE_LIMITS, signin: signinInfo(env), platform: platformAllowed(mainEnv, await platformOwner()), ...(await teamInfo(actx)), ...(await docsAdminConfig(env)) });
    }
    const brand = await workspaceBrand(env);
    return json({
      role,
      ...(brand ? { workspace: brand } : {}),
      signinPauses: await activePauses(env),
      startOpen: await testIsOpen(env),
      testWindow: await testWindow(env),
      colleges: await getColleges(env),
      questionCategories: await questionCategories(env),
      assessmentMinutes: await getAssessmentMinutes(env),
      questionCounts: await getSupportCounts(env),
      pool: await supportPoolCounts(env),
      features: await getFeatures(env),
      featureLimits: FEATURE_LIMITS,
      part2Pool: await supportPart2Pool(env),
      signin: signinInfo(env),
      platform: platformAllowed(mainEnv, await platformOwner()),
      ...(await teamInfo(actx)),
    });
  }

  // Assessment length — customizable by the manager (default 60 min). Takes effect
  // for every candidate who STARTS after this is saved; attempts already in progress
  // keep the time they were given. (Setup action — manager only.)
  if (path === '/api/admin/assessment-duration' && request.method === 'POST') {
    if (role !== 'manager') return json({ error: 'Manager access required.' }, { status: 403 });
    const b = await request.json<{ minutes?: unknown }>().catch(() => ({} as any));
    const n = Math.round(Number(b.minutes));
    if (!Number.isFinite(n) || n < 5 || n > 240) {
      return json({ error: 'Enter a duration between 5 and 240 minutes.' }, { status: 400 });
    }
    await ensureCollegeSchema(env); // guarantees the settings table exists
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('assessment_minutes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(String(n))
      .run();
    await audit(env, 'edit_duration', null, `${n} min`);
    return json({ ok: true, assessmentMinutes: await getAssessmentMinutes(env) });
  }

  // Support: questions per candidate for each type (SQL / Python / DSA / Scenario),
  // optionally with the total minutes in the same save. Same rule as the writers
  // site: applies to candidates who start after it is saved. (Manager only.)
  if (path === '/api/admin/assessment-length' && request.method === 'POST') {
    if (role !== 'manager') return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
    const b = await request.json<{ counts?: Record<string, unknown>; minutes?: unknown }>().catch(() => ({} as any));
    const counts = {} as SupportCounts;
    const current = await getSupportCounts(env); // a type left out keeps its value (e.g. MCQ from an older page)
    for (const c of SUPPORT_CATEGORIES) {
      const n = b.counts?.[c] === undefined ? current[c] : Number(b.counts?.[c]);
      if (!Number.isInteger(n) || n < 0 || n > SUPPORT_LIMITS.maxPerCategory) {
        return json({ error: `${c.toUpperCase()}: enter a whole number of questions from 0 to ${SUPPORT_LIMITS.maxPerCategory}.` }, { status: 400 });
      }
      counts[c] = n;
    }
    const total = totalQuestions(counts);
    if (total < 1 || total > SUPPORT_LIMITS.maxTotal) return json({ error: `Each candidate needs between 1 and ${SUPPORT_LIMITS.maxTotal} questions in total.` }, { status: 400 });
    const pool = await supportPoolCounts(env);
    for (const c of SUPPORT_CATEGORIES) {
      if (pool.required[c] > counts[c]) {
        return json({ error: `${c.toUpperCase()} has ${pool.required[c]} questions every candidate must get, but each candidate gets only ${counts[c]}. Raise it to at least ${pool.required[c]} or untick some.` }, { status: 400 });
      }
    }
    let minutes: number | null = null;
    if (b.minutes != null && b.minutes !== '') {
      const m = Math.round(Number(b.minutes));
      if (!Number.isFinite(m) || m < 5 || m > 240) return json({ error: 'Enter a duration between 5 and 240 minutes.' }, { status: 400 });
      minutes = m;
    }
    await ensureCollegeSchema(env); // guarantees the settings table exists
    { // Paper rules must still fit inside the new counts.
      const fit = validateRules(await getPaperRules(env), counts);
      if (!fit.ok) return json({ error: fit.error.replace('Lower the rules or raise the count.', 'Change the paper rules first, or keep the count.') }, { status: 400 });
    }
    await saveSupportCounts(env, counts);
    if (minutes != null) {
      await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('assessment_minutes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(minutes)).run();
    }
    await audit(env, 'edit_length', null, `${SUPPORT_CATEGORIES.map((c) => `${c.toUpperCase()} ${counts[c]}`).join(', ')}${minutes != null ? ` · ${minutes} min` : ''}`);
    return json({ ok: true, counts: await getSupportCounts(env), pool: await supportPoolCounts(env), assessmentMinutes: await getAssessmentMinutes(env) });
  }

  // Integrity flags for the manager portal: duplicate logins, multiple logins, and
  // leaving the test (tab switch / full-screen exit). Read-only; any admin can view.
  if (path === '/api/admin/flags' && request.method === 'GET') {
    // One grouped pass over just the duplicate-login audit rows (index
    // idx_audit_action_cand), instead of a per-candidate subquery that scanned the
    // ENTIRE audit table once for every candidate (candidates x audit rows per
    // refresh — the main cause of the drive-day read spike). Only candidates with
    // something to flag are returned.
    const rows = await env.DB.prepare(
      `SELECT c.id AS id, c.name AS name, c.email AS email, c.college AS college,
              COALESCE(a.login_count, 0) AS login_count,
              COALESCE(a.part1_tab_switch_count, 0) AS tab_switches,
              COALESCE(d.n, 0) AS dup_blocks
       FROM candidates c
       LEFT JOIN attempts a ON a.candidate_id = c.id
       LEFT JOIN (SELECT candidate_id, COUNT(*) AS n FROM admin_audit
                  WHERE action = 'duplicate_login_blocked' GROUP BY candidate_id) d ON d.candidate_id = c.id
       WHERE COALESCE(a.login_count, 0) > ? OR COALESCE(a.part1_tab_switch_count, 0) > 0 OR COALESCE(d.n, 0) > 0`
    ).bind(isDocs(env) ? 2 : 1).all<{ id: string; name: string | null; email: string; college: string | null; login_count: number; tab_switches: number; dup_blocks: number }>();
    const rank: Record<string, number> = { high: 2, medium: 1 };
    const docsSite = isDocs(env);
    type Item = { type: string; severity: 'high' | 'medium'; label: string; detail: string };
    const flags: { candidateId: string; name: string | null; email: string; college: string | null; severity: 'high' | 'medium'; items: Item[] }[] = [];
    for (const r of rows.results ?? []) {
      const items: Item[] = [];
      if (r.dup_blocks > 0) items.push({ type: 'duplicate_login', severity: 'high', label: 'Duplicate login blocked', detail: `${r.dup_blocks} blocked login attempt(s) after the test had started — possible second person on the same email.` });
      // The writers site allows one extra sign-in between Part 1 and Part 2, so it
      // only flags sign-ins beyond that.
      const allowedLogins = docsSite ? 2 : 1;
      if (r.login_count > allowedLogins) items.push({ type: 'multiple_logins', severity: r.login_count >= allowedLogins + 2 ? 'high' : 'medium', label: 'Multiple logins', detail: `${r.login_count} sign-ins recorded on this account${docsSite ? ' (one extra sign-in between the parts is normal)' : ''}.` });
      if (r.tab_switches > 0) items.push({ type: 'left_test', severity: r.tab_switches >= 3 ? 'high' : 'medium', label: 'Left the test', detail: `Left full-screen / switched tab ${r.tab_switches} time(s)${docsSite ? ' in Part 1' : ''}. Each time, the candidate had 10 seconds to return before the test was submitted.` });
      if (!items.length) continue;
      const severity: 'high' | 'medium' = items.some((i) => i.severity === 'high') ? 'high' : 'medium';
      flags.push({ candidateId: r.id, name: r.name, email: r.email, college: r.college, severity, items });
    }
    flags.sort((a, b) => (rank[b.severity] - rank[a.severity]) || (b.items.length - a.items.length));
    return json({ flags, count: flags.length });
  }

  // Rename / add / remove colleges (manager only). Renames cascade to the
  // college stored on each candidate so existing groupings stay correct.
  if (path === '/api/admin/colleges' && request.method === 'POST') {
    if (role !== 'manager') return json({ error: 'Manager access required.' }, { status: 403 });
    await ensureCollegeSchema(env);
    const b = await request.json<{ colleges?: unknown; renames?: { from?: string; to?: string }[] }>().catch(() => ({} as any));
    const raw: unknown[] = Array.isArray(b.colleges) ? b.colleges : [];
    const names: string[] = raw.map((s) => String(s ?? '').trim()).filter(Boolean);
    // An empty list is allowed — colleges are OPTIONAL. Removing them all is fine;
    // resumes then upload as "Unassigned". (No "at least one college" requirement.)
    if (names.length > 20) return json({ error: 'At most 20 colleges.' }, { status: 400 });
    if (names.some((n) => n.length > 80)) return json({ error: 'College names must be under 80 characters.' }, { status: 400 });
    const lower = names.map((n) => n.toLowerCase());
    if (new Set(lower).size !== lower.length) return json({ error: 'College names must be unique.' }, { status: 400 });
    // Apply renames to candidates first (from → to), skipping no-op/unknown.
    // All renames apply in ONE statement against the old values, so swapping two
    // names (A→B and B→A) swaps the groups instead of merging them.
    const renames = (Array.isArray(b.renames) ? b.renames : [])
      .map((r: { from?: unknown; to?: unknown }) => ({ from: String(r?.from ?? '').trim(), to: String(r?.to ?? '').trim() }))
      .filter((r: { from: string; to: string }) => r.from && r.to && r.from !== r.to && names.includes(r.to))
      .slice(0, 20);
    const seenFrom = new Set<string>();
    const uniqueRenames = renames.filter((r: { from: string }) => (seenFrom.has(r.from) ? false : (seenFrom.add(r.from), true)));
    if (uniqueRenames.length) {
      await env.DB.prepare(
        `UPDATE candidates SET college = CASE college ${uniqueRenames.map(() => 'WHEN ? THEN ?').join(' ')} END
          WHERE college IN (${uniqueRenames.map(() => '?').join(',')})`
      ).bind(...uniqueRenames.flatMap((r: { from: string; to: string }) => [r.from, r.to]), ...uniqueRenames.map((r: { from: string }) => r.from)).run();
    }
    // Cascade REMOVED colleges: any candidate whose college is no longer in the
    // valid list (a college that was deleted, not renamed) becomes Unassigned, so
    // the removed college disappears from the candidate list and the filters too —
    // no orphaned college values left behind. With an empty list, unassign everyone.
    const cleared = names.length
      ? await env.DB.prepare(
          `UPDATE candidates SET college = NULL WHERE college IS NOT NULL AND college NOT IN (${names.map(() => '?').join(',')})`
        ).bind(...names).run()
      : await env.DB.prepare('UPDATE candidates SET college = NULL WHERE college IS NOT NULL').run();
    const unassigned = (cleared as { meta?: { changes?: number } }).meta?.changes ?? 0;
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('colleges', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify(names))
      .run();
    await audit(env, 'edit_colleges', null, names.join(', ').slice(0, 200) + (unassigned ? ` (unassigned ${unassigned})` : ''));
    return json({ ok: true, colleges: names, unassigned });
  }

  // ---- Role gate: setup/config/destructive actions are manager-only. ----
  const managerOnly = isManagerOnlyRoute(path, request.method);
  if (managerOnly && role !== 'manager') {
    return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
  }

  // ---- Resume upload ----
  if (path === '/api/admin/resumes/upload' && request.method === 'POST') {
    await ensureCollegeSchema(env);
    const form = await request.formData();
    const files = form.getAll('files') as unknown as File[];
    if (!files.length) return json({ error: 'No files uploaded' }, { status: 400 });
    // Each file is one database write (src/lib/files.ts): 20 per request keeps an upload
    // well inside the Workers Free limit of 50 database calls per request.
    const maxFiles = Number(env.MAX_UPLOAD_FILES) || 20;
    if (files.length > maxFiles) return json({ error: `Upload at most ${maxFiles} resumes at a time` }, { status: 400 });
    // Optional college for this batch — must be one of the configured colleges.
    const collegeRaw = ((form.get('college') as string) || '').trim();
    const college = (await getColleges(env)).includes(collegeRaw) ? collegeRaw : null;

    const created: { id: string; filename: string }[] = [];
    const skipped: { filename: string; reason: string }[] = [];
    // Separate the PDFs from the rejects up front so a single bad file never drops
    // the rest of the batch.
    // A real PDF: the right name or type AND the "%PDF-" signature in its first bytes,
    // and at most 5 MB (it is stored in the database, see src/lib/files.ts).
    const pdfs: File[] = [];
    for (const f of files) {
      const named = f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
      const head = named ? new Uint8Array(await f.slice(0, 5).arrayBuffer()) : new Uint8Array();
      const magic = head.length === 5 && String.fromCharCode(...head) === '%PDF-';
      if (!named || !magic) skipped.push({ filename: f.name || '(unnamed)', reason: 'not a PDF' });
      else if (f.size > MAX_RESUME_BYTES) skipped.push({ filename: f.name, reason: 'larger than 5 MB' });
      else pdfs.push(f);
    }
    // A company workspace: its monthly candidate allowance (lib/workspace-limits.ts).
    const room = await candidateRoom(env);
    if (pdfs.length > room) {
      for (const f of pdfs.splice(room)) skipped.push({ filename: f.name, reason: "over this workspace's monthly candidate limit" });
    }

    // Store the files CONCURRENTLY (bounded) instead of one-after-another —
    // the per-file round-trip is the cost, so overlapping them cuts a 100-file
    // upload from ~100 sequential puts to a handful of parallel waves.
    const uploadConc = Number(env.RESUME_UPLOAD_CONCURRENCY) || 15;
    const prepared = await mapPool(pdfs, uploadConc, async (file) => {
      try {
        const id = newId('cand');
        const r2Key = `resumes/${id}.pdf`;
        await putFile(env, r2Key, await file.arrayBuffer());
        return { id, r2Key, filename: file.name, ok: true as const };
      } catch (err) {
        return { filename: file.name || '(unnamed)', ok: false as const, reason: err instanceof Error ? err.message : String(err) };
      }
    });

    // One batched INSERT for every file that uploaded cleanly (single round-trip)
    // rather than an INSERT per candidate.
    const good = prepared.filter((p): p is { id: string; r2Key: string; filename: string; ok: true } => p.ok);
    for (const p of prepared) if (!p.ok) skipped.push({ filename: p.filename, reason: p.reason });
    if (good.length) {
      const stmt = env.DB.prepare(
        'INSERT INTO candidates (id, email, resume_r2_key, resume_filename, status, college) VALUES (?, ?, ?, ?, ?, ?)'
      );
      // A company workspace counts each new candidate for its monthly allowance and bill (lib/billing.ts).
      const counted = limitsOf(env);
      if (counted) await ensureUsage(env);
      try {
        await env.DB.batch([
          ...good.map((p) => stmt.bind(p.id, `pending+${p.id}@unresolved.local`, p.r2Key, p.filename, 'uploaded', college)),
          ...(counted ? [countNewCandidates(env, good.length)] : []),
        ]);
      } catch (err) {
        // No rows were saved, so remove the files just stored (nothing else would find them).
        await deleteFiles(env, good.map((p) => p.r2Key)).catch(() => {});
        throw err;
      }
      for (const p of good) created.push({ id: p.id, filename: p.filename });
    }
    return json({ ok: true, uploaded: created, skipped });
  }

  if (path === '/api/admin/resumes/process' && request.method === 'POST') {
    // Several parse requests may run at once (the admin page sends a few in parallel,
    // and two admins may press Parse together). Each request first CLAIMS a disjoint
    // set of waiting resumes in one UPDATE (SQLite serialises writes, so two claims
    // never pick the same row), then parses only what it claimed. A claim left by a
    // request that died part-way is taken over after 10 minutes (longer than any
    // batch takes, even with OpenAI retries). The final save only lands if this
    // request still holds the claim, so a slow request can't overwrite a takeover.
    // A resume that has been claimed 3 times without finishing (a PDF that crashes
    // the reader, say) is marked failed instead of being retried forever.
    await ensureParseClaimCols(env);
    const token = newId('parse');
    await env.DB.prepare(
      `UPDATE candidates SET parse_claim = ?, parse_claimed_at = datetime('now'), parse_attempts = parse_attempts + 1
        WHERE id IN (SELECT id FROM candidates
                      WHERE status = 'uploaded'
                        AND (parse_claim IS NULL OR parse_claimed_at IS NULL OR parse_claimed_at < datetime('now', '-10 minutes'))
                      LIMIT ?)`
    ).bind(token, Number(env.RESUME_PROCESS_BATCH) || PROCESS_BATCH_LIMIT).run();
    const rows = await env.DB.prepare("SELECT * FROM candidates WHERE parse_claim = ? AND status = 'uploaded'").bind(token).all<Candidate & { parse_attempts: number }>();
    const claimedRows = rows.results ?? [];
    const gaveUp = claimedRows.filter((c) => Number(c.parse_attempts) > 3);
    if (gaveUp.length) {
      await env.DB.batch(gaveUp.map((c) => env.DB.prepare("UPDATE candidates SET status = 'parse_failed', parse_claim = NULL WHERE id = ? AND parse_claim = ?").bind(c.id, token)));
    }
    const batch = claimedRows.filter((c) => Number(c.parse_attempts) <= 3);

    // Parse resumes CONCURRENTLY (bounded). Each resume is a slow PDF-extract +
    // OpenAI round-trip; doing 20 one-after-another is what made a batch take over
    // a minute. Overlapping ~6 at a time cuts that to roughly batch/concurrency.
    // In-batch email claims stay race-free because JS runs single-threaded: the
    // check-and-add on this Set happens synchronously between awaits.
    const conc = Number(env.RESUME_PARSE_CONCURRENCY) || 10;
    const claimedEmails = new Set<string>();

    const results = await mapPool(batch, conc, async (candidate) => {
      let parsed: ParsedResume | null = null;
      let text = '';
      try {
        const file = await getFile(env, candidate.resume_r2_key);
        if (!file) throw new Error('resume file missing in storage');
        text = await extractResumeText(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer);
        parsed = await parseResume(env, text);

        // Only trust an email that literally appears in the resume (visible text or
        // a mailto: link). If the AI returns an address that isn't there — e.g. it
        // invented "johndoe@example.com" for a PDF it couldn't read — use a real
        // address from the resume instead, or fail so an admin can fix it.
        const found = emailsInText(text);
        const aiEmail = (parsed.email || '').trim().toLowerCase();
        const email = aiEmail && found.includes(aiEmail) ? aiEmail : (found[0] ?? '');
        if (!email) throw new Error('could not find an email address on this resume — use "Fix email" to add it');

        // Two resumes in the SAME batch resolving to one email would otherwise race
        // past the DB check — claim the email atomically here.
        if (claimedEmails.has(email)) throw new Error(`parsed email ${email} appears on more than one resume in this batch — check for a duplicate`);
        const emailTaken = await env.DB.prepare('SELECT id FROM candidates WHERE email = ? AND id != ?')
          .bind(email, candidate.id)
          .first();
        if (emailTaken) throw new Error(`parsed email ${email} is already used by another candidate — check for a duplicate resume`);
        claimedEmails.add(email);

        // Single-part fixed-bank assessment — no per-resume question generation.
        // We parse identity (name + email) + skills, then mark ready. 'part2_ready'
        // is kept as the internal "ready to start" status so the rest of the
        // pipeline (login, assignment) is unchanged.
        try {
          const saved = await env.DB.prepare(
            `UPDATE candidates SET email = ?, name = ?, skills = ?, projects = ?, parsed_at = ?, status = 'part2_ready', parse_claim = NULL WHERE id = ? AND parse_claim = ?`
          )
            .bind(email, nameFromResume(parsed.name, text), JSON.stringify(parsed.skills), JSON.stringify(parsed.projects), nowIso(), candidate.id, token)
            .run();
          // Another request took this resume over (this one ran past the 10 minutes).
          if (!saved.meta?.changes) return { id: candidate.id, filename: candidate.resume_filename, ok: false as const, skipped: true, error: 'taken over by another parse request' };
        } catch (e) {
          // Another request running at the same time took this email first (emails are UNIQUE).
          if (/UNIQUE/i.test(String(e))) throw new Error(`parsed email ${email} is already used by another candidate — check for a duplicate resume`);
          throw e;
        }
        return { id: candidate.id, filename: candidate.resume_filename, ok: true as const };
      } catch (err) {
        // Keep whatever identity we could read (name, skills) even when the email is
        // missing, so the admin sees WHO this is and can use "Fix email" — instead of
        // an anonymous "(unparsed)" row.
        const name = parsed ? nameFromResume(parsed.name, text) : null;
        await env.DB.prepare(
          "UPDATE candidates SET status = 'parse_failed', parse_claim = NULL, name = COALESCE(?, name), skills = COALESCE(?, skills), projects = COALESCE(?, projects) WHERE id = ? AND parse_claim = ?"
        )
          .bind(name, parsed ? JSON.stringify(parsed.skills ?? []) : null, parsed ? JSON.stringify(parsed.projects ?? []) : null, candidate.id, token)
          .run()
          .catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        // Never show raw database or storage errors in the admin table.
        const safe = /D1_|SQLITE|constraint/i.test(msg) ? 'could not save this resume — try Parse again' : msg;
        return { id: candidate.id, filename: candidate.resume_filename, ok: false as const, error: safe };
      }
    });

    // remainingToProcess: still waiting, including resumes another request is parsing
    // right now (inFlight), so the page keeps going until every one is done.
    const remaining = await env.DB.prepare(
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN parse_claim IS NOT NULL AND parse_claimed_at >= datetime('now', '-10 minutes') THEN 1 ELSE 0 END) AS inFlight
         FROM candidates WHERE status = 'uploaded'`
    ).first<{ n: number; inFlight: number | null }>();
    const failedReads = gaveUp.map((c) => ({ id: c.id, filename: c.resume_filename, ok: false as const, error: 'this resume could not be read after 3 tries — check the PDF opens, or use "Fix email" to enter the details' }));
    return json({ processed: [...failedReads, ...results], claimed: claimedRows.length, remainingToProcess: remaining?.n ?? 0, inFlight: remaining?.inFlight ?? 0 });
  }

  // Admin-only resume PDF stream (for the side panel viewer).
  const resumeMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/resume$/);
  if (resumeMatch && request.method === 'GET') {
    const c = (await env.DB.prepare('SELECT resume_r2_key, resume_filename FROM candidates WHERE id = ?').bind(resumeMatch[1]).first()) as
      | { resume_r2_key: string; resume_filename: string | null }
      | null;
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    const obj = await getFile(env, c.resume_r2_key);
    if (!obj) return json({ error: 'Resume file missing' }, { status: 404 });
    // Served as a PDF only: no content sniffing, never cached, framed only by the
    // admin page, and the (uploader-controlled) file name is sanitised for the header.
    const safeName = (c.resume_filename || 'resume.pdf').replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'resume.pdf';
    return new Response(obj, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${safeName}"`,
        'X-Content-Type-Options': 'nosniff',
        // Always a PDF (the upload checks the %PDF- signature and nosniff stops the
        // browser guessing otherwise), framed only by our own admin page. No CSP
        // "sandbox": Chrome refuses to show a PDF in a sandboxed document.
        'Content-Security-Policy': "frame-ancestors 'self'",
        'X-Frame-Options': 'SAMEORIGIN',
        'Cache-Control': 'no-store',
      },
    });
  }

  // ---- Question bank ----
  if (path === '/api/admin/questions' && request.method === 'GET') {
    await ensureQuestionHintCol(env);
    await ensureQuestionDeletedCol(env);
    await ensureQuestionCheckpointsCol(env);
    await ensureRequiredCol(env);
    await ensureFeatureCols(env); // part (1/2) and word_limit
    await ensureTestInputsCol(env);
    await ensureTagsCol(env);
    await ensureRunExamplesCol(env);
    await ensureIoCols(env); // program tests (lib/coderunner.ts)
    // ?deleted=1 returns the soft-deleted bin (for restore); otherwise only live rows.
    const qUrl = new URL(request.url);
    const wantDeleted = qUrl.searchParams.get('deleted') === '1';
    const where = wantDeleted ? 'WHERE deleted_at IS NOT NULL' : 'WHERE deleted_at IS NULL';
    const rows = await env.DB.prepare(`SELECT * FROM question_bank ${where} ORDER BY category, created_at`).all<QuestionBankRow>();
    // A lightweight count of the deleted bin so the UI can show "Show deleted (N)".
    const del = await env.DB.prepare('SELECT COUNT(*) AS n FROM question_bank WHERE deleted_at IS NOT NULL').first<{ n: number }>();
    return json({ questions: rows.results ?? [], deletedCount: del?.n ?? 0 });
  }

  // Part 3 question bank (debugging / break-fix). GET lists them (any admin);
  // POST /seed loads the built-in default bank (manager only, idempotent).
  if (path === '/api/admin/part3/questions' && request.method === 'GET') {
    await ensurePart3Schema(env);
    const rows = await env.DB.prepare(
      'SELECT id, kind, title, prompt, code_snippet, reference_answer, marks, difficulty, active FROM part3_questions ORDER BY kind, created_at'
    ).all();
    return json({ questions: rows.results ?? [] });
  }

  if (path === '/api/admin/part3/seed' && request.method === 'POST') {
    const inserted = await seedDefaultPart3(env);
    const total = await env.DB.prepare('SELECT COUNT(*) as n FROM part3_questions').first<{ n: number }>();
    await audit(env, 'part3_seed', null, `inserted ${inserted}`);
    return json({ ok: true, inserted, total: total?.n ?? 0 });
  }

  // Manual add: human types the question + reference answer; AI enriches (sample table + rubric).
  if (path === '/api/admin/questions' && request.method === 'POST') {
    const body = await request.json<{
      category: 'sql' | 'python' | 'dsa' | 'scenario';
      prompt: string;
      referenceAnswer?: string;
      marks?: number;
      difficulty?: string;
      enrich?: boolean;
      required?: boolean;
      part?: unknown;
      wordLimit?: unknown;
      options?: unknown;
      correct?: unknown;
      tags?: unknown;
    }>().catch(() => ({} as any));
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || typeof body.category !== 'string') return json({ error: 'category and prompt are required' }, { status: 400 });
    const tagsIn = cleanTags(body.tags);
    if (!tagsIn.ok) return json({ error: tagsIn.error }, { status: 400 });
    // Multiple choice: options and the right one, Part 1 only, no AI enrichment.
    let mcq: { options: string[]; correct: number } | null = null;
    if (body.category === MCQ) {
      if (isDocs(env)) return json({ error: 'Multiple-choice questions are on the Support test only.' }, { status: 400 });
      const v = validateMcq(body.options, body.correct);
      if (!v.ok) return json({ error: v.error }, { status: 400 });
      if (body.part != null && supportPartOf(body.part) === 2) return json({ error: 'Multiple-choice questions are for Part 1 (closed book) only.' }, { status: 400 });
      mcq = { options: v.options, correct: v.correct };
      body.enrich = false;
    }
    if (body.prompt.length > 20000 || (body.referenceAnswer != null && (typeof body.referenceAnswer !== 'string' || body.referenceAnswer.length > 20000))) {
      return json({ error: 'The question and reference answer must each be under 20,000 characters.' }, { status: 400 });
    }
    if (body.marks != null && marksValue(body.marks) == null) return json({ error: 'Marks must be a whole number from 1 to 100.' }, { status: 400 });
    if (body.difficulty != null && !DIFFICULTIES.has(String(body.difficulty))) return json({ error: 'Difficulty must be easy, medium or hard.' }, { status: 400 });
    if (!QUESTION_CATEGORIES.some((c) => c.value === body.category)) {
      return json({ error: `Unknown question type "${body.category}".` }, { status: 400 });
    }
    const marks = body.marks != null ? (marksValue(body.marks) as number) : defaultMarks(env, body.category);
    const qPart = supportPartOf(body.part);
    if (qPart == null) return json({ error: 'Part must be 1 (closed book) or 2 (open book).' }, { status: 400 });
    const wl = wordLimitValue(body.wordLimit);
    if (wl === undefined && body.wordLimit !== undefined) return json({ error: `Word limit must be a whole number from ${FEATURE_LIMITS.minWords} to ${FEATURE_LIMITS.maxWords}, or empty for the default.` }, { status: 400 });
    await ensureFeatureCols(env);
    if (body.required === true) {
      const tooMany = await pinnedLimitError(env, body.category, null, qPart);
      if (tooMany) return json({ error: tooMany }, { status: 409 });
    }
    const id = newId('q');

    await ensureQuestionHintCol(env);
    await ensureQuestionCheckpointsCol(env);
    let sampleData: string | null = null;
    let expectedOutput: string | null = null;
    let rubric: string | null = null;
    let hint: string | null = null;
    let checkpoints: string | null = null;
    let testInputs: string | null = null;
    let enrichError: string | null = null;
    if (body.enrich !== false) {
      try {
        const e = await enrichQuestion(env, body.category, body.prompt, body.referenceAnswer ?? null);
        sampleData = e.sample_data;
        expectedOutput = e.expected_output;
        rubric = e.rubric;
        hint = e.hint;
        checkpoints = e.checkpoints;
        testInputs = PYCHECK_CATEGORIES.has(body.category) ? testInputsFrom(e) : null;
      } catch (err) {
        enrichError = err instanceof Error ? err.message : String(err);
      }
    }

    await ensureRequiredCol(env);
    await ensureMcqCols(env);
    if (mcq) await ensureMcqAllowed(env);
    await env.DB.prepare(
      `INSERT INTO question_bank (id, category, prompt, reference_answer, sample_data, expected_output, rubric, hint, checkpoints, marks, difficulty, status, active, required, part, word_limit, options_json, correct_option)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?)`
    )
      .bind(id, body.category, body.prompt, body.referenceAnswer ?? null, sampleData, expectedOutput, rubric, hint, checkpoints, marks, body.difficulty ?? 'medium', body.required === true ? 1 : 0, qPart, wl ?? null,
        mcq ? JSON.stringify(mcq.options) : null, mcq ? mcq.correct : null)
      .run();
    if (testInputs != null) { await ensureTestInputsCol(env); await env.DB.prepare('UPDATE question_bank SET test_inputs = ? WHERE id = ?').bind(testInputs, id).run(); }
    if (tagsIn.value) { await ensureTagsCol(env); await env.DB.prepare('UPDATE question_bank SET tags = ? WHERE id = ?').bind(tagsIn.value, id).run(); }
    await audit(env, 'add_question', null, `${body.category.toUpperCase()}${qPart === 2 ? ' · Part 2' : ''} · ${body.prompt.slice(0, 120)}`);
    return json({ ok: true, id, enrichError });
  }

  // Re-run AI enrichment for a question (regenerate sample table + rubric).
  const enrichMatch = path.match(/^\/api\/admin\/questions\/([^/]+)\/enrich$/);
  if (enrichMatch && request.method === 'POST') {
    await ensureQuestionHintCol(env);
    await ensureQuestionCheckpointsCol(env);
    const q = (await env.DB.prepare('SELECT * FROM question_bank WHERE id = ?').bind(enrichMatch[1]).first()) as QuestionBankRow | null;
    if (!q) return json({ error: 'Not found' }, { status: 404 });
    if (q.category === MCQ) return json({ error: 'Multiple-choice questions are marked by their right option; there is nothing for AI to add.' }, { status: 400 });
    try {
      const e = await enrichQuestion(env, q.category as 'sql' | 'python' | 'dsa' | 'scenario', q.prompt, q.reference_answer);
      await env.DB.prepare('UPDATE question_bank SET sample_data = ?, expected_output = ?, rubric = ?, hint = ?, checkpoints = ? WHERE id = ?')
        .bind(e.sample_data, e.expected_output, e.rubric, e.hint, e.checkpoints, q.id)
        .run();
      if (PYCHECK_CATEGORIES.has(q.category)) {
        await ensureTestInputsCol(env);
        await env.DB.prepare('UPDATE question_bank SET test_inputs = ? WHERE id = ?').bind(testInputsFrom(e), q.id).run();
      }
      return json({ ok: true });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
    }
  }

  // Batch-enrich every question still missing enrichment (sample data / expected
  // output / rubric / hint, and checkpoints for DSA & Scenario). Used after a bulk
  // import or to backfill checkpoints — grades a few per call so the admin can loop
  // it without hitting time limits.
  if (path === '/api/admin/questions/enrich-all' && request.method === 'POST') {
    await ensureQuestionHintCol(env);
    await ensureQuestionDeletedCol(env);
    await ensureQuestionCheckpointsCol(env);
    await ensureTestInputsCol(env);
    const batchSize = Number(env.ANALYSIS_BATCH_SIZE) || 4;
    // A DSA/Scenario question with no checkpoints yet also counts as "needs enrichment",
    // so running Enrich-all backfills checkpoints onto the existing bank.
    const core = "(rubric IS NULL OR expected_output IS NULL OR sample_data IS NULL OR (category IN ('dsa','scenario') AND (checkpoints IS NULL OR checkpoints = '')))";
    // A Python question with no test inputs yet (for the Python check) also counts; for
    // those only the test inputs are written, so what candidates see doesn't change.
    // "None possible" is stored as '' so it isn't asked again.
    const needs = `(category <> 'mcq' AND (${core} OR (category = 'python' AND test_inputs IS NULL)))`;
    const rows = await env.DB.prepare(
      `SELECT * FROM question_bank WHERE deleted_at IS NULL AND ${needs} LIMIT ?`
    ).bind(batchSize).all<QuestionBankRow>();
    const batch = rows.results ?? [];
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const q of batch) {
      try {
        const e = await enrichQuestion(env, q.category as 'sql' | 'python' | 'dsa' | 'scenario', q.prompt, q.reference_answer);
        const r = q as QuestionBankRow & { test_inputs?: string | null; checkpoints?: string | null };
        const coreDone = r.rubric != null && r.expected_output != null && r.sample_data != null && !((r.category === 'dsa' || r.category === 'scenario') && !r.checkpoints);
        if (!coreDone) {
          await env.DB.prepare('UPDATE question_bank SET sample_data = ?, expected_output = ?, rubric = ?, hint = ?, checkpoints = ? WHERE id = ?')
            .bind(e.sample_data, e.expected_output, e.rubric, e.hint, e.checkpoints, q.id)
            .run();
        }
        if (PYCHECK_CATEGORIES.has(r.category) && r.test_inputs == null) await env.DB.prepare('UPDATE question_bank SET test_inputs = ? WHERE id = ?').bind(testInputsFrom(e), q.id).run();
        results.push({ id: q.id, ok: true });
      } catch (err) {
        results.push({ id: q.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    const remaining = await env.DB.prepare(
      `SELECT COUNT(*) as n FROM question_bank WHERE deleted_at IS NULL AND ${needs}`
    ).first<{ n: number }>();
    return json({ processed: results, remaining: remaining?.n ?? 0 });
  }

  // Edit a question's fields.
  const editMatch = path.match(/^\/api\/admin\/questions\/([^/]+)$/);
  if (editMatch && request.method === 'PUT') {
    const b = await request.json<Partial<{ prompt: string; reference_answer: string; sample_data: string; rubric: string; marks: number; difficulty: string; active: number; required: boolean; part: unknown; wordLimit: unknown; options: unknown; correct: unknown; test_inputs: unknown; run_examples: unknown; io_examples: unknown; io_tests: unknown; data_files: unknown; tags: unknown }>>().catch(() => ({} as any));
    const q = (await env.DB.prepare('SELECT * FROM question_bank WHERE id = ?').bind(editMatch[1]).first()) as QuestionBankRow | null;
    if (!q) return json({ error: 'Not found' }, { status: 404 });
    for (const k of ['prompt', 'reference_answer', 'sample_data', 'rubric'] as const) {
      if (b[k] != null && (typeof b[k] !== 'string' || (b[k] as string).length > 20000)) return json({ error: `${k} must be text under 20,000 characters.` }, { status: 400 });
    }
    if (b.marks != null && marksValue(b.marks) == null) return json({ error: 'Marks must be a whole number from 1 to 100.' }, { status: 400 });
    if (b.difficulty != null && !DIFFICULTIES.has(String(b.difficulty))) return json({ error: 'Difficulty must be easy, medium or hard.' }, { status: 400 });
    if (b.active != null && b.active !== 0 && b.active !== 1) return json({ error: 'active must be 0 or 1.' }, { status: 400 });
    if (b.required != null && typeof b.required !== 'boolean') return json({ error: 'required must be true or false.' }, { status: 400 });
    await ensureRequiredCol(env);
    await ensureFeatureCols(env);
    const qRow = q as QuestionBankRow & { part?: number | null; word_limit?: number | null };
    const newPart = b.part === undefined ? (Number(qRow.part) === 2 ? 2 : 1) : supportPartOf(b.part);
    if (newPart == null) return json({ error: 'Part must be 1 (closed book) or 2 (open book).' }, { status: 400 });
    const newWl = b.wordLimit === undefined ? (qRow.word_limit ?? null) : wordLimitValue(b.wordLimit);
    if (newWl === undefined) return json({ error: `Word limit must be a whole number from ${FEATURE_LIMITS.minWords} to ${FEATURE_LIMITS.maxWords}, or empty for the default.` }, { status: 400 });
    await ensureMcqCols(env);
    let tagsEdit: string | null | undefined;
    if (b.tags !== undefined) {
      const t = cleanTags(b.tags);
      if (!t.ok) return json({ error: t.error }, { status: 400 });
      tagsEdit = t.value;
    }
    let testInputsEdit: string | undefined;
    if (b.test_inputs !== undefined) {
      if (!PYCHECK_CATEGORIES.has(q.category) && q.category !== 'sql') return json({ error: 'Test inputs are for Python, DSA and SQL questions.' }, { status: 400 });
      const t = q.category === 'sql' ? cleanSqlDatasets(b.test_inputs) : cleanTestInputs(b.test_inputs);
      if (!t.ok) return json({ error: t.error }, { status: 400 });
      testInputsEdit = t.value ?? '';
    }
    let runExamplesEdit: string | null | undefined;
    if (b.run_examples !== undefined) {
      if (!PYCHECK_CATEGORIES.has(q.category)) return json({ error: 'Examples to run are for Python and DSA questions.' }, { status: 400 });
      const t = cleanRunExamples(b.run_examples);
      if (!t.ok) return json({ error: t.error }, { status: 400 });
      runExamplesEdit = t.value;
    }
    // Program tests for any language (lib/coderunner.ts): examples candidates run, hidden tests staff check.
    const ioEdit: { io_examples?: string | null; io_tests?: string | null } = {};
    for (const [k, max] of [['io_examples', IO_LIMITS.maxExamples], ['io_tests', IO_LIMITS.maxTests]] as const) {
      if (b[k] === undefined) continue;
      if (!PYCHECK_CATEGORIES.has(q.category)) return json({ error: 'Program tests are for Python and DSA questions.' }, { status: 400 });
      const t = cleanIoTests(b[k], max);
      if (!t.ok) return json({ error: t.error }, { status: 400 });
      ioEdit[k] = t.value;
    }
    // Data files (lib/notebook.ts): a Python question becomes a notebook-style data question.
    let dataEdit: string | null | undefined;
    if (b.data_files !== undefined) {
      if (q.category !== 'python') return json({ error: 'Data files are for Python questions.' }, { status: 400 });
      const t = cleanDataFiles(b.data_files);
      if (!t.ok) return json({ error: t.error }, { status: 400 });
      dataEdit = t.value;
    }
    let mcqEdit: { options: string[]; correct: number } | null = null;
    if (q.category === MCQ) {
      if (newPart === 2) return json({ error: 'Multiple-choice questions are for Part 1 (closed book) only.' }, { status: 400 });
      if (b.options !== undefined || b.correct !== undefined) {
        const cur = q as { options_json?: string | null; correct_option?: number | null };
        const v = validateMcq(b.options !== undefined ? b.options : parseOptions(cur.options_json), b.correct !== undefined ? b.correct : cur.correct_option);
        if (!v.ok) return json({ error: v.error }, { status: 400 });
        mcqEdit = { options: v.options, correct: v.correct };
      }
    }
    {
      const willPin = b.required == null ? !!(q as { required?: number }).required : b.required;
      const willBeActive = (b.active ?? q.active) === 1 && !(q as { deleted_at?: string | null }).deleted_at;
      if (willPin && willBeActive) {
        const tooMany = await pinnedLimitError(env, q.category, q.id, newPart);
        if (tooMany) return json({ error: tooMany }, { status: 409 });
      }
    }
    await env.DB.prepare(
      'UPDATE question_bank SET prompt = ?, reference_answer = ?, sample_data = ?, rubric = ?, marks = ?, difficulty = ?, active = ?, required = ?, part = ?, word_limit = ? WHERE id = ?'
    )
      .bind(
        b.prompt ?? q.prompt,
        b.reference_answer ?? q.reference_answer,
        b.sample_data ?? q.sample_data,
        b.rubric ?? q.rubric,
        b.marks != null ? marksValue(b.marks) : q.marks,
        b.difficulty ?? q.difficulty,
        b.active ?? q.active,
        b.required == null ? ((q as { required?: number }).required ? 1 : 0) : (b.required ? 1 : 0),
        newPart,
        newWl,
        q.id
      )
      .run();
    if (Object.keys(ioEdit).length) {
      await ensureIoCols(env);
      for (const [k, v] of Object.entries(ioEdit)) await env.DB.prepare(`UPDATE question_bank SET ${k === 'io_tests' ? 'io_tests' : 'io_examples'} = ? WHERE id = ?`).bind(v, q.id).run();
    }
    if (dataEdit !== undefined) { await ensureIoCols(env); await env.DB.prepare('UPDATE question_bank SET data_files = ? WHERE id = ?').bind(dataEdit, q.id).run(); }
    if (runExamplesEdit !== undefined) { await ensureRunExamplesCol(env); await env.DB.prepare('UPDATE question_bank SET run_examples = ? WHERE id = ?').bind(runExamplesEdit, q.id).run(); }
    if (tagsEdit !== undefined) { await ensureTagsCol(env); await env.DB.prepare('UPDATE question_bank SET tags = ? WHERE id = ?').bind(tagsEdit, q.id).run(); }
    if (testInputsEdit !== undefined) { await ensureTestInputsCol(env); await env.DB.prepare('UPDATE question_bank SET test_inputs = ? WHERE id = ?').bind(testInputsEdit, q.id).run(); }
    if (mcqEdit) await env.DB.prepare('UPDATE question_bank SET options_json = ?, correct_option = ? WHERE id = ?').bind(JSON.stringify(mcqEdit.options), mcqEdit.correct, q.id).run();
    const changed = (['prompt', 'reference_answer', 'sample_data', 'rubric', 'marks', 'difficulty', 'active', 'required', 'part', 'wordLimit', 'options', 'correct', 'test_inputs', 'run_examples', 'io_examples', 'io_tests', 'data_files', 'tags'] as const).filter((k) => b[k] != null);
    await audit(env, 'edit_question', null, `${q.id}${changed.length ? ` · ${changed.join(', ')}` : ''}${b.marks != null ? ` · marks ${q.marks} → ${marksValue(b.marks)}` : ''}`);
    return json({ ok: true });
  }

  const toggleMatch = path.match(/^\/api\/admin\/questions\/([^/]+)\/toggle-active$/);
  if (toggleMatch && request.method === 'POST') {
    await ensureRequiredCol(env);
    await ensureFeatureCols(env);
    const tq = await env.DB.prepare(`SELECT id, category, active, required, deleted_at, ${isDocs(env) ? '1' : 'COALESCE(part, 1)'} AS part FROM question_bank WHERE id = ?`).bind(toggleMatch[1]).first<{ id: string; category: string; active: number; required: number; deleted_at: string | null; part: number }>();
    if (!tq) return json({ error: 'Not found' }, { status: 404 });
    if (!tq.active && tq.required && !tq.deleted_at) {
      const tooMany = await pinnedLimitError(env, tq.category, tq.id, Number(tq.part) === 2 ? 2 : 1);
      if (tooMany) return json({ error: tooMany }, { status: 409 });
    }
    await env.DB.prepare('UPDATE question_bank SET active = 1 - active WHERE id = ?').bind(tq.id).run();
    return json({ ok: true });
  }

  // Restore a soft-deleted question back into the live bank.
  const qRestoreMatch = path.match(/^\/api\/admin\/questions\/([^/]+)\/restore$/);
  if (qRestoreMatch && request.method === 'POST') {
    await ensureQuestionDeletedCol(env);
    const qid = qRestoreMatch[1];
    await ensureRequiredCol(env);
    await ensureFeatureCols(env);
    const q = await env.DB.prepare(`SELECT id, category, required, ${isDocs(env) ? '1' : 'COALESCE(part, 1)'} AS part FROM question_bank WHERE id = ?`).bind(qid).first<{ id: string; category: string; required: number; part: number }>();
    if (!q) return json({ error: 'Not found' }, { status: 404 });
    if (q.required) {
      const tooMany = await pinnedLimitError(env, q.category, q.id, Number(q.part) === 2 ? 2 : 1);
      if (tooMany) return json({ error: tooMany }, { status: 409 });
    }
    // Deleting also switched it off; restoring puts it back in rotation.
    await env.DB.prepare('UPDATE question_bank SET deleted_at = NULL, active = 1 WHERE id = ?').bind(qid).run();
    await audit(env, 'restore_question', null, qid);
    return json({ ok: true });
  }

  // SOFT-delete a question: stamp deleted_at (keeping the row, its full content, and
  // every answer/assignment that referenced it) and keep a complete JSON snapshot in
  // the audit log. The question leaves the live bank and is never assigned again, but
  // nothing is lost — it can be restored, and a snapshot survives even a later purge.
  const qDeleteMatch = path.match(/^\/api\/admin\/questions\/([^/]+)$/);
  if (qDeleteMatch && request.method === 'DELETE') {
    await ensureQuestionDeletedCol(env);
    const qid = qDeleteMatch[1];
    const q = await env.DB.prepare('SELECT * FROM question_bank WHERE id = ?').bind(qid).first<QuestionBankRow>();
    if (!q) return json({ error: 'Not found' }, { status: 404 });
    if (q.deleted_at) return json({ ok: true, alreadyDeleted: true });
    await env.DB.prepare("UPDATE question_bank SET deleted_at = datetime('now'), active = 0 WHERE id = ?").bind(qid).run();
    // Full snapshot so the entry is recoverable from the audit trail even if the row
    // is ever hard-purged later.
    await audit(env, 'delete_question', null, JSON.stringify({ snapshot: q }));
    return json({ ok: true });
  }

  // Bulk import (used for seeding). Accepts written questions with reference answers.
  if (path === '/api/admin/questions/bulk-import' && request.method === 'POST') {
    const body = await request.json<{ questions?: { category?: string; prompt?: string; referenceAnswer?: string; marks?: number; difficulty?: string; required?: boolean; part?: unknown; wordLimit?: unknown; options?: unknown; correct?: unknown }[] }>().catch(() => ({} as { questions?: unknown }));
    const list = Array.isArray(body.questions) ? body.questions : [];
    // Keep only well-formed entries: a valid category and a non-empty prompt.
    const allowed = new Set(QUESTION_CATEGORIES.map((c) => c.value));
    const valid = list.filter((q) => q && typeof q.category === 'string' && allowed.has(q.category) && typeof q.prompt === 'string' && q.prompt.trim().length > 0
      && q.prompt.length <= 20000
      && (q.referenceAnswer == null || (typeof q.referenceAnswer === 'string' && q.referenceAnswer.length <= 20000))
      && (q.marks == null || marksValue(q.marks) != null)
      && (q.difficulty == null || DIFFICULTIES.has(String(q.difficulty)))
      && supportPartOf(q.part) != null
      && (q.wordLimit === undefined || wordLimitValue(q.wordLimit) !== undefined)
      // Multiple choice: valid options and a right one, Part 1 only.
      && (q.category !== MCQ || (validateMcq(q.options, q.correct).ok && supportPartOf(q.part) === 1)));
    if (!valid.length) {
      return json({ error: `No valid questions to import. Each needs a category (${QUESTION_CATEGORIES.map((c) => `"${c.value}"`).join(', ')}) and a non-empty prompt.` }, { status: 400 });
    }
    // Skip any question whose prompt already exists in the bank, so re-importing
    // the same file (or an overlapping one) never creates duplicates.
    const norm = (p: string) => p.trim().toLowerCase().replace(/\s+/g, ' ');
    const existingRows = await env.DB.prepare('SELECT prompt FROM question_bank WHERE deleted_at IS NULL').all<{ prompt: string }>();
    const existing = new Set((existingRows.results ?? []).map((r) => norm(r.prompt)));
    const fresh: typeof valid = [];
    for (const q of valid) {
      const key = norm(q.prompt as string);
      if (existing.has(key)) continue; // already in the bank
      existing.add(key); // also dedupe within this same file
      fresh.push(q);
    }
    const duplicates = valid.length - fresh.length;
    if (!fresh.length) {
      return json({ ok: true, imported: 0, duplicates, skipped: list.length - valid.length });
    }
    await ensureRequiredCol(env);
    await ensureFeatureCols(env);
    await ensureMcqCols(env);
    if (fresh.some((q) => q.category === MCQ)) {
      if (isDocs(env)) return json({ error: 'Multiple-choice questions are on the Support test only.' }, { status: 400 });
      await ensureMcqAllowed(env);
    }
    const stmt = env.DB.prepare(
      `INSERT INTO question_bank (id, category, prompt, reference_answer, marks, difficulty, status, active, required, part, word_limit, options_json, correct_option, tags) VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?)`
    );
    await ensureTagsCol(env);
    await env.DB.batch(
      fresh.map((q) => {
        const m = q.category === MCQ ? validateMcq(q.options, q.correct) : null;
        const tg = cleanTags((q as { tags?: unknown }).tags);
        return stmt.bind(newId('q'), q.category, q.prompt, q.referenceAnswer ?? null, q.marks != null ? marksValue(q.marks) : defaultMarks(env, q.category as string), q.difficulty ?? 'medium', q.required === true ? 1 : 0, supportPartOf(q.part) ?? 1, wordLimitValue(q.wordLimit) ?? null,
          m && m.ok ? JSON.stringify(m.options) : null, m && m.ok ? m.correct : null, tg.ok ? tg.value : null);
      })
    );
    await audit(env, 'bulk_import', null, `${fresh.length} question(s)`);
    return json({ ok: true, imported: fresh.length, duplicates, skipped: list.length - valid.length });
  }

  // ---- Candidates / results dashboard ----
  if (path === '/api/admin/candidates' && request.method === 'GET') {
    // Cohort-wide aggregates (a few parallel GROUP BY queries) instead of 4 queries
    // per candidate — keeps "Refresh" fast even for large cohorts.
    await ensurePipeline(env);
    const [rows, sums] = await Promise.all([
      env.DB.prepare('SELECT * FROM candidates ORDER BY created_at').all<Candidate & { stage?: string | null; stage_at?: string | null }>(),
      cohortSummaries(env),
    ]);
    const candidates = (rows.results ?? []).map((c) => {
      const p1 = sums.p1.get(c.id) ?? EMPTY_SUMMARY;
      const p2 = sums.p2.get(c.id) ?? EMPTY_SUMMARY;
      const p3 = sums.p3.get(c.id) ?? EMPTY_SUMMARY;
      return {
        id: c.id,
        name: c.name,
        email: c.email.startsWith('pending+') ? null : c.email,
        status: c.status,
        college: c.college ?? null,
        stage: c.status === 'shortlisted' ? (c.stage ?? null) : null,
        stageAt: c.status === 'shortlisted' ? (c.stage_at ?? null) : null,
        accessRevoked: !!c.access_revoked,
        retakeGranted: !!c.retake_granted,
        loginCount: sums.logins.get(c.id) ?? 0,
        tabSwitches: sums.tabs.get(c.id) ?? { part1: 0, part2: 0, part3: 0 },
        part1: p1,
        part2: p2,
        part3: p3,
        totalAwarded: c.manual_total != null ? Number(c.manual_total) : p1.awarded + p2.awarded + p3.awarded,
        totalMax: p1.max + p2.max + p3.max,
        aiTotal: p1.awarded + p2.awarded + p3.awarded,
        manualTotal: c.manual_total ?? null,
        manualTotalReason: c.manual_total_reason ?? null,
      };
    });
    return json({ candidates });
  }

  // Delete a candidate and ALL their related data (attempt, assignments,
  // answers, generated questions, interview questions) plus their resume in R2.
  const deleteMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)$/);
  if (deleteMatch && request.method === 'DELETE') {
    const id = deleteMatch[1];
    const c = (await env.DB.prepare('SELECT * FROM candidates WHERE id = ?').bind(id).first()) as Candidate | null;
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    // Capture a full, recoverable snapshot BEFORE anything is removed: the candidate
    // record plus their score summaries. If a candidate is deleted by mistake, this
    // audit row holds everything needed to recreate them (bar the resume PDF itself).
    const [p1, p2, p3] = await Promise.all([part1Summary(env, id), part2Summary(env, id), part3Summary(env, id)]);
    const snapshot = {
      candidate: {
        id: c.id, name: c.name, email: c.email, college: c.college ?? null, status: c.status,
        resume_filename: c.resume_filename ?? null, resume_r2_key: c.resume_r2_key ?? null,
        created_at: c.created_at ?? null,
      },
      scores: { part1: p1, part2: p2, part3: p3 },
    };
    // The resume file goes first; if it can't be deleted, nothing is (try again), so a
    // file is never left behind without the row that points at it.
    if (c.resume_r2_key) {
      try { await deleteFiles(env, c.resume_r2_key); }
      catch { return json({ error: 'Could not delete the resume file just now. Nothing was deleted; please try again.' }, { status: 502 }); }
    }
    try { await deleteVideosFor(env, [id]); } // video clips in S3 (lib/videos.ts)
    catch { return json({ error: 'Could not delete the video clips just now. Please try again.' }, { status: 502 }); }
    // Every table that holds something about this candidate. Only tables that exist are
    // touched (one look-up instead of creating each table first), which keeps a delete
    // well inside the Free plan's 50 statements per request.
    const have = new Set(((await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results ?? []).map((r) => r.name));
    const byCandidate = ['candidate_videos', 'code_runs', 'webhook_outbox', 'answer_prints', 'candidate_ratings', 'candidate_feedback', 'code_checks', 'interview_handoffs', 'candidate_stage_log', 'candidate_photos', 'candidate_mail', 'candidate_codes',
      'answer_replays', 'attempt_events', 'interview_questions', 'part3_answers', 'part2_answers', 'part1_answers', 'part3_assignments', 'part2_questions', 'part1_assignments', 'attempts'];
    await env.DB.batch([
      ...(have.has('interview_slots') ? [env.DB.prepare('UPDATE interview_slots SET candidate_id = NULL, booked_at = NULL WHERE candidate_id = ?').bind(id)] : []), // the slot stays, free again
      ...byCandidate.filter((tb) => have.has(tb)).map((tb) => env.DB.prepare(`DELETE FROM ${tb} WHERE candidate_id = ?`).bind(id)),
      env.DB.prepare('DELETE FROM candidates WHERE id = ?').bind(id),
    ]);
    // Clear the lifetime "seen" history too, and give back this candidate's share of
    // each question's usage count so the rotation stays accurate after deletions
    // (best-effort — the tables may not exist yet on a fresh DB).
    try {
      await env.DB.batch([
        env.DB.prepare(
          'UPDATE question_usage SET uses = MAX(0, uses - 1) WHERE question_id IN (SELECT question_id FROM part1_seen WHERE candidate_id = ?)'
        ).bind(id),
        env.DB.prepare('DELETE FROM part1_seen WHERE candidate_id = ?').bind(id),
      ]);
    } catch { /* tables not created yet */ }
    await audit(env, 'delete', id, JSON.stringify(snapshot));
    return json({ ok: true });
  }

  const detailMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)$/);
  if (detailMatch && request.method === 'GET') {
    const id = detailMatch[1];
    const candidate = (await env.DB.prepare('SELECT * FROM candidates WHERE id = ?').bind(id).first()) as Candidate | null;
    if (!candidate) return json({ error: 'Not found' }, { status: 404 });

    await ensureFeatureCols(env);
    await ensureMcqCols(env);
    await ensureTestInputsCol(env);
    await ensureCodeLangCol(env);
    await ensureCodeChecks(env);
    await ensureReplayCol(env);
    await ensureIoCols(env); // data_files (lib/notebook.ts)
    const attempt = await env.DB.prepare('SELECT * FROM attempts WHERE candidate_id = ?').bind(id).first();
    const part1Raw = await env.DB.prepare(
      `SELECT pa.question_id AS question_id, qb.prompt, qb.category, qb.reference_answer, qb.word_limit, qb.marks AS question_marks, qb.options_json, qb.correct_option, qb.sample_data, qb.expected_output, qb.test_inputs, qb.data_files, a.answer_text, a.code_lang, a.updated_at AS answer_version, a.ai_score, a.ai_reasoning, a.deductions, a.max_marks, a.ai_content_pct, a.manual_score, a.manual_reason, a.manual_by, a.manual_at,
              cc.passed AS tests_passed, cc.total AS tests_total, cc.quality AS code_quality, cc.quality_notes AS code_quality_notes,
              length(a.replay) AS replay_size
       FROM part1_assignments pa
       JOIN question_bank qb ON qb.id = pa.question_id
       LEFT JOIN part1_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
       LEFT JOIN code_checks cc ON cc.candidate_id = a.candidate_id AND cc.question_id = a.question_id AND cc.answer_version = a.updated_at
       WHERE pa.candidate_id = ? ORDER BY pa.position`
    )
      .bind(id)
      .all<Record<string, unknown>>();
    // Multiple choice reads as the chosen option ("B. …"), with the options and the right one for staff.
    const part1Answers = {
      ...part1Raw,
      results: (part1Raw.results ?? []).map(({ options_json, correct_option, ...r }) => r.category === MCQ
        ? { ...r, answer_text: choiceLabel(r.answer_text as string | null, options_json as string | null), options: parseOptions(options_json as string | null), correct_option }
        : r),
    };
    await ensurePart2AiCol(env);
    await ensureInterviewAnswerCol(env);
    const part2Answers = await env.DB.prepare(
      `SELECT pq.id AS question_id, pq.prompt, pq.based_on_skill, pq.word_limit, pq.marks AS question_marks, qb.reference_answer, a.answer_text, a.ai_score, a.ai_reasoning, a.deductions, a.max_marks, a.ai_content_pct, a.manual_score, a.manual_reason, a.manual_by, a.manual_at
       FROM part2_questions pq
       LEFT JOIN question_bank qb ON qb.id = pq.source_question_id
       LEFT JOIN part2_answers a ON a.question_id = pq.id AND a.candidate_id = pq.candidate_id
       WHERE pq.candidate_id = ? ORDER BY pq.position`
    )
      .bind(id)
      .all();
    await ensurePart3Schema(env);
    const part3Answers = await env.DB.prepare(
      `SELECT pa.question_id AS question_id, p3.title, p3.kind, p3.prompt, p3.code_snippet, p3.reference_answer, p3.marks AS question_marks, a.answer_text, a.ai_score, a.ai_reasoning, a.deductions, a.max_marks, a.manual_score, a.manual_reason, a.manual_by, a.manual_at
       FROM part3_assignments pa
       JOIN part3_questions p3 ON p3.id = pa.question_id
       LEFT JOIN part3_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
       WHERE pa.candidate_id = ? ORDER BY pa.position`
    )
      .bind(id)
      .all();
    const interviewQuestions = await env.DB.prepare('SELECT question, model_answer, follow_up, based_on FROM interview_questions WHERE candidate_id = ? ORDER BY position').bind(id).all();

    return json({
      candidate: {
        ...candidate,
        // Shaped the same way however it was stored, so the detail view always renders.
        skills: normalizeParsed({ skills: jsonOr(candidate.skills, []) }).skills,
        projects: normalizeParsed({ projects: jsonOr(candidate.projects, []) }).projects,
      },
      attempt,
      part1Answers: part1Answers.results ?? [],
      part2Answers: part2Answers.results ?? [],
      part3Answers: part3Answers.results ?? [],
      interviewQuestions: interviewQuestions.results ?? [],
      interviewGuide: (await getFeatures(env)).interviewGuide,
    });
  }

  // ---- Results export (CSV for the hiring team) ----
  // Query params: ?format=summary|full & ?college=all|<name> & ?status=all|<status>
  //   summary = one row per candidate (scores + flags)
  //   full    = one row per candidate PER question (assigned question, the
  //             candidate's answer, AI score, deductions, reasoning) + interview Qs
  if (path === '/api/admin/export.csv' && request.method === 'GET') {
    const url = new URL(request.url);
    const fmt = url.searchParams.get('format') === 'full' ? 'full' : 'summary';
    const collegeFilter = url.searchParams.get('college') || 'all';
    const statusFilter = url.searchParams.get('status') || 'all';

    await ensurePipeline(env);
    let candRows = (await env.DB.prepare('SELECT * FROM candidates ORDER BY college, created_at').all<Candidate & { stage?: string | null }>()).results ?? [];
    if (collegeFilter === '__none') candRows = candRows.filter((c) => !c.college);
    else if (collegeFilter !== 'all') candRows = candRows.filter((c) => (c.college || '') === collegeFilter);
    candRows = candRows.filter((c) => matchesStatusFilter(c, statusFilter));

    const esc = (v: unknown) => {
      let s = v == null ? '' : String(v);
      // Neutralise spreadsheet formulas in candidate text (an answer starting with "=").
      if (/^[\s\u3000]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s; // also after leading spaces, and full-width = + - @
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const emailOut = (e: string) => (e.startsWith('pending+') ? '' : e);
    const fmtDed = (raw: unknown) => {
      try { const a = raw ? JSON.parse(String(raw)) : []; return Array.isArray(a) ? a.map((d: any) => `-${d.marks}: ${d.reason}`).join(' | ') : ''; } catch { return ''; }
    };

    // Whole-cohort queries, a fixed handful however many candidates there are (one or
    // more queries per candidate would pass the Free plan's 50 per request at ~12).
    const sums = await cohortSummaries(env);
    const lines: string[] = [];
    await ensureMcqCols(env);
    await ensureCodeLangCol(env);
    if (fmt === 'summary') {
      lines.push(['College', 'Name', 'Email', 'Status', 'Logins', 'Part1 awarded', 'Part1 max', 'Part2 awarded', 'Part2 max', 'Part3 awarded', 'Part3 max', 'Total awarded', 'Total max', 'P1 tab switches', 'P2 tab switches', 'P3 tab switches', 'Total set by manager'].join(','));
      for (const c of candRows) {
        const p1 = sums.p1.get(c.id) ?? EMPTY_SUMMARY;
        const p2 = sums.p2.get(c.id) ?? EMPTY_SUMMARY;
        const p3 = sums.p3.get(c.id) ?? EMPTY_SUMMARY;
        const tabs = sums.tabs.get(c.id);
        const at = { login_count: sums.logins.get(c.id), part1_tab_switch_count: tabs?.part1, part2_tab_switch_count: tabs?.part2, part3_tab_switch_count: tabs?.part3 };
        lines.push([
          esc(c.college || ''), esc(c.name), esc(emailOut(c.email)), esc(statusWithStage(c)), esc(at.login_count ?? ''),
          p1.awarded, p1.max, p2.awarded, p2.max, p3.awarded, p3.max,
          c.manual_total != null ? Number(c.manual_total) : p1.awarded + p2.awarded + p3.awarded, p1.max + p2.max + p3.max,
          at.part1_tab_switch_count ?? 0, at.part2_tab_switch_count ?? 0, at.part3_tab_switch_count ?? 0,
          c.manual_total != null ? esc(`yes (AI total ${p1.awarded + p2.awarded + p3.awarded})${c.manual_total_reason ? `: ${c.manual_total_reason}` : ''}`) : '',
        ].join(','));
      }
    } else {
      lines.push(['College', 'Name', 'Email', 'Status', 'Total awarded', 'Total max', 'Section', 'Q#', 'Category/Skill', 'Question', 'Candidate answer', 'Score', 'Q max', 'Deductions', 'AI reasoning', 'AI score', 'Manual mark reason'].join(','));
      await ensureFeatureCols(env);
      const byCandidate = <T extends { candidate_id: string }>(rows: T[]) => {
        const m = new Map<string, T[]>();
        for (const r of rows) { const l = m.get(r.candidate_id); if (l) l.push(r); else m.set(r.candidate_id, [r]); }
        return m;
      };
      const [allP1, allP2, allP3, allIqs] = await Promise.all([
        env.DB.prepare(
          `SELECT pa.candidate_id, qb.category, qb.prompt, qb.options_json, a.answer_text, a.code_lang, a.ai_score, a.max_marks, a.deductions, a.ai_reasoning, a.ai_content_pct, a.manual_score, a.manual_reason
           FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id
           LEFT JOIN part1_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
           ORDER BY pa.candidate_id, pa.position`
        ).all<any>().then((r) => byCandidate((r.results ?? []).map((q: any) => q.category === MCQ ? { ...q, answer_text: choiceLabel(q.answer_text, q.options_json) } : q))),
        env.DB.prepare(
          `SELECT pq.candidate_id, pq.based_on_skill, pq.prompt, a.answer_text, a.ai_score, a.max_marks, a.deductions, a.ai_reasoning, a.ai_content_pct, a.manual_score, a.manual_reason
           FROM part2_questions pq LEFT JOIN part2_answers a ON a.question_id = pq.id AND a.candidate_id = pq.candidate_id
           ORDER BY pq.candidate_id, pq.position`
        ).all<any>().then((r) => byCandidate(r.results ?? [])).catch(() => new Map<string, any[]>()),
        env.DB.prepare(
          `SELECT pa.candidate_id, p3.kind, p3.title, p3.prompt, a.answer_text, a.ai_score, a.max_marks, a.deductions, a.ai_reasoning, a.manual_score, a.manual_reason
           FROM part3_assignments pa JOIN part3_questions p3 ON p3.id = pa.question_id
           LEFT JOIN part3_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
           ORDER BY pa.candidate_id, pa.position`
        ).all<any>().then((r) => byCandidate(r.results ?? [])).catch(() => new Map<string, any[]>()),
        env.DB.prepare('SELECT candidate_id, question, follow_up, based_on FROM interview_questions ORDER BY candidate_id, position')
          .all<any>().then((r) => byCandidate(r.results ?? [])),
      ]);
      for (const c of candRows) {
        const p1 = sums.p1.get(c.id) ?? EMPTY_SUMMARY;
        const p2 = sums.p2.get(c.id) ?? EMPTY_SUMMARY;
        const p3 = sums.p3.get(c.id) ?? EMPTY_SUMMARY;
        const base = [esc(c.college || ''), esc(c.name), esc(emailOut(c.email)), esc(statusWithStage(c)), c.manual_total != null ? Number(c.manual_total) : p1.awarded + p2.awarded + p3.awarded, p1.max + p2.max + p3.max];
        // Score = the manager's manual mark when there is one, else the AI's.
        const sc = (q: any) => (q.manual_score ?? q.ai_score ?? '');
        const manualCols = (q: any) => [q.ai_score ?? '', q.manual_score != null ? esc(`changed by manager${q.manual_reason ? `: ${q.manual_reason}` : ''}`) : ''];
        const p1rows = allP1.get(c.id) ?? [];
        p1rows.forEach((q, i) => lines.push([...base, 'Part 1', i + 1, esc(q.category === 'dsa' && CODE_LANGS[q.code_lang] ? `dsa (${CODE_LANGS[q.code_lang]})` : q.category), esc(q.prompt), esc(q.answer_text || ''), sc(q), q.max_marks ?? '', esc(fmtDed(q.deductions)), esc((q.ai_content_pct != null ? `[AI-likelihood ~${Math.round(q.ai_content_pct)}%] ` : '') + (q.ai_reasoning || '')), ...manualCols(q)].join(',')));
        const p2rows = allP2.get(c.id) ?? [];
        p2rows.forEach((q, i) => lines.push([...base, 'Part 2', i + 1, esc(q.based_on_skill || ''), esc(q.prompt), esc(q.answer_text || ''), sc(q), q.max_marks ?? '', esc(fmtDed(q.deductions)), esc((q.ai_content_pct != null ? `[AI-likelihood ~${Math.round(q.ai_content_pct)}%] ` : '') + (q.ai_reasoning || '')), ...manualCols(q)].join(',')));
        const p3rows = allP3.get(c.id) ?? [];
        p3rows.forEach((q, i) => lines.push([...base, 'Part 3', i + 1, esc(q.kind === 'buggy_fix' ? 'Buggy-code fix' : 'Break-fix scenario'), esc((q.title ? q.title + ' — ' : '') + q.prompt), esc(q.answer_text || ''), sc(q), q.max_marks ?? '', esc(fmtDed(q.deductions)), esc(q.ai_reasoning || ''), ...manualCols(q)].join(',')));
        const iqs = allIqs.get(c.id) ?? [];
        iqs.forEach((q, i) => lines.push([...base, 'Interview', i + 1, esc(q.based_on || ''), esc(q.question), esc(q.follow_up ? 'Follow-up: ' + q.follow_up : ''), '', '', '', ''].join(',')));
        if (!p1rows.length && !p2rows.length && !p3rows.length && !iqs.length) lines.push([...base, '', '', '', '(no questions/answers yet)', '', '', '', '', ''].join(','));
      }
    }
    // Leading BOM so Excel opens UTF-8 (names, accents) correctly.
    const fname = `talo-results-${fmt}-${new Date().toISOString().slice(0, 10)}.csv`;
    return new Response('﻿' + lines.join('\r\n'), {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${fname}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }

  // ---- Admin audit log (accountability) ----
  if (path === '/api/admin/audit' && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT action, candidate_id, detail, created_at FROM admin_audit ORDER BY created_at DESC LIMIT 200').all();
    return json({ events: rows.results ?? [] });
  }

  // ---- Batch analysis: grade every submitted candidate, a few per call ----
  if (path === '/api/admin/analysis/status' && request.method === 'GET') {
    const autoClosed = await closeTimedOut(env); // self-heal abandoned attempts so grading isn't blocked
    const counts = await env.DB.prepare(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN status IN ('uploaded','parsed','part2_ready','in_progress') THEN 1 ELSE 0 END) as pending,
         SUM(CASE WHEN status IN ('submitted','grading') THEN 1 ELSE 0 END) as awaiting_grade,
         SUM(CASE WHEN status IN ('evaluated','shortlisted','rejected') THEN 1 ELSE 0 END) as graded
       FROM candidates`
    ).first<{ total: number; pending: number; awaiting_grade: number; graded: number }>();
    const total = counts?.total ?? 0;
    const pending = counts?.pending ?? 0;
    const awaiting = counts?.awaiting_grade ?? 0;
    // "All done" = every candidate has at least submitted (none still pending) and there's at least one.
    return json({
      total,
      pending,
      awaitingGrade: awaiting,
      graded: counts?.graded ?? 0,
      allSubmitted: total > 0 && pending === 0,
      autoClosed,
    });
  }

  if (path === '/api/admin/analysis/run' && request.method === 'POST') {
    await closeTimedOut(env);
    await ensureGradingClaimCols(env);
    // Grading is parallel on THREE levels for speed on a 100-student cohort:
    //  1) each candidate grades its 5 questions concurrently (in gradeCandidate),
    //  2) this call grades its claimed batch of candidates concurrently (mapPool),
    //  3) the CLIENT can fire several of these calls at once — each atomically
    //     CLAIMS a disjoint batch below, so concurrent calls never double-grade.
    const batchSize = Number(env.GRADING_BATCH_SIZE) || Number(env.ANALYSIS_BATCH_SIZE) || 8;
    const conc = Number(env.GRADING_CONCURRENCY) || 6;

    // Reclaim candidates left in 'grading' by a call that died mid-grade (>3 min).
    await env.DB.prepare(
      "UPDATE candidates SET status = 'submitted', grading_claim = NULL WHERE status = 'grading' AND (grading_claimed_at IS NULL OR grading_claimed_at < datetime('now','-3 minutes'))"
    ).run().catch(() => {});

    // Atomically claim a disjoint batch: SQLite serialises writes, so two concurrent
    // claims pick different rows (the second sees the first's rows already 'grading').
    const token = newId('grade');
    await env.DB.prepare(
      "UPDATE candidates SET status = 'grading', grading_claim = ?, grading_claimed_at = datetime('now') WHERE id IN (SELECT id FROM candidates WHERE status = 'submitted' AND (grading_claim IS NULL OR grading_claimed_at IS NULL OR grading_claimed_at < datetime('now','-3 minutes')) LIMIT ?)"
    ).bind(token, batchSize).run();
    const rows = await env.DB.prepare('SELECT * FROM candidates WHERE grading_claim = ?').bind(token).all<Candidate>();
    const batch = rows.results ?? [];

    const results = await mapPool(batch, conc, async (c) => {
      try {
        await gradeAny(env, c.id, token);
        // Only if this call still holds the claim: a Resume or Retake meanwhile drops
        // it, and the candidate's new attempt must not be marked graded.
        const g = await env.DB.prepare("UPDATE candidates SET status = CASE WHEN status IN ('shortlisted','rejected') THEN status ELSE 'evaluated' END, grading_claim = NULL WHERE id = ? AND grading_claim = ?").bind(c.id, token).run();
        if (g.meta?.changes) await emitEvent(env, 'candidate.graded', [c.id]);
        return { id: c.id, name: c.name, ok: true as const };
      } catch (err) {
        // Release the claim so a later call retries this candidate.
        await env.DB.prepare("UPDATE candidates SET status = 'submitted', grading_claim = NULL WHERE id = ? AND grading_claim = ?").bind(c.id, token).run().catch(() => {});
        return { id: c.id, name: c.name, ok: false as const, error: err instanceof Error ? err.message : String(err) };
      }
    });
    // Remaining = anything not yet graded (still queued, or in flight elsewhere).
    const remaining = await env.DB.prepare("SELECT COUNT(*) as n FROM candidates WHERE status IN ('submitted','grading')").first<{ n: number }>();
    return json({ processed: results, remaining: remaining?.n ?? 0, claimed: batch.length });
  }

  // Grade a single candidate on demand (useful for spot-checks and for testing
  // Part 1 scoring before the full cohort has submitted).
  const gradeOneMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/grade$/);
  if (gradeOneMatch && request.method === 'POST') {
    const id = gradeOneMatch[1];
    await ensureGradingClaimCols(env);
    // Only a finished test is graded (the writers site checks both parts before this).
    await ensureFeatureCols(env);
    if (!isDocs(env)) {
      const at = await env.DB.prepare('SELECT part1_submitted_at, part2_submitted_at, two_part FROM attempts WHERE candidate_id = ?').bind(id).first<{ part1_submitted_at: string | null; part2_submitted_at: string | null; two_part: number | null }>();
      if (!at?.part1_submitted_at || (Number(at.two_part) === 1 && !at.part2_submitted_at)) return json({ error: "This candidate hasn't finished the test yet, so there is nothing final to grade." }, { status: 409 });
    }
    // Claim the candidate, as Analyze does, so a double-click or a running Analyze
    // can't grade (and pay for) the same candidate twice.
    const token = newId('grade');
    // The finished-test check is repeated inside the claim, so a Resume landing
    // between the check above and this claim can't let a reopened attempt be graded.
    // Finished = the last part closed: Part 2 on the writers' site and on a two-part
    // support attempt, else Part 1.
    const doneExpr = isDocs(env)
      ? 'part2_submitted_at'
      : 'CASE WHEN two_part = 1 THEN part2_submitted_at ELSE part1_submitted_at END';
    const claim = await env.DB.prepare(
      `UPDATE candidates SET grading_claim = ?, grading_claimed_at = datetime('now')
       WHERE id = ? AND (grading_claim IS NULL OR grading_claimed_at IS NULL OR grading_claimed_at < datetime('now','-3 minutes'))
         AND EXISTS (SELECT 1 FROM attempts WHERE candidate_id = ? AND (${doneExpr}) IS NOT NULL)`
    ).bind(token, id, id).run();
    if (!claim.meta?.changes) {
      const still = await env.DB.prepare(`SELECT (${doneExpr}) AS done FROM attempts WHERE candidate_id = ?`).bind(id).first<{ done: string | null }>();
      if (!still?.done) return json({ error: "This candidate hasn't finished the test yet, so there is nothing final to grade." }, { status: 409 });
      return json({ error: 'This candidate is being graded right now. Try again in a minute.' }, { status: 409 });
    }
    try {
      await gradeAny(env, id, token);
      const g = await env.DB.prepare("UPDATE candidates SET status = CASE WHEN status IN ('shortlisted','rejected') THEN status ELSE 'evaluated' END, grading_claim = NULL WHERE id = ? AND grading_claim = ?").bind(id, token).run();
      if (g.meta?.changes) await emitEvent(env, 'candidate.graded', [id]);
    } catch (err) {
      await env.DB.prepare('UPDATE candidates SET grading_claim = NULL WHERE id = ? AND grading_claim = ?').bind(id, token).run().catch(() => {});
      throw err;
    }
    await audit(env, 'grade', id);
    return json({ ok: true });
  }

  // Manual fix for a candidate whose resume didn't parse (or needs a corrected
  // email): set their email/name and make them ready to take the assessment.
  const manualMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/manual$/);
  if (manualMatch && request.method === 'POST') {
    const id = manualMatch[1];
    const b = await request.json<{ email?: string; name?: string }>().catch(() => ({} as { email?: string; name?: string }));
    const email = (b.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) return json({ error: 'A valid email is required' }, { status: 400 });
    const clash = await env.DB.prepare('SELECT id FROM candidates WHERE email = ? AND id != ?').bind(email, id).first();
    if (clash) return json({ error: 'Another candidate already has that email.' }, { status: 409 });
    // Only a candidate who isn't ready yet becomes ready; a candidate already in or
    // past the test keeps their status (resetting it stranded finished candidates).
    await env.DB.prepare("UPDATE candidates SET email = ?, name = COALESCE(NULLIF(?, ''), name), status = CASE WHEN status IN ('uploaded','parsed','parse_failed') THEN 'part2_ready' ELSE status END WHERE id = ?")
      .bind(email, b.name || '', id)
      .run();
    // Sign-ins made under the old address end, unless a test is already running
    // (that candidate couldn't sign in again until a Resume).
    await ensureDocsAttemptCols(env);
    await env.DB.prepare('UPDATE attempts SET sessions_valid_after = ? WHERE candidate_id = ? AND part1_started_at IS NULL').bind(nowIso(), id).run();
    await audit(env, 'manual_fix', id, email);
    return json({ ok: true });
  }

  // Force-submit: finalize a candidate's attempt immediately (e.g. they
  // disconnected and can't return). Stops timers, submits both parts, marks submitted.
  const forceMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/force-submit$/);
  if (forceMatch && request.method === 'POST') {
    const id = forceMatch[1];
    await ensurePart3Schema(env);
    await env.DB.batch([
      env.DB.prepare("UPDATE attempts SET part1_submitted_at = COALESCE(part1_submitted_at, datetime('now')), part2_submitted_at = COALESCE(part2_submitted_at, datetime('now')), part3_submitted_at = COALESCE(part3_submitted_at, datetime('now')) WHERE candidate_id = ?").bind(id),
      env.DB.prepare("UPDATE candidates SET status = 'submitted' WHERE id = ? AND status IN ('part2_ready','in_progress')").bind(id),
    ]);
    await audit(env, 'force_submit', id);
    return json({ ok: true });
  }

  // ---- Candidate actions ----
  const retakeMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/retake$/);
  if (retakeMatch && request.method === 'POST') {
    const id = retakeMatch[1];
    await ensurePart3Schema(env);
    await ensureDocsAttemptCols(env);
    await ensureGradingClaimCols(env);
    await ensureFeatureCols(env);
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE attempts SET part1_started_at=NULL, part1_remaining_seconds=NULL, part1_last_heartbeat_at=NULL, part1_submitted_at=NULL, part1_tab_switch_count=0, part2_started_at=NULL, part2_remaining_seconds=NULL, part2_last_heartbeat_at=NULL, part2_submitted_at=NULL, part2_tab_switch_count=0, part2_tab_switch_log=NULL, part3_started_at=NULL, part3_remaining_seconds=NULL, part3_last_heartbeat_at=NULL, part3_submitted_at=NULL, part3_tab_switch_count=0, part3_tab_switch_log=NULL,
         part1_deadline_at=NULL, part2_deadline_at=NULL, two_part=NULL, part1_reopen_until=?, resumed_at=?, login_count=0, part1_sid=NULL, part2_sid=NULL, sessions_valid_after=? WHERE candidate_id = ?`
      ).bind(new Date(Date.now() + 3 * 3600 * 1000).toISOString(), new Date().toISOString(), new Date().toISOString(), id),
      env.DB.prepare('DELETE FROM part1_assignments WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM part1_answers WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM part2_answers WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM part2_questions WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM part3_assignments WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM part3_answers WHERE candidate_id = ?').bind(id),
      // Clear stale interview questions from the previous trial — they'll be
      // regenerated from the new attempt's answers.
      env.DB.prepare('DELETE FROM interview_questions WHERE candidate_id = ?').bind(id),
      // Granting a retake also restores access, so a candidate who was revoked
      // (e.g. earlier on the assessment day) can sit the test again.
      env.DB.prepare("UPDATE candidates SET status = 'part2_ready', retake_granted = 1, access_revoked = 0, grading_claim = NULL, manual_total = NULL, manual_total_reason = NULL, manual_total_by = NULL, manual_total_at = NULL, status_before_revoke = NULL WHERE id = ?").bind(id),
    ]);
    await resetCandidateRuns(env, [id]); // a fresh set of code runs (lib/coderunner.ts)
    await audit(env, 'retake', id);
    return json({ ok: true });
  }

  // RESUME — for a candidate who was cut off (e.g. a dropped connection auto-submitted
  // them). Unlike Retake, this KEEPS their exact same questions AND their saved
  // answers, and simply re-opens the attempt: it clears the submission and the start
  // time so they can log back in and continue (a fresh timer), with every answer they
  // had typed already filled in. Nothing is reshuffled or lost.
  const resumeAttemptMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/resume$/);
  if (resumeAttemptMatch && request.method === 'POST') {
    const id = resumeAttemptMatch[1];
    await ensureDocsAttemptCols(env);
    await ensureGradingClaimCols(env);
    await ensureFeatureCols(env);
    // A two-part attempt follows the writers' rules: reopen the part that was cut off.
    const two = await resumeTwoPartSupport(env, id);
    if (two) return two;
    await env.DB.batch([
      // Re-open part 1: un-submit and reset the clock (and its hard end time) so
      // startPart gives a fresh timer. part1_assignments and part1_answers are
      // deliberately NOT touched. The candidate may start within 3 hours even if the
      // test is closed.
      env.DB.prepare(
        'UPDATE attempts SET part1_started_at = NULL, part1_remaining_seconds = NULL, part1_last_heartbeat_at = NULL, part1_submitted_at = NULL, part1_deadline_at = NULL, part1_reopen_until = ?, resumed_at = ?, login_count = 0, part1_sid = NULL, sessions_valid_after = ? WHERE candidate_id = ?'
      ).bind(new Date(Date.now() + 3 * 3600 * 1000).toISOString(), new Date().toISOString(), new Date().toISOString(), id),
      // The answers will be edited and graded again: drop the old marks so nothing
      // shows them as current, and the old interview guide with them.
      env.DB.prepare('UPDATE part1_answers SET ai_score = NULL, ai_reasoning = NULL, deductions = NULL, ai_content_pct = NULL, scored_at = NULL, manual_score = NULL, manual_reason = NULL, manual_by = NULL, manual_at = NULL WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM interview_questions WHERE candidate_id = ?').bind(id),
      // Allow login again and restore access; drop any grading claim in flight.
      env.DB.prepare("UPDATE candidates SET status = 'part2_ready', retake_granted = 1, access_revoked = 0, grading_claim = NULL, manual_total = NULL, manual_total_reason = NULL, manual_total_by = NULL, manual_total_at = NULL, status_before_revoke = NULL WHERE id = ?").bind(id),
    ]);
    await audit(env, 'resume', id);
    return json({ ok: true, message: 'The test is reopened with the same questions and saved answers. The candidate signs in again to continue.' });
  }

  // Manual marks (both sites, manager only). The AI's score stays as it is; the
  // manual mark is what counts in totals, lists and exports, and grading again never
  // overwrites it. score: null clears it (back to the AI's marks).
  const marksMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/marks$/);
  if (marksMatch && request.method === 'POST') {
    const cid = marksMatch[1];
    const b = await request.json<{ part?: unknown; questionId?: unknown; score?: unknown; reason?: unknown }>().catch(() => ({} as any));
    const part = b.part;
    if (part !== 'part1' && part !== 'part2' && !(part === 'part3' && !isDocs(env))) return json({ error: 'Choose the part of the answer.' }, { status: 400 });
    if (typeof b.questionId !== 'string' || !b.questionId) return json({ error: 'questionId is required.' }, { status: 400 });
    const c = await env.DB.prepare('SELECT status FROM candidates WHERE id = ?').bind(cid).first<{ status: string }>();
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    const at = await env.DB.prepare(`SELECT ${part}_submitted_at AS done FROM attempts WHERE candidate_id = ?`).bind(cid).first<{ done: string | null }>().catch(() => null);
    if (!at?.done) return json({ error: "Marks can be changed once the candidate has submitted this part." }, { status: 409 });
    const table = `${part}_answers`;
    const q = part === 'part1'
      ? `SELECT qb.marks AS qmarks, a.max_marks, a.scored_at, a.ai_score, a.manual_score, a.candidate_id AS has
           FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id
           LEFT JOIN part1_answers a ON a.candidate_id = pa.candidate_id AND a.question_id = pa.question_id
          WHERE pa.candidate_id = ? AND pa.question_id = ?`
      : part === 'part2'
        ? `SELECT pq.marks AS qmarks, a.max_marks, a.scored_at, a.ai_score, a.manual_score, a.candidate_id AS has
             FROM part2_questions pq LEFT JOIN part2_answers a ON a.candidate_id = pq.candidate_id AND a.question_id = pq.id
            WHERE pq.candidate_id = ? AND pq.id = ?`
        : `SELECT p3.marks AS qmarks, a.max_marks, a.scored_at, a.ai_score, a.manual_score, a.candidate_id AS has
             FROM part3_assignments pa JOIN part3_questions p3 ON p3.id = pa.question_id
             LEFT JOIN part3_answers a ON a.candidate_id = pa.candidate_id AND a.question_id = pa.question_id
            WHERE pa.candidate_id = ? AND pa.question_id = ?`;
    if (part === 'part3') await ensurePart3Schema(env);
    const row = await env.DB.prepare(q).bind(cid, b.questionId).first<{ qmarks: number | null; max_marks: number | null; scored_at: string | null; ai_score: number | null; manual_score: number | null; has: string | null }>();
    if (!row) return json({ error: 'That question is not in this candidate\'s test.' }, { status: 404 });
    const max = Number(row.scored_at ? row.max_marks : row.qmarks) || 0;
    const who = await adminWho(env, request);
    const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 300) : '';
    if (b.score === null) {
      await env.DB.prepare(`UPDATE ${table} SET manual_score = NULL, manual_reason = NULL, manual_by = NULL, manual_at = NULL WHERE candidate_id = ? AND question_id = ?`).bind(cid, b.questionId).run();
      await audit(env, 'manual_marks_cleared', cid, `${part} · ${b.questionId} · back to AI marks${row.ai_score != null ? ` (${row.ai_score})` : ''} · by ${who}`);
      return json({ ok: true });
    }
    const score = Number(b.score);
    if (typeof b.score !== 'number' || !Number.isFinite(score) || score < 0 || score > max || Math.round(score * 4) !== score * 4) {
      return json({ error: `Marks must be from 0 to ${max}, in steps of 0.25.` }, { status: 400 });
    }
    await env.DB.prepare(
      `INSERT INTO ${table} (candidate_id, question_id, answer_text, max_marks, manual_score, manual_reason, manual_by, manual_at)
       VALUES (?, ?, '', ?, ?, ?, ?, ?)
       ON CONFLICT (candidate_id, question_id) DO UPDATE SET
         manual_score = excluded.manual_score, manual_reason = excluded.manual_reason,
         manual_by = excluded.manual_by, manual_at = excluded.manual_at,
         max_marks = CASE WHEN ${table}.scored_at IS NULL THEN excluded.max_marks ELSE ${table}.max_marks END`
    ).bind(cid, b.questionId, max, score, reason || null, who, nowIso()).run();
    await audit(env, 'manual_marks', cid, `${part} · ${b.questionId} · ${row.manual_score ?? row.ai_score ?? '—'} → ${score} of ${max}${reason ? ` · ${reason}` : ''} · by ${who}`);
    return json({ ok: true });
  }

  // Override a candidate's final total (both sites, manager only). total: null clears it.
  const totalMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/total$/);
  if (totalMatch && request.method === 'POST') {
    const cid = totalMatch[1];
    const b = await request.json<{ total?: unknown; reason?: unknown }>().catch(() => ({} as any));
    const c = await env.DB.prepare('SELECT manual_total FROM candidates WHERE id = ?').bind(cid).first<{ manual_total: number | null }>();
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    const who = await adminWho(env, request);
    const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 300) : '';
    if (b.total === null) {
      await env.DB.prepare('UPDATE candidates SET manual_total = NULL, manual_total_reason = NULL, manual_total_by = NULL, manual_total_at = NULL WHERE id = ?').bind(cid).run();
      await audit(env, 'manual_total_cleared', cid, `back to the sum of the answers · by ${who}`);
      return json({ ok: true });
    }
    const [p1, p2, p3] = await Promise.all([part1Summary(env, cid), part2Summary(env, cid), part3Summary(env, cid)]);
    const max = p1.max + p2.max + p3.max;
    if (!(max > 0)) return json({ error: 'Grade this candidate first: the total can be changed once there are marks to total.' }, { status: 409 });
    const total = Number(b.total);
    if (typeof b.total !== 'number' || !Number.isFinite(total) || total < 0 || total > max || Math.round(total * 4) !== total * 4) {
      return json({ error: `The total must be from 0 to ${max}, in steps of 0.25.` }, { status: 400 });
    }
    await env.DB.prepare('UPDATE candidates SET manual_total = ?, manual_total_reason = ?, manual_total_by = ?, manual_total_at = ? WHERE id = ?')
      .bind(total, reason || null, who, nowIso(), cid).run();
    await audit(env, 'manual_total', cid, `${c.manual_total ?? p1.awarded + p2.awarded + p3.awarded} → ${total} of ${max}${reason ? ` · ${reason}` : ''} · by ${who}`);
    return json({ ok: true });
  }

  const revokeMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/(revoke|unrevoke)$/);
  if (revokeMatch && request.method === 'POST') {
    const [, cid, action] = revokeMatch;
    // Revoking access always ends in Rejected (both sites): the status it replaces is
    // kept in status_before_revoke, so Restore access puts it back.
    const alsoReject = action === 'revoke';
    if (action === 'revoke') {
      const now = nowIso();
      // Revoking access finalizes the assessment: stop both timers, mark each
      // part submitted (preserving whatever answers were saved), and move the
      // candidate to 'submitted' so their work is graded like everyone else.
      await ensurePart3Schema(env);
      // A candidate who never started is only blocked: nothing is stamped closed, so
      // Restore access later lets them start normally. (On the writers site a started
      // test is finalized as a whole: both parts are closed.)
      // One batch (one transaction): the started check sits inside each statement, so
      // a candidate starting at this very moment can't end up revoked but still running.
      await env.DB.batch([
        env.DB.prepare('UPDATE candidates SET access_revoked = 1 WHERE id = ?').bind(cid),
        env.DB.prepare(
          "UPDATE attempts SET part1_submitted_at = COALESCE(part1_submitted_at, ?), part2_submitted_at = COALESCE(part2_submitted_at, ?), part3_submitted_at = COALESCE(part3_submitted_at, ?) WHERE candidate_id = ? AND part1_started_at IS NOT NULL"
        ).bind(now, now, now, cid),
        env.DB.prepare(
          "UPDATE candidates SET status = 'submitted' WHERE id = ? AND status IN ('part2_ready','in_progress') AND EXISTS (SELECT 1 FROM attempts WHERE candidate_id = ? AND part1_submitted_at IS NOT NULL)"
        ).bind(cid, cid),
        // Rejected: remember the status it replaces, so Restore access can put it back.
        ...(alsoReject ? [env.DB.prepare(
          "UPDATE candidates SET status_before_revoke = status, status = 'rejected' WHERE id = ? AND status != 'rejected'"
        ).bind(cid)] : []),
      ]);
    } else {
      // Restoring access voids every sign-in from before (the one that caused a revoke
      // among them): the candidate signs in again.
      await ensureDocsAttemptCols(env);
      // Only when access was actually revoked, and never for a test that is running
      // (that candidate couldn't sign in again until a Resume).
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE attempts SET sessions_valid_after = ? WHERE candidate_id = ?
             AND (part1_started_at IS NULL OR part1_submitted_at IS NOT NULL)
             AND EXISTS (SELECT 1 FROM candidates WHERE id = ? AND access_revoked = 1)`
        ).bind(nowIso(), cid, cid),
        // A revoke that also rejected: back to the status from before the revoke
        // (unless someone has changed the status since).
        env.DB.prepare(
          "UPDATE candidates SET status = CASE WHEN status = 'rejected' AND status_before_revoke IS NOT NULL THEN status_before_revoke ELSE status END, status_before_revoke = NULL WHERE id = ? AND access_revoked = 1"
        ).bind(cid),
        env.DB.prepare('UPDATE candidates SET access_revoked = 0 WHERE id = ?').bind(cid),
      ]);
    }
    await audit(env, action, cid, alsoReject ? 'marked as Rejected' : '');
    return json({ ok: true });
  }

  // Assign / change / clear a candidate's college.
  const collegeMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/college$/);
  if (collegeMatch && request.method === 'POST') {
    await ensureCollegeSchema(env);
    const id = collegeMatch[1];
    const b = await request.json<{ college?: string }>().catch(() => ({} as { college?: string }));
    const raw = (b.college || '').trim();
    const college = raw === '' ? null : ((await getColleges(env)).includes(raw) ? raw : undefined);
    if (college === undefined) return json({ error: 'Unknown college.' }, { status: 400 });
    await env.DB.prepare('UPDATE candidates SET college = ? WHERE id = ?').bind(college, id).run();
    await audit(env, 'set_college', id, college || '(cleared)');
    return json({ ok: true });
  }

  const shortlistMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/(shortlist|reject)$/);
  if (shortlistMatch && request.method === 'POST') {
    const [, id, action] = shortlistMatch;
    // Only a graded candidate can be shortlisted or rejected: a stale screen can't
    // flip a candidate who is testing again (after Resume) or being graded.
    const decided = await decideCandidate(env, id, action === 'shortlist' ? 'shortlisted' : 'rejected');
    if (decided) return decided;
    await logDecision(env, id, action === 'shortlist' ? 'shortlisted' : 'rejected', await adminWho(mainEnv, request));
    await emitEvent(env, 'candidate.decided', [id], { decision: action === 'shortlist' ? 'shortlisted' : 'rejected' });
    // AI interview guide (Assessment settings): written when a candidate is shortlisted.
    if (action === 'shortlist' && (await getFeatures(env)).interviewGuide) {
      const candidate = (await env.DB.prepare('SELECT * FROM candidates WHERE id = ?').bind(id).first()) as Candidate | null;
      if (candidate) {
        try {
          await generateAndStoreInterview(env, candidate);
        } catch (err) {
          console.error(`Interview question generation failed for ${id}:`, err);
        }
      }
    }
    await audit(env, action, id);
    return json({ ok: true });
  }

  // Generate (or regenerate) personalised interview questions on demand, from the
  // candidate's resume + their LATEST answers. Replaces any previous set.
  const interviewMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/interview$/);
  if (interviewMatch && request.method === 'POST') {
    const id = interviewMatch[1];
    if (!(await getFeatures(env)).interviewGuide) return json({ error: 'The AI interview guide is switched off. A manager can switch it on in Resumes → Assessment settings.' }, { status: 409 });
    const candidate = (await env.DB.prepare('SELECT * FROM candidates WHERE id = ?').bind(id).first()) as Candidate | null;
    if (!candidate) return json({ error: 'Not found' }, { status: 404 });
    try {
      const count = await generateAndStoreInterview(env, candidate);
      await audit(env, 'interview_generated', id, `${count} questions`);
      return json({ ok: true, count });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
    }
  }

  return json({ error: 'Not found' }, { status: 404 });
}

/** Grade one candidate with the grader for this site's test (writers or support). */
// `claim` is the grading_claim this call holds: every score is written only while
// the candidate still carries it, so a Resume or Retake (which drops the claim)
// stops a slow grader from writing old scores onto the new attempt.
async function gradeAny(env: Env, candidateId: string, claim: string): Promise<void> {
  return isDocs(env) ? gradeDocsCandidate(env, candidateId, claim) : gradeCandidate(env, candidateId, claim);
}
/** Close abandoned attempts using the rules for this site's test (writers or support). */
async function closeTimedOut(env: Env): Promise<number> {
  return isDocs(env) ? closeTimedOutDocs(env) : closeTimedOutAttempts(env);
}

/** Grade all of one candidate's Part 1 and Part 2 answers with partial credit + deduction reasons. */
async function gradeCandidate(env: Env, candidateId: string, claim: string): Promise<void> {
  await ensurePart2AiCol(env); // Part 2 stores an AI-content estimate
  await ensureFeatureCols(env);
  const features = await getFeatures(env);
  // Part 1
  await ensureQuestionCheckpointsCol(env);
  await ensureMcqCols(env);
  await ensureCodeLangCol(env);
  const p1 = await env.DB.prepare(
    `SELECT qb.id as question_id, qb.category, qb.prompt, qb.reference_answer, qb.sample_data, qb.expected_output, qb.rubric, qb.checkpoints, qb.marks, qb.options_json, qb.correct_option, a.answer_text, a.code_lang
     FROM part1_assignments pa
     JOIN question_bank qb ON qb.id = pa.question_id
     LEFT JOIN part1_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
     WHERE pa.candidate_id = ?`
  )
    .bind(candidateId)
    .all<{ question_id: string; category: 'sql' | 'python' | 'dsa' | 'scenario' | 'mcq'; prompt: string; reference_answer: string | null; sample_data: string | null; expected_output: string | null; rubric: string | null; checkpoints: string | null; marks: number; options_json: string | null; correct_option: number | null; answer_text: string | null; code_lang: string | null }>();

  const testEvidence = await codeCheckEvidence(env, candidateId);
  // Grade all of this candidate's Part 1 questions CONCURRENTLY (each is its own
  // OpenAI call) instead of one after another — 5 questions in ~1 call's time.
  await Promise.all((p1.results ?? []).map(async (q) => {
    // Multiple choice: marked by the right option, instantly, with no AI call.
    const g = q.category === MCQ ? { ...markMcq(q.answer_text, parseOptions(q.options_json), q.correct_option, q.marks), aiContentPercent: null } : await gradeWrittenAnswer(env, {
      kind: q.category,
      prompt: q.prompt,
      referenceAnswer: q.reference_answer,
      sampleData: q.sample_data,
      expectedOutput: q.expected_output,
      rubric: q.rubric,
      checkpoints: q.checkpoints, // DSA/scenario grace-mark grading
      language: q.category === 'dsa' ? (CODE_LANGS[answerLang('dsa', q.code_lang) ?? ''] ?? null) : null,
      testEvidence: testEvidence.get(q.question_id) ?? null,
      maxMarks: q.marks,
      answerText: q.answer_text ?? '',
      estimateAi: features.aiLikelihoodAll,
    });
    // AI-likelihood is kept for the panel only when "AI-likelihood on every answer" is on.
    const aiPct = features.aiLikelihoodAll ? g.aiContentPercent ?? null : null;
    await env.DB.prepare(
      `INSERT INTO part1_answers (candidate_id, question_id, answer_text, ai_score, ai_reasoning, deductions, max_marks, ai_content_pct, scored_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM candidates WHERE id = ? AND grading_claim = ?)
       ON CONFLICT (candidate_id, question_id)
       DO UPDATE SET ai_score = excluded.ai_score, ai_reasoning = excluded.ai_reasoning, deductions = excluded.deductions, max_marks = excluded.max_marks, ai_content_pct = excluded.ai_content_pct, scored_at = excluded.scored_at`
    )
      .bind(candidateId, q.question_id, q.answer_text ?? '', g.score, g.reasoning, JSON.stringify(g.deductions), q.marks, aiPct, nowIso(), candidateId, claim)
      .run();
  }));

  // Authenticity signals per Part 2 question, from the attempt log (open-book, so
  // pasting isn't blocked — these are inputs the grader weighs together, never a
  // verdict on their own). Built from 'paste' events (largest single paste, count)
  // and 'metrics' events (typed chars, total pasted, active time).
  const attemptRow = await env.DB.prepare('SELECT part2_tab_switch_log FROM attempts WHERE candidate_id = ?')
    .bind(candidateId)
    .first<{ part2_tab_switch_log: string | null }>();
  type Signals = { maxPaste: number; pasteEvents: number; typed: number; pasted: number; activeMs: number };
  const signalsByQuestion: Record<string, Signals> = {};
  const sig = (qid: string): Signals => (signalsByQuestion[qid] || (signalsByQuestion[qid] = { maxPaste: 0, pasteEvents: 0, typed: 0, pasted: 0, activeMs: 0 }));
  try {
    const log = attemptRow?.part2_tab_switch_log ? JSON.parse(attemptRow.part2_tab_switch_log) : [];
    for (const e of log) {
      if (!e || !e.questionId) continue;
      if (e.type === 'paste') {
        const s = sig(e.questionId);
        if (typeof e.chars === 'number') s.maxPaste = Math.max(s.maxPaste, e.chars);
        s.pasteEvents += 1;
      } else if (e.type === 'metrics') {
        const s = sig(e.questionId);
        if (typeof e.typed === 'number') s.typed = Math.max(s.typed, e.typed);
        if (typeof e.pasted === 'number') s.pasted = Math.max(s.pasted, e.pasted);
        if (typeof e.ms === 'number') s.activeMs = Math.max(s.activeMs, e.ms);
      }
    }
  } catch { /* log is best-effort */ }

  // Part 2
  const p2 = await env.DB.prepare(
    `SELECT pq.id as question_id, pq.prompt, pq.rubric, pq.marks, pq.source_question_id, a.answer_text,
            qb.category AS src_category, qb.reference_answer, qb.sample_data, qb.expected_output, qb.rubric AS src_rubric, qb.checkpoints
     FROM part2_questions pq
     LEFT JOIN question_bank qb ON qb.id = pq.source_question_id
     LEFT JOIN part2_answers a ON a.question_id = pq.id AND a.candidate_id = pq.candidate_id
     WHERE pq.candidate_id = ?`
  )
    .bind(candidateId)
    .all<{ question_id: string; prompt: string; rubric: string | null; marks: number; source_question_id: string | null; answer_text: string | null;
      src_category: string | null; reference_answer: string | null; sample_data: string | null; expected_output: string | null; src_rubric: string | null; checkpoints: string | null }>();

  await Promise.all((p2.results ?? []).map(async (q) => {
    // Open-book Part 2 (Assessment settings → Two parts): a copy of a bank question,
    // graded like its type with the bank's reference material; AI-likeness and pasting
    // are reported to the panel and never cost marks.
    if (q.source_question_id && q.src_category && (SUPPORT_CATEGORIES as readonly string[]).includes(q.src_category)) {
      const g = await gradeWrittenAnswer(env, {
        kind: q.src_category as 'sql' | 'python' | 'dsa' | 'scenario',
        prompt: q.prompt,
        referenceAnswer: q.reference_answer,
        sampleData: q.sample_data,
        expectedOutput: q.expected_output,
        rubric: q.src_rubric,
        checkpoints: q.checkpoints,
        maxMarks: q.marks,
        answerText: q.answer_text ?? '',
        authSignals: signalsByQuestion[q.question_id],
        openBook: true,
      });
      await env.DB.prepare(
        `INSERT INTO part2_answers (candidate_id, question_id, answer_text, ai_score, ai_reasoning, deductions, max_marks, ai_content_pct, scored_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM candidates WHERE id = ? AND grading_claim = ?)
         ON CONFLICT (candidate_id, question_id)
         DO UPDATE SET ai_score = excluded.ai_score, ai_reasoning = excluded.ai_reasoning, deductions = excluded.deductions, max_marks = excluded.max_marks, ai_content_pct = excluded.ai_content_pct, scored_at = excluded.scored_at`
      ).bind(candidateId, q.question_id, q.answer_text ?? '', g.score, g.reasoning, JSON.stringify(g.deductions), q.marks, g.aiContentPercent ?? null, nowIso(), candidateId, claim).run();
      return;
    }
    let rubricText: string | null = q.rubric;
    try {
      const r = q.rubric ? JSON.parse(q.rubric) : null;
      if (r && (r.strong_answer_looks_like || r.weak_answer_looks_like)) {
        rubricText = `Strong answer: ${r.strong_answer_looks_like}\nWeak answer: ${r.weak_answer_looks_like}`;
      }
    } catch { /* rubric is already plain text */ }
    const g = await gradeWrittenAnswer(env, {
      kind: 'scenario',
      prompt: q.prompt,
      rubric: rubricText,
      maxMarks: q.marks,
      answerText: q.answer_text ?? '',
      authSignals: signalsByQuestion[q.question_id],
    });
    await env.DB.prepare(
      `INSERT INTO part2_answers (candidate_id, question_id, answer_text, ai_score, ai_reasoning, deductions, max_marks, ai_content_pct, scored_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM candidates WHERE id = ? AND grading_claim = ?)
       ON CONFLICT (candidate_id, question_id)
       DO UPDATE SET ai_score = excluded.ai_score, ai_reasoning = excluded.ai_reasoning, deductions = excluded.deductions, max_marks = excluded.max_marks, ai_content_pct = excluded.ai_content_pct, scored_at = excluded.scored_at`
    )
      .bind(candidateId, q.question_id, q.answer_text ?? '', g.score, g.reasoning, JSON.stringify(g.deductions), q.marks, g.aiContentPercent ?? null, nowIso(), candidateId, claim)
      .run();
  }));

  // Part 3 — closed-book debugging / break-fix. Graded on cause/check/fix/clarity
  // (kind 'debug'), no authenticity scan (pasting was impossible in lockdown).
  await ensurePart3Schema(env);
  const p3 = await env.DB.prepare(
    `SELECT p3.id as question_id, p3.kind, p3.title, p3.prompt, p3.code_snippet, p3.reference_answer, p3.rubric, p3.marks, a.answer_text
     FROM part3_assignments pa
     JOIN part3_questions p3 ON p3.id = pa.question_id
     LEFT JOIN part3_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
     WHERE pa.candidate_id = ?`
  )
    .bind(candidateId)
    .all<{ question_id: string; kind: string; title: string | null; prompt: string; code_snippet: string | null; reference_answer: string | null; rubric: string | null; marks: number; answer_text: string | null }>();

  await Promise.all((p3.results ?? []).map(async (q) => {
    // Give the grader the full question the candidate saw: title + prompt + the
    // broken code snippet (for buggy_fix), so it can judge the diagnosis + fix.
    const fullPrompt = [q.title ? `${q.title}\n` : '', q.prompt, q.code_snippet ? `\n\nCode / snippet shown to the candidate:\n${q.code_snippet}` : '']
      .join('')
      .trim();
    const g = await gradeWrittenAnswer(env, {
      kind: 'debug',
      prompt: fullPrompt,
      referenceAnswer: q.reference_answer,
      rubric: q.rubric,
      maxMarks: q.marks,
      answerText: q.answer_text ?? '',
    });
    await env.DB.prepare(
      `INSERT INTO part3_answers (candidate_id, question_id, answer_text, ai_score, ai_reasoning, deductions, max_marks, scored_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM candidates WHERE id = ? AND grading_claim = ?)
       ON CONFLICT (candidate_id, question_id)
       DO UPDATE SET ai_score = excluded.ai_score, ai_reasoning = excluded.ai_reasoning, deductions = excluded.deductions, max_marks = excluded.max_marks, scored_at = excluded.scored_at`
    )
      .bind(candidateId, q.question_id, q.answer_text ?? '', g.score, g.reasoning, JSON.stringify(g.deductions), q.marks, nowIso(), candidateId, claim)
      .run();
  }));
}

/** Record a mutating admin action for accountability. Best-effort. */
async function audit(env: Env, action: string, candidateId: string | null, detail = ''): Promise<void> {
  try {
    await env.DB.prepare('INSERT INTO admin_audit (id, action, candidate_id, detail) VALUES (?, ?, ?, ?)')
      .bind(newId('aud'), action, candidateId, detail.slice(0, 500))
      .run();
  } catch { /* auditing must never break the action it records */ }
}

/**
 * Backstop for abandoned attempts. The timer pauses on disconnect (for fairness),
 * so a candidate who never returns would otherwise stay 'in_progress' forever and
 * block the whole cohort's batch grading. This force-submits any part whose start
 * is older than its allotted time plus a generous grace window (real wall-clock),
 * so grading can always proceed. Returns how many candidates it closed.
 */
async function closeTimedOutAttempts(env: Env): Promise<number> {
  await ensurePart3Schema(env);
  await ensureDocsAttemptCols(env);
  await ensureFeatureCols(env);
  const grace = Number(env.STALE_GRACE_MINUTES ?? 30) * 60;
  const p1Cutoff = (await getAssessmentMinutes(env)) * 60 + grace;
  const p2Cutoff = (await getFeatures(env)).part2Minutes * 60 + grace;
  const p3Cutoff = Number(env.PART3_DURATION_MINUTES ?? 15) * 60 + grace;
  const now = Date.now();
  // A two-part attempt (Assessment settings → Two parts) whose Part 1 closed but whose
  // Part 2 never started, left idle past Part 2's time + grace, is also stale (the
  // candidate walked away between the parts). Part 3 is retired.
  const rows = await env.DB.prepare(
    `SELECT candidate_id, part1_started_at, part1_submitted_at, part1_deadline_at, part2_started_at, part2_submitted_at, part2_deadline_at, part3_started_at, part3_submitted_at, two_part, resumed_at
     FROM attempts
     WHERE (part1_started_at IS NOT NULL AND part1_submitted_at IS NULL)
        OR (part2_started_at IS NOT NULL AND part2_submitted_at IS NULL)
        OR (part3_started_at IS NOT NULL AND part3_submitted_at IS NULL)
        OR (two_part = 1 AND part1_submitted_at IS NOT NULL AND part2_submitted_at IS NULL)`
  ).all<Record<string, string | null>>();
  const age = (t: string | null) => (t ? (now - Date.parse(t.includes('T') ? t : t.replace(' ', 'T') + 'Z')) / 1000 : 0);

  let closed = 0;
  for (const a of rows.results ?? []) {
    const cid = a.candidate_id as string;
    // An attempt's own hard end time (fixed when it started) decides; the current
    // duration setting is only a fallback for attempts started before deadlines existed,
    // so shortening the duration mid-drive can't close running tests early.
    const p1Deadline = a.part1_deadline_at ? Date.parse(a.part1_deadline_at) : NaN;
    const p1Stale = a.part1_started_at && !a.part1_submitted_at && (Number.isFinite(p1Deadline)
      ? (now - p1Deadline) / 1000 > grace
      : (now - new Date(a.part1_started_at).getTime()) / 1000 > p1Cutoff);
    const p2Stale = a.part2_started_at && !a.part2_submitted_at && (a.part2_deadline_at
      ? age(a.part2_deadline_at) > grace
      : age(a.part2_started_at) > p2Cutoff);
    const p3Stale = a.part3_started_at && !a.part3_submitted_at && (now - new Date(a.part3_started_at).getTime()) / 1000 > p3Cutoff;
    // Between the parts, measured from Part 1's close or an admin Resume, whichever is
    // later, so a Resume isn't undone by this sweep a minute later.
    const betweenStale = Number(a.two_part) === 1 && a.part1_submitted_at && !a.part2_started_at && !a.part2_submitted_at
      && Math.min(age(a.part1_submitted_at), a.resumed_at ? age(a.resumed_at) : Infinity) > p2Cutoff;
    if (!p1Stale && !p2Stale && !p3Stale && !betweenStale) continue;
    await env.DB.batch([
      env.DB.prepare("UPDATE attempts SET part1_submitted_at = COALESCE(part1_submitted_at, datetime('now')), part2_submitted_at = COALESCE(part2_submitted_at, datetime('now')), part3_submitted_at = COALESCE(part3_submitted_at, datetime('now')) WHERE candidate_id = ?").bind(cid),
      env.DB.prepare("UPDATE candidates SET status = 'submitted' WHERE id = ? AND status IN ('part2_ready','in_progress')").bind(cid),
    ]);
    await audit(env, 'auto_close_timed_out', cid, betweenStale ? 'never started Part 2' : 'attempt exceeded allotted time + grace');
    closed++;
  }
  return closed;
}

/** Test hook: run the grader as a call holding `claim`. */
export const gradeAnyForTests = gradeAny;

/** Test inputs from an enrichment answer, cleaned; '' when there are none (so Enrich all doesn't ask again). */
function testInputsFrom(e: { test_inputs?: string | null }): string {
  const t = cleanTestInputs(e.test_inputs ?? null);
  return t.ok && t.value ? t.value : '';
}
