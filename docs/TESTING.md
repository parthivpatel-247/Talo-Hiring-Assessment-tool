# Testing Talo

What to run before a release, and what to check by hand on staging. The automated
checks also run on every push (`.github/workflows/`).

## Automated

```bash
npm run typecheck     # TypeScript, no output = fine
npm test              # headers/CSP, staging settings, SQL/Python/editor/similarity helpers,
                      # the interview-tool receiver kit, then every unit test (vitest, in the Workers runtime)
npm run test:limits   # a full drive on a metered database: no request over 40 D1 statements,
                      # rows read/written per candidate, outbound calls per request
npm run e2e           # Playwright, real browser against wrangler dev (e2e/serve.sh seeds it)
```

On a small machine the whole vitest run can run out of memory; run the files one at a
time instead (`npx vitest run test/<file>.test.ts`).

## Accessibility

The candidate pages (sign-in, intro, a question screen in light and dark, Writers,
system check, booking, feedback, coding pad) and the main admin screens were scanned
with axe-core (WCAG 2.1 A/AA and best practice) on 30 Dec 2026: no issues. To repeat
it, open a page with the axe DevTools browser extension, or run axe-core from Playwright
with `bypassCSP: true` (the page's CSP blocks the injected script otherwise). Check in
both themes, and wait for the theme transition to finish before scanning.

By hand, once per release: the whole test with the keyboard only (Tab, Shift+Tab, Enter,
and Esc then Tab to leave the code editor), and the sign-in and a question with a
screen reader (VoiceOver or NVDA).

## On staging, by hand (after deploying)

Use a test drive with your own address as a candidate.

**Candidate flow**
- [ ] Sign in, consent, full screen, answer every question type (SQL, Python, DSA in two
      languages, scenario, multiple choice), switch questions, reload: answers are kept.
- [ ] Run: SQL rows, Python output, examples; with the code-running server, a Java answer
      on its examples and on typed input.
- [ ] Leave the tab: the warning and the count; time runs out: auto-submit.
- [ ] Rate the test; the feedback link (after a decision) shows levels only.

**Staff**
- [ ] Upload resumes, parse, check the candidate list and colleges.
- [ ] Check code on hidden tests (browser and, if set up, the code-running server); grade;
      the marks and hidden-test badges appear; typing replay plays.
- [ ] Shortlist, stages, booking link, interview slot, panel report, export.
- [ ] Question bank: add, edit, program tests, AI drafts (approve one, discard one).
- [ ] Access: invite, roles, two-step, API key and webhook (Send a test).
- [ ] Live interviews: add a candidate, issue a test, open a coding pad with a second
      browser as the candidate.
- [ ] Platform (owner): sign-up request, approve, limits.

**After the drive**
- [ ] The next day's clean-up runs (Activity log shows the retention purge).

## Roll back

`docs/VERSION-CONTROL.md`: check out the previous tag and deploy it.
