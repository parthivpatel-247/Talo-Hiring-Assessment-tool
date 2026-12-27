import type { Env } from '../types';
import { addColumnTo, ensureOnce } from './db';

/**
 * Multiple-choice questions (Support, Part 1): type "mcq" in the question bank.
 *
 * A question has 2 to 6 options and one right answer. The candidate sees the options,
 * never which is right; their answer is stored as the option's number ("0", "1", …),
 * and marking is instant and free (no AI): full marks for the right option, else 0.
 */

export const MCQ = 'mcq';
export const MCQ_LIMITS = { minOptions: 2, maxOptions: 6, maxOptionChars: 500 };

export async function ensureMcqCols(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'qbank.mcq', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE question_bank ADD COLUMN options_json TEXT');
    await addColumnTo(env.DB, 'ALTER TABLE question_bank ADD COLUMN correct_option INTEGER');
  });
}

/**
 * The Support question bank was created with CHECK (category IN ('sql','python','dsa',
 * 'scenario')), which SQLite can't alter. The first time a manager adds a multiple-
 * choice question, this rebuilds the table with 'mcq' added to that list, keeping
 * every column (including those the Worker added later), every row and every index,
 * in one transaction: if any step fails, nothing changes. A database that already
 * allows 'mcq', or has no such check, is left alone. Nothing runs until then.
 */
export async function ensureMcqAllowed(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'qbank.mcq-check', async () => {
    const t = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'question_bank'").first<{ sql: string }>();
    if (!t?.sql) return;
    const m = /CHECK\s*\(\s*category\s+IN\s*\(([^)]*)\)\s*\)/i.exec(t.sql);
    if (!m || /'mcq'/.test(m[1])) return;
    const create = t.sql.replace(m[0], m[0].replace(m[1], `${m[1]},'mcq'`));
    const cols = ((await env.DB.prepare('PRAGMA table_info(question_bank)').all<{ name: string }>()).results ?? []).map((c) => `"${c.name.replace(/"/g, '""')}"`).join(', ');
    // Indexes and triggers go with the old table; they are made again on the new one.
    const indexes = ((await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = 'question_bank' AND sql IS NOT NULL ORDER BY type").all<{ sql: string }>()).results ?? []).map((r) => r.sql);
    const before = Number((await env.DB.prepare('SELECT COUNT(*) AS n FROM question_bank').first<{ n: number }>())?.n) || 0;
    await env.DB.batch([
      // Answers and assignments point at question ids. The rows are held aside, the
      // table is made again under its own name with the wider check, and the rows go
      // back with the same ids, so every reference is satisfied again before the
      // transaction ends (foreign keys are checked at the end, not per statement).
      env.DB.prepare('PRAGMA defer_foreign_keys = ON'),
      env.DB.prepare('DROP TABLE IF EXISTS question_bank_mcq_hold'),
      env.DB.prepare(`CREATE TABLE question_bank_mcq_hold AS SELECT rowid AS hold_rowid, ${cols} FROM question_bank`),
      env.DB.prepare('DROP TABLE question_bank'),
      env.DB.prepare(create),
      // Same order as before: "Every candidate" questions are ordered by created_at, rowid.
      env.DB.prepare(`INSERT INTO question_bank (${cols}) SELECT ${cols} FROM question_bank_mcq_hold ORDER BY hold_rowid`),
      env.DB.prepare('DROP TABLE question_bank_mcq_hold'),
      ...indexes.map((sql) => env.DB.prepare(sql)),
    ]);
    const after = Number((await env.DB.prepare('SELECT COUNT(*) AS n FROM question_bank').first<{ n: number }>())?.n) || 0;
    if (after !== before) throw new Error(`Question bank rebuild kept ${after} of ${before} questions.`);
    console.log(`Question bank now allows multiple choice (${before} questions kept).`);
  });
}

export const letter = (i: number) => String.fromCharCode(65 + i);

/** Checks the options and the right answer typed in the admin or a bulk import. */
export function validateMcq(options: unknown, correct: unknown): { ok: true; options: string[]; correct: number } | { ok: false; error: string } {
  if (!Array.isArray(options)) return { ok: false, error: `A multiple-choice question needs ${MCQ_LIMITS.minOptions} to ${MCQ_LIMITS.maxOptions} options.` };
  const list = options.map((o) => (typeof o === 'string' ? o.trim() : '')).filter((o) => o.length > 0);
  if (list.length !== options.length) return { ok: false, error: 'Every option needs some text.' };
  if (list.length < MCQ_LIMITS.minOptions || list.length > MCQ_LIMITS.maxOptions) return { ok: false, error: `A multiple-choice question needs ${MCQ_LIMITS.minOptions} to ${MCQ_LIMITS.maxOptions} options.` };
  if (list.some((o) => o.length > MCQ_LIMITS.maxOptionChars)) return { ok: false, error: `Keep each option under ${MCQ_LIMITS.maxOptionChars} characters.` };
  if (new Set(list.map((o) => o.toLowerCase())).size !== list.length) return { ok: false, error: 'Two options are the same.' };
  const c = typeof correct === 'number' ? correct : typeof correct === 'string' && /^\d+$/.test(correct) ? Number(correct) : NaN;
  if (!Number.isInteger(c) || c < 0 || c >= list.length) return { ok: false, error: 'Choose which option is right.' };
  return { ok: true, options: list, correct: c };
}

export function parseOptions(json: string | null | undefined): string[] {
  try {
    const v = json ? JSON.parse(json) : [];
    return Array.isArray(v) ? v.filter((o): o is string => typeof o === 'string') : [];
  } catch { return []; }
}

/** The stored answer: "" (none) or a valid option number; anything else is refused. */
export function validChoice(text: string, optionCount: number): boolean {
  if (text === '') return true;
  if (!/^\d$/.test(text)) return false;
  return Number(text) < optionCount;
}

/** Instant marking. */
export function markMcq(answerText: string | null, options: string[], correct: number | null, maxMarks: number): { score: number; reasoning: string; deductions: { reason: string; marks: number }[] } {
  const right = correct != null && correct >= 0 && correct < options.length ? correct : null;
  const rightLabel = right == null ? 'not set' : `${letter(right)}. ${options[right]}`;
  if (right == null) return { score: 0, reasoning: 'This question has no right answer set, so it scores 0. Set one in the question bank and grade again.', deductions: [{ reason: 'No right answer set', marks: maxMarks }] };
  const a = (answerText ?? '').trim();
  if (a === '' || !validChoice(a, options.length)) return { score: 0, reasoning: `No option chosen. The right answer is ${rightLabel}.`, deductions: [{ reason: 'No answer', marks: maxMarks }] };
  const chose = Number(a);
  if (chose === right) return { score: maxMarks, reasoning: `Chose ${letter(chose)}, the right answer.`, deductions: [] };
  return { score: 0, reasoning: `Chose ${letter(chose)}. ${options[chose]}. The right answer is ${rightLabel}.`, deductions: [{ reason: 'Wrong option', marks: maxMarks }] };
}

/** How an answer reads in the admin and the export: "B. The option text". */
export function choiceLabel(answerText: string | null, optionsJson: string | null): string {
  const opts = parseOptions(optionsJson);
  const a = (answerText ?? '').trim();
  if (!a || !validChoice(a, opts.length)) return '';
  return `${letter(Number(a))}. ${opts[Number(a)]}`;
}
