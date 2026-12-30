import { describe, it, expect, beforeAll } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from '../test/fetch-mock';
import worker from '../src/index';
import { wipeDb } from './wipe';
import { migrate, openAiReply } from '../test/helpers';
import { MAILTO_ONLY_PDF_B64 } from '../test/fixtures/resumes';

/**
 * Cloudflare Workers Free budget check for the SUPPORT site (docs-limits.test.ts is the
 * Writers one). Runs with the settings in wrangler.toml, as production does, against a
 * METERED copy of the D1 binding that counts the statements each request sends, the
 * rows D1 reports reading and writing, and the outbound fetches (OpenAI). Every route
 * must stay inside the Free per-request limits with room to spare on a 100-candidate
 * cohort.
 *
 * Free plan (developers.cloudflare.com, Oct 2026): 50 D1 queries and 50 subrequests
 * per invocation.
 */

const QUERY_BUDGET = 40; // of 50: every statement inside a batch counts separately
const FETCH_BUDGET = 40; // of 50
const N = 100;

type Meter = { statements: number; roundTrips: number; rowsRead: number; rowsWritten: number; fetches: number };
let current: Meter = fresh();
function fresh(): Meter { return { statements: 0, roundTrips: 0, rowsRead: 0, rowsWritten: 0, fetches: 0 }; }
function add(meta: any) { current.rowsRead += Number(meta?.rows_read) || 0; current.rowsWritten += Number(meta?.rows_written) || 0; }

function wrapStmt(s: any): any {
  return {
    __inner: s,
    bind: (...a: unknown[]) => wrapStmt(s.bind(...a)),
    async first(col?: string) {
      current.statements++; current.roundTrips++;
      const r = await s.all(); add(r.meta);
      const row = (r.results ?? [])[0];
      return row == null ? null : col ? (row[col] ?? null) : row;
    },
    async all() { current.statements++; current.roundTrips++; const r = await s.all(); add(r.meta); return r; },
    async run() { current.statements++; current.roundTrips++; const r = await s.run(); add(r.meta); return r; },
    async raw(o?: any) { current.statements++; current.roundTrips++; return s.raw(o); },
  };
}
const meteredDB = {
  prepare: (q: string) => wrapStmt(env.DB.prepare(q)),
  async batch(list: any[]) {
    current.statements += list.length; current.roundTrips++;
    const rs = await env.DB.batch(list.map((x) => x.__inner));
    for (const r of rs) add(r.meta);
    return rs;
  },
  exec: (q: string) => env.DB.exec(q),
};

// wrangler.toml's [vars] as production has them; only the database is metered.
const supportEnv: any = { ...env, DB: meteredDB };

async function call(path: string, init: RequestInit = {}): Promise<{ res: Response; m: Meter }> {
  current = fresh();
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://support.test' + path, init), supportEnv, ctx);
  await waitOnExecutionContext(ctx);
  return { res, m: current };
}
const post = (cookie: string, body?: unknown): RequestInit => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const cookieOf = (res: Response) => (res.headers.get('Set-Cookie') || '').split(';')[0];

const measured: Record<string, Meter> = {};
function record(name: string, m: Meter) {
  const prev = measured[name];
  if (!prev || m.statements > prev.statements || m.fetches > prev.fetches) measured[name] = m; // keep the worst case seen
  expect(m.statements, `${name}: ${m.statements} D1 statements`).toBeLessThanOrEqual(QUERY_BUDGET);
  expect(m.fetches, `${name}: ${m.fetches} outbound fetches`).toBeLessThanOrEqual(FETCH_BUDGET);
}

const ANSWER = 'SELECT customer_id, SUM(amount) AS total FROM orders GROUP BY customer_id ORDER BY total DESC;';

