import { ensureSlots } from '../lib/booking';
import { ensureReplayCol } from '../lib/replay';
import { PRINT_DAYS } from './admin-similar';
import { ensureFeedback } from '../lib/feedback';
import { ensureRatings } from '../lib/rating';
import { ensureCodeChecks } from './admin-codecheck';
import { ensurePhotoTable } from '../lib/photos';
import { ensureHandoffTable } from '../lib/interview-tool';
import { ensurePipeline, matchesStatusFilter, statusWithStage } from '../lib/pipeline';
import { ensureCandidateCodeTable } from '../lib/candidate-code';
import { ensureMailSchema } from './admin-mail';
import type { Env, Candidate } from '../types';
import type { AdminRole } from '../lib/auth';
import { json } from '../lib/auth';
import { newId, nowIso, ensureGradingClaimCols, ensureRequiredCol, ensureDocsQuestionLimits } from '../lib/db';
import { gradeWritingAnswer } from '../lib/openai';
import { getDocsConfig, docsPoolCounts, defaultWordLimit, DOCS_LIMITS, partLabel, type DocsPart } from '../lib/team';
import { ensureDocsAttemptCols, docsStartOpen, REOPEN_SECONDS } from './candidate-docs';
import { pinnedLimitError } from '../lib/pinned';
import { getFeatures, ensureFeatureCols } from '../lib/features';
import { ensureFileTable, deleteFilesInBucket } from '../lib/files';
import { deleteVideosOlderThan } from '../lib/videos';

/**
 * ADMIN API overrides for the writers site (TEAM = "docs").
 *
 * The writers site runs the same admin portal as support, on its own database.
 * Only the parts that differ for a two-part writing test live here:
 *   - Assessment length: questions and minutes for each part.
 *   - Question bank: questions belong to Part 1 or Part 2 and carry a word limit;
 *     no AI enrichment (there is no rubric or sample data for writing).
 *   - Grading: AI marks each answer as a whole, with 2-3 lines of reasoning.
 *   - Export: Part 1 / Part 2 / total, answers, word counts, reasoning, paste activity.
 *   - Retake / Resume follow the two-part flow.
 * The AI interview guide on shortlist and the AI-likelihood estimate on every answer
 * are switches in Assessment settings (shared with support, see lib/features.ts);
 * shortlist and the interview guide are handled by the shared routes in admin.ts.
 * Returns null for any route it doesn't handle, so admin.ts carries on as usual.
 */

const PARTS: DocsPart[] = ['part1', 'part2'];

async function audit(env: Env, action: string, candidateId: string | null, detail = ''): Promise<void> {
  try {
    await env.DB.prepare('INSERT INTO admin_audit (id, action, candidate_id, detail) VALUES (?, ?, ?, ?)')
      .bind(newId('aud'), action, candidateId, detail.slice(0, 500))
      .run();
  } catch { /* best effort */ }
}

function managerOnly(role: AdminRole): Response | null {
  return role === 'manager' ? null : json({ error: 'Manager access required.' }, { status: 403 });
}

function intIn(v: unknown, lo: number, hi: number): number | null {
  const n = Number(v);
  if (!Number.isFinite(n) || Math.round(n) !== n || n < lo || n > hi) return null;
  return n;
}

/** Marks may be whole or half marks, 0.5–100. */
function marksIn(v: unknown): number | null {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0.5 || n > 100 || Math.round(n * 2) !== n * 2) return null;
  return n;
}

function wordLimitIn(v: unknown): number | null | undefined {
  if (v === undefined) return undefined; // not supplied
  if (v === null || v === '') return null; // use the default
  return intIn(v, DOCS_LIMITS.minWords, DOCS_LIMITS.maxWords) ?? undefined;
}

function partOf(v: unknown): DocsPart | null {
  const s = String(v ?? '').trim().toLowerCase().replace(/\s+/g, '');
  if (s === 'part1' || s === '1' || s === 'p1') return 'part1';
  if (s === 'part2' || s === '2' || s === 'p2') return 'part2';
  return null;
}

/** Extra fields for GET /api/admin/config on the writers site. */
export async function docsAdminConfig(env: Env) {
  const cfg = await getDocsConfig(env);
  const pool = await docsPoolCounts(env);
  return {
    team: 'docs',
    questionCategories: PARTS.map((p) => ({ value: p, label: partLabel(p), marks: cfg[p].marks })),
    assessmentMinutes: cfg.part1.minutes + cfg.part2.minutes,
    docs: {
      part1: cfg.part1,
      part2: cfg.part2,
      wordLimit: cfg.wordLimit,
      part1WordLimit: cfg.part1WordLimit,
      pool,
      limits: DOCS_LIMITS,
      startOpen: await docsStartOpen(env),
    },
  };
}

