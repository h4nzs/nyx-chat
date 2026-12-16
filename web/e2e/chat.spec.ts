// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test, expect, Page } from '@playwright/test';
import {
  registerUser,
  supportsWebTransport,
  openDirectChatWith,
  sendChatMessage,
  expectPeerReceivesMessage,
} from './helpers/registration';

async function verifyUser(page: Page) {
  const settingsLink = page.locator('a[href="/settings"]').first();
  await settingsLink.click();
  await page.waitForTimeout(1000);

  const sandboxedBtn = page.locator('button', { hasText: /sandbox/i }).first();
  await expect(sandboxedBtn).toBeVisible({ timeout: 10000 });
  await sandboxedBtn.click();

  const powBtn = page.locator('button', { hasText: /mining|pow|proof/i }).first();
  await expect(powBtn).toBeVisible();
  await powBtn.click();

  const verifiedBadge = page.locator('span', { hasText: /verified/i }).first();
  await expect(verifiedBadge).toBeVisible({ timeout: 300000 });

  const chatLink = page.locator('a[href="/chat"], a[aria-label="Back"]').first();
  if (await chatLink.isVisible()) {
    await chatLink.click();
  } else {
    await page.goto('/chat');
  }
  await expect(page.getByRole('heading', { name: /System Ready/i })).toBeVisible({ timeout: 15000 });
}

test.describe('Chat Functionality', () => {
  test.setTimeout(480000);

  test('Start a new conversation and send a message', async ({ page, browser }) => {
    const supported = await supportsWebTransport(page, { navigateToAppOrigin: true });
    test.skip(!supported, 'WebTransport is not available in this environment');

    const usernameA = `alice_${Date.now()}`;
    await registerUser(page, 'Alice', usernameA);

    await verifyUser(page);

    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    const usernameB = `bob_${Date.now()}`; 
    await registerUser(pageB, 'Bob', usernameB);

    await page.bringToFront();
    
    await page.waitForTimeout(3000);
    
    await openDirectChatWith(page, usernameB, 10000);

    const testMessage = 'Hello Bob, this is a secure message from Alice!';
    await sendChatMessage(page, testMessage);

    await expect(page.locator(`text=${testMessage}`).first()).toBeVisible({ timeout: 10000 });

    await pageB.bringToFront();

    await expectPeerReceivesMessage(pageB, testMessage, 30000);
  });
});
