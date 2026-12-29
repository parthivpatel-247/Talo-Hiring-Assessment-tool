import type { Env } from '../types';
import { addColumnTo, ensureOnce } from './db';

/**
 * Python check (Support, candidate detail): the reviewer runs a candidate's Python answer
 * against the question's test inputs, in their own browser (public/pycheck/). The server
 * only stores the inputs, as an admin-only field on the question; candidates never get it.
 *
 * Test inputs: one test per line, written as the arguments of a call, e.g.
 *   [1, 2, 2, 3]
 *   "a b  c", 2
 * The answer to compare with is what the question's reference answer returns for the same
 * arguments. A line can give it instead, after " -> ":  [3, 1, 2] -> [1, 2, 3]
 * Lines starting with # are notes.
 */
export const TEST_INPUT_LIMITS = { maxChars: 5000, maxTests: 20, maxLineChars: 1000 };
export const PYCHECK_CATEGORIES = new Set(['python', 'dsa']);

export async function ensureTestInputsCol(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'qbank.test-inputs', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE question_bank ADD COLUMN test_inputs TEXT');
  });
}

/** Clean test inputs, or an error to show. Empty means "none". */
export function cleanTestInputs(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v == null) return { ok: true, value: null };
  if (typeof v !== 'string') return { ok: false, error: 'Test inputs must be text.' };
  const text = v.replace(/\r\n?/g, '\n').trim();
  if (!text) return { ok: true, value: null };
  if (text.length > TEST_INPUT_LIMITS.maxChars) return { ok: false, error: `Test inputs must be under ${TEST_INPUT_LIMITS.maxChars.toLocaleString('en-US')} characters.` };
  const tests = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (tests.length > TEST_INPUT_LIMITS.maxTests) return { ok: false, error: `At most ${TEST_INPUT_LIMITS.maxTests} tests (one per line).` };
  if (tests.some((l) => l.length > TEST_INPUT_LIMITS.maxLineChars)) return { ok: false, error: `Each test must be under ${TEST_INPUT_LIMITS.maxLineChars} characters.` };
  return { ok: true, value: text };
}

/**
 * Hidden datasets on a SQL question (Auto-check on hidden tests): extra sample tables, as
 * Markdown tables like the sample data, one dataset after another separated by a line
 * "===". The candidate's query and the model answer must give the same result on the
 * sample tables and on every dataset. Staff only, like test inputs.
 */
export const SQL_DATASET_LIMITS = { maxChars: 20000, maxDatasets: 5 };
export function cleanSqlDatasets(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v == null) return { ok: true, value: null };
  if (typeof v !== 'string') return { ok: false, error: 'Hidden datasets must be text.' };
  const text = v.replace(/\r\n?/g, '\n').trim();
  if (!text) return { ok: true, value: null };
  if (text.length > SQL_DATASET_LIMITS.maxChars) return { ok: false, error: `Hidden datasets must be under ${SQL_DATASET_LIMITS.maxChars.toLocaleString('en-US')} characters.` };
  const sets = text.split(/^\s*===+\s*$/m).map((s) => s.trim()).filter(Boolean);
  if (sets.length > SQL_DATASET_LIMITS.maxDatasets) return { ok: false, error: `At most ${SQL_DATASET_LIMITS.maxDatasets} datasets (separate them with a line "===").` };
  const bad = sets.findIndex((s) => !/^\s*\|.*\|\s*$/m.test(s));
  if (bad >= 0) return { ok: false, error: `Dataset ${bad + 1} has no table: write tables like the sample data (| col | col |).` };
  return { ok: true, value: text };
}

/**
 * Examples candidates can run (Support, Python and DSA questions): shown to candidates,
 * who can run their own answer on them during the test (public/app.js, in their browser).
 * Every line needs its expected value ("args -> expected"): candidates never get the
 * reference answer. Empty = no Run button. Unlike test inputs, these are not secret.
 */
export const RUN_EXAMPLE_LIMITS = { maxChars: 2000, maxTests: 8, maxLineChars: 300 };

export async function ensureRunExamplesCol(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'qbank.run-examples', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE question_bank ADD COLUMN run_examples TEXT');
  });
}

export function cleanRunExamples(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v == null) return { ok: true, value: null };
  if (typeof v !== 'string') return { ok: false, error: 'Examples must be text.' };
  const text = v.replace(/\r\n?/g, '\n').trim();
  if (!text) return { ok: true, value: null };
  if (text.length > RUN_EXAMPLE_LIMITS.maxChars) return { ok: false, error: `Examples must be under ${RUN_EXAMPLE_LIMITS.maxChars.toLocaleString('en-US')} characters.` };
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (lines.length > RUN_EXAMPLE_LIMITS.maxTests) return { ok: false, error: `At most ${RUN_EXAMPLE_LIMITS.maxTests} examples (one per line).` };
  if (lines.some((l) => l.length > RUN_EXAMPLE_LIMITS.maxLineChars)) return { ok: false, error: `Each example must be under ${RUN_EXAMPLE_LIMITS.maxLineChars} characters.` };
  const bad = lines.find((l) => l.lastIndexOf(' -> ') <= 0);
  if (bad) return { ok: false, error: `Each example needs its answer after " -> ", e.g. [1, 2, 2] -> [1, 2]. This one doesn't: ${bad.slice(0, 80)}` };
  return { ok: true, value: text };
}
