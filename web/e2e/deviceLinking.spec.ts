// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import { test, expect, Page } from '@playwright/test';
import { registerUser } from './helpers/registration';
import { openSettingsSection } from './helpers/navigation';

const PASSWORD = 'StrongPass123!';

async function waitForTransport(page: Page, timeoutMs = 60000): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          // @ts-ignore — path absolut Vite dev server (runtime-only)
          const { transportClient } = await import('/src/lib/transportClient.ts');
          return Boolean((transportClient as { connected?: boolean } | null)?.connected);
        }),
      { timeout: timeoutMs, intervals: [500, 1000, 2000] }
    )
    .toBe(true);
}

test.describe('Tautan perangkat (QR)', () => {
  test.setTimeout(480_000);

  test('perangkat baru ditautkan lewat QR dan disetujui perangkat lama', async ({
    page,
    browser,
  }) => {
    const username = `link${Date.now()}`;
    await registerUser(page, 'Link Owner', username);
    await waitForTransport(page);

    const historyAvailable = await page.evaluate(async () => {
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { authFetch } = await import('/src/lib/api.ts');
      const limits = (await authFetch('/api/auth/link/history/limits').catch(() => null)) as
        | { available?: boolean }
        | null;
      return limits?.available !== false;
    });
    test.info().annotations.push({
      type: historyAvailable ? 'arsip-riwayat' : 'arsip-riwayat-dilewati',
      description: historyAvailable
        ? 'R2 tersedia: arsip riwayat diverifikasi penuh.'
        : 'R2 tidak dikonfigurasi (LINK_HISTORY_UNAVAILABLE): asersi arsip riwayat dilewati, alur tautan tetap diuji.',
    });

    const OLD_IDENTITY_BLOB = 'SEALED-WITH-OLD-IDENTITY';
    const HISTORY_PEER = 'peer-history-e2e';
    const HISTORY_CONV = 'conv-history-e2e';
    await page.evaluate(async ({ peerId, conversationId }) => {
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { upsertContact } = await import('/src/lib/contactStore.ts');
      await upsertContact({ userId: peerId, conversationId });

      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { shadowVault } = await import('/src/lib/shadowVaultDb.ts');
      await shadowVault.saveConversation({
        id: conversationId,
        isGroup: false,
        participants: [{ id: peerId }],
        unreadCount: 0,
        encryptionMode: 'SENDER_KEY',
        lastMessage: null,
      });
      const now = Date.now();
      await shadowVault.upsertMessages(
        ['halo lama 1', 'halo lama 2', 'halo lama 3'].map((content, index) => ({
          id: `${conversationId}-msg-${index}`,
          conversationId,
          content,
          senderId: peerId,
          sender: { id: peerId, name: 'Peer History' },
          createdAt: new Date(now - (3 - index) * 60_000).toISOString(),
          status: 'SENT',
          seq: 900 + index,
        }))
      );
    }, { peerId: HISTORY_PEER, conversationId: HISTORY_CONV });

    const seeded = await page.evaluate(async (blob) => {
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { authFetch } = await import('/src/lib/api.ts');
      await authFetch('/api/users/me/contact-bundle', {
        method: 'PUT',
        body: JSON.stringify({ encryptedBundle: blob, version: 123 }),
      });
      const back = (await authFetch('/api/users/me/contact-bundle')) as {
        encryptedBundle: string | null;
      };
      return back?.encryptedBundle ?? null;
    }, OLD_IDENTITY_BLOB);
    expect(seeded).toBe(OLD_IDENTITY_BLOB);

    await openSettingsSection(page, /Active Sessions/i);
    await expect(page).toHaveURL(/\/settings\/sessions$/, { timeout: 20000 });
    await page.getByRole('button', { name: /Link a device/i }).first().click();

    const linkCode = page.locator('code').filter({ hasText: /\/link\?t=/ }).first();
    await expect(linkCode).toBeVisible({ timeout: 30000 });
    const linkUrl = (await linkCode.innerText()).trim();
    expect(linkUrl).toContain('/link?t=');
    expect(linkUrl).toContain('#s=');

    const newDeviceContext = await browser.newContext();
    const newDevice = await newDeviceContext.newPage();
    await newDevice.goto(linkUrl);

    await newDevice.locator('#link-password').fill(PASSWORD);
    await newDevice.locator('#link-password-confirm').fill(PASSWORD);
    await newDevice.getByRole('button', { name: /^Link device$/i }).click();

    const tagStatus = page.getByTestId('link-tag-status');
    await expect(tagStatus).toBeVisible({ timeout: 90000 });
    await expect(tagStatus).toHaveText(/verified from the QR secret/i);

    const approveButton = page.getByRole('button', { name: /Approve device/i }).first();
    await expect(approveButton).toBeEnabled();
    await approveButton.click();

    await expect(newDevice).toHaveURL(/\/chat/, { timeout: 150000 });
    await expect(
      newDevice.getByRole('textbox', { name: /search/i }).first()
    ).toBeVisible({ timeout: 30000 });

    const afterLink = await newDevice.evaluate(async () => {
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { authFetch } = await import('/src/lib/api.ts');
      return (await authFetch('/api/users/me/contact-bundle')) as {
        encryptedBundle: string | null;
        version: number | null;
      };
    });
    expect(afterLink?.encryptedBundle).toBeTruthy();
    expect(afterLink?.encryptedBundle).not.toBe(OLD_IDENTITY_BLOB);
    expect(afterLink?.version).not.toBe(123);
    expect(afterLink?.encryptedBundle).toMatch(/^[A-Za-z0-9_-]{40,}$/);

    const historyAfterLink = await newDevice.evaluate(async ({ peerId, conversationId }) => {
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { getAllContacts } = await import('/src/lib/contactStore.ts');
      // @ts-ignore
      const { authFetch } = await import('/src/lib/api.ts');
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { shadowVault } = await import('/src/lib/shadowVaultDb.ts');
      const contacts = (await getAllContacts()) as Array<{ userId: string }>;
      const status = (await authFetch('/api/auth/link/history')) as { state: string };
      const messages = (await shadowVault.getMessagesByConversation(conversationId, 10)) as Array<{
        content: string | null;
        seq?: number;
      }>;
      const conversations = (await shadowVault.getAllConversations()) as Array<{ id: string }>;
      return {
        hasPeer: contacts.some((c) => c.userId === peerId),
        historyState: status?.state,
        contents: messages.map((m) => m.content).filter(Boolean).sort(),
        hasConversation: conversations.some((c) => c.id === conversationId),
      };
    }, { peerId: HISTORY_PEER, conversationId: HISTORY_CONV });
    if (historyAvailable) {
      expect(historyAfterLink.hasPeer).toBe(true);
      expect(historyAfterLink.historyState).toBe('none');
      expect(historyAfterLink.hasConversation).toBe(true);
      expect(historyAfterLink.contents).toEqual(['halo lama 1', 'halo lama 2', 'halo lama 3']);
    } else {
      console.warn('[deviceLinking] arsip riwayat dilewati: R2 tidak dikonfigurasi');
      expect(historyAfterLink.hasPeer).toBe(false);
      expect(historyAfterLink.hasConversation).toBe(false);
      expect(historyAfterLink.contents).toEqual([]);
    }

    await newDeviceContext.close();
  });
});
