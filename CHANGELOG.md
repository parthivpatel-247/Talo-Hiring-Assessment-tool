# Changelog

What changed in each Talo release, newest first. Each version is a git tag on
`main`; `docs/VERSION-CONTROL.md` explains tags, deploys and rolling back. Dates are
when the tag was made.

## v1.13.3 · Dec 2026

- **Tests on vitest 4** with `@cloudflare/vitest-plugin`, in the same Workers runtime as
  production (they ran on an older runtime date before). `test/fetch-mock.ts` replaces
  the old plugin's `fetchMock`; `test/isolate.ts` empties the databases before each test.
  The configs are now `vitest.config.mts` and `vitest.limits.config.mts`. `.npmrc` sets
  `legacy-peer-deps` (npm can't place vitest 4's optional devtools peers). After pulling:
  `npm ci`.

## v1.13.2 · Dec 2026

- **Single sign-on with a company's own provider** (Access → Single sign-on, owners):
  Microsoft Entra ID, Okta, OneLogin, JumpCloud and others, over OpenID Connect. Staff
  click "Continue with <name>". Only the listed email domains are accepted.
  `docs/SSO.md` (it also says why this is OIDC and not SAML).

## v1.13.1 · Dec 2026

- **Bills for company workspaces** (Platform → Bills). Each company has a plan (fee,
  candidates included, price per extra candidate, price per 1,000 shared AI calls).
  Talo shows each month's figures and amount, gives a CSV, and records months marked
  paid (Talo takes no payments). `docs/WORKSPACES.md`, "Bills".
- A company's new candidates are counted as they are added, so the 15-day clean-up
  no longer gives back part of its monthly allowance.

## v1.13.0 · Dec 2026

- **Data questions (pandas, notebook style).** A Python question with data files: candidates
  see the files and run their pandas code in the browser, split into cells with `# %%`,
  seeing each cell's output. Staff run the candidate's notebook and the reference side by
  side. `docs/QUESTION-AUTHORING.md`, "Data analysis". Once only: `node scripts/fetch-pandas.mjs`,
  then commit `public/vendor/pyodide/*.whl`.

## v1.12.10 · Dec 2026 · security audit run 3

`docs/security-audit/run-3/REPORT.md`. Fixes, each with a test (`test/audit-run3.test.ts`):

- On a site with both teams, a manager resets two-step sign-in only for people in their own team.
- The booking page shows the interviewer's name, never their email.
- Coding-pad links stop working a day after the pad is opened; a closed pad takes no output.
- Workspace sign-up requests: 3 a day per network.
- Code server: 256 MB per program, 4 at a time (`runner/docker-compose.yml`). On a server that is
  already running, copy the file over and run `docker compose up -d`.

## v1.12.9 · Dec 2026

- **Site check** (Access, managers): the version and what the site is set up with, plus
  live tests of the AI (it says which model answered, and warns when the fallback did)
  and of the code-running server. `scripts/smoke-site.mjs` checks a deployed site from
  outside. `docs/GO-LIVE.md` has the after-deploy routine.
- `package.json` carries the real version (it said 1.5.1).
- **Code server in one command:** `runner/setup.sh` sets up a fresh Ubuntu VM (Docker,
  swap, Piston, Caddy, the languages, a check of each) and prints the two secrets for
  Talo. `docs/CODE-RUNNER.md` has the Google Cloud free-VM steps.

## v1.12.8 · Dec 2026

- **A Writers team for a company:** Platform → **Add a Writers team** gives a company the
  Writers test on a second database (`DB_CW_*`), with its first manager as owner of both
  teams (`docs/WORKSPACES.md`). Company settings and staff stay in the main database.
- Company workspaces also retry failed webhook deliveries in the daily job.

## v1.12.7 · Dec 2026

- **Google sign-in on company hosts:** company staff can use Continue with Google through
  one address registered in Google (Hevo's host forwards the answer to the right company,
  signed). Off until `WORKSPACE_GOOGLE` and `GOOGLE_RELAY_HOST` are set
  (`docs/WORKSPACES.md`).

