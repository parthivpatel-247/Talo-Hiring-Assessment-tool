# Company workspaces (outside companies): design

Status: **switched on** (`WORKSPACES_ENABLED = "true"` since v1.11.9), **live once a
domain is set**: until `WORKSPACE_BASE_DOMAIN` names a domain, nothing changes for Hevo.
This page is the design, what is built, what isn't yet, and the steps to add a company.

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

## Adding a company

Hevo's owner (the main manager account, `ADMIN_EMAIL`) does this in **admin → Platform**.
Nobody else sees that page, and it doesn't exist on a company's own host.

### 1. Keep a pool of company databases ready (once per database)

A binding can't be added while the Worker runs, so databases are made ahead of time.
Each one waits, unused, until a company is given it.

```bash
npx wrangler d1 create talo-co-1
# In wrangler.toml, top level next to DB:
#   [[d1_databases]]
#   binding = "DB_CO_1"
#   database_name = "talo-co-1"
#   database_id = "<id from the command above>"
#   migrations_dir = "migrations"
npx wrangler d1 migrations apply talo-co-1 --remote
npx wrangler deploy
```

The Platform page lists every `DB_CO_*` database that no company uses yet ("free").

### 2. A company asks, or you add it

- **Sign-up:** the product page shows **Use Talo for your company** (only while
  workspaces are on). A request has the company, a contact name and work email, an
  address name they'd like (`acme` → `acme.<domain>`), how many candidates a year, and a
  note. It waits on the Platform page; Hevo's owner gets an email if Talo's sender is set
  up. A hidden form field stops simple bots, the same email can't queue twice, and at
  most 100 requests wait at once.
