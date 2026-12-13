import { test, expect } from '@playwright/test';

test('chunk halaman gagal diunduh → layar pemulihan, bukan halaman putih', async ({ page }) => {
  await page.route('**/src/pages/Register.tsx*', (route) => route.abort('failed'));

  await page.goto('/register');

  const heading = page.getByRole('heading', { name: /system malfunction|malfungsi sistem/i });
  await expect(heading).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: /reboot (system|sistem)/i })).toBeVisible();
  await expect(page).toHaveURL(/\/register$/);
});