## v1.12.6 · Dec 2026

Fixes from a review of v1.11.1–v1.12.5:

- A video clip sent without a size is read only up to its limit (it was read whole first).
- The API refuses a broken `cursor` with 400 (it gave a server error).
- The coding pad notes "the candidate is here" at most every 5 seconds, not on every
  poll: about 2,500 fewer D1 writes per hour of interview.
- The Platform page reads each company's usage in one query, so many companies stay
  inside the per-request limit.
- Docs: where page security headers live (README), and the up-to-date list of columns
  and tables the Worker adds itself (`docs/VERSION-CONTROL.md`).

## v1.12.5 · Dec 2026

- **AI model:** `gpt-6-luna`, OpenAI's replacement for `gpt-4o-mini` (shut down on
  14 Jan 2027), with `gpt-4o-mini` as a fallback until then. Talo also retries without
  a temperature or seed a model refuses.
- **Accessibility:** the candidate pages and main admin screens pass an axe-core scan
  (WCAG 2.1 AA): a main landmark, zoom allowed on phones, heading order, labels on admin
  controls, readable dimmed settings.
- **Typing replay on Writers,** both parts.
- **Gmail as a company's own sender** (Workspace settings).
- **Guides:** `docs/TESTING.md`, `docs/QUESTION-AUTHORING.md`, `docs/COSTS.md`.

## v1.12.4 · Dec 2026

- **Files in Amazon S3** (`FILE_STORE = "s3"`, `docs/STORAGE.md`): new resumes go to an S3
  bucket instead of D1; older files keep working and can be moved over; deletes and the
  15-day clean-up clear the bucket too.
- **Video clips** (with S3 and the photo check on): a 10-second camera clip, no sound, at
  each photo moment; staff watch them on the candidate's page.

## v1.12.3 · Dec 2026

- **Live coding pad** (Support live interviews): the interviewer opens a pad for a live
  candidate and sends a link; both type in one editor, with a "pen" so they never
  overwrite each other, and Run for Python and JavaScript (any language with the
  code-running server). Works on the Workers Free plan (polling, no Durable Objects).
  Kept and deleted with the live candidate.

## v1.12.2 · Dec 2026

- **Draft questions with AI** (Question bank, Support managers): original questions with a
  model answer and tags, for any type including multiple choice. Drafts never reach a
  candidate until a manager approves them.
- **SQL questions that change data** (`INSERT`, `UPDATE`, `DELETE`): candidates' Run shows
  the tables afterwards, and the hidden-test check compares the end state of every table
  with the model answer's.

## v1.12.1 · Dec 2026

- **Interview tool receiving end** (`integrations/interview-tool-receiver/`): ready-to-add
  code for `hevoio/hire-interview-tool` that takes Talo's Send (one interview per
  candidate, even if sent twice) and sends signed results back. Talo's tests check its
  real handoff against it.

## v1.12.0 · Dec 2026

- **Run code in any language** on Hevo's own code-running server (Piston, free to host;
  `docs/CODE-RUNNER.md`, kit in `runner/`): candidates run Java, C++, Go, C#, Kotlin,
  Ruby, TypeScript and C answers on input or on the question's examples; staff check them
  on hidden program tests after the test, and the grader gets the result. Off until
  `CODE_RUNNER_URL` and `CODE_RUNNER_KEY` are set.

## v1.11.9 · Dec 2026

- **Company workspaces switched on** (live once `WORKSPACE_BASE_DOMAIN` is set):
  - a **Platform** page in admin for Talo's owner: companies, their use this month,
    limits, pause/resume and manager invites;
  - **sign-up requests** from the product page ("Use Talo for your company"), approved
    or declined on the Platform page;
  - a **pool of ready databases**: approving gives the company the next free one and
    emails its first manager an invite;
  - **limits per company**: new candidates a month, staff, and AI calls on Hevo's shared
    key. See `docs/WORKSPACES.md`.