export async function handleDocsAdminRoute(request: Request, env: Env, path: string, role: AdminRole): Promise<Response | null> {
  await ensureDocsAttemptCols(env);
  await ensureGradingClaimCols(env); // Resume and Retake drop any grading claim in flight
  await ensureRequiredCol(env); // "every candidate gets this question" flag
  await ensureDocsQuestionLimits(env); // word limits up to 10,000

  // ---- Open / close the test: candidates can start Part 1 only while it is open ----
  // ---- Grade one candidate: only once both parts are finished ----
  const gradeOne = path.match(/^\/api\/admin\/candidates\/([^/]+)\/grade$/);
  if (gradeOne && request.method === 'POST') {
    const at = await env.DB.prepare('SELECT part2_submitted_at FROM attempts WHERE candidate_id = ?').bind(gradeOne[1]).first<{ part2_submitted_at: string | null }>();
    if (!at?.part2_submitted_at) return json({ error: "This candidate hasn't finished both parts yet, so there is nothing final to grade." }, { status: 409 });
    return null; // shared handler grades it
  }

  // ---- Assessment length: questions + minutes for each part (manager) ----
  if (path === '/api/admin/assessment-length' && request.method === 'POST') {
    const denied = managerOnly(role); if (denied) return denied;
    const b = await request.json<any>().catch(() => ({}));
    const L = DOCS_LIMITS;
    const values: [string, number][] = [];
    for (const p of PARTS) {
      const q = intIn(b?.[p]?.questions, L.minQuestions, L.maxQuestions);
      const m = intIn(b?.[p]?.minutes, L.minMinutes, L.maxMinutes);
      if (q == null) return json({ error: `${partLabel(p)}: questions must be a whole number from ${L.minQuestions} to ${L.maxQuestions}.` }, { status: 400 });
      if (m == null) return json({ error: `${partLabel(p)}: minutes must be a whole number from ${L.minMinutes} to ${L.maxMinutes}.` }, { status: 400 });
      values.push([`${p}_questions`, q], [`${p}_minutes`, m]);
    }
    const pool = await docsPoolCounts(env);
    for (const p of PARTS) {
      const q = Number(values.find(([k]) => k === `${p}_questions`)![1]);
      if (pool.required[p] > q) return json({ error: `${partLabel(p)} has ${pool.required[p]} questions every candidate must get, so it needs at least ${pool.required[p]} questions.` }, { status: 400 });
    }
    const stmt = env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    await env.DB.batch(values.map(([k, v]) => stmt.bind(k, String(v))));
    const cfg = await getDocsConfig(env);
    await audit(env, 'edit_duration', null, `Part 1: ${cfg.part1.questions} questions, ${cfg.part1.minutes} min · Part 2: ${cfg.part2.questions} questions, ${cfg.part2.minutes} min`);
    return json({ ok: true, ...(await docsAdminConfig(env)) });
  }
  // The single-length control belongs to the support test.
  if (path === '/api/admin/assessment-duration' && request.method === 'POST') {
    return json({ error: 'Set each part\'s length under Assessment length.' }, { status: 400 });
  }

  // ---- Question bank ----
  if (path === '/api/admin/questions' && request.method === 'POST') {
    const denied = managerOnly(role); if (denied) return denied;
    const b = await request.json<any>().catch(() => ({}));
    const part = partOf(b.category ?? b.part);
    const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
    if (!part) return json({ error: 'Choose Part 1 or Part 2.' }, { status: 400 });
    if (!prompt) return json({ error: 'Enter the question text.' }, { status: 400 });
    if (prompt.length > 20000) return json({ error: 'The question is too long (20,000 characters at most).' }, { status: 400 });
    const cfg = await getDocsConfig(env);
    const marks = b.marks == null || b.marks === '' ? cfg[part].marks : marksIn(b.marks);
    if (marks == null) return json({ error: 'Marks must be between 0.5 and 100, in whole or half marks.' }, { status: 400 });
    const wl = wordLimitIn(b.wordLimit);
    if (wl === undefined && b.wordLimit !== undefined) return json({ error: `Word limit must be a whole number from ${DOCS_LIMITS.minWords} to ${DOCS_LIMITS.maxWords}, or empty for the default.` }, { status: 400 });
    const pin = b.required === true || b.required === 1;
    if (pin) {
      const tooMany = await pinnedLimitError(env, part, null);
      if (tooMany) return json({ error: tooMany }, { status: 409 });
    }
    const id = newId('q');
    await env.DB.prepare(
      `INSERT INTO question_bank (id, category, prompt, marks, word_limit, required, difficulty, status, active) VALUES (?, ?, ?, ?, ?, ?, 'medium', 'active', 1)`
    ).bind(id, part, prompt, marks, wl ?? null, pin ? 1 : 0).run();
    await audit(env, 'add_question', null, `${partLabel(part)} · ${prompt.slice(0, 120)}`);
    return json({ ok: true, id });
  }

  const editMatch = path.match(/^\/api\/admin\/questions\/([^/]+)$/);
  if (editMatch && request.method === 'PUT') {
    const denied = managerOnly(role); if (denied) return denied;
    const b = await request.json<any>().catch(() => ({}));
    const q = await env.DB.prepare('SELECT * FROM question_bank WHERE id = ?').bind(editMatch[1]).first<any>();
    if (!q) return json({ error: 'Not found' }, { status: 404 });
    const part = b.category != null || b.part != null ? partOf(b.category ?? b.part) : q.category;
    if (!part) return json({ error: 'Choose Part 1 or Part 2.' }, { status: 400 });
    const prompt = typeof b.prompt === 'string' && b.prompt.trim() ? b.prompt.trim().slice(0, 20000) : q.prompt;
    const marks = b.marks != null ? marksIn(b.marks) : q.marks;
    if (marks == null) return json({ error: 'Marks must be between 0.5 and 100, in whole or half marks.' }, { status: 400 });
    const wl = wordLimitIn(b.wordLimit);
    if (wl === undefined && b.wordLimit !== undefined) return json({ error: `Word limit must be a whole number from ${DOCS_LIMITS.minWords} to ${DOCS_LIMITS.maxWords}, or empty for the default.` }, { status: 400 });
    const active = b.active == null ? q.active : (b.active ? 1 : 0);
    const required = b.required == null ? (q.required ? 1 : 0) : (b.required === true || b.required === 1 ? 1 : 0);
    if (required && active && !q.deleted_at) {
      const tooMany = await pinnedLimitError(env, part, q.id);
      if (tooMany) return json({ error: tooMany }, { status: 409 });
    }
    await env.DB.prepare('UPDATE question_bank SET category = ?, prompt = ?, marks = ?, word_limit = ?, active = ?, required = ? WHERE id = ?')
      .bind(part, prompt, marks, wl === undefined ? q.word_limit : wl, active, required, q.id)
      .run();
    await audit(env, 'edit_question', null, q.id);
    return json({ ok: true });
  }

  // Bulk import: JSON rows of { part: 1|2, prompt, marks?, wordLimit?, referenceAnswer?, guidance?, required? }
  // (required: true = every candidate gets this question; the rest of the part is drawn at random)
  // (or category: "part1"/"part2"). referenceAnswer and guidance are for the grader
  // only: they are stored in reference_answer / rubric and never sent to candidates.
  if (path === '/api/admin/questions/bulk-import' && request.method === 'POST') {
    const denied = managerOnly(role); if (denied) return denied;
    const body = await request.json<any>().catch(() => ({}));
    const list: any[] = Array.isArray(body?.questions) ? body.questions : [];
    // Kept small so one request stays well inside the Workers Free limit of 50 D1
    // queries per request; the page sends a longer file in chunks.
    if (list.length > 30) return json({ error: 'Import at most 30 questions per request.' }, { status: 400 });
    const cfg = await getDocsConfig(env);
    const norm = (p: string) => p.trim().toLowerCase().replace(/\s+/g, ' ');
    const existing = new Set(((await env.DB.prepare('SELECT prompt FROM question_bank WHERE deleted_at IS NULL').all<{ prompt: string }>()).results ?? []).map((r) => norm(r.prompt)));
    const rows: { part: DocsPart; prompt: string; marks: number; wl: number | null; ref: string | null; guide: string | null; req: number }[] = [];
    const textOrNull = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 20000) : null);
    let skipped = 0, duplicates = 0;
    for (const q of list) {
      const part = partOf(q?.part ?? q?.category);
      const prompt = typeof q?.prompt === 'string' ? q.prompt.trim().slice(0, 20000) : '';
      const marks = q?.marks == null || q?.marks === '' ? cfg[part ?? 'part1'].marks : marksIn(q.marks);
      const wl = wordLimitIn(q?.wordLimit ?? q?.word_limit);
      if (!part || !prompt || marks == null || (wl === undefined && (q?.wordLimit ?? q?.word_limit) !== undefined)) { skipped++; continue; }
      const key = norm(prompt);
      if (existing.has(key)) { duplicates++; continue; }
      existing.add(key);
      rows.push({ part, prompt, marks, wl: wl ?? null, ref: textOrNull(q?.referenceAnswer ?? q?.reference_answer), guide: textOrNull(q?.guidance ?? q?.rubric), req: q?.required === true || q?.required === 1 ? 1 : 0 });
    }
    if (rows.length) {
      const stmt = env.DB.prepare(`INSERT INTO question_bank (id, category, prompt, marks, word_limit, reference_answer, rubric, required, difficulty, status, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'medium', 'active', 1)`);
      await env.DB.batch(rows.map((r) => stmt.bind(newId('q'), r.part, r.prompt, r.marks, r.wl, r.ref, r.guide, r.req)));
      await audit(env, 'import_questions', null, `${rows.length} imported, ${duplicates} duplicates, ${skipped} skipped`);
    }
    return json({ ok: true, imported: rows.length, duplicates, skipped });
  }

  // Writing questions have no sample data or rubric to generate.
  if ((path === '/api/admin/questions/enrich-all' || /^\/api\/admin\/questions\/[^/]+\/enrich$/.test(path)) && request.method === 'POST') {
    return json({ error: 'AI enrichment is not used for writing questions.' }, { status: 400 });
  }

  // ---- Export (CSV for the hiring team) ----
  if (path === '/api/admin/export.csv' && request.method === 'GET') {
    return exportDocsCsv(env, new URL(request.url));
  }

  // ---- Retake: fresh questions for both parts, full clocks ----
  const retakeMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/retake$/);
  if (retakeMatch && request.method === 'POST') {
    const denied = managerOnly(role); if (denied) return denied;
    const id = retakeMatch[1];
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE attempts SET part1_started_at=NULL, part1_remaining_seconds=NULL, part1_last_heartbeat_at=NULL, part1_submitted_at=NULL, part1_tab_switch_count=0,
         part2_started_at=NULL, part2_remaining_seconds=NULL, part2_last_heartbeat_at=NULL, part2_submitted_at=NULL, part2_tab_switch_count=0, part2_tab_switch_log=NULL,
         part1_deadline_at=NULL, part2_deadline_at=NULL, part1_reopen_until=?, resumed_at=?, login_count=0,
         part1_sid=NULL, part2_sid=NULL, sessions_valid_after=?
         WHERE candidate_id = ?`
      ).bind(new Date(Date.now() + REOPEN_SECONDS * 1000).toISOString(), new Date().toISOString(), new Date().toISOString(), id),
      env.DB.prepare('DELETE FROM part1_assignments WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM part1_answers WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM part2_answers WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM part2_questions WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM attempt_events WHERE candidate_id = ?').bind(id),
      env.DB.prepare('DELETE FROM interview_questions WHERE candidate_id = ?').bind(id),
      env.DB.prepare("UPDATE candidates SET status = 'part2_ready', retake_granted = 1, access_revoked = 0, grading_claim = NULL, manual_total = NULL, manual_total_reason = NULL, manual_total_by = NULL, manual_total_at = NULL, status_before_revoke = NULL WHERE id = ?").bind(id),
    ]);
    await audit(env, 'retake', id);
    return json({ ok: true });
  }

  // ---- Resume: same questions and saved answers, a fresh clock for the part that was cut off ----
  const resumeMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)\/resume$/);
  if (resumeMatch && request.method === 'POST') {
    const denied = managerOnly(role); if (denied) return denied;
    await ensureFeatureCols(env); // part1_answers.ai_content_pct
    const id = resumeMatch[1];
    const at = await env.DB.prepare('SELECT * FROM attempts WHERE candidate_id = ?').bind(id).first<any>();
    const nowIsoStr = new Date().toISOString();
    const reopenUntil = new Date(Date.now() + REOPEN_SECONDS * 1000).toISOString();
    const ms = (t: string | null | undefined) => (t ? Date.parse(String(t).includes('T') ? String(t) : String(t).replace(' ', 'T') + 'Z') : NaN);
    // Common to every branch: access back, any grading claim dropped (a grading run
    // already in flight then can't mark this candidate graded), the reopen time noted
    // (so the stale sweep measures from now), and the sign-in count reset.
    const restore = (status: string | null) => env.DB.prepare(
      `UPDATE candidates SET ${status ? 'status = ?, ' : ''}retake_granted = 1, access_revoked = 0, grading_claim = NULL, manual_total = NULL, manual_total_reason = NULL, manual_total_by = NULL, manual_total_at = NULL, status_before_revoke = NULL WHERE id = ?`
    ).bind(...(status ? [status, id] : [id]));
    if (!at || !at.part1_started_at) {
      // Never started. If a revoke or force-submit stamped it closed, clear that so
      // they can start normally.
      await env.DB.batch([
        env.DB.prepare('UPDATE attempts SET part1_submitted_at = NULL, part2_submitted_at = NULL, resumed_at = ?, login_count = 0, part1_sid = NULL, part2_sid = NULL, sessions_valid_after = ? WHERE candidate_id = ?').bind(nowIsoStr, nowIsoStr, id),
        restore("part2_ready"),
      ]);
      await audit(env, 'resume', id, 'not started — can sign in as usual');
      return json({ ok: true, reopened: null, message: 'This candidate has not started yet. They can sign in as usual.' });
    }
    let reopened: DocsPart | null;
    // Part 1 closed on its own, before the test as a whole was closed: the candidate
    // was between the parts (or in Part 2). Closed together = cut off during Part 1.
    const p1Closed = ms(at.part1_submitted_at), allClosed = ms(at.part2_submitted_at);
    // A Part 1 closed at (or after) its hard end time was cut off by an outage longer
    // than the pause allowance, not finished: Resume reopens it like any cut-off.
    const p1Deadline = ms(at.part1_deadline_at);
    const p1TimedOut = Number.isFinite(p1Closed) && Number.isFinite(p1Deadline) && p1Closed + 1000 >= p1Deadline;
    const closedBetween = !!at.part1_submitted_at && !at.part2_started_at && !p1TimedOut && (!at.part2_submitted_at || (Number.isFinite(p1Closed) && Number.isFinite(allClosed) && allClosed - p1Closed >= 1000));
    // Every branch below reopens something to be graded again: drop the old marks.
    const unscore = [
      env.DB.prepare('UPDATE part1_answers SET ai_score = NULL, ai_reasoning = NULL, deductions = NULL, ai_content_pct = NULL, scored_at = NULL, manual_score = NULL, manual_reason = NULL, manual_by = NULL, manual_at = NULL WHERE candidate_id = ?').bind(id),
      env.DB.prepare('UPDATE part2_answers SET ai_score = NULL, ai_reasoning = NULL, deductions = NULL, ai_content_pct = NULL, scored_at = NULL, manual_score = NULL, manual_reason = NULL, manual_by = NULL, manual_at = NULL WHERE candidate_id = ?').bind(id),
      // The interview guide was built from the old answers.
      env.DB.prepare('DELETE FROM interview_questions WHERE candidate_id = ?').bind(id),
    ];
    if (at.part2_started_at) {
      // Part 2 was cut off: reopen Part 2 only. Part 1 stays closed, so its marks
      // (including any a manager changed) stay as they are.
      reopened = 'part2';
      await env.DB.batch([
        env.DB.prepare('UPDATE attempts SET part2_started_at = NULL, part2_remaining_seconds = NULL, part2_last_heartbeat_at = NULL, part2_submitted_at = NULL, part2_deadline_at = NULL, resumed_at = ?, login_count = 0, part2_sid = NULL, sessions_valid_after = ? WHERE candidate_id = ?').bind(nowIsoStr, nowIsoStr, id),
        restore('in_progress'),
        unscore[1],
        unscore[2],
      ]);
    } else if (closedBetween) {
      // Between the parts: nothing to reopen except the final close, if one happened.
      // They sign in again and start Part 2.
      reopened = null;
      await env.DB.batch([
        env.DB.prepare('UPDATE attempts SET part2_submitted_at = NULL, resumed_at = ?, login_count = 0, part2_sid = NULL, sessions_valid_after = ? WHERE candidate_id = ?').bind(nowIsoStr, nowIsoStr, id),
        restore('in_progress'),
        ...unscore,
      ]);
    } else {
      // Cut off during Part 1: reopen Part 1 (it may be started while the test is
      // closed, for the next 3 hours).
      reopened = 'part1';
      await env.DB.batch([
        env.DB.prepare('UPDATE attempts SET part1_started_at = NULL, part1_remaining_seconds = NULL, part1_last_heartbeat_at = NULL, part1_submitted_at = NULL, part1_deadline_at = NULL, part2_submitted_at = NULL, part1_reopen_until = ?, resumed_at = ?, login_count = 0, part1_sid = NULL, part2_sid = NULL, sessions_valid_after = ? WHERE candidate_id = ?').bind(reopenUntil, nowIsoStr, nowIsoStr, id),
        restore('part2_ready'),
        ...unscore,
      ]);
    }
    await audit(env, 'resume', id, reopened ? `reopened ${partLabel(reopened)}` : 'between parts — can sign in again');
    return json({
      ok: true,
      reopened,
      message: reopened ? `${partLabel(reopened)} reopened with the same questions and saved answers. The candidate signs in again to continue.` : 'Part 1 is already closed and Part 2 has not started. The candidate can sign in again and start Part 2.',
    });
  }

  // Shortlist / reject and the AI interview guide: the shared routes in admin.ts
  // (the guide follows the switch in Assessment settings; off by default here).
  if (path.startsWith('/api/admin/part3/')) return json({ error: 'Not found' }, { status: 404 });

  // ---- Candidate detail: both parts' answers plus the integrity events ----
  const detailMatch = path.match(/^\/api\/admin\/candidates\/([^/]+)$/);
  if (detailMatch && request.method === 'GET') {
    const id = detailMatch[1];
    await ensureFeatureCols(env); // part1_answers.ai_content_pct
    await ensureReplayCol(env); // typing replay (lib/replay.ts)
    const candidate = await env.DB.prepare('SELECT * FROM candidates WHERE id = ?').bind(id).first<Candidate>();
    if (!candidate) return json({ error: 'Not found' }, { status: 404 });
    const [attempt, p1, p2, ev, iq] = await Promise.all([
      env.DB.prepare('SELECT * FROM attempts WHERE candidate_id = ?').bind(id).first(),
      env.DB.prepare(
        `SELECT pa.question_id AS question_id, qb.prompt, qb.category, qb.word_limit, qb.marks AS question_marks, a.answer_text, a.ai_score, a.ai_reasoning, a.deductions, a.max_marks, a.ai_content_pct, a.manual_score, a.manual_reason, a.manual_by, a.manual_at, length(a.replay) AS replay_size
         FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id
         LEFT JOIN part1_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
         WHERE pa.candidate_id = ? ORDER BY pa.position`
      ).bind(id).all(),
      env.DB.prepare(
        `SELECT pq.id AS question_id, pq.prompt, pq.word_limit, pq.marks AS question_marks, a.answer_text, a.ai_score, a.ai_reasoning, a.deductions, a.max_marks, a.ai_content_pct, a.manual_score, a.manual_reason, a.manual_by, a.manual_at, length(a.replay) AS replay_size
         FROM part2_questions pq LEFT JOIN part2_answers a ON a.question_id = pq.id AND a.candidate_id = pq.candidate_id
         WHERE pq.candidate_id = ? ORDER BY pq.position`
      ).bind(id).all(),
      env.DB.prepare('SELECT part, type, COUNT(*) AS n, MAX(chars) AS max_chars FROM attempt_events WHERE candidate_id = ? GROUP BY part, type')
        .bind(id).all<{ part: number; type: string; n: number; max_chars: number | null }>(),
      env.DB.prepare('SELECT * FROM interview_questions WHERE candidate_id = ? ORDER BY position').bind(id).all<Record<string, unknown>>(),
    ]);
    const events = ev.results ?? [];
    const paste = events.find((e) => e.part === 2 && e.type === 'paste');
    const parseJson = (v: unknown) => { try { return v ? JSON.parse(String(v)) : []; } catch { return []; } };
    return json({
      candidate: { ...candidate, skills: parseJson(candidate.skills), projects: parseJson(candidate.projects) },
      attempt,
      part1Answers: p1.results ?? [],
      part2Answers: p2.results ?? [],
      part3Answers: [],
      interviewQuestions: (iq.results ?? []).map((q) => ({ question: q.question, model_answer: q.model_answer ?? null, follow_up: q.follow_up ?? null, based_on: q.based_on ?? null })),
      interviewGuide: (await getFeatures(env)).interviewGuide,
      integrity: { events, pastes: paste?.n ?? 0, maxPaste: paste?.max_chars ?? 0 },
    });
  }

  return null;
}

/* ------------------------------------------------------------------ *
 * Grading
 * ------------------------------------------------------------------ */

type Signals = { maxPaste: number; pasteEvents: number; typed: number; pasted: number; activeMs: number };

/** Per-question paste and typing signals for one candidate's Part 2, from attempt_events. */
async function pasteSignals(env: Env, candidateId: string): Promise<Record<string, Signals>> {
  const rows = (await env.DB.prepare(
    `SELECT question_id,
            SUM(CASE WHEN type = 'paste' THEN 1 ELSE 0 END)                      AS paste_events,
            MAX(CASE WHEN type = 'paste' THEN chars END)                         AS max_paste,
            MAX(CASE WHEN type = 'metrics' THEN typed END)                       AS typed,
            MAX(CASE WHEN type = 'metrics' THEN pasted END)                      AS pasted,
            MAX(CASE WHEN type = 'metrics' THEN ms END)                          AS ms
     FROM attempt_events
     WHERE candidate_id = ? AND part = 2 AND type IN ('paste', 'metrics') AND question_id IS NOT NULL
     GROUP BY question_id`
  ).bind(candidateId).all<{ question_id: string; paste_events: number; max_paste: number | null; typed: number | null; pasted: number | null; ms: number | null }>()).results ?? [];
  const out: Record<string, Signals> = {};
  for (const r of rows) {
    out[r.question_id] = { maxPaste: r.max_paste ?? 0, pasteEvents: r.paste_events ?? 0, typed: r.typed ?? 0, pasted: r.pasted ?? 0, activeMs: r.ms ?? 0 };
  }
  return out;
}

/** Run fn over items, at most `limit` at a time. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) { const item = items[next++]; await fn(item); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Grade every answer of one writers' candidate (both parts) and store marks + reasoning. */
export async function gradeDocsCandidate(env: Env, candidateId: string, claim: string): Promise<void> {
  const cfg = await getDocsConfig(env);
  await ensureFeatureCols(env);
  // Assessment settings → AI-likelihood on every answer: Part 1 gets the estimate too.
  const estimateP1 = (await getFeatures(env)).aiLikelihoodAll;
  const p1 = await env.DB.prepare(
    `SELECT qb.id AS question_id, qb.prompt, qb.marks, qb.word_limit, qb.reference_answer, qb.rubric, a.answer_text
     FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id
     LEFT JOIN part1_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
     WHERE pa.candidate_id = ?`
  ).bind(candidateId).all<{ question_id: string; prompt: string; marks: number; word_limit: number | null; reference_answer: string | null; rubric: string | null; answer_text: string | null }>();

  // At most 6 answers are graded at once: a Part 1 can hold 20+ short items, and this
  // keeps one request well inside the per-request limits.
  await pool(p1.results ?? [], 6, async (q) => {
    const g = await gradeWritingAnswer(env, { part: 'part1', prompt: q.prompt, maxMarks: q.marks, answerText: q.answer_text ?? '', wordLimit: q.word_limit || cfg.part1WordLimit, referenceAnswer: q.reference_answer, guidance: q.rubric, estimateAi: estimateP1 });
    await env.DB.prepare(
      `INSERT INTO part1_answers (candidate_id, question_id, answer_text, ai_score, ai_reasoning, deductions, max_marks, ai_content_pct, scored_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM candidates WHERE id = ? AND grading_claim = ?)
       ON CONFLICT (candidate_id, question_id)
       DO UPDATE SET ai_score = excluded.ai_score, ai_reasoning = excluded.ai_reasoning, deductions = excluded.deductions, max_marks = excluded.max_marks, ai_content_pct = excluded.ai_content_pct, scored_at = excluded.scored_at`
    ).bind(candidateId, q.question_id, q.answer_text ?? '', g.score, g.reasoning, JSON.stringify(g.deductions), q.marks, estimateP1 ? g.aiContentPercent ?? null : null, nowIso(), candidateId, claim).run();
  });

  const signals = await pasteSignals(env, candidateId);
  const p2 = await env.DB.prepare(
    `SELECT pq.id AS question_id, pq.prompt, pq.marks, pq.word_limit, qb.reference_answer, qb.rubric, a.answer_text
     FROM part2_questions pq
     LEFT JOIN question_bank qb ON qb.id = pq.source_question_id
     LEFT JOIN part2_answers a ON a.question_id = pq.id AND a.candidate_id = pq.candidate_id
     WHERE pq.candidate_id = ?`
  ).bind(candidateId).all<{ question_id: string; prompt: string; marks: number; word_limit: number | null; reference_answer: string | null; rubric: string | null; answer_text: string | null }>();

  // Same cap as Part 1: at most 6 answers are graded at once.
  await pool(p2.results ?? [], 6, async (q) => {
    const g = await gradeWritingAnswer(env, {
      part: 'part2', prompt: q.prompt, maxMarks: q.marks, answerText: q.answer_text ?? '',
      wordLimit: q.word_limit || cfg.wordLimit, authSignals: signals[q.question_id],
      referenceAnswer: q.reference_answer, guidance: q.rubric,
    });
    await env.DB.prepare(
      `INSERT INTO part2_answers (candidate_id, question_id, answer_text, ai_score, ai_reasoning, deductions, max_marks, ai_content_pct, scored_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM candidates WHERE id = ? AND grading_claim = ?)
       ON CONFLICT (candidate_id, question_id)
       DO UPDATE SET ai_score = excluded.ai_score, ai_reasoning = excluded.ai_reasoning, deductions = excluded.deductions, max_marks = excluded.max_marks, ai_content_pct = excluded.ai_content_pct, scored_at = excluded.scored_at`
    ).bind(candidateId, q.question_id, q.answer_text ?? '', g.score, g.reasoning, JSON.stringify(g.deductions), q.marks, g.aiContentPercent ?? null, nowIso(), candidateId, claim).run();
  });
}

/**
 * Backstop for abandoned attempts on the writers site: a part left running past its
 * time plus the grace window, or a candidate who closed Part 1 and never started
 * Part 2, is finalised so grading can go ahead. Returns how many were closed.
 */
export async function closeTimedOutDocs(env: Env): Promise<number> {
  const cfg = await getDocsConfig(env);
  const grace = Number(env.STALE_GRACE_MINUTES ?? 30) * 60;
  const p1Cut = cfg.part1.minutes * 60 + grace;
  const p2Cut = cfg.part2.minutes * 60 + grace;
  const rows = await env.DB.prepare(
    `SELECT candidate_id, part1_started_at, part1_submitted_at, part1_deadline_at, part2_started_at, part2_submitted_at, part2_deadline_at, resumed_at FROM attempts
     WHERE part2_submitted_at IS NULL AND part1_started_at IS NOT NULL`
  ).all<Record<string, string | null>>();
  // Each close is 3 queries; at most 10 per request keeps this call inside the
  // Workers Free limit of 50 D1 queries per request. The rest close on the next refresh.
  const MAX_CLOSE_PER_CALL = 10;
  const now = Date.now();
  const age = (t: string | null) => (t ? (now - new Date(t.includes('T') ? t : t.replace(' ', 'T') + 'Z').getTime()) / 1000 : 0);
  let closed = 0;
  for (const a of rows.results ?? []) {
    // Each part's own hard end time decides (see the support sweep); the current
    // setting is only a fallback for attempts without one.
    const pastDeadline = (d: string | null) => (d ? age(d) > grace : null);
    const p1Stale = !a.part1_submitted_at && (pastDeadline(a.part1_deadline_at) ?? age(a.part1_started_at) > p1Cut);
    const p2Stale = !!a.part2_started_at && !a.part2_submitted_at && (pastDeadline(a.part2_deadline_at) ?? age(a.part2_started_at) > p2Cut);
    // Between the parts, measured from Part 1's close or an admin Resume, whichever is
    // later, so a Resume isn't undone by this sweep a minute later.
    const betweenStale = !!a.part1_submitted_at && !a.part2_started_at && Math.min(age(a.part1_submitted_at), a.resumed_at ? age(a.resumed_at) : Infinity) > p2Cut;
    if (!p1Stale && !p2Stale && !betweenStale) continue;
    if (closed >= MAX_CLOSE_PER_CALL) break;
    const cid = a.candidate_id as string;
    await env.DB.batch([
      env.DB.prepare("UPDATE attempts SET part1_submitted_at = COALESCE(part1_submitted_at, datetime('now')), part2_submitted_at = COALESCE(part2_submitted_at, datetime('now')) WHERE candidate_id = ?").bind(cid),
      env.DB.prepare("UPDATE candidates SET status = 'submitted' WHERE id = ? AND status IN ('part2_ready','in_progress')").bind(cid),
    ]);
    await audit(env, 'auto_close_timed_out', cid, betweenStale ? 'never started Part 2' : 'attempt exceeded allotted time + grace');
    closed++;
  }
  return closed;
}

/* ------------------------------------------------------------------ *
 * Export
 * ------------------------------------------------------------------ */

const csvEsc = (v: unknown) => {
  let s = v == null ? '' : String(v);
  // Neutralise spreadsheet formulas in free text (a candidate answer starting with "=").
  if (/^[\s\u3000]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s; // also after leading spaces, and full-width = + - @
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const words = (t: string | null) => { const w = (t || '').trim(); return w ? w.split(/\s+/).length : 0; };
const fmtDed = (raw: unknown) => {
  try { const a = raw ? JSON.parse(String(raw)) : []; return Array.isArray(a) ? a.map((d: any) => `-${d.marks}: ${d.reason}`).join(' | ') : ''; } catch { return ''; }
};

async function exportDocsCsv(env: Env, url: URL): Promise<Response> {
  await ensureFeatureCols(env);
  const fmt = url.searchParams.get('format') === 'full' ? 'full' : 'summary';
  const collegeFilter = url.searchParams.get('college') || 'all';
  const statusFilter = url.searchParams.get('status') || 'all';
  const cfg = await getDocsConfig(env);

  await ensurePipeline(env);
  let cands = (await env.DB.prepare('SELECT * FROM candidates ORDER BY college, created_at').all<Candidate & { stage?: string | null }>()).results ?? [];
  if (collegeFilter === '__none') cands = cands.filter((c) => !c.college);
  else if (collegeFilter !== 'all') cands = cands.filter((c) => (c.college || '') === collegeFilter);
  cands = cands.filter((c) => matchesStatusFilter(c, statusFilter));
  const emailOut = (e: string) => (e.startsWith('pending+') ? '' : e);

  // Whole-cohort reads, grouped in memory (one query per table, not per candidate).
  const p1 = (await env.DB.prepare(
    `SELECT pa.candidate_id AS cid, pa.position, qb.prompt, qb.word_limit, a.answer_text, a.ai_score, a.max_marks, qb.marks, a.ai_reasoning, a.deductions, a.ai_content_pct, a.manual_score, a.manual_reason
     FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id
     LEFT JOIN part1_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
     ORDER BY pa.candidate_id, pa.position`
  ).all<any>()).results ?? [];
  const p2 = (await env.DB.prepare(
    `SELECT pq.candidate_id AS cid, pq.position, pq.prompt, pq.word_limit, a.answer_text, a.ai_score, a.max_marks, pq.marks, a.ai_reasoning, a.deductions, a.ai_content_pct, a.manual_score, a.manual_reason
     FROM part2_questions pq
     LEFT JOIN part2_answers a ON a.question_id = pq.id AND a.candidate_id = pq.candidate_id
     ORDER BY pq.candidate_id, pq.position`
  ).all<any>()).results ?? [];
  const attempts = new Map(((await env.DB.prepare('SELECT * FROM attempts').all<any>()).results ?? []).map((a) => [a.candidate_id, a]));
  const group = (rows: any[]) => { const m = new Map<string, any[]>(); for (const r of rows) { if (!m.has(r.cid)) m.set(r.cid, []); m.get(r.cid)!.push(r); } return m; };
  const g1 = group(p1), g2 = group(p2);
  // A manager's manual mark counts instead of the AI's.
  const eff = (r: any) => (r.manual_score != null ? Number(r.manual_score) : r.ai_score != null ? Number(r.ai_score) : null);
  const sum = (rows: any[] = []) => ({
    awarded: rows.reduce((s, r) => s + (eff(r) ?? 0), 0),
    // Before grading, an answer row holds max_marks' column default, so use the question's marks.
    max: rows.reduce((s, r) => s + Number((eff(r) != null ? r.max_marks : null) ?? r.marks ?? 0), 0),
    graded: rows.some((r) => eff(r) != null),
  });
  const totalOf = (c: Candidate, s1: { awarded: number }, s2: { awarded: number }) => (c.manual_total != null ? Number(c.manual_total) : s1.awarded + s2.awarded);
  const pasteRows = (await env.DB.prepare(
    "SELECT candidate_id AS cid, COUNT(*) AS pastes, COALESCE(SUM(chars), 0) AS chars FROM attempt_events WHERE part = 2 AND type = 'paste' GROUP BY candidate_id"
  ).all<{ cid: string; pastes: number; chars: number }>()).results ?? [];
  const pasteBy = new Map(pasteRows.map((r) => [r.cid, r]));
  const pasteStats = (cid: string) => pasteBy.get(cid) ?? { pastes: 0, chars: 0 };

  const lines: string[] = [];
  if (fmt === 'summary') {
    lines.push(['College', 'Name', 'Email', 'Status', 'Logins', 'Part 1 score', 'Part 1 max', 'Part 2 score', 'Part 2 max', 'Total score', 'Total max', 'Graded', 'Part 1 left the test', 'Part 2 tab switches', 'Part 2 pastes', 'Part 2 pasted characters', 'Total set by manager'].join(','));
    for (const c of cands) {
      const s1 = sum(g1.get(c.id)), s2 = sum(g2.get(c.id));
      const at = attempts.get(c.id) || {};
      const ps = pasteStats(c.id);
      lines.push([
        csvEsc(c.college || ''), csvEsc(c.name), csvEsc(emailOut(c.email)), csvEsc(statusWithStage(c)), at.login_count ?? '',
        s1.awarded, s1.max, s2.awarded, s2.max, totalOf(c, s1, s2), s1.max + s2.max, s1.graded || s2.graded ? 'yes' : 'no',
        at.part1_tab_switch_count ?? 0, at.part2_tab_switch_count ?? 0, ps.pastes, ps.chars,
        c.manual_total != null ? csvEsc(`yes (AI total ${s1.awarded + s2.awarded})${c.manual_total_reason ? `: ${c.manual_total_reason}` : ''}`) : '',
      ].join(','));
    }
  } else {
    lines.push(['College', 'Name', 'Email', 'Status', 'Total score', 'Total max', 'Part', 'Q#', 'Question', 'Candidate answer', 'Words', 'Word limit', 'Score', 'Q max', 'AI reasoning', 'Deductions', 'AI-likelihood % (estimate)', 'AI score', 'Manual mark reason'].join(','));
    for (const c of cands) {
      const r1 = g1.get(c.id) || [], r2 = g2.get(c.id) || [];
      const s1 = sum(r1), s2 = sum(r2);
      const base = [csvEsc(c.college || ''), csvEsc(c.name), csvEsc(emailOut(c.email)), csvEsc(statusWithStage(c)), totalOf(c, s1, s2), s1.max + s2.max];
      const row = (part: string, q: any, i: number) => [
        ...base, part, i + 1, csvEsc(q.prompt), csvEsc(q.answer_text || ''), words(q.answer_text), q.word_limit || defaultWordLimit(cfg, part === 'Part 1' || part === 'part1' ? 'part1' : 'part2'),
        eff(q) ?? '', (eff(q) != null ? q.max_marks : null) ?? q.marks ?? '', csvEsc(q.ai_reasoning || ''), csvEsc(fmtDed(q.deductions)),
        q.ai_content_pct != null ? Math.round(q.ai_content_pct) : '',
        q.ai_score ?? '', q.manual_score != null ? csvEsc(`changed by manager${q.manual_reason ? `: ${q.manual_reason}` : ''}`) : '',
      ].join(',');
      r1.forEach((q, i) => lines.push(row('Part 1', q, i)));
      r2.forEach((q, i) => lines.push(row('Part 2', q, i)));
      if (!r1.length && !r2.length) lines.push([...base, '', '', '(not started)', '', '', '', '', '', '', '', ''].join(','));
    }
  }
  const fname = `talo-writers-${fmt}-${new Date().toISOString().slice(0, 10)}.csv`;
  return new Response('﻿' + lines.join('\r\n'), {
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${fname}"`, 'Cache-Control': 'no-store' },
  });
}

