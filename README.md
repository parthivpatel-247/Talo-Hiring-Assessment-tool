# Talo · Campus Hiring Assessment (Hevo Data)

Talo runs Hevo's campus hiring drives end to end: upload the shortlisted
students' resumes, let them take a proctored, timed test, grade the answers with
AI, review and adjust the marks, shortlist, and prepare interview questions.

One site serves **two hiring teams**. Each team keeps its own database and resume
storage, so the teams never see each other's students; staff have one account and
switch team in the admin:

| Team | Who | Test | Candidate page | Data |
|---|---|---|---|---|
| Support | Customer support / engineering | One closed-book section: SQL, Python, DSA and real-world scenario questions, drawn per candidate from the bank; live interviews for experienced hires | `/test/` | `campus-hiring-assessment-db` |
| Writers | Documentation / technical writers | Part 1 closed book (grammar and editing), Part 2 open book (a writing task with a reference PRD) | `/writers/` | `talo-docs-db` |

Until 26 Nov 2026 the Writers team had its own site, `talo-docs`; it has been shut
down and deleted (see `docs/WRITERS-MERGE.md`). How the two teams share one Worker:
`src/lib/teams.ts`.

## Features

**Candidates**
- Sign in with the email on their resume. One browser per sitting: once a test
  starts, only that browser can continue.
- Full-screen, closed-book test: copy, paste and right-click blocked; leaving the
  page (tab or window switch, full-screen exit) gives a 10-second return window,
  then the test is submitted. Every exit is counted.
- Server-side clock with a hard end time; answers save automatically; the clock
  pauses during a dropped connection and resumes by itself.
- Questions are sent only once the clock is running. Model answers, rubrics and
  scores never reach the candidate's browser.

**Hiring team (`/admin/`)**
- Accounts with two roles: manager (everything) and panel member (view, grade,
  shortlist). Every sign-in is a named account; sign-in limits and pauses protect
  against guessing.
- Staff sign-in with a password, with Google and with one-time email codes (the
  last two optional), and invite links: a manager invites someone by email from
  **Access**, and they join by setting their own name and password on the link's
  page (or with Google or an emailed code for that email). A manager can also send
  a one-use **password reset link**. See "Invites and reset links" below.
- Resumes: upload PDFs, parse emails and names with AI (in parallel), fix an email
  by hand, assign colleges.
- Question bank: add, bulk-import (JSON), edit marks, enable/disable, soft delete
  and restore, and mark questions **Every candidate** (always in the set; the rest
  are drawn by least-used rotation, so the bank is used evenly).
- **Multiple choice** (Support, type MCQ): 2 to 6 options and one right answer, marked
  instantly with no AI call. Candidates see the options, never which is right. Set how
  many each candidate gets in Assessment length (MCQ, 0 by default). Bulk import:
  `{"category":"mcq","prompt":"…","options":["…","…"],"correct":1}` (`correct` counts
  from 0). Part 1 only. The first multiple-choice question rebuilds the bank's table once
  to allow the new type, keeping every row, column, index and trigger in one
  transaction (`src/lib/mcq.ts`); try it on staging first.
- Assessment length: questions and minutes per part (writers) or per question type
  (support), applied to candidates who start after the change. Open and close the
  test.
- Candidates dashboard: status, scores, **tab-switch counts**, filters and sorting;
  Resume (same questions and answers, fresh clock), Retake (new questions), Force
  submit, **Revoke access** (which also marks the candidate Rejected),
  Restore access, Shortlist, Reject, Delete.
- Grading: AI marks each answer as a whole with reasons and deductions (writers:
  against the author's model answer and marking guidance; copied question text
  earns nothing). On Part 2 of the writers test, an AI-likelihood estimate is shown
  to the panel only and never changes marks.
- **Manual marks**: managers can change one answer's marks or a candidate's final
  total, with a reason. The AI's marks stay visible, the manual mark counts
  everywhere, and grading again never overwrites it.
- **Photo check** (both teams, **off** until a manager turns it on in Resumes → Photo
  check; decide first whether Hevo may use it, see `docs/PRIVACY.md`): candidates are
  told before they begin and asked for the camera before full screen; one 320×240 photo
  at the start and up to two at random times, shown on the candidate's page to that
  team only, deleted with the candidate. No camera or not allowed: the test goes on
  and the panel sees "no photo". The camera is allowed only on `/test/` and
  `/writers/` (`public/_headers`). Code: `src/lib/photos.ts`.
- **SQL check** (Support, candidate detail): **Run against the sample tables** under an
  SQL answer runs it on the question's sample data in the staff member's own browser
  (SQLite in a Web Worker, stopped after 3 seconds; nothing runs on the server or is
  saved) and shows the result next to the expected output, with "matches" or what
  differs. A hint for the reviewer, never a mark: SQLite differs a little from MySQL and
  PostgreSQL. Code: `public/admin/sqlcheck.js`; SQLite is sql.js 1.17.0 (MIT,
  `public/vendor/sqljs/`); WebAssembly is allowed only there and for the Python check.
- **Code editor** (Support, Part 1, SQL / Python / DSA answers): the answer box becomes a
  small code editor: highlighting, line numbers, Tab / Shift+Tab indent (Esc then Tab
  leaves it), auto-indent after `:`, closing brackets and quotes, Ctrl+/ comments, with
  undo kept. The textarea stays the real input, so autosave, the word limit and the
  copy/paste rules are unchanged. Staff see the same highlighting on the candidate's
  page. Code: `public/editor/code-editor.js`.
- **Any language for DSA answers** (Support, Part 1): the editor's language picker offers
  Python, Java, C++, C, JavaScript, TypeScript, C#, Go, Kotlin, Ruby and plain text /
  pseudocode, each highlighted with its own keywords, comments and indent rules. The
  choice is saved with the answer (`part1_answers.code_lang`), shown to staff and in the
  full CSV, and given to the AI grader ("any language is allowed"). Python and SQL
  questions stay in their language. Running: Python, JavaScript and SQL only (see
  below); other languages are saved and marked, not run. Code: `src/lib/code-langs.ts`.
