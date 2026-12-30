import type { Env } from '../types';
import { deletePadsFor } from '../lib/pad';
import { adminWho, json, type AdminContext } from '../lib/auth';
import { authDb, newId } from '../lib/db';
import { deleteFiles, getFile, MAX_RESUME_BYTES, putFile } from '../lib/files';
import { extractResumeText } from '../lib/resume';
import { generateLiveProbes } from '../lib/openai';
import { isMultiTeam } from '../lib/teams';
import { liveBoard } from './admin-live-marking';
import { deadlineOf, LIVE_GRACE_MS, normalizeProbes, PROBE_RESUME_CHARS, renderPrompt, RESUME_TEXT_MAX, settleTest, validateCandidate, type LiveTestRow, type Probe } from '../lib/live';

/**
 * Live interviews, phase 2: the candidates (Support team).
 *
 * Who sees what:
 *   manager (and owner)  every live candidate; adds, edits, removes, uploads resumes
 *   interviewer          only the candidates assigned to them; reads the resume and
 *                        makes the AI probes for them; changes nothing else
 *   panel member         no live candidates (they work on the campus test)
 *
 *   GET    /api/admin/live/candidates              the list, plus hiring roles and interviewers to pick from
 *   POST   /api/admin/live/candidates              add (manager)
 *   GET    /api/admin/live/candidates/:id          one candidate in full: resume text and probes
 *   PUT    /api/admin/live/candidates/:id          edit (manager); may include resume_text
 *   DELETE /api/admin/live/candidates/:id          remove, with the resume file and their tests (manager)
 *   POST   /api/admin/live/candidates/:id/resume   upload the resume PDF, form field "file" (manager)
 *   GET    /api/admin/live/candidates/:id/resume   the PDF
 *   POST   /api/admin/live/candidates/:id/probes   make the AI probes (manager or the assigned interviewer)
 */

import { deleteAfterSql, liveRetentionDays } from '../lib/live-retention';