async function runCandidate(i: number, measure: boolean) {
  const email = `s${i}@x.com`;
  const step = async (name: string, path: string, init?: RequestInit) => {
    let r;
    try { r = await call(path, init); } catch (e) { throw new Error(`candidate ${i}, ${name}: ${(e as Error).message}`); }
    if (measure) record(name, r.m);
    return r.res;
  };
  const login = await step('candidate: sign in', '/api/candidate/login', post('', { email }));
  expect(login.status).toBe(200);
  const c = cookieOf(login);
  await step('candidate: test config', '/api/candidate/config');
  await step('candidate: who am I', '/api/candidate/me', { headers: { Cookie: c } });
  await step('candidate: prepare', '/api/candidate/part1/prepare', post(c));
  const start = await step('candidate: start', '/api/candidate/part1/start', post(c));
  expect(start.status).toBe(200);
  const s1 = await start.json<any>();
  expect(s1.questions).toHaveLength(5);
  for (const q of s1.questions) {
    await step('candidate: clock sync + save', '/api/candidate/part1/heartbeat', post(c, { questionId: q.id, answerText: ANSWER }));
    await step('candidate: save answer (switch question)', '/api/candidate/part1/answer', post(c, { questionId: q.id, answerText: ANSWER + ' ' }));
  }
  await step('candidate: clock sync (no change)', '/api/candidate/part1/heartbeat', post(c));
  await step('candidate: leave-test log', '/api/candidate/part1/tab-switch', post(c, { type: 'tab_hidden' }));
  const sub = await step('candidate: submit', '/api/candidate/part1/submit', post(c));
  expect(sub.status).toBe(200);
}