- **Candidates can run their code** (Support, Assessment settings, **off** by default):
  a **Run** button under SQL answers runs the query on the question's sample tables
  (SQLite) and shows the rows; under Python answers it shows what the code prints, or
  its error (Pyodide, about 13 MB the first time); under a DSA answer in JavaScript it
  shows what it logs (a Web Worker with no network: `public/jsrun/`). Java, C++, C and the
  others can't run in a browser without a ~100 MB compiler download, so they aren't run.
  In the candidate's browser; it never
  says whether the answer is right and changes no marks.
- **Run on the examples** (Support, Part 1, Python and DSA questions with examples):
  candidates run their own code during the test on the examples the question shows
  (**Examples candidates can run**, a field on the question, each line
  `args -> expected`). It runs in their browser with the same runner as the Python check
  (`public/pycheck/`), saves nothing and changes no marks. Staff-only test inputs and
  the model answer never reach them. First run downloads Python (about 13 MB, cached):
  on a busy campus network, have a few students try it before the drive.
- **Python check** (Support, candidate detail): **Run the tests (Python)** under a Python
  answer (or a DSA answer written in Python) calls the candidate's function with each of
  the question's **test inputs** and compares it with what the model answer returns
  (or with a value given as `args -> expected`): matches, printed instead of returned,
  same items in another order, different, or the error and line. Test inputs are an
  admin-only field on Python and DSA questions (Question bank; Enrich all fills them for
  Python questions without touching what candidates see). It runs Python (Pyodide 314.0.8,
  MPL-2.0, `public/vendor/pyodide/`, about 13 MB, cached after the first run) in the
  staff member's browser: a fresh Web Worker each run, with every network and
  script-loading function removed before the answer runs, stopped after 5 seconds.
  Nothing runs on the server. A hint, never a mark. Code: `public/pycheck/run.js`,
  `public/pycheck/`, `src/lib/pycheck.ts`.
- **Hiring funnel** (both teams, every staff role; nav → Hiring funnel): how many
  candidates reached each step (uploaded, started, submitted, shortlisted, interview,
  offer, hired), the share from each step to the next, outcomes (rejected, not selected,
  withdrew), average days in the shortlisted, interview and offer stages, and the same
  by college, with a CSV. Counts are cumulative and use the stage history, so a
  candidate rejected after an interview still counts as interviewed. Two queries
  however many candidates. Code: `src/routes/admin-funnel.ts`.
