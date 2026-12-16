// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test } from '@playwright/test';

test.describe('Production PWA', () => {
  test.setTimeout(180000);

  test('service worker controls the page and the login shell is available offline', async ({ page, context }) => {
    await page.goto('/login');
    await expect(page.locator('form')).toBeVisible({ timeout: 30000 });

    await page.waitForFunction(
      async () => {
        const registration = await navigator.serviceWorker.getRegistration('/');
        return Boolean(registration?.active);
      },
      null,
      { timeout: 60000 },
    );

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('form')).toBeVisible({ timeout: 30000 });
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, {
      timeout: 60000,
    });

    await context.setOffline(true);
    try {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('form')).toBeVisible({ timeout: 30000 });
    } finally {
      await context.setOffline(false);
    }
  });
});
