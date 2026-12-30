# What Talo keeps, and for how long

*An internal description of how Talo handles personal data, from the code as of
v1.8.4. It is a starting point for Hevo's privacy notice, not legal advice: have
whoever owns privacy at Hevo review it before anything is published to students.*

## Whose data

- **Campus candidates** (Support and Writers): students shortlisted for a drive.
- **Live-interview candidates** (Support): experienced hires interviewed on a call.
- **Staff**: Hevo people with an admin account.

## Campus candidates

| What | Where it comes from | Kept |
|---|---|---|
| Resume PDF | uploaded by the hiring team | 15 days |
| Name, email, college; skills and projects read from the resume | the resume (read by AI), corrected by the team | 15 days |
| The questions given, every answer, when each part started and ended | the test | 15 days |
| Times they left the page or full screen; pastes in open-book parts | the test page | 15 days |
| AI marks, reasons and deductions; manual marks; shortlist or reject | grading and the team | 15 days |
| Interview questions written for them | AI, from their resume and answers | 15 days |
| Activity log entries about them (who changed what) | the admin | 15 days |
| Which emails Talo sent them (invite, reminder, result) and when | Emails to candidates | 15 days |
| The interview time they booked (and when) | the booking page | 15 days, with the candidate (deleting a candidate by hand frees their slot) |
| Extra time on the clock (a percentage only, never the reason), if the team gave it | the team | 15 days |
| Feedback written for them (summary, strengths, what to work on, a level per section), who wrote or edited it, and when it was emailed | AI from their graded answers, edited by the team | 15 days |
| Their rating of the test (1–5) and comment, if they gave one | the candidate, after submitting | 15 days |
| How each Part 1 answer was typed (edits every few seconds), on the Support test | the test page | 15 days, with the answer |
| A fingerprint of each distinctive answer (64 numbers from which the answer can't be rebuilt), the question, the college and the month | made when staff run Similar answers | linked to the candidate for 15 days; then only the fingerprint, question, college and month are kept, for 2 years, to spot answers reused in later drives (no name, email or answer) |
| Hiring stage after shortlisting (Interview, Offer, Hired, Not selected, Withdrew), who moved them, when, and the team's note | the team | 15 days |

**How the 15 days work.** Every night (03:00 UTC) Talo deletes every candidate whose
resume was uploaded more than 15 days earlier, with everything in the table above,
in one go. If a resume file can't be deleted that night, nothing about those
candidates is deleted and the clean-up tries again the next night; the Activity log
records both outcomes. The period is `DATA_RETENTION_DAYS` (Support) and
`WRITERS_DATA_RETENTION_DAYS` (Writers) in `wrangler.toml`. A manager can also
**Delete** a candidate at any time.

**Exports are copies.** A CSV export downloaded before the 15 days is outside Talo and
is not deleted with it. Store it where Hevo keeps hiring records.

**Photo check (off by default):** only if a manager turns it on, candidates are asked
for their camera and up to 3 small photos (one at the start, up to two at random) are
kept with their record, shown only to that team, and deleted with it (15 days). A
candidate who refuses still takes the test. **Before turning it on, Hevo should decide
whether it may collect candidates' photos, and say so in its privacy notice** (this is
biometric-adjacent personal data in many places).

**Sign-in codes:** when Code at sign-in is on, a 6-digit code is emailed to the student
and only an HMAC of it is kept, for 10 minutes; the row (send count only) is deleted
with the candidate.

**Not collected from campus candidates:** passwords (they sign in with their email),
IP addresses, webcam or screen recordings, location.

## Live-interview candidates

The resume, the focus note, AI resume probes, the test's frozen cases, every answer
(with snapshots every 20 seconds or 20 words), the test's events (opened, tab
switches, copy and paste attempts), marks, verdicts and the decision. When the test
starts, Talo also records the browser's user agent and the **IP address** it was
taken from.

**Kept for 180 days after the last activity on the candidate**: any change to them
(the decision included), a test issued, started or handed in, a mark or a verdict.
Every night Talo then deletes all of the above, their tests and the log of AI calls
made for them, and records it in the Activity log. The period is
`LIVE_RETENTION_DAYS` in `wrangler.toml`. A manager can tick **Keep** on a candidate to
hold them past it (recorded in the Activity log), or remove a candidate at any time.

## Staff

Name, email, role in each team, a salted password hash (or the Google account id for
Google sign-in), when and how they last signed in, active sessions, and the Activity
log of their actions. Sign-in codes and invite links are stored only as hashes, and
expire (codes after 10 minutes, invites after 7 days, reset links after 1 hour); used
and expired ones are cleared nightly.

## Sign-in protection

To slow down password guessing, Talo counts sign-in attempts per network and per
account. It stores a keyed hash of the network and email, never the address itself,
and clears old counters nightly.

## Who processes the data

- **Cloudflare** hosts Talo (Workers) and its databases (D1), including the resume
  PDFs.
- **OpenAI** receives resume text (to read the name, email and skills, and to write
  probes and interview questions) and candidates' answers with the questions (to
  suggest marks). Talo calls OpenAI's API from the server only; what OpenAI keeps is
  set by Hevo's API agreement with OpenAI, which the account owner should confirm.
- **Resend or SendGrid**, if an email provider is set up: staff email addresses (for
  sign-in codes and invites) and, when a manager sends them or Code at sign-in is on,
  campus candidates' names and email addresses with the invite, reminder, result or
  sign-in code email.
- **Hevo's interview tool (ScreenAI)**, only if it is connected (three secrets, off by
  default) and only for a candidate a manager sends: their name, email, college, resume
  PDF, skills and Talo marks. It sends back the interview's status, score, verdict and a
  link to its report, kept with the candidate in Talo. The tool keeps its own copy under
  its own rules (`docs/INTERVIEW-TOOL-API.md`).
- **Video clips** (off by default; only with files in Amazon S3 and the photo check on):
  up to three 10-second camera clips per candidate, no sound, kept in Hevo's S3 bucket,
  shown only to the team, and deleted with the candidate (after 15 days). No AI looks at them.
- **Files in Amazon S3** (when `FILE_STORE = "s3"`): resumes and clips sit in Hevo's own
  private, encrypted bucket instead of D1, under the same deletion rules.
- **Coding pads** (live interviews): the code typed in a pad, its snapshots (every 15
  seconds) and the last output are kept with the live candidate and deleted with them
  (Delete, or the live retention period).
- **Code-running server** (`docs/CODE-RUNNER.md`, when set up): a candidate's code and the
  test input go to Hevo's own server to run, and only the output comes back. The server
  keeps nothing and never gets the candidate's name or email.
- **Workspace sign-up requests** (product page): a company contact's name, work email,
  company and note, kept in Hevo's main database to reply to the request, and deleted
  180 days after it is approved or declined.
- **API and webhooks** (`docs/API.md`): a manager-created API key can read candidates'
  names, emails, colleges, status, stage, marks by section and interview time, never
  answers or keys. Webhooks send only the candidate id and the event; queued events are
  deleted with the candidate and by the retention clean-up.

## Who can see it

Only Hevo staff with an account in that team: managers and owners see everything in
the team; panel members see and grade campus candidates; interviewers see campus
results and only the live candidates assigned to them. One team never sees the other
team's candidates. Model answers, rubrics and scores are never sent to a candidate's
browser.

## Requests from candidates

A candidate who asks for their data to be removed: a manager opens them in the admin
and presses **Delete** (campus) or removes them in **Live interviews**. That removes
everything listed above for them, except Activity log entries, which follow the
15-day period.
