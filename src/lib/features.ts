import type { Env } from '../types';
import { isDocs } from './team';
import { addColumn, ensureOnce } from './db';

/**
 * Assessment settings that give BOTH sites the same features. Each one is a switch a
 * manager sets in admin (Resumes → Assessment settings). The defaults keep each site
 * working exactly as it did before the switch existed:
 *
 *   feature                         support default        writers
 *   ------------------------------  ---------------------  -------------------------
 *   Two parts (Part 2 open book)    off                    always on (built in)
 *   Chosen questions last           off                    always on (built in)
 *   Word limit per answer           1,000 words default    per part (built in)
 *   AI-likelihood on every answer   off                    off (Part 2: always on)
 *   AI interview guide on shortlist on                     off
 *
 * A change applies to candidates who START after it is saved: the two-part switch is
 * copied onto each attempt when its Part 1 starts (attempts.two_part), so switching
 * it mid-drive never changes a test that is already running.
 */
export interface Features {
  twoPart: boolean;
  part2Questions: number;
  part2Minutes: number;
  pinnedLast: boolean;
  wordLimit: number;
  aiLikelihoodAll: boolean;
  interviewGuide: boolean;
  /** Support: candidates can run their SQL and Python in the test (their browser; no marking). */
  runCode: boolean;
}

export const FEATURE_LIMITS = {
  minQuestions: 1, maxQuestions: 20,
  minMinutes: 5, maxMinutes: 240,
  minWords: 50, maxWords: 10000,
};

const KEYS = {
  twoPart: 'feat_two_part',
  part2Questions: 'feat_part2_questions',
  part2Minutes: 'feat_part2_minutes',
  pinnedLast: 'feat_pinned_last',
  wordLimit: 'feat_word_limit',
  aiLikelihoodAll: 'feat_ai_all',
  interviewGuide: 'feat_interview',
  runCode: 'feat_run_code',
} as const;

function defaults(env: Env): Features {
  const docs = isDocs(env);
  const p2min = Number(env.PART2_DURATION_MINUTES);
  return {
    twoPart: docs,
    part2Questions: 2,
    part2Minutes: Number.isFinite(p2min) && p2min >= 5 && p2min <= 240 ? Math.round(p2min) : 30,
    pinnedLast: docs,
    wordLimit: 1000,
    aiLikelihoodAll: false,
    interviewGuide: !docs,
    runCode: false,
  };
}

const bool = (v: string | undefined, d: boolean) => (v === '1' ? true : v === '0' ? false : d);
function int(v: string | undefined, d: number, lo: number, hi: number): number {
  const n = Number(v);
  return v != null && v !== '' && Number.isInteger(n) && n >= lo && n <= hi ? n : d;
}

