import type { Env } from '../types';
import { adminWho, json, type AdminContext } from '../lib/auth';
import { generateLivePrecheck } from '../lib/openai';
import {
  combineScores, DECISIONS, DISAGREE_POINTS, normalizePrecheck, ONCALL, renderPrompt, scoreTest, settleTest, VERDICTS,
  type CaseSnapshot, type Criterion, type LiveTestRow, type Probe, type ScoreCaseInput,
} from '../lib/live';

/**
 * Live interviews, phase 4: marking, verdicts, the score and the manager's decision.
 *
 * Who marks: the manager (and owners) and the interviewer the candidate is assigned to.
 * Each marker has their own marks and verdict. Marking is blind: an interviewer sees other
 * markers' marks and verdicts only after giving their own verdict; managers see all.
 *
 *   GET  /api/admin/live/tests/:id/marking            the cases with rubric, the answers, my marks, everyone's once unlocked
 *   PUT  /api/admin/live/tests/:id/marks/:position    { scores, note, conversation_score, conversation_note, asked }
 *   PUT  /api/admin/live/tests/:id/verdict            { verdict, strengths, concerns, oncall, note }
 *   POST /api/admin/live/tests/:id/precheck/:position AI suggested marks with quotes (after hand-in)
 *   PUT  /api/admin/live/candidates/:id/decision      { decision: advance | hold | reject | '', note } (manager)
 *   GET  /api/admin/live/export.csv                   one row per live test (manager)
 *
 * The score (src/lib/live.ts): per case, written = rubric marks / maximum and conversation
 * = 0..3 / 3, averaged; the test is the weighted mean of the cases, out of 100; the
 * candidate's score is the mean of the markers who gave a verdict.
 */

