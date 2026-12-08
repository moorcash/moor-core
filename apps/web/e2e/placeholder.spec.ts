import { expect, test } from '@playwright/test';

test('placeholder page loads and reports the live API as reachable', async ({ page }) => {
  const health = page.waitForResponse((response) => new URL(response.url()).pathname === '/health');
  await page.goto('/');

  await expect(
    page.getByRole('heading', { name: 'MOOR web app - UI pending design approval' }),
  ).toBeVisible();

  const response = await health;
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ status: 'ok', mock: true });
  await expect(page.getByRole('status')).toHaveText('API: reachable');
});
