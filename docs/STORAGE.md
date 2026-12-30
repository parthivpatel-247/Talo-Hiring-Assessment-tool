# File storage: D1 or Amazon S3

Talo keeps resume PDFs in each team's own D1 database by default (`src/lib/files.ts`).
That is free and needs nothing set up, but a D1 database holds at most 500 MB, too
little for video. Moving files to **Amazon S3** removes that limit and makes **video
clips** possible (`src/lib/videos.ts`).

## What changes with S3

- **New files** (resumes, live-interview resumes, video clips) go to the bucket, under
  `<S3_PREFIX><team>/…` (and `ws/<company>/` first for a company workspace).
- **Older files** stay in D1 and keep working. **Resumes → Photo check → Move older files
  to S3** moves them, a few per click-step, until none are left.
- **Deleting** a candidate, and the 15-day clean-up, delete the bucket copies too. If the
  bucket refuses, nothing is deleted that run, and the next run tries again (no row is
  ever left pointing at a missing file, and no file is left without its row).
- **Video clips** can be switched on (below).

## Setting it up

1. **Bucket** (AWS console → S3): one private bucket in the region nearest the drives,
   e.g. `ap-south-1`.
   - Block all public access: on.
   - Default encryption: on (SSE-S3 is enough).
   - Versioning: off. With it on, a deleted file lingers as an old version, which goes
     against the 15-day deletion.
   - Optional safety net: a lifecycle rule that expires objects under `support/videos/`
     and `writers/videos/` after 30 days. Talo deletes them itself after 15.
2. **A user only for Talo** (IAM → Users → create, no console access), with this policy and
   an access key:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
       "Resource": "arn:aws:s3:::YOUR-BUCKET/*"
     }]
   }
   ```

   Deleting many files at once (`DeleteObjects`) needs only `s3:DeleteObject`.
3. **Talo's settings:**

   ```bash
   npx wrangler secret put S3_BUCKET              # YOUR-BUCKET
   npx wrangler secret put S3_REGION              # ap-south-1
   npx wrangler secret put S3_ACCESS_KEY_ID
   npx wrangler secret put S3_SECRET_ACCESS_KEY
   # optional: S3_PREFIX (e.g. talo/), S3_ENDPOINT for an S3-compatible store (https only)
   ```

   Then add `FILE_STORE = "s3"` under `[vars]` in `wrangler.toml`, run
   `node scripts/staging-config.mjs`, and deploy. (Staging can use the same bucket with
   a different `S3_PREFIX` set as a staging secret.)
4. **Check:** Resumes → Photo check → File storage says "New files go to Amazon S3".
   Upload a resume and open it from the candidate's page.

To go back to D1, remove `FILE_STORE`. Files already in the bucket can then no longer
be read, so move back only before any drive uses S3.

## Video clips

Resumes → Photo check → **Also record a 10-second video clip**. It needs S3 and the photo
check on. At each photo moment (the start and up to two random times) the candidate's
browser records 10 seconds of camera video, with no sound, at 320×240 (about 200 KB),
and sends it to Talo, which puts it in the bucket. Staff watch the clips on the
candidate's page. At most 3 per candidate. Browsers that can't record WebM (Safari)
send photos only.

Turn it on only once Hevo has agreed it may be used, and add it to the privacy notice
candidates see (`docs/PRIVACY.md` lists it).

## Cost

S3 for a drive of 100 candidates: about 100 resumes (20 MB) and 300 clips (60 MB), kept
for 15 days. That is well under a dollar a month in storage and requests. Watching clips
costs a little data transfer out.
