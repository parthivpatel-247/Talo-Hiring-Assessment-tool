# What Talo costs to run

Figures checked on 30 Dec 2026 (sources at the end). Prices change: check before budgeting.

## Cloudflare (Workers Free plan, $0)

| Limit (Free, per account) | A 100-candidate drive |
|---|---|
| 100,000 requests a day | about 18,000 (measured, `npm run test:limits`) |
| D1: 100,000 rows written a day | about 35,000 (about 350 per candidate) |
| D1: 5,000,000 rows read a day | about 100,000, plus about 1,000 a minute per open admin tab |
| D1: 5 GB in total, 500 MB per database | a few MB of answers per drive; resumes in D1 unless S3 is used |
| 10 ms of CPU per request | candidate requests stay well under it |

Since 1 Sep 2026, D1 queries **fail** for the rest of the day (until midnight UTC) once
the daily read or write limit is passed. A drive of about 100 candidates fits; two big
drives on the same day, or several admin tabs left open for hours, may not. The
**Workers Paid plan ($5 a month)** includes 10 million requests and 50 million D1 rows
written a month, and removes this worry. Switch to it before a drive much bigger than
100, or before running drives back to back.

## OpenAI

Talo uses `gpt-6-luna` (OpenAI's named replacement for `gpt-4o-mini`, which shuts down
on 14 Jan 2027): $0.10 per million input tokens, $0.50 per million output tokens.

A candidate needs roughly 20,000 input and 4,000 output tokens: resume reading, grading
each answer, the interview guide and the feedback. That is about **half a US cent per
candidate**, or under a dollar for a 100-candidate drive (an estimate, not a
measurement). Question enrichment and AI drafts are a few cents each time.

Company workspaces use their own OpenAI key unless `WORKSPACE_SHARED_AI` lends Hevo's,
in which case each company's monthly allowance caps what Hevo pays.

## Optional extras

| Extra | Cost |
|---|---|
| Email (Gmail through Hevo's Google Workspace) | $0 extra; about 2,000 emails a day per mailbox |
| Code-running server (`docs/CODE-RUNNER.md`) | $0 on a free cloud VM, or an existing Hevo machine |
| Amazon S3 for files and video (`docs/STORAGE.md`) | well under $1 a month for a 100-candidate drive |
| Interview tool (ScreenAI) | runs on its own hosting |

## Sources

- Cloudflare Workers pricing: https://developers.cloudflare.com/workers/platform/pricing/
- Cloudflare D1 pricing: https://developers.cloudflare.com/d1/platform/pricing/
- D1 free-tier enforcement: https://developers.cloudflare.com/changelog/post/2026-09-01-d1-free-tier-limit-enforcement/
- OpenAI pricing: https://developers.openai.com/api/docs/pricing
- OpenAI deprecations: https://developers.openai.com/api/docs/deprecations