export type AuditFn = (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>;

type CandRow = {
  id: string; name: string; email: string; phone: string; template_slug: string; level: string;
  interviewer_id: string | null; interviewer_name: string; focus_note: string;
  resume_key: string | null; resume_filename: string | null; resume_size: number; resume_text: string | null; resume_at: string | null;
  probes_json: string | null; probes_at: string | null; probes_by: string | null; status: string;
  decision: string; decision_note: string; decided_by: string | null; decided_at: number | null;
  created_by: string | null; created_at: string; updated_at: string; updated_by: string | null;
};
type Staff = { id: string; name: string; email: string; role: string };

const LIST_COLS = `id, name, email, phone, template_slug, level, interviewer_id, interviewer_name, focus_note, resume_filename, resume_size,
  resume_at, (resume_key IS NOT NULL) AS has_resume, LENGTH(COALESCE(resume_text, '')) AS resume_chars, probes_at, probes_by,
  (CASE WHEN probes_json IS NULL THEN 0 ELSE json_array_length(probes_json) END) AS probe_count, status, created_by, created_at, updated_at,
  decision, decision_note, decided_by, decided_at`;

const PROBE_COOLDOWN_MS = 20_000;
const NO_CASES = 'None were provided: the test has not been issued yet.';

const parse = <T>(s: string | null | undefined, fallback: T): T => { try { return s ? (JSON.parse(s) as T) : fallback; } catch { return fallback; } };

/**
 * The people a manager can assign as the interviewer: the team's managers and
 * interviewers, and the owners. On a one-team site, every active staff account.
 */
async function interviewersFor(staffEnv: Env, team: string): Promise<Staff[]> {
  const db = authDb(staffEnv);
  const mainEmail = (staffEnv.ADMIN_EMAIL || '').trim().toLowerCase();
  try {
    if (isMultiTeam(staffEnv)) {
      const rows = (await db.prepare(
        `SELECT u.id, u.username AS name, COALESCE(u.email, '') AS email,
                CASE WHEN COALESCE(u.is_owner, 0) = 1 OR (?1 <> '' AND lower(u.email) = ?1) THEN 'owner' ELSE COALESCE(tm.role, '') END AS role
         FROM admin_users u LEFT JOIN team_members tm ON tm.user_id = u.id AND tm.team = ?2
         WHERE COALESCE(u.active, 1) = 1
           AND (tm.role IN ('manager', 'interviewer') OR COALESCE(u.is_owner, 0) = 1 OR (?1 <> '' AND lower(u.email) = ?1))
         ORDER BY u.username`
      ).bind(mainEmail, team).all<Staff>()).results ?? [];
      return rows;
    }
    return (await db.prepare("SELECT id, username AS name, COALESCE(email, '') AS email, role FROM admin_users WHERE COALESCE(active, 1) = 1 ORDER BY username").all<Staff>()).results ?? [];
  } catch {
    return []; // staff tables not made yet (a brand-new site): nobody to pick
  }
}

function fullOut(r: CandRow) {
  return {
    id: r.id, name: r.name, email: r.email, phone: r.phone, role: r.template_slug, level: r.level,
    interviewer_id: r.interviewer_id, interviewer_name: r.interviewer_name, focus_note: r.focus_note,
    has_resume: !!r.resume_key, resume_filename: r.resume_filename, resume_size: r.resume_size, resume_at: r.resume_at,
    resume_text: r.resume_text ?? '',
    probes: parse<Probe[]>(r.probes_json, []), probes_at: r.probes_at, probes_by: r.probes_by,
    // Probes made before the latest resume was uploaded are out of date.
    probes_stale: !!(r.probes_at && r.resume_at && r.probes_at < r.resume_at),
    status: r.status, created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at, updated_by: r.updated_by,
    decision: r.decision ?? '', decision_note: r.decision_note ?? '', decided_by: r.decided_by, decided_at: r.decided_at,
  };
}

export async function handleLiveCandidateRoute(
  request: Request, env: Env, staffEnv: Env, path: string, actx: AdminContext, audit: AuditFn,
): Promise<Response | null> {
  if (path !== '/api/admin/live/candidates' && !path.startsWith('/api/admin/live/candidates/')) return null;
  const method = request.method;
  const isManager = actx.role === 'manager';
  const isInterviewer = actx.teamRole === 'interviewer';
  if (!isManager && !isInterviewer) {
    return json({ error: 'Live interview candidates are seen by managers and by the interviewer each one is assigned to.' }, { status: 403 });
  }
  const mine = (r: { interviewer_id: string | null }) => isManager || (!!actx.userId && r.interviewer_id === actx.userId);
  const nowIso = new Date().toISOString();

  // ---- The list ----
  if (path === '/api/admin/live/candidates' && method === 'GET') {
    const rows = isManager
      ? (await env.DB.prepare(`SELECT ${LIST_COLS} FROM live_candidates ORDER BY created_at DESC`).all()).results ?? []
      : (await env.DB.prepare(`SELECT ${LIST_COLS} FROM live_candidates WHERE interviewer_id = ? ORDER BY created_at DESC`).bind(actx.userId ?? '').all()).results ?? [];
    // Each candidate's latest test, with the clock applied (without writing: a read settles it later).
    type T = { candidate_id: string; public_id: string; status: string; started_at: number | null; duration_sec: number; extension_sec: number; link_expires_at: number; created_at: number };
    const tests = (await env.DB.prepare('SELECT candidate_id, public_id, status, started_at, duration_sec, extension_sec, link_expires_at, created_at FROM live_tests ORDER BY created_at').all<T>()).results ?? [];
    const latest = new Map<string, T>();
    for (const t of tests) latest.set(t.candidate_id, t);
    const now = Date.now();
    const effective = (t: T) => t.status === 'issued' && t.link_expires_at < now ? 'expired'
      : t.status === 'started' && (deadlineOf(t) ?? 0) + LIVE_GRACE_MS < now ? 'submitted' : t.status;
    const roles = (await env.DB.prepare('SELECT slug, title, level FROM live_templates ORDER BY level, title').all<{ slug: string; title: string; level: string }>()).results ?? [];
    const interviewers = isManager ? await interviewersFor(staffEnv, actx.team) : [];
    const board = await liveBoard(env, actx);
    return json({
      candidates: rows.map((r) => {
        const t = latest.get((r as { id: string }).id);
        const b = board.get((r as { id: string }).id);
        return {
          ...r, has_resume: !!(r as { has_resume: unknown }).has_resume, test_status: t ? effective(t) : null, test_reference: t?.public_id ?? null,
          score: b?.score ?? null, score_basis: b?.basis ?? 'none', markers: b?.markers ?? 0, disagree: !!b?.disagree, spread: b?.spread ?? null,
          verdicts: b?.verdicts.map((v) => ({ name: v.name, verdict: v.verdict, oncall: v.oncall })) ?? [], blind: !!b?.blind,
        };
      }),
      roles, interviewers, canEdit: isManager, me: actx.userId,
      ai: !!env.OPENAI_API_KEY,
    });
  }

  // ---- Add ----
  if (path === '/api/admin/live/candidates' && method === 'POST') {
    if (!isManager) return json({ error: 'Only a manager adds live interview candidates.' }, { status: 403 });
    const b = await request.json<Record<string, unknown>>().catch(() => null);
    const v = validateCandidate(b);
    if (!v.ok) return json({ error: v.error }, { status: 400 });
    const c = v.value;
    const tpl = await env.DB.prepare('SELECT slug, level, title FROM live_templates WHERE slug = ?').bind(c.role).first<{ slug: string; level: string; title: string }>();
    if (!tpl) return json({ error: 'That hiring role does not exist. Import the bank file first.' }, { status: 400 });
    let interviewerName = '';
    if (c.interviewer_id) {
      const iv = (await interviewersFor(staffEnv, actx.team)).find((s) => s.id === c.interviewer_id);
      if (!iv) return json({ error: 'Choose an interviewer from the list: a manager or interviewer in this team.' }, { status: 400 });
      interviewerName = iv.name;
    }
    const who = await adminWho(staffEnv, request);
    const id = newId('lv');
    await env.DB.prepare(
      `INSERT INTO live_candidates (id, name, email, phone, template_slug, level, interviewer_id, interviewer_name, focus_note, status, created_by, created_at, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`
    ).bind(id, c.name, c.email, c.phone, tpl.slug, tpl.level, c.interviewer_id, interviewerName, c.focus_note, who, nowIso, nowIso, who).run();
    await audit(env, 'live_candidate_add', null, `${c.name} (${tpl.title}${interviewerName ? `, interviewer ${interviewerName}` : ''})`);
    return json({ ok: true, id }, { status: 201 });
  }

  const m = path.match(/^\/api\/admin\/live\/candidates\/([A-Za-z0-9_-]{1,64})(\/resume|\/probes|\/keep)?$/);
  if (!m) return json({ error: 'Not found' }, { status: 404 });
  const row = await env.DB.prepare('SELECT * FROM live_candidates WHERE id = ?').bind(m[1]).first<CandRow>();
  // An interviewer gets the same answer for someone else's candidate as for none at all.
  if (!row || !mine(row)) return json({ error: 'No such candidate.' }, { status: 404 });
  const sub = m[2] || '';

  if (!sub && method === 'GET') {
    const tests = (await env.DB.prepare('SELECT * FROM live_tests WHERE candidate_id = ? ORDER BY created_at DESC').bind(row.id).all<LiveTestRow>()).results ?? [];
    const settled = [];
    for (const t of tests) settled.push(await settleTest(env.DB, t));
    const days = liveRetentionDays(env);
    const after = await env.DB.prepare(`SELECT ${deleteAfterSql(days)} AS t FROM live_candidates c WHERE c.id = ?`).bind(row.id).first<{ t: number | null }>();
    return json({
      candidate: { ...fullOut(row), keep: Number((row as { keep?: number }).keep) === 1, delete_after: after?.t ?? null, retention_days: days },
      tests: settled.map((t) => ({ id: t.id, reference: t.public_id, status: t.status, created_at: t.created_at, started_at: t.started_at, submitted_at: t.submitted_at, submit_reason: t.submit_reason })),
    });
  }

  // ---- The resume PDF ----
  if (sub === '/resume' && method === 'GET') {
    const bytes = row.resume_key ? await getFile(env, row.resume_key) : null;
    if (!bytes) return json({ error: 'No resume uploaded.' }, { status: 404 });
    const safeName = (row.resume_filename || 'resume.pdf').replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'resume.pdf';
    return new Response(bytes, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${safeName}"`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "frame-ancestors 'self'",
        'X-Frame-Options': 'SAMEORIGIN',
        'Cache-Control': 'no-store',
      },
    });
  }

  // ---- AI probes (the manager, or the interviewer the candidate is assigned to) ----
  if (sub === '/probes' && method === 'POST') {
    if (!env.OPENAI_API_KEY) return json({ error: 'AI is not set up on this site: add the OPENAI_API_KEY secret.' }, { status: 503 });
    const resume = (row.resume_text || '').trim();
    if (resume.length < 50) return json({ error: 'Upload a resume first. Probes are anchored in what the resume claims.' }, { status: 409 });
    if (row.probes_at && Date.now() - Date.parse(row.probes_at) < PROBE_COOLDOWN_MS) {
      return json({ error: 'Probes were just made. Wait a few seconds before making them again.' }, { status: 429 });
    }
    const tplRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'live_prompt_probes'").first<{ value: string }>();
    const tpl = parse<{ body?: string } | null>(tplRow?.value, null)?.body || '';
    if (!tpl.trim()) return json({ error: 'The probes prompt is not set. A manager imports the bank file, or writes it under AI prompts.' }, { status: 409 });
    const profile = (await env.DB.prepare('SELECT profile_md FROM live_templates WHERE slug = ?').bind(row.template_slug).first<{ profile_md: string }>())?.profile_md ?? '';
    const prompt = renderPrompt(tpl, { profile, focus_note: row.focus_note || 'None given.', resume: resume.slice(0, PROBE_RESUME_CHARS), cases: NO_CASES });
    const who = await adminWho(staffEnv, request);
    const model = env.OPENAI_MODEL || 'gpt-4o-mini';
    const logRun = (output: unknown, error: string | null, usedModel = model) =>
      env.DB.prepare('INSERT INTO live_ai_runs (kind, candidate_id, model, prompt_chars, output_json, error, run_by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind('probes', row.id, usedModel, prompt.length, output == null ? null : JSON.stringify(output).slice(0, 60_000), error, who, new Date().toISOString());
    let probes: Probe[];
    try {
      const r = await generateLiveProbes(env, prompt);
      probes = normalizeProbes(r.output);
      if (!probes.length) {
        await logRun(r.output, 'no usable probes', r.model).run();
        return json({ error: 'The AI returned no usable probes. Try again.' }, { status: 502 });
      }
      const at = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare('UPDATE live_candidates SET probes_json = ?, probes_at = ?, probes_by = ? WHERE id = ?').bind(JSON.stringify(probes), at, who, row.id),
        logRun({ probes }, null, r.model),
      ]);
      await audit(env, 'live_probes', null, `${row.name}: ${probes.length} probes`);
      return json({ probes, probes_at: at, probes_by: who });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await logRun(null, msg.slice(0, 500)).run().catch(() => {});
      return json({ error: `Could not make probes: ${msg}` }, { status: 502 });
    }
  }

  // ---- Everything below is a manager's ----
  if (!isManager) return json({ error: 'Only a manager changes a live interview candidate.' }, { status: 403 });
  const who = await adminWho(staffEnv, request);

  // ---- Keep past the retention period (or let it apply again) ----
  if (sub === '/keep' && method === 'POST') {
    const b = await request.json<{ keep?: unknown }>().catch(() => ({} as { keep?: unknown }));
    if (typeof b.keep !== 'boolean') return json({ error: 'Say whether to keep this candidate.' }, { status: 400 });
    await env.DB.prepare('UPDATE live_candidates SET keep = ?, updated_at = ?, updated_by = ? WHERE id = ?').bind(b.keep ? 1 : 0, nowIso, who, row.id).run();
    await audit(env, 'live_candidate_keep', null, `${row.name}: ${b.keep ? 'kept past' : 'deleted after'} ${liveRetentionDays(env)} days without activity`);
    return json({ ok: true, keep: b.keep });
  }

  if (sub === '/resume' && method === 'POST') {
    const form = await request.formData().catch(() => null);
    const f = form?.get('file') as unknown as File | null;
    if (!f || typeof f === 'string' || typeof (f as File).arrayBuffer !== 'function') return json({ error: 'Choose a PDF to upload.' }, { status: 400 });
    const named = f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
    const head = new Uint8Array(await f.slice(0, 5).arrayBuffer());
    if (!named || head.length < 5 || String.fromCharCode(...head) !== '%PDF-') return json({ error: 'The resume must be a PDF.' }, { status: 400 });
    if (f.size > MAX_RESUME_BYTES) return json({ error: 'That PDF is larger than 5 MB.' }, { status: 400 });
    const buf = await f.arrayBuffer();
    let text = '';
    try { text = (await extractResumeText(buf.slice(0))).replace(/\u0000/g, '').trim(); } catch { text = ''; }
    const key = `live/${row.id}.pdf`;
    await putFile(env, key, buf);
    const at = new Date().toISOString();
    const filename = (f.name || 'resume.pdf').slice(0, 160);
    await env.DB.prepare('UPDATE live_candidates SET resume_key = ?, resume_filename = ?, resume_size = ?, resume_text = ?, resume_at = ?, updated_at = ?, updated_by = ? WHERE id = ?')
      .bind(key, filename, f.size, text.slice(0, RESUME_TEXT_MAX), at, at, who, row.id).run();
    await audit(env, 'live_resume', null, `${row.name}: ${filename}`);
    return json({
      ok: true, resume_filename: filename, resume_size: f.size, resume_chars: Math.min(text.length, RESUME_TEXT_MAX),
      // A scanned PDF has no text layer: the manager can paste the text instead.
      warning: text.length < 200 ? 'Little or no text could be read from this PDF (it may be a scan). Paste the resume text into the candidate so the AI has something to work from.' : null,
    });
  }

  if (!sub && method === 'PUT') {
    const b = await request.json<Record<string, unknown>>().catch(() => null);
    const v = validateCandidate(b);
    if (!v.ok) return json({ error: v.error }, { status: 400 });
    const c = v.value;
    const tpl = await env.DB.prepare('SELECT slug, level FROM live_templates WHERE slug = ?').bind(c.role).first<{ slug: string; level: string }>();
    if (!tpl) return json({ error: 'That hiring role does not exist.' }, { status: 400 });
    let interviewerName = row.interviewer_name;
    if (c.interviewer_id !== row.interviewer_id) {
      interviewerName = '';
      if (c.interviewer_id) {
        const iv = (await interviewersFor(staffEnv, actx.team)).find((s) => s.id === c.interviewer_id);
        if (!iv) return json({ error: 'Choose an interviewer from the list: a manager or interviewer in this team.' }, { status: 400 });
        interviewerName = iv.name;
      }
    }
    const rt = b && typeof b.resume_text === 'string' ? b.resume_text.replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim() : null;
    if (rt != null && rt.length > RESUME_TEXT_MAX) return json({ error: `Keep the resume text under ${RESUME_TEXT_MAX.toLocaleString('en')} characters.` }, { status: 400 });
    const textChanged = rt != null && rt !== (row.resume_text ?? '').trim();
    await env.DB.prepare(
      `UPDATE live_candidates SET name = ?, email = ?, phone = ?, template_slug = ?, level = ?, interviewer_id = ?, interviewer_name = ?, focus_note = ?,
         resume_text = ?, resume_at = ?, updated_at = ?, updated_by = ? WHERE id = ?`
    ).bind(c.name, c.email, c.phone, tpl.slug, tpl.level, c.interviewer_id, interviewerName, c.focus_note,
      textChanged ? rt : row.resume_text, textChanged ? nowIso : row.resume_at, nowIso, who, row.id).run();
    const changes = [c.interviewer_id !== row.interviewer_id ? `interviewer ${interviewerName || 'none'}` : '', tpl.slug !== row.template_slug ? `role ${tpl.slug}` : '', textChanged ? 'resume text' : ''].filter(Boolean);
    await audit(env, 'live_candidate_edit', null, `${c.name}${changes.length ? `: ${changes.join(', ')}` : ''}`);
    return json({ ok: true });
  }

  if (!sub && method === 'DELETE') {
    if (row.resume_key) await deleteFiles(env, row.resume_key).catch(() => {});
    // Their tests go too: cases drawn, answers, the text over time and the timeline; and their coding pads.
    await deletePadsFor(env, [row.id]);
    const own = '(SELECT id FROM live_tests WHERE candidate_id = ?)';
    await env.DB.batch([
      ...['live_test_cases', 'live_answers', 'live_answer_snapshots', 'live_events', 'live_marks', 'live_verdicts', 'live_ai_reviews'].map((tbl) => env.DB.prepare(`DELETE FROM ${tbl} WHERE test_id IN ${own}`).bind(row.id)),
      env.DB.prepare('DELETE FROM live_tests WHERE candidate_id = ?').bind(row.id),
      // The AI call log keeps each call's output (resume probes, suggested marks).
      env.DB.prepare('DELETE FROM live_ai_runs WHERE candidate_id = ?').bind(row.id),
      env.DB.prepare('DELETE FROM live_candidates WHERE id = ?').bind(row.id),
    ]);
    await audit(env, 'live_candidate_delete', null, row.name);
    return json({ ok: true });
  }

  return json({ error: 'Not found' }, { status: 404 });
}
