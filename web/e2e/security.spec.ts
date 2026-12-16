// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {test, expect} from '@playwright/test';
import { registerUser } from './helpers/registration';

test.describe('Security & Sessions', () => {
  test('View active sessions and verify current device', async ({ page }) => {
    test.setTimeout(150000);
    const username = `secuser_${Date.now()}`;
    await registerUser(page, 'Sec User', username);

    const settingsLink = page.locator('a[href="/settings"]').first();
    await settingsLink.click();
    await page.waitForTimeout(1000);
    const sessionsBtn = page.locator('button', { hasText: /sessions/i }).first();
    await sessionsBtn.click();

    const scanningSpinner = page.getByText(/scanning network/i).first();
    if (await scanningSpinner.isVisible()) {
      await expect(scanningSpinner).toBeHidden({ timeout: 15000 });
    }

    const currentDeviceIndicator = page.getByText(/CURRENT|ACTIVE|THIS DEVICE/i).first();
    await expect(currentDeviceIndicator).toBeVisible({ timeout: 15000 });
  });
});
