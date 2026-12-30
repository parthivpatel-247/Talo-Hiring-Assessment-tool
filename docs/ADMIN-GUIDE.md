# Running a campus drive in Talo

For managers and panel members. Everything is in the admin at
`https://talo.hevo-talo.workers.dev/admin/`. Pick the team (Support or Writers) at
the top of the sidebar; each team has its own candidates, questions and settings.

Button and card names below are as they appear on the page.

## A week before

1. **People.** In **Access**, invite everyone who will help: managers run the drive;
   panel members view, grade, shortlist and export; interviewers only look. An invite
   link works once, for 7 days. See the README, "Roles".
   **Two-step sign-in** (recommended for managers): each person turns it on from the
   left menu (**Two-step sign-in**), scanning a QR code with an authenticator app and
   saving 10 backup codes. A manager can require it for managers or for everyone
   (**Access → Sign-in options**). If someone loses their phone and backup codes, a manager uses
   **Turn off two-step (lost phone)** on their row in Access.
2. **Question bank.** In **Question bank**, check there are enough active questions
   for every type. Each candidate gets the counts set in **Resumes → Assessment
   length**, and **Overview** warns you if the bank is too small to draw a set
   ("Candidates can't start yet"). Mark a question **Every candidate** to give it to everyone; the rest
   are drawn by least-used rotation, so the bank is used evenly. On Support you can
   also add multiple-choice questions (type MCQ), marked instantly; set how many each
   student gets under MCQ in Assessment length.
   For Python questions, **Examples candidates can run** (one `args -> expected` per
   line) gives students a **Run on the examples** button during the test. Keep the
   harder cases in **Test inputs**, which only staff see.
   **Draft questions with AI** (Question bank, Support): pick a type, a topic and a level,
   and AI writes up to 5 original questions with a model answer. They wait as drafts:
   read each one, fix it, then **Approve** (it joins the bank like any new question) or
   **Discard**. No candidate ever gets an unapproved draft.
   **SQL questions that change data:** a question can ask for an `INSERT`, `UPDATE` or
   `DELETE`. Write the model answer as those statements; the hidden-test check then
   compares the tables after the candidate's statements with the tables after yours.
   **Program tests (any language):** with Hevo's code-running server set up
   (`docs/CODE-RUNNER.md`), a DSA question can have examples and hidden tests written as
   input and expected output. Candidates writing Java, C++, Go and the rest can then run
   their program, and staff check it on the hidden tests after the test.
3. **Assessment length and settings** (on the **Resumes** page). Set the questions and
   minutes. On Support, **Assessment settings** has the optional second part (open
   book), "Chosen questions last" and **Candidates can run their code** (a Run
   button under SQL and Python answers: the rows a query returns on the sample tables,
   or what the code prints; it never marks anything). DSA answers can be in any of 11
   languages; the candidate's choice shows next to the answer and the AI grader is told. Changes apply to candidates who
   start after you save.
4. **Photo check** (Resumes page) stays off unless Hevo has agreed to use it. When on,
   candidates are asked for their camera and the photos appear on their page.
5. **Paper rules** (optional, Resumes page): to give every candidate a balanced paper,
   tag questions by topic and difficulty (Question bank → View), then add rules such
   as "1 SQL · easy" and "1 SQL · hard · joins". Each rule shows how many active
   questions match; a red one means candidates can't start until you add or tag more.
6. **Colleges.** In **Resumes → Colleges**, name the colleges in this drive, so
   candidates can be grouped and filtered.
7. **Tell the candidates.** `docs/CANDIDATE-GUIDE.md` is written to be pasted into the
   invitation email. With an email provider set up, Talo can send it for you once the
   resumes are in: **Overview → Emails to candidates → Invite** (add the date and time
   to the text first, and **Preview** before you send). Ask students to open
   **`/check/`** (Writers: `/check/?team=writers`) on their own computer a day or two
   before: it finds a blocked camera, full screen or a slow network before the test.

## The day before

1. **Upload resumes.** In **Resumes**, pick the college and upload the shortlisted
   students' PDFs (they go up 10 at a time; you can select many). Talo reads each
   resume with AI to find the name and email. That email is the only way in: a
   student can sign in only with an email that matches a resume.
