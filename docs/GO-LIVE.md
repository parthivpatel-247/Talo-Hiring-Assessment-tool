# Go-live checklist

Steps that need a person with access to Cloudflare, GitHub, email DNS or Hevo's
accounts. Nothing here changes code. Do them in this order; each says how to check it
worked. Commands run in the repo folder, logged in with `npx wrangler login`.

## 1. Know how to undo: backups

D1 keeps a restore point for every minute: **7 days back on the Workers Free plan, 30
days on Workers Paid** (Time Travel; always on, no cost). A restore **overwrites the
database in place**, and gives you a bookmark to undo the restore itself.

```bash
# Before any risky step, note where you are (prints a bookmark):
npx wrangler d1 time-travel info campus-hiring-assessment-db
npx wrangler d1 time-travel info talo-docs-db

# If something goes wrong, go back to a moment (Unix seconds) or a bookmark:
npx wrangler d1 time-travel restore campus-hiring-assessment-db --timestamp=UNIX_SECONDS
npx wrangler d1 time-travel restore campus-hiring-assessment-db --bookmark=BOOKMARK
```

For a copy you keep yourself (before moving accounts, or once a month):

```bash
npx wrangler d1 export campus-hiring-assessment-db --remote --output=backup-support-$(date +%F).sql
npx wrangler d1 export talo-docs-db --remote --output=backup-writers-$(date +%F).sql
```

These files hold candidates' personal data and the answer keys. `.gitignore` keeps
`backup*.sql` at the repo root out of git; store them somewhere private and delete them when no longer
needed.

**Check:** `time-travel info` prints a bookmark for both databases.

## 2. Try the risky changes on staging first

Staging is a separate Talo with empty databases (README, "Staging"). After the
one-time setup:

```bash
npm run migrate:staging && npm run deploy:staging
```

On `https://talo-staging.hevo-talo.workers.dev/admin/`:

1. **First multiple-choice question.** Add a few written questions, then one MCQ. The
   first MCQ rebuilds the question table once (README, "Multiple choice"); the
   questions you added must all still be there, with their marks and settings.
2. **Code at sign-in** (only once email is set up, step 3): turn it on in Overview →
   Emails to candidates, upload your own resume, and sign in at `/test/` with the code.
3. **The new link.** Open `/`: the site's first button goes to `/test/`.
4. **The checks after every deploy** (below).

