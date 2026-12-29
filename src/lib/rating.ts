import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce } from './db';
import { readSignedToken, signedToken } from './booking';

/**
 * Candidates rate the test (both teams): 1–5 stars and an optional comment, once, after
 * they submit. The page gets a signed token when Part 1 starts (the session ends at
 * submit, so the token is what lets them rate afterwards). Staff see the average, the
 * spread and recent comments in Question bank → Question insights.
 *
 *   POST /api/rating {t, stars, comment}     the candidate (token only)
 *   GET  /api/admin/ratings                  staff
 */
export const RATING_LIMITS = { maxComment: 1000, tokenDays: 1 };

export async function ensureRatings(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'candidate_ratings', async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS candidate_ratings (
         candidate_id TEXT PRIMARY KEY,
         stars INTEGER NOT NULL,
         comment TEXT,
         created_at TEXT NOT NULL)`
    ).run();
  });
}

export async function rateToken(env: Env, candidateId: string): Promise<string> {
  return (await signedToken(env, candidateId, 'rating', RATING_LIMITS.tokenDays)).token;
}

export async function handleRatingPublic(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, { status: 405 });
  const b = await request.json<{ t?: unknown; stars?: unknown; comment?: unknown }>().catch(() => ({} as { t?: unknown; stars?: unknown; comment?: unknown }));
  const who = await readSignedToken(env, b.t, 'rating');
  if (!who) return json({ error: 'This page has expired, but thank you anyway.' }, { status: 404 });
  const stars = Number(b.stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return json({ error: 'Pick 1 to 5 stars.' }, { status: 400 });
  const comment = typeof b.comment === 'string' ? b.comment.replace(/\r\n?/g, '\n').trim().slice(0, RATING_LIMITS.maxComment) : '';
  const tenv = who.tenv;
  const at = await tenv.DB.prepare('SELECT part1_submitted_at FROM attempts WHERE candidate_id = ?').bind(who.candidateId).first<{ part1_submitted_at: string | null }>();
  if (!at?.part1_submitted_at) return json({ error: 'You can rate the test after you submit it.' }, { status: 409 });
  await ensureRatings(tenv);
  await tenv.DB.prepare(
    `INSERT INTO candidate_ratings (candidate_id, stars, comment, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(candidate_id) DO UPDATE SET stars = excluded.stars, comment = excluded.comment, created_at = excluded.created_at`
  ).bind(who.candidateId, stars, comment || null, new Date().toISOString()).run();
  return json({ ok: true });
}

export async function handleRatingsAdmin(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== '/api/admin/ratings') return null;
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, { status: 405 });
  await ensureRatings(env);
  const [agg, recent] = await env.DB.batch([
    env.DB.prepare('SELECT stars, COUNT(*) AS n FROM candidate_ratings GROUP BY stars'),
    env.DB.prepare(
      `SELECT r.stars, r.comment, r.created_at, c.id, c.name, c.college
         FROM candidate_ratings r LEFT JOIN candidates c ON c.id = r.candidate_id
        ORDER BY r.created_at DESC LIMIT 50`
    ),
  ]);
  const byStars = [0, 0, 0, 0, 0];
  for (const r of (agg.results ?? []) as { stars: number; n: number }[]) if (r.stars >= 1 && r.stars <= 5) byStars[r.stars - 1] = Number(r.n);
  const count = byStars.reduce((a, b) => a + b, 0);
  const average = count ? Math.round((byStars.reduce((a, n, i) => a + n * (i + 1), 0) / count) * 10) / 10 : null;
  return json({ count, average, byStars, recent: recent.results ?? [] });
}