2. **Check the emails.** Fix any email the AI read wrongly or couldn't find
   (scanned PDFs have no text to read). A wrong email means a student who can't sign
   in on the day.
3. **Try it yourself.** Upload your own resume, sign in at `/test/` (Support) or
   `/writers/` (Writers) and look at the rules page. Don't press Begin unless you
   want to use up a test; **Delete** the row afterwards.
4. **Schedule and extra time** (optional). Under **Overview → Test status**, a manager
   can set **Opens** and **Closes** times, so the test opens and closes by itself.
   Closing only stops new starts: anyone already in the test keeps their own clock.
   Pressing **Open** or **Close** by hand removes the schedule. A student who needs
   extra time (for example, for an accessibility need agreed in advance) gets it on
   their own page: **Extra time** +10% to +100%, saved before they start. It applies to
   every part they start after that. Don't write the reason in Talo.

## On the day

1. **Open the test.** Students can sign in and read the rules at any time, but can
   start only while the test is open: **Overview → Test status → Open the test**
   (or the **Test room**). Close it again once everyone has started, so nobody new can
   begin. With a schedule, this happens by itself, and a student who comes early sees
   when it opens.
2. **Watch the Test room** (left menu). It lists everyone in the test right now, with
   time left, when their page last checked in, how many questions they've answered,
   how often they left the test, and pastes in the open-book part. It updates every
   10 seconds. **Connection lost** (red) means their page hasn't checked in: their
   clock is paused until it reconnects. On Support the test submits itself if someone
   stays away from the page for more than 10 seconds. The **Candidates** table on the
   Overview still shows each status.
3. **When something goes wrong:**

   | Situation | What to do |
   |---|---|
   | "Your assessment is not ready yet" | The bank is too small for the counts: add questions or lower the counts in **Resumes → Assessment length**, then ask them to try again. |
   | A student can't sign in | Check the email on their resume row (**Resumes**); fix it there. |
   | A student never gets their code | Check the spam folder; they can press **Send a new code** (3 per 15 minutes). If email is down for everyone, turn **Code at sign-in** off (Overview → Emails to candidates). |
   | "Sign-in paused" | Many wrong sign-ins from the campus network pause it for a few minutes. A manager can press **Overview → Lift sign-in pauses**. |
   | Their internet dropped | Nothing: the clock pauses and resumes by itself (up to 10 minutes of pauses in all). Tell them not to refresh. |
   | They refreshed or closed the page | The test was submitted. **Resume** gives the same questions and answers with a fresh clock; **Retake** gives a new set. |
   | Someone else started the test on their account | **Revoke access** (this also marks them Rejected), then **Restore access** and **Retake** for the real student. |
   | A student lost time (power cut, laptop swap) | A manager presses **+5** or **+10** (minutes) on their row in the **Test room**. If the whole room lost time, use **Give everyone more time**. The candidate's clock updates within 10 seconds. |
   | The time is up but a student is still "in progress" | **Force submit**. Talo also closes an abandoned test 30 minutes after its time, when the dashboard refreshes or you grade. |

## After the test

1. **Grade.** First press **Check code on hidden tests** (Results analysis; Analyze
   offers it too): this browser runs each code answer, a few minutes for a full drive,
   and the AI gets the results. Python and JavaScript answers run on the question's
   test inputs; SQL answers run on the sample tables and any **hidden datasets** you
   added to the question (Question bank → View), against the model answer.
   Then **Results analysis → Analyze all submissions**. The AI marks each answer
   with reasons and deductions; leave the page open until it finishes (it works in
   small batches).
2. **Review.** Open a candidate to see every answer, the AI's marks and reasons, and
   their tab switches. Under an SQL answer, **Run against the sample tables** shows what
   the query actually returns next to the expected output; under a Python answer, **Run
   the tests (Python)** calls the candidate's function with the question's test inputs
   and compares it with the model answer (set the inputs on the question, one call's
   arguments per line, or let Enrich all fill them). AI marks can be wrong: a manager can change one answer's mark,
   or the final total, with a reason (**manual marks**). The AI's mark stays visible,
   and grading again never overwrites a manual mark.
