import type { Env } from '../types';
import { json } from './auth';
import { APP_VERSION } from '../version';
import { aiModel, aiPing } from './openai';
import { emailConfigured } from './email';
import { googleConfigured } from './google';
import { runnerOn, runProgram } from './coderunner';
import { fileStore } from './files';
import { interviewToolOn } from './interview-tool';
import { workspacesOn } from './workspaces';

/**
 * Site check (Access → Site check, managers): what this site is set up with, and two live
 * tests: one AI call (which model answered: OPENAI_MODEL, or the fallback) and one run on
 * the code-running server. For go-live and after each deploy (docs/GO-LIVE.md).
 *
 *   GET  /api/admin/site-check            settings at a glance (no secrets, only whether each is set)
 *   POST /api/admin/site-check/ai         one tiny AI call
 *   POST /api/admin/site-check/runner     "print 6 * 7" on the code-running server
 */
export async function handleSiteCheck(request: Request, env: Env, mainEnv: Env, path: string, role: string): Promise<Response | null> {
  if (!path.startsWith('/api/admin/site-check')) return null;
  if (role !== 'manager') return json({ error: 'Only a manager can run the site check.' }, { status: 403 });
  if (path === '/api/admin/site-check' && request.method === 'GET') {
    const s3 = fileStore(env);
    return json({
      version: APP_VERSION,
      ai: { key: !!env.OPENAI_API_KEY, model: aiModel(env), fallback: env.OPENAI_FALLBACK_MODEL || null },
      email: emailConfigured(mainEnv) ? String(mainEnv.EMAIL_PROVIDER || '').toLowerCase() : null,
      google: googleConfigured(mainEnv),
      codeRunner: runnerOn(env),
      files: s3 ? `Amazon S3 (${s3.bucket})` : 'D1',
      interviewTool: interviewToolOn(env),
      workspaces: workspacesOn(mainEnv) ? 'on' : String(mainEnv.WORKSPACES_ENABLED || '').toLowerCase() === 'true' ? 'switched on, waiting for WORKSPACE_BASE_DOMAIN' : 'off',
      platformKey: !!mainEnv.PLATFORM_KEY,
      company: env.WORKSPACE_SLUG || null,
    });
  }
  if (request.method !== 'POST') return json({ error: 'Not found' }, { status: 404 });
  if (path === '/api/admin/site-check/ai') {
    if (!env.OPENAI_API_KEY) return json({ ok: false, error: 'No OpenAI key is set.' });
    try { return json({ ok: true, ...(await aiPing(env)) }); }
    catch (err) { return json({ ok: false, error: err instanceof Error ? err.message : String(err), configured: aiModel(env) }); }
  }
  if (path === '/api/admin/site-check/runner') {
    if (!runnerOn(env)) return json({ ok: false, error: 'The code-running server is not set up (docs/CODE-RUNNER.md).' });
    const t0 = Date.now();
    const r = await runProgram(env, 'python', 'print(6 * 7)', '');
    const ok = !r.error && r.stdout.trim() === '42';
    return json({ ok, ms: Date.now() - t0, ...(ok ? {} : { error: r.error || r.compileError || `Unexpected output: ${r.stdout.slice(0, 80)}${r.stderr ? ` ${r.stderr.slice(0, 120)}` : ''}` }) });
  }
  return json({ error: 'Not found' }, { status: 404 });
}
