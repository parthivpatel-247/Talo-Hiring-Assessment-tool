import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, adminCookie, panelCookie, applySql } from './helpers';
import { render, MAIL_BATCH } from '../src/routes/admin-mail';

/** Emails to campus candidates (src/routes/admin-mail.ts). */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const W = () => env.DB_WRITERS as D1Database;
const MAILENV = { ...env, EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Talo <talo@test.local>', EMAIL_API_KEY: 'k' } as any;

async function call(path: string, init: RequestInit = {}, e: any = MAILENV): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://talo.test' + path, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const send = (method: string, body: unknown, cookie: string): RequestInit => ({ method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
const get = (cookie: string): RequestInit => ({ headers: { Cookie: cookie } });

async function seed(db: D1Database, id: string, email: string, name: string, status = 'part2_ready') {
  await db.prepare("INSERT INTO candidates (id, email, name, resume_r2_key, resume_filename, status) VALUES (?, ?, ?, ?, 'r.pdf', ?)")
    .bind(id, email, name, `resumes/${id}.pdf`, status).run();
}

function headerOf(h: unknown, name: string): string {
  if (!h) return '';
  if (typeof (h as Headers).get === 'function') return (h as Headers).get(name) || '';
  const entry = Object.entries(h as Record<string, string>).find(([k]) => k.toLowerCase() === name);
  return entry ? String(entry[1]) : '';
}
let sent: { to: string; subject: string; text: string; html: string; key: string }[] = [];
let failFor = new Set<string>();
function mockResend() {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock.get('https://api.resend.com').intercept({ path: '/emails', method: 'POST' })
    .reply((o: any) => {
      const b = JSON.parse(String(o.body));
      if (failFor.has(b.to[0])) return { statusCode: 500, data: '{"message":"down"}' };
      sent.push({ to: b.to[0], subject: b.subject, text: b.text, html: b.html, key: headerOf(o.headers, 'idempotency-key') });
      return { statusCode: 200, data: '{"id":"x"}' };
    }).persist();
}

/** The default invite text with its date filled in, as a manager would before sending. */
async function fillInvite(cookie: string) {
  const r = await (await call('/api/admin/candidate-mail', get(cookie))).json<any>();
  const inv = r.kinds.find((k: any) => k.kind === 'invite');
  await call('/api/admin/candidate-mail/template', send('PUT', { kind: 'invite', subject: inv.subject, body: inv.body.replace('[date and time]', 'Friday 9 Jan, 10:00') }, cookie));
}

describe('Emails to candidates', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate();
    sent = []; failFor = new Set();
    mockResend();
    mgr = await adminCookie();
    await seed(env.DB, 'a1', 'asha@x.com', 'Asha Kumar');
    if (!expect.getState().currentTestName?.includes('unfilled') && !expect.getState().currentTestName?.includes('default texts')) await fillInvite(mgr);
    await seed(env.DB, 'a2', 'ben@x.com', 'Ben Roy');
    await seed(env.DB, 'a3', 'pending+a3@talo.local', 'No Email Yet');       // email not read yet: never sent
    await seed(env.DB, 'a4', 'cara@x.com', 'Cara Das', 'in_progress');       // already started: no invite
    await seed(env.DB, 'a5', 'dev@x.com', 'Dev Shah', 'shortlisted');
    await seed(env.DB, 'a6', 'eli@x.com', 'Eli Sen', 'rejected');
  });

  it('shows who each email would reach, and the default texts', async () => {
    const r = await (await call('/api/admin/candidate-mail', get(mgr))).json<any>();
    expect(r.configured).toBe(true);
    expect(r.link).toBe('https://talo.test/test/');
    const by = Object.fromEntries(r.kinds.map((k: any) => [k.kind, k]));
    expect(by.invite.waiting).toBe(2);
    expect(by.reminder.waiting).toBe(2);
    expect(by.shortlisted.waiting).toBe(1);
    expect(by.rejected.waiting).toBe(1);
    expect(by.invite.isDefault).toBe(true);
    expect(by.invite.body).toContain('{link}');
    const off = await (await call('/api/admin/candidate-mail', get(mgr), env)).json<any>();
    expect(off.configured).toBe(false);
  });

  it('refuses to send the invite while its date and time gap is unfilled', async () => {
    const r = await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr));
    expect(r.status).toBe(409);
    expect((await r.json<any>()).error).toMatch(/\[date and time\]/);
    expect(sent).toHaveLength(0);
  });

  it('sends each student their own email once, with the link, and logs it', async () => {
    const r = await (await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr))).json<any>();
    expect(r).toEqual({ sent: 2, failed: 0, remaining: 0 });
    expect(sent.map((m) => m.to).sort()).toEqual(['asha@x.com', 'ben@x.com']);
    const asha = sent.find((m) => m.to === 'asha@x.com')!;
    expect(asha.text).toContain('Hi Asha,');
    expect(asha.text).toContain('https://talo.test/test/');
    expect(asha.text).toContain('(asha@x.com)');
    expect(asha.html).toContain('<a href="https://talo.test/test/">https://talo.test/test/</a>');
    expect(asha.key).toBe('talo-candidate-mail/a1/invite');
    // Again: nobody left, nothing sent.
    sent = [];
    expect(await (await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr))).json<any>()).toEqual({ sent: 0, failed: 0, remaining: 0 });
    expect(sent).toHaveLength(0);
    // The reminder is a different email: it still goes.
    expect((await (await call('/api/admin/candidate-mail/send', send('POST', { kind: 'reminder' }, mgr))).json<any>()).sent).toBe(2);
    const log = await env.DB.prepare("SELECT detail FROM admin_audit WHERE action = 'candidate_mail_invite'").first<any>();
    expect(log.detail).toBe('2 sent');
    // Results go to the decided students only.
    sent = [];
    await call('/api/admin/candidate-mail/send', send('POST', { kind: 'shortlisted' }, mgr));
    await call('/api/admin/candidate-mail/send', send('POST', { kind: 'rejected' }, mgr));
    expect(sent.map((m) => m.to).sort()).toEqual(['dev@x.com', 'eli@x.com']);
    expect(sent.find((m) => m.to === 'dev@x.com')!.text).toContain('shortlisted');
  });

  it('a failed send is not retried straight away, and goes again after 10 minutes', async () => {
    failFor.add('ben@x.com');
    const r = await (await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr))).json<any>();
    expect(r).toEqual({ sent: 1, failed: 1, remaining: 0 });
    expect((await env.DB.prepare("SELECT state FROM candidate_mail WHERE candidate_id = 'a2'").first<any>()).state).toBe('failed');
    // Ten minutes later it is waiting again.
    await env.DB.prepare("UPDATE candidate_mail SET at = at - 11 * 60 * 1000 WHERE candidate_id = 'a2'").run();
    failFor.clear(); sent = [];
    const again = await (await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr))).json<any>();
    expect(again).toEqual({ sent: 1, failed: 0, remaining: 0 });
    expect(sent.map((m) => m.to)).toEqual(['ben@x.com']);
  });

  it('two sends at once never email a student twice', async () => {
    const [x, y] = await Promise.all([
      call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr)).then((r) => r.json<any>()),
      call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr)).then((r) => r.json<any>()),
    ]);
    expect(x.sent + y.sent).toBe(2);
    expect(sent.map((m) => m.to).sort()).toEqual(['asha@x.com', 'ben@x.com']);
  });

  it('sends in batches inside the per-request limit', async () => {
    for (let i = 0; i < MAIL_BATCH + 5; i++) await seed(env.DB, `b${i}`, `s${i}@x.com`, `Student ${i}`);
    const first = await (await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr))).json<any>();
    expect(first.sent).toBe(MAIL_BATCH);
    expect(first.remaining).toBe(7); // 2 + 20 - 15
    const second = await (await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr))).json<any>();
    expect(second).toEqual({ sent: 7, failed: 0, remaining: 0 });
  });

  it('templates: save, preview with a real student, back to the default; checked input', async () => {
    const put = (b: unknown) => call('/api/admin/candidate-mail/template', send('PUT', b, mgr));
    expect((await put({ kind: 'invite', subject: 'Test on Friday, {name}', body: 'Hi {fullname} from {college}: {link}' })).status).toBe(200);
    const p = await (await call('/api/admin/candidate-mail/preview', send('POST', { kind: 'invite' }, mgr))).json<any>();
    expect(p.example).toBe(false);
    expect(p.to).toBe('asha@x.com');
    expect(p.subject).toBe('Test on Friday, Asha');
    expect(p.text).toBe('Hi Asha Kumar from : https://talo.test/test/');
    expect(sent).toHaveLength(0); // a preview sends nothing
    expect((await put({ kind: 'invite', subject: '', body: 'x' })).status).toBe(400);
    expect((await put({ kind: 'nope', subject: 's', body: 'b' })).status).toBe(400);
    expect((await put({ kind: 'invite', subject: 's', body: 'b'.repeat(5001) })).status).toBe(400);
    expect((await put({ kind: 'invite', subject: '', body: '' })).status).toBe(200); // reset
    const r = await (await call('/api/admin/candidate-mail', get(mgr))).json<any>();
    expect(r.kinds.find((k: any) => k.kind === 'invite').isDefault).toBe(true);
  });

  it('managers only; nothing is sent without an email provider', async () => {
    const panel = await panelCookie();
    expect((await call('/api/admin/candidate-mail', get(panel))).status).toBe(403);
    expect((await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, panel))).status).toBe(403);
    const off = await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr), env);
    expect(off.status).toBe(409);
    expect((await off.json<any>()).error).toMatch(/EMAIL_PROVIDER/);
    expect(sent).toHaveLength(0);
  });

  it('deleting a candidate and the nightly clean-up remove their email records', async () => {
    await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr));
    expect((await call('/api/admin/candidates/a1', { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM candidate_mail WHERE candidate_id = 'a1'").first('n')).toBe(0);
    await env.DB.prepare("UPDATE candidates SET created_at = datetime('now', '-30 days')").run();
    const ctx = createExecutionContext();
    await worker.scheduled!({} as ScheduledController, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM candidate_mail').first('n')).toBe(0);
  });

  it('the Writers team has its own records and its own link', async () => {
    for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], W());
    await seed(W(), 'w1', 'wren@x.com', 'Wren Iyer');
    expect((await call('/api/admin/team', send('POST', { team: 'writers' }, mgr))).status).toBe(200);
    const r = await (await call('/api/admin/candidate-mail', get(mgr))).json<any>();
    expect(r.link).toBe('https://talo.test/writers/');
    expect(r.kinds.find((k: any) => k.kind === 'invite').waiting).toBe(1);
    await fillInvite(mgr); // each team has its own texts
    await call('/api/admin/candidate-mail/send', send('POST', { kind: 'invite' }, mgr));
    expect(sent.map((m) => m.to)).toEqual(['wren@x.com']);
    expect(sent[0].text).toContain('https://talo.test/writers/');
    expect(await W().prepare('SELECT COUNT(*) AS n FROM candidate_mail').first('n')).toBe(1);
  });
});

