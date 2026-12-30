# Security audit run 3 — Talo (manual source review, 2026-12-30)

## 1. Run

| Item | Value |
|---|---|
| Method | A manual source review by Claude, followed by a fix and a vitest test for each finding. One reviewer, no agents, no live attack on a deployed site. This is a focused pass, not a full audit. |
| Scope | Everything added since run 2's fixes, patches 47–74 (v1.10.x–v1.12.9): two-step sign-in, booking, feedback and rating links, the live coding pad, video clips, S3 storage, API keys and webhooks, workspaces (sign-up, platform, company env, Writers team, Google relay, company settings), the code runner and its `runner/` kit, AI question drafts, the Site check, and the interview-tool receiver kit. Source diff `b630d8e..HEAD` in `src/`, `public/`, `runner/`, `integrations/`. |
| Out of scope | Code that did not change, except where new code relies on it. Cloudflare, Google, OpenAI and AWS settings outside the repo. |
| Tests | `test/audit-run3.test.ts`: one test per fix (F1–F4). F5 is a config change, checked by `runner/smoke-test.sh` on the VM. |

## 2. Posture

The new code keeps the boundaries that runs 1 and 2 set:

- **Candidates never see scoring data.** `io_tests` (hidden program tests), reference answers, rubrics, correct options and marks stay on the server. The candidate's Run button uses only the visible examples. The feedback page shows levels only.
- **Every new link is signed or random, and checked in constant time.** Booking, feedback and rating links are HMAC-signed per purpose and expire. Two-step tickets are HMAC-signed and last minutes. Pad links are 192-bit random tokens, stored only as hashes. API keys are stored as SHA-256 hashes.
- **Companies are separated.** Each company has its own signing secret (`SESSION_SECRET::workspace::<slug>`), its own database, and its own S3 prefix (`ws/<slug>/`). It does not inherit Hevo's admin password, panel password, email keys, interview-tool keys or platform key. Company secrets (OpenAI key, Gmail password) are encrypted with a per-company AES key. Logos are PNG, JPEG or WebP only, never SVG.
- **Staff-only routes check the role.** Manager-only gating covers API keys and webhooks, question drafts, workspace settings, storage moves, the video switch and the Site check. The Platform page is owner-only on Hevo's host, and its API needs a key of at least 24 characters.
- **Outgoing calls are limited.** Webhooks accept only https on public host names, never redirect-follow, and are HMAC-signed. The receiver kit only calls back to Talo sites on its allow list.
- **Every new admin view escapes what it shows.** Platform, drafts, pads, Site check, integrations.
- **Retention covers the new tables.** The nightly purge and the single-candidate delete include videos (S3 first), code runs, the webhook outbox, ratings, feedback, slots and stage history.

## 3. Findings and fixes

| # | Severity | Finding | Fix | Test |
|---|---|---|---|---|
| F1 | Medium | **Two-step reset crossed teams.** On a site with both teams, a manager of one team could turn off two-step sign-in for a person in the *other* team. That person could then be signed in with only their password. Every other staff action already refused people outside the team. | `POST /api/admin/users/:id/2step/reset` now answers 404 unless the person is in the manager's team. Owners can still reset anyone. (`src/lib/twostep.ts`) | F1 |
| F2 | Low | **The booking page showed staff emails.** A slot's "interviewer" can hold an email address (it is where the booking emails go). The public booking page listed it next to every free time. | Candidates see the interviewer only when it is a name, never an address. (`src/lib/booking.ts`) | F2 |
| F3 | Low | **Pad links never expired.** A pad nobody closed kept its candidate link working, including Run on the code server. A closed pad still took the candidate's "output" for an hour. | A candidate link works for 24 hours after the pad is opened. Output is refused once the pad is closed. (`src/lib/pad.ts`) | F3 |
| F4 | Low | **Sign-up requests could be flooded.** `/api/signup` had only the per-request ceiling. One sender could fill the 100-request queue, which blocks real companies, and send Hevo's owner an email for each request. | 3 requests per network per day, kept in D1 like the sign-in limits. (`src/lib/ratelimit.ts`, `src/lib/workspaces.ts`) | F4 |
| F5 | Medium (availability) | **A candidate's program could use the code server's whole memory.** Piston's default is no memory limit. On the free 1 GB VM, one answer that allocates in a loop could slow or stop every other run in a drive. | 256 MB per program and 1 GB per compile. 4 programs at once instead of 8. If a language then fails `smoke-test.sh` with a memory error, raise its limit. (`runner/docker-compose.yml`, `runner/setup.sh`) | smoke test on the VM |

## 4. Accepted, with reasons

- **Pad Run is throttled, not capped.** Run on the code server waits 2 seconds between runs per pad, with no total. A pad now lives a day at most (F3), and the runner is Hevo's own machine, not a paid service.
- **The code server's key is compared by Caddy as a plain header match.** It runs over HTTPS, and the key is 64 hex characters. A timing attack across the internet is not practical.
- **The Piston image is not pinned to a version.** Pinning it would stop security updates. `install-languages.sh` and the smoke test check each language after an update.
- **Video clips: count, then upload.** Two clips sent at the same moment can both pass the "at most 3" check. The worst case is a few hundred KB more per candidate.
- **The API has the per-network ceiling only.** Keys are long random values stored as hashes, and the API is read-only.
- **A company's contact email is its owner.** The person whose email the platform owner entered gets "owner" (all teams) in that company only. It gives no access to Hevo's Talo or to any other company.

## 5. Not checked here (needs the live setup)

- Google sign-in through the relay on a real company host.
- S3 with a real bucket, including its bucket policy. It must not be public.
- The code server on the real VM: the memory limits with Java and Kotlin, and Caddy's certificate.
- The Cloudflare rate-limit bindings in production (`[[ratelimits]]`).

## 6. Owner steps

1. Apply the patch and deploy to staging, then production (`docs/GO-LIVE.md`).
2. On the code server: copy the new `runner/docker-compose.yml` to `~/talo-runner/`, then run `docker compose up -d` and `./smoke-test.sh`. If you have not set it up yet, `setup.sh` already includes this change.
3. Nothing to migrate: no new tables or columns.
