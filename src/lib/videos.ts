import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce, newId } from './db';
import { photoCheckOn } from './photos';
import { fileStore } from './files';
import { s3Put, s3GetResponse, s3DeleteMany } from './s3';

/**
 * Short video clips (both teams): an add-on to the Photo check, possible only when files
 * go to Amazon S3 (FILE_STORE = "s3", docs/STORAGE.md), since D1 is too small for video.
 * Off until a manager turns it on. With it on, at each photo moment (the start and up to
 * two random times) the candidate page also records 10 seconds of camera video: no
 * sound, 320×240, about 200 KB. Staff watch them on the candidate's page. Deleted with
 * the candidate and by the 15-day clean-up, like the photos. No AI looks at them.
 */
export const VIDEO_SETTING = 'photo_video';
export const VIDEO_LIMITS = { perCandidate: 3, maxBytes: 1_500_000, seconds: 10 };

async function ensureVideos(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'candidate_videos', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS candidate_videos (
           id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL, kind TEXT NOT NULL,
           taken_at TEXT NOT NULL, bytes INTEGER NOT NULL, s3_key TEXT NOT NULL)`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_candidate_videos ON candidate_videos(candidate_id)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
    ]);
  });
}

/** Clips are recorded only with the photo check on, the setting on, and S3 set up. */
export async function videoOn(env: Env): Promise<boolean> {
  if (!fileStore(env)) return false;
  await ensureVideos(env);
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(VIDEO_SETTING).first<{ value: string }>();
  return r?.value === '1' && (await photoCheckOn(env));
}

/** POST /api/candidate/video?kind=start|random, body: the WebM clip. Only while the test runs. */
export async function handleCandidateVideo(request: Request, env: Env, candidateId: string, running: boolean): Promise<Response> {
  if (!(await videoOn(env))) return json({ error: 'Video is not used on this test.' }, { status: 409 });
  if (!running) return json({ error: 'Video is taken only while your test is running.' }, { status: 409 });
  const kind = new URL(request.url).searchParams.get('kind');
  if (kind !== 'start' && kind !== 'random') return json({ error: 'Unknown clip.' }, { status: 400 });
  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > VIDEO_LIMITS.maxBytes) return json({ error: 'The clip is too large.' }, { status: 413 });
  const bytes = await readCapped(request, VIDEO_LIMITS.maxBytes);
  if (!bytes) return json({ error: 'The clip is too large.' }, { status: 413 });
  // A WebM file starts with the EBML header 1A 45 DF A3.
  if (bytes.length < 1000 || bytes.length > VIDEO_LIMITS.maxBytes || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
    return json({ error: 'The clip must be a WebM video under 1.5 MB.' }, { status: 400 });
  }
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM candidate_videos WHERE candidate_id = ?').bind(candidateId).first<{ n: number }>();
  if (Number(n?.n) >= VIDEO_LIMITS.perCandidate) return json({ error: 'No more clips are needed.' }, { status: 409 });
  const s3 = fileStore(env)!;
  const id = newId('vid');
  const key = `videos/${candidateId}/${id}.webm`;
  await s3Put(s3, s3.teamPrefix + key, bytes, 'video/webm');
  // The row only after the file is safely stored; a race past the limit stays at most one over.
  await env.DB.prepare('INSERT INTO candidate_videos (id, candidate_id, kind, taken_at, bytes, s3_key) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, candidateId, kind, new Date().toISOString(), bytes.length, key).run();
  return json({ ok: true });
}

/** The request body, or null once it passes `max` bytes (read as it arrives, never whole). */
async function readCapped(request: Request, max: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

/** Staff: the switch, the list for a candidate, and one clip (streamed from S3). */
export async function handleAdminVideoRoute(request: Request, env: Env, path: string, role: string,
  audit: (env: Env, action: string, candidateId: string | null, detail?: string) => Promise<void>): Promise<Response | null> {
  if (path === '/api/admin/video-check') {
    await ensureVideos(env);
    if (request.method === 'GET') return json({ available: !!fileStore(env), on: await videoOn(env) });
    if (request.method !== 'PUT') return null;
    if (role !== 'manager') return json({ error: 'Only a manager can change this.' }, { status: 403 });
    const b = await request.json<{ on?: unknown }>().catch(() => ({} as { on?: unknown }));
    if (typeof b.on !== 'boolean') return json({ error: 'Say whether to turn video clips on or off.' }, { status: 400 });
    if (b.on && !fileStore(env)) return json({ error: 'Video needs files in Amazon S3 first (docs/STORAGE.md).' }, { status: 409 });
    if (b.on && !(await photoCheckOn(env))) return json({ error: 'Turn on the photo check first: clips are taken at the same moments.' }, { status: 409 });
    await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(VIDEO_SETTING, b.on ? '1' : '0').run();
    await audit(env, 'video_check', null, b.on ? 'Video clips on: 10-second camera clips at each photo moment' : 'Video clips off');
    return json({ ok: true, on: b.on });
  }
  const m = path.match(/^\/api\/admin\/candidates\/([^/]+)\/videos(?:\/([A-Za-z0-9_-]{1,64}))?$/);
  if (!m || request.method !== 'GET') return null;
  await ensureVideos(env);
  if (!m[2]) {
    const rows = (await env.DB.prepare('SELECT id, kind, taken_at, bytes FROM candidate_videos WHERE candidate_id = ? ORDER BY taken_at').bind(m[1]).all()).results ?? [];
    return json({ videos: rows });
  }
  const row = await env.DB.prepare('SELECT s3_key FROM candidate_videos WHERE id = ? AND candidate_id = ?').bind(m[2], m[1]).first<{ s3_key: string }>();
  const s3 = fileStore(env);
  if (!row || !s3) return json({ error: 'Not found' }, { status: 404 });
  const obj = await s3GetResponse(s3, s3.teamPrefix + row.s3_key);
  if (!obj) return json({ error: 'Not found' }, { status: 404 });
  return new Response(obj.body, { headers: { 'Content-Type': 'video/webm', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' } });
}

async function deleteKeys(env: Env, rows: { s3_key: string }[]): Promise<void> {
  const s3 = fileStore(env);
  if (s3 && rows.length) await s3DeleteMany(s3, rows.map((r) => s3.teamPrefix + r.s3_key));
}
/** Before a candidate's rows go: their clips in S3. Throws if the bucket refuses. */
export async function deleteVideosFor(env: Env, candidateIds: string[]): Promise<void> {
  if (!candidateIds.length || !(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE name = 'candidate_videos'").first())) return;
  const rows = (await env.DB.prepare('SELECT s3_key FROM candidate_videos WHERE candidate_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(candidateIds)).all<{ s3_key: string }>()).results ?? [];
  await deleteKeys(env, rows);
}
/** The retention purge: clips of candidates older than `age` (e.g. "-15 days"). */
export async function deleteVideosOlderThan(env: Env, age: string): Promise<void> {
  if (!(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE name = 'candidate_videos'").first())) return;
  const rows = (await env.DB.prepare("SELECT v.s3_key FROM candidate_videos v JOIN candidates c ON c.id = v.candidate_id WHERE c.created_at < datetime('now', ?)").bind(age).all<{ s3_key: string }>()).results ?? [];
  await deleteKeys(env, rows);
}
