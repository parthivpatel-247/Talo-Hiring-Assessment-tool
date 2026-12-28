import { test, expect } from '@playwright/test';
import fs from 'fs';

// The code editor on SQL / Python answers (public/editor/code-editor.js) and the Run
// button (Assessment settings, "Candidates can run their code").
const ADMIN_EMAIL = (fs.readFileSync('wrangler.toml', 'utf8').match(/ADMIN_EMAIL\s*=\s*"([^"]+)"/) || [])[1];
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD || 'e2e-admin-pass-12345';

test('Python answers get the code editor, indentation and a Run button that shows output', async ({ page }) => {
  test.setTimeout(120_000);
  const setRun = (on: boolean) => page.evaluate(async (v) => (await fetch('/api/admin/features', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runCode: v }) })).status, on);
  await page.goto('/admin/');
  await page.fill('#login-email', ADMIN_EMAIL);
  await page.fill('#login-password', ADMIN_PASSWORD);
  await page.click('#login-btn');
  await expect(page.locator('#candidate-table tbody tr').first()).toBeVisible();
  expect(await setRun(true)).toBe(200);

  await page.goto('/test/');
  await page.fill('#login-email', 'p5@e2e.com');
  await page.click('#login-btn');
  await page.check('#consent-chk');
  await page.click('#begin-part1-btn');
  await page.click('#part1-fullscreen-btn');
  await expect(page.locator('#part1-qnav .qpill')).toHaveCount(5, { timeout: 10000 });

  // Find the Python question.
  for (let i = 0; i < 5; i++) {
    await page.locator('#part1-qnav .qpill').nth(i).click();
    if (await page.locator('#part1-qpanel .badge', { hasText: 'PYTHON' }).count()) break;
  }
  await expect(page.locator('.ce-wrap.ce-on')).toBeVisible();
  await expect(page.locator('.ce-lang')).toHaveText('Python');

  const box = page.locator('#part1-answer');
  await box.click();
  await page.keyboard.type('def f(x):');
  await page.keyboard.press('Enter');
  await page.keyboard.type('return x * 2');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Backspace'); // back out of the block
  await page.keyboard.type('print(f(21)');
  expect(await box.inputValue()).toBe('def f(x):\n    return x * 2\nprint(f(21))'); // ")" closed itself
  await expect(page.locator('.ce-hl .tk-k').first()).toHaveText('def');
  await expect(page.locator('.ce-gutter span')).toHaveCount(3);
  // Tab indents the line, Shift+Tab takes it back.
  await page.keyboard.press('Home');
  await page.keyboard.press('Tab');
  expect(await box.inputValue()).toBe('def f(x):\n    return x * 2\n    print(f(21))');
  await page.keyboard.press('Shift+Tab');
  expect(await box.inputValue()).toBe('def f(x):\n    return x * 2\nprint(f(21))');

  await page.click('.runbox .runbtn');
  await expect(page.locator('.runbox .runpre')).toHaveText('42', { timeout: 90000 });

  // A DSA question: pick the language. JavaScript runs; Java is saved and marked, not run.
  for (let i = 0; i < 5; i++) {
    await page.locator('#part1-qnav .qpill').nth(i).click();
    if (await page.locator('#part1-qpanel .badge', { hasText: 'DSA' }).count()) break;
  }
  await expect(page.locator('.ce-pick')).toBeVisible();
  const saved = page.waitForRequest((r) => r.url().includes('/api/candidate/part1/answer') && (r.postData() || '').includes('"lang":"javascript"'));
  await page.selectOption('.ce-pick', 'javascript');
  await saved;
  await box.click();
  await page.keyboard.type('function twice(x) {');
  await page.keyboard.press('Enter');
  await page.keyboard.type('return x * 2;');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('console.log(twice(21), [1, 2]');
  expect(await box.inputValue()).toBe('function twice(x) {\n    return x * 2;\n}\nconsole.log(twice(21), [1, 2])');
  await expect(page.locator('.ce-hl .tk-k').first()).toHaveText('function');
  await page.click('.runbox .runbtn');
  await expect(page.locator('.runbox .runpre')).toHaveText('42 [1,2]');
  await page.selectOption('.ce-pick', 'java');
  await expect(page.locator('.runbox')).toContainText("Java can't be run in the browser");
  await expect(page.locator('.ce-hl .tk-k').first()).toHaveText('return'); // now highlighted as Java ("function" isn't a Java word)

  // A SQL question uses SQL highlighting.
  for (let i = 0; i < 5; i++) {
    await page.locator('#part1-qnav .qpill').nth(i).click();
    if (await page.locator('#part1-qpanel .badge', { hasText: 'SQL' }).count()) break;
  }
  await expect(page.locator('.ce-lang')).toHaveText('SQL');
  await page.goto('/admin/');
  await expect(page.locator('#candidate-table tbody tr').first()).toBeVisible();
  expect(await setRun(false)).toBe(200);
});
