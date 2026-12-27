import { test, expect } from '@playwright/test';

// The assessment is now a SINGLE closed-book part (5 questions). This guards the
// restructure: the overview describes one part covering all sections, and the old
// multi-part / "open book" wording is gone.
test('overview describes a single closed-book part, not multiple parts', async ({ page }) => {
  await page.goto('/test/');
  await page.fill('#login-email', 'p1@e2e.com');
  await page.click('#login-btn');

  await expect(page.locator('#overview-section')).toBeVisible();
  const overview = page.locator('#overview-section');
  await expect(overview).toContainText('5 questions');
  await expect(overview).toContainText('closed-book');
  // Two parts is off by default: the two-part note (which mentions Part 2 and open
  // book) is in the page for when it's switched on, but not shown.
  await expect(page.locator('#two-part-note')).toBeHidden();
  const visibleText = await overview.innerText();
  expect(visibleText).not.toContain('open book');
  expect(visibleText).not.toContain('Part 2');
});