export type AuditFn = (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>;
type Cand = { id: string; name: string; interviewer_id: string | null; template_slug: string; focus_note: string; probes_json: string | null };
type MarkRow = { test_id: string; position: number; scorer_id: string; scorer_name: string; scores_json: string; note: string; conversation_score: number | null; conversation_note: string; asked_json: string; updated_at: number };
type VerdictRow = { test_id: string; scorer_id: string; scorer_name: string; verdict: string; strengths: string; concerns: string; oncall: string; note: string; submitted_at: number };

const parse = <T>(s: string | null | undefined, fallback: T): T => { try { return s ? (JSON.parse(s) as T) : fallback; } catch { return fallback; } };
const PRECHECK_COOLDOWN_MS = 15_000;

/** A marker's key: their account, or the manager/panel sign-in from the site's settings. */
export const scorerOf = (actx: AdminContext) => actx.userId ?? `cfg:${actx.role}`;

function people(cases: ScoreCaseInput[], marks: MarkRow[], verdicts: VerdictRow[]) {
  const ids = Array.from(new Set([...marks.map((m) => m.scorer_id), ...verdicts.map((v) => v.scorer_id)]));
  return ids.map((id) => {
    const mine = marks.filter((m) => m.scorer_id === id);
    const v = verdicts.find((x) => x.scorer_id === id);
    const score = scoreTest(cases, mine.map((m) => ({ position: m.position, scores: parse<Record<string, number>>(m.scores_json, {}), conversation_score: m.conversation_score })));
    return {
      scorer_id: id, name: v?.scorer_name || mine[0]?.scorer_name || 'Someone',
      verdict: v?.verdict || null, oncall: v?.oncall || null, strengths: v?.strengths ?? '', concerns: v?.concerns ?? '', note: v?.note ?? '', submitted_at: v?.submitted_at ?? null,
      has_verdict: !!v?.verdict, total: score.total, complete: score.complete, cases: score.cases,
      marks: mine.map((m) => ({ position: m.position, scores: parse<Record<string, number>>(m.scores_json, {}), note: m.note, conversation_score: m.conversation_score, conversation_note: m.conversation_note, asked: parse<string[]>(m.asked_json, []), updated_at: m.updated_at })),
    };
  });
}

/**
 * The board: for each candidate, their latest started test's score, the verdicts and the
 * decision, as this viewer may see them. Used by the candidate list and the CSV.
 */
export async function liveBoard(env: Env, actx: AdminContext): Promise<Map<string, {
  test_id: string; reference: string; score: number | null; basis: string; markers: number; spread: number | null; disagree: boolean;
  verdicts: { name: string; verdict: string | null; oncall: string | null; total: number | null }[]; my_verdict: string | null; blind: boolean;
}>> {
  const isManager = actx.role === 'manager';
  const me = scorerOf(actx);
  // The latest started test per candidate.
  const tests = (await env.DB.prepare(
    `SELECT t.id, t.public_id, t.candidate_id FROM live_tests t
      WHERE t.started_at IS NOT NULL AND t.created_at = (SELECT MAX(t2.created_at) FROM live_tests t2 WHERE t2.candidate_id = t.candidate_id AND t2.started_at IS NOT NULL)`
  ).all<{ id: string; public_id: string; candidate_id: string }>()).results ?? [];
  const out = new Map();
  if (!tests.length) return out;
  const wanted = new Set(tests.map((t) => t.id));
  const sub = "(SELECT id FROM live_tests WHERE started_at IS NOT NULL)";
  const [tc, mk, vd] = await Promise.all([
    env.DB.prepare(`SELECT test_id, position, weight, json_extract(snapshot_json, '$.rubric') AS rubric FROM live_test_cases WHERE test_id IN ${sub}`).all<{ test_id: string; position: number; weight: number; rubric: string }>(),
    env.DB.prepare(`SELECT test_id, position, scorer_id, scorer_name, scores_json, conversation_score FROM live_marks WHERE test_id IN ${sub}`).all<MarkRow>(),
    env.DB.prepare(`SELECT test_id, scorer_id, scorer_name, verdict, oncall FROM live_verdicts WHERE test_id IN ${sub}`).all<VerdictRow>(),
  ]);
  for (const t of tests) {
    if (!wanted.has(t.id)) continue;
    const cases = (tc.results ?? []).filter((r) => r.test_id === t.id).map((r) => ({ position: r.position, weight: r.weight, rubric: parse<Criterion[]>(r.rubric, []) }));
    const marks = (mk.results ?? []).filter((m) => m.test_id === t.id);
    const verdicts = (vd.results ?? []).filter((v) => v.test_id === t.id);
    const myVerdict = verdicts.find((v) => v.scorer_id === me)?.verdict || null;
    const blind = !isManager && !myVerdict;
    const ppl = people(cases, blind ? marks.filter((m) => m.scorer_id === me) : marks, blind ? verdicts.filter((v) => v.scorer_id === me) : verdicts);
    const c = combineScores(ppl);
    out.set(t.candidate_id, {
      test_id: t.id, reference: t.public_id, score: c.score, basis: c.basis, markers: c.n, spread: c.spread, disagree: (c.spread ?? 0) >= DISAGREE_POINTS,
      verdicts: ppl.map((p) => ({ name: p.name, verdict: p.verdict, oncall: p.oncall, total: p.total })), my_verdict: myVerdict, blind,
    });
  }
  return out;
}

const csvCell = (v: unknown) => {
  let s = v == null ? '' : String(v);
  if (/^[\s\u3000]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s; // no spreadsheet formulas
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

export async function handleLiveMarkingRoute(
  request: Request, env: Env, staffEnv: Env, path: string, actx: AdminContext, audit: AuditFn,
): Promise<Response | null> {
  const markMatch = path.match(/^\/api\/admin\/live\/tests\/([A-Za-z0-9_-]{1,64})\/(marking|verdict|marks\/(\d)|precheck\/(\d))$/);
  const decisionMatch = path.match(/^\/api\/admin\/live\/candidates\/([A-Za-z0-9_-]{1,64})\/decision$/);
  const isExport = path === '/api/admin/live/export.csv';
  if (!markMatch && !decisionMatch && !isExport) return null;
  const isManager = actx.role === 'manager';
  const isInterviewer = actx.teamRole === 'interviewer';
  const method = request.method;
  const now = Date.now();

  // ---- The manager's decision ----
  if (decisionMatch) {
    if (method !== 'PUT') return json({ error: 'Not found' }, { status: 404 });
    if (!isManager) return json({ error: 'Only a manager records the hiring decision.' }, { status: 403 });
    const b = await request.json<{ decision?: unknown; note?: unknown }>().catch(() => null);
    const decision = String(b?.decision ?? '');
    const note = typeof b?.note === 'string' ? b.note.trim() : '';
    if (decision && !(DECISIONS as readonly string[]).includes(decision)) return json({ error: 'The decision is advance, hold or reject.' }, { status: 400 });
    if (note.length > 4000) return json({ error: 'Keep the note under 4,000 characters.' }, { status: 400 });
    const who = await adminWho(staffEnv, request);
    const r = await env.DB.prepare('UPDATE live_candidates SET decision = ?, decision_note = ?, decided_by = ?, decided_at = ?, updated_at = ?, updated_by = ? WHERE id = ?')
      .bind(decision, note, decision ? who : null, decision ? now : null, new Date(now).toISOString(), who, decisionMatch[1]).run();
    if (!r.meta?.changes) return json({ error: 'No such candidate.' }, { status: 404 });
    const name = await env.DB.prepare('SELECT name FROM live_candidates WHERE id = ?').bind(decisionMatch[1]).first<string>('name');
    await audit(env, 'live_decision', null, `${name}: ${decision || 'cleared'}${note ? ` (${note.slice(0, 80)})` : ''}`);
    return json({ ok: true });
  }

  // ---- CSV ----
  if (isExport) {
    if (method !== 'GET') return json({ error: 'Not found' }, { status: 404 });
    if (!isManager) return json({ error: 'Only a manager exports live interview results.' }, { status: 403 });
    const board = await liveBoard(env, actx);
    const rows = (await env.DB.prepare(
      `SELECT t.id, t.public_id, t.status, t.started_at, t.submitted_at, t.submit_reason, c.id AS cid, c.name, c.email, c.phone, c.interviewer_name, c.decision, c.decision_note, c.decided_by,
              tp.title AS role,
              (SELECT COUNT(*) FROM live_events e WHERE e.test_id = t.id AND e.type = 'blur') AS tab_switches,
              (SELECT COUNT(*) FROM live_events e WHERE e.test_id = t.id AND e.type IN ('paste_blocked', 'copy_blocked', 'cut_blocked', 'drop_blocked')) AS blocked
         FROM live_tests t JOIN live_candidates c ON c.id = t.candidate_id LEFT JOIN live_templates tp ON tp.slug = t.template_slug
        ORDER BY t.created_at`
    ).all<Record<string, string | number | null>>()).results ?? [];
    const head = ['test', 'candidate', 'email', 'phone', 'hiring role', 'interviewer', 'status', 'started (UTC)', 'handed in (UTC)', 'how', 'minutes used', 'tab switches', 'copy/paste attempts', 'score /100', 'markers', 'per marker', 'verdicts', 'on call', 'decision', 'decision note', 'decided by'];
    const iso = (v: unknown) => (typeof v === 'number' ? new Date(v).toISOString().replace('T', ' ').slice(0, 16) : '');
    const lines = [head.map(csvCell).join(',')];
    for (const r of rows) {
      const b = board.get(String(r.cid));
      const scored = b && b.test_id === r.id;
      lines.push([
        r.public_id, r.name, r.email, r.phone, r.role, r.interviewer_name, r.status, iso(r.started_at), iso(r.submitted_at), r.submit_reason ?? '',
        typeof r.started_at === 'number' && typeof r.submitted_at === 'number' ? ((r.submitted_at - r.started_at) / 60000).toFixed(1) : '',
        r.tab_switches, r.blocked,
        scored ? b!.score ?? '' : '', scored ? b!.markers : '',
        scored ? b!.verdicts.map((v) => `${v.name}=${v.total ?? ''}`).join('; ') : '',
        scored ? b!.verdicts.map((v) => `${v.name}:${v.verdict ?? ''}`).join('; ') : '',
        scored ? b!.verdicts.map((v) => `${v.name}:${v.oncall ?? ''}`).join('; ') : '',
        scored ? r.decision : '', scored ? r.decision_note : '', scored ? r.decided_by : '',
      ].map(csvCell).join(','));
    }
    await audit(env, 'live_export', null, `${rows.length} tests`);
    return new Response('\uFEFF' + lines.join('\r\n'), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `attachment; filename="talo-live-interviews-${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    });
  }

  // ---- One test ----
  if (!isManager && !isInterviewer) return json({ error: 'Marking is for managers and the interviewer each candidate is assigned to.' }, { status: 403 });
  const raw = await env.DB.prepare('SELECT * FROM live_tests WHERE id = ?').bind(markMatch![1]).first<LiveTestRow>();
  const cand = raw ? await env.DB.prepare('SELECT id, name, interviewer_id, template_slug, focus_note, probes_json FROM live_candidates WHERE id = ?').bind(raw.candidate_id).first<Cand>() : null;
  if (!raw || !cand || !(isManager || (!!actx.userId && cand.interviewer_id === actx.userId))) return json({ error: 'No such test.' }, { status: 404 });
  const t = await settleTest(env.DB, raw, now);
  const me = scorerOf(actx);
  const what = markMatch![2];
  const qs = (await env.DB.prepare('SELECT position, snapshot_json, weight FROM live_test_cases WHERE test_id = ? ORDER BY position').bind(t.id).all<{ position: number; snapshot_json: string; weight: number }>()).results ?? [];
  const snaps = qs.map((q) => ({ position: q.position, weight: q.weight, s: JSON.parse(q.snapshot_json) as CaseSnapshot }));
  if (t.started_at == null) return json({ error: 'This test was never started, so there is nothing to mark.' }, { status: 409 });

  if (what === 'marking' && method === 'GET') {
    const [answers, marks, verdicts, reviews] = await Promise.all([
      env.DB.prepare('SELECT position, text, word_count FROM live_answers WHERE test_id = ?').bind(t.id).all<{ position: number; text: string; word_count: number }>(),
      env.DB.prepare('SELECT * FROM live_marks WHERE test_id = ?').bind(t.id).all<MarkRow>(),
      env.DB.prepare('SELECT * FROM live_verdicts WHERE test_id = ?').bind(t.id).all<VerdictRow>(),
      env.DB.prepare('SELECT position, review_json, model, run_by, at FROM live_ai_reviews WHERE test_id = ?').bind(t.id).all<{ position: number; review_json: string; model: string; run_by: string | null; at: number }>(),
    ]);
    const allM = marks.results ?? [], allV = verdicts.results ?? [];
    const myVerdict = allV.find((v) => v.scorer_id === me) ?? null;
    const unlocked = isManager || !!myVerdict?.verdict;
    const cases = snaps.map((x) => ({ position: x.position, weight: x.weight, rubric: x.s.rubric }));
    const ppl = people(cases, unlocked ? allM : allM.filter((m) => m.scorer_id === me), unlocked ? allV : allV.filter((v) => v.scorer_id === me));
    // Others who have marked, without their marks, so a blind marker knows they exist.
    const othersHidden = unlocked ? 0 : new Set([...allM, ...allV].map((x) => x.scorer_id).filter((id) => id !== me)).size;
    return json({
      server_now: now,
      test: { id: t.id, reference: t.public_id, status: t.status, started_at: t.started_at, submitted_at: t.submitted_at, submit_reason: t.submit_reason },
      candidate: { id: cand.id, name: cand.name, focus_note: cand.focus_note, probes: parse<Probe[]>(cand.probes_json, []) },
      cases: snaps.map((x) => {
        const a = (answers.results ?? []).find((r) => r.position === x.position);
        return { position: x.position, weight: x.weight, ...x.s, answer: a?.text ?? '', word_count: a?.word_count ?? 0 };
      }),
      me: { scorer_id: me, name: await adminWho(staffEnv, request) },
      mine: ppl.find((p) => p.scorer_id === me) ?? null,
      people: ppl, others_hidden: othersHidden, unlocked,
      combined: combineScores(ppl),
      reviews: (reviews.results ?? []).map((r) => ({ position: r.position, review: parse(r.review_json, null), model: r.model, run_by: r.run_by, at: r.at })),
      ai: !!env.OPENAI_API_KEY, can_precheck: t.status === 'submitted' && !!env.OPENAI_API_KEY,
    });
  }

  if (markMatch![3] && method === 'PUT') {
    const position = Number(markMatch![3]);
    const snap = snaps.find((x) => x.position === position);
    if (!snap) return json({ error: 'No such case in this test.' }, { status: 404 });
    const b = await request.json<Record<string, unknown>>().catch(() => null);
    if (!b || typeof b !== 'object') return json({ error: 'Send JSON.' }, { status: 400 });
    const cur = await env.DB.prepare('SELECT * FROM live_marks WHERE test_id = ? AND position = ? AND scorer_id = ?').bind(t.id, position, me).first<MarkRow>();
    let scores = parse<Record<string, number>>(cur?.scores_json, {});
    if (b.scores !== undefined) {
      if (!b.scores || typeof b.scores !== 'object' || Array.isArray(b.scores)) return json({ error: 'Scores are { criterion: mark }.' }, { status: 400 });
      const next: Record<string, number> = {};
      for (const [cid, v] of Object.entries(b.scores as Record<string, unknown>)) {
        const crit = snap.s.rubric.find((r) => r.id === cid);
        if (!crit) return json({ error: `"${cid}" is not a criterion of this case.` }, { status: 400 });
        if (v === null) continue; // cleared
        if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > crit.max) return json({ error: `"${crit.label}" is marked 0 to ${crit.max}.` }, { status: 400 });
        next[cid] = v as number;
      }
      scores = next;
    }
    const text = (k: string, max: number, fallback: string) => {
      if (b[k] === undefined) return fallback;
      if (typeof b[k] !== 'string') throw new Error(`${k} is text.`);
      const v = (b[k] as string).replace(/\r\n/g, '\n').trim();
      if (v.length > max) throw new Error(`Keep the ${k.replace('_', ' ')} under ${max.toLocaleString('en')} characters.`);
      return v;
    };
    let note: string, convNote: string;
    try { note = text('note', 4000, cur?.note ?? ''); convNote = text('conversation_note', 8000, cur?.conversation_note ?? ''); }
    catch (e) { return json({ error: (e as Error).message }, { status: 400 }); }
    let conv = cur?.conversation_score ?? null;
    if (b.conversation_score !== undefined) {
      if (b.conversation_score !== null && (!Number.isInteger(b.conversation_score) || (b.conversation_score as number) < 0 || (b.conversation_score as number) > 3)) return json({ error: 'The conversation is marked 0 to 3.' }, { status: 400 });
      conv = b.conversation_score as number | null;
    }
    let asked = parse<string[]>(cur?.asked_json, []);
    if (b.asked !== undefined) {
      if (!Array.isArray(b.asked) || b.asked.length > 40 || b.asked.some((x) => typeof x !== 'string' || !/^[pf]\d{1,2}$/.test(x))) return json({ error: 'Asked is a list like ["p1", "f2"].' }, { status: 400 });
      asked = [...new Set(b.asked as string[])];
    }
    const name = await adminWho(staffEnv, request);
    await env.DB.prepare(
      `INSERT INTO live_marks (test_id, position, scorer_id, scorer_name, scores_json, note, conversation_score, conversation_note, asked_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(test_id, position, scorer_id) DO UPDATE SET scorer_name = excluded.scorer_name, scores_json = excluded.scores_json, note = excluded.note,
         conversation_score = excluded.conversation_score, conversation_note = excluded.conversation_note, asked_json = excluded.asked_json, updated_at = excluded.updated_at`
    ).bind(t.id, position, me, name, JSON.stringify(scores), note, conv, convNote, JSON.stringify(asked), now).run();
    return json({ ok: true, saved_at: now });
  }

  if (what === 'verdict' && method === 'PUT') {
    const b = await request.json<Record<string, unknown>>().catch(() => null);
    if (!b || typeof b !== 'object') return json({ error: 'Send JSON.' }, { status: 400 });
    const cur = await env.DB.prepare('SELECT * FROM live_verdicts WHERE test_id = ? AND scorer_id = ?').bind(t.id, me).first<VerdictRow>();
    const pick = (k: string, list: readonly string[], fallback: string) => {
      if (b[k] === undefined) return fallback;
      const v = String(b[k] ?? '');
      if (v && !list.includes(v)) throw new Error(`${k} is one of: ${list.join(', ')}.`);
      return v;
    };
    const text = (k: string, max: number, fallback: string) => {
      if (b[k] === undefined) return fallback;
      const v = String(b[k] ?? '').replace(/\r\n/g, '\n').trim();
      if (v.length > max) throw new Error(`Keep ${k} under ${max.toLocaleString('en')} characters.`);
      return v;
    };
    let next;
    try {
      next = {
        verdict: pick('verdict', VERDICTS, cur?.verdict ?? ''), oncall: pick('oncall', ONCALL, cur?.oncall ?? ''),
        strengths: text('strengths', 8000, cur?.strengths ?? ''), concerns: text('concerns', 8000, cur?.concerns ?? ''), note: text('note', 4000, cur?.note ?? ''),
      };
    } catch (e) { return json({ error: (e as Error).message }, { status: 400 }); }
    const name = await adminWho(staffEnv, request);
    await env.DB.prepare(
      `INSERT INTO live_verdicts (test_id, scorer_id, scorer_name, verdict, strengths, concerns, oncall, note, submitted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(test_id, scorer_id) DO UPDATE SET scorer_name = excluded.scorer_name, verdict = excluded.verdict, strengths = excluded.strengths,
         concerns = excluded.concerns, oncall = excluded.oncall, note = excluded.note, submitted_at = excluded.submitted_at`
    ).bind(t.id, me, name, next.verdict, next.strengths, next.concerns, next.oncall, next.note, now).run();
    if (next.verdict !== (cur?.verdict ?? '')) await audit(env, 'live_verdict', null, `${cand.name} (${t.public_id}): ${name} → ${next.verdict || 'cleared'}`);
    return json({ ok: true, unlocked: isManager || !!next.verdict });
  }

  if (markMatch![4] && method === 'POST') {
    const position = Number(markMatch![4]);
    const snap = snaps.find((x) => x.position === position);
    if (!snap) return json({ error: 'No such case in this test.' }, { status: 404 });
    if (t.status !== 'submitted') return json({ error: 'Suggested marks come once the candidate has handed in.' }, { status: 409 });
    if (!env.OPENAI_API_KEY) return json({ error: 'AI is not set up on this site: add the OPENAI_API_KEY secret.' }, { status: 503 });
    const last = await env.DB.prepare('SELECT at FROM live_ai_reviews WHERE test_id = ? AND position = ?').bind(t.id, position).first<number>('at');
    if (last && now - last < PRECHECK_COOLDOWN_MS) return json({ error: 'Suggested marks were just made. Wait a few seconds before asking again.' }, { status: 429 });
    const tplRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'live_prompt_precheck'").first<{ value: string }>();
    const tpl = parse<{ body?: string } | null>(tplRow?.value, null)?.body || '';
    if (!tpl.trim()) return json({ error: 'The suggested-marks prompt is not set. A manager imports the bank file, or writes it under AI prompts.' }, { status: 409 });
    const answer = (await env.DB.prepare('SELECT text FROM live_answers WHERE test_id = ? AND position = ?').bind(t.id, position).first<string>('text')) ?? '';
    const profile = (await env.DB.prepare('SELECT profile_md FROM live_templates WHERE slug = ?').bind(t.template_slug).first<string>('profile_md')) ?? '';
    const s = snap.s;
    const prompt = renderPrompt(tpl, {
      profile, focus_note: cand.focus_note || 'None given.',
      case: `${s.title}\n\n${s.body_md}\n\n${s.exhibits.map((e) => `${e.label} (${e.caption}):\n${e.content}`).join('\n\n')}\n\n${s.ask_md}`,
      rubric: s.rubric.map((r) => `- ${r.id}: ${r.label} (0 to ${r.max})`).join('\n'),
      strong: s.strong_md, red_flags: s.red_flags_md, response: answer.trim() || '(The candidate wrote nothing for this case.)',
    });
    const who = await adminWho(staffEnv, request);
    const model = env.OPENAI_MODEL || 'gpt-4o-mini';
    const logRun = (output: unknown, error: string | null, usedModel = model) =>
      env.DB.prepare('INSERT INTO live_ai_runs (kind, candidate_id, model, prompt_chars, output_json, error, run_by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind('precheck', cand.id, usedModel, prompt.length, output == null ? null : JSON.stringify(output).slice(0, 60_000), error, who, new Date().toISOString());
    try {
      const r = await generateLivePrecheck(env, prompt);
      const review = normalizePrecheck(r.output, s.rubric, answer);
      if (!review.evidence.length) {
        await logRun(r.output, 'no usable evidence', r.model).run();
        return json({ error: 'The AI returned nothing usable for this rubric. Try again.' }, { status: 502 });
      }
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO live_ai_reviews (test_id, position, review_json, model, run_by, at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(test_id, position) DO UPDATE SET review_json = excluded.review_json, model = excluded.model, run_by = excluded.run_by, at = excluded.at`
        ).bind(t.id, position, JSON.stringify(review), r.model, who, now),
        logRun(review, null, r.model),
      ]);
      return json({ position, review, model: r.model, at: now });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await logRun(null, msg.slice(0, 500)).run().catch(() => {});
      return json({ error: `Could not suggest marks: ${msg}` }, { status: 502 });
    }
  }

  return json({ error: 'Not found' }, { status: 404 });
}