- **Company workspaces** (outside companies; switched on, **live once `WORKSPACE_BASE_DOMAIN` is set**):
  each company gets its own D1 database (bound as `DB_CO_<NAME>`) and host
  (`<slug>.<WORKSPACE_BASE_DOMAIN>`); a request on that host runs entirely in the
  company's database, with Hevo's own logins, email sender, Google sign-in, Writers and
  interview tool removed. Hevo's platform admin registers companies and invites their
  first manager on the **Platform** page (owner only) or through `/api/platform/*`
  (`PLATFORM_KEY`). Companies can ask from the product page; approving one gives it the
  next free database from a pool and invites its first manager. Each company has limits
  (new candidates a month, staff, AI calls on Hevo's shared key; `src/lib/workspace-limits.ts`). Each company sets its own
  OpenAI key, email sender and logo (Workspace settings; keys encrypted in its database,
  `src/lib/workspace-settings.ts`), and its host opens on sign-in. Design, limits and steps:
  `docs/WORKSPACES.md`. Code: `src/lib/workspaces.ts`.
- **Interview tool handoff** (both teams, **off** until `INTERVIEW_TOOL_URL`,
  `INTERVIEW_TOOL_KEY` and `INTERVIEW_TOOL_WEBHOOK_SECRET` are set as secrets): a manager
  sends a shortlisted candidate to Hevo's interview tool (ScreenAI) from their page;
  Talo posts their details, resume and marks (idempotent per candidate), moves them to
  Interview, and shows the tool's status, score, verdict and report link as signed
  results come back to `/api/integrations/interview-tool/result`. The interview tool's
  side isn't built yet: `docs/INTERVIEW-TOOL-API.md` is its contract. Code:
  `src/lib/interview-tool.ts`.
- **System check page** (`/check/`, and `/check/?team=writers`; no sign-in): students
  check their computer days before the test: browser (desktop, recent), screen size,
  cookies, connection to Talo (round trips and a short download), full screen, the
  camera if the photo check is on, and optionally the Python runner (13 MB). Nothing is
  saved. Linked from both sign-in pages. Code: `public/check/`.
- **Test room** (both teams, left menu): everyone in the test right now, with time
  left, last check-in (connection lost = clock paused), answered count, times they left
  the test and pastes; refreshes every 10 s. Managers give **+5 / +10 min** to one
  candidate or more time to everyone (the clock and the hard end time move together);
  open or close the test from the same page. Code: `src/routes/admin-proctor.ts`,
  `public/admin/room.js`.
- **Test schedule and extra time** (both teams): under **Overview → Test status** a
  manager can set when the test opens and closes for starting (settings key
  `<open key>_window`); while set, it decides, and the Open / Close buttons replace it.
  A candidate who comes early is told when it opens. **Extra time** on a candidate's
  page (+10% to +100%, column `candidates.extra_time_pct`) lengthens the clock and the
  hard end time of each part they start. Code: `src/lib/schedule.ts`.
- **Candidate feedback** (both teams): after grading, a manager has the AI write short
  feedback per candidate (summary, what went well, what to work on, a level per section:
  Strong / Good / Developing / Needs work), edits it, and copies or emails a private
  link (`/feedback/#t=…`, signed, 30 days). The candidate page never shows marks,
  answers, rubrics or model answers. Bulk: **Overview → Write feedback for graded**.
  Code: `src/lib/feedback.ts`, `public/feedback/`.
- **Two-step sign-in for staff**: an authenticator-app code (TOTP, RFC 6238) after a
  password, email-code or reset-link sign-in, with 10 one-time backup codes. Each person
  turns it on from the left menu; a manager can require it for managers or for everyone
  (Access → Sign-in options) and turn it off for someone who lost their phone. Google sign-in
  doesn't ask (Google has its own). Between the password and the code the browser holds
  a signed 10-minute ticket, never a session. Secrets are stored encrypted (AES-GCM, key
  derived from `SESSION_SECRET`), each code works once, and 5 wrong codes pause two-step
  for that account for 15 minutes. The QR code is drawn in the browser with
  qrcode-generator 1.4.4 (MIT, `public/vendor/qrcode/`). Code: `src/lib/twostep.ts`,
  `public/admin/twostep.js`. **If the only manager is locked out** (no phone, no backup
  codes), the owner can remove their two-step from a terminal:
  `npx wrangler d1 execute <database> --remote --command "DELETE FROM admin_totp WHERE user_id = (SELECT id FROM admin_users WHERE email = 'name@company.com')"`.
  Changing `SESSION_SECRET` also makes every stored secret unreadable, so everyone with
  two-step on has to set it up again (a manager turns it off for them first).
- **Typing replay** (Support, Part 1, staff): the test page samples each answer every
  2 seconds and records one edit when it changed (where, how much was replaced, the new
  text). Edits ride along with the usual 15-second autosave, so there are no extra
  requests or rows: they are appended to the answer (`part1_answers.replay`, up to
  200 KB) and go when the answer goes. **Typing replay** on the answer rebuilds it edit
  by edit (slider and Play, time since the part started); an edit that adds over 80
  characters at once is marked, since Part 1 blocks pasting. Code: `src/lib/replay.ts`.
- **Panel report** (both teams, staff): **Panel report** next to a candidate's name
  opens one printable page for the interview panel, with status, total, resume skills,
  booked interview time, marks per question (with hidden tests and code quality),
  integrity (times they left the test, pastes) and the interview guide. Built in the
  browser from the candidate's page; print it or save it as PDF. It holds marks and
  model answers, so it's for staff only.
- **Candidates rate the test** (both teams): after submitting, 1–5 stars and an optional
  comment, once (a second rating replaces the first). The page gets a signed token when
  Part 1 starts, since the sign-in ends at submit. Staff see the average, the spread and
  recent comments in Question bank → Question insights. Code: `src/lib/rating.ts`.
- **Interview slot booking** (both teams): managers add interview slots on the
  Overview (start, length, how many back to back, interviewer, place or meeting link);
  on a shortlisted candidate's page, **Copy / Email booking link** gives them a private
  link (`/book/#t=…`, signed, 14 days) to pick a free slot, change it or cancel (up to
  2 hours before). Booking moves them to Interview and emails the candidate and an
  interviewer given as an email address (if email is set up). Removing a booked slot
  tells the candidate. Times are stored in UTC, shown in each viewer's time zone, and
  in emails in `TIME_ZONE` (default Asia/Kolkata). Code: `src/lib/booking.ts`,
  `public/book/`.
- **Topic tags and paper rules** (Support, Part 1): questions carry a difficulty and up
  to 8 topic tags (set when adding, in the question's View, or in Bulk import as
  `tags`). **Resumes → Paper rules** sets constraints inside Assessment length, e.g.
  "1 SQL · easy" and "1 SQL · hard · joins": each candidate's paper meets every rule for
  a type first ("Every candidate" questions count toward a rule they match), then the
  rest of the type is drawn by the usual least-used rotation. Rules can't add up to more
  than a type's count (and the count can't drop below them); a rule with too few
  matching active questions is shown in red, and candidates can't start until it's met.
  Code: `src/lib/paper-rules.ts`, `src/lib/randomize.ts`.
- **Auto-check on hidden tests** (Support): **Check code on hidden tests** (Overview,
  Results analysis; also offered when you press Analyze) runs every finished Python
  answer (Python questions, and DSA answers in Python) on its question's staff-only test
  inputs, in the staff member's browser (Pyodide, a fresh sandboxed worker per answer,
  three at a time), and stores passed/total per answer version (`code_checks`). Grading
  gives the AI the result ("3 of 4 hidden test inputs gave the model answer's result",
  per test) as evidence; the candidate's page shows **Hidden tests 3/4**. Running the
  Python check on a candidate's page saves its result the same way. A changed answer
  (Resume, Retake) needs checking again. Code: `src/routes/admin-codecheck.ts`.
  **JavaScript and SQL too:** DSA answers written in JavaScript run on the same test
  inputs; the expected values come from running the Python model answer, and the
  candidate's function (matched to the model answer's name, `two_sum` ↔ `twoSum`) runs
  in the locked-down JavaScript worker. SQL answers run on the sample tables and on each
  **hidden dataset** (Question bank → View → Hidden datasets: Markdown tables like the
  sample data, datasets separated by a line `===`, up to 5), and must give the same rows
  as the model answer (in order only when it sorts). Tests that can't be read are left
  out rather than counted as failures. Code: `public/admin/hiddentests.js`.
  **Code quality (Python):** each Python check also reads the code (never runs it) for
  bug risks (bare `except`, mutable default arguments, hiding built-ins like `list`,
  globals), complexity (over 10 branches, over 50 lines, nesting over 4), clarity
  (unused variables and imports) and style (`== None`, lines over 120 characters), and
  gives a rough 0–5 score: bug risks cost 1, complexity 0.75, clarity 0.5, style 0.25.
  Staff see **Quality 4/5** with the notes on the answer; it isn't given to the grader or
  shown to candidates. Code: `_quality` in `public/pycheck/harness.py`.
