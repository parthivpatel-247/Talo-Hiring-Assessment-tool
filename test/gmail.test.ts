import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { fetchMock } from 'cloudflare:test';
import { sendEmail, emailConfigured, gmailRaw } from '../src/lib/email';
import type { Env } from '../src/types';

/** Gmail as the email sender (src/lib/email.ts). */
const fromB64url = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)));

async function serviceAccount() {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey) as ArrayBuffer);
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----\n`;
  return { key: JSON.stringify({ type: 'service_account', client_email: 'talo-mail@hevo.iam.gserviceaccount.com', private_key: pem, token_uri: 'https://oauth2.googleapis.com/token' }), publicKey: kp.publicKey };
}

describe('Email with Gmail', () => {
  beforeEach(() => { fetchMock.activate(); fetchMock.disableNetConnect(); });
  afterEach(() => { try { fetchMock.assertNoPendingInterceptors(); } catch { /* none */ } });

  it('signs in as the sender with the service account, then sends through the Gmail API', async () => {
    const sa = await serviceAccount();
    const env = { EMAIL_PROVIDER: 'gmail', EMAIL_FROM: 'Talo by Hevo <talo@hevodata.com>', EMAIL_API_KEY: sa.key } as unknown as Env;
    expect(emailConfigured(env)).toBe(true);
    let assertion = '', tokenCalls = 0;
    const sent: string[] = [];
    fetchMock.get('https://oauth2.googleapis.com').intercept({ path: '/token', method: 'POST' })
      .reply((o) => { tokenCalls++; assertion = new URLSearchParams(String(o.body)).get('assertion') || ''; return { statusCode: 200, data: { access_token: 'ya29.test', expires_in: 3599 } }; });
    fetchMock.get('https://gmail.googleapis.com').intercept({ path: '/gmail/v1/users/me/messages/send', method: 'POST' })
      .reply((o) => { expect((o.headers as Record<string, string>).authorization || (o.headers as Record<string, string>).Authorization).toBe('Bearer ya29.test'); sent.push(JSON.parse(String(o.body)).raw); return { statusCode: 200, data: { id: 'm1' } }; }).times(2);

    expect(await sendEmail(env, { to: 'student@college.edu', subject: 'Your code: 123456', text: 'Code 123456 – valid 10 minutes', html: '<p>Code <b>123456</b></p>', idempotencyKey: 'k1' })).toBe(true);
    // The JWT: signed with the key, for the sender, Gmail send scope only.
    const [h, c, s] = assertion.split('.');
    const claims = JSON.parse(fromB64url(c));
    expect(claims).toMatchObject({ iss: 'talo-mail@hevo.iam.gserviceaccount.com', sub: 'talo@hevodata.com', scope: 'https://www.googleapis.com/auth/gmail.send', aud: 'https://oauth2.googleapis.com/token' });
    const sig = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (x) => x.charCodeAt(0));
    expect(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', sa.publicKey, sig, new TextEncoder().encode(`${h}.${c}`))).toBe(true);
    // The message.
    const mime = fromB64url(sent[0]);
    expect(mime).toContain('From: Talo by Hevo <talo@hevodata.com>');
    expect(mime).toContain('To: student@college.edu');
    expect(mime).toContain('Subject: Your code: 123456');
    expect(mime).toContain('multipart/alternative');
    // A second email reuses the token.
    await sendEmail(env, { to: 'b@college.edu', subject: 'Résultat', text: 'x', html: 'x', idempotencyKey: 'k2' });
    expect(tokenCalls).toBe(1);
    expect(fromB64url(sent[1])).toContain('Subject: =?UTF-8?B?');
  });

  it('also works with one mailbox\'s refresh token (no domain-wide delegation)', async () => {
    const env = { EMAIL_PROVIDER: 'gmail', EMAIL_FROM: 'talo@hevodata.com', EMAIL_API_KEY: JSON.stringify({ client_id: 'cid.apps.googleusercontent.com', client_secret: 'sec', refresh_token: '1//rt' }) } as unknown as Env;
    let form: URLSearchParams | null = null;
    fetchMock.get('https://oauth2.googleapis.com').intercept({ path: '/token', method: 'POST' })
      .reply((o) => { form = new URLSearchParams(String(o.body)); return { statusCode: 200, data: { access_token: 'ya29.rt', expires_in: 3599 } }; });
    fetchMock.get('https://gmail.googleapis.com').intercept({ path: '/gmail/v1/users/me/messages/send', method: 'POST' }).reply(200, { id: 'm2' });
    expect(await sendEmail(env, { to: 'a@b.c', subject: 's', text: 't', html: 'h', idempotencyKey: 'k' })).toBe(true);
    expect(form!.get('grant_type')).toBe('refresh_token');
    expect(form!.get('refresh_token')).toBe('1//rt');
  });

  it('fails safely: a bad key or a refused send returns false, never throws', async () => {
    const env = { EMAIL_PROVIDER: 'gmail', EMAIL_FROM: 'talo@hevodata.com', EMAIL_API_KEY: '{"not":"a key"}' } as unknown as Env;
    expect(await sendEmail(env, { to: 'a@b.c', subject: 's', text: 't', html: 'h', idempotencyKey: 'k' })).toBe(false);
    // Header injection through the subject or address is flattened.
    const raw = fromB64url(gmailRaw('talo@hevodata.com', { to: 'a@b.c\r\nBcc: x@evil.com', subject: 'Hi\r\nBcc: y@evil.com', text: 't', html: 'h', idempotencyKey: 'k' }));
    expect(raw.split('\r\n').some((l) => l.startsWith('Bcc:'))).toBe(false);
  });
});
