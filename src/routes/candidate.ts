import { cleanCodeLang, ensureCodeLangCol } from '../lib/code-langs';
import { parseDataFiles } from '../lib/notebook';
import { runnerOn, runnerLang, runProgram, sameOutput, parseIoTests, ensureIoCols, takeCandidateRun, IO_LIMITS, RUNNER_LANGS } from '../lib/coderunner';
import { workspaceBrand } from '../lib/workspace-settings';
import { ensureRunExamplesCol, PYCHECK_CATEGORIES } from '../lib/pycheck';
import type { Env, Candidate } from '../types';
import { handleCandidatePhoto, photoCheckOn } from '../lib/photos';
import { handleCandidateVideo, videoOn } from '../lib/videos';
import { MCQ, ensureMcqCols, parseOptions, validChoice } from '../lib/mcq';
import { candidateCodeStep } from '../lib/candidate-code';
import { createCandidateSession, getCandidateSession, json, withCookie, clearCandidateSessionCookie, type CandidateSession } from '../lib/auth';
import { candidateSigninPaused, candidateUnknownEmail } from '../lib/ratelimit';
import { getCandidateByEmail, getCandidateById, getAttempt, ensureAttempt, newId, ensureQuestionHintCol, ensureQuestionDeletedCol } from '../lib/db';
import { assignPart1Questions, assignSupportPart2, SupportPart1TooSmall, SupportPart2TooSmall } from '../lib/randomize';
import { getFeatures, ensureFeatureCols, attemptTwoPart, answerCharCap } from '../lib/features';
import { getSupportCounts, totalQuestions } from '../lib/supportconfig';
import { startPart, heartbeat, markSubmitted, logTabSwitch, durationSeconds } from '../lib/timer';
import { isDocs } from '../lib/team';
import { notOpenMessage, extraPctOf } from '../lib/schedule';
import { rateToken } from '../lib/rating';
import { ensureReplayCol, cleanReplay, APPEND_REPLAY } from '../lib/replay';
import { handleDocsCandidateRoute, ensureDocsAttemptCols, maxPauseSeconds, testIsOpen, testWindow, candidateStage, sittingStatus, sittingRefused, bindSitting, publicAttempt } from './candidate-docs';

/**
 * CANDIDATE API — privacy rule: this endpoint set NEVER returns marks, scores,
 * correctness, reference answers, rubrics, or max-marks. Nothing about scoring
 * is sent to the browser, so it can't appear in the page, network tab, or
 * inspect element. Grading happens later, admin-side only.
 */

// The page limits each answer to its word limit (the question's own, else the default
// in Assessment settings, 1,000 words); the server enforces a hard character cap too
// (answerCharCap: at least 15,000, more for a higher limit) so a crafted request can't
// bloat the database or grading cost.

/** Support Part 2 events (pastes, typing metrics, leaving the tab) the page may send. */
const PART2_EVENT_TYPES = new Set(['tab_hidden', 'window_blur', 'fullscreen_exited', 'paste', 'metrics']);

async function requireCandidate(env: Env, request: Request): Promise<{ candidate: Candidate; session: CandidateSession } | null> {
  const session = await getCandidateSession(env, request);
  if (!session) return null;
  const candidate = (await getCandidateById(env, session.cid)) as Candidate | null;
  if (!candidate || candidate.access_revoked) return null;
  return { candidate, session };
}

