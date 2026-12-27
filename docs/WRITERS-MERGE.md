# Moving the Writers team into Talo, and shutting down talo-docs

From 26 Nov 2026 one Talo site serves both hiring teams. The separate writers site
(`talo-docs`) is shut down completely: its Worker is deleted, so its address no longer
exists. Everything writers-related is in the Talo admin (Team → Writers hiring) and
the Writers candidate page on Talo (`/writers/`).

**Nothing is copied and nothing is lost.** The Writers team keeps the database it
always had (`talo-docs-db`), now connected to Talo instead of to `talo-docs`. Every
writers question, student, answer, score, interview guide and setting stays exactly
where it is.

**Resume PDFs are no longer in R2** (R2 is switched off on the account). From this
release each team stores its resume PDFs in its own D1 database (`resume_files`, in
512 KB parts, up to 5 MB a file; `src/lib/files.ts`). PDFs uploaded before this
release are still in the old R2 buckets (`campus-hiring-resumes`, `talo-docs-resumes`)
and Talo can no longer open them: their students' parsed details (name, email,
skills, projects) are kept, but **View resume** says the file is missing, and a
resume that was uploaded but never parsed must be uploaded again. Most of these are
past the 15-day retention anyway. Leave the old buckets alone until you decide.

## What changes for people

| Who | Before | After |
|---|---|---|
| Writers students | `https://talo-docs.hevo-talo.workers.dev/` | `https://talo.hevo-talo.workers.dev/writers/` (the old address no longer exists) |
| Support students | `https://talo.hevo-talo.workers.dev/` | unchanged |
| Writers staff | `talo-docs…/admin/`, a separate account | `talo…/admin/`, then **Writers hiring** at the top of the sidebar. Their writers account comes over on its own the first time anyone uses the new Talo, with the same password. Someone who had accounts on both sites keeps their Talo password and now sees both teams. |
| Support staff | `talo…/admin/` | unchanged; only people added to Writers see the team switcher |

Roles are per team: someone can be a manager in Writers and a panel member in Support.
A manager adds people to their own team in **Access** (invite, or add someone who
already has a Talo account). The main manager (`ADMIN_EMAIL`) manages both teams. The
shared panel login (`PANEL_EMAIL`) is Support only, as the writers site never had one.

## How it works (for engineers)

- One Worker, two databases: `DB` (Support) and `DB_WRITERS` (Writers), plus `RESUMES`
  and `RESUMES_WRITERS`. `src/lib/teams.ts` builds a per-request environment for the
  team, so all the writers code runs unchanged with `TEAM = "docs"`.
- The candidate page for Writers is `public/writers/index.html`; it calls
  `/api/writers/candidate/*`. Each team has its own candidate cookie, so one student
  can sit both tests in one browser.
- Staff accounts, sessions, invites, sign-in codes and sign-in counters live in the
  main database for both teams. `team_members` (main database) holds each person's
  role in each team; the admin session remembers the team being worked in.
- Writers settings that used to be `[env.docs.vars]` are now `WRITERS_<NAME>` in
  `[vars]` (for example `WRITERS_PART1_DURATION_MINUTES = "30"`).
- Runtime schema checks are kept per database, so new columns reach both.
- The nightly job sweeps both teams' old candidates (each with its own retention days).
- `[env.docs]` is gone from `wrangler.toml`: there is no second Worker to deploy.

## Every writers feature, and where it is now

All of these run the same code as on the old site, against the same data. Checked by
`test/teams.test.ts`, the writers tests in `test/docs.test.ts`, and a browser run of
both teams on one local Talo.

