import type { Env } from '../types';
import { ensureOnce } from './db';

/**
 * Resume PDFs, stored in the team's own D1 database (no R2 needed).
 *
 *   resume_files (key, part, data, size, created_at)   PRIMARY KEY (key, part)
 *
 * D1 allows at most 2 MB in one row, so a file is kept in parts of 512 KB, in order.
 * The key is the same one the candidate row has always used (resume_r2_key, e.g.
 * "resumes/cand_….pdf"), so nothing else in the code or data changes.
 *
 * Sizes to keep in mind (Cloudflare D1, Workers Free): 500 MB per database. With the
 * 15-day retention sweep deleting old students' files, a team holds a few hundred
 * to a couple of thousand resumes at a time, depending on their size.
 */

export const FILE_PART_BYTES = 512 * 1024;
export const MAX_RESUME_BYTES = 5 * 1024 * 1024;

export async function ensureFileTable(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'resume_files', async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS resume_files (
         key TEXT NOT NULL,
         part INTEGER NOT NULL,
         data BLOB NOT NULL,
         size INTEGER NOT NULL,
         created_at TEXT NOT NULL,
         PRIMARY KEY (key, part))`
    ).run();
  });
}

/** Saves a file (replacing any earlier one under the same key), in one batch. */
export async function putFile(env: Env, key: string, data: ArrayBuffer | Uint8Array): Promise<void> {
  await ensureFileTable(env);
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const now = new Date().toISOString();
  const stmts = [env.DB.prepare('DELETE FROM resume_files WHERE key = ?').bind(key)];
  const ins = env.DB.prepare('INSERT INTO resume_files (key, part, data, size, created_at) VALUES (?, ?, ?, ?, ?)');
  for (let part = 0, off = 0; off < bytes.length || part === 0; part++, off += FILE_PART_BYTES) {
    stmts.push(ins.bind(key, part, bytes.slice(off, off + FILE_PART_BYTES), bytes.length, now));
  }
  await env.DB.batch(stmts);
}

/** D1 returns a BLOB as an ArrayBuffer (or, in older runtimes, an array of numbers). */
function toBytes(v: unknown): Uint8Array {
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return Uint8Array.from(v as number[]);
  return new Uint8Array(0);
}

/** The whole file, or null when there is none. */
export async function getFile(env: Env, key: string): Promise<Uint8Array | null> {
  await ensureFileTable(env);
  const rows = (await env.DB.prepare('SELECT data, size FROM resume_files WHERE key = ? ORDER BY part').bind(key).all<{ data: unknown; size: number }>()).results ?? [];
  if (!rows.length) return null;
  const out = new Uint8Array(Number(rows[0].size));
  let off = 0;
  for (const r of rows) {
    const b = toBytes(r.data);
    out.set(b.subarray(0, Math.max(0, out.length - off)), off);
    off += b.length;
  }
  return off === out.length ? out : null; // a missing part means a damaged file
}

/** Deletes files by key (any number; sent in groups to stay under D1's 100 bound values). */
export async function deleteFiles(env: Env, keys: string | string[]): Promise<void> {
  const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
  if (!list.length) return;
  await ensureFileTable(env);
  const stmts = [];
  for (let i = 0; i < list.length; i += 90) {
    const group = list.slice(i, i + 90);
    stmts.push(env.DB.prepare(`DELETE FROM resume_files WHERE key IN (${group.map(() => '?').join(',')})`).bind(...group));
  }
  await env.DB.batch(stmts);
}

/** How many files and bytes a team holds (for the admin). */
export async function fileUsage(env: Env): Promise<{ files: number; bytes: number }> {
  await ensureFileTable(env);
  const r = await env.DB.prepare('SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM resume_files WHERE part = 0').first<{ files: number; bytes: number }>();
  return { files: Number(r?.files ?? 0), bytes: Number(r?.bytes ?? 0) };
}
