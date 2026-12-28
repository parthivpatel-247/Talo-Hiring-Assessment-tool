# Company workspaces (outside companies): design

Status: **built, switched off.** Nothing changes for Hevo until `WORKSPACES_ENABLED` is
`"true"`. This page is the design, what is built, what isn't yet, and the steps to add
a company.

## The model

- **One database per company.** Each company gets its own D1 database: its candidates,
  resumes, questions, staff accounts, sessions, invites and settings. Nothing about one
  company is in another's database, and Hevo's own databases (`DB`, `DB_WRITERS`) are
  never a company's.
- **One host per company:** `<slug>.<WORKSPACE_BASE_DOMAIN>`, e.g. `acme.talo.app`.
  Hevo's own Talo stays on its current host.
- **One Worker for everyone.** The same code serves every company. The company's
  database is bound to the Worker as `DB_CO_<NAME>`, and a `workspaces` table in Hevo's
  main database maps the slug to that binding.
- **Teams inside a company:** a company workspace starts as one team (the Support-style
  test). Several teams per company (tables tagged by team, as decided in November) is
  a later step.

## How a request finds its company (`src/lib/workspaces.ts`)

1. The host is `<slug>.<base domain>`. Otherwise it's Hevo's own Talo, as today.
2. The slug is looked up in `workspaces` (cached for 60 s per Worker instance):
   - unknown → 404;
   - suspended → 403;
   - binding missing → 503.
3. The request runs with an environment where:
   - `DB` and `AUTH_DB` are the company's database;
   - the session secret is derived per company, so a session or candidate token from
     one company is worthless on another (tested).
4. These Hevo settings are **removed** from a company's environment:
   - Hevo's manager and panel logins (`ADMIN_*`, `PANEL_*`);
   - Google sign-in;
   - Hevo's email sender;
   - the Writers database and settings;
   - `COLLEGES`;
   - the interview tool;
   - Hevo's OpenAI key, unless `WORKSPACE_SHARED_AI` is `"true"` (each company adds its
     own in Workspace settings);
   - the platform key.

   A company's staff sign in only with accounts in their own database, made through
   invite links.
5. The nightly clean-up runs the same retention in every active company's database.

## Adding a company (Hevo's platform admin)

```bash
# 1. Its database
npx wrangler d1 create talo-co-acme

# 2. Bind it in wrangler.toml (top level, next to DB):
#    [[d1_databases]]
#    binding = "DB_CO_ACME"
#    database_name = "talo-co-acme"
#    database_id = "<id from step 1>"
#    migrations_dir = "migrations"

# 3. Talo's tables, then deploy
npx wrangler d1 migrations apply talo-co-acme --remote
npx wrangler deploy

# 4. Register it and invite its first manager (PLATFORM_KEY is a secret, 24+ characters)
curl -X POST https://<hevo talo host>/api/platform/workspaces \
  -H "Authorization: Bearer $PLATFORM_KEY" -H "Content-Type: application/json" \
  -d '{"slug":"acme","name":"Acme Corp","binding":"DB_CO_ACME"}'
curl -X POST https://<hevo talo host>/api/platform/workspaces/acme/owner-invite \
  -H "Authorization: Bearer $PLATFORM_KEY" -H "Content-Type: application/json" \
  -d '{"email":"hr@acme.com"}'
# → a one-use link to https://acme.<base>/admin/#invite=…; send it to the company
```

To pause a company: `POST /api/platform/workspaces/acme/status {"status":"suspended"}`.
`GET /api/platform/workspaces` lists them with whether each database is bound.

### Turning it on (once)

- **Settings in `wrangler.toml` `[vars]`:** `WORKSPACES_ENABLED = "true"` and
  `WORKSPACE_BASE_DOMAIN = "talo.app"` (your domain). Run
  `node scripts/staging-config.mjs` so staging gets them too.
- **Secret:** `npx wrangler secret put PLATFORM_KEY`.
- **DNS:** a wildcard Worker route `*.talo.app/*` for this Worker, and a proxied
  wildcard DNS record. Custom domains don't take wildcards; routes do.
- **The home page:** add `run_worker_first = ["/"]` under `[assets]` in `wrangler.toml`.
  A company's `/` then goes straight to its sign-in (`/admin/`), and Hevo's `/` still
  shows the product page (one Worker request per visit to `/`).
- **AI:** leave `WORKSPACE_SHARED_AI` unset (each company brings its own key), or set it
  to `"true"` to lend Hevo's key to companies without one.

## Limits and cost (Cloudflare, as of December 2026)

| | Workers Free | Workers Paid ($5/month) |
|---|---|---|
| D1 databases per account | 10 | 1,000,000 (first 100,000 included) |
| Size of one database | 500 MB | 10 GB |
| Storage per account | 5 GB | 1 TB |

Source: [D1 limits](https://developers.cloudflare.com/d1/platform/limits/).

- **Free plan room.** Hevo already uses 4 databases (Support and Writers, production
  and staging), so the Free plan leaves room for about **6 companies**. Beyond that,
  or for any paying customer, the Workers Paid plan is needed, which conflicts with
  the zero-cost goal for Hevo's own use.
- **Bindings.** One Worker can bind about 5,000 D1 databases. Each new company is a
  `wrangler.toml` change and a deploy (a binding can't be added at runtime).
- **AI cost.** Each company adds its own OpenAI key (Workspace settings), so its resume
  reading and grading run on its own account. Without one, AI features are off for it,
  unless `WORKSPACE_SHARED_AI = "true"` lends Hevo's key to every company without one
  (then Hevo pays).

## Not built yet (in order)

1. **Product decisions.**
   - Pricing.
   - Terms of service and a data processing agreement (Hevo becomes a processor for
     the company's candidates).
   - A privacy notice per company.
2. **Self-serve sign-up.** Today Hevo's platform admin creates each company. A sign-up
   page would need the Paid plan and automation (database creation through
   Cloudflare's API) or a pool of pre-created databases.
3. **Several teams per company,** and Google sign-in per company host (Google needs
   each redirect URL registered).
4. **Usage metering** per company (AI calls, candidates), if Hevo lends its AI key or
   charges by use.

## A company's own settings (`src/lib/workspace-settings.ts`)

A company's manager sets these on the Resumes page (**Workspace settings**, shown only
on a company host):

| Setting | What it does |
|---|---|
| OpenAI API key | Resume reading, grading and question help run on the company's account |
| Email provider, sender and key | Invites, sign-in codes and results come from the company's own address (Resend or SendGrid; the domain must be verified there) |
| Logo | Shown with the company's name ("Talo for Acme Corp") on its candidate and staff pages |

- **Where the keys are kept:** in the company's own database, encrypted with AES-GCM.
  The encryption key is derived from Talo's `SESSION_SECRET` and the company's slug.
  - Keys are never sent back to a browser: the page shows only the last 4 characters.
  - If `SESSION_SECRET` changes, stored keys can't be read, and the company enters them
    again.
- **Timing:** changes apply within a minute (each server instance caches them for 60
  seconds).
- **Colleges:** each company already has its own list, in its database.
