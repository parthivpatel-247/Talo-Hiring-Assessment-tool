import type { Env } from '../types';
import { json } from '../lib/auth';
import { addColumnTo, ensureOnce } from '../lib/db';
import { ensureTestInputsCol } from '../lib/pycheck';
import { ensureCodeLangCol } from '../lib/code-langs';
import { runnerOn, runProgram, parseIoTests, sameOutput, ensureIoCols, RUNNER_LANGS, IO_LIMITS } from '../lib/coderunner';

/**
 * Auto-check on hidden tests (Support), run in a staff member's browser:
 *  - Python answers (Python questions, and DSA answers written in Python) on the
 *    question's staff-only test inputs (public/pycheck/, the same runner as the Python check);
 *  - DSA answers written in JavaScript on the same test inputs, with the expected values
 *    from the Python model answer (public/admin/hiddentests.js, public/jsrun/);
 *  - SQL answers on the sample tables and on each hidden dataset in the question's test
 *    inputs (Markdown tables, datasets separated by "==="), against the model answer.
 * The result is stored here. Grading then gives it to the AI as evidence, so marks follow
 * what the code actually does. The server never runs code (Free plan: no sandbox, and
 * about 10 ms of CPU per request).
 *
 * A result belongs to one version of the answer (part1_answers.updated_at): if the
 * candidate's answer changes (Resume, Retake), the old result no longer counts.
 *
 *   GET  /api/admin/code-checks/pending   answers still to check (up to 25), with the code
 *   POST /api/admin/code-checks           { results: [{ candidateId, questionId, version, passed, total, summary }] }
 *   GET  /api/admin/code-checks/status    { pending, done, serverPending }
 *   POST /api/admin/code-checks/run-server  checks up to 3 answers on the code-running server (program tests, any language)
 */
const BATCH = 25;
const PYTHON_ANSWER = `(qb.category = 'python' OR (qb.category = 'dsa' AND (a.code_lang = 'python' OR (a.code_lang IS NULL AND a.answer_text LIKE '%def %'))))`;
const JS_ANSWER = `(qb.category = 'dsa' AND a.code_lang = 'javascript')`;
const HAS_TESTS = `TRIM(COALESCE(qb.test_inputs, '')) <> ''`;
/** Which answers can be checked, and how: Python or JavaScript with test inputs; SQL with sample tables and a model answer or expected output. */
const CHECKABLE = `((${PYTHON_ANSWER} AND ${HAS_TESTS}) OR (${JS_ANSWER} AND ${HAS_TESTS})
  OR (qb.category = 'sql' AND TRIM(COALESCE(qb.sample_data, '')) <> '' AND (TRIM(COALESCE(qb.reference_answer, '')) <> '' OR TRIM(COALESCE(qb.expected_output, '')) <> '')))`;
const KIND = `CASE WHEN qb.category = 'sql' THEN 'sql' WHEN ${JS_ANSWER} THEN 'javascript' ELSE 'python' END`;
const FINISHED = `c.status IN ('submitted', 'evaluated', 'shortlisted', 'rejected')`;
/** Program tests on the code-running server (any language): only answers the browser can't check. */
const IO_LANG = `COALESCE(a.code_lang, CASE WHEN qb.category = 'python' THEN 'python' END)`;
const IO_ANSWER = `(qb.category IN ('python', 'dsa') AND TRIM(COALESCE(qb.io_tests, '')) <> ''
  AND NOT ((${PYTHON_ANSWER} OR ${JS_ANSWER}) AND ${HAS_TESTS})
  AND ${IO_LANG} IN (${Object.keys(RUNNER_LANGS).map((l) => `'${l}'`).join(', ')}))`;
const SERVER_BATCH = 3;

