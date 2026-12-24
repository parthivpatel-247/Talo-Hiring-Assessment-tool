import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { migrate, adminCookie, panelCookie, applySql } from './helpers';
import { draw, DrawError, termsOf, tagMatches, renderPrompt, wordCount, validateCase, rubricIds } from '../src/lib/live';

/**
 * Live interviews, phase 1 (src/lib/live.ts, src/routes/admin-live.ts): hiring roles,
 * the case bank, the AI prompts and the import of a bank file. The cases here are
 * made up; the real bank is imported from a file kept out of git.
 */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const send = (method: string, body: unknown, cookie: string) => ({ method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
const get = (cookie: string) => ({ headers: { Cookie: cookie } });

const exhibit = { label: 'Exhibit A', caption: 'connector.log', kind: 'log', content: '02:10 WARN connect ETIMEDOUT\n02:11 ERROR 3 attempts exhausted' };
const rubric = [{ id: 'evidence', label: 'Reads the evidence correctly' }, { id: 'blast_radius', label: 'Establishes blast radius first' }, { label: 'First customer update is accurate' }];
function mkCase(slug: string, level: string, category: string, extra: Record<string, unknown> = {}) {
  return {
    slug, level, category, difficulty: 'moderate', tags: ['postgres'], title: `A case about ${category} for ${level}`, time_hint_min: 10,
    body: 'A customer source stopped syncing at 02:10 UTC. Nothing shipped on our side in 72 hours.', exhibits: [exhibit],
    ask: 'Write your approach and your first update to the customer.', rubric, strong: 'Ranks reachability first and checks blast radius before any change.',
    red_flags: 'Restarts the connector first.', ...extra,
  };
}
const TEMPLATES = [
  { slug: 'associate-cxe', role: 'Customer Experience Engineer', level: 'associate', title: 'Associate CXE', duration_minutes: 30, difficulty: ['easy', 'moderate'],
    blueprint: [{ categories: ['sql', 'database'] }, { categories: ['python', 'code-reading'] }, { categories: ['incident', 'escalation'] }], profile: 'Associate CXE, 1 to 2 years. Reads and writes SQL confidently.' },
  { slug: 'senior-cxe', role: 'Customer Experience Engineer', level: 'senior', title: 'Senior CXE', duration_minutes: 30, difficulty: ['moderate', 'tough'],
    blueprint: [{ categories: ['incident', 'database'] }, { categories: ['connectivity'], weight: 2 }, { categories: ['escalation'] }], profile: 'Senior CXE, 3 to 6 years. Works ambiguous issues independently.' },
];
const CASES = [
  mkCase('associate-sql-one', 'associate', 'sql'), mkCase('associate-py-one', 'associate', 'python'), mkCase('associate-incident-one', 'associate', 'incident'),
  mkCase('senior-incident-one', 'senior', 'incident'), mkCase('senior-escalation-one', 'senior', 'escalation'),
];
const PROMPTS = [{ key: 'probes', title: 'Resume probes', body: 'Write probes for {{resume}} at {{profile}}.' }, { key: 'precheck', title: 'Suggested marks', body: 'Suggest marks for {{response}} against {{rubric}}.' }];

beforeEach(async () => {
  await migrate();
  for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], env.DB_WRITERS as D1Database);
});

describe('Import a bank file', () => {
  it('adds roles, cases and prompts, shows slot coverage, and is safe to run again', async () => {
    const mgr = await adminCookie();
    const r = await call('/api/admin/live/import', send('POST', { templates: TEMPLATES, cases: CASES, prompts: PROMPTS }, mgr));
    expect(r.status).toBe(200);
    expect((await r.json<any>()).report).toMatchObject({ roles: { added: 2 }, cases: { added: 5 }, prompts: { added: 2 }, invalid: [] });
    const ov = await (await call('/api/admin/live', get(mgr))).json<any>();
    expect(ov.counts).toMatchObject({ total: 5, active: 5, byLevel: { associate: 3, senior: 2 } });
    const senior = ov.roles.find((t: any) => t.slug === 'senior-cxe');
    expect(senior.blueprint.map((s: any) => s.cases)).toEqual([1, 0, 1]); // no connectivity case yet: slot 2 can't be filled
    expect(senior.blueprint[1].weight).toBe(2);
    expect(ov.prompts.every((p: any) => p.set)).toBe(true);
    // Again: nothing changes.
    const again = await (await call('/api/admin/live/import', send('POST', { templates: TEMPLATES, cases: CASES, prompts: PROMPTS }, mgr))).json<any>();
    expect(again.report).toMatchObject({ roles: { updated: 2 }, cases: { added: 0, unchanged: 5 }, prompts: { kept: 2 } });
  });

  it('updates imported cases that changed, keeps cases edited in Talo, and lists invalid ones', async () => {
    const mgr = await adminCookie();
    await call('/api/admin/live/import', send('POST', { cases: CASES }, mgr));
    const list = (await (await call('/api/admin/live/cases', get(mgr))).json<any>()).cases;
    const edited = list.find((c: any) => c.slug === 'associate-sql-one');
    const full = (await (await call(`/api/admin/live/cases/${edited.id}`, get(mgr))).json<any>()).case;
    expect((await call(`/api/admin/live/cases/${edited.id}`, send('PUT', { ...full, title: 'An edited SQL case for associates' }, mgr))).status).toBe(200);
    const changed = CASES.map((c) => ({ ...c, red_flags: 'Restarts the connector first. Promises an ETA.' }));
    changed.push({ ...mkCase('bad-one', 'associate', 'sql'), rubric: rubric.slice(0, 2) } as any);
    const rep = (await (await call('/api/admin/live/import', send('POST', { cases: changed }, mgr))).json<any>()).report;
    expect(rep.cases).toMatchObject({ updated: 4, keptEdited: 1, added: 0 });
    expect(rep.invalid).toEqual([{ item: 'case bad-one', error: 'The rubric needs 3 to 5 criteria.' }]);
    const after = (await (await call('/api/admin/live/cases', get(mgr))).json<any>()).cases;
    expect(after.find((c: any) => c.slug === 'associate-sql-one')).toMatchObject({ title: 'An edited SQL case for associates', version: 2, source: 'talo' });
    expect(after.find((c: any) => c.slug === 'associate-py-one')).toMatchObject({ version: 2, source: 'import' });
  });
});

