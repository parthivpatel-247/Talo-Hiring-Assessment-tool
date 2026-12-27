import type { Env } from '../types';
import { addColumnTo, ensureOnce } from './db';

/**
 * Live interview tests (from Touchstone): case-based assessments for experienced hires,
 * run by an interviewer on a call. They belong to the Support team, as hiring roles
 * beside the campus test: Associate CXE and Senior CXE.
 *
 * Phase 1 (this file): the hiring roles (templates), the case bank and the two AI
 * prompts, kept in the Support team's database:
 *
 *   live_templates   one row per hiring role: level, clock, blueprint of slots,
 *                    preferred difficulties, and the competency profile
 *   live_cases       the case bank: scenario, exhibits, the ask, rubric, what a strong
 *                    response reaches, red flags (staff only: never sent to a candidate)
 *   settings         live_prompt_probes, live_prompt_precheck (the AI prompts)
 *
 * Phase 2: the candidates, each with a hiring role, an interviewer, a focus note, a
 * resume (the PDF in resume_files under live/<id>.pdf, and its text) and AI probes:
 *
 *   live_candidates  one row per person invited to a live interview
 *   live_ai_runs     every AI call: who ran it, for whom, the model, the result or error
 *
 * Phase 3: the live test, taken by the candidate on a link while the interviewer watches:
 *
 *   live_tests              one per link issued: token, status, clock, who closed it and how
 *   live_test_cases         the cases drawn for it, each a frozen copy (edits to the bank
 *                           never change a test already issued)
 *   live_answers            the candidate's current text per case
 *   live_answer_snapshots   the text over time (every 20 seconds or 20 words, and on submit)
 *   live_events             opened, started, case views, tab switches, blocked copy/paste,
 *                           submit, and the interviewer's extend, swap, revoke, reissue
 *
 * Times in these five tables are milliseconds since 1970 (the clock is arithmetic).
 *
 * Phase 4: marking.
 *
 *   live_marks       per test, case and marker: rubric scores, a written note, the
 *                    conversation score (0 to 3) and note, and which probes were asked
 *   live_verdicts    per test and marker: no / hold / hire / strong, strengths, concerns,
 *                    on-call readiness
 *   live_ai_reviews  the AI's suggested marks for a case, with quotes from the answer
 *   live_candidates  gains decision, decision_note, decided_by, decided_at (the manager's call)
 *
 * Tables are created on first use, so a deploy works before any migration is applied,
 * and an older release simply never reads them.
 */

export const LIVE_LEVELS = ['associate', 'senior'] as const;
export const LIVE_CATEGORIES = ['incident', 'database', 'connectivity', 'api-cloud', 'code-reading', 'escalation', 'sql', 'python'] as const;
export const LIVE_DIFFICULTIES = ['easy', 'moderate', 'tough'] as const;
export const EXHIBIT_KINDS = ['log', 'code', 'json', 'text'] as const;
export const LIVE_PROMPT_KEYS = ['probes', 'precheck'] as const;
export type LiveLevel = (typeof LIVE_LEVELS)[number];
export type LivePromptKey = (typeof LIVE_PROMPT_KEYS)[number];

export interface Exhibit { label: string; caption: string; kind: (typeof EXHIBIT_KINDS)[number]; content: string }
export interface Criterion { id: string; label: string; max: number }
export interface Slot { categories: string[]; weight: number }

/** A case as stored and edited (the API shape). */
export interface LiveCase {
  level: LiveLevel;
  category: string;
  difficulty: string;
  tags: string[];
  title: string;
  time_hint_min: number;
  body_md: string;
  exhibits: Exhibit[];
  ask_md: string;
  rubric: Criterion[];
  strong_md: string;
  red_flags_md: string;
}

export interface LiveTemplate {
  slug: string;
  role: string;
  level: LiveLevel;
  title: string;
  duration_minutes: number;
  difficulty: string[];
  blueprint: Slot[];
  profile: string;
}

