import type { Env } from '../types';

/**
 * A small Amazon S3 client (Signature Version 4), for files Talo keeps outside D1 when
 * FILE_STORE = "s3": resumes and, if switched on, short video clips (docs/STORAGE.md).
 * Works with AWS S3 and with S3-compatible stores (S3_ENDPOINT, path-style URLs).
 *
 * Settings: FILE_STORE = "s3" (a var), and the secrets S3_BUCKET, S3_REGION,
 * S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY; optional S3_ENDPOINT and S3_PREFIX.
 * The access key should be allowed only s3:PutObject, s3:GetObject and s3:DeleteObject
 * on this bucket (docs/STORAGE.md has the policy).
 */
export interface S3Conf { bucket: string; region: string; accessKeyId: string; secretAccessKey: string; endpoint: string | null; prefix: string }

export function s3Conf(env: Env): S3Conf | null {
  if (String(env.FILE_STORE || '').toLowerCase() !== 's3') return null;
  const bucket = String(env.S3_BUCKET || '').trim(), region = String(env.S3_REGION || '').trim();
  const accessKeyId = String(env.S3_ACCESS_KEY_ID || '').trim(), secretAccessKey = String(env.S3_SECRET_ACCESS_KEY || '').trim();
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-z0-9-]{2,30}$/.test(region) || !accessKeyId || !secretAccessKey) return null;
  const ep = String(env.S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  if (ep && !/^https:\/\/[^\s/]+$/.test(ep)) return null;
  const prefix = String(env.S3_PREFIX || '').trim().replace(/^\/+/, '');
  return { bucket, region, accessKeyId, secretAccessKey, endpoint: ep || null, prefix: prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix };
}

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256Hex = async (data: Uint8Array | string) => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
}
/** RFC 3986 encoding, as SigV4 wants it ('/' kept in object keys). */
const uriEncode = (s: string, keepSlash: boolean) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(keepSlash ? /%2F/g : /$^/, '/');

function objectUrl(c: S3Conf, key: string): URL {
  const path = uriEncode(key, true);
  return c.endpoint ? new URL(`${c.endpoint}/${c.bucket}/${path}`) : new URL(`https://${c.bucket}.s3.${c.region}.amazonaws.com/${path}`);
}
function bucketUrl(c: S3Conf): URL {
  return c.endpoint ? new URL(`${c.endpoint}/${c.bucket}`) : new URL(`https://${c.bucket}.s3.${c.region}.amazonaws.com/`);
}

/** Signs a request (SigV4, header auth). Returns the headers to send. */
export async function signS3(c: S3Conf, method: string, url: URL, payloadHash: string, extra: Record<string, string> = {}, now = new Date()): Promise<Record<string, string>> {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v;
  const names = Object.keys(headers).sort();
  const query = [...url.searchParams.entries()].map(([k, v]) => [uriEncode(k, false), uriEncode(v, false)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [method, url.pathname || '/', query, names.map((n) => `${n}:${String(headers[n]).trim()}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${date}/${c.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonical)].join('\n');
  let key = await hmac(enc.encode(`AWS4${c.secretAccessKey}`), date);
  for (const part of [c.region, 's3', 'aws4_request']) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  const out: Record<string, string> = { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${c.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
  delete out.host; // fetch sets it
  return out;
}

export async function s3Put(c: S3Conf, key: string, body: Uint8Array, contentType: string): Promise<void> {
  const url = objectUrl(c, c.prefix + key);
  const headers = await signS3(c, 'PUT', url, await sha256Hex(body), { 'content-type': contentType });
  const res = await fetch(url, { method: 'PUT', headers, body });
  if (!res.ok) throw new Error(`File storage refused the upload (${res.status})`);
}

/** The object's bytes, or null if there is none. */
export async function s3Get(c: S3Conf, key: string): Promise<Uint8Array | null> {
  const res = await s3GetResponse(c, key);
  return res ? new Uint8Array(await res.arrayBuffer()) : null;
}
/** The object as a streamable response body, or null if there is none. */
export async function s3GetResponse(c: S3Conf, key: string): Promise<Response | null> {
  const url = objectUrl(c, c.prefix + key);
  const headers = await signS3(c, 'GET', url, await sha256Hex(''));
  const res = await fetch(url, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`File storage refused the download (${res.status})`);
  return res;
}

/** Deletes up to 1,000 objects per call (S3 DeleteObjects); a missing one is not an error. */
export async function s3DeleteMany(c: S3Conf, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    const group = keys.slice(i, i + 1000);
    const xml = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${group.map((k) => `<Object><Key>${(c.prefix + k).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</Key></Object>`).join('')}</Delete>`;
    const body = enc.encode(xml);
    const url = bucketUrl(c); url.searchParams.set('delete', '');
    const md5 = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('MD5', body))));
    const headers = await signS3(c, 'POST', url, await sha256Hex(body), { 'content-md5': md5, 'content-type': 'application/xml' });
    const res = await fetch(url, { method: 'POST', headers, body });
    if (!res.ok) throw new Error(`File storage refused the delete (${res.status})`);
    const text = await res.text();
    if (/<Error>/.test(text) && !/<Code>NoSuchKey<\/Code>/.test(text)) throw new Error('File storage could not delete some files');
  }
}
