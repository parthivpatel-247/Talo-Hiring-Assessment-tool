# Interview tool ↔ Talo: the API contract

Talo can hand a shortlisted candidate to Hevo's interview tool (ScreenAI) and show the
interview result back on the candidate's page. Talo's side is built
(`src/lib/interview-tool.ts`) and **stays off** until the three secrets below are set.
The interview tool's side is ready to drop in: `integrations/interview-tool-receiver/`
(no dependencies; its README says how to add it to `hevoio/hire-interview-tool`). This
page is the contract both sides follow.

## Turning it on (Talo)

```bash
npx wrangler secret put INTERVIEW_TOOL_URL             # e.g. https://screenai.example.com
npx wrangler secret put INTERVIEW_TOOL_KEY             # the API key the tool gives Talo
npx wrangler secret put INTERVIEW_TOOL_WEBHOOK_SECRET  # long random text, shared with the tool
```

Use `--env staging` for staging. The URL must be `https://`. Once all three are set, a
manager sees **Send to the interview tool** on a shortlisted candidate's page. Remove
any one of them to turn it off; results already received stay on the candidates' pages.

## 1. Talo → tool: a new candidate

`POST {INTERVIEW_TOOL_URL}/api/v1/talo/candidates`

| Header | Value |
|---|---|
| `Authorization` | `Bearer {INTERVIEW_TOOL_KEY}` |
| `Idempotency-Key` | the `talo_ref` below |
| `Content-Type` | `application/json` |

```json
{
  "talo_ref": "support:cand_8f2…",
  "team": "support",
  "candidate": { "name": "Asha Rao", "email": "asha@college.edu", "college": "IIT Bombay" },
  "talo": {
    "total": 31, "max": 40,
    "parts": { "part1": { "awarded": 19, "max": 24 }, "part2": { "awarded": 12, "max": 16 }, "part3": { "awarded": 0, "max": 0 } },
    "skills": ["SQL", "Python"]
  },
  "resume": { "filename": "asha.pdf", "content_type": "application/pdf", "base64": "JVBERi0…" },
  "callback_url": "https://talo.example.com/api/integrations/interview-tool/result"
}
```

The tool must:

- **Check the key** and answer `401` if it's wrong.
- **Be idempotent on `Idempotency-Key`**: the same `talo_ref` again returns the same
  candidate (`200`) and never creates a second interview or a second invite. A manager
  can press Send again after a timeout.
- **Answer `200` or `201`** with `{ "id": "<the tool's candidate id>", "status": "invited",
  "interview_url": "https://…" }`. `status` and `interview_url` are optional; `status`, if
  given, is one of the events below.
- Answer within 15 seconds (Talo gives up after that and shows an error).

`resume` can be `null` (no file). Talo sends nothing else about the candidate.

## 2. Tool → Talo: what happened

`POST {callback_url}` whenever the interview's state changes.

| Header | Value |
|---|---|
| `X-Talo-Timestamp` | Unix time in seconds, now |
| `X-Talo-Signature` | `sha256=` + hex HMAC-SHA256 of `"{timestamp}.{raw body}"` with `INTERVIEW_TOOL_WEBHOOK_SECRET` |
| `Content-Type` | `application/json` |

```json
{
  "talo_ref": "support:cand_8f2…",
  "event": "completed",
  "external_id": "c_123",
  "score": 7.5,
  "max_score": 10,
  "verdict": "Strong on SQL; hesitant on system design",
  "report_url": "https://screenai.example.com/candidates/c_123",
  "interview_url": "https://screenai.example.com/i/…"
}
```

- `event`: `invited`, `started`, `completed`, `expired` or `cancelled`. Required.
- Everything else is optional. `score` and `max_score` are numbers from 0 to 10000.
  `verdict` is kept up to 300 characters. Links must be `https://` (anything else is
  dropped). `report_url` should need a ScreenAI sign-in: Talo shows it as a link to staff.
- Talo checks the signature and that the timestamp is within **5 minutes**, then
  answers `200 { "ok": true }`. A late or out-of-order event (older timestamp than the
  last one Talo has) is answered `200` and ignored.
- `401`: wrong signature or old timestamp. `404`: Talo never sent this candidate, or the
  integration is off. `400`: bad body. Retry on `5xx` and network errors (with backoff).

Signing, in Node:

```js
const crypto = require('node:crypto');
const ts = Math.floor(Date.now() / 1000);
const body = JSON.stringify(payload);
const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
await fetch(callbackUrl, { method: 'POST', body, headers: {
  'Content-Type': 'application/json', 'X-Talo-Timestamp': String(ts), 'X-Talo-Signature': `sha256=${sig}` } });
```

## What Talo does with it

- On **Send**: the candidate moves from Shortlisted to **Interview** (hiring stages), with
  "Sent to the interview tool" in their history, and the page shows the tool's status.
- On each **event**: the page shows the latest status, the score, the verdict and a link
  to the report. Nothing else changes in Talo: moving the candidate to Offer or Not
  selected stays a person's decision.
- Everything is deleted with the candidate (the retention period, or Delete). The
  interview tool keeps its own copy under its own rules: see the prerequisites below.

## Before turning it on

From the integration plan (`claude/interview-tool-integration.md` in the project):

- Fix the interview tool's four known issues first:
  - P1: search showing every user's candidates.
  - P2: bucket keys taken from the client.
  - P3: a per-IP limit shared by a whole campus.
  - P4: no retention.
- Add the candidate data the tool receives to Hevo's privacy notice (`docs/PRIVACY.md`
  lists what Talo sends).