export async function handleCandidateRoute(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  path: string
): Promise<Response> {
  // The writers site (TEAM = "docs") has its own two-part flow; the support test below is unchanged.
  if (isDocs(env)) return handleDocsCandidateRoute(request, env, ctx, path);

  // --- Login: email must be on the allowlist (built from uploaded resumes). No OTP, by design. ---
  if (path === '/api/candidate/login' && request.method === 'POST') {
    const { email, code } = await request.json<{ email: string; code?: unknown }>().catch(() => ({ email: '', code: undefined }));
    if (!email || typeof email !== 'string') return json({ error: 'email required' }, { status: 400 });
    const paused = await candidateSigninPaused(env, request);
    if (paused) return paused;

    const candidate = (await getCandidateByEmail(env, email)) as Candidate | null;
    if (!candidate) {
      const limited = await candidateUnknownEmail(env, request);
      if (limited) return limited;
      return json({ error: 'This email is not on the assessment list. Check with your placement coordinator.' }, { status: 403 });
    }
    if (candidate.access_revoked) {
      return json({ error: 'Access to this assessment has been revoked for this account.' }, { status: 403 });
    }
    if (candidate.status === 'uploaded' || candidate.status === 'parsed' || candidate.status === 'parse_failed') {
      return json({ error: 'Your assessment is not ready yet. Please try again shortly or contact the admin.' }, { status: 409 });
    }

    await ensureAttempt(env, candidate.id);

    // ONE test per email: once the assessment has STARTED on this account, a NEW
    // login (a second person with the shared link, or a re-entry after the session
    // ended) is blocked, and the manager is alerted in the activity log. The
    // original candidate keeps going on their existing session (no re-login needed).
    // A manager-granted retake clears the start time, which re-opens login.
    const at = (await getAttempt(env, candidate.id)) as Record<string, unknown> | null;
    const alreadyStarted = !!(at && at.part1_started_at);
    // Two-part attempts (Assessment settings → Two parts): the one gap where signing in
    // again is allowed is between the parts (Part 1 closed, Part 2 not started), as on
    // the writers' site.
    const betweenParts = !!(at && Number(at.two_part) === 1 && at.part1_submitted_at && !at.part2_started_at && !at.part2_submitted_at);
    if (alreadyStarted && !betweenParts) {
      const count = Number(at?.login_count ?? 0);
      // Record every blocked attempt — the admin portal's Flags panel surfaces these.
      try {
        // At most one row per candidate per minute, so repeated attempts can't flood
        // the activity log (or the daily write allowance).
        await env.DB.prepare(
          `INSERT INTO admin_audit (id, action, candidate_id, detail)
           SELECT ?, 'duplicate_login_blocked', ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM admin_audit WHERE action = 'duplicate_login_blocked' AND candidate_id = ? AND created_at > datetime('now', '-1 minute'))`
        ).bind(newId('aud'), candidate.id, `Blocked a repeat sign-in for ${candidate.email} (after ${count} sign-in(s)) — the test was already started on this account.`, candidate.id).run();
      } catch { /* audit is best-effort */ }
      return json({ error: 'This assessment has already been started on this account and can only be taken once. If you believe this is a mistake, contact your coordinator.' }, { status: 403 });
    }

    // Email code (Overview → Emails to candidates), when switched on: src/lib/candidate-code.ts.
    const codeStep = await candidateCodeStep(env, candidate, code);
    if (codeStep) return codeStep;
    // Counted only when a sign-in actually succeeds, so repeated refused attempts
    // can't make an honest candidate look like they signed in many times.
    await env.DB.prepare(
      "UPDATE attempts SET login_count = login_count + 1, first_login_at = COALESCE(first_login_at, datetime('now')), last_login_at = datetime('now') WHERE candidate_id = ?"
    ).bind(candidate.id).run();
    const cookie = await createCandidateSession(env, candidate.id);
    return withCookie(json({ ok: true, name: candidate.name }), cookie);
  }

  // Sign out (no session needed): used by the end screen's "different candidate" button.
  if (path === '/api/candidate/logout' && request.method === 'POST') {
    return withCookie(json({ ok: true }), clearCandidateSessionCookie(env));
  }

  // Public, pre-login config so the intro page can show the live assessment
  // length (which the admin can change). No candidate data is exposed here.
  if (path === '/api/candidate/config' && request.method === 'GET') {
    const f = await getFeatures(env);
    const p1min = Math.round((await durationSeconds(env, 'part1')) / 60);
    const p1q = totalQuestions(await getSupportCounts(env));
    return json({
      assessmentMinutes: p1min,
      questions: p1q,
      wordLimit: f.wordLimit,
      twoPart: f.twoPart,
      runCode: f.runCode,
      ...(runnerOn(env) ? { runServer: Object.keys(RUNNER_LANGS) } : {}),
      photo: await photoCheckOn(env),
      video: await videoOn(env),
      ...((await workspaceBrand(env)) ? { brand: await workspaceBrand(env) } : {}),
      ...(f.twoPart ? { parts: { part1: { questions: p1q, minutes: p1min }, part2: { questions: f.part2Questions, minutes: f.part2Minutes } } } : {}),
    });
  }

  const auth = await requireCandidate(env, request);
  if (!auth) return json({ error: 'Not logged in' }, { status: 401 });
  const { candidate, session } = auth;
  await ensureDocsAttemptCols(env); // deadlines, reopen time, sitting ids (shared columns)
  await ensureFeatureCols(env); // two_part, word limits, Part 2 copies
  const at = (await getAttempt(env, candidate.id)) as Record<string, unknown> | null;
  const features = await getFeatures(env);
  const twoPart = attemptTwoPart(env, at, features);
  // One browser per sitting: once the test is started, only the sign-in that started
  // it may continue; a Resume/Retake voids every earlier sign-in. A two-part attempt
  // follows the writers' rule (any sign-in may continue between the parts).
  const sitting = sittingStatus(at, session, twoPart && Number(at?.two_part) === 1);
  if (sitting !== 'ok') return sittingRefused(sitting);

  if (path === '/api/candidate/me' && request.method === 'GET') {
    // attempt carries timers + tab-switch counts only — no scores.
    // Stage only (not started / in progress / submitted): never the hiring outcome.
    return json({ candidate: { name: candidate.name, email: candidate.email, status: candidateStage(candidate.status) }, attempt: publicAttempt(at), twoPart });
  }

  // --- The test: one closed-book, timed part (Part 1) ---
  // The server enforces the rules the page shows: questions only once the clock is
  // running, answers only while the part is open and before its hard end time, and
  // nothing after submit. (Same model as the writers site, candidate-docs.ts.)
  const started = !!at?.part1_started_at;
  const closed = !!at?.part1_submitted_at;
  const pastDeadline = () => !!at?.part1_deadline_at && Date.now() > Date.parse(String(at.part1_deadline_at));
  // Photo check (off unless a manager turned it on): src/lib/photos.ts. Running = a part is open.
  if (path === '/api/candidate/photo' && request.method === 'POST') {
    const p2running = attemptTwoPart(env, at, features) && !!at?.part2_started_at && !at?.part2_submitted_at;
    return handleCandidatePhoto(request, env, candidate.id, (started && !closed) || p2running);
  }
  // Video clips (off unless a manager turned them on, and only with S3): src/lib/videos.ts.
  if (path === '/api/candidate/video' && request.method === 'POST') {
    const p2running = attemptTwoPart(env, at, features) && !!at?.part2_started_at && !at?.part2_submitted_at;
    return handleCandidateVideo(request, env, candidate.id, (started && !closed) || p2running);
  }
  // The whole test is over: both parts closed, the candidate ready for grading.
  // Guarded so a late or duplicate close can't revert an admin-set status.
  const finishAll = async () => {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE attempts SET part1_submitted_at = COALESCE(part1_submitted_at, datetime('now')), part2_submitted_at = CASE WHEN two_part = 1 THEN COALESCE(part2_submitted_at, datetime('now')) ELSE part2_submitted_at END WHERE candidate_id = ?"
      ).bind(candidate.id),
      env.DB.prepare("UPDATE candidates SET status = 'submitted' WHERE id = ? AND status IN ('part2_ready','in_progress')").bind(candidate.id),
    ]);
  };
  // Closing Part 1: a single-part test is then finished; a two-part test moves on to
  // Part 2 (the candidate stays in progress until Part 2 is closed).
  const attemptHasPart2 = Number(at?.two_part) === 1;
  const finish = async () => {
    if (!attemptHasPart2) return finishAll();
    await markSubmitted(env, candidate.id, 'part1');
  };
  const wordLimitOf = (wl: number | null | undefined) => (wl && wl > 0 ? wl : features.wordLimit);
  // Only prompt, category, sample data and hint go to the browser — never the
  // reference answer, expected output, rubric, checkpoints or marks.
  const questionsFor = async () => {
    await ensureMcqCols(env);
    await ensureRunExamplesCol(env);
    await ensureCodeLangCol(env);
    await ensureIoCols(env);
    const rows = await env.DB.prepare(
      `SELECT qb.id, qb.category, qb.prompt, qb.sample_data, qb.hint, qb.word_limit, qb.options_json, qb.run_examples, qb.io_examples, qb.data_files, pa2.answer_text AS answer, pa2.code_lang AS lang
       FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id
       LEFT JOIN part1_answers pa2 ON pa2.candidate_id = pa.candidate_id AND pa2.question_id = qb.id
       WHERE pa.candidate_id = ? ORDER BY pa.position`
    )
      .bind(candidate.id)
      .all<{ id: string; category: string; prompt: string; sample_data: string | null; hint: string | null; word_limit: number | null; options_json: string | null; run_examples: string | null; io_examples: string | null; data_files: string | null; answer: string | null; lang: string | null }>();
    // Multiple choice sends the options, never which one is right (correct_option is not selected).
    // Python/DSA: the examples the candidate may run (never the staff-only test inputs).
    return (rows.results ?? []).map((q) => ({ id: q.id, category: q.category, prompt: q.prompt, sampleData: q.sample_data, hint: q.hint, wordLimit: wordLimitOf(q.word_limit), answer: q.answer ?? '', ...(q.category === 'dsa' && q.lang ? { lang: q.lang } : {}),
      ...(q.category === MCQ ? { options: parseOptions(q.options_json) } : {}),
      ...(q.run_examples && PYCHECK_CATEGORIES.has(q.category) ? { runExamples: q.run_examples } : {}),
      // Program examples (stdin → expected output), any language; never the hidden io_tests.
      ...(q.io_examples && PYCHECK_CATEGORIES.has(q.category) ? { ioExamples: parseIoTests(q.io_examples).slice(0, IO_LIMITS.maxExamples) } : {}),
      // Data questions (lib/notebook.ts): the files are part of the question.
      ...(q.data_files && q.category === 'python' ? { dataFiles: parseDataFiles(q.data_files) } : {}) }));
  };
  // Part 2 (open book): the candidate's copies, with the sample data and hint of the
  // bank question each came from. Never the reference answer, rubric or marks.
  const part2QuestionsFor = async () => {
    const rows = await env.DB.prepare(
      `SELECT pq.id, pq.based_on_skill AS category, pq.prompt, pq.word_limit, qb.sample_data, qb.hint, a.answer_text AS answer
       FROM part2_questions pq
       LEFT JOIN question_bank qb ON qb.id = pq.source_question_id
       LEFT JOIN part2_answers a ON a.candidate_id = pq.candidate_id AND a.question_id = pq.id
       WHERE pq.candidate_id = ? ORDER BY pq.position`
    )
      .bind(candidate.id)
      .all<{ id: string; category: string | null; prompt: string; word_limit: number | null; sample_data: string | null; hint: string | null; answer: string | null }>();
    return (rows.results ?? []).map((q) => ({ id: q.id, category: q.category, prompt: q.prompt, sampleData: q.sample_data, hint: q.hint, wordLimit: wordLimitOf(q.word_limit), answer: q.answer ?? '' }));
  };

  // A bank too small for the set the manager configured: the candidate gets a plain
  // "not ready" (409) instead of an internal error, and nothing is started. The
  // manager sees the shortfall on Overview (Test status) and in Assessment length.
  const assignPart1 = async (): Promise<Response | null> => {
    try { await assignPart1Questions(env, candidate.id); return null; }
    catch (err) {
      if (!(err instanceof SupportPart1TooSmall)) throw err;
      console.error('Support Part 1 bank too small:', err.message);
      return json({ error: 'Your assessment is not ready yet. Please tell the invigilator.', notReady: true }, { status: 409 });
    }
  };

  // Prepare = assign the question set without starting the clock. It never returns
  // the questions: they are sent only once the clock is running (start).
  if (path === '/api/candidate/part1/prepare' && request.method === 'POST') {
    if (closed) return json({ error: 'Your assessment has been submitted.', closed: true }, { status: 409 });
    await ensureQuestionHintCol(env);
    await ensureQuestionDeletedCol(env);
    const notReady1 = await assignPart1(); if (notReady1) return notReady1;
    return json({ questions: [], ready: true });
  }

  if (path === '/api/candidate/part1/start' && request.method === 'POST') {
    if (closed) return json({ error: 'Your assessment has been submitted.', closed: true }, { status: 409 });
    // A manager can close the test so nobody new can start (open by default on this
    // site). A candidate given Resume or Retake may start within 3 hours of that.
    const reopened = !!at?.part1_reopen_until && Date.parse(String(at.part1_reopen_until)) > Date.now();
    if (!started && !reopened && !(await testIsOpen(env))) {
      return json({ error: notOpenMessage(env, await testWindow(env)), notOpen: true }, { status: 409 });
    }
    await ensureQuestionHintCol(env);
    await ensureQuestionDeletedCol(env);
    const notReady1 = await assignPart1(); if (notReady1) return notReady1;
    if (!(await bindSitting(env, candidate.id, 'part1', session.sid))) return sittingRefused('other');
    await startPart(env, candidate.id, 'part1', extraPctOf(candidate));
    const seconds = await durationSeconds(env, 'part1', extraPctOf(candidate));
    // Hard end time: the test's minutes plus an allowance for connection drops. After
    // it, nothing more is saved, even if the page stopped syncing the clock.
    await env.DB.batch([
      env.DB.prepare('UPDATE attempts SET part1_deadline_at = ? WHERE candidate_id = ? AND part1_deadline_at IS NULL')
        .bind(new Date(Date.now() + (seconds + maxPauseSeconds(env)) * 1000).toISOString(), candidate.id),
      // Whether this attempt has a Part 2 is fixed now, from Assessment settings, so a
      // change to the setting mid-drive never alters a test that is already running.
      env.DB.prepare('UPDATE attempts SET two_part = ? WHERE candidate_id = ? AND two_part IS NULL').bind(features.twoPart ? 1 : 0, candidate.id),
      env.DB.prepare('UPDATE attempts SET part1_reopen_until = NULL WHERE candidate_id = ?').bind(candidate.id),
      env.DB.prepare("UPDATE candidates SET status = 'in_progress' WHERE id = ? AND status = 'part2_ready'").bind(candidate.id),
    ]);
    return json({ ok: true, durationSeconds: seconds, questions: await questionsFor(), rateToken: await rateToken(env, candidate.id) });
  }

  if (path === '/api/candidate/part1/questions' && request.method === 'GET') {
    if (!started) return json({ error: 'The assessment has not started.' }, { status: 409 });
    await ensureQuestionHintCol(env);
    await ensureQuestionDeletedCol(env);
    return json({ questions: await questionsFor() });
  }

  if (path === '/api/candidate/part1/answer' && request.method === 'POST') {
    const body = await request.json<{ questionId?: unknown; answerText?: unknown; lang?: unknown; replay?: unknown }>().catch(() => ({} as { questionId?: unknown; answerText?: unknown; lang?: unknown; replay?: unknown }));
    const questionId = body.questionId;
    if (typeof questionId !== 'string' || !questionId || questionId.length > 64) return json({ error: 'questionId required' }, { status: 400 });
    // Ownership: the question must actually be assigned to this candidate.
    await ensureMcqCols(env);
    await ensureCodeLangCol(env);
    await ensureReplayCol(env);
    const owned = await env.DB.prepare('SELECT qb.word_limit, qb.category, qb.options_json FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id WHERE pa.candidate_id = ? AND pa.question_id = ?')
      .bind(candidate.id, questionId)
      .first<{ word_limit: number | null; category: string; options_json: string | null }>();
    if (!owned) return json({ error: 'This question is not part of your assessment.' }, { status: 403 });
    if (started && !closed && pastDeadline()) { await finish(); return json({ error: 'Time is up. Your assessment has been submitted.', closed: true }, { status: 409 }); }
    const text = String(body.answerText ?? '').slice(0, answerCharCap(wordLimitOf(owned.word_limit))); // hard server cap
    // Multiple choice: the answer is the chosen option's number (or nothing).
    if (owned.category === MCQ && !validChoice(text.trim(), parseOptions(owned.options_json).length)) return json({ error: 'Choose one of the options.' }, { status: 400 });
    // Saved only if, at the moment of writing, the test is running and before its end
    // time. The condition is inside the INSERT, so a request already in flight when
    // the test closed can't slip in.
    const r = await env.DB.prepare(
      `INSERT INTO part1_answers (candidate_id, question_id, answer_text, code_lang, replay)
       SELECT ?2, ?3, ?4, ?5, NULLIF(?1, '') WHERE EXISTS (
         SELECT 1 FROM attempts WHERE candidate_id = ?2 AND part1_started_at IS NOT NULL AND part1_submitted_at IS NULL
           AND (part1_deadline_at IS NULL OR part1_deadline_at > ?6))
       ON CONFLICT (candidate_id, question_id)
       DO UPDATE SET answer_text = excluded.answer_text, code_lang = COALESCE(excluded.code_lang, code_lang), updated_at = datetime('now'),
         ai_score = NULL, ai_reasoning = NULL, deductions = NULL, scored_at = NULL, ${APPEND_REPLAY}`
    )
      // The language the candidate chose: DSA answers only (Python and SQL questions have theirs).
      // ?1: this save's typing-replay edits (lib/replay.ts), appended to the answer's.
      .bind(cleanReplay(body.replay), candidate.id, questionId, text, owned.category === 'dsa' ? cleanCodeLang(body.lang) : null, new Date().toISOString())
      .run();
    if (!r.meta?.changes) return json({ error: 'Your assessment is not running, so this answer was not saved.', closed: true }, { status: 409 });
    // A save also moves the clock (as on the writers site), so a page that stops
    // sending heartbeats can't keep the clock paused while answers keep arriving.
    // The answer is stored first: the final save sent as time runs out must land.
    const left = await heartbeat(env, candidate.id, 'part1');
    if (left <= 0) { await finish(); return json({ ok: true, closed: true }); }
    return json({ ok: true }); // no correctness, ever
  }

  // Run a program on Hevo's code-running server (any language): on the question's
  // examples, or on input the candidate typed. Only while Part 1 is open; counted.
  if (path === '/api/candidate/part1/run' && request.method === 'POST') {
    if (!runnerOn(env)) return json({ error: 'Running code on the server is not set up.' }, { status: 404 });
    if (!started || closed || pastDeadline()) return json({ error: 'The test is not open.' }, { status: 409 });
    const b = await request.json<{ questionId?: unknown; lang?: unknown; code?: unknown; stdin?: unknown }>().catch(() => ({} as Record<string, unknown>));
    const lang = typeof b.lang === 'string' ? b.lang : '';
    const code = typeof b.code === 'string' ? b.code : '';
    if (!runnerLang(lang)) return json({ error: 'This language cannot be run here.' }, { status: 400 });
    if (!code.trim()) return json({ error: 'Write your code first.' }, { status: 400 });
    if (code.length > IO_LIMITS.maxCodeChars) return json({ error: 'Your code is too long to run.' }, { status: 400 });
    await ensureIoCols(env);
    const q = await env.DB.prepare(
      'SELECT qb.category, qb.io_examples FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id WHERE pa.candidate_id = ? AND pa.question_id = ?'
    ).bind(candidate.id, String(b.questionId ?? '')).first<{ category: string; io_examples: string | null }>();
    if (!q || !PYCHECK_CATEGORIES.has(q.category)) return json({ error: 'Code can be run on Python and DSA questions only.' }, { status: 400 });
    if (q.category === 'python' && lang !== 'python') return json({ error: 'This question is answered in Python.' }, { status: 400 });
    if (!features.runCode && !q.io_examples) return json({ error: 'Running code is not switched on for this test.' }, { status: 403 });
    const refused = await takeCandidateRun(env, candidate.id);
    if (refused) return json({ error: refused }, { status: 429 });
    const custom = typeof b.stdin === 'string';
    const tests = custom ? [{ input: String(b.stdin).slice(0, IO_LIMITS.maxBlockChars), expected: null as string | null }]
      : parseIoTests(q.io_examples).slice(0, IO_LIMITS.maxExamples).map((t) => ({ input: t.input, expected: t.expected as string | null }));
    if (!tests.length) tests.push({ input: '', expected: null });
    const results = [];
    for (const t of tests) {
      const r = await runProgram(env, lang, code, t.input);
      results.push({ input: t.input, expected: t.expected, stdout: r.stdout, stderr: r.stderr, compileError: r.compileError, timedOut: r.timedOut, error: r.error,
        pass: t.expected == null || r.error || r.compileError ? null : r.ok && sameOutput(t.expected, r.stdout) });
      if (r.error || r.compileError) break; // the same for every input
    }
    return json({ results });
  }

  if (path === '/api/candidate/part1/heartbeat' && request.method === 'POST') {
    if (started && !closed && pastDeadline()) { await finish(); return json({ remainingSeconds: 0, closed: true }); }
    const remaining = await heartbeat(env, candidate.id, 'part1');
    if (remaining <= 0 && started) await finish();
    return json({ remainingSeconds: remaining });
  }

  if (path === '/api/candidate/part1/tab-switch' && request.method === 'POST') {
    // Counted only while the test is running.
    if (!started || closed) return json({ ok: true });
    await logTabSwitch(env, candidate.id, 'part1', 'tab-switch');
    return json({ ok: true });
  }

  if (path === '/api/candidate/part1/submit' && request.method === 'POST') {
    if (!started) return json({ error: 'The assessment has not started.' }, { status: 409 });
    await finish();
    // Two parts: Part 2 is next, on this same sign-in.
    if (attemptHasPart2) return json({ ok: true, next: 'part2' });
    // The test is over: sign this browser out, so a shared lab PC is ready for the
    // next candidate and this session can't be reused.
    return withCookie(json({ ok: true }), clearCandidateSessionCookie(env));
  }

  // ---------------- Part 2: open book (Assessment settings → Two parts) ----------------
  // Same rules as the writers' Part 2: it opens only once Part 1 is closed, has its own
  // clock and hard end time, and leaving the tab or pasting is allowed and logged.
  // Ends the whole test: "Submit" in Part 2, and the page when a reload or leaving full
  // screen in Part 1 closes the assessment early.
  if (path === '/api/candidate/part2/submit' && request.method === 'POST') {
    if (!started) return json({ error: 'The assessment has not started.' }, { status: 409 });
    await finishAll();
    return withCookie(json({ ok: true }), clearCandidateSessionCookie(env));
  }
  if (path.startsWith('/api/candidate/part2/') && attemptHasPart2) {
    const p2Started = !!at?.part2_started_at;
    const p2Closed = !!at?.part2_submitted_at;
    const p2PastDeadline = () => !!at?.part2_deadline_at && Date.now() > Date.parse(String(at.part2_deadline_at));
    const gate = (): Response | null => {
      if (!closed) return json({ error: 'Finish Part 1 first.' }, { status: 409 });
      if (p2Closed) return json({ error: 'Part 2 is closed.', closed: true }, { status: 409 });
      return null;
    };
    const notReady = (err: unknown): Response => {
      if (err instanceof SupportPart2TooSmall) {
        console.error('Support Part 2 bank too small:', err.message);
        return json({ error: 'Part 2 is not ready yet. Please tell the invigilator.' }, { status: 409 });
      }
      throw err;
    };

    if (path === '/api/candidate/part2/prepare' && request.method === 'POST') {
      const blocked = gate(); if (blocked) return blocked;
      try { await assignSupportPart2(env, candidate.id); } catch (err) { return notReady(err); }
      return json({ questions: [], ready: true });
    }

    if (path === '/api/candidate/part2/start' && request.method === 'POST') {
      const blocked = gate(); if (blocked) return blocked;
      try { await assignSupportPart2(env, candidate.id); } catch (err) { return notReady(err); }
      if (!(await bindSitting(env, candidate.id, 'part2', session.sid))) return sittingRefused('other');
      await startPart(env, candidate.id, 'part2', extraPctOf(candidate));
      const seconds = await durationSeconds(env, 'part2', extraPctOf(candidate));
      await env.DB.batch([
        env.DB.prepare('UPDATE attempts SET part2_deadline_at = ? WHERE candidate_id = ? AND part2_deadline_at IS NULL')
          .bind(new Date(Date.now() + (seconds + maxPauseSeconds(env)) * 1000).toISOString(), candidate.id),
        env.DB.prepare("UPDATE candidates SET status = 'in_progress' WHERE id = ? AND status = 'part2_ready'").bind(candidate.id),
      ]);
      return json({ ok: true, durationSeconds: seconds, questions: await part2QuestionsFor() });
    }

    if (path === '/api/candidate/part2/questions' && request.method === 'GET') {
      if (!p2Started) return json({ error: 'Part 2 has not started.' }, { status: 409 });
      return json({ questions: await part2QuestionsFor() });
    }

    if (path === '/api/candidate/part2/answer' && request.method === 'POST') {
      const body = await request.json<{ questionId?: unknown; answerText?: unknown }>().catch(() => ({} as { questionId?: unknown; answerText?: unknown }));
      const questionId = body.questionId;
      if (typeof questionId !== 'string' || !questionId || questionId.length > 64) return json({ error: 'questionId required' }, { status: 400 });
      const owned = await env.DB.prepare('SELECT word_limit FROM part2_questions WHERE candidate_id = ? AND id = ?').bind(candidate.id, questionId).first<{ word_limit: number | null }>();
      if (!owned) return json({ error: 'This question is not part of your assessment.' }, { status: 403 });
      if (p2Started && !p2Closed && p2PastDeadline()) { await finishAll(); return json({ error: 'Time is up. Your assessment has been submitted.', closed: true }, { status: 409 }); }
      const text = String(body.answerText ?? '').slice(0, answerCharCap(wordLimitOf(owned.word_limit)));
      const r = await env.DB.prepare(
        `INSERT INTO part2_answers (candidate_id, question_id, answer_text)
         SELECT ?, ?, ? WHERE EXISTS (
           SELECT 1 FROM attempts WHERE candidate_id = ? AND part2_started_at IS NOT NULL AND part2_submitted_at IS NULL
             AND (part2_deadline_at IS NULL OR part2_deadline_at > ?))
         ON CONFLICT (candidate_id, question_id)
         DO UPDATE SET answer_text = excluded.answer_text, updated_at = datetime('now'),
           ai_score = NULL, ai_reasoning = NULL, deductions = NULL, ai_content_pct = NULL, scored_at = NULL`
      ).bind(candidate.id, questionId, text, candidate.id, new Date().toISOString()).run();
      if (!r.meta?.changes) return json({ error: 'Part 2 is not running, so this answer was not saved.', closed: true }, { status: 409 });
      const left = await heartbeat(env, candidate.id, 'part2');
      if (left <= 0) { await finishAll(); return json({ ok: true, closed: true }); }
      return json({ ok: true });
    }

    if (path === '/api/candidate/part2/heartbeat' && request.method === 'POST') {
      if (p2Started && !p2Closed && p2PastDeadline()) { await finishAll(); return json({ remainingSeconds: 0, closed: true }); }
      const remaining = await heartbeat(env, candidate.id, 'part2');
      if (remaining <= 0 && p2Started) await finishAll();
      return json({ remainingSeconds: remaining });
    }

    if (path === '/api/candidate/part2/tab-switch' && request.method === 'POST') {
      // Logged only — Part 2 never blocks. Typing metrics may arrive up to 2 minutes
      // after the part closed (the page sends them at submit or time-out).
      const body = await request.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
      const type = typeof body.type === 'string' ? body.type : '';
      if (!PART2_EVENT_TYPES.has(type) || !p2Started) return json({ ok: true });
      if (p2Closed) {
        const closedMs = Date.parse(String(at?.part2_submitted_at).replace(' ', 'T') + (String(at?.part2_submitted_at).endsWith('Z') ? '' : 'Z'));
        if (!(type === 'metrics' && Number.isFinite(closedMs) && Date.now() - closedMs <= 120_000)) return json({ ok: true });
      }
      const n = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(0, Math.round(v))) : undefined);
      await logTabSwitch(env, candidate.id, 'part2', type, {
        chars: n(body.chars, 200000), typed: n(body.typed, 200000), pasted: n(body.pasted, 200000), pastes: n(body.pastes, 1000), ms: n(body.ms, 24 * 3600 * 1000),
        questionId: typeof body.questionId === 'string' ? body.questionId.slice(0, 64) : undefined,
      });
      return json({ ok: true });
    }
  }

  // Part 3 is retired on this site, and Part 2 exists only on a two-part attempt.
  return json({ error: 'Not found' }, { status: 404 });
}
