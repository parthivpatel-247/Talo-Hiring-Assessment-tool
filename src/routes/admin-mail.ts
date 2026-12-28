import type { Env } from '../types';
import { json } from '../lib/auth';
import { isDocs } from '../lib/team';
import { emailConfigured, htmlEscape, sendEmail } from '../lib/email';
import { MANAGER_ONLY_MESSAGE } from '../lib/roles';
import { newId, ensureOnce } from '../lib/db';
import { codeSettingOn, setCodeSetting } from '../lib/candidate-code';
import { ensurePipeline } from '../lib/pipeline';

/**
 * Emails to campus candidates (both teams), sent by a manager from Overview:
 *   invite     students who haven't started yet: the link and what to expect
 *   reminder   students who still haven't started
 *   shortlisted / rejected   the result, once a decision is made
 *   interview / offer / not_selected   after Shortlist, by hiring stage (lib/pipeline.ts).
 *     {when} and {where} in their text are filled per candidate: those are sent from the
 *     candidate's page (send-one), where a manager types them; the rest go in bulk too.
 *
 * Each kind goes to a student at most once (candidate_mail, one row per student and
 * kind), so pressing Send twice, or two managers at once, never sends it twice. A
 * failed send can be retried after 10 minutes. Sending goes in small batches (one
 * request each), inside the Workers Free plan's 50 subrequests; the page repeats the
 * call until nobody is left. Uses the same email provider as staff sign-in
 * (EMAIL_PROVIDER, EMAIL_FROM, EMAIL_API_KEY); with none set, nothing is sent.
 */

export const MAIL_KINDS = ['invite', 'reminder', 'shortlisted', 'rejected', 'interview', 'offer', 'not_selected'] as const;
/** Kinds a manager can send to one candidate from their page (each at most once, unless sent again on purpose). */
export const ONE_KINDS = ['interview', 'offer', 'not_selected'] as const;
const DETAIL_MAX = 300;
export type MailKind = (typeof MAIL_KINDS)[number];
const isKind = (k: unknown): k is MailKind => typeof k === 'string' && (MAIL_KINDS as readonly string[]).includes(k);

/** Students per send call: one email each is one subrequest (Free plan: 50 a request). */
export const MAIL_BATCH = 15;
const RETRY_AFTER_MS = 10 * 60 * 1000;
const SUBJECT_MAX = 200;
const BODY_MAX = 5000;

/** Who each kind goes to (candidates.status, and the hiring stage after Shortlist), besides "not sent yet". */
const STATUS_FOR: Record<MailKind, string> = { invite: 'part2_ready', reminder: 'part2_ready', shortlisted: 'shortlisted', rejected: 'rejected', interview: 'shortlisted', offer: 'shortlisted', not_selected: 'shortlisted' };
const STAGE_FOR: Partial<Record<MailKind, string>> = { interview: 'interview', offer: 'offer', not_selected: 'not_selected' };
/** Text that needs a value typed per candidate. */
const PER_CANDIDATE = /\{(when|where)\}/;

const DEFAULTS: Record<MailKind, { subject: string; body: string }> = {
  invite: {
    subject: 'Your Hevo assessment',
    body: `Hi {name},

Thank you for applying to Hevo Data. The next step is a short online assessment.

When: [date and time]
Link: {link}

Sign in with this email address ({email}); there is no password. Use a laptop with an up-to-date browser and a steady internet connection. The test runs in full screen: leaving it, or refreshing the page, ends your test. If your internet drops, the timer pauses and carries on when you are back.

Good luck!
The Hevo hiring team`,
  },
  reminder: {
    subject: 'Reminder: your Hevo assessment',
    body: `Hi {name},

A reminder that your Hevo assessment is open: {link}

Sign in with {email}. Please start when the invigilator asks you to.

The Hevo hiring team`,
  },
  shortlisted: {
    subject: 'Your Hevo assessment: next steps',
    body: `Hi {name},

Thank you for taking the Hevo assessment. We're happy to tell you that you've been shortlisted for the next round. We'll be in touch soon with the details.

The Hevo hiring team`,
  },
  interview: {
    subject: 'Your Hevo interview',
    body: `Hi {name},

Congratulations on clearing the Hevo assessment. We'd like to invite you to an interview.

When: {when}
Where: {where}

Please reply to this email if the time doesn't work for you.

The Hevo hiring team`,
  },
  offer: {
    subject: 'Your offer from Hevo Data',
    body: `Hi {name},

We're delighted to offer you a role at Hevo Data. Our team will share the offer letter and the next steps with you shortly.

Congratulations, and welcome!
The Hevo hiring team`,
  },
  not_selected: {
    subject: 'Your Hevo interview',
    body: `Hi {name},

Thank you for your time in the interviews with Hevo Data. After careful thought, we won't be taking your application further this time.

We wish you the very best.
The Hevo hiring team`,
  },
  rejected: {
    subject: 'Your Hevo assessment',
    body: `Hi {name},

Thank you for taking the Hevo assessment and for your interest in Hevo Data. After careful review, we won't be taking your application further this time.

We wish you the very best.
The Hevo hiring team`,
  },
};