export async function ensureLiveSchema(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'live.schema', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_templates (
           slug TEXT PRIMARY KEY,
           role TEXT NOT NULL,
           level TEXT NOT NULL,
           title TEXT NOT NULL,
           duration_sec INTEGER NOT NULL DEFAULT 1800,
           blueprint_json TEXT NOT NULL,
           difficulty_json TEXT NOT NULL DEFAULT '[]',
           profile_md TEXT NOT NULL DEFAULT '',
           updated_at TEXT NOT NULL,
           updated_by TEXT)`
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_cases (
           id TEXT PRIMARY KEY,
           slug TEXT NOT NULL UNIQUE,
           level TEXT NOT NULL,
           category TEXT NOT NULL,
           difficulty TEXT NOT NULL DEFAULT 'moderate',
           tags_json TEXT NOT NULL DEFAULT '[]',
           title TEXT NOT NULL,
           body_md TEXT NOT NULL,
           ask_md TEXT NOT NULL,
           exhibits_json TEXT NOT NULL DEFAULT '[]',
           rubric_json TEXT NOT NULL,
           strong_md TEXT NOT NULL DEFAULT '',
           red_flags_md TEXT NOT NULL DEFAULT '',
           time_hint_min INTEGER NOT NULL DEFAULT 10,
           status TEXT NOT NULL DEFAULT 'active',
           version INTEGER NOT NULL DEFAULT 1,
           source TEXT NOT NULL DEFAULT 'import',
           created_by TEXT,
           used_count INTEGER NOT NULL DEFAULT 0,
           last_used_at TEXT,
           updated_at TEXT NOT NULL,
           updated_by TEXT)`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_live_cases_draw ON live_cases(level, status, category, last_used_at)'),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_candidates (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           email TEXT NOT NULL DEFAULT '',
           phone TEXT NOT NULL DEFAULT '',
           template_slug TEXT NOT NULL,
           level TEXT NOT NULL,
           interviewer_id TEXT,
           interviewer_name TEXT NOT NULL DEFAULT '',
           focus_note TEXT NOT NULL DEFAULT '',
           resume_key TEXT,
           resume_filename TEXT,
           resume_size INTEGER NOT NULL DEFAULT 0,
           resume_text TEXT,
           resume_at TEXT,
           probes_json TEXT,
           probes_at TEXT,
           probes_by TEXT,
           status TEXT NOT NULL DEFAULT 'new',
           created_by TEXT,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           updated_by TEXT)`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_live_candidates_interviewer ON live_candidates(interviewer_id, created_at)'),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_tests (
           id TEXT PRIMARY KEY,
           public_id TEXT NOT NULL UNIQUE,
           candidate_id TEXT NOT NULL,
           template_slug TEXT NOT NULL,
           token TEXT NOT NULL UNIQUE,
           status TEXT NOT NULL DEFAULT 'issued',
           duration_sec INTEGER NOT NULL,
           extension_sec INTEGER NOT NULL DEFAULT 0,
           link_expires_at INTEGER NOT NULL,
           started_at INTEGER,
           submitted_at INTEGER,
           submit_reason TEXT,
           created_by TEXT,
           created_at INTEGER NOT NULL,
           client_ua TEXT,
           client_ip TEXT)`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_live_tests_candidate ON live_tests(candidate_id, created_at)'),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_test_cases (
           test_id TEXT NOT NULL,
           position INTEGER NOT NULL,
           case_id TEXT NOT NULL,
           snapshot_json TEXT NOT NULL,
           weight REAL NOT NULL DEFAULT 1,
           PRIMARY KEY (test_id, position))`
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_answers (
           test_id TEXT NOT NULL,
           position INTEGER NOT NULL,
           text TEXT NOT NULL DEFAULT '',
           word_count INTEGER NOT NULL DEFAULT 0,
           updated_at INTEGER NOT NULL,
           PRIMARY KEY (test_id, position))`
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_answer_snapshots (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           test_id TEXT NOT NULL,
           position INTEGER NOT NULL,
           at INTEGER NOT NULL,
           word_count INTEGER NOT NULL,
           text TEXT NOT NULL)`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_live_snapshots ON live_answer_snapshots(test_id, position, at)'),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_events (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           test_id TEXT NOT NULL,
           at INTEGER NOT NULL,
           type TEXT NOT NULL,
           meta_json TEXT)`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_live_events ON live_events(test_id, at)'),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_marks (
           test_id TEXT NOT NULL,
           position INTEGER NOT NULL,
           scorer_id TEXT NOT NULL,
           scorer_name TEXT NOT NULL DEFAULT '',
           scores_json TEXT NOT NULL DEFAULT '{}',
           note TEXT NOT NULL DEFAULT '',
           conversation_score INTEGER,
           conversation_note TEXT NOT NULL DEFAULT '',
           asked_json TEXT NOT NULL DEFAULT '[]',
           updated_at INTEGER NOT NULL,
           PRIMARY KEY (test_id, position, scorer_id))`
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_verdicts (
           test_id TEXT NOT NULL,
           scorer_id TEXT NOT NULL,
           scorer_name TEXT NOT NULL DEFAULT '',
           verdict TEXT NOT NULL DEFAULT '',
           strengths TEXT NOT NULL DEFAULT '',
           concerns TEXT NOT NULL DEFAULT '',
           oncall TEXT NOT NULL DEFAULT '',
           note TEXT NOT NULL DEFAULT '',
           submitted_at INTEGER NOT NULL,
           PRIMARY KEY (test_id, scorer_id))`
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_ai_reviews (
           test_id TEXT NOT NULL,
           position INTEGER NOT NULL,
           review_json TEXT NOT NULL,
           model TEXT NOT NULL,
           run_by TEXT,
           at INTEGER NOT NULL,
           PRIMARY KEY (test_id, position))`
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_ai_runs (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           kind TEXT NOT NULL,
           candidate_id TEXT,
           model TEXT NOT NULL,
           prompt_chars INTEGER NOT NULL DEFAULT 0,
           output_json TEXT,
           error TEXT,
           run_by TEXT,
           at TEXT NOT NULL)`
      ),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
    ]);
  });
  // Phase 4 columns on a table made in phase 2 (a deployed database already has it).
  await ensureOnce(env.DB, 'live.decision', async () => {
    for (const col of ["decision TEXT NOT NULL DEFAULT ''", "decision_note TEXT NOT NULL DEFAULT ''", 'decided_by TEXT', 'decided_at INTEGER']) {
      await addColumnTo(env.DB, `ALTER TABLE live_candidates ADD COLUMN ${col}`);
    }
  });
  // Retention: a manager can keep a candidate past LIVE_RETENTION_DAYS (src/lib/live-retention.ts).
  await ensureOnce(env.DB, 'live.keep', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE live_candidates ADD COLUMN keep INTEGER NOT NULL DEFAULT 0');
  });
}

