import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, adminCookie } from './helpers';
import { putFile, getFile, deleteFiles, fileUsage, FILE_PART_BYTES } from '../src/lib/files';
import { MAILTO_ONLY_PDF_B64 as PDF_B64 } from './fixtures/resumes';

/** Resume PDFs in D1 (src/lib/files.ts): no R2. */
const E = env as any;
const pdf = () => Uint8Array.from(atob(PDF_B64), (c) => c.charCodeAt(0));

beforeEach(async () => { await migrate(); });

describe('Resume files in the database', () => {
  it('a file larger than one part comes back byte for byte', async () => {
    const big = new Uint8Array(FILE_PART_BYTES * 2 + 12345);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 255;
    await putFile(E, 'resumes/big.pdf', big);
    const parts = await env.DB.prepare("SELECT COUNT(*) AS n FROM resume_files WHERE key = 'resumes/big.pdf'").first<any>();
    expect(parts.n).toBe(3);
    const back = await getFile(E, 'resumes/big.pdf');
    expect(back!.length).toBe(big.length);
    expect(back!.every((b, i) => b === big[i])).toBe(true);
    expect(await fileUsage(E)).toEqual({ files: 1, bytes: big.length });
  });

  it('saving again replaces the file; deleting removes every part', async () => {
    await putFile(E, 'resumes/a.pdf', new Uint8Array(FILE_PART_BYTES + 5).fill(1));
    await putFile(E, 'resumes/a.pdf', new Uint8Array([9, 9, 9]));
    expect(Array.from((await getFile(E, 'resumes/a.pdf'))!)).toEqual([9, 9, 9]);
    await putFile(E, 'resumes/b.pdf', new Uint8Array([1]));
    await deleteFiles(E, ['resumes/a.pdf', 'resumes/b.pdf']);
    expect(await getFile(E, 'resumes/a.pdf')).toBeNull();
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM resume_files').first<any>()).n).toBe(0);
  });

  it('upload, view and delete work through the admin, with no R2', async () => {
    const mgr = await adminCookie();
    const form = new FormData();
    form.append('files', new File([pdf()], 'asha.pdf', { type: 'application/pdf' }));
    const up = await (await req('/api/admin/resumes/upload', { method: 'POST', headers: { Cookie: mgr }, body: form })).json<any>();
    expect(up.uploaded).toHaveLength(1);
    const id = up.uploaded[0].id;
    const view = await req(`/api/admin/candidates/${id}/resume`, { headers: { Cookie: mgr } });
    expect(view.status).toBe(200);
    expect(view.headers.get('Content-Type')).toBe('application/pdf');
    expect(new Uint8Array(await view.arrayBuffer()).length).toBe(pdf().length);
    expect((await req(`/api/admin/candidates/${id}`, { method: 'DELETE', headers: { Cookie: mgr } })).status).toBe(200);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM resume_files').first<any>()).n).toBe(0);
  });

  it('files over 5 MB are turned away with a reason', async () => {
    const mgr = await adminCookie();
    const big = new Uint8Array(5 * 1024 * 1024 + 1); big.set(pdf().slice(0, 8));
    const form = new FormData();
    form.append('files', new File([big], 'huge.pdf', { type: 'application/pdf' }));
    const up = await (await req('/api/admin/resumes/upload', { method: 'POST', headers: { Cookie: mgr }, body: form })).json<any>();
    expect(up.skipped).toEqual([{ filename: 'huge.pdf', reason: 'larger than 5 MB' }]);
  });
});
