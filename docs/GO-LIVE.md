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

Only then do the same on production (step 1's bookmark first).

## 3. Email (Resend)

Needed for invite links by email, staff sign-in codes, candidate emails and Code at
sign-in. Without it all of these fall back to copying links by hand, or stay off.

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

**Check:** in Access, invite yourself at another address: the email arrives. In
Overview → Emails to candidates, the "Email isn't set up" note is gone.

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
