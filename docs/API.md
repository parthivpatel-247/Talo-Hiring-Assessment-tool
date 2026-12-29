# Talo API and webhooks

For connecting an applicant tracking system (ATS) or another tool to Talo. Both are set
up per team by a manager, in **Access → API and webhooks**. Code: `src/lib/webhooks.ts`.

## API keys

- **Create** a key with a name (e.g. "Lever"). It looks like `talo_support_…` or
  `talo_writers_…` and is shown **once**; Talo keeps only a hash of it. Up to 10 per team.
- **Use** it as a bearer token: `Authorization: Bearer talo_support_…`. The key decides
  the team; it can't read the other team's candidates.
- **Revoke** it in the same card; anything using it gets `401` at once.
- The API is **read-only** (`GET` only). It never returns answers, model answers,
  rubrics, keys or notes, only what an ATS needs.

### GET /api/v1/candidates

| Query | Meaning |
|---|---|
| `status` | `invited`, `in_progress`, `submitted`, `evaluated`, `shortlisted`, `rejected` |
| `stage` | after shortlisting: `interview`, `offer`, `hired`, `not_selected`, `withdrew` |
| `college` | exact college name |
| `limit` | 1–100 (default 50) |
| `cursor` | `next_cursor` from the previous page |

```json
{ "data": [ { "id": "c_…", "name": "Asha Rao", "email": "asha@college.edu", "college": "NIT Trichy",
              "status": "shortlisted", "stage": "interview", "stage_at": "…", "created_at": "…" } ],
  "next_cursor": "MjAyNi0xMi0…" }
```

Oldest first. Keep calling with `next_cursor` until it is `null`.

### GET /api/v1/candidates/:id

The same fields plus:

- `score`: `{ awarded, max, graded, questions, set_by_manager }` (`null` before any marks)
- `sections`: marks by section, e.g. `[{ "section": "sql", "awarded": 6, "max": 8 }]`
- `stage_history`: `[{ stage, note, by, at }]`
- `interview`: the booked slot `{ starts_at, minutes, interviewer, place }`, or `null`

## Webhooks

Talo POSTs JSON to your https address when something happens. Up to 5 per team, each
with the events it wants:

| Event | When | `data` |
|---|---|---|
| `candidate.graded` | marking finished (Grade / Grade all) | `{}` |
| `candidate.decided` | shortlisted or rejected (one or in bulk) | `{ "decision": "shortlisted" }` |
| `candidate.stage_changed` | hiring stage moved (one or in bulk) | `{ "stage": "offer" }` |
| `interview.booked` | the candidate booked, changed or cancelled a time, or the team removed a booked slot | `{ "action": "booked" \| "changed" \| "cancelled", "starts_at", "minutes" }` |

The body is small on purpose; read the rest with the API:

```json
{ "id": "evt_9f2c…", "event": "candidate.decided", "at": "2027-01-10T09:30:00.000Z",
  "team": "support", "candidate_id": "c_…", "data": { "decision": "shortlisted" } }
```

Headers: `X-Talo-Event`, `X-Talo-Timestamp` (Unix seconds) and
`X-Talo-Signature: sha256=<hex>`.

### Checking the signature

The signing secret (`whsec_…`) is shown once when the webhook is added. The signature is
HMAC-SHA256 of `"<timestamp>.<raw body>"` with that secret. Refuse requests whose
timestamp is more than 5 minutes old, and compare in constant time.

```js
// Node
import crypto from 'node:crypto';
function verify(rawBody, headers, secret) {
  const ts = headers['x-talo-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  const got = headers['x-talo-signature'] || '';
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
```

```python
# Python
import hmac, hashlib, time
def verify(raw_body: bytes, headers, secret: str) -> bool:
    ts = headers.get('X-Talo-Timestamp', '0')
    if abs(time.time() - int(ts)) > 300: return False
    want = 'sha256=' + hmac.new(secret.encode(), f'{ts}.'.encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(want, headers.get('X-Talo-Signature', ''))
```

### Delivery and retries

- Answer with any `2xx` within 8 seconds. Redirects are not followed.
- Sent right after the action. A failure is tried again after 1 min, 5 min, 30 min, 2 h,
  6 h, then once a day: 8 tries in all. Retries ride on later staff activity and the
  daily job, so they can be later than those times.
- The same event can arrive twice; use `id` to ignore repeats.
- **Send a test** in the card sends an `event: "test"` delivery.
- The card shows the last 20 deliveries and their result.
- Addresses must be `https` on a public host name (no IP addresses, `localhost` or
  internal names).

## Privacy

Webhook bodies carry only the candidate's id and the event. Events are kept with the
candidate and deleted with them (and by the retention clean-up); the delivery log keeps
30 days. See `docs/PRIVACY.md`.
