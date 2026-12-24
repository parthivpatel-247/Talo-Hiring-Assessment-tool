import type { Env } from '../types';
import { adminWho, json, type AdminContext } from '../lib/auth';
import { handleLiveCandidateRoute } from './admin-live-candidates';
import { handleLiveTestAdminRoute } from './admin-live-tests';
import { handleLiveMarkingRoute } from './admin-live-marking';
import { newId } from '../lib/db';
import { isDocs } from '../lib/team';
import {
  ensureLiveSchema, LIVE_CATEGORIES, LIVE_DIFFICULTIES, LIVE_LEVELS, LIVE_PROMPT_KEYS, slugify, validateCase, validateTemplate,
  type LiveCase, type LivePromptKey, type LiveTemplate, type Slot,
} from '../lib/live';

/**
 * Live interviews, phase 1 (Support team only): hiring roles, the case bank and the
 * AI prompts. Everyone in the team can read them (interviewers mark against these
 * rubrics later); only a manager changes them.
 *
 *   GET  /api/admin/live                   roles with slot coverage, bank counts, prompt list
 *   GET  /api/admin/live/cases             every case (list fields)
 *   GET  /api/admin/live/cases/:id         one case, in full
 *   POST /api/admin/live/cases             new case (manager)
 *   PUT  /api/admin/live/cases/:id         edit (manager): its version goes up
 *   POST /api/admin/live/cases/:id/status  { status: active | retired } (manager)
 *   PUT  /api/admin/live/roles/:slug       { profile, duration_minutes, difficulty } (manager)
 *   GET  /api/admin/live/prompts           the AI prompts in full
 *   PUT  /api/admin/live/prompts/:key      { body } (manager)
 *   POST /api/admin/live/import            { templates, cases, prompts, overwrite? } (manager)
 *
 * Candidates (phase 2) are in admin-live-candidates.ts, tests (phase 3) in admin-live-tests.ts,
 * marking and the board (phase 4) in admin-live-marking.ts. Interviewers reach these routes
 * past admin.ts's view-only gate: each route here says what they may do.
 */

