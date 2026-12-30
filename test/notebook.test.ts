import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie } from './helpers';
import { cleanDataFiles, parseDataFiles } from '../src/lib/notebook';
import { ensureIoCols } from '../src/lib/coderunner';
import { resetEnsureCache } from '../src/lib/db';

/** Data questions, notebook style (src/lib/notebook.ts; the runner is checked by scripts/check-pycheck.mjs). */
const send = (cookie: string, body: unknown, method = 'PUT'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const FILES = '=== sales.csv\nregion,revenue\nNorth,120\nSouth,95\n\n=== targets.csv\nregion,target\nNorth,100\n';

describe('Data questions (notebook)', () => {
  beforeEach(async () => { await migrate(); resetEnsureCache(); await seedQuestions(); await seedCandidate('n1', 'n1@x.com'); });

  it('data files: parsed and checked', () => {
    expect(parseDataFiles(FILES)).toEqual([{ name: 'sales.csv', text: 'region,revenue\nNorth,120\nSouth,95\n' }, { name: 'targets.csv', text: 'region,target\nNorth,100\n' }]);
    expect(cleanDataFiles('  ')).toEqual({ ok: true, value: null });
    expect(cleanDataFiles('region,revenue\n1,2')).toMatchObject({ ok: false }); // no "=== name" line
    expect(cleanDataFiles('=== ../x.csv\na')).toMatchObject({ ok: false });
    expect(cleanDataFiles('=== run.sh\na')).toMatchObject({ ok: false });
    expect(cleanDataFiles('=== a.csv\na\n=== a.csv\nb')).toMatchObject({ ok: false });
    expect(cleanDataFiles('=== a.csv\n\n=== b.csv\nx')).toMatchObject({ ok: false }); // empty file
    expect(cleanDataFiles(`=== a.csv\n${'x'.repeat(210_000)}`)).toMatchObject({ ok: false });
    expect(cleanDataFiles(Array.from({ length: 6 }, (_, i) => `=== f${i}.csv\nx`).join('\n'))).toMatchObject({ ok: false });
    expect(cleanDataFiles(FILES)).toEqual({ ok: true, value: '=== sales.csv\nregion,revenue\nNorth,120\nSouth,95\n=== targets.csv\nregion,target\nNorth,100' });
  });

  it('managers add files to a Python question; candidates get the files (never the reference); staff get both', async () => {
    const mgr = await adminCookie();
    expect((await req('/api/admin/questions/qb-py-1', send(await panelCookie(), { data_files: FILES }))).status).toBe(403);
    expect((await req('/api/admin/questions/qb-sql-1', send(mgr, { data_files: FILES }))).status).toBe(400);
    expect((await req('/api/admin/questions/qb-py-1', send(mgr, { data_files: '=== bad name.csv\nx' }))).status).toBe(400);
    expect((await req('/api/admin/questions/qb-py-1', send(mgr, { data_files: FILES }))).status).toBe(200);
    await ensureIoCols(env as any);
    expect(await env.DB.prepare("SELECT data_files FROM question_bank WHERE id = 'qb-py-1'").first('data_files')).toMatch(/^=== sales\.csv/);
    // Only the data question in every candidate's paper, so it is surely there.
    await env.DB.prepare("UPDATE question_bank SET active = 0 WHERE id <> 'qb-py-1'").run();
    await env.DB.prepare("INSERT INTO part1_assignments (candidate_id, question_id, position) VALUES ('n1', 'qb-py-1', 0)").run();
    const login = await req('/api/candidate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'n1@x.com' }) });
    const cookie = (login.headers.get('Set-Cookie') || '').split(';')[0];
    const st = await (await req('/api/candidate/part1/start', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' })).json<any>();
    const q = st.questions.find((x: any) => x.id === 'qb-py-1');
    expect(q.dataFiles).toEqual(parseDataFiles(FILES));
    expect(JSON.stringify(st)).not.toContain('def f(x): ...'); // the reference answer stays on the server
    expect(st.questions.filter((x: any) => x.dataFiles).length).toBe(1);
    // Staff see the files with the answer, for "Run the notebook".
    await env.DB.prepare("INSERT INTO part1_answers (candidate_id, question_id, answer_text) VALUES ('n1', 'qb-py-1', 'import pandas as pd')").run().catch(() => {});
    const d = await (await req('/api/admin/candidates/n1', { headers: { Cookie: mgr } })).json<any>();
    const a = (d.part1Answers || []).find((x: any) => x.question_id === 'qb-py-1');
    expect(a.data_files).toMatch(/^=== sales\.csv/);
    // Clearing the files makes it a plain Python question again.
    expect((await req('/api/admin/questions/qb-py-1', send(mgr, { data_files: '' }))).status).toBe(200);
    expect(await env.DB.prepare("SELECT data_files FROM question_bank WHERE id = 'qb-py-1'").first('data_files')).toBeNull();
  });
});
