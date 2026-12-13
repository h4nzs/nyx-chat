// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import { test, expect, Browser } from '@playwright/test';
import { dismissOnboardingTour, registerUser, sendChatMessage } from './helpers/registration';

const ROTATE_BUTTON = /Rotate Encryption Keys Now/i;
const ROTATED_TOAST = /Encryption keys rotated successfully/i;

async function openGroup(page: import('@playwright/test').Page, groupName: string) {
  const row = page.getByRole('button').filter({ hasText: groupName }).first();
  await expect(row).toBeVisible({ timeout: 120000 });
  await dismissOnboardingTour(page);
  await row.click();
  const header = page.locator('main').getByText(groupName).first();
  await expect(header).toBeVisible({ timeout: 30000 });
}

test.describe('Group era (kripto UI)', () => {
  test.setTimeout(900000);

  test('pesan era lama tetap terbaca setelah rotasi epoch', async ({ browser }: { browser: Browser }) => {
    const run = Date.now();
    const adminUsername = `era_admin_${run}`;
    const memberUsername = `era_member_${run}`;
    const groupName = `Era Group ${run}`;
    const era1 = `era1-${run}`;
    const era2 = `era2-${run}`;

    const adminCtx = await browser.newContext();
    const memberCtx = await browser.newContext();
    const admin = await adminCtx.newPage();
    const member = await memberCtx.newPage();
    admin.setDefaultTimeout(60000);
    member.setDefaultTimeout(60000);

    try {
      await registerUser(admin, 'Era Admin', adminUsername);
      await registerUser(member, 'Era Member', memberUsername);

      const newGroup = admin.getByRole('button', { name: 'New Group' });
      await expect(newGroup).toBeVisible({ timeout: 60000 });
      await newGroup.click();

      const groupNameInput = admin.getByPlaceholder(/Group Name/i);
      await expect(groupNameInput).toBeVisible({ timeout: 60000 });
      await groupNameInput.fill(groupName);

      await admin.getByPlaceholder(/Search users/i).fill(memberUsername);
      const candidate = admin.locator(`text=${memberUsername}`).first();
      await expect(candidate).toBeVisible({ timeout: 60000 });
      await candidate.click();
      await admin.getByRole('button', { name: /^Create Group$/ }).click();
      await expect(admin.locator('main').getByText(groupName).first()).toBeVisible({ timeout: 120000 });

      await sendChatMessage(admin, era1);
      await expect(admin.locator(`text=${era1}`).first()).toBeVisible({ timeout: 60000 });

      await openGroup(member, groupName);
      await expect(member.locator(`text=${era1}`).first()).toBeVisible({ timeout: 120000 });

      const identityPlate = admin.locator('main').getByRole('button').filter({ hasText: groupName }).first();
      await expect(identityPlate).toBeVisible({ timeout: 30000 });
      await identityPlate.click();
      const rotate = admin.getByRole('button', { name: ROTATE_BUTTON });
      await expect(rotate).toBeVisible({ timeout: 30000 });
      await rotate.click();
      await expect(admin.locator(`text=${ROTATED_TOAST}`).first()).toBeVisible({ timeout: 180000 });

      await admin.keyboard.press('Escape');
      await expect(rotate).toBeHidden({ timeout: 30000 });

      await sendChatMessage(admin, era2);
      await expect(admin.locator(`text=${era1}`).first()).toBeVisible({ timeout: 30000 });
      await expect(member.locator(`text=${era2}`).first()).toBeVisible({ timeout: 180000 });

      await member.reload();
      await openGroup(member, groupName);
      await expect(member.locator(`text=${era1}`).first()).toBeVisible({ timeout: 180000 });
      await expect(member.locator(`text=${era2}`).first()).toBeVisible({ timeout: 60000 });

      await admin.reload();
      await openGroup(admin, groupName);
      await expect(admin.locator(`text=${era1}`).first()).toBeVisible({ timeout: 180000 });
    } finally {
      await Promise.all([adminCtx.close(), memberCtx.close()]);
    }
  });
});