export type AuditFn = (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>;

const managerOnly = () => json({ error: 'Only a manager can change live interview cases, roles and prompts.' }, { status: 403 });

type CaseRow = {
  id: string; slug: string; level: string; category: string; difficulty: string; tags_json: string; title: string;
  body_md: string; ask_md: string; exhibits_json: string; rubric_json: string; strong_md: string; red_flags_md: string;
  time_hint_min: number; status: string; version: number; source: string; created_by: string | null; used_count: number;
  last_used_at: string | null; updated_at: string; updated_by: string | null;
};
type TemplateRow = { slug: string; role: string; level: string; title: string; duration_sec: number; blueprint_json: string; difficulty_json: string; profile_md: string; updated_at: string; updated_by: string | null };

const parse = <T>(s: string | null | undefined, fallback: T): T => { try { return s ? (JSON.parse(s) as T) : fallback; } catch { return fallback; } };

function caseOut(r: CaseRow, full: boolean) {
  const base = {
    id: r.id, slug: r.slug, level: r.level, category: r.category, difficulty: r.difficulty, tags: parse<string[]>(r.tags_json, []),
    title: r.title, time_hint_min: r.time_hint_min, status: r.status, version: r.version, source: r.source,
    used_count: r.used_count, last_used_at: r.last_used_at, updated_at: r.updated_at, updated_by: r.updated_by,
    rubric_count: parse<unknown[]>(r.rubric_json, []).length, exhibit_count: parse<unknown[]>(r.exhibits_json, []).length,
  };
  if (!full) return base;
  return { ...base, body_md: r.body_md, ask_md: r.ask_md, exhibits: parse(r.exhibits_json, []), rubric: parse(r.rubric_json, []), strong_md: r.strong_md, red_flags_md: r.red_flags_md, created_by: r.created_by };
}

function templateOut(t: TemplateRow, active: { level: string; category: string }[]) {
  const blueprint = parse<Slot[]>(t.blueprint_json, []);
  return {
    slug: t.slug, role: t.role, level: t.level, title: t.title, duration_minutes: Math.round(t.duration_sec / 60),
    difficulty: parse<string[]>(t.difficulty_json, []), profile: t.profile_md, updated_at: t.updated_at, updated_by: t.updated_by,
    // How many active cases can fill each slot: 0 means the test can't be issued yet.
    blueprint: blueprint.map((s) => ({ ...s, cases: active.filter((c) => c.level === t.level && s.categories.includes(c.category)).length })),
  };
}

/** The content fields as one comparable string (an import changes a case only when these differ). */
const contentKey = (c: LiveCase) => JSON.stringify([c.level, c.category, c.difficulty, c.tags, c.title, c.time_hint_min, c.body_md, c.exhibits, c.ask_md, c.rubric, c.strong_md, c.red_flags_md]);
const rowKey = (r: CaseRow) => JSON.stringify([r.level, r.category, r.difficulty, parse(r.tags_json, []), r.title, r.time_hint_min, r.body_md, parse(r.exhibits_json, []), r.ask_md, parse(r.rubric_json, []), r.strong_md, r.red_flags_md]);

const PROMPT_TITLES: Record<LivePromptKey, string> = { probes: 'Resume probes for the interviewer', precheck: 'Suggested marks from the written response' };
type StoredPrompt = { title: string; body: string; updated_by: string | null; updated_at: string };

async function getPrompts(env: Env): Promise<Record<string, StoredPrompt | null>> {
  const rows = (await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('live_prompt_probes', 'live_prompt_precheck')").all<{ key: string; value: string }>()).results ?? [];
  const out: Record<string, StoredPrompt | null> = { probes: null, precheck: null };
  for (const r of rows) out[r.key.replace('live_prompt_', '')] = parse<StoredPrompt | null>(r.value, null);
  return out;
}
function putPromptStmt(env: Env, key: LivePromptKey, p: StoredPrompt) {
  return env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(`live_prompt_${key}`, JSON.stringify(p));
}

export async function handleLiveAdminRoute(request: Request, env: Env, staffEnv: Env, path: string, actx: AdminContext, audit: AuditFn): Promise<Response | null> {
  if (path !== '/api/admin/live' && !path.startsWith('/api/admin/live/')) return null;
  if (isDocs(env)) return json({ error: 'Live interviews are part of Support hiring.' }, { status: 404 });
  await ensureLiveSchema(env);
  const marking = await handleLiveMarkingRoute(request, env, staffEnv, path, actx, audit);
  if (marking) return marking;
  const test = await handleLiveTestAdminRoute(request, env, staffEnv, path, actx, audit);
  if (test) return test;
  const cand = await handleLiveCandidateRoute(request, env, staffEnv, path, actx, audit);
  if (cand) return cand;
  const role = actx.role;
  const method = request.method;
  const nowIso = new Date().toISOString();
  const isManager = role === 'manager';

  if (path === '/api/admin/live' && method === 'GET') {
    const templates = (await env.DB.prepare('SELECT * FROM live_templates ORDER BY level, title').all<TemplateRow>()).results ?? [];
    const cases = (await env.DB.prepare('SELECT level, category, difficulty, status FROM live_cases').all<{ level: string; category: string; difficulty: string; status: string }>()).results ?? [];
    const active = cases.filter((c) => c.status === 'active');
    const prompts = await getPrompts(env);
    return json({
      canEdit: isManager,
      levels: LIVE_LEVELS, categories: LIVE_CATEGORIES, difficulties: LIVE_DIFFICULTIES,
      roles: templates.map((t) => templateOut(t, active)),
      counts: {
        total: cases.length, active: active.length, retired: cases.length - active.length,
        byLevel: Object.fromEntries(LIVE_LEVELS.map((l) => [l, active.filter((c) => c.level === l).length])),
        byCategory: Object.fromEntries(LIVE_CATEGORIES.map((k) => [k, active.filter((c) => c.category === k).length])),
      },
      prompts: LIVE_PROMPT_KEYS.map((k) => ({ key: k, title: prompts[k]?.title || PROMPT_TITLES[k], set: !!prompts[k], updated_by: prompts[k]?.updated_by ?? null, updated_at: prompts[k]?.updated_at ?? null })),
    });
  }

  if (path === '/api/admin/live/cases' && method === 'GET') {
    const rows = (await env.DB.prepare('SELECT * FROM live_cases ORDER BY level, category, difficulty, title').all<CaseRow>()).results ?? [];
    return json({ cases: rows.map((r) => caseOut(r, false)) });
  }

  const caseMatch = path.match(/^\/api\/admin\/live\/cases\/([A-Za-z0-9_-]{1,64})(\/status)?$/);
  if (caseMatch && method === 'GET' && !caseMatch[2]) {
    const r = await env.DB.prepare('SELECT * FROM live_cases WHERE id = ?').bind(caseMatch[1]).first<CaseRow>();
    if (!r) return json({ error: 'No such case.' }, { status: 404 });
    return json({ case: caseOut(r, true) });
  }

  if (path === '/api/admin/live/prompts' && method === 'GET') {
    const prompts = await getPrompts(env);
    return json({ prompts: LIVE_PROMPT_KEYS.map((k) => ({ key: k, title: prompts[k]?.title || PROMPT_TITLES[k], body: prompts[k]?.body ?? '', updated_by: prompts[k]?.updated_by ?? null, updated_at: prompts[k]?.updated_at ?? null })) });
  }

  // ---- Everything below changes something: managers only. ----
  if (method === 'GET') return json({ error: 'Not found' }, { status: 404 });
  if (!isManager) return managerOnly();
  const who = await adminWho(env, request);
  const b = await request.json<Record<string, unknown>>().catch(() => null);
  if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'Send JSON.' }, { status: 400 });

  if (path === '/api/admin/live/cases' && method === 'POST') {
    const v = validateCase(b);
    if (!v.ok) return json({ error: v.error }, { status: 400 });
    const c = v.value;
    const id = newId('lc');
    const slug = `${c.level}-${slugify(c.title)}-${id.slice(-4)}`;
    await env.DB.prepare(
      `INSERT INTO live_cases (id, slug, level, category, difficulty, tags_json, title, body_md, ask_md, exhibits_json, rubric_json, strong_md, red_flags_md, time_hint_min, status, version, source, created_by, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, 'talo', ?, ?, ?)`
    ).bind(id, slug, c.level, c.category, c.difficulty, JSON.stringify(c.tags), c.title, c.body_md, c.ask_md, JSON.stringify(c.exhibits), JSON.stringify(c.rubric), c.strong_md, c.red_flags_md, c.time_hint_min, who, nowIso, who).run();
    await audit(env, 'live_case_add', null, `${c.title} (${c.level}, ${c.category})`);
    return json({ ok: true, id, slug }, { status: 201 });
  }

  if (caseMatch && method === 'PUT' && !caseMatch[2]) {
    const cur = await env.DB.prepare('SELECT * FROM live_cases WHERE id = ?').bind(caseMatch[1]).first<CaseRow>();
    if (!cur) return json({ error: 'No such case.' }, { status: 404 });
    const v = validateCase(b);
    if (!v.ok) return json({ error: v.error }, { status: 400 });
    const c = v.value;
    if (contentKey(c) === rowKey(cur)) return json({ ok: true, version: cur.version, unchanged: true });
    // An edited case is Talo's from now on: a later import never overwrites it.
    await env.DB.prepare(
      `UPDATE live_cases SET level = ?, category = ?, difficulty = ?, tags_json = ?, title = ?, body_md = ?, ask_md = ?, exhibits_json = ?, rubric_json = ?,
         strong_md = ?, red_flags_md = ?, time_hint_min = ?, source = 'talo', version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?`
    ).bind(c.level, c.category, c.difficulty, JSON.stringify(c.tags), c.title, c.body_md, c.ask_md, JSON.stringify(c.exhibits), JSON.stringify(c.rubric), c.strong_md, c.red_flags_md, c.time_hint_min, nowIso, who, cur.id).run();
    await audit(env, 'live_case_edit', null, `${c.title} (version ${cur.version + 1})`);
    return json({ ok: true, version: cur.version + 1 });
  }

  if (caseMatch && method === 'POST' && caseMatch[2]) {
    const status = b.status;
    if (status !== 'active' && status !== 'retired') return json({ error: 'Status is active or retired.' }, { status: 400 });
    const r = await env.DB.prepare('UPDATE live_cases SET status = ?, updated_at = ?, updated_by = ? WHERE id = ?').bind(status, nowIso, who, caseMatch[1]).run();
    if (!r.meta?.changes) return json({ error: 'No such case.' }, { status: 404 });
    await audit(env, status === 'retired' ? 'live_case_retire' : 'live_case_restore', null, caseMatch[1]);
    return json({ ok: true, status });
  }

  const roleMatch = path.match(/^\/api\/admin\/live\/roles\/([a-z0-9-]{2,40})$/);
  if (roleMatch && method === 'PUT') {
    const cur = await env.DB.prepare('SELECT * FROM live_templates WHERE slug = ?').bind(roleMatch[1]).first<TemplateRow>();
    if (!cur) return json({ error: 'No such hiring role.' }, { status: 404 });
    const v = validateTemplate({
      slug: cur.slug, role: cur.role, level: cur.level, title: cur.title, blueprint: parse(cur.blueprint_json, []),
      duration_minutes: b.duration_minutes ?? Math.round(cur.duration_sec / 60),
      difficulty: b.difficulty ?? parse(cur.difficulty_json, []),
      profile: b.profile ?? cur.profile_md,
    });
    if (!v.ok) return json({ error: v.error }, { status: 400 });
    const t = v.value;
    await env.DB.prepare('UPDATE live_templates SET duration_sec = ?, difficulty_json = ?, profile_md = ?, updated_at = ?, updated_by = ? WHERE slug = ?')
      .bind(t.duration_minutes * 60, JSON.stringify(t.difficulty), t.profile, nowIso, who, t.slug).run();
    await audit(env, 'live_role_edit', null, `${t.title}: ${t.duration_minutes} min, prefers ${t.difficulty.join('/') || 'any'} difficulty`);
    return json({ ok: true });
  }

  const promptMatch = path.match(/^\/api\/admin\/live\/prompts\/([a-z]+)$/);
  if (promptMatch && method === 'PUT') {
    const key = promptMatch[1];
    if (!(LIVE_PROMPT_KEYS as readonly string[]).includes(key)) return json({ error: 'No such prompt.' }, { status: 404 });
    const body = typeof b.body === 'string' ? b.body : '';
    if (body.trim().length < 20 || body.length > 40000) return json({ error: 'A prompt needs 20 to 40,000 characters.' }, { status: 400 });
    const cur = (await getPrompts(env))[key];
    await putPromptStmt(env, key as LivePromptKey, { title: cur?.title || PROMPT_TITLES[key as LivePromptKey], body, updated_by: who, updated_at: nowIso }).run();
    await audit(env, 'live_prompt_edit', null, key);
    return json({ ok: true });
  }

  if (path === '/api/admin/live/import' && method === 'POST') return importBank(env, b, who, nowIso, audit);

  return json({ error: 'Not found' }, { status: 404 });
}

