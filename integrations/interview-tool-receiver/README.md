# Talo receiver: the interview tool's side of the handoff

Drop-in code for `hevoio/hire-interview-tool` (ScreenAI). It implements the interview
tool's half of `docs/INTERVIEW-TOOL-API.md` in the Talo repo:

1. **Talo → tool:** `POST /api/v1/talo/candidates`. It checks the key, validates the
   candidate, makes **one** interview per Talo candidate even if Talo sends twice, and
   answers in the shape Talo expects.
2. **Tool → Talo:** `notifyTalo(ref, event, …)` sends each status change (invited,
   started, completed, expired, cancelled), signed with the shared secret, retrying
   server errors.

It has no dependencies (Node 18+, or any runtime with `fetch` and Web Crypto). It works
with any web framework; `src/express.mjs` wires it into Express. Talo's own tests run
Talo's real Send and result endpoint against this code
(`test/interview-receiver.test.ts` in the Talo repo), so the two stay in step.

## Add it to the interview tool

1. Copy this folder into the tool's repo, e.g. as `talo-receiver/`.
2. Add a table with a **unique** `talo_ref` (Postgres shown; MySQL is the same idea):

   ```sql
   CREATE TABLE talo_handoffs (
     talo_ref      TEXT PRIMARY KEY,           -- "support:cand_…", unique
     id            TEXT,                        -- the tool's candidate or interview id
     status        TEXT NOT NULL,               -- pending | invited | started | completed | expired | cancelled | failed
     interview_url TEXT,
     callback_url  TEXT NOT NULL,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   ```

   and a store over it:

   ```js
   const store = {
     async findByRef(ref) { /* SELECT … WHERE talo_ref = $1 → { taloRef, id, status, interviewUrl, callbackUrl } or null */ },
     async insert(rec)    { /* INSERT … ON CONFLICT (talo_ref) DO NOTHING; return true if a row was inserted */ },
     async update(ref, f) { /* UPDATE … SET id/status/interview_url WHERE talo_ref = $1 */ },
     async remove(ref)    { /* DELETE … WHERE talo_ref = $1 (lets Talo retry after a failed create) */ },
   };
   ```

   `src/memory-store.mjs` is an in-memory version for tests.
3. Create the receiver with the tool's own "make an interview" code:

   ```js
   import { createTaloReceiver } from './talo-receiver/src/talo-receiver.mjs';

   export const talo = createTaloReceiver({
     apiKey: process.env.TALO_API_KEY,               // = Talo's INTERVIEW_TOOL_KEY
     webhookSecret: process.env.TALO_WEBHOOK_SECRET, // = Talo's INTERVIEW_TOOL_WEBHOOK_SECRET
     taloOrigins: (process.env.TALO_ORIGINS || '').split(','), // e.g. https://talo.hevo-talo.workers.dev,https://talo-staging.hevo-talo.workers.dev
     store,
     async createInterview(c) {
       // c: { taloRef, team, name, email, college, taloTotal, taloMax, skills, resume: { filename, bytes } | null }
       // Create the candidate and the interview in the tool, send its invite, then:
       return { id: candidate.id, status: 'invited', interviewUrl: candidate.link };
     },
   });
   ```

4. Route the request. With Express (mount before any JSON parser for that path):

   ```js
   import { taloRoutes } from './talo-receiver/src/express.mjs';
   app.use(taloRoutes(express, talo));
   ```

   With anything else, call `talo.handleCandidate({ method, headers, rawBody })` and send
   back `{ status, body }` as JSON.
5. Tell Talo when the interview changes:

   ```js
   await talo.notifyTalo(taloRef, 'started');
   await talo.notifyTalo(taloRef, 'completed', { score: 7.5, maxScore: 10, verdict: 'Strong on SQL', reportUrl });
   ```

   The result is `{ ok, status }`. When `ok` is false after the retries, queue it and try
   later; Talo ignores an event older than the last one it has.

## Safety built in

- **Key check** in constant time.
- **Callbacks** go only to the Talo sites in `TALO_ORIGINS`, at Talo's result path, over
  https. A caller can't make the tool post somewhere else.
- **Idempotent:** one interview per `talo_ref`, even with two Sends at the same moment
  (the unique key decides; the loser gets `409`, "send again").
- **Resume:** must be a real PDF and at most 5 MB.
- **Secrets** come from the environment, never from code.

## Before switching it on

From the integration plan:

- Fix the tool's four known issues: search showing every user's candidates (P1), bucket
  keys taken from the client (P2), one per-IP limit shared by a whole campus (P3), and no
  retention (P4).
- Add what the tool receives to Hevo's privacy notice.

Then set the three secrets in Talo (`docs/INTERVIEW-TOOL-API.md`) and the three
environment variables above in the tool.

## Tests

```bash
npm test     # node --test: idempotency, races, bad input, callbacks, signing, retries
```