/** The table, once per database (each team has its own) and Worker instance. */
export async function ensureMailSchema(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'candidate_mail', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS candidate_mail (
           candidate_id TEXT NOT NULL,
           kind TEXT NOT NULL,
           state TEXT NOT NULL,           -- sending | sent | failed
           token TEXT,
           at INTEGER NOT NULL,           -- ms: when it was claimed, sent or failed
           sent_by TEXT,
           PRIMARY KEY (candidate_id, kind))`
      ),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
    ]);
  });
}

type Template = { subject: string; body: string };
async function templates(env: Env): Promise<Record<MailKind, Template>> {
  const keys = MAIL_KINDS.map((k) => `'mail_${k}'`).join(',');
  const rows = (await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN (${keys})`).all<{ key: string; value: string }>()).results ?? [];
  const out = { ...DEFAULTS };
  for (const r of rows) {
    const kind = r.key.slice(5);
    if (!isKind(kind)) continue;
    try {
      const t = JSON.parse(r.value);
      if (typeof t.subject === 'string' && typeof t.body === 'string') out[kind] = { subject: t.subject, body: t.body };
    } catch { /* a broken row falls back to the default */ }
  }
  return out;
}

/** Students this kind would go to now (not sent, not being sent, not failed in the last 10 minutes). */
function eligibleSql(limit: boolean, kind?: MailKind): string {
  const stage = kind && STAGE_FOR[kind] ? ` AND c.stage = '${STAGE_FOR[kind]}'` : '';
  return `SELECT c.id, c.name, c.email, c.college FROM candidates c
          LEFT JOIN candidate_mail m ON m.candidate_id = c.id AND m.kind = ?1
          WHERE c.status = ?2${stage} AND c.email LIKE '%@%' AND c.email NOT LIKE 'pending+%'
            AND (m.candidate_id IS NULL OR (m.state <> 'sent' AND m.at < ?3))
          ORDER BY c.created_at, c.id${limit ? ' LIMIT ?4' : ''}`;
}

type Recipient = { id: string; name: string | null; email: string; college: string | null };