/* ------------------------------------------------------------------ *
 * Validation (the same limits as Touchstone's seed and case editor)
 * ------------------------------------------------------------------ */

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const has = <T extends readonly string[]>(list: T, v: unknown): v is T[number] => typeof v === 'string' && (list as readonly string[]).includes(v);

export const slugify = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);

/** Gives every rubric criterion a short unique id (kept if it has a valid one). */
export function rubricIds(rubric: { id?: string; label: string; max: number }[]): Criterion[] {
  const used = new Set<string>();
  return rubric.map((r, i) => {
    const base = (r.id && /^[a-z_]{1,40}$/.test(r.id) ? r.id : '') || slugify(r.label).split('-').slice(0, 3).join('_') || `c${i + 1}`;
    let id = base;
    let n = 2;
    while (used.has(id)) id = `${base}_${n++}`;
    used.add(id);
    return { id, label: r.label, max: r.max };
  });
}

/**
 * Checks a case. Accepts the API shape (body_md, ask_md, strong_md, red_flags_md) and
 * Touchstone's file shape (body, ask, strong, red_flags). Returns the clean case or the
 * first problem, in words a manager can act on.
 */
export function validateCase(input: unknown): { ok: true; value: LiveCase } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'Send the case as an object.' };
  const b = input as Record<string, unknown>;
  const fail = (error: string) => ({ ok: false as const, error });
  if (!has(LIVE_LEVELS, b.level)) return fail(`Level must be one of: ${LIVE_LEVELS.join(', ')}.`);
  if (!has(LIVE_CATEGORIES, b.category)) return fail(`Category must be one of: ${LIVE_CATEGORIES.join(', ')}.`);
  const difficulty = b.difficulty === undefined || b.difficulty === '' ? 'moderate' : b.difficulty;
  if (!has(LIVE_DIFFICULTIES, difficulty)) return fail(`Difficulty must be one of: ${LIVE_DIFFICULTIES.join(', ')}.`);
  const rawTags = Array.isArray(b.tags) ? b.tags : typeof b.tags === 'string' ? b.tags.split(',') : [];
  const tags = [...new Set(rawTags.map((t) => str(t).trim().toLowerCase()).filter(Boolean))];
  if (tags.length > 12) return fail('Use at most 12 tags.');
  if (tags.some((t) => !/^[a-z0-9.+-]{1,30}$/.test(t))) return fail('Tags are single lower-case technology words, like mysql or aws.');
  const title = str(b.title).trim();
  if (title.length < 8 || title.length > 90) return fail('The title needs 8 to 90 characters.');
  const hint = b.time_hint_min === undefined || b.time_hint_min === '' ? 10 : Number(b.time_hint_min);
  if (!Number.isInteger(hint) || hint < 3 || hint > 20) return fail('The time hint is a whole number of minutes from 3 to 20.');
  const body = str(b.body_md ?? b.body).trim();
  if (body.length < 40 || body.length > 8000) return fail('The scenario needs 40 to 8,000 characters.');
  const ask = str(b.ask_md ?? b.ask).trim();
  if (ask.length < 20 || ask.length > 2000) return fail('The ask needs 20 to 2,000 characters.');
  if (!Array.isArray(b.exhibits) || b.exhibits.length < 1 || b.exhibits.length > 4) return fail('A case needs 1 to 4 exhibits.');
  const exhibits: Exhibit[] = [];
  for (const [i, e] of b.exhibits.entries()) {
    const x = (e ?? {}) as Record<string, unknown>;
    const label = str(x.label).trim();
    const caption = str(x.caption).trim();
    const content = str(x.content);
    if (!label || label.length > 40) return fail(`Exhibit ${i + 1} needs a label of up to 40 characters.`);
    if (caption.length > 120) return fail(`Exhibit ${i + 1}'s caption is over 120 characters.`);
    if (!has(EXHIBIT_KINDS, x.kind)) return fail(`Exhibit ${i + 1}'s kind must be one of: ${EXHIBIT_KINDS.join(', ')}.`);
    if (!content.trim() || content.length > 8000) return fail(`Exhibit ${i + 1} needs content (up to 8,000 characters).`);
    exhibits.push({ label, caption, kind: x.kind, content });
  }
  if (!Array.isArray(b.rubric) || b.rubric.length < 3 || b.rubric.length > 5) return fail('The rubric needs 3 to 5 criteria.');
  const rubric: { id?: string; label: string; max: number }[] = [];
  for (const [i, r] of b.rubric.entries()) {
    const x = (r ?? {}) as Record<string, unknown>;
    const label = str(x.label).trim();
    const max = x.max === undefined || x.max === '' ? 3 : Number(x.max);
    if (label.length < 8 || label.length > 200) return fail(`Rubric criterion ${i + 1} needs 8 to 200 characters.`);
    if (!Number.isInteger(max) || max < 1 || max > 5) return fail(`Rubric criterion ${i + 1}'s top mark is a whole number from 1 to 5.`);
    rubric.push({ id: typeof x.id === 'string' ? x.id : undefined, label, max });
  }
  const strong = str(b.strong_md ?? b.strong).trim();
  if (strong.length < 20 || strong.length > 4000) return fail('"What a strong response reaches" needs 20 to 4,000 characters.');
  const red = str(b.red_flags_md ?? b.red_flags).trim();
  if (red.length < 10 || red.length > 2000) return fail('Red flags need 10 to 2,000 characters.');
  return {
    ok: true,
    value: { level: b.level, category: b.category, difficulty, tags, title, time_hint_min: hint, body_md: body, exhibits, ask_md: ask, rubric: rubricIds(rubric), strong_md: strong, red_flags_md: red },
  };
}

