import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, adminCookie, panelCookie, applySql, openAiReply } from './helpers';
import { combineScores, normalizePrecheck, scoreCase, scoreTest } from '../src/lib/live';

/**
 * Live interviews, phase 4 (src/routes/admin-live-marking.ts): marks, verdicts, blind
 * marking, the score, AI suggested marks, the manager's decision and the CSV.
 */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
vi.setConfig({ testTimeout: 40_000 });

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const send = (method: string, body: unknown, cookie = '') => ({ method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const get = (cookie: string) => ({ headers: { Cookie: cookie } });
const adminOf = (res: Response) => {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  const all = h.getSetCookie ? h.getSetCookie() : (res.headers.get('Set-Cookie') || '').split(/,(?=\s*\w+=)/);
  return (all.find((c) => c.startsWith('chs_admin=') && !c.startsWith('chs_admin=;')) || '').split(';')[0];
};
const login = async (email: string, password: string) => adminOf(await call('/api/admin/login', send('POST', { email, password })));

const TEMPLATE = {
  slug: 'senior-cxe', role: 'Customer Experience Engineer', level: 'senior', title: 'Senior CXE', duration_minutes: 30, difficulty: [],
  blueprint: [{ categories: ['incident'] }, { categories: ['connectivity'], weight: 2 }], profile: 'Senior CXE. Owns incidents.',
};
const rubric = [{ id: 'evidence', label: 'Reads the evidence correctly' }, { id: 'radius', label: 'Establishes blast radius first' }, { id: 'update', label: 'First customer update is accurate' }];
const mkCase = (slug: string, category: string) => ({
  slug, level: 'senior', category, difficulty: 'moderate', tags: [], title: `Case ${slug} about ${category}`, time_hint_min: 10,
  body: 'A customer source stopped syncing at 02:10 UTC. Nothing shipped on our side in 72 hours.',
  exhibits: [{ label: 'Exhibit A', caption: 'connector.log', kind: 'log', content: '02:10 WARN connect ETIMEDOUT' }],
  ask: 'Write your approach and your first update to the customer.', rubric, strong: 'Ranks reachability first.', red_flags: 'Restarts the connector first.',
});
const PROMPTS = [
  { key: 'probes', body: 'Probes for {{resume}} at {{profile}}, focus {{focus_note}}, cases {{cases}}.' },
  { key: 'precheck', body: 'Profile {{profile}}. Case {{case}}. Rubric:\n{{rubric}}\nStrong {{strong}} Red {{red_flags}}\nResponse:\n{{response}}' },
];
const ANSWER = 'First I check whether the host is reachable from our side. Then I look at other customers in the same region before touching anything.';

let mgr = '';
beforeEach(async () => {
  await migrate();
  for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], env.DB_WRITERS as D1Database);
  mgr = await adminCookie();
  expect((await call('/api/admin/live/import', send('POST', { templates: [TEMPLATE], cases: [mkCase('inc-1', 'incident'), mkCase('conn-1', 'connectivity')], prompts: PROMPTS }, mgr))).status).toBe(200);
});
afterEach(() => { fetchMock.deactivate(); });