3. **Check for copying.** **Overview → Similar answers → Check all answers** lists
   candidates whose answers to the same question are close (code even with names
   changed), with the answers side by side, and answers close to one from an
   **earlier drive** (only a fingerprint of the old answer is kept, so run this once
   per drive). Read them before deciding anything: a match is a reason to look, not
   proof.
   On a Support answer, **Typing replay** shows how it was written, edit by edit; a
   large block of text appearing at once is marked.
4. **Decide.** **Shortlist** or **Reject**, one at a time or many: tick candidates (or
   **select the top N by total**) and use the bar above the list. **Emails to candidates** can then tell each
   student their result (each student gets it once). On Support, shortlisting can write an
   interview guide from the student's resume and answers (Assessment settings, "AI
   interview guide on shortlist").
   After that, move shortlisted students through **Interview → Offer → Hired** (or Not
   selected / Withdrew) on their page or on the **Hiring board** (Candidates → Hiring
   board), with an optional note; their page lists every move, who made it and when.
   On the candidate's page, the stage's email (**Interview invite** with the time and
   link you type, **Offer**, **Not selected**) is a Preview and Send away; edit their
   text in Overview → Emails to candidates.
   Before an interview, **Panel report** (next to the candidate's name) gives the
   interviewer one printable page: marks, checks, integrity and the interview guide.
   To let candidates choose their own interview time, add **Interview slots** on the
   Overview, then use **Email booking link** (or **Copy booking link**) on each
   shortlisted candidate's page; they pick, change or cancel a time themselves, and
   booking moves them to Interview.
   If the interview tool is connected, **Send to the interview tool** on their page
   invites them to a video interview and shows its result there when it's done.
   Everything about a candidate, stages included, is deleted after the retention period
   (15 days by default): export before then if the hiring runs longer.
5. **Send feedback** (optional). **Overview → Write feedback for graded** has the AI
   write short feedback for every graded candidate: a summary, what went well, what to
   work on, and a level for each section (Strong, Good, Developing, Needs work). Nothing
   is sent yet. Read and edit it on each candidate's page, then **Copy link** or
   **Email link**. The candidate's private page (30 days) never shows marks, answers or
   model answers. Remove it to end the link.
6. **Hiring funnel** (left menu) shows how many reached each step, by college, and how
   long candidates wait at each stage; **Export CSV** gives the table.
7. **Export.** **Export summary** (one row per student) or **Export full detail** (one
   row per answer), filtered by college and status if you like.
8. **Look after the bank.** **Question bank → Question insights** shows which
   questions were very easy, very hard, or didn't separate strong candidates from
   weak ones, and the results by college. Reword or retire the flagged ones before the
   next drive.
9. **Save what you need within 15 days.** Talo deletes each student, their resume,
   answers, marks and the related Activity log entries 15 days after the resume was
   uploaded. Export before then. See `docs/PRIVACY.md`.

## Live interviews (Support, experienced hires)

A different flow from the campus test: one candidate at a time, on a call, marked by
interviewers. **Live interviews** in the sidebar: add the candidate with a hiring role
and an interviewer, make resume probes, **Issue a test** (a link that works for 48
hours), watch it live, then mark it. The README's "Live interviews" section has the
details. Live-interview data is deleted 180 days after the last activity on a
candidate; tick **Keep** on a candidate to hold them longer.

**Coding pad.** For a coding question on the call, open the candidate and use **Coding
pad → Open a new pad**. Send them the link and open the pad yourself. Write the problem
on the left; you both see the same code. Whoever is typing holds the pen for a few
seconds, and the other side waits, so nobody's work is overwritten. **Run** works for
Python and JavaScript (and every language once the code-running server is set up), and
both of you see the output. **End the pad** when you're done; the code stays on the
candidate's page.

## Where to look when you're unsure

- **Activity log:** every admin action, who did it and when, and the nightly clean-up.
- **README:** roles, invites, sign-in options, and how the site is built.
- `docs/WRITERS-SITE.md`: the Writers test and its question bank format.