describe('support site stays inside Cloudflare Workers Free limits', () => {
  let admin = '';
  beforeAll(async () => {
    await wipeDb();
    await migrate();
    // A realistic bank: 15 questions per section.
    const qs = env.DB.prepare(
      `INSERT INTO question_bank (id, category, prompt, reference_answer, sample_data, expected_output, rubric, marks, difficulty, status, active)
       VALUES (?, ?, ?, 'reference', '', 'expected', 'rubric', ?, 'medium', 'active', 1)`
    );
    const sections: [string, number][] = [['sql', 3], ['python', 4], ['dsa', 5], ['scenario', 5]];
    await env.DB.batch(sections.flatMap(([cat, marks]) => Array.from({ length: 15 }, (_, i) => qs.bind(`q-${cat}-${i}`, cat, `${cat} question ${i}`, marks))));
    const cs = env.DB.prepare("INSERT INTO candidates (id, email, name, resume_r2_key, resume_filename, status, college) VALUES (?, ?, ?, ?, 'r.pdf', 'part2_ready', 'College Name 1')");
    for (let i = 0; i < N; i += 50) {
      await env.DB.batch(Array.from({ length: Math.min(50, N - i) }, (_, k) => cs.bind(`c${i + k}`, `s${i + k}@x.com`, `Student ${i + k}`, `resumes/c${i + k}.pdf`)));
    }
    fetchMock.activate();
    fetchMock.disableNetConnect();
    fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, (opts: any) => {
        current.fetches++;
        const body = JSON.parse(String(opts.body));
        const text = String(body.messages?.[0]?.content || '') + String(body.messages?.[1]?.content || '');
        if (/extract structured hiring-relevant data/i.test(text)) return openAiReply({ name: 'Asha K', email: 'asha.k@college.edu', skills: ['SQL'], projects: [] });
        if (/prepare a written coding\/SQL screening question/i.test(text)) return openAiReply({ sample_data: 'Table: t', expected_output: '1', rubric: 'Correct result', hint: 'Group first', checkpoints: null });
        return openAiReply({ score: 2, reasoning: 'Mostly right.', deductions: [{ reason: 'Minor', marks: 1 }] });
      }).persist();
    const lr = await call('/api/admin/login', post('', { email: 'admin@test.local', password: 'test-admin-pass' }));
    admin = cookieOf(lr.res);
    expect(admin).toContain('=');
  });

  it(`every candidate request stays under ${QUERY_BUDGET} D1 queries — first candidate`, async () => {
    await runCandidate(0, true);
  });
  for (let b = 0; b < 4; b++) {
    it(`cohort: candidates ${1 + b * 25}–${Math.min(N - 2, 25 + b * 25)} take the test`, async () => {
      for (let i = 1 + b * 25; i <= Math.min(N - 2, 25 + b * 25); i++) await runCandidate(i, false);
    }, 90_000);
  }
  it(`every candidate request stays under ${QUERY_BUDGET} D1 queries — last of ${N} (largest tables)`, async () => {
    await runCandidate(N - 1, true);
  });

  it('every admin request stays under the per-request limits on a full cohort', async () => {
    const h = { headers: { Cookie: admin } };
    const step = async (name: string, path: string, init: RequestInit = h) => { const r = await call(path, init); record(name, r.m); expect(r.res.status, name).toBeLessThan(500); return r.res; };
    await step('admin: config', '/api/admin/config');
    await step('admin: candidate list', '/api/admin/candidates');
    await step('admin: analysis status', '/api/admin/analysis/status');
    await step('admin: flags', '/api/admin/flags');
    await step('admin: activity log', '/api/admin/audit');
    await step('admin: question bank', '/api/admin/questions');
    await step('admin: candidate detail', '/api/admin/candidates/c5');
    await step('admin: question insights', '/api/admin/insights');
    await step('admin: hiring funnel', '/api/admin/funnel');
    await step('admin: similar answers', '/api/admin/similar');
    await step('admin: test room', '/api/admin/proctor');
    await step('admin: hidden-test status', '/api/admin/code-checks/status');
    await step('admin: hidden-test pending', '/api/admin/code-checks/pending');
    // Grading: the page calls this repeatedly until nothing is left.
    let left = N, calls = 0;
    while (left > 0 && calls < N + 5) {
      const r = await step('admin: grade (one call)', '/api/admin/analysis/run', post(admin));
      left = (await r.json<any>()).remaining; calls++;
    }
    expect(left).toBe(0);
    const graded = await env.DB.prepare("SELECT COUNT(*) AS n FROM candidates WHERE status = 'evaluated'").first<any>();
    expect(graded.n).toBe(N);
    const everyone = (await env.DB.prepare('SELECT id FROM candidates').all<{ id: string }>()).results.map((r) => r.id);
    await step('admin: bulk shortlist (whole cohort)', '/api/admin/candidates/bulk', post(admin, { action: 'shortlist', ids: everyone }));
    await step('admin: bulk move stage (whole cohort)', '/api/admin/candidates/bulk', post(admin, { action: 'stage', stage: 'interview', ids: everyone }));
    await step('admin: export summary', '/api/admin/export.csv?format=summary');
    await step('admin: export full', '/api/admin/export.csv?format=full');
    await step('admin: add question', '/api/admin/questions', post(admin, { category: 'sql', prompt: 'New question', marks: 3 }));
    await step('admin: import 30 questions', '/api/admin/questions/bulk-import', post(admin, { questions: Array.from({ length: 30 }, (_, i) => ({ category: ['sql', 'python', 'dsa', 'scenario'][i % 4], prompt: `Imported question ${i}` })) }));
    await step('admin: resume (reopen test)', '/api/admin/candidates/c7/resume', post(admin));
    await step('admin: retake', '/api/admin/candidates/c8/retake', post(admin));
    await step('admin: delete candidate', '/api/admin/candidates/c9', { method: 'DELETE', headers: { Cookie: admin } });

    // Resume upload (the most one request accepts) and parsing.
    const max = Number(env.MAX_UPLOAD_FILES) || 20;
    const pdf = Uint8Array.from(atob(MAILTO_ONLY_PDF_B64), (ch) => ch.charCodeAt(0));
    const form = new FormData();
    for (let i = 0; i < max; i++) form.append('files', new File([pdf], `r${i}.pdf`, { type: 'application/pdf' }));
    await step(`admin: upload ${max} resumes`, '/api/admin/resumes/upload', { method: 'POST', headers: { Cookie: admin }, body: form });
    const tooMany = new FormData();
    for (let i = 0; i <= max; i++) tooMany.append('files', new File([pdf], `x${i}.pdf`, { type: 'application/pdf' }));
    const over = await call('/api/admin/resumes/upload', { method: 'POST', headers: { Cookie: admin }, body: tooMany });
    expect(over.res.status).toBe(400);
    // The first parse call on a fresh database also adds the parse-claim columns (a
    // one-time cost); later calls are what every call costs.
    let pending = max, parseCalls = 0;
    while (pending > 0 && parseCalls < max + 3) {
      const r = await step(parseCalls === 0 ? 'admin: parse resumes (first call ever)' : 'admin: parse resumes (one call)', '/api/admin/resumes/process', post(admin));
      const j = await r.json<any>();
      pending = Number(j.remainingToProcess) || 0; parseCalls++;
    }
    expect(pending).toBe(0);
    expect(parseCalls).toBeGreaterThan(1);
  }, 180_000);

  it('emailing the cohort stays under the per-request limits', async () => {
    fetchMock.get('https://api.resend.com').intercept({ path: '/emails', method: 'POST' })
      .reply(200, () => { current.fetches++; return '{"id":"x"}'; }).persist();
    await env.DB.prepare("UPDATE candidates SET status = 'part2_ready' WHERE id IN (SELECT id FROM candidates LIMIT 40)").run();
    const mailEnv = { ...supportEnv, EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Talo <t@test.local>', EMAIL_API_KEY: 'k' };
    const mcall = async (path: string, init: RequestInit) => {
      current = fresh();
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request('https://support.test' + path, init), mailEnv, ctx);
      await waitOnExecutionContext(ctx);
      return { res, m: current };
    };
    await mcall('/api/admin/candidate-mail/template', { method: 'PUT', headers: { Cookie: admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'invite', subject: 'Your test', body: 'Hi {name}, Friday 10:00: {link}' }) });
    const g = await mcall('/api/admin/candidate-mail', { headers: { Cookie: admin } });
    record('admin: email card (counts)', g.m);
    let left = 1, calls = 0;
    while (left > 0 && calls < 10) {
      const r = await mcall('/api/admin/candidate-mail/send', post(admin, { kind: 'invite' }));
      record('admin: send emails (one call)', r.m);
      left = (await r.res.json<any>()).remaining; calls++;
    }
    expect(left).toBe(0);
    expect(calls).toBeGreaterThan(1);
  });

  it('the daily retention purge uses a fixed number of queries for any cohort size', async () => {
    await env.DB.prepare("UPDATE candidates SET created_at = datetime('now', '-30 days')").run();
    current = fresh();
    const ctx = createExecutionContext();
    await worker.scheduled!({} as ScheduledController, supportEnv, ctx);
    await waitOnExecutionContext(ctx);
    record('cron: retention purge (all expired)', current);
    const left = await env.DB.prepare('SELECT (SELECT COUNT(*) FROM candidates) + (SELECT COUNT(*) FROM part1_answers) + (SELECT COUNT(*) FROM attempts) AS n').first<any>();
    expect(left.n).toBe(0);
  });

  it('prints the measured cost', () => {
    const rows = Object.entries(measured).map(([k, m]) => `${k.padEnd(42)} ${String(m.statements).padStart(3)} queries ${String(m.roundTrips).padStart(3)} trips ${String(m.rowsRead).padStart(6)} rows read ${String(m.rowsWritten).padStart(5)} written ${String(m.fetches).padStart(3)} fetches`);
    console.log('\nSUPPORT PER-REQUEST COST (worst seen, cohort of ' + N + ')\n' + rows.join('\n'));
    expect(Object.keys(measured).length).toBeGreaterThan(15);
  });
});
