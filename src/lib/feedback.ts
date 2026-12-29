import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce } from './db';
import { emailConfigured, sendEmail, htmlEscape } from './email';
import { generateCandidateFeedback, type FeedbackText } from './openai';
import { EFFECTIVE_SCORE_SQL } from './scoring';
import { isDocs } from './team';
import { readSignedToken, signedToken } from './booking';

/**
 * Feedback for candidates after results (both teams).
 *
 * A manager has the AI write short feedback from a graded candidate's answers: a
 * summary, what went well, what to work on, and a level for each section (Strong,
 * Good, Developing, Needs work). No marks, scores, model answers or rubric points are
 * shown to the candidate: the levels come from marks on the server, and the AI is told
 * never to give away solutions. The manager can edit the text, then copy or email the
 * candidate a private link (/feedback/#t=…, signed, 30 days) to a page they can read
 * and print.
 *
 *   GET    /api/admin/candidates/:id/feedback          the report (or null) and whether one can be written
 *   POST   /api/admin/candidates/:id/feedback          write it with AI (replaces) (manager)
 *   PUT    /api/admin/candidates/:id/feedback          {summary, strengths[], improve[]} edit (manager)
 *   DELETE /api/admin/candidates/:id/feedback          remove (manager)
 *   POST   /api/admin/candidates/:id/feedback/link     {send} the private link; emails it if send (manager)
 *   GET    /api/admin/feedback/pending                 graded candidates with no feedback yet (25 at a time)
 *   GET    /api/feedback?t=…                           the candidate's own page (public, token only)
 */

export const FEEDBACK_LIMITS = { linkDays: 30, maxPoints: 4, maxPoint: 300, maxSummary: 800 };
const ELIGIBLE = "('evaluated', 'shortlisted', 'rejected')";

export interface Section { name: string; level: string }
export interface FeedbackReport extends FeedbackText { sections: Section[] }

