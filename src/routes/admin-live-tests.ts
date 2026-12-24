import type { Env } from '../types';
import { adminWho, json, type AdminContext } from '../lib/auth';
import { newId } from '../lib/db';
import {
  BLOCKED_EVENTS, deadlineOf, draw, DrawError, LIVE_EXTEND_MAX_MIN, LIVE_LINK_HOURS, livePublicId, liveToken, settleTest,
  snapshotOfCase, termsOf, type CaseRowLike, type CaseSnapshot, type LiveTestRow, type Slot,
} from '../lib/live';

/**
 * Live interviews, phase 3: issuing a test and running it from the interviewer's side.
 * The manager, or the interviewer the candidate is assigned to, can do all of this.
 *
 *   POST /api/admin/live/candidates/:id/tests   draw the cases and issue a link (one open test at a time)
 *   GET  /api/admin/live/tests/:id              the test in full: cases (with rubric), answers, timeline
 *   GET  /api/admin/live/tests/:id/watch        what the interviewer's watch view polls: clock, text, counts
 *   POST /api/admin/live/tests/:id/extend       { minutes } add time to a running test (30 minutes in all at most)
 *   POST /api/admin/live/tests/:id/revoke       withdraw the link (an issued or running test)
 *   POST /api/admin/live/tests/:id/reissue      a fresh link for a test that was never started
 *   POST /api/admin/live/tests/:id/force-submit close a running test now
 *   GET  /api/admin/live/tests/:id/options?position=N   cases that could replace case N
 *   POST /api/admin/live/tests/:id/swap         { position, case_id? } replace a case the candidate hasn't written on
 */