export function validateTemplate(input: unknown): { ok: true; value: LiveTemplate } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'Send the hiring role as an object.' };
  const b = input as Record<string, unknown>;
  const fail = (error: string) => ({ ok: false as const, error });
  const slug = str(b.slug).trim();
  if (!/^[a-z0-9-]{2,40}$/.test(slug)) return fail('A hiring role needs a slug of lower-case letters, digits and dashes.');
  if (!has(LIVE_LEVELS, b.level)) return fail(`${slug}: level must be one of: ${LIVE_LEVELS.join(', ')}.`);
  const role = str(b.role).trim();
  const title = str(b.title).trim();
  if (!role || role.length > 80 || !title || title.length > 80) return fail(`${slug}: role and title are needed (up to 80 characters).`);
  const minutes = b.duration_minutes !== undefined ? Number(b.duration_minutes) : Number(b.duration_sec) / 60;
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 120) return fail(`${slug}: the clock is a whole number of minutes from 5 to 120.`);
  const diff = Array.isArray(b.difficulty) ? b.difficulty : [];
  if (diff.some((d) => !has(LIVE_DIFFICULTIES, d))) return fail(`${slug}: preferred difficulties must be from: ${LIVE_DIFFICULTIES.join(', ')}.`);
  if (!Array.isArray(b.blueprint) || b.blueprint.length < 1 || b.blueprint.length > 6) return fail(`${slug}: the blueprint needs 1 to 6 slots.`);
  const blueprint: Slot[] = [];
  for (const [i, s] of b.blueprint.entries()) {
    const x = (s ?? {}) as Record<string, unknown>;
    const cats = Array.isArray(x.categories) ? x.categories : [];
    if (!cats.length || cats.some((c) => !has(LIVE_CATEGORIES, c))) return fail(`${slug}: slot ${i + 1} needs categories from: ${LIVE_CATEGORIES.join(', ')}.`);
    const weight = x.weight === undefined ? 1 : Number(x.weight);
    if (!(weight > 0 && weight <= 5)) return fail(`${slug}: slot ${i + 1}'s weight is above 0 and at most 5.`);
    blueprint.push({ categories: [...new Set(cats as string[])], weight });
  }
  const profile = str(b.profile ?? b.profile_md).trim();
  if (profile.length > 20000) return fail(`${slug}: the profile is over 20,000 characters.`);
  return { ok: true, value: { slug, role, level: b.level, title, duration_minutes: minutes, difficulty: [...new Set(diff as string[])], blueprint, profile } };
}

