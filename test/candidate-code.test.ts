import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, adminCookie, panelCookie, applySql, seedQuestions } from './helpers';
import { maskEmail } from '../src/lib/candidate-code';

/** The optional email code at candidate sign-in (src/lib/candidate-code.ts). */
const docsMigrations = import.meta.glob('../migrations-docs/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const W = () => env.DB_WRITERS as D1Database;
const MAILENV = { ...env, EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'Talo <talo@test.local>', EMAIL_API_KEY: 'k' } as any;

async function call(path: string, init: RequestInit = {}, e: any = MAILENV): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://talo.test' + path, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const jpost = (body: unknown, cookie = ''): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const put = (body: unknown, cookie: string): RequestInit => ({ method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
const login = (body: unknown, prefix = '', e: any = MAILENV) => call(`/api${prefix}/candidate/login`, jpost(body), e);

let mails: { to: string; text: string; subject: string }[] = [];
let failSend = false;
const lastCode = (to: string) => /\b(\d{6})\b/.exec([...mails].reverse().find((m) => m.to === to)!.text)![1];

async function seed(db: D1Database, id: string, email: string, name: string) {
  await db.prepare("INSERT INTO candidates (id, email, name, resume_r2_key, resume_filename, status) VALUES (?, ?, ?, ?, 'r.pdf', 'part2_ready')")
    .bind(id, email, name, `resumes/${id}.pdf`).run();
}

describe('Code at candidate sign-in', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate();
    await seedQuestions();
    mails = []; failSend = false;
    fetchMock.activate();
    fetchMock.disableNetConnect();
    fetchMock.get('https://api.resend.com').intercept({ path: '/emails', method: 'POST' })
      .reply((o: any) => {
        if (failSend) return { statusCode: 500, data: '{"message":"down"}' };
        const b = JSON.parse(String(o.body));
        mails.push({ to: b.to[0], text: b.text, subject: b.subject });
        return { statusCode: 200, data: '{}' };
      }).persist();
    mgr = await adminCookie();
    await seed(env.DB, 'c1', 'asha.kumar@x.com', 'Asha Kumar');
  });

  async function turnOn(e: any = MAILENV, cookie = mgr) {
    return call('/api/admin/candidate-mail/signin-code', put({ on: true }, cookie), e);
  }

  it('is off by default: the email alone signs in', async () => {
    const r = await login({ email: 'asha.kumar@x.com' });
    expect(r.status).toBe(200);
    expect(r.headers.get('Set-Cookie')).toContain('=');
  });

  it('when on: emails a code, signs in only with it, and the code works once', async () => {
    expect((await turnOn()).status).toBe(200);
    const first = await login({ email: 'asha.kumar@x.com' });
    expect(first.status).toBe(202);
    expect(first.headers.get('Set-Cookie')).toBeNull();
    const body = await first.json<any>();
    expect(body).toEqual({ codeRequired: true, sentTo: 'as••••••••@x.com' });
    expect(mails).toHaveLength(1);
    const code = lastCode('asha.kumar@x.com');
    expect(mails[0].subject).toBe(`${code} is your Hevo assessment code`);
    expect(mails[0].text).toContain('Hi Asha,');
    const wrong = await login({ email: 'asha.kumar@x.com', code: code === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(401);
    expect((await wrong.json<any>()).codeRequired).toBe(true);
    const ok = await login({ email: 'asha.kumar@x.com', code: ` ${code.slice(0, 3)} ${code.slice(3)} ` });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Set-Cookie')).toContain('=');
    // Used up.
    const again = await login({ email: 'asha.kumar@x.com', code });
    expect(again.status).toBe(401);
    expect((await again.json<any>()).expired).toBe(true);
    // Only a hash is stored.
    const row = await env.DB.prepare('SELECT code_hash FROM candidate_codes').first<any>();
    expect(row.code_hash).not.toContain(code);
  });

  it('5 wrong tries end a code; 3 codes per 15 minutes', async () => {
    await turnOn();
    await login({ email: 'asha.kumar@x.com' });
    const code = lastCode('asha.kumar@x.com');
    const bad = code === '123456' ? '654321' : '123456';
    for (let i = 0; i < 5; i++) expect((await login({ email: 'asha.kumar@x.com', code: bad })).status).toBe(401);
    expect((await (await login({ email: 'asha.kumar@x.com', code })).json<any>()).expired).toBe(true);
    expect((await login({ email: 'asha.kumar@x.com' })).status).toBe(202); // 2nd code
    expect((await login({ email: 'asha.kumar@x.com' })).status).toBe(202); // 3rd code
    const fourth = await login({ email: 'asha.kumar@x.com' });
    expect(fourth.status).toBe(429);
    expect(mails).toHaveLength(3);
    // The latest code still works.
    expect((await login({ email: 'asha.kumar@x.com', code: lastCode('asha.kumar@x.com') })).status).toBe(200);
  });

  it('says so when the email could not be sent, and blocked sign-ins send no code', async () => {
    await turnOn();
    failSend = true;
    const r = await login({ email: 'asha.kumar@x.com' });
    expect(r.status).toBe(502);
    // Not on the list: refused as before, no code.
    expect((await login({ email: 'nobody@x.com' })).status).toBe(403);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM candidate_codes WHERE candidate_id <> 'c1'").first('n')).toBe(0);
  });

  it('needs an email provider to switch on, and a provider to keep working; managers only', async () => {
    expect((await turnOn(env)).status).toBe(409);
    const panel = await panelCookie();
    expect((await turnOn(MAILENV, panel)).status).toBe(403);
    await turnOn();
    // The provider is removed later: sign-in falls back to email only rather than locking everyone out.
    expect((await login({ email: 'asha.kumar@x.com' }, '', env)).status).toBe(200);
    const s = await (await call('/api/admin/candidate-mail', { headers: { Cookie: mgr } })).json<any>();
    expect(s.signinCode).toBe(true);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'candidate_signin_code'").first('n')).toBe(1);
  });

  it('works the same on the Writers page, with its own setting', async () => {
    for (const k of Object.keys(docsMigrations).sort()) await applySql(docsMigrations[k], W());
    await seed(W(), 'w1', 'wren@x.com', 'Wren Iyer');
    // Support's switch doesn't touch Writers.
    await turnOn();
    expect((await login({ email: 'wren@x.com' }, '/writers')).status).toBe(200);
    await call('/api/admin/team', jpost({ team: 'writers' }, mgr));
    await turnOn();
    expect((await login({ email: 'wren@x.com' }, '/writers')).status).toBe(202);
    expect((await login({ email: 'wren@x.com', code: lastCode('wren@x.com') }, '/writers')).status).toBe(200);
  });

  it('masks emails for the page', () => {
    expect(maskEmail('ab@x.com')).toBe('ab•@x.com');
    expect(maskEmail('averyveryverylongname@college.edu')).toBe('av••••••••@college.edu');
  });
});