export type AuditFn = (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>;
type Cand = { id: string; name: string; level: string; template_slug: string; interviewer_id: string | null; resume_text: string | null; focus_note: string };
type CaseRow = CaseRowLike & { status: string; used_count: number; last_used_at: string | null };

const parse = <T>(s: string | null | undefined, fallback: T): T => { try { return s ? (JSON.parse(s) as T) : fallback; } catch { return fallback; } };
const linkOf = (request: Request, token: string) => `${new URL(request.url).origin}/live/#${token}`;

/** The cases this candidate has already been shown (in a test they started). */
async function seenCases(env: Env, candidateId: string, exceptTest?: string): Promise<Set<string>> {
  const rows = (await env.DB.prepare(
    `SELECT DISTINCT tc.case_id FROM live_test_cases tc JOIN live_tests t ON t.id = tc.test_id
      WHERE t.candidate_id = ? AND t.started_at IS NOT NULL AND t.id <> ?`
  ).bind(candidateId, exceptTest ?? '').all<{ case_id: string }>()).results ?? [];
  return new Set(rows.map((r) => r.case_id));
}

function summary(t: LiveTestRow, request: Request, withLink: boolean) {
  return {
    id: t.id, reference: t.public_id, status: t.status, duration_sec: t.duration_sec, extension_sec: t.extension_sec,
    link_expires_at: t.link_expires_at, started_at: t.started_at, submitted_at: t.submitted_at, submit_reason: t.submit_reason,
    deadline: deadlineOf(t), created_at: t.created_at, created_by: t.created_by,
    // The link is shown while it can still be used.
    link: withLink && t.status === 'issued' ? linkOf(request, t.token) : null,
  };
}

export async function handleLiveTestAdminRoute(
  request: Request, env: Env, staffEnv: Env, path: string, actx: AdminContext, audit: AuditFn,
): Promise<Response | null> {
  const issueMatch = path.match(/^\/api\/admin\/live\/candidates\/([A-Za-z0-9_-]{1,64})\/tests$/);
  const testMatch = path.match(/^\/api\/admin\/live\/tests\/([A-Za-z0-9_-]{1,64})(\/[a-z-]+)?$/);
  if (!issueMatch && !testMatch) return null;
  const isManager = actx.role === 'manager';
  const isInterviewer = actx.teamRole === 'interviewer';
  if (!isManager && !isInterviewer) return json({ error: 'Live interview tests are run by managers and by the interviewer each candidate is assigned to.' }, { status: 403 });
  const mine = (c: { interviewer_id: string | null }) => isManager || (!!actx.userId && c.interviewer_id === actx.userId);
  const method = request.method;
  const now = Date.now();

  // ---- Issue a test ----
  if (issueMatch) {
    if (method !== 'POST') return json({ error: 'Not found' }, { status: 404 });
    const cand = await env.DB.prepare('SELECT id, name, level, template_slug, interviewer_id, resume_text, focus_note FROM live_candidates WHERE id = ?').bind(issueMatch[1]).first<Cand>();
    if (!cand || !mine(cand)) return json({ error: 'No such candidate.' }, { status: 404 });
    // Settle any earlier test first, so an expired link doesn't count as open.
    const prev = (await env.DB.prepare("SELECT * FROM live_tests WHERE candidate_id = ? AND status IN ('issued', 'started')").bind(cand.id).all<LiveTestRow>()).results ?? [];
    for (const p of prev) {
      const s = await settleTest(env.DB, p, now);
      if (s.status === 'issued' || s.status === 'started') {
        return json({ error: `${cand.name} already has an open test (${s.public_id}). Revoke it first if you need a fresh one.` }, { status: 409 });
      }
    }
    const tpl = await env.DB.prepare('SELECT slug, title, duration_sec, blueprint_json, difficulty_json FROM live_templates WHERE slug = ?').bind(cand.template_slug)
      .first<{ slug: string; title: string; duration_sec: number; blueprint_json: string; difficulty_json: string }>();
    if (!tpl) return json({ error: 'This candidate\'s hiring role no longer exists. Edit the candidate and pick a role.' }, { status: 409 });
    const slots = parse<Slot[]>(tpl.blueprint_json, []);
    const pool = ((await env.DB.prepare("SELECT * FROM live_cases WHERE level = ? AND status = 'active'").bind(cand.level).all<CaseRow>()).results ?? [])
      .map((r) => ({ ...r, tags: parse<string[]>(r.tags_json, []) }));
    let picked: (typeof pool)[number][];
    try {
      picked = draw(slots, pool, await seenCases(env, cand.id), { preferDifficulty: parse<string[]>(tpl.difficulty_json, []), terms: termsOf(cand.resume_text, cand.focus_note) });
    } catch (e) {
      if (e instanceof DrawError) return json({ error: e.message }, { status: 409 });
      throw e;
    }
    const who = await adminWho(staffEnv, request);
    const id = newId('lt');
    const token = liveToken();
    const pid = livePublicId();
    const expires = now + LIVE_LINK_HOURS * 3600_000;
    const usedAt = new Date(now).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO live_tests (id, public_id, candidate_id, template_slug, token, status, duration_sec, link_expires_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'issued', ?, ?, ?, ?)`
      ).bind(id, pid, cand.id, tpl.slug, token, tpl.duration_sec, expires, who, now),
      ...picked.map((q, i) => env.DB.prepare('INSERT INTO live_test_cases (test_id, position, case_id, snapshot_json, weight) VALUES (?, ?, ?, ?, ?)')
        .bind(id, i + 1, q.id, JSON.stringify(snapshotOfCase(q)), slots[i]?.weight ?? 1)),
      ...picked.map((q) => env.DB.prepare('UPDATE live_cases SET used_count = used_count + 1, last_used_at = ? WHERE id = ?').bind(usedAt, q.id)),
      env.DB.prepare("UPDATE live_candidates SET status = 'invited', updated_at = ? WHERE id = ? AND status = 'new'").bind(usedAt, cand.id),
      env.DB.prepare("INSERT INTO live_events (test_id, at, type, meta_json) VALUES (?, ?, 'issued', ?)").bind(id, now, JSON.stringify({ by: who })),
    ]);
    await audit(env, 'live_test_issue', null, `${cand.name}: ${pid}, ${picked.map((q) => q.title).join(' / ')}`);
    return json({
      ok: true, id, reference: pid, link: linkOf(request, token), link_expires_at: expires,
      cases: picked.map((q, i) => ({ position: i + 1, title: q.title, category: q.category, difficulty: q.difficulty })),
    }, { status: 201 });
  }

  // ---- One test ----
  const raw = await env.DB.prepare('SELECT * FROM live_tests WHERE id = ?').bind(testMatch![1]).first<LiveTestRow>();
  const cand = raw ? await env.DB.prepare('SELECT id, name, level, template_slug, interviewer_id, resume_text, focus_note FROM live_candidates WHERE id = ?').bind(raw.candidate_id).first<Cand>() : null;
  if (!raw || !cand || !mine(cand)) return json({ error: 'No such test.' }, { status: 404 });
  const t = await settleTest(env.DB, raw, now);
  const sub = testMatch![2] || '';
  const event = (type: string, meta: Record<string, unknown>) =>
    env.DB.prepare('INSERT INTO live_events (test_id, at, type, meta_json) VALUES (?, ?, ?, ?)').bind(t.id, now, type, JSON.stringify(meta));

  if (!sub && method === 'GET') {
    const [qs, answers, snaps, events] = await Promise.all([
      env.DB.prepare('SELECT position, snapshot_json, weight FROM live_test_cases WHERE test_id = ? ORDER BY position').bind(t.id).all<{ position: number; snapshot_json: string; weight: number }>(),
      env.DB.prepare('SELECT position, text, word_count, updated_at FROM live_answers WHERE test_id = ? ORDER BY position').bind(t.id).all(),
      env.DB.prepare('SELECT position, at, word_count FROM live_answer_snapshots WHERE test_id = ? ORDER BY at').bind(t.id).all(),
      env.DB.prepare('SELECT at, type, meta_json FROM live_events WHERE test_id = ? ORDER BY at, id LIMIT 2000').bind(t.id).all<{ at: number; type: string; meta_json: string | null }>(),
    ]);
    return json({
      server_now: now, test: summary(t, request, true), candidate: { id: cand.id, name: cand.name },
      cases: (qs.results ?? []).map((r) => ({ position: r.position, weight: r.weight, ...(JSON.parse(r.snapshot_json) as CaseSnapshot) })),
      answers: answers.results ?? [], snapshots: snaps.results ?? [],
      events: (events.results ?? []).map((e) => ({ at: e.at, type: e.type, meta: parse<Record<string, unknown> | null>(e.meta_json, null) })),
    });
  }

  if (sub === '/watch' && method === 'GET') {
    const [answers, counts, last] = await Promise.all([
      env.DB.prepare('SELECT position, text, word_count, updated_at FROM live_answers WHERE test_id = ? ORDER BY position').bind(t.id).all(),
      env.DB.prepare(
        `SELECT SUM(type = 'blur') AS blurs, SUM(type IN (${BLOCKED_EVENTS.map(() => '?').join(',')})) AS blocked FROM live_events WHERE test_id = ?`
      ).bind(...BLOCKED_EVENTS, t.id).first<{ blurs: number | null; blocked: number | null }>(),
      env.DB.prepare("SELECT at, type, meta_json FROM live_events WHERE test_id = ? AND type NOT IN ('focus') ORDER BY at DESC, id DESC LIMIT 1").bind(t.id).first<{ at: number; type: string; meta_json: string | null }>(),
    ]);
    // Where they are now: the case of their latest view.
    const view = await env.DB.prepare("SELECT meta_json FROM live_events WHERE test_id = ? AND type = 'view' ORDER BY at DESC, id DESC LIMIT 1").bind(t.id).first<{ meta_json: string | null }>();
    const away = await env.DB.prepare("SELECT type FROM live_events WHERE test_id = ? AND type IN ('blur', 'focus') ORDER BY at DESC, id DESC LIMIT 1").bind(t.id).first<{ type: string }>();
    return json({
      server_now: now, test: summary(t, request, true), answers: answers.results ?? [],
      tab_switches: Number(counts?.blurs ?? 0), blocked: Number(counts?.blocked ?? 0),
      on_case: Number(parse<{ position?: number } | null>(view?.meta_json, null)?.position) || null,
      away: away?.type === 'blur',
      last_event: last ? { at: last.at, type: last.type, meta: parse(last.meta_json, null) } : null,
    }, { headers: { 'Cache-Control': 'no-store' } });
  }

  if (sub === '/options' && method === 'GET') {
    const pos = Number(new URL(request.url).searchParams.get('position'));
    const tpl = await env.DB.prepare('SELECT blueprint_json FROM live_templates WHERE slug = ?').bind(t.template_slug).first<{ blueprint_json: string }>();
    const slotCats = parse<Slot[]>(tpl?.blueprint_json, [])[pos - 1]?.categories ?? null;
    const inUse = new Set(((await env.DB.prepare('SELECT case_id FROM live_test_cases WHERE test_id = ?').bind(t.id).all<{ case_id: string }>()).results ?? []).map((r) => r.case_id));
    const seen = await seenCases(env, cand.id, t.id);
    const rows = ((await env.DB.prepare("SELECT id, category, difficulty, tags_json, title, used_count FROM live_cases WHERE level = ? AND status = 'active' ORDER BY category, difficulty, title").bind(cand.level)
      .all<{ id: string; category: string; difficulty: string; tags_json: string; title: string; used_count: number }>()).results ?? [])
      .filter((q) => !inUse.has(q.id) && !seen.has(q.id))
      .map((q) => ({ id: q.id, category: q.category, difficulty: q.difficulty, title: q.title, used_count: q.used_count, tags: parse<string[]>(q.tags_json, []) }));
    return json({ same_slot: slotCats ? rows.filter((q) => slotCats.includes(q.category)) : rows, other: slotCats ? rows.filter((q) => !slotCats.includes(q.category)) : [] });
  }

  if (method !== 'POST') return json({ error: 'Not found' }, { status: 404 });
  const who = await adminWho(staffEnv, request);
  const b: Record<string, unknown> = (await request.json<Record<string, unknown>>().catch(() => null)) ?? {};

  if (sub === '/extend') {
    const minutes = Number(b.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > LIVE_EXTEND_MAX_MIN) return json({ error: `Add 1 to ${LIVE_EXTEND_MAX_MIN} minutes.` }, { status: 400 });
    if (t.status !== 'started') return json({ error: 'Only a running test can get more time.' }, { status: 409 });
    if (t.extension_sec + minutes * 60 > LIVE_EXTEND_MAX_MIN * 60) return json({ error: `A test can get at most ${LIVE_EXTEND_MAX_MIN} extra minutes in all.` }, { status: 409 });
    await env.DB.batch([
      env.DB.prepare('UPDATE live_tests SET extension_sec = extension_sec + ? WHERE id = ?').bind(minutes * 60, t.id),
      event('extend', { minutes, by: who }),
    ]);
    await audit(env, 'live_test_extend', null, `${cand.name}: +${minutes} min (${t.public_id})`);
    return json({ ok: true, deadline: deadlineOf({ ...t, extension_sec: t.extension_sec + minutes * 60 }) });
  }

  if (sub === '/revoke') {
    if (t.status !== 'issued' && t.status !== 'started') return json({ error: 'Only an issued or running test can be revoked.' }, { status: 409 });
    await env.DB.batch([
      env.DB.prepare("UPDATE live_tests SET status = 'revoked' WHERE id = ? AND status IN ('issued', 'started')").bind(t.id),
      event('revoke', { by: who }),
    ]);
    await audit(env, 'live_test_revoke', null, `${cand.name}: ${t.public_id}`);
    return json({ ok: true });
  }

  if (sub === '/reissue') {
    if (t.started_at != null || !['issued', 'expired', 'revoked'].includes(t.status)) return json({ error: 'Only a test that was never started gets a fresh link. Issue a new test instead.' }, { status: 409 });
    const open = await env.DB.prepare("SELECT public_id FROM live_tests WHERE candidate_id = ? AND id <> ? AND status IN ('issued', 'started')").bind(cand.id, t.id).first<{ public_id: string }>();
    if (open) return json({ error: `${cand.name} already has another open test (${open.public_id}).` }, { status: 409 });
    const token = liveToken();
    const expires = now + LIVE_LINK_HOURS * 3600_000;
    await env.DB.batch([
      env.DB.prepare("UPDATE live_tests SET token = ?, status = 'issued', link_expires_at = ? WHERE id = ?").bind(token, expires, t.id),
      event('reissue', { by: who }),
    ]);
    await audit(env, 'live_test_reissue', null, `${cand.name}: ${t.public_id}`);
    return json({ ok: true, link: linkOf(request, token), link_expires_at: expires });
  }

  if (sub === '/force-submit') {
    if (t.status !== 'started') return json({ error: 'Only a running test can be closed.' }, { status: 409 });
    const r = await env.DB.prepare("UPDATE live_tests SET status = 'submitted', submitted_at = ?, submit_reason = 'interviewer' WHERE id = ? AND status = 'started'").bind(now, t.id).run();
    if (r.meta?.changes) {
      const answers = (await env.DB.prepare('SELECT position, text, word_count FROM live_answers WHERE test_id = ?').bind(t.id).all<{ position: number; text: string; word_count: number }>()).results ?? [];
      await env.DB.batch([
        event('submit', { reason: 'interviewer', by: who }),
        ...answers.map((a) => env.DB.prepare('INSERT INTO live_answer_snapshots (test_id, position, at, word_count, text) VALUES (?, ?, ?, ?, ?)').bind(t.id, a.position, now, a.word_count, a.text)),
      ]);
    }
    await audit(env, 'live_test_close', null, `${cand.name}: ${t.public_id}`);
    return json({ ok: true });
  }

  if (sub === '/swap') {
    const position = Number(b.position);
    if (t.status !== 'issued' && t.status !== 'started') return json({ error: 'Only an issued or running test can have a case swapped.' }, { status: 409 });
    const cur = await env.DB.prepare('SELECT case_id, snapshot_json FROM live_test_cases WHERE test_id = ? AND position = ?').bind(t.id, position).first<{ case_id: string; snapshot_json: string }>();
    if (!cur) return json({ error: 'No such case in this test.' }, { status: 404 });
    if (t.status === 'started') {
      const ans = await env.DB.prepare('SELECT word_count FROM live_answers WHERE test_id = ? AND position = ?').bind(t.id, position).first<{ word_count: number }>();
      if (ans && ans.word_count > 0) return json({ error: 'The candidate has written on this case, so it stays. You can swap a case they haven\'t touched.' }, { status: 409 });
    }
    const inTest = ((await env.DB.prepare('SELECT case_id, snapshot_json FROM live_test_cases WHERE test_id = ? AND position <> ?').bind(t.id, position).all<{ case_id: string; snapshot_json: string }>()).results ?? []);
    const exclude = new Set([...inTest.map((r) => r.case_id), cur.case_id, ...(await seenCases(env, cand.id, t.id))]);
    let next: CaseRow | null = null;
    const wanted = typeof b.case_id === 'string' ? b.case_id : '';
    if (wanted) {
      next = await env.DB.prepare("SELECT * FROM live_cases WHERE id = ? AND level = ? AND status = 'active'").bind(wanted, cand.level).first<CaseRow>();
      if (!next) return json({ error: 'That case is not available for this level.' }, { status: 404 });
      if (exclude.has(next.id)) return json({ error: 'That case is already in this test, or the candidate has seen it.' }, { status: 409 });
    } else {
      const tpl = await env.DB.prepare('SELECT blueprint_json, difficulty_json FROM live_templates WHERE slug = ?').bind(t.template_slug).first<{ blueprint_json: string; difficulty_json: string }>();
      const slot = parse<Slot[]>(tpl?.blueprint_json, [])[position - 1] ?? { categories: [(JSON.parse(cur.snapshot_json) as CaseSnapshot).category], weight: 1 };
      const otherCats = new Set(inTest.map((r) => (JSON.parse(r.snapshot_json) as CaseSnapshot).category));
      const pool = ((await env.DB.prepare("SELECT * FROM live_cases WHERE level = ? AND status = 'active'").bind(cand.level).all<CaseRow>()).results ?? [])
        .filter((q) => !exclude.has(q.id))
        .map((q) => ({ ...q, tags: parse<string[]>(q.tags_json, []) }));
      // Keep categories distinct when the bank allows it.
      const distinct = pool.filter((q) => !otherCats.has(q.category));
      try {
        next = draw([slot], distinct.some((q) => slot.categories.includes(q.category)) ? distinct : pool, new Set(), { preferDifficulty: parse<string[]>(tpl?.difficulty_json, []), terms: termsOf(cand.resume_text, cand.focus_note) })[0];
      } catch (e) {
        if (e instanceof DrawError) return json({ error: 'No other case fits this slot. Pick one from the list instead.' }, { status: 409 });
        throw e;
      }
    }
    const was = JSON.parse(cur.snapshot_json) as CaseSnapshot;
    const usedAt = new Date(now).toISOString();
    await env.DB.batch([
      env.DB.prepare('UPDATE live_test_cases SET case_id = ?, snapshot_json = ? WHERE test_id = ? AND position = ?').bind(next!.id, JSON.stringify(snapshotOfCase(next!)), t.id, position),
      env.DB.prepare('UPDATE live_cases SET used_count = used_count + 1, last_used_at = ? WHERE id = ?').bind(usedAt, next!.id),
      env.DB.prepare('UPDATE live_cases SET used_count = MAX(0, used_count - 1) WHERE id = ?').bind(cur.case_id),
      env.DB.prepare('DELETE FROM live_answers WHERE test_id = ? AND position = ?').bind(t.id, position),
      event('swap', { position, from: was.title, to: next!.title, by: who }),
    ]);
    await audit(env, 'live_test_swap', null, `${cand.name}: case ${position} ${was.title} → ${next!.title}`);
    return json({ ok: true, position, title: next!.title, category: next!.category, difficulty: next!.difficulty });
  }

  return json({ error: 'Not found' }, { status: 404 });
}
