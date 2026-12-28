import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie, candidateCookie } from './helpers';
import { jpegBytes } from '../src/lib/photos';

/** The photo check (src/lib/photos.ts): off by default. */
const fakeJpeg = (size = 400) => {
  const b = new Uint8Array(size); b.set([0xff, 0xd8, 0xff, 0xe0]); b[size - 2] = 0xff; b[size - 1] = 0xd9;
  return 'data:image/jpeg;base64,' + btoa(String.fromCharCode(...b));
};
const post = (cookie: string, body: unknown, method = 'POST'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Photo check', () => {
  let mgr = '';
  beforeEach(async () => { await migrate(); await seedQuestions(); mgr = await adminCookie(); await seedCandidate('p1', 'p1@x.com'); });
  const photo = (c: string, body: unknown) => req('/api/candidate/photo', post(c, body));

  it('is off by default: nothing is taken and the page is not told to ask', async () => {
    expect((await (await req('/api/candidate/config')).json<any>()).photo).toBe(false);
    const c = (await candidateCookie('p1@x.com')).cookie;
    await req('/api/candidate/part1/start', post(c, {}));
    expect((await photo(c, { kind: 'start', image: fakeJpeg() })).status).toBe(409);
  });

  it('when on: only while the test runs, only JPEGs, at most 6; staff see them', async () => {
    expect((await req('/api/admin/photo-check', post(await panelCookie(), { on: true }, 'PUT'))).status).toBe(403);
    expect((await req('/api/admin/photo-check', post(mgr, { on: true }, 'PUT'))).status).toBe(200);
    expect((await (await req('/api/candidate/config')).json<any>()).photo).toBe(true);
    const c = (await candidateCookie('p1@x.com')).cookie;
    expect((await photo(c, { kind: 'start', image: fakeJpeg() })).status).toBe(409); // not started
    await req('/api/candidate/part1/start', post(c, {}));
    expect((await photo(c, { kind: 'start', image: fakeJpeg() })).status).toBe(200);
    expect((await photo(c, { kind: 'random', image: 'data:image/png;base64,iVBORw0KGgo=' })).status).toBe(400);
    expect((await photo(c, { kind: 'random', image: fakeJpeg(90_000) })).status).toBe(400);
    expect((await photo(c, { kind: 'selfie', image: fakeJpeg() })).status).toBe(400);
    expect((await photo(c, { kind: 'none' })).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await photo(c, { kind: 'random', image: fakeJpeg() })).status).toBe(200);
    expect((await photo(c, { kind: 'random', image: fakeJpeg() })).status).toBe(409); // 7th
    const list = await (await req('/api/admin/candidates/p1/photos', { headers: { Cookie: mgr } })).json<any>();
    expect(list.on).toBe(true);
    expect(list.photos).toHaveLength(6);
    expect(list.photos[0]).toMatchObject({ kind: 'start', bytes: 400 });
    expect(list.photos[0].data).toBeUndefined();
    const img = await req(`/api/admin/candidates/p1/photos/${list.photos[0].id}`, { headers: { Cookie: await panelCookie() } });
    expect(img.status).toBe(200);
    expect(img.headers.get('Content-Type')).toBe('image/jpeg');
    expect(img.headers.get('Cache-Control')).toContain('no-store');
    expect((await img.arrayBuffer()).byteLength).toBe(400);
    // A candidate can't read them.
    expect((await req(`/api/admin/candidates/p1/photos/${list.photos[0].id}`, { headers: { Cookie: c } })).status).toBe(401);
    // After submitting, no more.
    await req('/api/candidate/part1/submit', post(c, {}));
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'photo_check'").first('n')).toBe(1);
  });

  it('photos go with the candidate and with the nightly clean-up', async () => {
    await req('/api/admin/photo-check', post(mgr, { on: true }, 'PUT'));
    await seedCandidate('p2', 'p2@x.com');
    for (const id of ['p1', 'p2']) {
      const c = (await candidateCookie(`${id}@x.com`)).cookie;
      await req('/api/candidate/part1/start', post(c, {}));
      await photo(c, { kind: 'start', image: fakeJpeg() });
    }
    expect((await req('/api/admin/candidates/p1', { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM candidate_photos WHERE candidate_id = 'p1'").first('n')).toBe(0);
    await env.DB.prepare("UPDATE candidates SET created_at = datetime('now', '-30 days')").run();
    const ctx = createExecutionContext();
    await worker.scheduled!({} as ScheduledController, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM candidate_photos').first('n')).toBe(0);
  });

  it('checks JPEG bytes', () => {
    expect(jpegBytes(fakeJpeg())?.length).toBe(400);
    expect(jpegBytes('data:image/jpeg;base64,AAAA')).toBeNull();
    expect(jpegBytes(42)).toBeNull();
  });
});
