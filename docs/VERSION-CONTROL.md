# Branches, releases and deploying

| Branch / tag | What it is | Deploy from it? |
|---|---|---|
| `main` | Production: the support site and the writers site, from one codebase. | **Yes**, the only branch that is deployed. |
| `v1.5.1` (tag) | Security audit run 2 fixes on top of v1.5 (29 Oct 2026): see `docs/security-audit/run-2/REPORT.md`. No new migrations. | Deploy this. |
| `v1.5` (tag) | The complete release of 28 Oct 2026: both sites at feature parity, tab-switch counts, manual marks, revoke-and-reject. | Rollback point. |
| `writers-v1` … `writers-v1.4` (tags) | Earlier writers-site releases. | Rollback points for the writers site. |
| `v1-production-2026-10-20` (tag) | Production when version control started. | Rollback point for the support site. |
| `v2` | An earlier full rebuild of the support site only (new screens and database layout). **Not deployed.** It has none of the writers site and none of the work since 20 Oct 2026. Kept for reference. | No. |

`main` deploys **one site for both teams** (from the Writers merge, 26 Nov 2026):

- `npx wrangler deploy`: Talo, with the Support database (`campus-hiring-assessment-db`) and the Writers database (`talo-docs-db`).
- There is no second site any more: the old `talo-docs` Worker was deleted (see `docs/WRITERS-MERGE.md`).

Releases before the merge deployed two separate sites (`--env docs` was the writers site).

## Day to day

1. Branch off `main` (`git switch -c feature/<name> main`), build, run `npm test` and `npm run test:limits`, merge into `main`.
2. Before deploying: `git status` on `main` says "nothing to commit".
3. Apply any new migrations for the site you deploy, then deploy it (commands below).
4. Tag a release you may need to roll back to: `git tag -a v1.6 -m "…"`.

## Migrations

```bash
npx wrangler d1 migrations list  campus-hiring-assessment-db --remote          # support: what is pending
npx wrangler d1 migrations apply campus-hiring-assessment-db --remote
npx wrangler d1 migrations list  talo-docs-db --remote                # writers
npx wrangler d1 migrations apply talo-docs-db --remote
```

Support `0017_assignment_position_unique.sql` adds a unique index: run the duplicate
check in its header first. Writers `0019_word_limit_10000.sql` is also applied by the
Worker at runtime, so it is safe before or after a deploy.

**Columns and tables added at runtime** by the Worker (race-safe, once per instance;
`ensureOnce` and `addColumnTo` in `src/lib/db.ts`). Never add these in a migration: the
runtime may already have added them, and the migration would fail with "duplicate
column". (`hint`, `deleted_at` and `checkpoints` are in migrations 0012–0014 too; the
runtime tolerates them being there.) List checked on 30 Dec 2026 (v1.12.6):

- `admin_invites`: `kind`, `team`, `user_id`.
- `admin_sessions`: `team`, `user_id`.
- `admin_users`: `email`, `google_sub`, `is_owner`, `last_signin_at`, `last_signin_method`.
- `attempts`: `part1_deadline_at`, `part1_reopen_until`, `part1_sid`, `part2_deadline_at`, `part2_sid`, `resumed_at`, `sessions_valid_after`, `two_part`.
- `candidates`: `college`, `extra_time_pct`, `grading_claim`, `grading_claimed_at`, `parse_attempts`, `parse_claim`, `parse_claimed_at`, `stage`, `stage_at` (and the `manual_total…` columns).
- `code_checks`: `quality`, `quality_notes`.
- `interview_questions`: `model_answer`.
- `live_candidates`: `keep`.
- `part1_answers`: `ai_content_pct`, `code_lang`, `replay` (and the `manual_…` columns).
- `part2_answers`: `ai_content_pct`, `replay` (Writers).
- `part2_questions`: `marks`, `source_question_id`, `word_limit`.
- `question_bank`: `correct_option`, `io_examples`, `io_tests`, `options_json`, `part`, `required`, `run_examples`, `tags`, `test_inputs`, `word_limit`.
- `workspaces`: `contact_email`, `limits`.

Whole tables made at runtime: the staff sign-in tables (`admin_email_codes`,
`admin_invites`, `admin_totp`, `team_members`), candidate extras (`answer_prints`,
`candidate_codes`, `candidate_feedback`, `candidate_mail`, `candidate_photos`,
`candidate_ratings`, `candidate_stage_log`, `candidate_videos`, `code_checks`,
`code_runs`, `interview_handoffs`, `interview_slots`), live interviews (`live_*`, including
`live_pads`), integrations (`api_keys`, `webhooks`, `webhook_outbox`), workspaces
(`workspaces`, `workspace_requests`, `workspace_usage`), `question_drafts`,
`resume_files`, `rate_limits` and `settings`.

## Rolling back

Deploy an earlier tag from a clean checkout, for one site at a time:

```bash
git switch --detach v1.5.1    # or v1.5, writers-v1.4, v1-production-2026-10-20
npx wrangler deploy           # tags before the merge: also npx wrangler deploy --env docs (writers site)
git switch main
```

Data is not rolled back by a code rollback. For the database, D1 Time Travel restores
a point in time (`npx wrangler d1 time-travel info|restore …`); export a backup first
(`npx wrangler d1 export … --remote --output=backup.sql`) and keep it private.

## Kept out of the repository

- `.dev.vars*` (local secrets), `dist-docs/` (build output of releases before the merge).
- Real candidate data, e.g. SQL files with student emails, and the teams' question
  banks with model answers (`question_bank*.csv/sql`, `writers-question-bank.json`).
  These stay on the hiring team's machines; listed in `.gitignore` / `.git/info/exclude`.