| Area | Feature | Now |
|---|---|---|
| Student | Sign in with the resume email; one browser per sitting | `/writers/` |
| Student | Two timed parts: Part 1 closed book (full screen, copy and paste blocked, 10-second return window, exits counted), Part 2 open book (switches logged only) | `/writers/` |
| Student | Server clock with a hard deadline (minutes + 10 for drops), autosave, offline recovery, 30-second sync | `/writers/` |
| Student | Word limits per question with a live count (defaults 500 / 1,000, up to 10,000) | `/writers/` |
| Student | Random questions first, editing tasks always last | `/writers/` |
| Student | Paste and typing signals per question | Writers database `attempt_events` |
| Student | Test opens only when a manager opens it (starts closed) | Writers → Overview → Test status |
| Admin | Assessment length: questions and minutes per part | Writers → Resumes |
| Admin | Assessment settings: two parts, Part 2 count and minutes, chosen questions last, word limit, AI-likelihood on every answer, interview guide | Writers → Resumes |
| Admin | Question bank: Part 1 / Part 2, marks, word limit, every candidate, bulk import, improve with AI, soft delete and restore | Writers → Question bank |
| Admin | Resume upload in chunks of 10, parallel parsing, colleges | Writers → Resumes (files stored in the Writers database) |
| Admin | AI grading per answer with reasons and deductions; AI-likelihood; copied question text earns 0; small batches (Workers Free) | Writers → Overview → Results analysis |
| Admin | Candidate detail with paste and typing signals; manual marks and total | Writers → Overview |
| Admin | Shortlist, reject, interview guide for writers, retake, resume, revoke (always rejects), restore, force submit, delete | Writers → Overview |
| Admin | Writers CSV export (summary and full) | Writers → Overview |
| Admin | Flags and Activity log (the Writers log stays in the Writers database) | Writers → Activity log |
| Admin | Sign-in limits and Lift sign-in pauses | Both teams |
| Admin | Staff: invites, Google sign-in, email codes, join by domain, per-team roles | Writers → Access |
| Data | Retention sweep after 15 days | Nightly, both teams |

## Release steps (you run these; in this order)

Do it when no writers test is running.

1. **Back up both databases**:
   ```bash
   mkdir -p backups
   npx wrangler d1 export talo-docs-db --remote --output backups/talo-docs-db-2026-11-26.sql
   npx wrangler d1 export campus-hiring-assessment-db --remote --output backups/campus-db-2026-11-26.sql
   ```
   Keep the files out of git (they hold student data).
2. **Close the writers test** in the old writers admin (Overview → Test status), so
   nobody starts while the switch happens.
3. **Apply migrations** to both databases (both are now in Talo's config):
   ```bash
   npx wrangler d1 migrations apply campus-hiring-assessment-db --remote
   npx wrangler d1 migrations apply talo-docs-db --remote
   ```
4. **Deploy Talo** with both teams: `npx wrangler deploy`. The output must list
   `env.DB (campus-hiring-assessment-db)` and `env.DB_WRITERS (talo-docs-db)`, and no R2.
5. **Check Talo**:
   - `/admin/` → sign in → switch to **Writers hiring** → the writers students,
     questions and settings are there.
   - A writers staff member signs in with their old writers password.
   - `/writers/` opens the writing test; `/` still opens the support test (since 27 Dec 2026: `/test/`; `/` is the product site).
   - Open the writers test again (Overview → Test status) when you are ready.
6. **Delete the talo-docs Worker** (after step 5 checks out):
   ```bash
   npx wrangler delete talo-docs
   ```
   Answer yes for the Worker `talo-docs` only. This removes the Worker, its address
   (`talo-docs.hevo-talo.workers.dev`), its settings and its secrets. It does not touch
   any database. **Never** delete `talo-docs-db`: it is the Writers team's database in Talo.
   Check: `https://talo-docs.hevo-talo.workers.dev/` no longer opens anything.
7. **Update links** you send to colleges: the writers test is now `…/writers/`.

## Rollback

- Talo: `npx wrangler rollback` to the previous version. The Writers data was never
  moved; if the separate writers site were ever needed again, the release tag
  `writers-v1.4` (or `v1.5.1`) can be deployed with `npx wrangler deploy --env docs`
  from a checkout of that tag (it would need its secrets set again).
- What the new release added (the `team_members` table, `admin_sessions.team`,
  `admin_invites.team`) is ignored by older releases.
