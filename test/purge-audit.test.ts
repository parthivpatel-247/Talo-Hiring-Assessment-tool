import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate } from './helpers';
import { purgeExpiredCandidates } from '../src/index';
import { ensureFileTable } from '../src/lib/files';

/**
 * The Support team's nightly retention sweep (src/index.ts purgeExpiredCandidates)
 * leaves a row in the Activity log, as the Writers sweep does: what it deleted, or that
 * it held off because resume files couldn't be deleted.
 */
const OLD = '2000-01-01T00:00:00Z';
async function expired(id: string) {
  await env.DB.prepare('INSERT INTO candidates (id,email,name,resume_r2_key,resume_filename,status,created_at) VALUES (?,?,?,?,?,?,?)')
    .bind(id, `${id}@x.com`, 'Old', `resumes/${id}.pdf`, 'r.pdf', 'evaluated', OLD).run();
}
const rows = async (action: string) => (await env.DB.prepare('SELECT detail FROM admin_audit WHERE action = ?').bind(action).all<{ detail: string }>()).results ?? [];

describe('support retention purge: Activity log', () => {
  beforeEach(async () => { await migrate(); });

  it('records how many candidates it deleted', async () => {
    await expired('e1'); await expired('e2');
    await env.DB.prepare("INSERT INTO candidates (id,email,name,resume_r2_key,resume_filename,status) VALUES ('new1','new1@x.com','New','resumes/new1.pdf','r.pdf','evaluated')").run();
    await purgeExpiredCandidates(env);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM candidates').first('n')).toBe(1);
    const r = await rows('retention_purge');
    expect(r).toHaveLength(1);
    expect(r[0].detail).toBe('2 candidate(s) older than 15 days deleted');
  });

  it('writes nothing when nobody has expired', async () => {
    await purgeExpiredCandidates(env);
    expect(await rows('retention_purge')).toHaveLength(0);
  });

  it('says so when it holds off because resume files could not be deleted', async () => {
    await expired('e3');
    await ensureFileTable(env as any);
    await env.DB.prepare("INSERT INTO resume_files (key, part, data, size, created_at) VALUES ('resumes/e3.pdf', 0, x'25504446', 4, '2000-01-01')").run();
    await env.DB.prepare("CREATE TRIGGER keep_files BEFORE DELETE ON resume_files BEGIN SELECT RAISE(ABORT, 'locked'); END").run();
    await purgeExpiredCandidates(env);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM candidates WHERE id = 'e3'").first('n')).toBe(1); // kept for tomorrow
    expect(await rows('retention_purge')).toHaveLength(0);
    const held = await rows('retention_purge_postponed');
    expect(held).toHaveLength(1);
    expect(held[0].detail).toMatch(/^1 candidate\(s\) older than 15 days kept until tomorrow/);
  });
});
