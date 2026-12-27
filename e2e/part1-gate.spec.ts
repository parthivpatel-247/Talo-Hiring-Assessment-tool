import { test, expect } from '@playwright/test';

// Part 1 intro + full-screen gate. Since the round-3 security audit the questions are
// sent only once the clock starts: the background "prepare" call assigns the set but
// returns no questions, so nothing can be read before Begin. Headless Chromium can't
// enter real full screen (the page carries on without it), so the lockdown itself is
// covered by the unit suite; this checks the pre-start screens, that no question is in
// the page before the start, and that all 5 arrive once it starts.
test('Assessment shows the single-part intro and the full-screen gate, and sends the 5 questions only at the start', async ({ page }) => {
  await page.goto('/test/');
  await page.fill('#login-email', 'p4@e2e.com');
  await page.click('#login-btn');

  // Single-part overview copy.
  await expect(page.locator('#overview-section')).toBeVisible();
  await expect(page.locator('#overview-section')).toContainText('Technical Assessment');
  await expect(page.locator('#overview-section')).toContainText('closed-book');

  // Begin is disabled until the consent checkbox is ticked.
  await expect(page.locator('#begin-part1-btn')).toBeDisabled();
  await page.check('#consent-chk');
  await expect(page.locator('#begin-part1-btn')).toBeEnabled();
  const prepared = page.waitForResponse((r) => r.url().includes('/api/candidate/part1/prepare'));
  await page.click('#begin-part1-btn');

  // The full-screen gate is shown before questions are revealed.
  await expect(page.locator('#part1-fullscreen-gate')).toBeVisible();
  await expect(page.locator('#part1-fullscreen-btn')).toBeVisible();

  // The set is prepared in the background, but no question reaches the page yet.
  const prep = await prepared;
  expect(prep.status()).toBe(200);
  expect((await prep.json()).questions).toEqual([]);
  await expect(page.locator('#part1-qnav .qpill')).toHaveCount(0);

  // Starting the clock brings all 5 (2 SQL + 1 Python + 1 DSA + 1 Scenario).
  await page.click('#part1-fullscreen-btn');
  await expect(page.locator('#part1-qnav .qpill')).toHaveCount(5, { timeout: 10000 });
  await expect(page.locator('#part1-start-error')).toHaveCount(0);
});
