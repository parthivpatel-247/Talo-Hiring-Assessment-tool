import type { Env } from '../types';

/**
 * Transactional email for staff sign-in: invites and one-time sign-in codes.
 *
 * Works with Resend, SendGrid or Gmail, chosen by EMAIL_PROVIDER ("resend" | "sendgrid" |
 * "gmail"), with EMAIL_FROM (e.g. "Talo by Hevo <talo@hevodata.com>") and the
 * EMAIL_API_KEY secret.
 *  - Resend / SendGrid: EMAIL_API_KEY is the provider's API key; the sender's domain is
 *    verified with the provider.
 *  - Gmail (Google Workspace): mail is sent through the Gmail API as the EMAIL_FROM
 *    address (a real Workspace mailbox), so it comes from Hevo's own Google account.
 *    EMAIL_API_KEY is JSON, one of:
 *      {"client_id","client_secret","refresh_token"}  an OAuth refresh token for that one
 *        mailbox, scope gmail.send (recommended: it can send only as that mailbox);
 *      a service account's JSON key with domain-wide delegation for gmail.send (it can
 *        send as anyone in the domain, so guard it more carefully).
 *    See docs/GO-LIVE.md, "Email". With no provider
 * set, email is simply off: invites are shared with Copy link, and the email-code
 * sign-in is not offered.
 *
 * Every send carries an idempotency key, so a retried request never sends the same
 * invite or code twice (Resend honours it; SendGrid ignores it harmlessly).
 */

export function emailConfigured(env: Env): boolean {
  const p = (env.EMAIL_PROVIDER || '').trim().toLowerCase();
  return (p === 'resend' || p === 'sendgrid' || p === 'gmail') && !!env.EMAIL_API_KEY && !!(env.EMAIL_FROM || '').trim();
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
    if (provider === 'gmail') return await sendWithGmail(env, from, msg);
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

/* ---------- Gmail (service account with domain-wide delegation) ---------- */
const b64url = (bytes: Uint8Array) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const b64urlText = (s: string) => b64url(new TextEncoder().encode(s));
const gmailTokens = new Map<string, { token: string; exp: number }>();

/** An access token for sending as `sender`, from the service account key (cached about an hour). */
export async function gmailToken(keyJson: string, sender: string): Promise<string> {
  const key = JSON.parse(keyJson) as { client_email?: string; private_key?: string; token_uri?: string; client_id?: string; client_secret?: string; refresh_token?: string };
  const refresh = !!(key.client_id && key.client_secret && key.refresh_token);
  if (!refresh && (!key.client_email || !key.private_key)) throw new Error('EMAIL_API_KEY is neither a Gmail refresh token nor a service account JSON key');
  const cacheKey = refresh ? `rt|${key.client_id}|${sender}` : `${key.client_email}|${sender}`;
  const hit = gmailTokens.get(cacheKey);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  if (refresh) {
    // One mailbox's own consent (scope gmail.send): no domain-wide power.
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: key.client_id!, client_secret: key.client_secret!, refresh_token: key.refresh_token! }).toString(),
    });
    const data = await res.json<{ access_token?: string; expires_in?: number; error?: string }>().catch(() => ({} as { access_token?: string; expires_in?: number; error?: string }));
    if (!res.ok || !data.access_token) throw new Error(`Google sign-in for Gmail failed (${res.status}${data.error ? `: ${data.error}` : ''})`);
    gmailTokens.set(cacheKey, { token: data.access_token, exp: Date.now() + Math.min(3600, Number(data.expires_in) || 3600) * 1000 });
    return data.access_token;
  }
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = key.token_uri && /^https:\/\/oauth2\.googleapis\.com\//.test(key.token_uri) ? key.token_uri : 'https://oauth2.googleapis.com/token';
  const head = b64urlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64urlText(JSON.stringify({ iss: key.client_email, sub: sender, scope: 'https://www.googleapis.com/auth/gmail.send', aud: tokenUri, iat: now, exp: now + 3600 }));
  const der = Uint8Array.from(atob(String(key.private_key).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  const pk = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pk, new TextEncoder().encode(`${head}.${claims}`)));
  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${b64url(sig)}` }).toString(),
  });
  const data = await res.json<{ access_token?: string; expires_in?: number; error?: string; error_description?: string }>().catch(() => ({} as { access_token?: string; expires_in?: number; error?: string; error_description?: string }));
  if (!res.ok || !data.access_token) throw new Error(`Google sign-in for Gmail failed (${res.status}${data.error ? `: ${data.error}` : ''})`);
  gmailTokens.set(cacheKey, { token: data.access_token, exp: Date.now() + Math.min(3600, Number(data.expires_in) || 3600) * 1000 });
  return data.access_token;
}

/** The message as MIME (text and HTML parts, UTF-8), base64url-encoded for the Gmail API. */
export function gmailRaw(from: string, msg: OutgoingEmail): string {
  const clean = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
  const word = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(s)))}?=`);
  const boundary = `talo-${crypto.randomUUID()}`;
  const part = (type: string, body: string) => `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(body)}\r\n`;
  const b64 = (s: string) => { const bytes = new TextEncoder().encode(s); let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return (btoa(bin).match(/.{1,76}/g) || []).join('\r\n'); };
  const f = parseFrom(from);
  const mime = [
    `From: ${f.name ? `${word(clean(f.name))} <${clean(f.email)}>` : clean(f.email)}`,
    `To: ${clean(msg.to)}`,
    `Subject: ${word(clean(msg.subject))}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    part('text/plain', msg.text) + part('text/html', msg.html) + `--${boundary}--`,
  ].join('\r\n');
  return b64urlText(mime);
}

async function sendWithGmail(env: Env, from: string, msg: OutgoingEmail): Promise<boolean> {
  const sender = parseFrom(from).email;
  const token = await gmailToken(String(env.EMAIL_API_KEY), sender);
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: gmailRaw(from, msg) }),
  });
  if (!res.ok) {
    console.error('Email send failed (gmail)', res.status, (await res.text().catch(() => '')).slice(0, 300));
    return false;
  }
  return true;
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