/* ------------------------------------------------------------------ *
 * The draw (ported from Touchstone, unchanged in behaviour)
 * ------------------------------------------------------------------ */

export interface Drawable { id: string; category: string; difficulty?: string; tags?: string[]; used_count: number; last_used_at: string | null }
export interface DrawOptions { preferDifficulty?: string[]; terms?: Set<string> }
export class DrawError extends Error {}

export function tagMatches(tags: string[] | undefined, terms: Set<string> | undefined): number {
  if (!tags || !terms || terms.size === 0) return 0;
  let n = 0;
  for (const t of tags) {
    const words = t.toLowerCase().split(/[^a-z0-9+.]+/).filter(Boolean);
    if (words.length && words.every((w) => terms.has(w))) n++;
  }
  return n;
}

export function termsOf(...texts: (string | null | undefined)[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) for (const w of (t ?? '').toLowerCase().split(/[^a-z0-9+.]+/)) if (w.length > 1) out.add(w);
  return out;
}

/**
 * One case per blueprint slot: categories distinct across the test, never a case this
 * candidate has seen, preferring the role's difficulties, then cases whose tags match
 * the resume and focus note, then least recently used, then least used. The narrowest
 * slot is filled first so a generous slot can't starve it.
 */
export function draw<T extends Drawable>(slots: { categories: string[] }[], pool: T[], seen: Set<string>, opts: DrawOptions = {}, rand: () => number = Math.random): T[] {
  const eligible = pool.filter((q) => !seen.has(q.id));
  const order = slots
    .map((slot, i) => ({ slot, i, n: eligible.filter((q) => slot.categories.includes(q.category)).length }))
    .sort((a, b) => a.n - b.n);
  const score = (q: T) => (opts.preferDifficulty?.length && q.difficulty && opts.preferDifficulty.includes(q.difficulty) ? 2 : 0) + Math.min(3, tagMatches(q.tags, opts.terms));
  const picked: (T | undefined)[] = new Array(slots.length);
  const usedCategories = new Set<string>();
  const usedIds = new Set<string>();
  for (const { slot, i } of order) {
    const rank = (list: T[]) => list
      .map((q) => ({ q, r: rand(), s: score(q) }))
      .sort((a, b) => {
        if (a.s !== b.s) return b.s - a.s;
        const la = a.q.last_used_at ?? '', lb = b.q.last_used_at ?? '';
        if (la !== lb) return la < lb ? -1 : 1;
        if (a.q.used_count !== b.q.used_count) return a.q.used_count - b.q.used_count;
        return a.r - b.r;
      })
      .map((x) => x.q);
    const strict = rank(eligible.filter((q) => slot.categories.includes(q.category) && !usedIds.has(q.id) && !usedCategories.has(q.category)));
    // If distinct categories make the slot impossible, relax that rather than fail.
    const chosen = strict[0] ?? rank(eligible.filter((q) => slot.categories.includes(q.category) && !usedIds.has(q.id)))[0];
    if (!chosen) throw new DrawError(`No case left for slot ${i + 1} (${slot.categories.join(' or ')}): this candidate has already seen every active case in those categories. Add cases to the bank or retire fewer.`);
    picked[i] = chosen;
    usedIds.add(chosen.id);
    usedCategories.add(chosen.category);
  }
  return picked as T[];
}

/** Fills {{name}} placeholders; an empty or missing value says so instead of leaving a gap. */
export function renderPrompt(tpl: string, vars: Record<string, string | null | undefined>): string {
  return tpl.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k: string) => {
    const v = vars[k];
    return v && v.trim() ? v : `(no ${k} provided)`;
  });
}

