import { test, expect } from '@playwright/test';
test('dev loopback via sidecar, unchanged test code', async ({ page }) => {
  await page.goto('http://127.0.0.1:5173/');
  await expect(page).toHaveTitle('SPIKE-DEV-LOCALHOST');
});
