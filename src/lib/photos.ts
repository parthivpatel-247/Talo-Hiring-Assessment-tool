import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce, newId } from './db';

/**
 * Photo check (both teams; OFF until a manager turns it on, after Hevo has decided it
 * may be used: see docs/PRIVACY.md). With it on, the candidate page asks for the
 * camera when the test starts, takes one small photo then and up to 2 more at random
 * times, and sends them here. Staff see them on the candidate's page. A candidate who
 * doesn't allow the camera, or has none, can still take the test: the page says so and
 * the panel sees "no photo". Photos are deleted with the candidate (and by the 15-day
 * clean-up); nothing else is done with them (no face matching, no AI).
 */

export const PHOTO_SETTING = 'photo_check';
export const PHOTO_LIMITS = { perCandidate: 6, maxBytes: 80_000 };

export async function ensurePhotoTable(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'candidate_photos', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS candidate_photos (
           id TEXT PRIMARY KEY,
           candidate_id TEXT NOT NULL,
           kind TEXT NOT NULL,          -- start | random | none (camera refused or missing)
           taken_at TEXT NOT NULL,
           bytes INTEGER NOT NULL DEFAULT 0,
           data BLOB)`
      ),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_candidate_photos ON candidate_photos(candidate_id, taken_at)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
    ]);
  });
}

export async function photoCheckOn(env: Env): Promise<boolean> {
  await ensurePhotoTable(env);
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(PHOTO_SETTING).first<{ value: string }>();
  return r?.value === '1';
}

export async function setPhotoCheck(env: Env, on: boolean): Promise<void> {
  await ensurePhotoTable(env);
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(PHOTO_SETTING, on ? '1' : '0').run();
}

/** A JPEG data URL from the candidate page → bytes, or null if it isn't one. */
export function jpegBytes(dataUrl: unknown): Uint8Array | null {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m || m[1].length > Math.ceil(PHOTO_LIMITS.maxBytes / 3) * 4 + 4) return null;
  let bin: string;
  try { bin = atob(m[1]); } catch { return null; }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  // A real JPEG starts FF D8 FF and ends FF D9.
  if (out.length < 200 || out[0] !== 0xff || out[1] !== 0xd8 || out[2] !== 0xff || out[out.length - 2] !== 0xff || out[out.length - 1] !== 0xd9) return null;
  return out;
}

/**
 * POST /api/candidate/photo { kind: 'start' | 'random' | 'none', image?: data URL }
 * Only while the candidate's test is running (`running`), only when the check is on,
 * at most PHOTO_LIMITS.perCandidate in all.
 */
export async function handleCandidatePhoto(request: Request, env: Env, candidateId: string, running: boolean): Promise<Response> {
  if (!(await photoCheckOn(env))) return json({ error: 'Photos are not used on this test.' }, { status: 409 });
  if (!running) return json({ error: 'Photos are taken only while your test is running.' }, { status: 409 });
  const b = await request.json<{ kind?: unknown; image?: unknown }>().catch(() => ({} as { kind?: unknown; image?: unknown }));
  const kind = b.kind === 'start' || b.kind === 'random' || b.kind === 'none' ? b.kind : null;
  if (!kind) return json({ error: 'Unknown photo.' }, { status: 400 });
  const bytes = kind === 'none' ? null : jpegBytes(b.image);
  if (kind !== 'none' && !bytes) return json({ error: `The photo must be a JPEG under ${Math.round(PHOTO_LIMITS.maxBytes / 1000)} KB.` }, { status: 400 });
  // One statement: refused once the candidate has PHOTO_LIMITS.perCandidate rows.
  const r = await env.DB.prepare(
    `INSERT INTO candidate_photos (id, candidate_id, kind, taken_at, bytes, data)
     SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM candidate_photos WHERE candidate_id = ?) < ?`
  ).bind(newId('ph'), candidateId, kind, new Date().toISOString(), bytes ? bytes.length : 0, bytes, candidateId, PHOTO_LIMITS.perCandidate).run();
  if (!r.meta?.changes) return json({ error: 'No more photos are needed.' }, { status: 409 });
  return json({ ok: true });
}

/** Staff: the list for a candidate (no image data), and one image. */
export async function handleAdminPhotoRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  const m = path.match(/^\/api\/admin\/candidates\/([^/]+)\/photos(?:\/([A-Za-z0-9_-]{1,64}))?$/);
  if (!m || request.method !== 'GET') return null;
  await ensurePhotoTable(env);
  if (!m[2]) {
    const rows = (await env.DB.prepare('SELECT id, kind, taken_at, bytes FROM candidate_photos WHERE candidate_id = ? ORDER BY taken_at').bind(m[1]).all()).results ?? [];
    return json({ on: await photoCheckOn(env), photos: rows });
  }
  const row = await env.DB.prepare('SELECT data FROM candidate_photos WHERE id = ? AND candidate_id = ? AND data IS NOT NULL').bind(m[2], m[1]).first<{ data: ArrayBuffer | number[] }>();
  if (!row) return json({ error: 'Not found' }, { status: 404 });
  const body = row.data instanceof ArrayBuffer ? row.data : new Uint8Array(row.data as number[]);
  return new Response(body, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' } });
}
