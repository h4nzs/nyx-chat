// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import {test} from '@playwright/test';
import {
  registerUser,
  openDirectChatWith,
  sendChatMessage,
  expectPeerReceivesMessage,
} from './helpers/registration';

const FALLBACK_LOG = /beralih ke WebSocket fallback|WebTransport dilewati/i;

test.describe('Transport fallback (WebTransport → WebSocket)', () => {
  test.setTimeout(300000);

  test('WT gagal → WSS, pesan tetap sampai', async ({ page, browser }) => {
    const logs: string[] = [];
    page.on('console', (message) => logs.push(message.text()));

    const usernameA = `tfa_${Date.now()}`;
    const usernameB = `tfb_${Date.now()}`;
    await registerUser(page, 'Alice Fallback', usernameA);

    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    await registerUser(pageB, 'Bob Fallback', usernameB);

    const deadline = Date.now() + 60000;
    let fellBack = false;
    while (!fellBack && Date.now() < deadline) {
      fellBack = logs.some((line) => FALLBACK_LOG.test(line));
      if (!fellBack) await page.waitForTimeout(500);
    }
    test.skip(
      !fellBack,
      'WebTransport aktif — jalur fallback tidak dapat dipicu di environment ini'
    );

    await page.bringToFront();
    await openDirectChatWith(page, usernameB);

    const first = `fallback-1-${Date.now()}`;
    await sendChatMessage(page, first);
    await expectPeerReceivesMessage(pageB, first, 60000);

    await page.bringToFront();
    const second = `fallback-2-${Date.now()}`;
    await sendChatMessage(page, second);
    await pageB.bringToFront();
    await expectPeerReceivesMessage(pageB, second, 60000);

    await contextB.close();
  });
});