Only then do the same on production (step 1's bookmark first).

### After every deploy (staging, then production)

```bash
node scripts/smoke-site.mjs https://talo-staging.hevo-talo.workers.dev   # pages, headers, sign-in walls
```

Then sign in as a manager: **Access → Site check**. It shows the version and what is set
up, and has two live tests:

- **Test the AI.** It must say `gpt-6-luna answered`. If it says the fallback answered,
  the key can't use `gpt-6-luna` yet: check the model's access in the OpenAI dashboard.
  **This must pass before 14 Jan 2027**, when OpenAI shuts down `gpt-4o-mini` and the
  fallback stops working. Once it passes on production, remove `OPENAI_FALLBACK_MODEL`
  from `wrangler.toml` (and run `node scripts/staging-config.mjs`).
- **Test the code server** (once it is set up, `docs/CODE-RUNNER.md`).

Then grade one test candidate end to end: the marks and reasons must look sensible.

## 3. Email (Gmail or Resend)

Needed for invite links by email, staff sign-in codes, candidate emails and Code at
sign-in. Without it all of these fall back to copying links by hand, or stay off.

### Gmail (Hevo's own Google Workspace)

Mail goes out from a Hevo mailbox through the Gmail API. Workspace allows about 2,000
emails a day per mailbox, plenty for a drive.

1. **A mailbox to send from**, for example `talo@hevodata.com`. It must be a real
   Workspace user (a Google Group or alias can't sign in).
2. **An OAuth client** in Google Cloud: open the project used for Google sign-in (or a
   new one), go to **APIs & Services → Library**, and enable the **Gmail API**. Under
   **APIs & Services → OAuth consent screen**, set it to **Internal**, so only Hevo
   accounts can use it and the token doesn't expire. Then, under **Credentials →
   Create credentials → OAuth client ID**, choose **Web application** and add
   `https://developers.google.com/oauthplayground` as a redirect URI.
3. **A refresh token for that one mailbox:**
   - Open https://developers.google.com/oauthplayground and click the gear icon.
   - Tick **Use your own OAuth credentials**, then paste the client ID and secret.
   - In step 1, enter the scope `https://www.googleapis.com/auth/gmail.send` and press
     **Authorize APIs**. Sign in **as the sending mailbox** (`talo@hevodata.com`).
   - Press **Exchange authorization code for tokens** and copy the **refresh token**.
4. **The secrets.** `EMAIL_API_KEY` is one line of JSON with the three values:

   ```bash
   npx wrangler secret put EMAIL_PROVIDER    # gmail
   npx wrangler secret put EMAIL_FROM        # Talo by Hevo <talo@hevodata.com>
   npx wrangler secret put EMAIL_API_KEY     # {"client_id":"…","client_secret":"…","refresh_token":"…"}
   ```

   This token can only send mail, and only as that mailbox. Signing out of the playground
   doesn't end it; to end it, remove access under the mailbox's Google Account →
   Security → Third-party access.

**Another way (for a Workspace admin):** create a service account with
**domain-wide delegation** for the `gmail.send` scope (Admin console → Security → API
controls), and put its whole JSON key in `EMAIL_API_KEY` with
`npx wrangler secret put EMAIL_API_KEY < key.json`, then delete the file. It works the
same, but that key can send as *anyone* in the domain, so the refresh token above is
safer.

### Resend (or SendGrid)

1. In Resend: **Domains → Add Domain**. Use a subdomain, for example
   `talo.hevodata.com` (Resend recommends a subdomain; you then send only from
   addresses on it).
2. Add the records Resend shows, exactly as shown. On Cloudflare DNS, "Sign in to
   Cloudflare" adds them for you; by hand they are an **MX** and a **TXT (SPF)** record
   named `send`, and a **TXT (DKIM)** record named `resend._domainkey`, all **DNS only**
   (grey cloud, not proxied). Paste only the name part, not the whole domain.
3. Wait for **Verified** (often minutes; DNS can take up to 72 hours). Then add a
   DMARC record, as Resend suggests.
4. Create an API key with sending access only, and set the secrets:

   ```bash
   npx wrangler secret put EMAIL_PROVIDER    # resend
   npx wrangler secret put EMAIL_FROM        # Talo by Hevo <talo@talo.hevodata.com>
   npx wrangler secret put EMAIL_API_KEY     # the Resend key
   ```

   (Add `--env staging` to set them for staging too.)

**Check (either way):** in Access, invite yourself at another address: the email arrives. In
Overview → Emails to candidates, the "Email isn't set up" note is gone.

### Optional: files in Amazon S3 (and video clips)

To keep resumes in S3 instead of D1, and to allow video clips: `docs/STORAGE.md`.

### Optional: running code in any language

For Java, C++, Go and the other languages to run (candidates' Run, and hidden program
tests), set up Hevo's code-running server and its two secrets: `docs/CODE-RUNNER.md`.
Without it, those answers are AI-marked as before.

## 4. Tell people about the new link

Since v1.8.0 the Support test is at **`https://talo.hevo-talo.workers.dev/test/`**;
`/` is the product site, whose first button goes to the test. Tell placement
coordinators before the next drive, and use `/test/` in invitations (Talo's own invite
emails already do). The Writers test stays at `/writers/`.

## 5. Hevo owns the code and the hosting

Today both are on personal accounts (Other gaps, item 2).

**GitHub.** In the repository's **Settings → General → Danger Zone → Transfer
ownership**, transfer it to Hevo's organisation. Keep it **private**: it holds the
answer keys. Then, on each computer: `git remote set-url origin <new URL>`, and check
the Actions tab runs on the next push.

**Cloudflare.** Workers and databases can't be moved between accounts; they are made
again in Hevo's account and the data copied across. Plan a quiet day (no drive
running), and expect a new address (`talo.<hevo-subdomain>.workers.dev`) unless a
custom domain is used.

1. Back up both databases (step 1, `d1 export`).
2. Log in to Hevo's account (`npx wrangler logout && npx wrangler login`), then create
   the databases and put their ids in `wrangler.toml`:
   `npx wrangler d1 create campus-hiring-assessment-db` and
   `npx wrangler d1 create talo-docs-db`.
3. Load the data: `npx wrangler d1 execute campus-hiring-assessment-db --remote --file=backup-support-….sql`
   (and the Writers file).
4. Set every secret again (`SESSION_SECRET` new, so everyone signs in again;
   `ADMIN_PASSWORD`, `OPENAI_API_KEY`, and the optional Google and email ones).
5. `npm run deploy`, sign in, and check candidates, questions and results are there.
6. Add the new address's `/api/admin/auth/google/callback` to the Google OAuth client
   (email needs no change: it goes by domain), then tell people the new address. Delete the old Worker and databases only after a drive
   has run on the new one.

**Check:** the new address serves `/`, `/test/`, `/writers/` and `/admin/`, and
`/api/health` answers `{"ok":true}`.

## 6. Before each drive

- Overview shows no "Candidates can't start yet" warning.
- A test candidate (you) can sign in at `/test/` and read the rules.
- Know today's bookmark (`time-travel info`), in case you need to undo something.
- `docs/ADMIN-GUIDE.md` has what to do on the day.
