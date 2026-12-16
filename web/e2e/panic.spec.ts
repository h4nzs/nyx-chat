// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect } from '@playwright/test';
import { registerUser } from './helpers/registration';

const PANIC_PASSWORD = 'PanicPass123!';

test.describe('Panic password', () => {
  test.setTimeout(600_000);

  test('panic password clears local state, does not open a session', async ({ page }) => {
    const username = `panic_${Date.now()}`;
    await registerUser(page, 'Panic User', username);

    const installationId = () =>
      page
        .evaluate(async () => {
          // @ts-ignore — path absolut Vite dev server (runtime-only)
          const mod = await import('/src/utils/fingerprint');
          return (await mod.getPersistentInstallationId()) as string;
        })
        .catch(() => null);
    const panicStillSet = () =>
      page
        .evaluate(async (password) => {
          // @ts-ignore — path absolut Vite dev server (runtime-only)
          const mod = await import('/src/lib/keyStorage');
          return (await mod.checkPanicPassword(password)) as boolean;
        }, PANIC_PASSWORD)
        .catch(() => null);

    await page.locator('a[href="/settings"]').first().click();
    await expect(page).toHaveURL(/\/settings/, { timeout: 30000 });

    const panicSection = page
      .locator('div.space-y-3')
      .filter({ hasText: /Panic Password/i })
      .first();
    await expect(panicSection).toBeVisible({ timeout: 30000 });
    const panicInput = panicSection.locator('input[type="password"]').first();
    await expect(panicInput).toBeVisible();
    await panicInput.fill(PANIC_PASSWORD);
    await panicSection.getByRole('button', { name: /^Save$/i }).click();
    await expect(page.getByText(/saved/i).first()).toBeVisible({ timeout: 30000 });
    await expect
      .poll(panicStillSet, { timeout: 30000, message: 'panic hash was not saved in the vault' })
      .toBe(true);
    const idBefore = await installationId();
    expect(idBefore, 'installation id must be readable before the wipe').toBeTruthy();

    await page.locator('a[href="/chat"]').first().click();
    await expect(page).toHaveURL(/\/chat/, { timeout: 30000 });
    await page.getByRole('button', { name: /log ?out/i }).first().click();
    const dialog = page.locator('dialog[open]').last();
    const confirm = dialog.getByRole('button', { name: /confirm/i }).first();
    await expect(confirm).toBeVisible({ timeout: 15000 });
    await confirm.click({ force: true });
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 30000 }).toMatch(
      /^\/(login|register)?$/,
    );

    await page.getByRole('textbox', { name: /username/i }).fill(username);
    await page.locator('input[type="password"]').first().fill(PANIC_PASSWORD);
    await page.getByRole('button', { name: /^login$/i }).click();

    await page.waitForTimeout(3000);

    await expect
      .poll(
        async () => {
          const current = await installationId();
          return current !== null && current !== idBefore;
        },
        { timeout: 60000, message: 'installation id did not change — panic wipe did not run' },
      )
      .toBe(true);
    await expect
      .poll(panicStillSet, { timeout: 30000, message: 'panic hash is still readable after the wipe' })
      .toBe(false);
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 30000 }).toMatch(
      /^\/(login|register)?$/,
    );

    const afterWipe = await page.context().newPage();
    await afterWipe.goto('/chat');
    await expect
      .poll(() => new URL(afterWipe.url()).pathname, { timeout: 30000 })
      .toMatch(/^\/(login|register)?$/);
    await afterWipe.close();
  });
});