## v1.11.8 · Dec 2026

- **API keys and webhooks (for an ATS):** managers create read-only API keys
  (`GET /api/v1/candidates`, `/api/v1/candidates/:id`) and signed webhooks for graded,
  shortlisted/rejected, stage changes and interview bookings, in Access → API and
  webhooks. Failed deliveries are retried. See `docs/API.md`.

## v1.11.7 · Dec 2026

- **Gmail as the email sender:** `EMAIL_PROVIDER=gmail` sends invites, codes and candidate
  emails from a Hevo mailbox through the Gmail API (a refresh token for that mailbox, or
  a service account). Setup steps in `docs/GO-LIVE.md`.

## v1.11.6 · Dec 2026

- **Copy check against past drives:** Similar answers now also lists answers close to one
  from an earlier drive. Only a fingerprint of each answer (not the answer) is kept after
  the 15-day clean-up, for 2 years, with the college and month.

## v1.11.5 · Dec 2026

- **Typing replay (Support, Part 1):** see how an answer was written, edit by edit, with
  large inserts marked. Recorded with the usual autosave: no extra requests.

## v1.11.4 · Dec 2026

- **Panel report:** one printable page per candidate for the interview panel (marks,
  hidden tests, code quality, integrity, interview guide), saved as PDF from the browser.

## v1.11.3 · Dec 2026

- **Code quality score (Python):** each hidden-test run also scores the code 0–5 with
  notes (bug risks, complexity, clarity, style), shown to staff on the answer.
- The daily 15-day clean-up now uses about 25 database steps instead of over 50 (it no
  longer creates every table before deleting), so it stays under the Free plan's limit.

## v1.11.2 · Dec 2026

- **Hidden tests for JavaScript and SQL:** JavaScript DSA answers run on the test inputs
  (expected values from the Python model answer); SQL answers run on the sample tables
  and on hidden datasets, against the model answer. Results go to the grader as for
  Python.

## v1.11.1 · Dec 2026

- **Two-step for everyone:** the rule can now be optional, required for managers, or
  required for everyone.
- **Candidates rate the test:** 1–5 stars and a comment after submitting; the average
  and comments are in Question insights.
- Deleting a candidate uses far fewer database steps (40 down to 23), leaving room under
  the Free plan's limit.

## v1.11.0 · Dec 2026

- **Two-step sign-in for staff:** authenticator-app codes with backup codes. It can be
  required for managers, and a manager can turn it off for someone who lost their phone.

## v1.10.3 · Dec 2026

- **Candidate feedback:** AI-written feedback per graded candidate, editable, and shared
  as a private page they can print. It shows levels, never marks.

## v1.10.2 · Dec 2026

- **Test schedule:** set when the test opens and closes, and it happens by itself.
  Early students are told the opening time.
- **Extra time:** give a candidate +10% to +100% on every part they start.

## v1.10.1 · Dec 2026

- **Test room:** a live page for drive day showing who is in the test, their time left,
  connection, progress, leaving the test and pastes. Managers can give one candidate or
  everyone more time.

## v1.10.0 · Dec 2026

- **Interview slot booking:** managers add slots; shortlisted candidates get a private
  link to pick, change or cancel a time; booking moves them to Interview and emails both
  sides.

## v1.9.9 · Dec 2026

- **Topic tags and paper rules:** tag questions by topic and difficulty, and set rules
  such as "1 SQL · easy + 1 SQL · hard · joins" so every candidate's paper is balanced.

## v1.9.8 · Dec 2026

- **Auto-check on hidden tests:** Python answers run on their question's test inputs in
  a staff member's browser before grading; the pass count goes to the AI grader as
  evidence and shows on the candidate's page.

## v1.9.7 · Dec 2026

- **Similar answers** (Overview): pairs and groups of candidates whose answers to the
  same question are close, code compared even with variables renamed, standard answers
  ignored; compared in the staff member's browser.