export async function ensureFeedback(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'candidate_feedback', async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS candidate_feedback (
         candidate_id TEXT PRIMARY KEY,
         report TEXT NOT NULL,
         written_by TEXT,
         written_at TEXT NOT NULL,
         edited_by TEXT,
         edited_at TEXT,
         sent_at TEXT)`
    ).run();
  });
}

const SECTION_NAMES: Record<string, string> = {
  sql: 'SQL', python: 'Python', dsa: 'Problem solving', scenario: 'Support scenarios', mcq: 'Multiple choice',
  part1: 'Part 1: writing', part2: 'Part 2: open book',
};
export function sectionName(category: string | null): string {
  const c = String(category || '').toLowerCase();
  return SECTION_NAMES[c] || (c ? c.charAt(0).toUpperCase() + c.slice(1) : 'Other');
}
/** A level for a share of marks (0–100); never the number itself. */
export function levelFor(pct: number): string {
  return pct >= 75 ? 'Strong' : pct >= 50 ? 'Good' : pct >= 25 ? 'Developing' : 'Needs work';
}

type Item = { category: string | null; question: string; answer: string | null; score: number | null; max: number | null; reason: string | null; graded: number };

async function gradedItems(env: Env, candidateId: string): Promise<Item[]> {
  const graded = '(a.scored_at IS NOT NULL OR a.manual_score IS NOT NULL)';
  const p1 = await env.DB.prepare(
    `SELECT qb.category, qb.prompt AS question, a.answer_text AS answer, ${EFFECTIVE_SCORE_SQL.replace(/(manual_score|ai_score)/g, 'a.$1')} AS score,
            a.max_marks AS max, COALESCE(a.manual_reason, a.ai_reasoning) AS reason, CASE WHEN ${graded} THEN 1 ELSE 0 END AS graded
       FROM part1_assignments pa JOIN question_bank qb ON qb.id = pa.question_id
       LEFT JOIN part1_answers a ON a.question_id = pa.question_id AND a.candidate_id = pa.candidate_id
      WHERE pa.candidate_id = ? ORDER BY pa.position`
  ).bind(candidateId).all<Item>();
  const p2 = await env.DB.prepare(
    `SELECT 'part2' AS category, pq.prompt AS question, a.answer_text AS answer, ${EFFECTIVE_SCORE_SQL.replace(/(manual_score|ai_score)/g, 'a.$1')} AS score,
            a.max_marks AS max, COALESCE(a.manual_reason, a.ai_reasoning) AS reason, CASE WHEN ${graded} THEN 1 ELSE 0 END AS graded
       FROM part2_questions pq LEFT JOIN part2_answers a ON a.question_id = pq.id AND a.candidate_id = pq.candidate_id
      WHERE pq.candidate_id = ? ORDER BY pq.position`
  ).bind(candidateId).all<Item>().catch(() => ({ results: [] as Item[] }));
  return [...(p1.results ?? []), ...(p2.results ?? [])];
}

/** Levels by section, from marks (sections with nothing graded are left out). */
export function sectionsOf(items: Item[]): Section[] {
  const by = new Map<string, { got: number; max: number }>();
  for (const it of items) {
    if (!it.graded || !(Number(it.max) > 0)) continue;
    const k = sectionName(it.category);
    const s = by.get(k) ?? { got: 0, max: 0 };
    s.got += Math.max(0, Number(it.score) || 0); s.max += Number(it.max);
    by.set(k, s);
  }
  return [...by.entries()].map(([name, s]) => ({ name, level: levelFor((s.got / s.max) * 100) }));
}

function cleanPoints(v: unknown): string[] {
  return (Array.isArray(v) ? v : typeof v === 'string' ? v.split('\n') : [])
    .map((x) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, FEEDBACK_LIMITS.maxPoint)).filter(Boolean).slice(0, FEEDBACK_LIMITS.maxPoints);
}

async function readReport(env: Env, id: string) {
  const row = await env.DB.prepare('SELECT * FROM candidate_feedback WHERE candidate_id = ?').bind(id).first<Record<string, string | null>>();
  if (!row) return null;
  let report: FeedbackReport | null = null;
  try { report = JSON.parse(String(row.report)) as FeedbackReport; } catch { /* ignore */ }
  return report ? { report, writtenBy: row.written_by, writtenAt: row.written_at, editedBy: row.edited_by, editedAt: row.edited_at, sentAt: row.sent_at } : null;
}

type Audit = (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>;

export async function handleFeedbackAdmin(request: Request, env: Env, path: string, role: string, who: () => Promise<string>, audit: Audit): Promise<Response | null> {
  const m = path.match(/^\/api\/admin\/candidates\/([^/]+)\/feedback(\/link)?$/);
  if (path !== '/api/admin/feedback/pending' && !m) return null;
  await ensureFeedback(env);

  if (path === '/api/admin/feedback/pending') {
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, { status: 405 });
    const rows = (await env.DB.prepare(
      `SELECT c.id FROM candidates c
        WHERE c.status IN ${ELIGIBLE}
          AND NOT EXISTS (SELECT 1 FROM candidate_feedback f WHERE f.candidate_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM part1_answers a WHERE a.candidate_id = c.id AND TRIM(COALESCE(a.answer_text, '')) <> '' AND a.scored_at IS NULL AND a.manual_score IS NULL)
          AND EXISTS (SELECT 1 FROM part1_answers a WHERE a.candidate_id = c.id AND (a.scored_at IS NOT NULL OR a.manual_score IS NOT NULL))
        ORDER BY c.name COLLATE NOCASE LIMIT 25`
    ).all<{ id: string }>()).results ?? [];
    const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM candidates c WHERE c.status IN ${ELIGIBLE} AND NOT EXISTS (SELECT 1 FROM candidate_feedback f WHERE f.candidate_id = c.id)`).first<{ n: number }>();
    return json({ ids: rows.map((r) => r.id), left: Number(total?.n || 0) });
  }

  const id = decodeURIComponent(m![1]);
  const c = await env.DB.prepare('SELECT id, name, email, status FROM candidates WHERE id = ?').bind(id).first<{ id: string; name: string | null; email: string; status: string }>();
  if (!c) return json({ error: 'Not found' }, { status: 404 });
  const eligible = ['evaluated', 'shortlisted', 'rejected'].includes(c.status);

  if (!m![2] && request.method === 'GET') return json({ eligible, email: emailConfigured(env), ...(await readReport(env, id) ?? { report: null }) });
  if (role !== 'manager') return json({ error: 'Only a manager can write or send feedback.' }, { status: 403 });

  if (m![2]) {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
    if (!(await readReport(env, id))) return json({ error: 'Write the feedback first.' }, { status: 409 });
    const b = await request.json<{ send?: unknown }>().catch(() => ({} as { send?: unknown }));
    const { token, expiresAt } = await signedToken(env, id, 'feedback', FEEDBACK_LIMITS.linkDays);
    const link = `${new URL(request.url).origin}/feedback/#t=${token}`;
    let emailed = false;
    if (b.send === true) {
      if (c.email.startsWith('pending+')) return json({ error: 'This candidate has no email address yet.' }, { status: 409 });
      const name = c.name ? ` ${c.name}` : '';
      const text = `Hello${name},\n\nThank you for taking our assessment. We've written some feedback on how you did, with what went well and what to work on next:\n\n${link}\n\nThe link is only for you and works until ${new Date(expiresAt).toDateString()}.\n\nBest wishes,\nThe Hevo hiring team`;
      emailed = await sendEmail(env, { to: c.email, subject: 'Your assessment feedback', text, html: `<div style="font-family:sans-serif;white-space:pre-wrap">${htmlEscape(text).replace(htmlEscape(link), `<a href="${htmlEscape(link)}">${htmlEscape(link)}</a>`)}</div>`, idempotencyKey: `feedback-${id}-${token.slice(-12)}` });
      if (emailed) await env.DB.prepare('UPDATE candidate_feedback SET sent_at = ? WHERE candidate_id = ?').bind(new Date().toISOString(), id).run();
      await audit(env, 'feedback_sent', id, emailed ? 'emailed the feedback link' : 'feedback email failed');
    }
    return json({ ok: true, link, expiresAt, emailed });
  }

  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM candidate_feedback WHERE candidate_id = ?').bind(id).run();
    await audit(env, 'feedback', id, 'feedback removed');
    return json({ ok: true, report: null });
  }

  if (request.method === 'PUT') {
    const cur = await readReport(env, id);
    if (!cur) return json({ error: 'Write the feedback first.' }, { status: 409 });
    const b = await request.json<{ summary?: unknown; strengths?: unknown; improve?: unknown }>().catch(() => ({} as Record<string, unknown>));
    const report: FeedbackReport = {
      sections: cur.report.sections,
      summary: typeof b.summary === 'string' ? b.summary.trim().slice(0, FEEDBACK_LIMITS.maxSummary) : cur.report.summary,
      strengths: b.strengths === undefined ? cur.report.strengths : cleanPoints(b.strengths),
      improve: b.improve === undefined ? cur.report.improve : cleanPoints(b.improve),
    };
    if (!report.summary) return json({ error: 'The summary can\u2019t be empty.' }, { status: 400 });
    await env.DB.prepare('UPDATE candidate_feedback SET report = ?, edited_by = ?, edited_at = ? WHERE candidate_id = ?').bind(JSON.stringify(report), await who(), new Date().toISOString(), id).run();
    await audit(env, 'feedback', id, 'feedback edited');
    return json({ ok: true, ...(await readReport(env, id)) });
  }

  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
  if (!eligible) return json({ error: 'Feedback can be written once the candidate is graded (Evaluated, Shortlisted or Rejected).' }, { status: 409 });
  const items = await gradedItems(env, id);
  if (!items.some((x) => x.graded)) return json({ error: 'Nothing is graded yet.' }, { status: 409 });
  const text = await generateCandidateFeedback(env, items.map((x) => ({
    section: sectionName(x.category), question: x.question, answer: x.answer || '',
    pct: x.graded && Number(x.max) > 0 ? ((Number(x.score) || 0) / Number(x.max)) * 100 : null, reason: x.reason || '',
  })), isDocs(env) ? 'writer' : 'support');
  if (!text.summary) return json({ error: 'The AI returned no feedback; try again.' }, { status: 502 });
  const report: FeedbackReport = { ...text, sections: sectionsOf(items) };
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO candidate_feedback (candidate_id, report, written_by, written_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(candidate_id) DO UPDATE SET report = excluded.report, written_by = excluded.written_by, written_at = excluded.written_at, edited_by = NULL, edited_at = NULL`
  ).bind(id, JSON.stringify(report), await who(), now).run();
  await audit(env, 'feedback', id, 'feedback written');
  return json({ ok: true, ...(await readReport(env, id)) });
}

/** The candidate's own feedback page: the report only, never marks. */
export async function handleFeedbackPublic(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, { status: 405 });
  const t = new URL(request.url).searchParams.get('t');
  const whoT = await readSignedToken(env, t, 'feedback');
  if (!whoT) return json({ error: 'This link is not valid or has expired. Please ask the hiring team for a new one.' }, { status: 404 });
  const tenv = whoT.tenv;
  await ensureFeedback(tenv);
  const c = await tenv.DB.prepare('SELECT name FROM candidates WHERE id = ?').bind(whoT.candidateId).first<{ name: string | null }>();
  const r = c ? await readReport(tenv, whoT.candidateId) : null;
  if (!c || !r) return json({ error: 'This feedback is no longer available.' }, { status: 410 });
  const { summary, strengths, improve, sections } = r.report;
  return json({ name: c.name, role: isDocs(tenv) ? 'writer' : 'support', report: { summary, strengths, improve, sections } }, { headers: { 'Cache-Control': 'no-store' } });
}
