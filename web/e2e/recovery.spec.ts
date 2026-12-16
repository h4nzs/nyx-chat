// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, Page } from '@playwright/test';
import { dismissModalCloseButton, registerUser } from './helpers/registration';
import { openSettingsSection } from './helpers/navigation';

const PASSWORD = 'StrongPass123!';

async function revealRecoveryPhrase(page: Page): Promise<string> {
  await openSettingsSection(page, /Encryption Keys/i);
  await expect(page).toHaveURL(/\/settings\/keys$/, { timeout: 20000 });
  await page.getByRole('button', { name: /Reveal Phrase/i }).first().click();

  const passwordInput = page.getByPlaceholder(/Enter access code/i);
  await expect(passwordInput).toBeVisible({ timeout: 15000 });
  await passwordInput.fill(PASSWORD);
  await page.getByRole('button', { name: /^UNLOCK$/i }).click();

  const acknowledge = page.getByRole('button', { name: /Acknowledge & Proceed/i });
  await expect(acknowledge).toBeVisible({ timeout: 30000 });
  await acknowledge.click();
  await page.getByRole('button', { name: /Reveal Data/i }).click();

  const wordCells = page.locator('span.select-all');
  await expect(wordCells.first()).toBeVisible({ timeout: 15000 });
  const words = (await wordCells.allTextContents())
    .map((word) => word.trim().toLowerCase())
    .filter((word) => word.length > 0);
  expect(words.length, 'recovery phrase must have 12/24 words').toBeGreaterThanOrEqual(12);

  expect(await dismissModalCloseButton(page), 'phrase modal must be closable').toBe(true);
  return words.join(' ');
}

test.describe('Account recovery (recovery v2)', () => {
  test.setTimeout(420_000);

  test('phrase restores the account and the server accepts the ML-DSA signature', async ({ page, browser }) => {
    const username = `recover${Date.now()}`;
    await registerUser(page, 'Recovery Owner', username);
    const phrase = await revealRecoveryPhrase(page);

    const freshContext = await browser.newContext();
    const freshPage = await freshContext.newPage();
    await freshPage.goto('/restore');

    await freshPage.getByPlaceholder(/USERNAME_OR_HASH_ID/i).fill(username);
    await freshPage.getByPlaceholder(/SEED_PHRASE/i).fill(phrase);
    await freshPage.getByPlaceholder(/SET_NEW_PASSWORD/i).fill(PASSWORD);

    const requestPromise = freshPage.waitForRequest(
      (request) =>
        request.url().includes('/api/auth/recover') && request.method() === 'POST',
      { timeout: 120000 }
    );
    const responsePromise = freshPage.waitForResponse(
      (response) =>
        response.url().includes('/api/auth/recover') &&
        response.request().method() === 'POST',
      { timeout: 120000 }
    );

    await freshPage.getByRole('button', { name: /RECOVER_ACCOUNT/i }).click();

    const recoverRequest = await requestPromise;
    const payload = recoverRequest.postDataJSON() as {
      signatureV2?: unknown;
      signingKeyV2?: unknown;
    };
    expect(payload.signatureV2, 'recovery must carry an ML-DSA signature').toBeTruthy();
    expect(payload.signingKeyV2, 'the ML-DSA verification key must be sent too').toBeTruthy();

    const recoverResponse = await responsePromise;
    expect(
      recoverResponse.status(),
      `server rejected v2 recovery: ${await recoverResponse.text()}`
    ).toBe(200);

    await expect(freshPage).toHaveURL(/\/chat/, { timeout: 60000 });
    await expect(
      freshPage.getByRole('textbox', { name: /search/i }).first()
    ).toBeVisible({ timeout: 30000 });

    await freshContext.close();
  });
});