## v1.9.6 · Dec 2026

- **DSA answers in any language:** Python, Java, C++, C, JavaScript, TypeScript, C#, Go,
  Kotlin, Ruby or plain text, picked in the editor, highlighted, saved with the answer,
  shown to staff and in the CSV, and given to the AI grader.
- **Run for JavaScript** (when "Candidates can run their code" is on), in a worker with
  no network. Java, C++ and the others are not run (see README).

## v1.9.5 · Dec 2026

- **Code editor** for SQL and Python answers: highlighting, line numbers, indenting,
  brackets, comments. Staff see the answers highlighted too.
- **Candidates can run their code** (Assessment settings, off by default): SQL runs on
  the sample tables, Python shows its output. No marking.
- The candidate pages load the latest stylesheet (its version hadn't changed since
  the Run on the examples styles were added).

## v1.9.4 · Dec 2026

- **System check page** (`/check/`): students check their browser, screen, cookies,
  connection, full screen, camera (if the photo check is on) and the Python runner
  before the test. Linked from the sign-in pages.

## v1.9.3 · Dec 2026

- **Bulk actions:** tick candidates, or select the top N by total, then Shortlist,
  Reject or Move to a stage in one go (up to 200), with a confirm that names them.

## v1.9.2 · Dec 2026

- **Company settings for workspaces** (still switched off overall): each company's own
  OpenAI key and email sender (stored encrypted), its logo and name on its pages, and
  its host opening on sign-in. Hevo's AI key is no longer lent to companies unless
  `WORKSPACE_SHARED_AI = "true"`.

## v1.9.1 · Dec 2026

- **Run on the examples:** candidates can run their Python answer on a question's
  examples during the test, in their own browser (a new field on Python and DSA
  questions; off when empty). Staff-only test inputs stay staff-only.

## v1.9.0 · Dec 2026

- **Stage emails:** Interview invite, Offer and Not selected, with editable texts. The
  interview invite is sent from the candidate's page with the time and meeting link
  typed there (Send again for a new time); the others can also go in bulk.
- Every https link in a candidate email is now clickable (not only the test link).

## v1.8.9 · Dec 2026

- **Hiring funnel** page: how many candidates reached each step from upload to hire,
  by college, with drop-off, outcomes and days in each stage, and a CSV.

## v1.8.8 · Dec 2026

- **Company workspaces** (switched off): a database and host per outside company,
  with Hevo-only settings kept out, a platform API to register companies and invite
  their first manager, and the nightly clean-up per company. `docs/WORKSPACES.md`.
- Staff sign-in now prepares each database's session table on its own (it was done
  once per Worker instance, which a second database would have missed).

## v1.8.7 · Dec 2026

- **Interview tool handoff** (off until three secrets are set): send a shortlisted
  candidate to ScreenAI from their page; its signed results (status, score, verdict,
  report link) show on the page. `docs/INTERVIEW-TOOL-API.md` is the contract the
  interview tool needs to implement.

## v1.8.6 · Dec 2026

- **Hiring stages:** Interview, Offer, Hired, Not selected and Withdrew after Shortlist,
  with a note and a history of who moved whom and when; a **Hiring board** with a
  column per stage; stage filters; exports show the stage.

## v1.8.5 · Dec 2026

- **Python check:** under a Python answer, run the candidate's function on the
  question's test inputs (a new admin-only field) and compare it with the model answer,
  in the reviewer's browser with no network. Enrich all fills test inputs for Python
  questions without changing anything candidates see.
- The photo-check thumbnails now have their border (a missing colour name).

## v1.8.4 · Dec 2026

- **Photo check** (off by default; decide on its use first): one photo at the start and
  up to two at random, with the candidate told first and free to refuse; shown on the
  candidate's page; deleted with the candidate. Camera allowed only on the test pages.

## v1.8.3 · Dec 2026