export async function getFeatures(env: Env): Promise<Features> {
  const d = defaults(env);
  const saved = new Map<string, string>();
  try {
    const keys = Object.values(KEYS);
    const rows = await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`)
      .bind(...keys).all<{ key: string; value: string }>();
    for (const r of rows.results ?? []) saved.set(r.key, String(r.value));
  } catch { /* settings table not created yet: defaults */ }
  const L = FEATURE_LIMITS;
  const f: Features = {
    twoPart: bool(saved.get(KEYS.twoPart), d.twoPart),
    part2Questions: int(saved.get(KEYS.part2Questions), d.part2Questions, L.minQuestions, L.maxQuestions),
    part2Minutes: int(saved.get(KEYS.part2Minutes), d.part2Minutes, L.minMinutes, L.maxMinutes),
    pinnedLast: bool(saved.get(KEYS.pinnedLast), d.pinnedLast),
    wordLimit: int(saved.get(KEYS.wordLimit), d.wordLimit, L.minWords, L.maxWords),
    aiLikelihoodAll: bool(saved.get(KEYS.aiLikelihoodAll), d.aiLikelihoodAll),
    interviewGuide: bool(saved.get(KEYS.interviewGuide), d.interviewGuide),
    runCode: bool(saved.get(KEYS.runCode), d.runCode),
  };
  // Built into the writers' test: always on there.
  if (isDocs(env)) { f.twoPart = true; f.pinnedLast = true; f.runCode = false; }
  return f;
}

/**
 * Validates and saves the switches present in `b`. Returns an error message, or null.
 * Fields left out keep their saved value.
 */
export async function saveFeatures(env: Env, b: Record<string, unknown>): Promise<string | null> {
  const L = FEATURE_LIMITS;
  const out: [string, string][] = [];
  const flag = (k: keyof typeof KEYS, label: string): string | null => {
    if (b[k] === undefined) return null;
    if (typeof b[k] !== 'boolean') return `${label}: send true or false.`;
    out.push([KEYS[k], b[k] ? '1' : '0']);
    return null;
  };
  const whole = (k: keyof typeof KEYS, label: string, lo: number, hi: number): string | null => {
    if (b[k] === undefined) return null;
    const n = Number(b[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) return `${label} must be a whole number from ${lo} to ${hi}.`;
    out.push([KEYS[k], String(n)]);
    return null;
  };
  const docs = isDocs(env);
  const errors = [
    // Two parts and the question order are built into the writers' test.
    docs ? null : flag('twoPart', 'Two parts'),
    docs ? null : whole('part2Questions', 'Part 2 questions', L.minQuestions, L.maxQuestions),
    docs ? null : whole('part2Minutes', 'Part 2 minutes', L.minMinutes, L.maxMinutes),
    docs ? null : flag('pinnedLast', 'Chosen questions last'),
    docs ? null : whole('wordLimit', 'Word limit', L.minWords, L.maxWords),
    flag('aiLikelihoodAll', 'AI-likelihood on every answer'),
    flag('interviewGuide', 'AI interview guide'),
    docs ? null : flag('runCode', 'Candidates can run their code'),
  ].filter(Boolean) as string[];
  if (errors.length) return errors[0];
  if (!out.length) return 'Nothing to save.';
  const stmt = env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  await env.DB.batch(out.map(([k, v]) => stmt.bind(k, v)));
  return null;
}

/**
 * Support-site columns for the shared features, added on first use (a deploy works
 * before any migration is applied, as with the other self-healing columns):
 *   question_bank.part        1 = Part 1 (closed book), 2 = Part 2 (open book)
 *   question_bank.word_limit  per-question word limit (empty = the default)
 *   part2_questions.source_question_id / word_limit   the bank question a Part 2 copy came from
 *   attempts.two_part         whether this attempt has a Part 2 (fixed when Part 1 starts)
 *   part1_answers.ai_content_pct   AI-likelihood estimate (both sites)
 */
export async function ensureFeatureCols(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'features.cols', async () => {
    const cols = async (t: string) => new Set(((await env.DB.prepare(`PRAGMA table_info(${t})`).all<{ name: string }>()).results ?? []).map((c) => c.name));
    if (!isDocs(env)) {
      const qb = await cols('question_bank');
      if (!qb.has('part')) await addColumn(env, 'ALTER TABLE question_bank ADD COLUMN part INTEGER NOT NULL DEFAULT 1');
      if (!qb.has('word_limit')) await addColumn(env, 'ALTER TABLE question_bank ADD COLUMN word_limit INTEGER');
      const pq = await cols('part2_questions');
      if (!pq.has('source_question_id')) await addColumn(env, 'ALTER TABLE part2_questions ADD COLUMN source_question_id TEXT');
      if (!pq.has('word_limit')) await addColumn(env, 'ALTER TABLE part2_questions ADD COLUMN word_limit INTEGER');
      if (!pq.has('marks')) await addColumn(env, 'ALTER TABLE part2_questions ADD COLUMN marks INTEGER NOT NULL DEFAULT 5');
    }
    const at = await cols('attempts');
    if (!at.has('two_part')) await addColumn(env, 'ALTER TABLE attempts ADD COLUMN two_part INTEGER');
    const a1 = await cols('part1_answers');
    if (!a1.has('ai_content_pct')) await addColumn(env, 'ALTER TABLE part1_answers ADD COLUMN ai_content_pct REAL');
    if (!isDocs(env)) { // the writers' database has it from its migrations
      const a2 = await cols('part2_answers');
      if (!a2.has('ai_content_pct')) await addColumn(env, 'ALTER TABLE part2_answers ADD COLUMN ai_content_pct REAL');
    }
  });
}

/** Does this attempt have a Part 2? Writers: always. Support: fixed when Part 1 started,
 *  else the current switch (for a candidate who hasn't started yet). */
export function attemptTwoPart(env: Env, at: Record<string, unknown> | null | undefined, f: Features): boolean {
  if (isDocs(env)) return true;
  if (at && at.two_part != null) return Number(at.two_part) === 1;
  // Started before the switch existed: single part.
  if (at && at.part1_started_at) return false;
  return f.twoPart;
}

/** Hard server cap on an answer's size: generous for the word limit, bounded for the database. */
export function answerCharCap(wordLimit: number): number {
  return Math.max(15000, wordLimit * 10);
}
