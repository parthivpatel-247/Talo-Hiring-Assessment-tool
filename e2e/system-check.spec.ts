import { test, expect } from '@playwright/test';

// /check/: students check their computer before the test (public/check/).
test('system check page runs its automatic checks and is linked from sign-in', async ({ page }) => {
  await page.goto('/test/');
  await expect(page.locator('a[href="/check/"]')).toBeVisible();
  await page.goto('/check/');
  for (const id of ['c-browser', 'c-screen', 'c-cookies', 'c-net']) {
    await expect(page.locator(`#${id}`)).toHaveAttribute('data-state', /ok|warn/);
  }
  await expect(page.locator('#c-cam')).toBeHidden(); // photo check is off
  await expect(page.locator('#summary')).toContainText('press the buttons');
  await page.click('#full-btn');
  await expect(page.locator('#c-full')).toHaveAttribute('data-state', /ok|bad/);
});
