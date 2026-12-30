import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import worker from '../src/index';
import { migrate, seedQuestions, seedCandidate } from './helpers';
import { signS3, s3Conf } from '../src/lib/s3';
import { putFile, getFile, deleteFiles } from '../src/lib/files';

/** Files in Amazon S3 (src/lib/s3.ts, src/lib/files.ts) and video clips (src/lib/videos.ts). */
const S3 = { FILE_STORE: 's3', S3_BUCKET: 'talo-files', S3_REGION: 'ap-south-1', S3_ACCESS_KEY_ID: 'AKIDTEST', S3_SECRET_ACCESS_KEY: 'secret-test-key' };
const ON = () => ({ ...env, ...S3 }) as any;
const HOST = 'https://talo-files.s3.ap-south-1.amazonaws.com';
async function call(path: string, init: RequestInit = {}, e: any = ON()): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request('https://test.local' + path, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const post = (cookie: string, body: unknown = {}): RequestInit => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const cookieOf = (r: Response) => (r.headers.get('Set-Cookie') || '').split(';')[0];

/** An in-memory bucket behind fetchMock. */
function mockBucket(objects: Map<string, Uint8Array>, log: string[]) {
  const pool = fetchMock.get(HOST);
  pool.intercept({ path: (p) => p.startsWith('/'), method: 'PUT' }).reply((o) => {
    log.push(`PUT ${o.path} ${String((o.headers as Record<string, string>).authorization).slice(0, 40)}`);
    const body = o.body as unknown;
    objects.set(decodeURIComponent(o.path), body instanceof Uint8Array ? body : new TextEncoder().encode(String(body)));
    return { statusCode: 200, data: '' };
  }).persist();
  pool.intercept({ path: (p) => p.startsWith('/'), method: 'GET' }).reply((o) => {
    log.push(`GET ${o.path}`);
    const b = objects.get(decodeURIComponent(o.path));
    return b ? { statusCode: 200, data: Buffer.from(b) } : { statusCode: 404, data: '<Error><Code>NoSuchKey</Code></Error>' };
  }).persist();
  pool.intercept({ path: (p) => p.startsWith('/?delete'), method: 'POST' }).reply((o) => {
    log.push(`DELETE-MANY ${(o.headers as Record<string, string>)['content-md5'] ? 'md5' : 'no-md5'}`);
    for (const m of String(o.body).matchAll(/<Key>([^<]+)<\/Key>/g)) objects.delete(`/${m[1]}`);
    return { statusCode: 200, data: '<DeleteResult></DeleteResult>' };
  }).persist();
}

describe('Files in S3', () => {
  beforeEach(async () => { await migrate(); await seedQuestions(); fetchMock.activate(); fetchMock.disableNetConnect(); });
  afterEach(() => { fetchMock.deactivate(); });

  it('signs requests exactly as AWS documents (SigV4 example: GET Object)', async () => {
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
    const c = { bucket: 'examplebucket', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', endpoint: null, prefix: '' };
    const h = await signS3(c, 'GET', new URL('https://examplebucket.s3.amazonaws.com/test.txt'), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', { range: 'bytes=0-9' }, new Date('2013-05-24T00:00:00Z'));
    expect(h.authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
    expect(s3Conf({ ...env } as any)).toBeNull();
    expect(s3Conf({ ...env, ...S3, S3_BUCKET: 'Bad Bucket' } as any)).toBeNull();
    expect(s3Conf({ ...env, ...S3, S3_ENDPOINT: 'http://minio.local' } as any)).toBeNull(); // https only
  });

  it('new files go to the bucket under the team; older D1 files still read and move over; deletes clear both', async () => {
    const objects = new Map<string, Uint8Array>(); const log: string[] = [];
    mockBucket(objects, log);
    // A file saved before the switch (in D1).
    await putFile(env, 'resumes/old.pdf', new TextEncoder().encode('%PDF-old'));
    const e = ON();
    await putFile(e, 'resumes/new.pdf', new TextEncoder().encode('%PDF-new'));
    expect([...objects.keys()]).toEqual(['/support/resumes/new.pdf']);
    expect(log[0]).toMatch(/^PUT \/support\/resumes\/new\.pdf AWS4-HMAC-SHA256 Credential=AKIDTEST\//);
    expect(new TextDecoder().decode((await getFile(e, 'resumes/new.pdf'))!)).toBe('%PDF-new');
    expect(new TextDecoder().decode((await getFile(e, 'resumes/old.pdf'))!)).toBe('%PDF-old'); // falls back to D1
    // Move what is left in D1.
    const admin = cookieOf(await call('/api/admin/login', post('', { email: 'admin@test.local', password: 'test-admin-pass' })));
    expect(await (await call('/api/admin/storage', { headers: { Cookie: admin } })).json()).toMatchObject({ store: 's3', bucket: 'talo-files', inD1: { files: 1 } });
    expect(await (await call('/api/admin/storage/move', post(admin))).json()).toMatchObject({ moved: 1, left: 0 });
    expect(objects.has('/support/resumes/old.pdf')).toBe(true);
    await deleteFiles(e, ['resumes/new.pdf', 'resumes/old.pdf']);
    expect(objects.size).toBe(0);
    expect(log).toContain('DELETE-MANY md5');
  });

  it('video clips: only with S3 and the photo check on; stored in the bucket; watched by staff; deleted with the candidate', async () => {
    const objects = new Map<string, Uint8Array>(); const log: string[] = [];
    mockBucket(objects, log);
    await seedCandidate('V1', 'v1@x.com');
    const admin = cookieOf(await call('/api/admin/login', post('', { email: 'admin@test.local', password: 'test-admin-pass' })));
    const put = (path: string, body: unknown, e?: any) => call(path, { method: 'PUT', headers: { Cookie: admin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, e);
    expect((await put('/api/admin/video-check', { on: true }, { ...env })).status).toBe(409); // no S3
    expect((await put('/api/admin/video-check', { on: true })).status).toBe(409); // photo check off
    await put('/api/admin/photo-check', { on: true });
    expect((await put('/api/admin/video-check', { on: true })).status).toBe(200);
    expect((await (await call('/api/candidate/config')).json<any>()).video).toBe(true);
    const cand = cookieOf(await call('/api/candidate/login', post('', { email: 'v1@x.com' })));
    const clip = new Uint8Array(4000); clip.set([0x1a, 0x45, 0xdf, 0xa3]);
    const send = (body: Uint8Array, kind = 'start') => call(`/api/candidate/video?kind=${kind}`, { method: 'POST', headers: { Cookie: cand, 'Content-Type': 'video/webm' }, body });
    expect((await send(clip)).status).toBe(409); // the test hasn't started
    await call('/api/candidate/part1/start', post(cand));
    expect((await send(new Uint8Array(4000)).then((r) => r.status))).toBe(400); // not WebM
    // Too big, even sent without a Content-Length (streamed): refused without reading it all.
    const big = new ReadableStream({ start(c) { for (let i = 0; i < 4; i++) { const b = new Uint8Array(500_000); b.set([0x1a, 0x45, 0xdf, 0xa3]); c.enqueue(b); } c.close(); } });
    expect((await call('/api/candidate/video?kind=start', { method: 'POST', headers: { Cookie: cand, 'Content-Type': 'video/webm' }, body: big, duplex: 'half' } as RequestInit)).status).toBe(413);
    for (const k of ['start', 'random', 'random']) expect((await send(clip, k)).status).toBe(200);
    expect((await send(clip, 'random')).status).toBe(409); // 3 at most
    expect([...objects.keys()].every((k) => /^\/support\/videos\/V1\/vid_[^/]+\.webm$/.test(k))).toBe(true);
    const list = await (await call('/api/admin/candidates/V1/videos', { headers: { Cookie: admin } })).json<any>();
    expect(list.videos).toHaveLength(3);
    const one = await call(`/api/admin/candidates/V1/videos/${list.videos[0].id}`, { headers: { Cookie: admin } });
    expect(one.headers.get('Content-Type')).toBe('video/webm');
    expect((await one.arrayBuffer()).byteLength).toBe(4000);
    expect((await call(`/api/admin/candidates/V1/videos/${list.videos[0].id}`)).status).toBe(401);
    // Deleting the candidate clears the bucket and the rows.
    expect((await call('/api/admin/candidates/V1', { method: 'DELETE', headers: { Cookie: admin } })).status).toBe(200);
    expect(objects.size).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM candidate_videos').first('n')).toBe(0);
  });
});
