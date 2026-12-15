// Copyright (c) 2026 [han]. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test, expect } from './helpers/engine';
import { dismissOnboardingTour, registerUserViaBiometric as registerUser } from './helpers/registration';

test.describe('Settings & Emergency Eject', () => {
  test('Emergency eject clears session data', async ({ page }) => {
    test.setTimeout(600000);
    test.skip(
      test.info().project.name === 'webkit',
      'WebKit: registrasi berhenti di Loading (SQLite/OPFS menggantung)',
    );
    const username = `logout_${Date.now()}`;
    await registerUser(page, 'Logout User', username);

    const settingsLink = page.locator('a[href="/settings"]').first();
    await settingsLink.click();
    await expect(page).toHaveURL(/\/settings/, { timeout: 15000 });

    await expect(page.getByText(/ESTABLISHING_UPLINK/i)).toBeHidden({ timeout: 150000 });
    await dismissOnboardingTour(page);

    if (new URL(page.url()).pathname !== '/settings') {
      await settingsLink.click();
    }
    await expect(page).toHaveURL(/\/settings/, { timeout: 30000 });

    const logoutBtn = page.locator('button', { hasText: /eject|logout|sign out|disconnect/i }).first();
    await expect(logoutBtn).toBeVisible({ timeout: 30000 });

    const dialog = page.getByTestId('confirm-dialog');
    for (let attempt = 0; attempt < 3 && !(await dialog.isVisible()); attempt += 1) {
      await logoutBtn.click();
      await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
    }

    await expect(dialog).toBeVisible({ timeout: 10000 });
    const confirmBtn = dialog.getByRole('button', { name: /confirm/i }).first();
    await expect(confirmBtn).toBeVisible({ timeout: 10000 });
    await confirmBtn.click({ force: true });

    await expect
      .poll(() => new URL(page.url()).pathname, { timeout: 15000 })
      .toMatch(/^\/(login|register)?$/);

    const afterEject = await page.context().newPage();
    await afterEject.goto('/chat');
    await expect
      .poll(async () => new URL(afterEject.url()).pathname, { timeout: 30000 })
      .toMatch(/^\/(login|register)?$/);
    await afterEject.close();
  });
});
