import { expect, test } from '@playwright/test';

// Chain reads and the price feed are blocked, so the test needs no network and shows how the app behaves offline.
test.beforeEach(async ({ page }) => {
  await page.route(/^https:\/\//, (route) => route.abort());
});

test('a chain without a pool shows every screen with Coming soon, with no errors', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/ERR_FAILED|Failed to load resource/.test(m.text()))
      errors.push(m.text());
  });
  await page.goto('/');

  await expect(page.getByText('Not available on this chain yet')).toHaveCount(0);
  for (const name of ['Swap', 'Send', 'Withdraw']) {
    await page.getByRole('tab', { name }).click();
    await expect(page.getByRole('button', { name: 'Coming soon' })).toBeDisabled();
  }
  await expect(page.getByRole('contentinfo').getByRole('link', { name: /Support/ })).toBeVisible();
  await expect(page.getByRole('switch', { name: /mode/i })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Limit' })).toHaveCount(0);

  expect(errors).toEqual([]);
});

test('the local test chain is not offered in a production build', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^Network:/ }).click();
  await expect(page.getByRole('button', { name: 'Ethereum' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Avalanche/ })).toHaveCount(0);
  await expect(page.getByText('Local test chain')).toHaveCount(0);
});
