import { describe, it, expect, beforeEach } from 'vitest';
import { migrate, req, adminCookie, panelCookie } from './helpers';

/** "Candidates can run their code" (Assessment settings; src/lib/features.ts). */
const post = (cookie: string, body: unknown): RequestInit => ({ method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Run code switch', () => {
  beforeEach(async () => { await migrate(); });
  it('is off by default; a manager turns it on and the candidate page is told', async () => {
    expect((await (await req('/api/candidate/config')).json<any>()).runCode).toBe(false);
    expect((await req('/api/admin/features', post(await panelCookie(), { runCode: true }))).status).toBe(403);
    expect((await req('/api/admin/features', post(await adminCookie(), { runCode: 'yes' }))).status).toBe(400);
    expect((await req('/api/admin/features', post(await adminCookie(), { runCode: true }))).status).toBe(200);
    expect((await (await req('/api/candidate/config')).json<any>()).runCode).toBe(true);
  });
});
