import type { Env } from '../types';
import { ensureOnce } from './db';
import { s3Conf, s3Put, s3Get, s3DeleteMany, type S3Conf } from './s3';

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
 *
 * Amazon S3 instead (FILE_STORE = "s3", docs/STORAGE.md): new files go to the bucket,
 * under <S3_PREFIX>[ws/<company>/]<team>/<key>. Files saved in D1 before the switch are
 * still read from D1 until they are moved (moveFilesToS3) or deleted; deletes clear both.
 */
/** The bucket and this team's place in it, or null when files stay in D1. */
export function fileStore(env: Env): (S3Conf & { teamPrefix: string }) | null {
  const c = s3Conf(env);
  if (!c) return null;
  const team = env.TEAM_ID === 'writers' ? 'writers' : 'support';
  return { ...c, teamPrefix: `${env.WORKSPACE_SLUG ? `ws/${env.WORKSPACE_SLUG}/` : ''}${team}/` };
}
const contentTypeOf = (key: string) => (/\.pdf$/i.test(key) ? 'application/pdf' : /\.webm$/i.test(key) ? 'video/webm' : 'application/octet-stream');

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
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const s3 = fileStore(env);
  if (s3) { await s3Put(s3, s3.teamPrefix + key, bytes, contentTypeOf(key)); return; }
  await ensureFileTable(env);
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
  const s3 = fileStore(env);
  if (s3) {
    const got = await s3Get(s3, s3.teamPrefix + key);
    if (got) return got;
    // Not in the bucket: a file saved in D1 before the switch.
  }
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
  await deleteFilesInBucket(env, list);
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

/** Deletes the bucket copies of these files (nothing when files stay in D1). Throws if the bucket refuses. */
export async function deleteFilesInBucket(env: Env, keys: string[]): Promise<void> {
  const s3 = fileStore(env);
  if (s3 && keys.length) await s3DeleteMany(s3, keys.map((k) => s3.teamPrefix + k));
}

/** Moves up to `limit` files saved in D1 to the bucket (Storage, after switching to S3). */
export async function moveFilesToS3(env: Env, limit = 5): Promise<{ moved: number; left: number }> {
  const s3 = fileStore(env);
  if (!s3) throw new Error('Files are not set to go to S3 (FILE_STORE).');
  await ensureFileTable(env);
  const keys = ((await env.DB.prepare('SELECT key FROM resume_files WHERE part = 0 ORDER BY created_at LIMIT ?').bind(limit).all<{ key: string }>()).results ?? []).map((r) => r.key);
  let moved = 0;
  for (const key of keys) {
    const rows = (await env.DB.prepare('SELECT data, size FROM resume_files WHERE key = ? ORDER BY part').bind(key).all<{ data: unknown; size: number }>()).results ?? [];
    const out = new Uint8Array(Number(rows[0]?.size ?? 0));
    let off = 0;
    for (const r of rows) { const b = toBytes(r.data); out.set(b.subarray(0, Math.max(0, out.length - off)), off); off += b.length; }
    if (off !== out.length) continue; // damaged: leave it where it is
    await s3Put(s3, s3.teamPrefix + key, out, contentTypeOf(key));
    await env.DB.prepare('DELETE FROM resume_files WHERE key = ?').bind(key).run();
    moved++;
  }
  const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM resume_files WHERE part = 0').first<{ n: number }>();
  return { moved, left: Number(left?.n ?? 0) };
}
