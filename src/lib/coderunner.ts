import type { Env } from '../types';
import { addColumnTo, ensureOnce } from './db';

/**
 * Running code in any language on Hevo's own code-running server (docs/CODE-RUNNER.md).
 *
 * Talo runs Python, JavaScript and SQL in the candidate's browser. Java, C++, C#, Go and
 * the rest need a real machine. That machine is a self-hosted Piston server
 * (https://github.com/engineer-man/piston, open source) behind a small proxy that checks a
 * key, on a free VM (runner/ in this repo has the setup). Talo calls its /api/v2/execute.
 *
 * Off until CODE_RUNNER_URL and CODE_RUNNER_KEY are set (both secrets). When off, or the
 * server doesn't answer, nothing breaks: answers in those languages are AI-marked as before.
 *
 * Program tests (any language): a DSA or Python question can have
 *   io_examples  shown to candidates, who can run their program on them during the test;
 *   io_tests     hidden, staff only: checked on the server after the test (code_checks).
 * Both use the same text format: one test per block, blocks separated by a line "===",
 * each block the input, a line "---", then the expected output.
 */
export const RUNNER_LANGS: Record<string, { piston: string; file: string }> = {
  python: { piston: 'python', file: 'main.py' },
  java: { piston: 'java', file: 'Main.java' },
  cpp: { piston: 'c++', file: 'main.cpp' },
  c: { piston: 'c', file: 'main.c' },
  javascript: { piston: 'javascript', file: 'main.js' },
  typescript: { piston: 'typescript', file: 'main.ts' },
  csharp: { piston: 'csharp', file: 'Main.cs' },
  go: { piston: 'go', file: 'main.go' },
  kotlin: { piston: 'kotlin', file: 'Main.kt' },
  ruby: { piston: 'ruby', file: 'main.rb' },
};
export const IO_LIMITS = { maxTests: 8, maxExamples: 3, maxBlockChars: 4000, maxCodeChars: 30000, maxOutputChars: 8000 };
const RUN_TIMEOUT_MS = 3000, COMPILE_TIMEOUT_MS = 10000, FETCH_TIMEOUT_MS = 20000;

export function runnerOn(env: Env): boolean {
  return !!runnerBase(env) && String(env.CODE_RUNNER_KEY || '').length >= 16;
}
function runnerBase(env: Env): string | null {
  const u = String(env.CODE_RUNNER_URL || '').trim().replace(/\/+$/, '');
  return /^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(u) ? u : null;
}
export function runnerLang(lang: string | null | undefined): boolean {
  return !!lang && Object.prototype.hasOwnProperty.call(RUNNER_LANGS, lang);
}

export interface RunResult { ok: boolean; stdout: string; stderr: string; exitCode: number | null; compileError: string | null; timedOut: boolean; error: string | null }