/** A candidate assigned to a new interviewer, who has taken and handed in a test. */
async function takenTest(name = 'Asha Rao') {
  const email = `iv${Math.random().toString(36).slice(2, 7)}@x.com`;
  expect((await call('/api/admin/members', send('POST', { name: 'Ivy', email, password: 'iv-pass-12345', role: 'interviewer' }, mgr))).status).toBe(200);
  const ivId = (await env.DB.prepare('SELECT id FROM admin_users WHERE email = ?').bind(email).first<string>('id'))!;
  const cid = (await (await call('/api/admin/live/candidates', send('POST', { name, role: 'senior-cxe', interviewer_id: ivId }, mgr))).json<any>()).id;
  const t = await (await call(`/api/admin/live/candidates/${cid}/tests`, send('POST', {}, mgr))).json<any>();
  const token = String(t.link).split('#')[1];
  await call(`/api/live/${token}/start`, send('POST', {}));
  await call(`/api/live/${token}/answer`, send('PUT', { position: 1, text: ANSWER }));
  return { cid, testId: t.id as string, token, iv: await login(email, 'iv-pass-12345') };
}
const handIn = (token: string) => call(`/api/live/${token}/submit`, send('POST', {}));
const mark = (testId: string, pos: number, body: unknown, cookie: string) => call(`/api/admin/live/tests/${testId}/marks/${pos}`, send('PUT', body, cookie));
const verdict = (testId: string, body: unknown, cookie: string) => call(`/api/admin/live/tests/${testId}/verdict`, send('PUT', body, cookie));
const marking = async (testId: string, cookie: string) => (await call(`/api/admin/live/tests/${testId}/marking`, get(cookie))).json<any>();

describe('The score', () => {
  const R = [{ id: 'a', label: 'A', max: 3 }, { id: 'b', label: 'B', max: 3 }];
  it('a case averages the written marks and the conversation', () => {
    expect(scoreCase({ position: 1, rubric: R, weight: 1 }, { position: 1, scores: { a: 3, b: 3 }, conversation_score: 0 })).toMatchObject({ written: 1, conversation: 0, combined: 0.5, written_complete: true });
    expect(scoreCase({ position: 1, rubric: R, weight: 1 }, { position: 1, scores: { a: 3 }, conversation_score: null })).toMatchObject({ written: 0.5, combined: 0.5, written_complete: false });
    expect(scoreCase({ position: 1, rubric: R, weight: 1 }, undefined).combined).toBeNull();
  });
  it('the test is the weighted mean of marked cases; the candidate the mean of markers with a verdict', () => {
    const cases = [{ position: 1, rubric: R, weight: 1 }, { position: 2, rubric: R, weight: 2 }];
    expect(scoreTest(cases, [{ position: 1, scores: { a: 3, b: 3 }, conversation_score: 3 }, { position: 2, scores: { a: 0, b: 0 }, conversation_score: 0 }]).total).toBe(33);
    expect(scoreTest(cases, [{ position: 1, scores: { a: 3, b: 0 }, conversation_score: null }]).total).toBe(50);
    expect(combineScores([{ total: 80, has_verdict: true }, { total: 50, has_verdict: true }, { total: 10, has_verdict: false }])).toEqual({ score: 65, basis: 'verdicts', n: 2, spread: 30 });
    expect(combineScores([{ total: 40, has_verdict: false }])).toEqual({ score: 40, basis: 'marks', n: 1, spread: null });
    expect(combineScores([])).toEqual({ score: null, basis: 'none', n: 0, spread: null });
  });
  it('suggested marks keep only this rubric, hold scores in range and flag quotes the answer does not contain', () => {
    const r = normalizePrecheck({
      evidence: [
        { criterion: 'evidence', score: 7, quote: '"I check whether the host is reachable"', reason: 'Starts with reachability.' },
        { criterion: 'radius', score: 2, quote: 'I paged the on-call database team', reason: 'x' },
        { criterion: 'made_up', score: 3, quote: '', reason: '' },
      ],
      follow_ups: ['How would you check reachability?', '', 7], summary: 'Fine.',
    }, rubric.map((x) => ({ ...x, max: 3 })), ANSWER);
    expect(r.suggested).toEqual({ evidence: 3, radius: 2 });
    expect(r.evidence.map((e) => e.quote_found)).toEqual([true, false]);
    expect(r.follow_ups).toEqual(['How would you check reachability?', '7']);
  });
});

