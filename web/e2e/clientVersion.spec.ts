// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test, expect } from '@playwright/test';

test.describe('Client version gate (426)', () => {
  test.setTimeout(120_000);

  test('CLIENT_TOO_OLD shows a full-screen block with no way out', async ({ page }) => {
    await page.route('**/api/auth/login', async (route) => {
      await route.fulfill({
        status: 426,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'CLIENT_TOO_OLD', minimumVersion: '9.9.9' }),
      });
    });

    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('version_gate_user', { timeout: 60_000 });
    await page.getByLabel('Password', { exact: true }).fill('not-a-real-password');
    await page.getByRole('button', { name: 'Login' }).click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByRole('heading')).toContainText(/update nyx to continue/i);
    await expect(dialog.getByText('9.9.9', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: /continue without sending/i })).toHaveCount(0);
  });

  test('CLIENT_VERSION_REQUIRED can be dismissed to keep reading', async ({ page }) => {
    await page.route('**/api/auth/login', async (route) => {
      await route.fulfill({
        status: 426,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'CLIENT_VERSION_REQUIRED', minimumVersion: '9.9.9' }),
      });
    });

    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('version_gate_user', { timeout: 60_000 });
    await page.getByLabel('Password', { exact: true }).fill('not-a-real-password');
    await page.getByRole('button', { name: 'Login' }).click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByRole('heading')).toContainText(/can't verify this build/i);

    await dialog.getByRole('button', { name: /continue without sending/i }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: 'Login' })).toBeVisible();
  });
});