/* ------------------------------------------------------------------ *
 * Daily retention purge (cron)
 * ------------------------------------------------------------------ */

/**
 * Deletes every candidate older than DATA_RETENTION_DAYS, with all their answers,
 * questions and resume files. It works set-based: one DELETE per table for the
 * whole expired group, plus one R2 call per 1,000 resume files. The query count
 * stays fixed however many candidates expire, which keeps it under the Workers
 * Free limit of 50 D1 queries per invocation. Expired admin sessions go too.
 */
export async function purgeExpiredDocs(env: Env): Promise<void> {
  const days = Math.max(1, Math.round(Number(env.DATA_RETENTION_DAYS) || 15));
  const age = `-${days} days`;
  const expired = (await env.DB.prepare("SELECT resume_r2_key FROM candidates WHERE created_at < datetime('now', ?)")
    .bind(age).all<{ resume_r2_key: string | null }>()).results ?? [];
  const keys = expired.map((r) => r.resume_r2_key).filter((k): k is string => !!k);
  // If a resume file can't be deleted, nothing is deleted this run: the rows are
  // what point at the files, so deleting them anyway would leave files no purge can find.
  // Tomorrow's run tries again.
  try {
    // Resume files live in the team's own database (src/lib/files.ts): one statement.
    if (keys.length) {
      await ensureFileTable(env);
      await env.DB.prepare("DELETE FROM resume_files WHERE key IN (SELECT resume_r2_key FROM candidates WHERE created_at < datetime('now', ?))").bind(age).run();
      await deleteFilesInBucket(env, keys); // S3, when files are kept there (lib/files.ts)
    }
    await deleteVideosOlderThan(env, age); // video clips (lib/videos.ts), in S3
  } catch (err) {
    console.error('Retention purge postponed: resume files could not be deleted', err);
    return;
  }
  const sub = "SELECT id FROM candidates WHERE created_at < datetime('now', ?)";
  // Only tables that exist (one look-up, instead of creating each table first): keeps
  // the purge well inside the Free plan's 50 statements per run.
  const have = new Set(((await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results ?? []).map((r) => r.name));
  const tables = (['candidate_videos', 'code_runs', 'webhook_outbox', 'answer_replays', 'candidate_ratings', 'candidate_feedback', 'interview_slots', 'code_checks', 'interview_handoffs', 'candidate_stage_log', 'candidate_photos', 'candidate_mail', 'candidate_codes', 'attempt_events', 'interview_questions', 'part3_answers', 'part2_answers', 'part1_answers', 'part3_assignments', 'part2_questions', 'part1_assignments', 'part1_seen', 'attempts'] as string[]).filter((tb) => have.has(tb));
  await env.DB.batch([
    ...tables.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE candidate_id IN (${sub})`).bind(age)),
    // Answer fingerprints (copy check against past drives): the link to the candidate goes; the fingerprint stays for PRINT_DAYS.
    ...(have.has('answer_prints') ? [
      env.DB.prepare(`UPDATE answer_prints SET candidate_id = NULL WHERE candidate_id IN (${sub})`).bind(age),
      env.DB.prepare('DELETE FROM answer_prints WHERE julianday(created_at) < julianday(\'now\') - ?').bind(PRINT_DAYS),
    ] : []),
    env.DB.prepare("DELETE FROM candidates WHERE created_at < datetime('now', ?)").bind(age),
    env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"),
    // The activity log keeps snapshots of deleted candidates; it follows the same
    // retention period, as the privacy notice promises.
    env.DB.prepare("DELETE FROM admin_audit WHERE created_at < datetime('now', ?)").bind(age),
  ]);
  if (keys.length || expired.length) await audit(env, 'retention_purge', null, `${expired.length} candidate(s) older than ${days} days deleted`);
}
