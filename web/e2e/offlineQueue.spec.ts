// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { test, expect, type Browser, type Page } from '@playwright/test';
import {
  registerUser,
  sendChatMessage,
  openDirectChatWith,
  expectPeerReceivesMessage,
} from './helpers/registration';

const RUN = Date.now();

async function queuedRows(page: Page): Promise<Array<{ tempId: number }>> {
  return page.evaluate(async () => {
    // @ts-ignore — path absolut Vite dev server (runtime-only)
    const app = await import('/src/lib/storage/appStorage.ts');
    return (await app.listAppRows('offlineQueue')) as Array<{ tempId: number }>;
  });
}

async function connectionStatus(page: Page): Promise<string> {
  return page.evaluate(async () => {
    // @ts-ignore — path absolut Vite dev server (runtime-only)
    const { useConnectionStore } = await import('/src/store/connection.ts');
    return useConnectionStore.getState().status as string;
  });
}

async function waitForComposer(page: Page): Promise<void> {
  const composer = page.locator('main form input[type="text"], main form textarea').first();
  await expect(composer).toBeVisible({ timeout: 120000 });
  await expect(composer).toBeEnabled({ timeout: 120000 });
}

test.describe('Antrean offline (SQLite)', () => {
  test.setTimeout(420000);

  test('kirim saat offline → reconnect → tepat sekali', async ({ browser }: { browser: Browser }) => {
    const run = String(RUN);
    const text = `offline-queued-${run}`;
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    for (const ctx of [ctxA, ctxB]) {
      await ctx.addInitScript(() => {
        try {
          localStorage.setItem('nyx_force_wss', '1');
        } catch {
        }
      });
    }
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    pageA.setDefaultTimeout(60000);
    pageB.setDefaultTimeout(60000);

    try {
      await registerUser(pageA, 'Offline A', `offline_a_${run}`);
      await registerUser(pageB, 'Offline B', `offline_b_${run}`);

      await pageA.bringToFront();
      await openDirectChatWith(pageA, `offline_b_${run}`, 20000);
      await waitForComposer(pageA);
      const conversationId = new URL(pageA.url()).pathname.split('/').pop();
      if (!conversationId) throw new Error('URL /chat/:id harus memuat conversation id');

      await sendChatMessage(pageA, `priming-${run}`);
      await pageB.bringToFront();
      await expectPeerReceivesMessage(pageB, `priming-${run}`, 30000);
      await waitForComposer(pageB);
      await pageA.bringToFront();

      await ctxA.setOffline(true);
      await expect
        .poll(() => connectionStatus(pageA), {
          timeout: 90000,
          message: 'transport pengirim tidak pernah melaporkan disconnected',
        })
        .toBe('disconnected');

      await sendChatMessage(pageA, text);

      await expect
        .poll(async () => (await queuedRows(pageA)).length, {
          timeout: 60000,
          message: 'pesan offline tidak masuk antrean SQLite',
        })
        .toBe(1);
      await expect(pageA.locator('main').getByText(text)).toHaveCount(1, { timeout: 30000 });

      await ctxA.setOffline(false);
      await expect
        .poll(async () => (await queuedRows(pageA)).length, {
          timeout: 180000,
          message: 'antrean tidak terkuras setelah reconnect',
        })
        .toBe(0);
      await expect(pageB.locator('main').getByText(text)).toHaveCount(1, { timeout: 180000 });

      await pageA.reload();
      await waitForComposer(pageA);
      await expect.poll(async () => (await queuedRows(pageA)).length, { timeout: 60000 }).toBe(0);
      await expect(pageA.locator('main').getByText(text)).toHaveCount(1, { timeout: 60000 });

      await pageB.reload();
      await waitForComposer(pageB);
      await expect(pageB.locator('main').getByText(text)).toHaveCount(1, { timeout: 60000 });
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });
});