describe('Marking', () => {
  it('each marker marks on their own; marking is blind for an interviewer until their verdict', async () => {
    const { testId, token, iv, cid } = await takenTest();
    await handIn(token);
    // Checks on what a mark can be.
    expect((await mark(testId, 1, { scores: { nope: 1 } }, mgr)).status).toBe(400);
    expect((await mark(testId, 1, { scores: { evidence: 4 } }, mgr)).status).toBe(400);
    expect((await mark(testId, 1, { conversation_score: 5 }, mgr)).status).toBe(400);
    expect((await mark(testId, 1, { asked: ['x1'] }, mgr)).status).toBe(400);
    expect((await mark(testId, 9, { scores: {} }, mgr)).status).toBe(404);

    // The manager: full marks on case 1, nothing on case 2 → 100; with a verdict.
    expect((await mark(testId, 1, { scores: { evidence: 3, radius: 3, update: 3 }, conversation_score: 3, note: 'Strong.', asked: ['p1', 'f2'] }, mgr)).status).toBe(200);
    expect((await verdict(testId, { verdict: 'strong', oncall: 'yes', strengths: 'Clear reasoning.' }, mgr)).status).toBe(200);
    // The interviewer: low marks.
    expect((await mark(testId, 1, { scores: { evidence: 1, radius: 0, update: 1 }, conversation_score: 1 }, iv)).status).toBe(200);
    // A partial update keeps the rest.
    expect((await mark(testId, 1, { note: 'Thin.' }, iv)).status).toBe(200);

    const blind = await marking(testId, iv);
    expect(blind.unlocked).toBe(false);
    expect(blind.people.map((p: any) => p.name)).toEqual(['Ivy']);
    expect(blind.others_hidden).toBe(1);
    expect(blind.mine.marks[0]).toMatchObject({ scores: { evidence: 1, radius: 0, update: 1 }, conversation_score: 1, note: 'Thin.' });
    expect(blind.cases[0].strong_md).toContain('reachability'); // markers see the strong response
    expect(blind.cases[0].answer).toBe(ANSWER);
    const ivList = await (await call('/api/admin/live/candidates', get(iv))).json<any>();
    expect(ivList.candidates[0]).toMatchObject({ blind: true, score: 28 }); // their own marks only

    expect((await verdict(testId, { verdict: 'nope' }, iv)).status).toBe(400);
    expect((await verdict(testId, { verdict: 'hold', oncall: 'unsure' }, iv)).status).toBe(200);
    const open = await marking(testId, iv);
    expect(open.unlocked).toBe(true);
    expect(open.people.map((p: any) => p.total).sort()).toEqual([100, 28]);
    expect(open.combined).toMatchObject({ score: 64, basis: 'verdicts', n: 2, spread: 72 });

    const list = await (await call('/api/admin/live/candidates', get(mgr))).json<any>();
    expect(list.candidates.find((c: any) => c.id === cid)).toMatchObject({ score: 64, disagree: true, spread: 72, blind: false });

    // A panel member can't mark.
    const panel = await panelCookie();
    expect((await call(`/api/admin/live/tests/${testId}/marking`, get(panel))).status).toBe(403);
  });

  it('marks can go in during the test (the conversation), but not before it starts', async () => {
    const { testId, cid } = await takenTest('Ben Ode');
    expect((await mark(testId, 2, { conversation_score: 2 }, mgr)).status).toBe(200);
    const t2 = await (await call('/api/admin/live/candidates', send('POST', { name: 'Not Started', role: 'senior-cxe' }, mgr))).json<any>();
    const issued = await (await call(`/api/admin/live/candidates/${t2.id}/tests`, send('POST', {}, mgr))).json<any>();
    expect((await mark(issued.id, 1, { conversation_score: 2 }, mgr)).status).toBe(409);
    // Removing the candidate removes the marks.
    await verdict(testId, { verdict: 'hire' }, mgr);
    expect((await call(`/api/admin/live/candidates/${cid}`, { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM live_marks').first('n')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM live_verdicts').first('n')).toBe(0);
  });
});

describe('AI suggested marks', () => {
  it('come after hand-in, use the rubric and the answer, are stored, and wait a moment between runs', async () => {
    const { testId, token } = await takenTest('Chen Li');
    expect((await call(`/api/admin/live/tests/${testId}/precheck/1`, send('POST', {}, mgr))).status).toBe(409); // not handed in
    await handIn(token);
    let sent = '';
    fetchMock.activate(); fetchMock.disableNetConnect();
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, (o: any) => {
      sent = String(o.body);
      return openAiReply({ evidence: [{ criterion: 'evidence', score: 2, quote: 'I check whether the host is reachable from our side', reason: 'Good start.' }, { criterion: 'radius', score: 2, quote: 'other customers in the same region', reason: 'Checks scope.' }, { criterion: 'update', score: 0, quote: '', reason: 'No customer update.' }], follow_ups: ['What would you tell the customer first?'], summary: 'Sound start, no update.' });
    });
    const r = await call(`/api/admin/live/tests/${testId}/precheck/1`, send('POST', {}, mgr));
    expect(r.status).toBe(200);
    const body = await r.json<any>();
    expect(body.review.suggested).toEqual({ evidence: 2, radius: 2, update: 0 });
    expect(body.review.evidence.every((e: any) => e.quote === '' || e.quote_found)).toBe(true);
    const user = JSON.parse(sent).messages.find((m: any) => m.role === 'user').content as string;
    expect(user).toContain('- evidence: Reads the evidence correctly (0 to 3)');
    expect(user).toContain(ANSWER);
    expect(user).toContain('Ranks reachability first.');
    const m = await marking(testId, mgr);
    expect(m.reviews[0]).toMatchObject({ position: 1, review: { summary: 'Sound start, no update.' } });
    expect((await call(`/api/admin/live/tests/${testId}/precheck/1`, send('POST', {}, mgr))).status).toBe(429);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM live_ai_runs WHERE kind = 'precheck'").first('n')).toBe(1);
  });
});

describe('Decision and export', () => {
  it('only a manager decides and exports; the CSV has the score and no spreadsheet formulas', async () => {
    const { testId, token, iv, cid } = await takenTest('=HYPERLINK("http://x","click")');
    await handIn(token);
    await mark(testId, 1, { scores: { evidence: 3, radius: 3, update: 3 }, conversation_score: 3 }, mgr);
    await mark(testId, 2, { scores: { evidence: 0, radius: 0, update: 0 }, conversation_score: 0 }, mgr);
    await verdict(testId, { verdict: 'hire', oncall: 'yes' }, mgr);

    expect((await call(`/api/admin/live/candidates/${cid}/decision`, send('PUT', { decision: 'advance' }, iv))).status).toBe(403);
    expect((await call(`/api/admin/live/candidates/${cid}/decision`, send('PUT', { decision: 'maybe' }, mgr))).status).toBe(400);
    expect((await call(`/api/admin/live/candidates/${cid}/decision`, send('PUT', { decision: 'advance', note: 'Strong on incidents.' }, mgr))).status).toBe(200);
    const c = (await (await call(`/api/admin/live/candidates/${cid}`, get(mgr))).json<any>()).candidate;
    expect(c).toMatchObject({ decision: 'advance', decision_note: 'Strong on incidents.' });
    expect(c.decided_at).toBeGreaterThan(0);

    expect((await call('/api/admin/live/export.csv', get(iv))).status).toBe(403);
    const csv = await call('/api/admin/live/export.csv', get(mgr));
    expect(csv.status).toBe(200);
    expect(csv.headers.get('Content-Disposition')).toMatch(/attachment; filename="talo-live-interviews-/);
    const text = await csv.text();
    const [head, row] = text.replace(/^\uFEFF/, '').split('\r\n');
    expect(head).toContain('score /100');
    expect(row).toContain(`"'=HYPERLINK(""http://x"",""click"")"`);
    expect(row).toMatch(/,33,1,/); // (100 × 1 + 0 × 2) / 3
    expect(row).toContain('hire');
    expect(row).toContain('advance');
  });
});
