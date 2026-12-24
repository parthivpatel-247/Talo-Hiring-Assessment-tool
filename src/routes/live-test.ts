import type { Env } from '../types';
import { json } from '../lib/auth';
import {
  caseForCandidate, CANDIDATE_EVENTS, deadlineOf, ensureLiveSchema, isLiveToken, LIVE_ANSWER_MAX, LIVE_GRACE_MS, settleTest, wordCount,
  type CaseSnapshot, type LiveTestRow,
} from '../lib/live';

/**
 * The candidate's side of a live interview test (Support), reached by the link the
 * interviewer sends: /live/#<token>. The token is the only key; no sign-in.
 *
 *   GET  /api/live/:token          the test as the candidate sees it (cases without rubric,
 *                                  strong response or red flags), the clock, their saved text
 *   POST /api/live/:token/start    starts the clock (once)
 *   PUT  /api/live/:token/answer   { position, text } autosave
 *   POST /api/live/:token/submit   hands it in
 *   POST /api/live/:token/event    { type, meta } tab switches, blocked copy/paste, case views
 *
 * Every read settles the clock first (src/lib/live.ts settleTest), so a test past its
 * time is closed even if nobody is watching.
 */

const NOT_VALID = () => json({ error: 'This link is not valid. Ask your interviewer to send a fresh one.' }, { status: 404 });

type Loaded = LiveTestRow & { candidate_name: string; interviewer_name: string; role_title: string | null };

async function load(env: Env, token: string): Promise<Loaded | null> {
  if (!isLiveToken(token)) return null;
  const row = await env.DB.prepare(
    `SELECT t.*, c.name AS candidate_name, c.interviewer_name AS interviewer_name, tp.title AS role_title
       FROM live_tests t JOIN live_candidates c ON c.id = t.candidate_id LEFT JOIN live_templates tp ON tp.slug = t.template_slug
      WHERE t.token = ?`
  ).bind(token).first<Loaded>();
  if (!row) return null;
  return { ...row, ...(await settleTest(env.DB, row)) };
}

async function state(env: Env, t: Loaded) {
  const qs = (await env.DB.prepare('SELECT position, snapshot_json FROM live_test_cases WHERE test_id = ? ORDER BY position').bind(t.id).all<{ position: number; snapshot_json: string }>()).results ?? [];
  // Before the start the cases stay hidden: the candidate sees how many and how long, not what.
  const open = t.status === 'started' || t.status === 'submitted';
  const answers = open ? (await env.DB.prepare('SELECT position, text, updated_at FROM live_answers WHERE test_id = ? ORDER BY position').bind(t.id).all<{ position: number; text: string; updated_at: number }>()).results ?? [] : [];
  return {
    reference: t.public_id, status: t.status, candidate_name: t.candidate_name, interviewer: t.interviewer_name || null,
    role: t.role_title || 'Live interview', duration_sec: t.duration_sec + t.extension_sec, server_now: Date.now(),
    started_at: t.started_at, deadline: deadlineOf(t), submit_reason: t.submit_reason, case_count: qs.length,
    cases: t.status === 'started' ? qs.map((r) => caseForCandidate(JSON.parse(r.snapshot_json) as CaseSnapshot, r.position)) : [],
    // After submitting they see their titles and word counts on the done page, not the cases again.
    recap: t.status === 'submitted' ? qs.map((r) => ({ position: r.position, title: (JSON.parse(r.snapshot_json) as CaseSnapshot).title, words: wordCount(answers.find((a) => a.position === r.position)?.text ?? '') })) : [],
    answers: t.status === 'started' ? answers : [],
  };
}