/** Runs one program once. Never throws: a server problem comes back as `error`. */
export async function runProgram(env: Env, lang: string, code: string, stdin: string): Promise<RunResult> {
  const fail = (error: string): RunResult => ({ ok: false, stdout: '', stderr: '', exitCode: null, compileError: null, timedOut: false, error });
  const base = runnerBase(env);
  const l = RUNNER_LANGS[lang];
  if (!base || !l) return fail('Code running is not set up for this language.');
  let res: Response;
  try {
    res = await fetch(`${base}/api/v2/execute`, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.CODE_RUNNER_KEY}` },
      body: JSON.stringify({
        language: l.piston, version: '*', files: [{ name: l.file, content: code }], stdin,
        run_timeout: RUN_TIMEOUT_MS, compile_timeout: COMPILE_TIMEOUT_MS, run_memory_limit: 256_000_000, compile_memory_limit: 512_000_000,
      }),
    });
  } catch {
    return fail('The code-running server did not answer. Try again in a moment.');
  }
  if (res.status === 429) return fail('The code-running server is busy. Try again in a few seconds.');
  if (!res.ok) return fail(`The code-running server refused the run (${res.status}).`);
  type Stage = { stdout?: string; stderr?: string; code?: number | null; signal?: string | null; output?: string; status?: string | null } | undefined;
  const body = await res.json<{ run?: Stage; compile?: Stage; message?: string }>().catch(() => null);
  if (!body || !body.run) return fail(body?.message ? `The code-running server: ${String(body.message).slice(0, 200)}` : 'The code-running server sent an answer Talo could not read.');
  const cut = (s: unknown) => String(s ?? '').slice(0, IO_LIMITS.maxOutputChars);
  const compile = body.compile;
  const compileError = compile && compile.code !== 0 && compile.code != null ? cut(compile.stderr || compile.output || 'Compilation failed.') : null;
  // Piston: status TO = time limit; a SIGKILL also means a limit (time or memory) was hit.
  const killed = body.run.status === 'TO' || compile?.status === 'TO' || body.run.signal === 'SIGKILL' || compile?.signal === 'SIGKILL';
  return {
    ok: !compileError && body.run.code === 0 && !killed,
    stdout: cut(body.run.stdout), stderr: cut(body.run.stderr),
    exitCode: typeof body.run.code === 'number' ? body.run.code : null,
    compileError, timedOut: killed, error: null,
  };
}

/** Output comparison for program tests: ignores trailing spaces on each line and blank lines at the end. */
export function sameOutput(expected: string, got: string): boolean {
  const norm = (s: string) => s.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
  return norm(expected) === norm(got);
}

export interface IoTest { input: string; expected: string }
export function parseIoTests(text: string | null | undefined): IoTest[] {
  const t = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!t) return [];
  return t.split(/\n===[ \t]*\n/).map((block) => {
    const lines = block.split('\n');
    const k = lines.findIndex((l) => /^---[ \t]*$/.test(l));
    if (k < 0) return null;
    const input = lines.slice(0, k).join('\n');
    return { input: input ? `${input}\n` : '', expected: lines.slice(k + 1).join('\n') };
  }).filter((x): x is IoTest => !!x);
}
/** Validates program tests or examples typed by a manager. */
export function cleanIoTests(v: unknown, max: number): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v == null) return { ok: true, value: null };
  if (typeof v !== 'string') return { ok: false, error: 'Program tests must be text.' };
  const text = v.replace(/\r\n?/g, '\n').trim();
  if (!text) return { ok: true, value: null };
  const blocks = text.split(/\n===[ \t]*\n/);
  if (blocks.length > max) return { ok: false, error: `At most ${max} tests, separated by a line ===.` };
  if (blocks.some((b) => b.length > IO_LIMITS.maxBlockChars)) return { ok: false, error: `Each test must be under ${IO_LIMITS.maxBlockChars.toLocaleString('en-US')} characters.` };
  const bad = blocks.findIndex((b) => !/(^|\n)---[ \t]*(\n|$)/.test(b));
  if (bad >= 0) return { ok: false, error: `Test ${bad + 1} needs a line --- between the input and the expected output.` };
  return { ok: true, value: text };
}

export async function ensureIoCols(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'qbank.io-tests', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE question_bank ADD COLUMN io_examples TEXT');
    await addColumnTo(env.DB, 'ALTER TABLE question_bank ADD COLUMN io_tests TEXT');
    await addColumnTo(env.DB, 'ALTER TABLE question_bank ADD COLUMN data_files TEXT'); // data questions (lib/notebook.ts)
  });
}

/* ---------- a candidate's runs: counted, so one candidate can't flood the server ---------- */
export const CANDIDATE_RUN_LIMITS = { perTest: 100, minGapMs: 2000 };
async function ensureRunCount(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'code_runs', async () => {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS code_runs (candidate_id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, last_at INTEGER NOT NULL DEFAULT 0)').run();
  });
}
/** One statement: allowed (and counted) or refused with the reason. */
export async function takeCandidateRun(env: Env, candidateId: string): Promise<string | null> {
  await ensureRunCount(env);
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO code_runs (candidate_id, n, last_at) VALUES (?1, 1, ?2)
     ON CONFLICT (candidate_id) DO UPDATE SET n = n + 1, last_at = ?2 WHERE n < ?3 AND last_at <= ?2 - ?4 RETURNING n`
  ).bind(candidateId, now, CANDIDATE_RUN_LIMITS.perTest, CANDIDATE_RUN_LIMITS.minGapMs).first<{ n: number }>();
  if (row) return null;
  const cur = await env.DB.prepare('SELECT n FROM code_runs WHERE candidate_id = ?').bind(candidateId).first<{ n: number }>();
  return Number(cur?.n) >= CANDIDATE_RUN_LIMITS.perTest
    ? `You've used all ${CANDIDATE_RUN_LIMITS.perTest} runs for this test. Your answer is still saved and marked as usual.`
    : 'Wait a couple of seconds between runs.';
}
/** A Resume or Retake gives the candidate their runs back. */
export async function resetCandidateRuns(env: Env, candidateIds: string[]): Promise<void> {
  if (!candidateIds.length) return;
  await ensureRunCount(env);
  await env.DB.prepare('DELETE FROM code_runs WHERE candidate_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(candidateIds)).run();
}
