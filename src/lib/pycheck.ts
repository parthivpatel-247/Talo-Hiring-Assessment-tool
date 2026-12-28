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