export async function ensureCodeChecks(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'code_checks.quality', async () => {
    await ensureCodeChecksTable(env);
    // Code quality (Python, staff only): a rough 0–5 score and its notes, from reading the code.
    const cols = new Set(((await env.DB.prepare('PRAGMA table_info(code_checks)').all<{ name: string }>()).results ?? []).map((c) => c.name));
    if (!cols.has('quality')) await addColumnTo(env.DB, 'ALTER TABLE code_checks ADD COLUMN quality REAL');
    if (!cols.has('quality_notes')) await addColumnTo(env.DB, 'ALTER TABLE code_checks ADD COLUMN quality_notes TEXT');
  });
}
async function ensureCodeChecksTable(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'code_checks', async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS code_checks (
         candidate_id TEXT NOT NULL,
         question_id TEXT NOT NULL,
         answer_version TEXT NOT NULL,
         passed INTEGER NOT NULL,
         total INTEGER NOT NULL,
         summary TEXT,
         checked_by TEXT,
         checked_at TEXT NOT NULL DEFAULT (datetime('now')),
         PRIMARY KEY (candidate_id, question_id))`
    ).run();
  });
}

const pendingSql = (select: string, tail = '', which = CHECKABLE) => `
  SELECT ${select}
    FROM part1_answers a
    JOIN question_bank qb ON qb.id = a.question_id
    JOIN candidates c ON c.id = a.candidate_id
    LEFT JOIN code_checks cc ON cc.candidate_id = a.candidate_id AND cc.question_id = a.question_id AND cc.answer_version = a.updated_at
   WHERE ${FINISHED} AND ${which}
     AND TRIM(COALESCE(a.answer_text, '')) <> ''
     AND cc.candidate_id IS NULL ${tail}`;

/** Hidden-test results for one candidate's current answers, for the grader: question id → text. */
export async function codeCheckEvidence(env: Env, candidateId: string): Promise<Map<string, string>> {
  await ensureCodeChecks(env);
  const rows = (await env.DB.prepare(
    `SELECT cc.question_id, cc.passed, cc.total, cc.summary FROM code_checks cc
       JOIN part1_answers a ON a.candidate_id = cc.candidate_id AND a.question_id = cc.question_id AND a.updated_at = cc.answer_version
      WHERE cc.candidate_id = ?`
  ).bind(candidateId).all<{ question_id: string; passed: number; total: number; summary: string | null }>()).results ?? [];
  return new Map(rows.map((r) => [r.question_id,
    `${r.passed} of ${r.total} hidden tests gave the same result as the model answer${r.summary ? ` (per test: ${r.summary})` : ''}.`]));
}

export async function handleCodeCheckRoute(request: Request, env: Env, path: string, who: () => Promise<string>): Promise<Response | null> {
  if (!path.startsWith('/api/admin/code-checks')) return null;
  await ensureCodeChecks(env);
  await ensureTestInputsCol(env);
  await ensureCodeLangCol(env);
  await ensureIoCols(env);
  const server = runnerOn(env);
  if (path === '/api/admin/code-checks/status' && request.method === 'GET') {
    const [p, d, s] = await env.DB.batch([
      env.DB.prepare(pendingSql('COUNT(*) AS n')),
      env.DB.prepare('SELECT COUNT(*) AS n FROM code_checks'),
      env.DB.prepare(server ? pendingSql('COUNT(*) AS n', '', IO_ANSWER) : 'SELECT 0 AS n'),
    ]);
    const n = (r: D1Result) => Number((r.results?.[0] as { n: number })?.n) || 0;
    return json({ pending: n(p), done: n(d), serverPending: n(s), server });
  }
  // Program tests on Hevo's code-running server: a few answers per call, so one request
  // stays inside the Free plan's 50 outgoing calls (3 answers × 8 tests at most).
  if (path === '/api/admin/code-checks/run-server' && request.method === 'POST') {
    if (!server) return json({ error: 'The code-running server is not set up (CODE_RUNNER_URL, CODE_RUNNER_KEY).' }, { status: 409 });
    const rows = (await env.DB.prepare(pendingSql(
      `a.candidate_id AS candidateId, a.question_id AS questionId, a.updated_at AS version, a.answer_text AS code, ${IO_LANG} AS lang, qb.io_tests AS tests`,
      'ORDER BY a.candidate_id, a.question_id LIMIT ?', IO_ANSWER
    )).bind(SERVER_BATCH).all<{ candidateId: string; questionId: string; version: string; code: string; lang: string; tests: string }>()).results ?? [];
    const by = await who();
    const stmts: D1PreparedStatement[] = [];
    let unreachable = 0;
    for (const r of rows) {
      const tests = parseIoTests(r.tests).slice(0, IO_LIMITS.maxTests);
      if (!tests.length) continue;
      const marks: string[] = [];
      let passed = 0, down = false;
      for (let i = 0; i < tests.length; i++) {
        const out = await runProgram(env, r.lang, r.code, tests[i].input);
        if (out.error) { down = true; break; }
        if (out.compileError) { marks.push(`all ✗ (doesn't compile: ${out.compileError.split('\n')[0].slice(0, 120)})`); break; }
        const ok = out.ok && sameOutput(tests[i].expected, out.stdout);
        if (ok) passed++;
        marks.push(`${i + 1} ${ok ? '✓' : `✗ (${out.timedOut ? 'too slow' : out.exitCode !== 0 ? `error: ${(out.stderr.split('\n').find((l) => l.trim()) || 'crashed').slice(0, 80)}` : 'wrong output'})`}`);
      }
      if (down) { unreachable++; break; } // the server is down: leave the rest pending
      stmts.push(env.DB.prepare(
        `INSERT INTO code_checks (candidate_id, question_id, answer_version, passed, total, summary, checked_by)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM part1_answers WHERE candidate_id = ? AND question_id = ? AND updated_at = ?)
         ON CONFLICT (candidate_id, question_id) DO UPDATE SET answer_version = excluded.answer_version, passed = excluded.passed,
           total = excluded.total, summary = excluded.summary, checked_by = excluded.checked_by, checked_at = datetime('now'), quality = NULL, quality_notes = NULL`
      ).bind(r.candidateId, r.questionId, r.version, passed, tests.length, `${RUNNER_LANGS[r.lang] ? r.lang : ''}: ${marks.join(', ')}`.slice(0, 600), `${by} (code server)`, r.candidateId, r.questionId, r.version));
    }
    if (stmts.length) await env.DB.batch(stmts);
    const left = await env.DB.prepare(pendingSql('COUNT(*) AS n', '', IO_ANSWER)).first<{ n: number }>();
    if (unreachable && !stmts.length) return json({ error: 'The code-running server did not answer. Try again later.', remaining: Number(left?.n) || 0 }, { status: 502 });
    return json({ ok: true, checked: stmts.length, remaining: Number(left?.n) || 0 });
  }
  if (path === '/api/admin/code-checks/pending' && request.method === 'GET') {
    const rows = (await env.DB.prepare(pendingSql(
      `a.candidate_id AS candidateId, a.question_id AS questionId, a.updated_at AS version, a.answer_text AS code, qb.reference_answer AS reference, qb.test_inputs AS testInputs,
       ${KIND} AS kind, CASE WHEN qb.category = 'sql' THEN qb.sample_data END AS sampleData, CASE WHEN qb.category = 'sql' THEN qb.expected_output END AS expectedOutput`,
      'ORDER BY a.candidate_id, a.question_id LIMIT ?'
    )).bind(BATCH).all()).results ?? [];
    return json({ items: rows });
  }
  if (path === '/api/admin/code-checks' && request.method === 'POST') {
    const b = await request.json<{ results?: unknown }>().catch(() => ({} as { results?: unknown }));
    if (!Array.isArray(b.results) || !b.results.length || b.results.length > 50) return json({ error: 'Send 1 to 50 results.' }, { status: 400 });
    const by = await who();
    const stmts = [];
    for (const r of b.results as Record<string, unknown>[]) {
      const passed = Number(r.passed), total = Number(r.total);
      if (typeof r.candidateId !== 'string' || typeof r.questionId !== 'string' || typeof r.version !== 'string'
        || !Number.isInteger(passed) || !Number.isInteger(total) || total < 1 || total > 20 || passed < 0 || passed > total) {
        return json({ error: 'Each result needs candidateId, questionId, version, and whole numbers passed ≤ total (1 to 20).' }, { status: 400 });
      }
      const summary = typeof r.summary === 'string' ? r.summary.slice(0, 600) : null;
      const q = Number(r.quality);
      const quality = r.quality != null && Number.isFinite(q) && q >= 0 && q <= 5 ? Math.round(q * 2) / 2 : null;
      const qualityNotes = quality != null && typeof r.qualityNotes === 'string' ? r.qualityNotes.slice(0, 600) : null;
      // Stored only for the answer as it is now (same version); a stale result is ignored.
      stmts.push(env.DB.prepare(
        `INSERT INTO code_checks (candidate_id, question_id, answer_version, passed, total, summary, checked_by, quality, quality_notes)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM part1_answers WHERE candidate_id = ? AND question_id = ? AND updated_at = ?)
         ON CONFLICT (candidate_id, question_id) DO UPDATE SET answer_version = excluded.answer_version, passed = excluded.passed,
           total = excluded.total, summary = excluded.summary, checked_by = excluded.checked_by, checked_at = datetime('now'),
           quality = excluded.quality, quality_notes = excluded.quality_notes`
      ).bind(r.candidateId, r.questionId, r.version, passed, total, summary, by, quality, qualityNotes, r.candidateId, r.questionId, r.version));
    }
    const res = await env.DB.batch(stmts);
    return json({ ok: true, saved: res.reduce((n, x) => n + (x.meta?.changes ? 1 : 0), 0) });
  }
  return null;
}