- **Approve** gives the company the first free database, creates its workspace with the
  default limits, and emails the contact a one-use invite to become its first manager
  (the link is also shown, to copy, in case email isn't set up). You can change the
  address name before approving. **Decline** sends nothing.
- **Add a company yourself:** name, address name and the first manager's email.

Decided requests are deleted after 180 days.

### 3. Run it

On the Platform page, each company shows this month's use against its limits:

| Limit | Default | Counted |
|---|---|---|
| New candidates a month | 500 | resumes uploaded this calendar month (UTC); extra files in an upload are skipped with a reason |
| Staff | 15 | accounts plus pending invites; a new invite or account over the limit is refused |
| Shared AI calls a month | 2,000 | only when the company uses Hevo's key (`WORKSPACE_SHARED_AI = "true"`); with its own key there is no limit |

- **Limits** changes them (within a minute).
- **Invite a manager** sends another one-use manager invite.
- **Pause** refuses the company's staff and candidates until **Resume**; nothing is deleted.

The company's managers see their own use and limits under Workspace settings.
Every Platform action is in Hevo's Activity log.

### The same, with a key (scripts)

The bearer-key API does the same as the page, on Hevo's own host, with
`Authorization: Bearer $PLATFORM_KEY` (a secret, 24+ characters):

```bash
curl https://<hevo talo host>/api/platform/workspaces -H "Authorization: Bearer $PLATFORM_KEY"
curl -X POST https://<hevo talo host>/api/platform/workspaces \
  -H "Authorization: Bearer $PLATFORM_KEY" -H "Content-Type: application/json" \
  -d '{"slug":"acme","name":"Acme Corp","contactEmail":"hr@acme.com"}'      # binding: the first free one
curl -X POST https://<hevo talo host>/api/platform/workspaces/acme/owner-invite \
  -H "Authorization: Bearer $PLATFORM_KEY" -H "Content-Type: application/json" \
  -d '{"email":"hr@acme.com","send":true}'
```

Also: `POST /workspaces/:slug/status {"status":"suspended"}`, `PUT /workspaces/:slug/limits
{"limits":{"candidatesPerMonth":300}}`, `POST /requests/:id/approve` and `/decline`.

### Turning it on (once)

- **Settings in `wrangler.toml` `[vars]`:** `WORKSPACES_ENABLED = "true"` (already set)
  and `WORKSPACE_BASE_DOMAIN = "talo.app"` (your domain; empty until you choose one). Run
  `node scripts/staging-config.mjs` so staging gets them too.
- **Secret (only for the scripts API):** `npx wrangler secret put PLATFORM_KEY`.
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
2. **Fully automatic sign-up.** Sign-up requests and a pool of ready databases are
   built (v1.11.9); a person still approves each company. Creating databases on the fly
   needs the Paid plan and Cloudflare's API.
3. **More than the two teams per company.** A company can have Support and Writers
   (v1.12.8, below); a third kind of team would be new work. Google sign-in on company
   hosts is built (v1.12.7, below).
4. **Taking payments.** Plans and monthly bills are built (v1.13.1, below); Talo does
   not take money. Hevo invoices and collects, then marks the month paid.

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

## Google sign-in for companies (optional)

Company staff sign in with invite links, email codes and passwords, like Hevo's. To
offer **Continue with Google** on company hosts too:

1. Google sign-in must already work on Hevo's own Talo (`GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`).
2. In Google Cloud console → the same OAuth client → **Authorized redirect URIs**, add one
   line: `https://<Hevo's Talo host>/api/admin/auth/google/relay`. Google can't take a
   wildcard for every company, so every company host uses this one address.
3. In `wrangler.toml` `[vars]`: `WORKSPACE_GOOGLE = "true"` and
   `GOOGLE_RELAY_HOST = "<Hevo's Talo host>"`, then `node scripts/staging-config.mjs` and
   deploy.

How it stays safe (`src/lib/google-relay.ts`): the company host signs the state with a key
only Talo has, so Hevo's host forwards Google's answer only to the company that started
it, and only to an active one. The company host then finishes on its own: its own
state cookie and PKCE verifier (a code that leaks on the way can't be used), and its own
staff accounts and sign-in rules. A Google account matches only an account or invite
in that company's database.

## A Writers team for a company (optional)

A company starts with one team (the Support-style test). To give it the Writers test as
well, it needs a second database with the Writers tables:

```bash
npx wrangler d1 create talo-cw-1
# In wrangler.toml, top level:
#   [[d1_databases]]
#   binding = "DB_CW_1"
#   database_name = "talo-cw-1"
#   database_id = "<id>"
#   migrations_dir = "migrations-docs"
npx wrangler d1 migrations apply talo-cw-1 --remote
npx wrangler deploy
```

Then Platform → the company → **Add a Writers team** (it takes the next free `DB_CW_*`).
The company then works like Hevo's Talo with two teams: staff, sign-in and company
settings stay in its main database; Writers candidates, questions and answers are in
the Writers one, and its students use `https://<company>.<domain>/writers/`. The
company's first manager (its contact email) is the **owner** and can run both teams and
add people to each; everyone else gets the teams they are added to. Each team's
candidates count separately against the monthly limit. The daily clean-up covers both.

## Bills (`src/lib/billing.ts`)

Platform → **Companies → Limits → Plan** sets each company's plan: a currency, a monthly
fee, the candidates included, a price for each candidate over that, and a price per
1,000 AI calls on Talo's shared key (`WORKSPACE_SHARED_AI`; a company with its own key
is not charged for AI). Platform → **Bills** shows each company's month: candidates, AI
calls, the amount and how it adds up.

- **Candidates are counted as they are added** (`workspace_usage`, kind `cand`), so the
  15-day clean-up doesn't lower a month's count, and doesn't give back the monthly
  allowance either. Both teams of a company are added up.
- **Talo takes no payments.** Send the invoice the usual way (the CSV has every
  company's month), then **Mark paid**, with a note such as the invoice number. A paid
  month keeps the figures it was paid on, even if the plan changes later; **Undo**
  makes it follow the plan again.
- Only a finished month can be marked paid. The page shows 20 companies at a time (two
  database reads each).