- **SQL check** in candidate detail (Support): run an SQL answer on the question's sample
  tables in your browser (SQLite, sandboxed, 3-second limit) and see it next to the
  expected output. A hint for the reviewer, not a mark.

## v1.8.2 · Dec 2026

- **Question insights** on the Question bank page (both teams): use, average score,
  blanks and separation per question, with flags, and results by college.

## v1.8.1 · Dec 2026

- `docs/GO-LIVE.md`: backups and undo (D1 Time Travel, exports), Resend email setup,
  trying risky changes on staging, the new `/test/` link, and moving the repo and
  hosting to Hevo's accounts (backup files are already git-ignored).

## v1.8.0 · Dec 2026

- **Product site at `/`**: what Talo is, how a drive works, the teams, privacy, and
  candidates' questions, in the Ledger look, light and dark, desktop and phone.
- **The Support candidate page moved to `/test/`.** The site's first button is "Take
  your assessment", for anyone with an old link; invite emails link to `/test/`.
  `/writers/`, `/admin/` and `/live/` are unchanged.

## v1.7.11 · Dec 2026

- **Multiple-choice questions** on the Support test (type MCQ): 2 to 6 options, one
  right answer, marked instantly with no AI cost, counted in Assessment length (0 by
  default), in the export and the interview guide as the chosen option. The first one
  rebuilds the question bank's table once to allow the new type (every row, column,
  index and trigger kept, in one transaction).

## v1.7.10 · Dec 2026

- **Code at sign-in** for candidates (both teams, a switch in Overview → Emails to
  candidates): a 6-digit code emailed to the student, once, for 10 minutes. Closes the
  gap where someone who knew a student's email could start their test.
- The limits suite's tool timeout comes from a test file running past about 30
  seconds; the Writers file is now shorter (6 of 6 clean runs without a retry).

## v1.7.9 · Dec 2026

- **Live-interview retention:** a live candidate and all their data is deleted 180
  days after the last activity on them (`LIVE_RETENTION_DAYS`), unless a manager ticks
  **Keep**. The candidate's page shows the date; the Activity log records each run.

## v1.7.8 · Dec 2026

- **Emails to candidates** (Overview, managers, both teams): invite, reminder, and the
  result (shortlisted or not selected), with editable texts and a preview. Each email
  goes to a student once, in batches inside the Free plan's limits, through the same
  email provider as staff sign-in. README, "Emails to candidates".

## v1.7.7 · Dec 2026

- **Staging site**: `talo-staging.hevo-talo.workers.dev`, with its own databases,
  secrets and counters (`[env.staging]` in `wrangler.toml`; README, "Staging").
  `npm run migrate:staging` and `npm run deploy:staging`; `npm run deploy` deploys
  production without Wrangler's multiple-environments note.
- Staging's settings are generated from production's (`scripts/staging-config.mjs`);
  `npm test` fails if they differ.
- The limits suite reruns only when the test tool itself stops with
  `Timeout calling "onTaskUpdate"` and no test failed (`scripts/test-limits.mjs`).

## v1.7.6 · Dec 2026

- New guides: `docs/ADMIN-GUIDE.md` (running a drive), `docs/CANDIDATE-GUIDE.md`
  (what candidates can expect, ready to send), `docs/PRIVACY.md` (what Talo keeps and
  for how long), and this changelog.
- Removing a live-interview candidate also removes the log of AI calls made for them
  (their resume probes and suggested marks), which was left behind before.

## v1.7.5 · Dec 2026

- A candidate's first "prepare" call on Support sends 25 database queries instead of
  40: one read of the question pool for all four types, and the set written in single
  statements, as the Writers test already does.

## v1.7.4 · 27 Dec 2026

- **Support stays inside the Workers Free plan's 50 database queries per request**,
  measured on a 100-candidate cohort by a new check (`test-limits/support-limits.test.ts`).
  - CSV exports read the whole cohort in a few queries (summary: 404 queries → 8;
    full: 704 → 12). The files are unchanged.
  - Support has its own batch sizes in `wrangler.toml`: 2 candidates per grading
    call (was 4, 57 queries), 10 files per upload (was 20), 4 resumes per parse call.

