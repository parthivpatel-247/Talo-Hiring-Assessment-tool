import { handleBookingPublic, ensureSlots } from './lib/booking';
import { PRINT_DAYS } from './routes/admin-similar';
import { handleFeedbackPublic, ensureFeedback } from './lib/feedback';
import { handleRatingPublic, ensureRatings } from './lib/rating';
import { handleApiV1, webhooksPending, flushPending, dailyWebhooks } from './lib/webhooks';
import { handlePadPublic } from './lib/pad';
import { deleteVideosOlderThan } from './lib/videos';
import { ensureCodeChecks } from './routes/admin-codecheck';
import { ensurePhotoTable } from './lib/photos';
import { ensureHandoffTable, handleInterviewToolWebhook } from './lib/interview-tool';
import { ensurePipeline } from './lib/pipeline';
import { resolveWorkspace, handlePlatformRoute, activeWorkspaceEnvs, handleSignupPublic, purgeSignupRequests, handleWorkspaceGoogleRelay } from './lib/workspaces';
import { ensureCandidateCodeTable } from './lib/candidate-code';
import type { Env } from './types';
import { handleAdminRoute } from './routes/admin';
import { handleCandidateRoute } from './routes/candidate';
import { json } from './lib/auth';
import { ensurePart3Schema } from './lib/part3bank';
import { isDocs } from './lib/team';
import { purgeExpiredDocs } from './routes/admin-docs';
import { requestGuard, purgeRateLimits } from './lib/ratelimit';
import { purgeSigninLeftovers } from './lib/signin';
import { isMultiTeam, teamEnv } from './lib/teams';
import { ensureFileTable, deleteFilesInBucket } from './lib/files';
import { newId } from './lib/db';
import { ensureMailSchema } from './routes/admin-mail';
import { purgeExpiredLive } from './lib/live-retention';
import { handleLiveTestRoute } from './routes/live-test';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // Cross-site request guard: a browser always sends Origin on POST/PUT/DELETE.
      // If it names another site, refuse — so no other page can make a signed-in
      // admin's or candidate's browser change data here. (Tools that send no Origin,
      // like curl, are unaffected; they need the session cookie anyway.)
      if (path.startsWith('/api/') && request.method !== 'GET' && request.method !== 'HEAD') {
        const origin = request.headers.get('Origin');
        if (origin && origin !== url.origin) return json({ error: 'Cross-site request refused' }, { status: 403 });
      }
      // Per-request ceilings on every API call (src/lib/ratelimit.ts). Static files
      // are served by Cloudflare before the Worker runs, so they never reach this.
      if (path.startsWith('/api/')) {
        const limited = await requestGuard(request, env);
        if (limited) return limited;
      }
      // Company workspaces (off by default; src/lib/workspaces.ts): on a company's host,
      // everything below runs with that company's database and settings.
      // A company's own host opens on sign-in, not Talo's product page. ("/" reaches the
      // Worker only with assets.run_worker_first = ["/"]; docs/WORKSPACES.md.)
      if (path === '/') {
        const ws = await resolveWorkspace(request, env);
        if (ws instanceof Response) return ws;
        if (ws) return Response.redirect(new URL('/admin/', request.url).toString(), 302);
        return await env.ASSETS.fetch(request);
      }
      if (path.startsWith('/api/')) {
        const ws = await resolveWorkspace(request, env);
        if (ws instanceof Response) return ws;
        if (ws) env = ws;
        else if (path.startsWith('/api/platform/')) return await handlePlatformRoute(request, env, path);
      }
      // Google's answer for a company host, on Hevo's own host (lib/google-relay.ts).
      if (path === '/api/admin/auth/google/relay' && !env.WORKSPACE_SLUG) {
        return await handleWorkspaceGoogleRelay(request, env);
      }
      if (path.startsWith('/api/admin/')) {
        const res = await handleAdminRoute(request, env, ctx, path);
        if (webhooksPending()) ctx.waitUntil(flushPending()); // events this request made (lib/webhooks.ts)
        return res;
      }
      // A shortlisted candidate picking an interview time (/book/#t=…). See lib/booking.ts.
      if (path === '/api/booking') {
        const res = await handleBookingPublic(request, env);
        if (webhooksPending()) ctx.waitUntil(flushPending());
        return res;
      }
      // The read-only API for other tools (an ATS), with an API key. See lib/webhooks.ts and docs/API.md.
      if (path.startsWith('/api/v1/')) {
        return await handleApiV1(request, env, path);
      }
      // A company asking for its own Talo workspace (the product page). See lib/workspaces.ts.
      if (path === '/api/signup') {
        return await handleSignupPublic(request, env);
      }
      // A candidate reading their feedback (/feedback/#t=…). See lib/feedback.ts.
      if (path === '/api/feedback') {
        return await handleFeedbackPublic(request, env);
      }
      // A candidate rating the test after submitting. See lib/rating.ts.
      if (path === '/api/rating') {
        return await handleRatingPublic(request, env);
      }
      // Results from the interview tool (ScreenAI), signed with a shared secret.
      if (path === '/api/integrations/interview-tool/result') {
        return await handleInterviewToolWebhook(request, env);
      }
      // The Writers team's candidate page (/writers/) calls /api/writers/candidate/…:
      // the same routes, run with the Writers database (src/lib/teams.ts).
      if (path.startsWith('/api/writers/candidate/') && isMultiTeam(env)) {
        return await handleCandidateRoute(request, teamEnv(env, 'writers'), ctx, path.replace('/api/writers/', '/api/'));
      }
      if (path.startsWith('/api/candidate/')) {
        return await handleCandidateRoute(request, isMultiTeam(env) ? teamEnv(env, 'support') : env, ctx, path);
      }
      // A live coding pad (Support live interviews): the candidate's page /pad/#<token>. See lib/pad.ts.
      if (path.startsWith('/api/pad/')) {
        return await handlePadPublic(request, isMultiTeam(env) ? teamEnv(env, 'support') : env, path);
      }
      // A live interview test (Support): the candidate's page /live/#<token> calls these.
      if (path.startsWith('/api/live/')) {
        if (isDocs(env)) return json({ error: 'Not found' }, { status: 404 });
        return await handleLiveTestRoute(request, isMultiTeam(env) ? teamEnv(env, 'support') : env, path);
      }
      if (path === '/api/health') {
        return json({ ok: true, time: new Date().toISOString() });
      }
      // Everything else is the static frontend (public/), served by the
      // Worker's assets binding — see [assets] in wrangler.toml.
      return await env.ASSETS.fetch(request);
    } catch (err) {
      // Log full detail server-side, but never return internal error text to the
      // client — an unhandled error reaches unauthenticated/candidate callers too,
      // and the message can disclose schema or implementation details.
      console.error('Unhandled error:', err);
      return json({ error: 'Internal error' }, { status: 500 });
    }
  },

  // Daily retention sweep: delete candidate data (and their resume in R2)
  // once it's past DATA_RETENTION_DAYS old. Runs on the cron schedule in
  // wrangler.toml.
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    // The writers site purges set-based (fixed query count) — see purgeExpiredDocs.
    ctx.waitUntil(isDocs(env) ? purgeExpiredDocs(env) : purgeExpiredCandidates(isMultiTeam(env) ? teamEnv(env, 'support') : env));
    // Both teams on one site: the Writers team's data has its own retention sweep.
    if (isMultiTeam(env)) ctx.waitUntil(purgeExpiredDocs(teamEnv(env, 'writers')).catch((err) => console.error('Writers retention purge failed:', err)));
    // Live interviews (Support's database): LIVE_RETENTION_DAYS after the last activity.
    ctx.waitUntil(purgeExpiredLive(isMultiTeam(env) ? teamEnv(env, 'support') : env).catch((err) => console.error('Live retention purge failed:', err)));
    // Old sign-in counters (both sites).
    ctx.waitUntil(purgeRateLimits(env).catch((err) => console.error('rate_limits purge failed:', err)));
    // Finished staff invites (both sites).
    ctx.waitUntil(purgeSigninLeftovers(env));
    // Decided company sign-up requests, after 180 days.
    ctx.waitUntil(purgeSignupRequests(env).catch((err) => console.error('Sign-up request clean-up failed:', err)));
    // Webhook deliveries that failed earlier: a daily retry, on top of the retry after each request.
    for (const t of isMultiTeam(env) ? [teamEnv(env, 'support'), teamEnv(env, 'writers')] : [env]) {
      ctx.waitUntil(dailyWebhooks(t).catch((err) => console.error('Webhook retry failed:', err)));
    }
    // Company workspaces (if on): the same retention, in each company's own database.
    ctx.waitUntil(activeWorkspaceEnvs(env).then(async (list) => {
      for (const w of list) {
        const sup = isMultiTeam(w) ? teamEnv(w, 'support') : w; // a company with a Writers team has two databases
        await purgeExpiredCandidates(sup).catch((err) => console.error(`Workspace ${w.WORKSPACE_SLUG} retention purge failed:`, err));
        if (isMultiTeam(w)) await purgeExpiredDocs(teamEnv(w, 'writers')).catch((err) => console.error(`Workspace ${w.WORKSPACE_SLUG} Writers purge failed:`, err));
        await purgeExpiredLive(sup).catch((err) => console.error(`Workspace ${w.WORKSPACE_SLUG} live purge failed:`, err));
        await purgeSigninLeftovers(w).catch((err) => console.error(`Workspace ${w.WORKSPACE_SLUG} sign-in purge failed:`, err));
        for (const t of isMultiTeam(w) ? [sup, teamEnv(w, 'writers')] : [w]) await dailyWebhooks(t).catch(() => {}); // failed webhook deliveries
      }
    }).catch((err) => console.error('Workspace purges failed:', err)));
  },
};