- **Similar answers** (both teams, every staff role; Overview → Similar answers): lists
  pairs or groups of candidates whose answers to the same bank question are close, with
  the answers side by side. Code is compared after dropping comments and renaming
  variables, in overlapping 5-token pieces; prose in 4-word pieces. Pieces many
  candidates share (the standard way to write it) are ignored, as plagiarism tools do
  with base code, so a textbook answer isn't flagged; identical answers are grouped
  (marked "common solution" when that's all they are). The server only reads the
  answers (`/api/admin/similar`, 4 queries); the comparing happens in the staff
  member's browser (`public/admin/similar.js`), because the Workers Free plan allows
  about 10 ms of CPU per request. A pointer for a person, never proof.
  **Against past drives:** after each comparison the browser saves a fingerprint of every
  distinctive answer (a MinHash of its own pieces, 64 numbers; the answer can't be
  rebuilt from it) in `answer_prints`. While the candidate exists it is linked to them;
  the 15-day clean-up removes the link and keeps the fingerprint, question and a label
  (college and month) for 2 years (`PRINT_DAYS`); deleting a candidate by hand deletes
  theirs. Later comparisons list answers at least 70% like an earlier drive's as **Past
  drive · 85%** (the earlier answer itself isn't kept).
- **Bulk actions** (both teams; any staff role except Interviewer): tick candidates in
  the list (or **select the top N by total** in the current view), then **Shortlist**,
  **Reject** or **Move to stage** in one go, after a confirm naming them. Same rules as
  one at a time (only graded candidates; only shortlisted ones change stage; a reject
  clears the stage), with a history line each; the AI interview guide isn't written in
  bulk. Up to 200 at once, a fixed handful of queries (`src/routes/admin-bulk.ts`).
- **Hiring stages** (both teams): after Shortlist, a candidate moves through Interview →
  Offer → Hired, or ends as Not selected or Withdrew, from their page (with a note) or the
  **Hiring board** (Candidates → Hiring board: a column per stage, following the College
  filter). Every move is kept with who made it and when (`candidate_stage_log`, shortlist
  and reject included); a reject clears the stage. The Status filter and the exports
  know the stages. Any staff role except Interviewer can move a candidate, as with
  Shortlist. Deleted with the candidate (retention). Code: `src/lib/pipeline.ts`.
- **Question insights** (Question bank page): for each question, how many candidates
  have had it, the average share of its marks, blank answers, and how well it separates
  strong from weak candidates (its correlation with the rest of the test), with flags
  for very easy, very hard and "doesn't separate"; plus results by college.
- Integrity flags, an activity log of every admin action, CSV exports (summary and
  full detail), and interview guides built from each candidate's resume and answers
  (support).

## Product site

`/` is the public Talo site (`public/index.html`, `site.css`, `site.js`): what Talo is,
how a drive works, the teams, privacy, and candidates' questions, with two doors:
**Take your assessment** (`/test/`) and **Staff sign in** (`/admin/`). Until 27 Dec
2026 the Support candidate page was at `/`; it is now `/test/`, and the site's first
button sends anyone who follows an old link there. Invite emails link to `/test/`.

## Look (Ledger)

Every page uses the Talo design system's Ledger look: ink blue on white, mint for good news, IBM Plex Sans (and
IBM Plex Mono for scores, timers, ids and code), sentence case everywhere, light by default with dark kept (the
moon/sun button). The admin's colours are the CSS variables at the top of `public/admin/admin.css`; the candidate
pages' are at the top of `public/styles.css`; the live-test page has its own in `public/live/live.css`. Every page
runs the same small inline theme script, so `public/_headers` allows one script hash.

- **Admin:** a left sidebar (team, views, who you are), the page title above, cards up to 1240px wide. Live interviews
  has tabs (Candidates, Hiring roles, Case bank, AI prompts); on a wide screen the selected candidate sits beside the
  list; marking opens as a page of its own with a breadcrumb, your score pinned at the top and a tab per case.
- **Candidate pages** (`/test/`, `/writers/`, `/live/`): one centred column, the timer as a plain box, no gradients.
- **Product site** (`/`): the same tokens in `public/site.css`.

## Technology stack

- **Runtime:** Cloudflare Workers (TypeScript), one Worker for both teams.
- **Data:** Cloudflare D1 (SQLite), resume PDFs included (no R2).
- **Frontend:** plain HTML, CSS and JavaScript served as Worker static assets; no
  framework or bundler.
- **AI:** OpenAI Chat Completions (model `gpt-6-luna`, with `gpt-4o-mini` as a fallback until OpenAI retires it on 14 Jan 2027; both set in `wrangler.toml`),
  called only from the Worker. PDF text extraction with `unpdf`.
- **Tooling:** Wrangler 4, TypeScript 5, Vitest 4 with `@cloudflare/vitest-plugin`
  (tests run in the real Workers runtime), Playwright for browser checks.

## How it is built

One Cloudflare Worker for both teams:

- **Workers**: all API logic and every OpenAI call (the key never reaches a browser).
- **D1** (SQLite): candidates, questions, answers, sessions, settings, audit log.
- **Resume PDFs**: stored in each team's D1 database in 512 KB parts, up to 5 MB a file (`src/lib/files.ts`).
- **Static assets** served by the same Worker (plain HTML, CSS and JS, no framework).
  The Writers candidate page is `public/writers/index.html`; it calls
  `/api/writers/candidate/*`, which runs the same candidate routes on the Writers
  database.

```
src/index.ts                 entry: Origin guard, rate limits, routing, cron (page security headers are in public/_headers)
src/routes/admin.ts          /api/admin/* (both teams; the session says which team)
src/routes/admin-docs.ts     writers-only admin routes (two-part test, grading, export)
src/routes/candidate.ts      /api/candidate/* for the support test
src/routes/candidate-docs.ts the writers test (/api/writers/candidate/*)
src/lib/                     auth, sessions, roles, timer, randomization, scoring,
                             OpenAI calls, resume parsing, rate limits, teams
public/                      Support candidate page, Writers page (writers/), admin
migrations/, migrations-docs/  D1 migrations for the Support and Writers databases
test/, test-limits/          Worker tests (vitest + @cloudflare/vitest-plugin)
scripts/                     browser smoke tests, schema checks, question-bank tools
docs/                        site guide, version control, data design, security audit
```

## Prerequisites

- **Node.js 22** or later (required by Wrangler 4) and npm.
- A **Cloudflare account** with Workers and D1, for deploying (R2 is not needed). Local
  development needs no account: Wrangler simulates D1 on your machine.
- An **OpenAI API key** to use resume parsing and grading. Everything else runs
  without one.

## Setup

```bash
npm ci                                    # exact versions from package-lock.json
cp .env.example .dev.vars                 # local secrets
npm run db:migrate:local                  # Support database (local)
npm run db:migrate:local:writers          # Writers database (local)
```

## Environment variables

Secrets are never stored in the repository. Locally they go in the git-ignored
`.dev.vars`; in production they are set with `npx wrangler secret put <NAME>`.
Both teams use the same secrets.
`.env.example` lists them with placeholder values:

| Name | Required | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | yes | OpenAI key, used on the server only (resume parsing, grading, interview questions). |
| `SESSION_SECRET` | yes | Signs session cookies. A long random string (`openssl rand -hex 32`), different per environment. |
| `ADMIN_PASSWORD` | yes | With `ADMIN_EMAIL`, creates the first manager account and stays its recovery password. |
| `PANEL_PASSWORD` | no | With `PANEL_EMAIL`, a shared panel-member sign-in (support). Empty = named accounts only. |
| `OPENAI_BASE_URL` | no | Local testing only: send OpenAI calls to a local stand-in. Unset in production and when running tests. |
| `GOOGLE_CLIENT_ID` | no | Google sign-in for staff: the OAuth client id. With `GOOGLE_CLIENT_SECRET`, shows "Continue with Google". |
| `GOOGLE_CLIENT_SECRET` | no | Google sign-in for staff: the OAuth client secret. |
| `EMAIL_PROVIDER` | no | `gmail`, `resend` or `sendgrid`: staff invite links and sign-in codes, and emails to candidates. Unset = copy invite links yourself; no candidate emails. With `gmail`, `EMAIL_API_KEY` is JSON: a mailbox's OAuth refresh token (`client_id`, `client_secret`, `refresh_token`) or a service account key (docs/GO-LIVE.md, "Email"). |
| `EMAIL_FROM` | no | Sender for those emails, on a domain verified with the provider, e.g. `Talo by Hevo <talo@yourcompany.com>`. |
| `EMAIL_API_KEY` | no | The email provider's API key. |

Non-secret settings live in `wrangler.toml` `[vars]` (a `WRITERS_` prefix gives the
Writers team its own value, e.g. `WRITERS_DATA_RETENTION_DAYS`): `ADMIN_EMAIL`, `PANEL_EMAIL`, `OPENAI_MODEL`, default question counts,
marks and durations, data retention days, grading and parsing concurrency. Most of
the assessment settings can also be changed by a manager in the admin.

## Roles

One sign-in page (`/admin/`) for everyone. What a person sees depends on their role:

| Role | Where | Can |
|---|---|---|
| **Owner** | every team | everything a manager can, in every team (with or without being a member); switch to any team; make or remove other owners. The `ADMIN_EMAIL` account is always an owner. |
| **Manager** | their own teams | run the team: people, invites, questions, resumes, settings, decisions, export. Sees only their own teams' people and roles: no chips, names or switching for other teams. |
| **Interviewer** | their own teams | see the team's candidates and results; nothing to change or export in the campus test. (Live interview tests will let them mark the candidates assigned to them.) |
| **Panel member** | their own teams | view, grade, shortlist, reject and export. |

An owner's account (password, reset link, status, deletion) can be changed only by an owner. A change that affects
an account in several teams (turning it off, its password) needs a manager of all of them, or an owner.

## Live interviews (Associate and Senior CXE)

Support's hiring roles for experienced hires, brought over from Touchstone. All four phases are in: **Admin → Live interviews**.

- **Hiring roles:** each role (Associate CXE, Senior CXE) has a clock, a blueprint of slots (one case per slot,
  categories kept distinct), preferred difficulties and "what we check at this level". Each slot shows how many active
  cases can fill it; a slot with none is marked.
- **Case bank:** scenario, 1 to 4 exhibits (logs, code, JSON, text), the ask, a rubric of 3 to 5 criteria (0 to 3 by
  default), what a strong response reaches, and red flags. Managers add, edit (the version goes up) and retire cases;
  everyone in Support can read them. The rubric, strong response and red flags are for interviewers only and are never
  sent to a candidate.
- **AI prompts:** the resume-probes and suggested-marks prompts, editable by a manager.
- **Import bank file:** loads a JSON file of roles, cases and prompts (Touchstone's bank as `touchstone-bank.json`).
  Running it again changes only what changed; a case edited in Talo is kept; an edited role profile and existing prompts
  are kept. The bank file holds model answers: keep it out of git (`.gitignore` covers `touchstone-bank*.json`).
- **Candidates (phase 2):** a manager adds a person with a hiring role, an interviewer (a manager, interviewer or owner
  in Support), a focus note ("what to check on this person") and a resume PDF (up to 5 MB). The PDF's text is read on
  upload; if it's a scan, paste the text into the candidate. **Make probes** sends the role's profile, the focus note and
  the resume (first 30,000 characters) to the probes prompt and shows 6 to 8 questions, each quoting the resume claim it
  tests, with what a strong and a weak answer sound like. A new resume marks old probes as out of date.
- **Who sees candidates:** managers and owners see all and change them; an interviewer sees only the candidates assigned
  to them, reads the resume and makes the probes, and changes nothing else; panel members see no live candidates.
- Data: `live_templates`, `live_cases`, `live_candidates` and `live_ai_runs` (every AI call: who, for whom, the model,
  the result or error) in the Support database, created on first use. Resume PDFs are in `resume_files` under
  `live/<id>.pdf` (the campus 15-day sweep doesn't touch them). The prompts are in `settings`.
- **The live test (phase 3):** on a candidate, **Issue a test** draws one case per slot of their hiring role (categories
  kept distinct, never a case they've seen, preferring the role's difficulties and cases whose tags match the resume and
  focus note) and makes a link, `/live/#<token>`, that works for 48 hours. Only the manager or the assigned interviewer can
  issue and run it; one open test per candidate.
  - **The candidate** opens the link on the call: they see the role, how many cases and how long, and the rules, but not
    the cases, until they press Begin. One clock for all cases; text saves as they type; copy, cut, paste, drag-drop and
    right-click are blocked and recorded, as is leaving the tab. They never get the rubric, strong response or red flags.
    The page checks in every 10 seconds, so the interviewer's changes reach it. At the deadline it hands itself in.
  - **The interviewer** sees, every 5 seconds: time left, which case they're on, whether they're away from the tab, tab
    switches, copy/paste attempts, and each answer as it's written. They can add 5 minutes (30 in all), swap a case the
    candidate hasn't written on (Talo picks, or choose from the list), close the test, or revoke it. A link never used
    can be sent again fresh. Afterwards: every answer, and a timeline of what happened.
  - Data: `live_tests`, `live_test_cases` (a frozen copy of each case), `live_answers`, `live_answer_snapshots` (the text
    every 20 seconds or 20 words) and `live_events`, in the Support database. Removing a candidate removes their tests.
- **Marking (phase 4):** **Mark this test** (or **Open marking** during the call) opens each case with the answer, the
  case, the strong response and the red flags.
  - Per case: the rubric (0 to each criterion's top mark), a note, the conversation (0 to 3, how well they defended and
    extended it) with a note, and which questions were asked (resume probes and the AI's follow-ups). Marks save as you go.
  - **Suggest marks (AI)**, once handed in: a score per criterion with the words from the answer that justify it, up to
    four follow-up questions and a summary. A quote the answer doesn't contain is flagged. **Use these marks** copies the
    scores in; the marker decides.
  - **Verdict** per marker: no hire, hold, hire or strong hire; on-call readiness; strengths and concerns.
  - **Blind marking:** an interviewer sees other markers' marks only after giving their own verdict. Managers and owners
    see everything. Panel members don't mark live tests.
  - **The score**, out of 100: per case, the written marks (share of the rubric's top marks) and the conversation (of 3)
    are averaged; the test is the weighted mean of the cases (slot weights); the candidate's score is the mean of the
    markers who gave a verdict (or of everyone with marks, until someone does). Markers 25 or more points apart are flagged.
  - **Decision** (manager): advance, hold or reject, with a note; shown to the team.
  - **Export CSV** (manager): one row per live test: times, tab switches, copy/paste attempts, score, each marker's score,
    verdict and on-call call, and the decision. Cells that would start a spreadsheet formula are made plain text.
  - Data: `live_marks`, `live_verdicts`, `live_ai_reviews`, and decision columns on `live_candidates` (added on first use).
- **Retention:** a live candidate and everything about them (resume, tests, answers, marks, AI log) is deleted
  180 days after the last activity on them (`LIVE_RETENTION_DAYS`), by the nightly clean-up, unless a manager ticks
  **Keep** on the candidate. The candidate's page shows the date. Code: `src/lib/live-retention.ts`.

## Invites and reset links

These work with nothing extra set up (no Google, no email provider).

- **Invite:** **Access → Add people → Invite link**. The link works once, for 7 days,
  and only for the invited email. The person opens it, types their name and a
  password (twice) and is signed in to that team in the invited role. Someone who
  already has a Talo account (for example in the other team) enters that account's
  password instead, and the invite adds the team. An account that signs in with
  Google accepts with Google.
- **Reset link:** in the person's **⋮** menu, **Send a reset link**. It works once,
  for 1 hour; a newer link replaces an older one. Setting the new password signs
  the person out everywhere else and switches a Google-linked account to password
  sign-in. Only the main manager (`ADMIN_EMAIL`) can make one for another manager,
  and the config sign-ins (`ADMIN_EMAIL`, `PANEL_EMAIL`) never get one: their
  passwords are Worker secrets.
- Only a hash of each link's secret is stored. Without an email provider, copy the
  link and send it (for example on Slack); with one, it is emailed too. Opening
  too many wrong links from one network pauses that network for 15 minutes.

## Emails to candidates (optional)

With an email provider set (`EMAIL_PROVIDER`, `EMAIL_FROM`, `EMAIL_API_KEY`, as for
staff email codes), a manager can email the team's campus candidates from **Overview →
Emails to candidates**:

| Email | Goes to |
|---|---|
| Invite | students who haven't started (their resume is uploaded and the email read) |
| Reminder | students who still haven't started |
| Result: shortlisted | students marked Shortlisted |
| Result: not selected | students marked Rejected |
| Interview invite | shortlisted students at the Interview stage (from each candidate's page: it has `{when}` and `{where}`) |
| Offer | shortlisted students at the Offer stage |
| Not selected after interview | shortlisted students at the Not selected stage |

- **Stage emails** (Interview invite, Offer, Not selected) follow the hiring stages. An
  email whose text has `{when}` or `{where}` (the default interview invite) is sent from
  the candidate's page, where a manager types the time and place or meeting link; the
  card refuses to send it in bulk. **Send again** on the page sends a new one (for a new
  time); otherwise it goes once like the rest.

- **Each email goes to a student once.** Pressing Send again, or two managers at once,
  never sends it twice (`candidate_mail`, one row per student and email). A send the
  provider refused can go again after 10 minutes.
- **The text** is Talo's default until a manager edits and saves it (per team, in
  `settings`). `{name}`, `{fullname}`, `{email}`, `{college}` and `{link}` (the team's
  test page) are filled in per student; **Preview** shows the first student's email
  and sends nothing. The default invite has a `[date and time]` gap; Send refuses until
  it is filled in.
- **Batches:** 15 students per request (one email is one subrequest; Free plan: 50),
  repeated by the page until nobody is left. The Activity log records each batch.
- **Code at sign-in** (the switch at the top of the card, per team): students type a
  6-digit code sent to their email before they can sign in. A code works once, for 10
  minutes; 5 wrong tries end it; a student gets at most 3 codes per 15 minutes. Only
  an HMAC of the code is stored (`candidate_codes`). If the email provider is later
  removed, sign-in falls back to email only rather than locking students out.
- The records are deleted with the candidate (and by the 15-day clean-up). Check the
  sender domain is verified with the provider first, or emails may land in spam.

## Google sign-in and email codes for staff (optional)

1. In Google Cloud Console, create an OAuth client of type **Web application**.
   Authorised redirect URI: `https://talo.hevo-talo.workers.dev/api/admin/auth/google/callback`
   (and `http://localhost:8787/...` for local testing if you want it). One URI covers
   both teams.
2. Set the secrets: `npx wrangler secret put GOOGLE_CLIENT_ID` and
   `npx wrangler secret put GOOGLE_CLIENT_SECRET`.
3. In **Access**, use **Invite someone**. The link works once, for 7 days, and only
   for the invited email. Existing accounts with a Gmail address, or a Google
   Workspace account on their own domain, can also just press "Continue with
   Google": the account is linked on first use.

**Email codes.** With an email provider set (`EMAIL_PROVIDER`, `EMAIL_FROM`,
`EMAIL_API_KEY`), staff can also sign in with a 6-digit code sent to their email,
and invite links are emailed for you. A code works once, for 10 minutes; 5 wrong
tries end it; one email gets at most 3 codes per 15 minutes, and one network 30
code requests (or 30 wrong codes) per 15 minutes. The page answers the same way
whether or not an email has access. A manager can switch codes off in **Access →
Sign-in options**.

**Join by email domain.** In **Access → Sign-in options**, a manager can list the
company's own email domains (public services like gmail.com are refused). Anyone on
those domains can then join as a **panel member** without an invite: with Google,
only a Google Workspace account on that domain; with an emailed code, the inbox is
the proof. To keep someone out later, disable their account (deleting it lets them
join again).

Once an account signs in with Google, its old password stops working (removing
someone from your Google accounts ends their access too); **Use a password** in
the Members list switches it back. `ADMIN_EMAIL` with `ADMIN_PASSWORD` always works
as the recovery login. The shared panel login (`PANEL_EMAIL`) never links to Google.

## Run it locally

```bash
npm run dev            # both teams: http://127.0.0.1:8787
```

Open `/` for the product site, `/test/` for the Support candidate page, `/writers/` for the Writers one, and
`/admin/` for the admin (switch team at the top of the sidebar). Sign in with
`ADMIN_EMAIL` from `wrangler.toml` and the `ADMIN_PASSWORD` from your `.dev.vars`.
Candidates can sign in only after their resume is uploaded (or a candidate row is
added to the local database). For local grading without an OpenAI key, point
`OPENAI_BASE_URL` at a small local stand-in (see `docs/WRITERS-SITE.md`, "Local
testing").

## Tests and checks

```bash
npm run typecheck      # TypeScript, no emit
npm test               # security-header check + all Worker tests (vitest, real Workers runtime)
npm run test:limits    # every request, both teams, stays inside the Workers Free plan's
                       # 50 D1 queries and 50 OpenAI calls (100-candidate cohort)
npm run e2e            # Playwright, support site (starts its own local server with
                       # test-only secrets, so no .dev.vars is needed; needs
                       # `npx playwright install chromium` or PW_CHROMIUM_PATH)
```

GitHub runs all four on every push and pull request (`.github/workflows/tests.yml`,
the **Actions** tab), in about 5 minutes. It needs no secrets and never deploys: a red
run means "don't deploy this yet". The tests run on vitest 4 with
`@cloudflare/vitest-plugin`, in the same Workers runtime version as production
(wrangler.toml's `compatibility_date`). Two test helpers stand in for what the old
plugin did: `test/isolate.ts` empties every database before each test, and
`test/fetch-mock.ts` mocks outbound requests (`fetchMock.get(origin).intercept(…).reply(…)`).
`scripts/test-limits.mjs` reruns a limits file up to 3 times only if the test tool
loses its link to the runtime (`Timeout calling "onTaskUpdate"`) with no test failed.

Browser checks against a running local site: `scripts/support-smoke.mjs` (support)
and `scripts/writers-parity-check.mjs` (Writers page at `/writers/`). Each file's header says how to run it.
There is no separate linter or formatter configured; the code follows the existing
style (2-space indent, single quotes, semicolons).

## Build

There is no separate build: `wrangler deploy` checks the security headers, bundles
the Worker and uploads `public/` (both teams' pages). To check it without deploying:

```bash
npx wrangler deploy --dry-run --outdir /tmp/talo-build
```

## Deploy

Deploys run from `main` in your own terminal, logged in with `npx wrangler login`.
First time only: create both teams' D1 databases (`npx wrangler d1 create`), put the
database ids in `wrangler.toml`, and set the
secrets with `npx wrangler secret put <NAME>`. Then, for each release:

```bash
npx wrangler d1 migrations apply campus-hiring-assessment-db --remote   # Support database
npx wrangler d1 migrations apply talo-docs-db --remote                  # Writers database
npx wrangler deploy                                                     # Talo (both teams)
```

`npm run deploy` does the same as `npx wrangler deploy` without Wrangler's note
that more than one environment is defined (production is the default either way).

The one-off steps of the merge (including deleting the old talo-docs Worker) are in
`docs/WRITERS-MERGE.md`.

## Staging

A second, separate Talo at `https://talo-staging.hevo-talo.workers.dev` for trying a
change before it goes live. It runs the same code and settings, with its own empty
databases, secrets and sign-ins, so nothing done there touches real candidates or
staff. It is `[env.staging]` in `wrangler.toml`.

**First time only** (in the repo folder, logged in with `npx wrangler login`):

```bash
npx wrangler d1 create talo-staging-db            # prints a database_id
npx wrangler d1 create talo-staging-writers-db    # prints another
# Put the two ids in wrangler.toml under [env.staging], in place of the 0000… placeholders.
npx wrangler secret put SESSION_SECRET --env staging   # a new random value: openssl rand -hex 32
npx wrangler secret put ADMIN_PASSWORD --env staging   # not production's password
npx wrangler secret put OPENAI_API_KEY --env staging   # production's key, or a separate one with a low limit
```

Optional, as in production: `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (add
`https://talo-staging.hevo-talo.workers.dev/api/admin/auth/google/callback` to the
OAuth client's redirect URIs) and `EMAIL_PROVIDER` / `EMAIL_FROM` / `EMAIL_API_KEY`,
each with `--env staging`.

**Each time you want to try a change:**

```bash
npm run migrate:staging     # both staging databases
npm run deploy:staging      # the code in your folder, to staging only
```

Then sign in at `https://talo-staging.hevo-talo.workers.dev/admin/` with `ADMIN_EMAIL`
and the staging `ADMIN_PASSWORD`, add a few questions, upload test resumes (your own,
or made-up ones), and go through the test as a candidate. When it looks right, commit,
push and deploy production as usual.

- **Settings:** staging's `[env.staging.vars]` is generated from production's `[vars]`.
  After changing `[vars]`, run `node scripts/staging-config.mjs`; `npm test` fails until
  the two match.
- **Separate from production:** its own databases, sessions (its own `SESSION_SECRET`),
  sign-in counters and rate-limit counters. The nightly clean-up runs there too.
- **Costs:** it shares the Cloudflare account's free daily allowance with production
  (requests and D1 rows), and every OpenAI call made there is billed to that key.

Some columns are added at runtime by the Worker (never in a migration); see
`docs/VERSION-CONTROL.md` for the list and for branches, tags and rollback.

## Known limitations

- **Candidates sign in with their email only unless Code at sign-in is on** (Overview →
  Emails to candidates; needs an email provider). Without it, once a test starts only
  that browser can continue it, but someone who knows a candidate's email could start
  first.
- **AI grading can be wrong.** Panels should review the marks; managers can correct
  them with manual marks.
- **Resumes must be PDFs** with selectable text (no scanned images, no .docx).
- **Part 3 (debugging questions)** exists in the database and grading code of the
  support site but has no candidate screens; it is not part of the current test.
- **Keep this repository private.** It contains the support test's question bank
  with answer keys (`scripts/`, `src/lib/part3bank.ts`, and on the `v2` branch).

## Documentation

- `CHANGELOG.md`: what changed in each release.
- `docs/GO-LIVE.md`: backups and undo, email setup, trying changes on staging, moving to Hevo's accounts.
- `docs/WORKSPACES.md`: company workspaces for outside companies: the design, Cloudflare limits, adding a company.
- `docs/API.md`: the read-only API (API keys) and webhooks, for connecting an ATS.
- `docs/TESTING.md`: what to run before a release, the accessibility scan, and the hand checks on staging.
- `docs/QUESTION-AUTHORING.md`: how to write each question type, test inputs, program tests, bulk import.
- `docs/COSTS.md`: Cloudflare, OpenAI and optional extras, with the Free-plan daily limits.
- `docs/STORAGE.md`: keeping files in Amazon S3 instead of D1, and video clips.
- `docs/CODE-RUNNER.md`: Hevo's free code-running server (Piston) for Java, C++, Go and other languages: setup, secrets, program tests. Server kit in `runner/`.
- `integrations/interview-tool-receiver/`: the interview tool's side of the handoff, ready to add to `hevoio/hire-interview-tool` (README inside).
- `docs/INTERVIEW-TOOL-API.md`: what the interview tool (ScreenAI) must implement for the handoff, and how to turn it on.
- `docs/ADMIN-GUIDE.md`: running a drive, from inviting the team to exporting results.
- `docs/CANDIDATE-GUIDE.md`: what students can expect, ready to paste into the invitation.
- `docs/PRIVACY.md`: what Talo keeps, for how long, and who processes it.
- `docs/WRITERS-MERGE.md`: moving the Writers team into Talo, and retiring talo-docs.
- `docs/WRITERS-SITE.md`: the Writers test, question bank format, local testing.
- `docs/VERSION-CONTROL.md`: branches, releases, migrations, deploying.
- `docs/WRITERS-DATA-DESIGN.md`: data model of the writers site.
- `docs/security-audit/`: security audit reports and fixes (run 1, and run 2 covering release 1.5).

## Branches

- `main`: production, both teams (see `CHANGELOG.md` for the latest release).
- `v2`: an earlier full rebuild of the support site. It is **not deployed** and does
  not include the writers site or the work since 20 Oct 2026; kept for reference.