## v1.7.3 · 27 Dec 2026

- **Tests run on every push** (GitHub Actions): typecheck, Worker tests, the Free-plan
  limits check and the browser tests. No secrets, no deploys.
- Fixed the random "Network connection lost" test failures: the test runtime closed
  idle connections after 5 seconds (`test/global-setup.ts`).
- `npm ci` no longer needs `--legacy-peer-deps`.

## v1.7.2 · 27 Dec 2026

- The Support nightly clean-up writes to the **Activity log** (`retention_purge`), and
  says so when it has to wait a day (`retention_purge_postponed`).
- Browser tests brought up to date and made self-contained (no `.dev.vars` needed).

## v1.7.1 · 26 Dec 2026

- A candidate whose question set can't be drawn (too few questions in the bank) sees
  "Your assessment is not ready yet. Please tell the invigilator." instead of
  "Internal error", and **Overview** warns managers before the drive.

## v1.7.0 · 24 Dec 2026

- **Ledger redesign** of every page: light by default (dark kept), IBM Plex fonts,
  admin sidebar, Live interviews tabs, a marking page of its own.

## v1.6.9 · 24 Dec 2026

- Live interviews, phase 4: **marking** per case, AI suggested marks (with quotes
  checked against the answer), verdicts with blind marking, the manager's decision,
  and a CSV export.

## v1.6.8 · 24 Dec 2026

- Live interviews, phase 3: **the live test**. A 48-hour link per candidate, one clock
  for all cases, copy and paste blocked and recorded, and a watch view for the
  interviewer (add time, swap a case, close or revoke).

## v1.6.7 · 24 Dec 2026

- Live interviews, phase 2: **candidates** with a hiring role, an interviewer, a focus
  note and a resume; AI resume probes; interviewers see only their own candidates.

## v1.6.6 · 24 Dec 2026

- Live interviews, phase 1: **hiring roles**, the Touchstone **case bank** and editable
  AI prompts, under Support.
- Tests: the test runtime's date is pinned and vitest is held at 3.1, so runs are quiet.

## v1.6.5 · 24 Dec 2026

- Team-only access, and two more roles: **Owner** (every team) and **Interviewer**
  (view only).

## v1.6.4 · 24 Dec 2026

- People join from an invite by **setting their own password**; managers can send a
  one-use **password reset link**.

## v1.6.3 · 26 Nov 2026

- **Access** page redesigned: team and role chips, a people table, add-people tabs.

## v1.6.2 · 26 Nov 2026

- The old `talo-docs` site is shut down completely; the Writers team lives only on Talo.

## v1.6.1 · 26 Nov 2026

- Resume PDFs are stored in D1 (no R2 bucket needed).

## v1.6.0 · 26 Nov 2026

- **Both teams on one Talo** (Support at `/`, Writers at `/writers/`), each with its own
  database.
- **Staff sign-in**: Google, invites, emailed codes, and joining by company email domain.
- Revoke access always marks the candidate Rejected.

## v1.5.1 · 29 Oct 2026

- Security audit run 2: the shared panel password retired in favour of named accounts,
  decisions after a revoke, pinned Part 2 questions, sign-in limiter keys, and hardening.

## v1.5 · 28 Oct 2026

- Support site brought level with the Writers site.
- Both sites: **tab-switch counts**, **manual marks**, and revoke can also reject.
- README for both sites, version-control notes, candidate data kept out of git.

## Writers v1 to v1.4 · 21 Oct 2026

- The Writers / documentation hiring site (`talo-docs`), its Free-plan budget, two
  security re-audits, sign-in limits and per-request ceilings.

## v1 · 20 Oct 2026

- The Support campus assessment as first deployed (tag `v1-production-2026-10-20`).