export function wordCount(s: string): number {
  return s.trim() ? s.trim().split(/\s+/).length : 0;
}

/* ------------------------------------------------------------------ *
 * Phase 2: candidates and AI probes
 * ------------------------------------------------------------------ */

export const RESUME_TEXT_MAX = 60_000;      // characters kept from a resume
export const PROBE_RESUME_CHARS = 30_000;   // characters of it sent to the AI (as Touchstone)

export interface LiveCandidateInput {
  name: string;
  email: string;
  phone: string;
  role: string;               // hiring role (template slug)
  interviewer_id: string | null;
  focus_note: string;
}

const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[A-Za-z]{2,}$/;

/** A candidate as added or edited by a manager. Every field is trimmed and capped. */
export function validateCandidate(input: unknown): { ok: true; value: LiveCandidateInput } | { ok: false; error: string } {
  const b = (input ?? {}) as Record<string, unknown>;
  const name = str(b.name).trim().replace(/\s+/g, ' ');
  const email = str(b.email).trim().toLowerCase();
  const phone = str(b.phone).trim();
  const role = str(b.role).trim();
  const interviewer = str(b.interviewer_id).trim();
  const focus = str(b.focus_note).replace(/\r\n/g, '\n').trim();
  if (name.length < 2 || name.length > 120) return { ok: false, error: 'Give the candidate a name (2 to 120 characters).' };
  if (email && (email.length > 254 || !EMAIL_RE.test(email))) return { ok: false, error: "That email address doesn't look right." };
  if (phone && !/^[+()0-9 .-]{5,30}$/.test(phone)) return { ok: false, error: 'A phone number is digits, spaces, +, -, ( and ), up to 30 characters.' };
  if (!/^[a-z0-9-]{2,40}$/.test(role)) return { ok: false, error: 'Choose a hiring role.' };
  if (interviewer && !/^[A-Za-z0-9_-]{1,64}$/.test(interviewer)) return { ok: false, error: 'Choose an interviewer from the list.' };
  if (focus.length > 2000) return { ok: false, error: 'Keep the focus note under 2,000 characters.' };
  return { ok: true, value: { name, email, phone, role, interviewer_id: interviewer || null, focus_note: focus } };
}

export interface Probe { claim: string; question: string; strong_answer: string; weak_answer: string; linked_case: string | null }

/** The AI's probes in a safe shape: 1 to 10 of them, every field a capped string. */
export function normalizeProbes(raw: unknown): Probe[] {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as { probes?: unknown })?.probes) ? (raw as { probes: unknown[] }).probes : [];
  const cap = (v: unknown, n: number) => str(v).trim().slice(0, n);
  return list
    .map((p) => {
      const o = (p ?? {}) as Record<string, unknown>;
      const linked = cap(o.linked_case, 200);
      return { claim: cap(o.claim, 600), question: cap(o.question, 800), strong_answer: cap(o.strong_answer, 800), weak_answer: cap(o.weak_answer, 800), linked_case: linked && linked.toLowerCase() !== 'null' ? linked : null };
    })
    .filter((p) => p.question.length >= 10)
    .slice(0, 10);
}

/* ------------------------------------------------------------------ *
 * Phase 3: the live test
 * ------------------------------------------------------------------ */

export const LIVE_GRACE_MS = 15_000;          // a save arriving just after time is still kept
export const LIVE_LINK_HOURS = 48;            // how long an unstarted link works
export const LIVE_ANSWER_MAX = 20_000;        // characters per case (well inside D1's limits)
export const LIVE_EXTEND_MAX_MIN = 30;        // the most time an interviewer can add in all

export interface CaseSnapshot extends LiveCase { id: string; slug: string; version: number }

export type CaseRowLike = {
  id: string; slug: string; level: string; category: string; difficulty: string; tags_json: string; title: string; body_md: string; ask_md: string;
  exhibits_json: string; rubric_json: string; strong_md: string; red_flags_md: string; time_hint_min: number; version: number;
};

const parseJson = <T>(s: string | null | undefined, fallback: T): T => { try { return s ? (JSON.parse(s) as T) : fallback; } catch { return fallback; } };