describe('Cases, roles and prompts in the admin', () => {
  it('a manager adds, edits and retires a case; everyone in the team can read it', async () => {
    const mgr = await adminCookie();
    const { slug, ...body } = mkCase('x', 'senior', 'connectivity');
    const add = await call('/api/admin/live/cases', send('POST', { ...body, body_md: body.body, ask_md: body.ask, strong_md: body.strong, red_flags_md: body.red_flags }, mgr));
    expect(add.status).toBe(201);
    const { id } = await add.json<any>();
    const pnl = await panelCookie();
    const c = (await (await call(`/api/admin/live/cases/${id}`, get(pnl))).json<any>()).case;
    expect(c).toMatchObject({ level: 'senior', category: 'connectivity', version: 1, source: 'talo' });
    expect(c.rubric.map((r: any) => r.id)).toEqual(['evidence', 'blast_radius', 'first_customer_update']);
    expect(c.rubric.every((r: any) => r.max === 3)).toBe(true);
    // A panel member can't change it.
    expect((await call(`/api/admin/live/cases/${id}`, send('PUT', c, pnl))).status).toBe(403);
    expect((await call(`/api/admin/live/cases/${id}/status`, send('POST', { status: 'retired' }, pnl))).status).toBe(403);
    // Saving with no change keeps the version.
    expect(await (await call(`/api/admin/live/cases/${id}`, send('PUT', c, mgr))).json()).toMatchObject({ unchanged: true, version: 1 });
    expect((await call(`/api/admin/live/cases/${id}`, send('PUT', { ...c, ask_md: 'short' }, mgr))).status).toBe(400);
    expect((await call(`/api/admin/live/cases/${id}/status`, send('POST', { status: 'retired' }, mgr))).status).toBe(200);
    expect((await (await call('/api/admin/live', get(mgr))).json<any>()).counts).toMatchObject({ active: 0, retired: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action LIKE 'live_case_%'").first<any>()).toEqual({ n: 2 });
  });

  it('a manager edits a role and a prompt; the clock and difficulties are checked', async () => {
    const mgr = await adminCookie();
    await call('/api/admin/live/import', send('POST', { templates: TEMPLATES, prompts: PROMPTS }, mgr));
    expect((await call('/api/admin/live/roles/senior-cxe', send('PUT', { duration_minutes: 45, difficulty: ['tough'], profile: 'Senior CXE: owns escalations end to end.' }, mgr))).status).toBe(200);
    expect((await call('/api/admin/live/roles/senior-cxe', send('PUT', { duration_minutes: 2 }, mgr))).status).toBe(400);
    expect((await call('/api/admin/live/roles/senior-cxe', send('PUT', { difficulty: ['extreme'] }, mgr))).status).toBe(400);
    const role = (await (await call('/api/admin/live', get(mgr))).json<any>()).roles.find((t: any) => t.slug === 'senior-cxe');
    expect(role).toMatchObject({ duration_minutes: 45, difficulty: ['tough'], profile: 'Senior CXE: owns escalations end to end.' });
    // Re-importing keeps the edited profile.
    await call('/api/admin/live/import', send('POST', { templates: TEMPLATES }, mgr));
    expect((await (await call('/api/admin/live', get(mgr))).json<any>()).roles.find((t: any) => t.slug === 'senior-cxe').profile).toBe('Senior CXE: owns escalations end to end.');
    expect((await call('/api/admin/live/prompts/probes', send('PUT', { body: 'New probes prompt with {{resume}} and more.' }, mgr))).status).toBe(200);
    const prompts = (await (await call('/api/admin/live/prompts', get(mgr))).json<any>()).prompts;
    expect(prompts.find((p: any) => p.key === 'probes').body).toBe('New probes prompt with {{resume}} and more.');
    expect((await call('/api/admin/live/prompts/other', send('PUT', { body: 'x'.repeat(30) }, mgr))).status).toBe(404);
  });

  it('is part of Support only, and interviewers only read', async () => {
    const mgr = await adminCookie();
    await call('/api/admin/team', send('POST', { team: 'writers' }, mgr));
    expect((await call('/api/admin/live', get(mgr))).status).toBe(404);
    await call('/api/admin/team', send('POST', { team: 'support' }, mgr));
    await call('/api/admin/members', send('POST', { name: 'Ivan', email: 'iv@x.com', password: 'iv-pass-12345', role: 'interviewer' }, mgr));
    const login = await call('/api/admin/login', send('POST', { email: 'iv@x.com', password: 'iv-pass-12345' }, ''));
    const iv = (login.headers.get('Set-Cookie') || '').split(';')[0];
    expect((await call('/api/admin/live', get(iv))).status).toBe(200);
    expect((await call('/api/admin/live/import', send('POST', { cases: CASES }, iv))).status).toBe(403);
  });
});

describe('The draw and helpers (as in Touchstone)', () => {
  const q = (id: string, category: string, used_count = 0, last_used_at: string | null = null) => ({ id, category, used_count, last_used_at });
  const pool = [q('1', 'incident', 3, '2026-03'), q('2', 'database', 0, null), q('3', 'connectivity', 1, '2026-01'), q('4', 'api-cloud', 1, '2025-12'), q('5', 'escalation', 2, '2026-02'), q('6', 'escalation', 0, null)];
  const slots = [{ categories: ['incident', 'database'] }, { categories: ['connectivity', 'api-cloud'] }, { categories: ['escalation'] }];
  it('prefers never-used, then least recently used, and skips seen cases', () => {
    expect(draw(slots, pool, new Set(), {}, () => 0.5).map((x) => x.id)).toEqual(['2', '4', '6']);
    expect(draw(slots, pool, new Set(['2', '6']), {}, () => 0.5).map((x) => x.id)).toEqual(['1', '4', '5']);
  });
  it('keeps categories distinct and throws when a slot cannot be filled', () => {
    const r = draw([{ categories: ['escalation'] }, { categories: ['escalation', 'incident'] }], pool, new Set(), {}, () => 0.5);
    expect(new Set(r.map((x) => x.category)).size).toBe(2);
    expect(() => draw([{ categories: ['incident'] }], pool, new Set(['1']))).toThrow(DrawError);
  });
  it('prefers the level difficulty, then resume tag matches', () => {
    const p2 = [
      { id: '1', category: 'sql', difficulty: 'tough', tags: ['mysql'], used_count: 0, last_used_at: null },
      { id: '2', category: 'sql', difficulty: 'easy', tags: ['postgres'], used_count: 0, last_used_at: null },
      { id: '3', category: 'sql', difficulty: 'easy', tags: ['mysql', 'replication'], used_count: 5, last_used_at: '2026-09' },
    ];
    expect(draw([{ categories: ['sql'] }], p2, new Set(), { preferDifficulty: ['easy'] }, () => 0.5)[0].id).toBe('2');
    expect(draw([{ categories: ['sql'] }], p2, new Set(), { preferDifficulty: ['easy'], terms: termsOf('Worked on MySQL replication for 3 years') }, () => 0.5)[0].id).toBe('3');
    expect(tagMatches(['sql', 'my-sql'], termsOf('mysql and sql'))).toBe(1);
  });
  it('renders prompts, counts words, names rubric criteria', () => {
    expect(renderPrompt('A {{x}} B {{ y }} C {{z}}', { x: 'one', y: '  ', z: undefined })).toBe('A one B (no y provided) C (no z provided)');
    expect(wordCount('  a b\n c  ')).toBe(3);
    expect(rubricIds([{ label: 'Reads the evidence', max: 3 }, { label: 'Reads the evidence', max: 3 }, { id: 'x_y', label: 'Other thing here', max: 2 }]).map((r) => r.id)).toEqual(['reads_the_evidence', 'reads_the_evidence_2', 'x_y']);
    expect(validateCase({ ...mkCase('s', 'senior', 'sql'), tags: 'MySQL, aws' })).toMatchObject({ ok: true, value: { tags: ['mysql', 'aws'] } });
    expect(validateCase({ ...mkCase('s', 'lead', 'sql') })).toMatchObject({ ok: false });
  });
});