export async function purgeExpiredCandidates(env: Env): Promise<void> {
  // Set-based, like the writers site's purge: a fixed number of queries however many
  // candidates expire. Compared in SQLite's own date format (the stored one), so
  // nobody is deleted early on the cutoff day.
  const days = Math.max(1, Math.round(Number(env.DATA_RETENTION_DAYS) || 15));
  const age = `-${days} days`;

  // Make sure the Part 3 tables exist before deleting from them — otherwise, on a
  // DB where migration 0008 wasn't applied, the DELETE would throw and abort the
  // whole purge (leaving ALL expired candidate data in place).
  await ensurePart3Schema(env);

  const expired = (await env.DB.prepare("SELECT resume_r2_key FROM candidates WHERE created_at < datetime('now', ?)")
    .bind(age).all<{ resume_r2_key: string | null }>()).results ?? [];
  const keys = expired.map((r) => r.resume_r2_key).filter((k): k is string => !!k);
  // If a resume file can't be deleted, nothing is deleted this run: the rows are
  // what point at the files, so deleting them anyway would leave files no purge can find.
  // Tomorrow's run tries again.
  try {
    // Resume files live in the team's own database (src/lib/files.ts): one statement.
    if (keys.length) {
      await ensureFileTable(env);
      await env.DB.prepare("DELETE FROM resume_files WHERE key IN (SELECT resume_r2_key FROM candidates WHERE created_at < datetime('now', ?))").bind(age).run();
      await deleteFilesInBucket(env, keys); // S3, when files are kept there (lib/files.ts)
    }
    await deleteVideosOlderThan(env, age); // video clips (lib/videos.ts), in S3
  } catch (err) {
    console.error('Retention purge postponed: resume files could not be deleted', err);
    await purgeAudit(env, 'retention_purge_postponed', `${expired.length} candidate(s) older than ${days} days kept until tomorrow: their resume files could not be deleted`);
    return;
  }
  // Every table that holds a candidate's data, so nothing lingers past
  // DATA_RETENTION_DAYS (retention contract). One batch = one transaction.
  const sub = "SELECT id FROM candidates WHERE created_at < datetime('now', ?)";
  // Only tables that exist (one look-up, instead of creating each table first): keeps
  // the purge well inside the Free plan's 50 statements per run.
  const have = new Set(((await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results ?? []).map((r) => r.name));
  const tables = (['candidate_videos', 'code_runs', 'webhook_outbox', 'answer_replays', 'candidate_ratings', 'candidate_feedback', 'interview_slots', 'code_checks', 'interview_handoffs', 'candidate_stage_log', 'candidate_photos', 'candidate_mail', 'candidate_codes', 'interview_questions', 'part3_answers', 'part2_answers', 'part1_answers', 'part3_assignments', 'part2_questions', 'part1_assignments', 'part1_seen', 'attempts'] as string[]).filter((tb) => have.has(tb));
  await env.DB.batch([
    ...tables.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE candidate_id IN (${sub})`).bind(age)),
    // Answer fingerprints (copy check against past drives): the link to the candidate goes; the fingerprint stays for PRINT_DAYS.
    ...(have.has('answer_prints') ? [
      env.DB.prepare(`UPDATE answer_prints SET candidate_id = NULL WHERE candidate_id IN (${sub})`).bind(age),
      env.DB.prepare('DELETE FROM answer_prints WHERE julianday(created_at) < julianday(\'now\') - ?').bind(PRINT_DAYS),
    ] : []),
    env.DB.prepare("DELETE FROM candidates WHERE created_at < datetime('now', ?)").bind(age),
    env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"),
    // The activity log keeps snapshots of deleted candidates (name, email, scores);
    // it follows the same retention period.
    env.DB.prepare("DELETE FROM admin_audit WHERE created_at < datetime('now', ?)").bind(age),
  ]);
  // The Activity log says the sweep ran and what it removed (as the writers' purge does).
  if (expired.length) await purgeAudit(env, 'retention_purge', `${expired.length} candidate(s) older than ${days} days deleted`);
}

/** An Activity log row for the nightly sweep. Best-effort: logging never stops the purge. */
async function purgeAudit(env: Env, action: string, detail: string): Promise<void> {
  try {
    await env.DB.prepare('INSERT INTO admin_audit (id, action, candidate_id, detail) VALUES (?, ?, NULL, ?)')
      .bind(newId('aud'), action, detail.slice(0, 500)).run();
  } catch { /* best effort */ }
}
