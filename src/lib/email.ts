import type { Env } from '../types';

/**
 * Transactional email for staff sign-in: invites and one-time sign-in codes.
 *
 * Works with Resend or SendGrid, chosen by EMAIL_PROVIDER ("resend" | "sendgrid"),
 * with EMAIL_FROM (a sender on a domain verified with that provider, e.g.
 * "Talo by Hevo <talo@hevodata.com>") and the EMAIL_API_KEY secret. With no provider
 * set, email is simply off: invites are shared with Copy link, and the email-code
 * sign-in is not offered.
 *
 * Every send carries an idempotency key, so a retried request never sends the same
 * invite or code twice (Resend honours it; SendGrid ignores it harmlessly).
 */

export function emailConfigured(env: Env): boolean {
  const p = (env.EMAIL_PROVIDER || '').trim().toLowerCase();
  return (p === 'resend' || p === 'sendgrid') && !!env.EMAIL_API_KEY && !!(env.EMAIL_FROM || '').trim();
}

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
  idempotencyKey: string;
}

/** Sends one email. Returns true when the provider accepted it. Never throws. */
export async function sendEmail(env: Env, msg: OutgoingEmail): Promise<boolean> {
  if (!emailConfigured(env)) return false;
  const provider = (env.EMAIL_PROVIDER || '').trim().toLowerCase();
  const from = (env.EMAIL_FROM || '').trim();
  try {
    const res = provider === 'resend'
      ? await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.EMAIL_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': msg.idempotencyKey.slice(0, 256) },
          body: JSON.stringify({ from, to: [msg.to], subject: msg.subject, text: msg.text, html: msg.html }),
        })
      : await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.EMAIL_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            personalizations: [{ to: [{ email: msg.to }] }],
            from: parseFrom(from),
            subject: msg.subject,
            content: [{ type: 'text/plain', value: msg.text }, { type: 'text/html', value: msg.html }],
          }),
        });
    if (!res.ok) {
      console.error(`Email send failed (${provider})`, res.status, (await res.text().catch(() => '')).slice(0, 300));
      return false;
    }
    return true;
  } catch (err) {
    console.error(`Email send failed (${provider})`, err);
    return false;
  }
}

/** "Name <a@b.c>" → { name, email } for SendGrid. */
function parseFrom(from: string): { email: string; name?: string } {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(from);
  return m ? { email: m[2], ...(m[1] ? { name: m[1].replace(/^"|"$/g, '') } : {}) } : { email: from };
}

/** Escapes text for the HTML part of an email. */
export function htmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