/** The frozen copy of a case kept with a test (everything, for marking later). */
export function snapshotOfCase(r: CaseRowLike): CaseSnapshot {
  return {
    id: r.id, slug: r.slug, version: r.version, level: r.level as LiveLevel, category: r.category, difficulty: r.difficulty,
    tags: parseJson<string[]>(r.tags_json, []), title: r.title, time_hint_min: r.time_hint_min, body_md: r.body_md,
    exhibits: parseJson<Exhibit[]>(r.exhibits_json, []), ask_md: r.ask_md, rubric: parseJson<Criterion[]>(r.rubric_json, []),
    strong_md: r.strong_md, red_flags_md: r.red_flags_md,
  };
}

/** What the candidate's page gets of a case: never the rubric, the strong response or the red flags. */
export function caseForCandidate(s: CaseSnapshot, position: number) {
  return { position, category: s.category, title: s.title, body_md: s.body_md, exhibits: s.exhibits, ask_md: s.ask_md, time_hint_min: s.time_hint_min };
}

export interface LiveTestRow {
  id: string; public_id: string; candidate_id: string; template_slug: string; token: string; status: string;
  duration_sec: number; extension_sec: number; link_expires_at: number; started_at: number | null; submitted_at: number | null;
  submit_reason: string | null; created_by: string | null; created_at: number; client_ua: string | null; client_ip: string | null;
}

export function deadlineOf(t: Pick<LiveTestRow, 'started_at' | 'duration_sec' | 'extension_sec'>): number | null {
  return t.started_at == null ? null : t.started_at + (t.duration_sec + t.extension_sec) * 1000;
}

/**
 * Applies the clock lazily, on any read: an unstarted link past its expiry becomes
 * "expired"; a started test past its deadline (plus a short grace) is submitted with
 * reason "timeout" at the deadline. Returns the row as it now stands.
 */
export async function settleTest(db: D1Database, t: LiveTestRow, now = Date.now()): Promise<LiveTestRow> {
  if (t.status === 'issued' && t.link_expires_at < now) {
    await db.prepare("UPDATE live_tests SET status = 'expired' WHERE id = ? AND status = 'issued'").bind(t.id).run();
    return { ...t, status: 'expired' };
  }
  const dl = deadlineOf(t);
  if (t.status === 'started' && dl != null && now > dl + LIVE_GRACE_MS) {
    const r = await db.prepare("UPDATE live_tests SET status = 'submitted', submitted_at = ?, submit_reason = 'timeout' WHERE id = ? AND status = 'started'").bind(dl, t.id).run();
    if (r.meta?.changes) await db.prepare("INSERT INTO live_events (test_id, at, type, meta_json) VALUES (?, ?, 'submit', ?)").bind(t.id, dl, JSON.stringify({ reason: 'timeout' })).run();
    return { ...t, status: 'submitted', submitted_at: dl, submit_reason: 'timeout' };
  }
  return t;
}

/** A link token: 32 random bytes, URL-safe (43 characters). */
export function liveToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A short reference people can read out on a call, e.g. LT-7KQ2MD. */
export function livePublicId(): string {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.getRandomValues(new Uint8Array(6));
  return 'LT-' + [...b].map((x) => A[x % A.length]).join('');
}

export const isLiveToken = (t: string) => /^[A-Za-z0-9_-]{40,64}$/.test(t);

/** Events a candidate's page may send (everything else is written by the server). */
export const CANDIDATE_EVENTS = ['view', 'blur', 'focus', 'paste_blocked', 'copy_blocked', 'cut_blocked', 'drop_blocked', 'contextmenu_blocked'] as const;
export const BLOCKED_EVENTS = ['paste_blocked', 'copy_blocked', 'cut_blocked', 'drop_blocked'] as const;

/* ------------------------------------------------------------------ *
 * Phase 4: marking and the score (ported from Touchstone's score.ts)
 * ------------------------------------------------------------------ */

export const VERDICTS = ['no', 'hold', 'hire', 'strong'] as const;
export const ONCALL = ['yes', 'unsure', 'no'] as const;
export const DECISIONS = ['advance', 'hold', 'reject'] as const;
export const DISAGREE_POINTS = 25;           // markers this far apart are flagged

export interface ScoreCaseInput { position: number; rubric: Criterion[]; weight: number }
export interface ScoreMarkInput { position: number; scores: Record<string, number>; conversation_score: number | null }
export interface CaseScore { position: number; written: number | null; conversation: number | null; combined: number | null; written_complete: boolean }
export interface TestScore { total: number | null; cases: CaseScore[]; complete: boolean }

/**
 * One case: written = rubric marks / rubric maximum; conversation = 0..3 / 3. The case
 * is the mean of the two when both are marked, otherwise whichever is.
 */