export function render(t: Template, r: Recipient, link: string, details: { when?: string; where?: string } = {}): { subject: string; text: string; html: string } {
  const first = ((r.name || '').trim().split(/\s+/)[0] || 'there').slice(0, 60);
  const fill = (s: string) => s
    .replace(/\{when\}/g, details.when ?? '{when}')
    .replace(/\{where\}/g, details.where ?? '{where}')
    .replace(/\{name\}/g, first)
    .replace(/\{fullname\}/g, (r.name || '').trim() || first)
    .replace(/\{email\}/g, r.email)
    .replace(/\{college\}/g, r.college || '')
    .replace(/\{link\}/g, link);
  const subject = fill(t.subject).replace(/[\r\n]+/g, ' ').slice(0, SUBJECT_MAX);
  const text = fill(t.body);
  // The HTML part: the text, escaped, with the link clickable and line breaks kept.
  // Every https link is clickable (the test link, a meeting link typed for {where}).
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#111a2e">'
    + htmlEscape(text).replace(/https:\/\/[^\s<>"']+/g, (u) => `<a href="${u}">${u}</a>`).replace(/\r?\n/g, '<br>')
    + '</div>';
  return { subject, text, html };
}

function candidateLink(request: Request, env: Env): string {
  return new URL(request.url).origin + (isDocs(env) ? '/writers/' : '/test/');
}

export async function handleCandidateMailRoute(
  request: Request,
  env: Env, // the team's env (its own database)
  path: string,
  role: string,
  who: string,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>,
): Promise<Response | null> {
  if (!path.startsWith('/api/admin/candidate-mail')) return null;
  if (role !== 'manager') return json({ error: MANAGER_ONLY_MESSAGE }, { status: 403 });
  await ensureMailSchema(env);
  await ensurePipeline(env); // stage kinds read candidates.stage
  const now = Date.now();
  const cutoff = now - RETRY_AFTER_MS;
  const link = candidateLink(request, env);

  // What the card shows: whether email is set up, the templates and how many each would reach.
  if (path === '/api/admin/candidate-mail' && request.method === 'GET') {
    const tpl = await templates(env);
    const counts = (await env.DB.batch(MAIL_KINDS.map((k) =>
      env.DB.prepare(`SELECT COUNT(*) AS n FROM (${eligibleSql(false, k)})`).bind(k, STATUS_FOR[k], cutoff)
    ))).map((r) => Number((r.results?.[0] as { n?: number } | undefined)?.n) || 0);
    const sent = (await env.DB.prepare("SELECT kind, COUNT(*) AS n FROM candidate_mail WHERE state = 'sent' GROUP BY kind").all<{ kind: string; n: number }>()).results ?? [];
    return json({
      configured: emailConfigured(env),
      signinCode: await codeSettingOn(env),
      link,
      kinds: MAIL_KINDS.map((k, i) => ({ kind: k, ...tpl[k], isDefault: tpl[k] === DEFAULTS[k], waiting: counts[i], sent: Number(sent.find((s) => s.kind === k)?.n) || 0 })),
    });
  }

  // Email code at sign-in: on or off for this team (src/lib/candidate-code.ts).
  if (path === '/api/admin/candidate-mail/signin-code' && request.method === 'PUT') {
    const b = await request.json<{ on?: unknown }>().catch(() => ({} as Record<string, unknown>));
    if (typeof b.on !== 'boolean') return json({ error: 'Say whether to turn the code on or off.' }, { status: 400 });
    if (b.on && !emailConfigured(env)) return json({ error: "Email isn't set up for Talo yet, so students couldn't get their codes. Set up an email provider first (README, \"Emails to candidates\")." }, { status: 409 });
    await setCodeSetting(env, b.on);
    await audit(env, 'candidate_signin_code', null, b.on ? 'Students now need a code sent to their email to sign in' : 'Students sign in with their email only');
    return json({ ok: true, on: b.on });
  }

  // Save a kind's subject and text (empty both: back to the default).
  if (path === '/api/admin/candidate-mail/template' && request.method === 'PUT') {
    const b = await request.json<{ kind?: unknown; subject?: unknown; body?: unknown }>().catch(() => ({} as Record<string, unknown>));
    if (!isKind(b.kind)) return json({ error: 'Choose which email.' }, { status: 400 });
    const subject = typeof b.subject === 'string' ? b.subject.trim() : '';
    const body = typeof b.body === 'string' ? b.body.replace(/\r\n/g, '\n').trim() : '';
    if (!subject && !body) {
      await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind('mail_' + b.kind).run();
      await audit(env, 'candidate_mail_template', null, `${b.kind}: back to the default`);
      return json({ ok: true, reset: true });
    }
    if (!subject || subject.length > SUBJECT_MAX) return json({ error: `The subject must be 1 to ${SUBJECT_MAX} characters.` }, { status: 400 });
    if (!body || body.length > BODY_MAX) return json({ error: `The message must be 1 to ${BODY_MAX.toLocaleString('en')} characters.` }, { status: 400 });
    await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind('mail_' + b.kind, JSON.stringify({ subject, body })).run();
    await audit(env, 'candidate_mail_template', null, `${b.kind}: ${subject}`);
    return json({ ok: true });
  }

  // The email the first waiting student would get, as they'd see it.
  if (path === '/api/admin/candidate-mail/preview' && request.method === 'POST') {
    const b = await request.json<{ kind?: unknown }>().catch(() => ({} as Record<string, unknown>));
    if (!isKind(b.kind)) return json({ error: 'Choose which email.' }, { status: 400 });
    const tpl = (await templates(env))[b.kind];
    const first = await env.DB.prepare(eligibleSql(true, b.kind)).bind(b.kind, STATUS_FOR[b.kind], cutoff, 1).first<Recipient>();
    const sample: Recipient = first ?? { id: '', name: 'Asha Kumar', email: 'asha@example.com', college: '' };
    const r = render(tpl, sample, link);
    return json({ to: sample.email, example: !first, subject: r.subject, text: r.text });
  }

  // Send the next batch. The page calls this until remaining is 0.
  if (path === '/api/admin/candidate-mail/send' && request.method === 'POST') {
    const b = await request.json<{ kind?: unknown }>().catch(() => ({} as Record<string, unknown>));
    if (!isKind(b.kind)) return json({ error: 'Choose which email.' }, { status: 400 });
    if (!emailConfigured(env)) return json({ error: "Email isn't set up for Talo yet: set EMAIL_PROVIDER, EMAIL_FROM and EMAIL_API_KEY (README, \"Emails to candidates\")." }, { status: 409 });
    const kind = b.kind;
    const tpl = (await templates(env))[kind];
    // The default invite has a gap for the date and time: never send it unfilled.
    const gap = /\[(date and time|date|time)\]/i.exec(tpl.subject + '\n' + tpl.body);
    if (gap) return json({ error: `Fill in "${gap[0]}" in the text first, then save and send.` }, { status: 409 });
    const per = PER_CANDIDATE.exec(tpl.subject + '\n' + tpl.body);
    if (per) return json({ error: `This email has ${per[0]}, which is different for each candidate: send it from each candidate's page, where you type it.` }, { status: 409 });
    const picked = (await env.DB.prepare(eligibleSql(true, kind)).bind(kind, STATUS_FOR[kind], cutoff, MAIL_BATCH).all<Recipient>()).results ?? [];
    let sent = 0, failed = 0;
    if (picked.length) {
      // Claim them first, so a second Send (or a second manager) can't email the same
      // students: a new row, or a failed / stuck one older than 10 minutes.
      const token = newId('mail');
      const ids = JSON.stringify(picked.map((p) => p.id));
      await env.DB.batch([
        env.DB.prepare(`INSERT OR IGNORE INTO candidate_mail (candidate_id, kind, state, token, at, sent_by)
                        SELECT value, ?, 'sending', ?, ?, ? FROM json_each(?)`).bind(kind, token, now, who, ids),
        env.DB.prepare(`UPDATE candidate_mail SET state = 'sending', token = ?, at = ?, sent_by = ?
                        WHERE kind = ? AND candidate_id IN (SELECT value FROM json_each(?)) AND state <> 'sent' AND at < ?`).bind(token, now, who, kind, ids, cutoff),
      ]);
      const mine = new Set(((await env.DB.prepare('SELECT candidate_id FROM candidate_mail WHERE token = ?').bind(token).all<{ candidate_id: string }>()).results ?? []).map((r) => r.candidate_id));
      const ok: string[] = [], bad: string[] = [];
      await Promise.all(picked.filter((p) => mine.has(p.id)).map(async (p) => {
        const m = render(tpl, p, link);
        const good = await sendEmail(env, { to: p.email, ...m, idempotencyKey: `talo-candidate-mail/${p.id}/${kind}` });
        (good ? ok : bad).push(p.id);
      }));
      sent = ok.length; failed = bad.length;
      const done = Date.now();
      await env.DB.batch([
        env.DB.prepare("UPDATE candidate_mail SET state = 'sent', at = ? WHERE token = ? AND candidate_id IN (SELECT value FROM json_each(?))").bind(done, token, JSON.stringify(ok)),
        env.DB.prepare("UPDATE candidate_mail SET state = 'failed', at = ? WHERE token = ? AND candidate_id IN (SELECT value FROM json_each(?))").bind(done, token, JSON.stringify(bad)),
      ]);
      await audit(env, 'candidate_mail_' + kind, null, `${sent} sent${failed ? `, ${failed} failed (retry after 10 minutes)` : ''}`);
    }
    const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM (${eligibleSql(false, kind)})`).bind(kind, STATUS_FOR[kind], Date.now() - RETRY_AFTER_MS).first<{ n: number }>();
    return json({ sent, failed, remaining: Number(left?.n) || 0 });
  }

  // One candidate (their page): which stage emails went, and send one with {when}/{where} filled.
  const oneMatch = path.match(/^\/api\/admin\/candidate-mail\/one\/([^/]+)(\/preview|\/send)?$/);
  if (oneMatch) {
    const id = oneMatch[1];
    const c = await env.DB.prepare('SELECT id, name, email, college, status, stage FROM candidates WHERE id = ?').bind(id).first<Recipient & { status: string; stage: string | null }>();
    if (!c) return json({ error: 'Not found' }, { status: 404 });
    if (!oneMatch[2] && request.method === 'GET') {
      const rows = (await env.DB.prepare('SELECT kind, state, at, sent_by FROM candidate_mail WHERE candidate_id = ?').bind(id).all()).results ?? [];
      const tpl = await templates(env);
      return json({ configured: emailConfigured(env), stage: c.status === 'shortlisted' ? c.stage : null, mail: rows,
        kinds: ONE_KINDS.map((k) => ({ kind: k, needs: [...new Set([...(tpl[k].subject + tpl[k].body).matchAll(/\{(when|where)\}/g)].map((m) => m[1]))] })) });
    }
    if (!oneMatch[2] || request.method !== 'POST') return json({ error: 'Not found' }, { status: 404 });
    const b = await request.json<{ kind?: unknown; when?: unknown; where?: unknown; again?: unknown }>().catch(() => ({} as Record<string, unknown>));
    if (!(ONE_KINDS as readonly string[]).includes(String(b.kind))) return json({ error: 'Choose Interview, Offer or Not selected.' }, { status: 400 });
    const kind = b.kind as MailKind;
    if (c.status !== 'shortlisted' || c.stage !== STAGE_FOR[kind]) return json({ error: `Move the candidate to the ${kind === 'not_selected' ? 'Not selected' : kind === 'offer' ? 'Offer' : 'Interview'} stage first.` }, { status: 409 });
    if (!/@/.test(c.email) || c.email.startsWith('pending+')) return json({ error: 'This candidate has no email yet.' }, { status: 409 });
    const tpl = (await templates(env))[kind];
    const details: { when?: string; where?: string } = {};
    for (const f of ['when', 'where'] as const) {
      if (!new RegExp(`\\{${f}\\}`).test(tpl.subject + tpl.body)) continue;
      const v = typeof b[f] === 'string' ? (b[f] as string).replace(/[\r\n]+/g, ' ').trim() : '';
      if (!v || v.length > DETAIL_MAX) return json({ error: `Type the ${f === 'when' ? 'date and time' : 'place or meeting link'} (up to ${DETAIL_MAX} characters).` }, { status: 400 });
      details[f] = v;
    }
    const m = render(tpl, c, link, details);
    if (oneMatch[2] === '/preview') return json({ to: c.email, subject: m.subject, text: m.text });
    if (!emailConfigured(env)) return json({ error: "Email isn't set up for Talo yet: set EMAIL_PROVIDER, EMAIL_FROM and EMAIL_API_KEY (README, \"Emails to candidates\")." }, { status: 409 });
    // Once per candidate and kind, unless the manager sends it again on purpose (a new time).
    const token = newId('mail');
    const claim = await env.DB.prepare(
      `INSERT INTO candidate_mail (candidate_id, kind, state, token, at, sent_by) VALUES (?, ?, 'sending', ?, ?, ?)
       ON CONFLICT(candidate_id, kind) DO UPDATE SET state = 'sending', token = excluded.token, at = excluded.at, sent_by = excluded.sent_by
       WHERE (candidate_mail.state <> 'sending' OR candidate_mail.at < ?)`
      + (b.again === true ? '' : " AND candidate_mail.state <> 'sent'")
    ).bind(id, kind, token, now, who, cutoff).run();
    if (!claim.meta?.changes) return json({ error: 'This email was already sent to this candidate (or is being sent). To send it again, for example with a new time, choose Send again.' }, { status: 409 });
    const good = await sendEmail(env, { to: c.email, ...m, idempotencyKey: `talo-candidate-mail/${id}/${kind}/${token}` });
    await env.DB.prepare('UPDATE candidate_mail SET state = ?, at = ? WHERE candidate_id = ? AND kind = ? AND token = ?').bind(good ? 'sent' : 'failed', Date.now(), id, kind, token).run();
    await audit(env, 'candidate_mail_' + kind, id, good ? `sent${b.again === true ? ' again' : ''}${details.when ? ` · ${details.when}` : ''}` : 'failed');
    if (!good) return json({ error: 'The email provider refused it. Try again in a few minutes.' }, { status: 502 });
    return json({ ok: true });
  }

  return json({ error: 'Not found' }, { status: 404 });
}