describe('render', () => {
  it('fills the fields, escapes the HTML part and keeps the subject on one line', () => {
    const r = render({ subject: 'Hi {name}\nthere', body: 'A <b> & {link}' }, { id: 'x', name: '  ', email: 'e@x.com', college: null }, 'https://t/');
    expect(r.subject).toBe('Hi there there');
    expect(r.text).toBe('A <b> & https://t/');
    expect(r.html).toContain('A &lt;b&gt; &amp; <a href="https://t/">https://t/</a>');
  });
});

describe('Stage emails (Interview, Offer, Not selected)', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate();
    sent = []; failFor = new Set();
    mockResend();
    mgr = await adminCookie();
    await seed(env.DB, 's1', 'sam@x.com', 'Sam Iyer', 'shortlisted');
    await seed(env.DB, 's2', 'tia@x.com', 'Tia Bose', 'shortlisted');
    await call('/api/admin/candidates', get(mgr)); // adds the stage columns
    await env.DB.prepare("UPDATE candidates SET stage = 'interview' WHERE id = 's1'").run();
    await env.DB.prepare("UPDATE candidates SET stage = 'not_selected' WHERE id = 's2'").run();
  });
  const one = (id: string, sub: string, body: unknown, cookie = mgr) => call(`/api/admin/candidate-mail/one/${id}${sub}`, send('POST', body, cookie));

  it('the interview invite is sent from the candidate page with their time and link, once unless sent again', async () => {
    const st = await (await call('/api/admin/candidate-mail/one/s1', get(mgr))).json<any>();
    expect(st.stage).toBe('interview');
    expect(st.kinds.find((k: any) => k.kind === 'interview').needs.sort()).toEqual(['when', 'where']);
    // Bulk can't fill {when}: refused.
    const bulk = await call('/api/admin/candidate-mail/send', send('POST', { kind: 'interview' }, mgr));
    expect(bulk.status).toBe(409);
    expect((await bulk.json<any>()).error).toMatch(/\{when\}/);
    expect((await one('s1', '/send', { kind: 'interview', where: 'https://meet.example.com/abc' })).status).toBe(400); // no time
    expect((await one('s1', '/send', { kind: 'offer', when: 'x' })).status).toBe(409); // not at Offer
    const p = await (await one('s1', '/preview', { kind: 'interview', when: 'Mon 12 Jan, 3 pm', where: 'https://meet.example.com/abc' })).json<any>();
    expect(p.text).toContain('When: Mon 12 Jan, 3 pm');
    expect(sent).toHaveLength(0);
    expect((await one('s1', '/send', { kind: 'interview', when: 'Mon 12 Jan, 3 pm', where: 'https://meet.example.com/abc' })).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('sam@x.com');
    expect(sent[0].html).toContain('<a href="https://meet.example.com/abc">');
    expect((await one('s1', '/send', { kind: 'interview', when: 'Tue', where: 'Room 4' })).status).toBe(409); // once
    expect((await one('s1', '/send', { kind: 'interview', when: 'Tue 13 Jan, 11 am', where: 'Room 4', again: true })).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1].key).not.toBe(sent[0].key); // a new email, not a repeat of the first
    expect((await one('s1', '/send', { kind: 'interview', when: 'x', where: 'y' }, await panelCookie())).status).toBe(403);
  });

  it('Not selected also goes in bulk, to the right stage only', async () => {
    const r = await (await call('/api/admin/candidate-mail', get(mgr))).json<any>();
    const by = Object.fromEntries(r.kinds.map((k: any) => [k.kind, k]));
    expect(by.not_selected.waiting).toBe(1);
    expect(by.interview.waiting).toBe(1);
    expect(by.offer.waiting).toBe(0);
    expect(await (await call('/api/admin/candidate-mail/send', send('POST', { kind: 'not_selected' }, mgr))).json<any>()).toEqual({ sent: 1, failed: 0, remaining: 0 });
    expect(sent.map((m) => m.to)).toEqual(['tia@x.com']);
  });
});