export function scoreCase(c: ScoreCaseInput, m: ScoreMarkInput | undefined): CaseScore {
  const max = c.rubric.reduce((s, r) => s + r.max, 0);
  const have = m ? c.rubric.filter((r) => typeof m.scores[r.id] === 'number') : [];
  const written = m && have.length > 0 && max > 0 ? have.reduce((s, r) => s + Math.min(r.max, Math.max(0, m.scores[r.id])), 0) / max : null;
  const conversation = m && m.conversation_score != null ? Math.min(3, Math.max(0, m.conversation_score)) / 3 : null;
  const combined = written != null && conversation != null ? (written + conversation) / 2 : written ?? conversation;
  return { position: c.position, written, conversation, combined, written_complete: have.length === c.rubric.length && c.rubric.length > 0 };
}

/** The test, out of 100: the weighted mean of the cases that have any marks. */
export function scoreTest(cases: ScoreCaseInput[], marks: ScoreMarkInput[]): TestScore {
  const byPos = new Map(marks.map((m) => [m.position, m]));
  const scored = cases.map((c) => scoreCase(c, byPos.get(c.position)));
  const marked = scored.filter((s) => s.combined != null);
  const weightOf = (p: number) => cases.find((c) => c.position === p)?.weight ?? 1;
  let total: number | null = null;
  if (marked.length) {
    const w = marked.reduce((s, x) => s + weightOf(x.position), 0);
    total = Math.round((marked.reduce((s, x) => s + x.combined! * weightOf(x.position), 0) / w) * 100);
  }
  return { total, cases: scored, complete: scored.length > 0 && scored.every((s) => s.written_complete && s.conversation != null) };
}

/** The candidate's score: the mean of the markers who gave a verdict, or else of anyone with marks. */
export function combineScores(people: { total: number | null; has_verdict: boolean }[]): { score: number | null; basis: 'verdicts' | 'marks' | 'none'; n: number; spread: number | null } {
  const withVerdict = people.filter((p) => p.has_verdict && p.total != null);
  const pick = withVerdict.length ? withVerdict : people.filter((p) => p.total != null);
  if (!pick.length) return { score: null, basis: 'none', n: 0, spread: null };
  const totals = pick.map((p) => p.total!);
  return {
    score: Math.round(totals.reduce((a, b) => a + b, 0) / totals.length), basis: withVerdict.length ? 'verdicts' : 'marks', n: pick.length,
    spread: totals.length > 1 ? Math.max(...totals) - Math.min(...totals) : null,
  };
}

export interface PrecheckEvidence { criterion: string; label: string; score: number; quote: string; quote_found: boolean; reason: string }
export interface PrecheckReview { suggested: Record<string, number>; evidence: PrecheckEvidence[]; follow_ups: string[]; summary: string }

const squash = (t: string) => t.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim();

/**
 * The AI's suggested marks in a safe shape: only this case's criteria, each score held to
 * 0..its maximum, and every quote checked against the answer (a quote the answer doesn't
 * contain is flagged, so nobody marks on words the candidate never wrote).
 */
export function normalizePrecheck(raw: unknown, rubric: Criterion[], answer: string): PrecheckReview {
  const o = (raw ?? {}) as Record<string, unknown>;
  const list = Array.isArray(o.evidence) ? o.evidence : [];
  const hay = squash(answer);
  const evidence: PrecheckEvidence[] = [];
  const suggested: Record<string, number> = {};
  for (const r of rubric) {
    const e = (list.find((x) => (x as { criterion?: unknown })?.criterion === r.id) ?? null) as Record<string, unknown> | null;
    if (!e) continue;
    const score = Math.max(0, Math.min(r.max, Math.round(Number(e.score) || 0)));
    const quote = str(e.quote).trim().slice(0, 600);
    const q = squash(quote.replace(/^["'\u201c]|["'\u201d]$/g, '').replace(/\.\.\.|\u2026/g, ' '));
    // The opening of the quote (up to 80 characters) must appear in the answer as written.
    const found = q.length >= 8 && hay.includes(q.slice(0, 80));
    suggested[r.id] = score;
    evidence.push({ criterion: r.id, label: r.label, score, quote, quote_found: found, reason: str(e.reason).trim().slice(0, 800) });
  }
  const follow_ups = (Array.isArray(o.follow_ups) ? o.follow_ups : []).map((f) => str(f).trim().slice(0, 400)).filter(Boolean).slice(0, 6);
  return { suggested, evidence, follow_ups, summary: str(o.summary).trim().slice(0, 1200) };
}
