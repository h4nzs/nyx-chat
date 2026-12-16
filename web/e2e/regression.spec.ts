// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test, expect, Page, BrowserContext } from '@playwright/test';
import path from 'node:path';
import { registerUser, supportsWebTransport, dismissOnboardingTour } from './helpers/registration';

const GUEST_PLACEHOLDER = 'Type an ephemeral message...';

async function burnerStorageConfigured(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    // @ts-ignore — absolute Vite dev-server path (runtime-only)
    const mod = (await import('/src/lib/api.ts')) as {
      api: <T>(path: string, options?: RequestInit) => Promise<T>;
    };
    try {
      await mod.api('/api/uploads/burner-presigned', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: 'probe.png',
          fileType: 'application/octet-stream',
          fileSize: 1024,
          folder: 'attachments',
          roomId: 'burner_probe0000000000000000',
        }),
      });
      return true;
    } catch (error) {
      const code = (error as { message?: string }).message;
      const details = (error as { details?: { error?: string } }).details;
      const reason = code ?? details?.error;
      if (reason === 'STORAGE_NOT_CONFIGURED') return false;
      if (reason === 'BURNER_ROOM_NOT_FOUND' || reason === 'BURNER_ROOM_REQUIRED') return true;
      throw error;
    }
  });
}

async function openBurnerAsGuest(
  page: Page,
  context: BrowserContext
): Promise<{ guestPage: Page; roomId: string }> {
  const burnerBtn = page.locator('button[title="Create burner conversation link"]').first();
  await expect(burnerBtn).toBeVisible({ timeout: 15000 });
  await burnerBtn.click();

  const linkEl = page.locator('div', { hasText: /\/drop\/#/ }).first();
  await expect(linkEl).toBeVisible({ timeout: 10000 });
  const modalText = await linkEl.innerText();
  const hrefMatch = modalText.match(/https?:\/\/[^\s]+\/drop\/#(\S+)/);
  expect(hrefMatch).not.toBeNull();
  const link = hrefMatch![0]!;
  const roomId = hrefMatch![1]!.split(':')[0]!;
  expect(roomId.startsWith('burner_')).toBe(true);

  const copyBtn = page.getByRole('button', { name: /Copy Secure Link/i }).first();
  await expect(copyBtn).toBeVisible({ timeout: 10000 });
  await copyBtn.click();

  if (await copyBtn.isVisible().catch(() => false)) {
    await page.mouse.click(5, 5);
  }
  await expect(page.getByRole('button', { name: /Copy Secure Link/i })).toHaveCount(0, { timeout: 10000 });

  const guestPage = await context.newPage();
  await guestPage.goto(link);
  await sendBurnerMessage(guestPage, 'ping');

  return { guestPage, roomId };
}

async function sendBurnerMessage(page: Page, text: string): Promise<void> {
  const input = page.getByPlaceholder(GUEST_PLACEHOLDER).or(
    page.locator('textarea[placeholder*="essage"], input[placeholder*="essage"]')
  ).first();
  await expect(input).toBeVisible({ timeout: 30000 });
  await expect(input).toBeEnabled({ timeout: 30000 });
  await input.pressSequentially(text, { delay: 10 });
  await input.press('Enter');
}

async function openBurnerChatOnHost(page: Page, roomId: string): Promise<void> {
  const burnerRow = page.getByRole('button').filter({ hasText: 'ping' }).first();
  await expect(burnerRow).toBeVisible({ timeout: 30000 });
  await burnerRow.click();

  await expect(page).toHaveURL(new RegExp(roomId));
  await expect(
    page.getByRole('button', { name: /Destroy Burner Session/i }).first()
  ).toBeVisible({ timeout: 30000 });
}

async function sendFileFromHost(page: Page, filePath: string) {
  await expect(page.getByPlaceholder(/Waiting for guest/i)).toHaveCount(0, { timeout: 30000 });

  const fileInput = page.locator('input[type="file"]').first();
  await fileInput.waitFor({ state: 'attached', timeout: 15000 });
  await fileInput.setInputFiles(filePath);

  const stagedName = filePath.split('/').pop()!;
  const staged = page
    .locator('img[alt="preview"]')
    .or(page.locator('text=' + stagedName))
    .first();
  await expect(staged).toBeVisible({ timeout: 15000 });

  const sendBtn = page.locator('form button[type="submit"]').first();
  await expect(sendBtn).toBeEnabled({ timeout: 10000 });
  await sendBtn.click();
}

test.describe('Regression: burner flows', () => {
  test.setTimeout(240000);

  test('host sends a photo → guest bubble shows a preview (regression: no preview on host→guest files)', async ({ page, browser }) => {
    const supported = await supportsWebTransport(page, { navigateToAppOrigin: true });
    test.skip(
      !supported || process.env.VITE_FORCE_WSS === '1',
      'WebTransport/uplink sidecar is unavailable (burner needs WT, not the WSS fallback)'
    );

    const storage = await burnerStorageConfigured(page);
    test.skip(!storage, 'Object storage (R2) is not configured — burner upload cannot be tested');

    const hostName = `bh_${Date.now()}`;
    await registerUser(page, 'Burn Host', hostName);

    const context = await browser.newContext();
    const { guestPage, roomId } = await openBurnerAsGuest(page, context);

    await openBurnerChatOnHost(page, roomId);

    const imgPath = path.resolve(process.cwd(), 'public', 'pwa-192x192.png');
    await sendFileFromHost(page, imgPath);

    await expect(guestPage.locator('main img').first()).toBeVisible({ timeout: 45000 });
    await expect(guestPage.locator('text=Waiting for key').first()).toHaveCount(0);
  });

  test('burner conversation destroyed on host stays deleted after reload (regression: reappears)', async ({ page, browser }) => {
    const supported = await supportsWebTransport(page, { navigateToAppOrigin: true });
    test.skip(
      !supported || process.env.VITE_FORCE_WSS === '1',
      'WebTransport/uplink sidecar is unavailable (burner needs WT, not the WSS fallback)'
    );

    const hostName = `bd_${Date.now()}`;
    await registerUser(page, 'Burn Del', hostName);

    const context = await browser.newContext();
    const { roomId } = await openBurnerAsGuest(page, context);

    await openBurnerChatOnHost(page, roomId);

    const destroyBtn = page.getByRole('button', { name: /Destroy Burner Session/i }).first();
    await expect(destroyBtn).toBeVisible({ timeout: 15000 });
    await destroyBtn.click();

    await expect(
      page.getByRole('button').filter({ hasText: /No messages yet|ping/ })
    ).toHaveCount(0, { timeout: 20000 });

    await expect
      .poll(
        async () =>
          page.evaluate(async (room) => {
            // @ts-ignore — path absolut Vite dev server (runtime-only)
            const { getAppRow } = await import('/src/lib/storage/appStorage.ts');
            // @ts-ignore — path absolut Vite dev server (runtime-only)
            const { readSqliteConversationRows } = await import('/src/lib/storage/sqliteMessages.ts');
            const conversation = await getAppRow('conversations', room);
            const messages = (await readSqliteConversationRows(room)).length;
            return `${conversation ? 1 : 0}/${messages}`;
          }, roomId),
        { timeout: 30000, message: 'vault still contains a destroyed burner conversation/message' }
      )
      .toBe('0/0');

    await page.reload();
    await dismissOnboardingTour(page, 15000);
    await expect(page.getByRole('link', { name: /Settings/i })).toBeVisible({ timeout: 30000 });

    await expect(page.locator(`a[href*="${roomId}"]`)).toHaveCount(0);
    await expect(page.locator('div', { hasText: roomId }).first()).toHaveCount(0);
    await expect(page.getByText('No conversations yet')).toBeVisible({ timeout: 30000 });
  });
});