/**
 * Imports a bank file (hiring roles, cases, prompts), Touchstone's or Talo's own shape.
 * Cases are matched by slug: new ones are added; ones last changed by an import are
 * updated when their content differs (version + 1); ones edited in Talo are kept as
 * they are. Hiring roles keep an edited profile, and prompts are kept, unless
 * `overwrite` is true. Invalid entries are listed and skipped; the rest still import.
 */
async function importBank(env: Env, b: Record<string, unknown>, who: string, nowIso: string, audit: AuditFn): Promise<Response> {
  const overwrite = b.overwrite === true;
  const inCases = Array.isArray(b.cases) ? b.cases : [];
  const inTemplates = Array.isArray(b.templates) ? b.templates : [];
  const inPrompts = Array.isArray(b.prompts) ? b.prompts : [];
  if (!inCases.length && !inTemplates.length && !inPrompts.length) return json({ error: 'The file has no hiring roles, cases or prompts.' }, { status: 400 });
  if (inCases.length > 1000) return json({ error: 'Import at most 1,000 cases at a time.' }, { status: 400 });

  const invalid: { item: string; error: string }[] = [];
  const stmts: D1PreparedStatement[] = [];
  const report = { roles: { added: 0, updated: 0 }, cases: { added: 0, updated: 0, unchanged: 0, keptEdited: 0 }, prompts: { added: 0, kept: 0, replaced: 0 }, invalid };

  // Hiring roles.
  const existingT = new Map(((await env.DB.prepare('SELECT * FROM live_templates').all<TemplateRow>()).results ?? []).map((t) => [t.slug, t]));
  const templates: LiveTemplate[] = [];
  for (const raw of inTemplates) {
    const v = validateTemplate(raw);
    if (!v.ok) { invalid.push({ item: `role ${String((raw as { slug?: unknown })?.slug ?? '?')}`, error: v.error }); continue; }
    const t = v.value;
    templates.push(t);
    const cur = existingT.get(t.slug);
    const profile = cur && cur.profile_md && !overwrite ? cur.profile_md : t.profile;
    stmts.push(env.DB.prepare(
      `INSERT INTO live_templates (slug, role, level, title, duration_sec, blueprint_json, difficulty_json, profile_md, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET role = excluded.role, level = excluded.level, title = excluded.title, duration_sec = excluded.duration_sec,
         blueprint_json = excluded.blueprint_json, difficulty_json = excluded.difficulty_json, profile_md = excluded.profile_md,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`
    ).bind(t.slug, t.role, t.level, t.title, t.duration_minutes * 60, JSON.stringify(t.blueprint), JSON.stringify(t.difficulty), profile, nowIso, who));
    if (cur) report.roles.updated++; else report.roles.added++;
  }

  // Cases.
  const existingC = new Map(((await env.DB.prepare('SELECT * FROM live_cases').all<CaseRow>()).results ?? []).map((r) => [r.slug, r]));
  const seenSlugs = new Set<string>();
  for (const raw of inCases) {
    const rawSlug = String((raw as { slug?: unknown })?.slug ?? '').trim();
    if (!/^[a-z0-9-]{3,80}$/.test(rawSlug)) { invalid.push({ item: `case ${rawSlug || '?'}`, error: 'Every case needs a slug of lower-case letters, digits and dashes.' }); continue; }
    if (seenSlugs.has(rawSlug)) { invalid.push({ item: `case ${rawSlug}`, error: 'This slug appears twice in the file.' }); continue; }
    seenSlugs.add(rawSlug);
    const v = validateCase(raw);
    if (!v.ok) { invalid.push({ item: `case ${rawSlug}`, error: v.error }); continue; }
    const c = v.value;
    const status = (raw as { status?: unknown }).status === 'retired' ? 'retired' : 'active';
    const cur = existingC.get(rawSlug);
    if (!cur) {
      stmts.push(env.DB.prepare(
        `INSERT INTO live_cases (id, slug, level, category, difficulty, tags_json, title, body_md, ask_md, exhibits_json, rubric_json, strong_md, red_flags_md, time_hint_min, status, version, source, created_by, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'import', ?, ?, ?)`
      ).bind(newId('lc'), rawSlug, c.level, c.category, c.difficulty, JSON.stringify(c.tags), c.title, c.body_md, c.ask_md, JSON.stringify(c.exhibits), JSON.stringify(c.rubric), c.strong_md, c.red_flags_md, c.time_hint_min, status, who, nowIso, who));
      report.cases.added++;
    } else if (cur.source !== 'import' && !overwrite) {
      report.cases.keptEdited++;
    } else if (contentKey(c) === rowKey(cur)) {
      report.cases.unchanged++;
    } else {
      stmts.push(env.DB.prepare(
        `UPDATE live_cases SET level = ?, category = ?, difficulty = ?, tags_json = ?, title = ?, body_md = ?, ask_md = ?, exhibits_json = ?, rubric_json = ?,
           strong_md = ?, red_flags_md = ?, time_hint_min = ?, source = 'import', version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?`
      ).bind(c.level, c.category, c.difficulty, JSON.stringify(c.tags), c.title, c.body_md, c.ask_md, JSON.stringify(c.exhibits), JSON.stringify(c.rubric), c.strong_md, c.red_flags_md, c.time_hint_min, nowIso, who, cur.id));
      report.cases.updated++;
    }
  }

  // AI prompts.
  const curPrompts = await getPrompts(env);
  for (const raw of inPrompts) {
    const p = (raw ?? {}) as Record<string, unknown>;
    const key = String(p.key ?? '');
    const body = typeof p.body === 'string' ? p.body : '';
    if (!(LIVE_PROMPT_KEYS as readonly string[]).includes(key) || body.trim().length < 20 || body.length > 40000) {
      invalid.push({ item: `prompt ${key || '?'}`, error: `A prompt needs a key (${LIVE_PROMPT_KEYS.join(' or ')}) and 20 to 40,000 characters.` });
      continue;
    }
    if (curPrompts[key] && !overwrite) { report.prompts.kept++; continue; }
    stmts.push(putPromptStmt(env, key as LivePromptKey, { title: typeof p.title === 'string' && p.title.trim() ? p.title.trim().slice(0, 120) : PROMPT_TITLES[key as LivePromptKey], body, updated_by: who, updated_at: nowIso }));
    if (curPrompts[key]) report.prompts.replaced++; else report.prompts.added++;
  }

  // One transaction per 50 statements (a big bank stays inside the per-request limits).
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  await audit(env, 'live_import', null, `roles +${report.roles.added}/~${report.roles.updated}; cases +${report.cases.added}/~${report.cases.updated}, ${report.cases.keptEdited} kept, ${invalid.length} invalid; prompts +${report.prompts.added}`);
  return json({ ok: true, report });
}
