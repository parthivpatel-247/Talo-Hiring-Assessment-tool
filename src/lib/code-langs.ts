import type { Env } from '../types';
import { addColumnTo, ensureOnce } from './db';

/**
 * Programming languages for DSA answers (Support, Part 1). A DSA question can be
 * answered in any of these; the candidate picks one in the code editor and it is saved
 * with the answer (part1_answers.code_lang), shown to staff and given to the AI grader.
 * Python questions are always Python and SQL questions always SQL. Which languages can
 * also be RUN in the browser is decided in public/editor/ (Python, JavaScript, SQL).
 */
export const CODE_LANGS: Record<string, string> = {
  python: 'Python', java: 'Java', cpp: 'C++', c: 'C', javascript: 'JavaScript', typescript: 'TypeScript',
  csharp: 'C#', go: 'Go', kotlin: 'Kotlin', ruby: 'Ruby', text: 'Plain text / pseudocode',
};

export function cleanCodeLang(v: unknown): string | null {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(CODE_LANGS, v) ? v : null;
}

/** The language an answer is in: the candidate's choice for DSA, else the question's. */
export function answerLang(category: string, codeLang: string | null | undefined): string | null {
  if (category === 'sql') return 'sql';
  if (category === 'python') return 'python';
  if (category === 'dsa') return cleanCodeLang(codeLang) ?? null;
  return null;
}

export async function ensureCodeLangCol(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'answers.code-lang', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE part1_answers ADD COLUMN code_lang TEXT');
  });
}