export async function handleLiveTestRoute(request: Request, env: Env, path: string): Promise<Response> {
  const m = path.match(/^\/api\/live\/([^/]+)(\/start|\/answer|\/submit|\/event)?$/);
  if (!m) return json({ error: 'Not found' }, { status: 404 });
  await ensureLiveSchema(env);
  const t = await load(env, m[1]);
  if (!t) return NOT_VALID();
  const action = m[2] || '';
  const method = request.method;
  const now = Date.now();

  if (!action && method === 'GET') {
    if (t.status === 'issued') await env.DB.prepare("INSERT INTO live_events (test_id, at, type, meta_json) VALUES (?, ?, 'opened', ?)").bind(t.id, now, JSON.stringify({ ua: (request.headers.get('User-Agent') || '').slice(0, 200) })).run();
    return json(await state(env, t), { headers: { 'Cache-Control': 'no-store' } });
  }

  if (action === '/start' && method === 'POST') {
    if (t.status === 'issued') {
      const r = await env.DB.prepare("UPDATE live_tests SET status = 'started', started_at = ?, client_ua = ?, client_ip = ? WHERE id = ? AND status = 'issued'")
        .bind(now, (request.headers.get('User-Agent') || '').slice(0, 300), request.headers.get('CF-Connecting-IP'), t.id).run();
      if (r.meta?.changes) {
        await env.DB.prepare("INSERT INTO live_events (test_id, at, type) VALUES (?, ?, 'started')").bind(t.id, now).run();
        t.status = 'started'; t.started_at = now;
      } else {
        Object.assign(t, await load(env, m[1])); // started a moment ago in another tab
      }
    }
    return json(await state(env, t));
  }

  if (action === '/answer' && method === 'PUT') {
    if (t.status !== 'started') return json({ error: t.status === 'submitted' ? 'This test has been handed in. Your last saved text is kept.' : 'This test is not open for writing.', status: t.status }, { status: 409 });
    const dl = deadlineOf(t)!;
    if (now > dl + LIVE_GRACE_MS) return json({ error: 'Time is up. Your last saved text is kept.', status: 'submitted' }, { status: 409 });
    const b = await request.json<{ position?: unknown; text?: unknown }>().catch(() => null);
    const position = Number(b?.position);
    const text = typeof b?.text === 'string' ? b.text : null;
    if (!Number.isInteger(position) || position < 1 || position > 6 || text == null) return json({ error: 'Bad request.' }, { status: 400 });
    if (text.length > LIVE_ANSWER_MAX) return json({ error: `An answer can be at most ${LIVE_ANSWER_MAX.toLocaleString('en')} characters.` }, { status: 413 });
    const has = await env.DB.prepare('SELECT 1 FROM live_test_cases WHERE test_id = ? AND position = ?').bind(t.id, position).first();
    if (!has) return json({ error: 'No such case.' }, { status: 400 });
    const wc = wordCount(text);
    const last = await env.DB.prepare('SELECT at, word_count FROM live_answer_snapshots WHERE test_id = ? AND position = ? ORDER BY at DESC LIMIT 1').bind(t.id, position).first<{ at: number; word_count: number }>();
    const stmts = [
      env.DB.prepare(
        `INSERT INTO live_answers (test_id, position, text, word_count, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(test_id, position) DO UPDATE SET text = excluded.text, word_count = excluded.word_count, updated_at = excluded.updated_at`
      ).bind(t.id, position, text, wc, now),
    ];
    if (!last || now - last.at >= 20_000 || Math.abs(wc - last.word_count) >= 20) {
      stmts.push(env.DB.prepare('INSERT INTO live_answer_snapshots (test_id, position, at, word_count, text) VALUES (?, ?, ?, ?, ?)').bind(t.id, position, now, wc, text));
    }
    await env.DB.batch(stmts);
    return json({ saved_at: now, server_now: now, deadline: dl, word_count: wc });
  }

  if (action === '/submit' && method === 'POST') {
    if (t.status === 'started') {
      const r = await env.DB.prepare("UPDATE live_tests SET status = 'submitted', submitted_at = ?, submit_reason = 'candidate' WHERE id = ? AND status = 'started'").bind(now, t.id).run();
      if (r.meta?.changes) {
        const answers = (await env.DB.prepare('SELECT position, text, word_count FROM live_answers WHERE test_id = ?').bind(t.id).all<{ position: number; text: string; word_count: number }>()).results ?? [];
        await env.DB.batch([
          env.DB.prepare("INSERT INTO live_events (test_id, at, type, meta_json) VALUES (?, ?, 'submit', ?)").bind(t.id, now, JSON.stringify({ reason: 'candidate' })),
          ...answers.map((a) => env.DB.prepare('INSERT INTO live_answer_snapshots (test_id, position, at, word_count, text) VALUES (?, ?, ?, ?, ?)').bind(t.id, a.position, now, a.word_count, a.text)),
        ]);
      }
      Object.assign(t, await load(env, m[1]));
    }
    return json(await state(env, t));
  }

  if (action === '/event' && method === 'POST') {
    if (t.status !== 'started') return json({ ok: false });
    const b = await request.json<{ type?: unknown; meta?: unknown }>().catch(() => null);
    const type = String(b?.type ?? '');
    if (!(CANDIDATE_EVENTS as readonly string[]).includes(type)) return json({ ok: false }, { status: 400 });
    // Only small numbers and short strings are kept from the page.
    const meta: Record<string, string | number> = {};
    if (b?.meta && typeof b.meta === 'object') {
      for (const [k, v] of Object.entries(b.meta as Record<string, unknown>).slice(0, 6)) {
        if (!/^[a-z_]{1,20}$/.test(k)) continue;
        if (typeof v === 'number' && Number.isFinite(v)) meta[k] = Math.round(v);
        else if (typeof v === 'string') meta[k] = v.slice(0, 60);
      }
    }
    await env.DB.prepare('INSERT INTO live_events (test_id, at, type, meta_json) VALUES (?, ?, ?, ?)').bind(t.id, now, type, Object.keys(meta).length ? JSON.stringify(meta) : null).run();
    return json({ ok: true });
  }

  return json({ error: 'Not found' }, { status: 404 });
}
