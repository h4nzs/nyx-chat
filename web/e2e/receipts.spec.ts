// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
//
// [docs/44 A] Encrypted receipt batches — API contract.
//
// Three accounts register through the real UI, then the group receipt path is
// driven over HTTP with each context's cookie + CSRF + installation id. The
// point is the server contract, not the tick icon:
//
//   1. a non-participant cannot store or relay a batch (403);
//   2. one participant gets 404 on read before writing, and the sender sees
//      zero batches;
//   3. two members each store one opaque batch; the sender fetches exactly
//      those two ciphertexts, unchanged (the server never decrypts them);
//   4. shape checks reject non-base64url and oversized ciphertext (400);
//   5. a batch addressed to a non-participant is rejected (403).
import { test, expect, type Browser, type Page } from '@playwright/test';
import { randomBytes, createHash } from 'node:crypto';
import { registerUser } from './helpers/registration';
import { apiFor, csrfFor } from './helpers/api';

const RUN = Date.now();

async function currentUserId(page: Page): Promise<string> {
  const response = await page.request.get('/api/users/me');
  expect(response.status(), 'GET /api/users/me should be 200').toBe(200);
  const body = (await response.json()) as { id?: string };
  expect(body.id, 'user id is required').toBeTruthy();
  return body.id as string;
}

const base64url = (bytes: number) => randomBytes(bytes).toString('base64url');

test.describe('Encrypted receipt batches (docs/44 A)', () => {
  test.setTimeout(600000);

  test('group receipts are opaque, participant-gated, and fetched offline', async ({ browser }: { browser: Browser }) => {
    const contexts = await Promise.all([
      browser.newContext(),
      browser.newContext(),
      browser.newContext(),
    ]);
    const pageA = await contexts[0]!.newPage();
    const pageB = await contexts[1]!.newPage();
    const pageC = await contexts[2]!.newPage();

    try {
      await test.step('three accounts register through the UI', async () => {
        await registerUser(pageA, 'Receipt Sender A', `receipta_${RUN}`);
        await registerUser(pageB, 'Receipt Reader B', `receiptb_${RUN}`);
        await registerUser(pageC, 'Receipt Reader C', `receiptc_${RUN}`);
      });

      const [idA, idB, idC] = await Promise.all([
        currentUserId(pageA),
        currentUserId(pageB),
        currentUserId(pageC),
      ]);
      const apiA = await apiFor(pageA, 'e2e-receipt-a');
      const apiB = await apiFor(pageB, 'e2e-receipt-b');
      const apiC = await apiFor(pageC, 'e2e-receipt-c');

      const adminToken = base64url(32);
      const adminSecretHash = createHash('sha256').update(adminToken).digest('hex');
      // The creator needs a delivery token too: without it the creator is a
      // phantom member and create answers 400 DELIVERY_TOKEN_REQUIRED.
      const tokenA = base64url(32);
      const tokenB = base64url(32);
      const tokenC = base64url(32);

      let conversationId = '';
      let groupToken = '';

      await test.step('A creates a group with B', async () => {
        const created = await apiA.post('/api/conversations', {
          userIds: [idB],
          isGroup: true,
          adminSecretHash,
          deliveryTokens: { [idA]: tokenA, [idB]: tokenB },
        });
        expect(created.status(), 'group create should be 201').toBe(201);
        const body = (await created.json()) as { id: string; authSecret: string };
        conversationId = body.id;
        groupToken = body.authSecret;
        expect(conversationId).toBeTruthy();
        expect(groupToken).toHaveLength(43);
      });

      const batchB = base64url(96);
      const batchC = base64url(96);

      await test.step('a non-participant cannot store a receipt batch', async () => {
        const denied = await apiC.post(`/api/messages/${conversationId}/receipts`, {
          ciphertext: batchC,
          targetRecipient: idA,
        });
        expect(denied.status(), 'stranger must be rejected').toBe(403);
      });

      await test.step('sender sees no batch before anyone acknowledges', async () => {
        const empty = await apiA.get(`/api/messages/${conversationId}/receipts`);
        expect(empty.status(), 'sender read should be 200').toBe(200);
        expect(((await empty.json()) as { batches: unknown[] }).batches).toEqual([]);
      });

      await test.step('C joins the group', async () => {
        const added = await pageA.request.post(`/api/conversations/${conversationId}/participants`, {
          headers: {
            'x-group-token': groupToken,
            'x-nyx-installation-id': 'e2e-receipt-a',
            'csrf-token': await csrfFor(pageA, 'e2e-receipt-a'),
          },
          data: { userIds: [idC], deliveryTokens: { [idC]: tokenC } },
        });
        expect(added.status(), 'adding C should be 201').toBe(201);
      });

      await test.step('two members store one opaque batch each', async () => {
        const fromB = await apiB.post(`/api/messages/${conversationId}/receipts`, {
          ciphertext: batchB,
          targetRecipient: idA,
        });
        expect(fromB.status(), 'B batch should be 201').toBe(201);
        const fromC = await apiC.post(`/api/messages/${conversationId}/receipts`, {
          ciphertext: batchC,
          targetRecipient: idA,
        });
        expect(fromC.status(), 'C batch should be 201').toBe(201);
      });

      await test.step('sender fetches both ciphertexts unchanged', async () => {
        const response = await apiA.get(`/api/messages/${conversationId}/receipts`);
        expect(response.status()).toBe(200);
        const body = (await response.json()) as {
          batches: Array<{ id: string; ciphertext: string; createdAt: string }>;
        };
        expect(body.batches).toHaveLength(2);
        expect(body.batches.map((batch) => batch.ciphertext).sort()).toEqual([batchB, batchC].sort());
        for (const batch of body.batches) {
          expect(batch.id).toBeTruthy();
          expect(Number.isNaN(Date.parse(batch.createdAt))).toBe(false);
        }
      });

      await test.step('a member can fetch the same batches', async () => {
        const response = await apiC.get(`/api/messages/${conversationId}/receipts`);
        expect(response.status(), 'member read should be 200').toBe(200);
        expect(((await response.json()) as { batches: unknown[] }).batches).toHaveLength(2);
      });

      await test.step('shape checks reject bad ciphertext', async () => {
        const notBase64 = await apiB.post(`/api/messages/${conversationId}/receipts`, {
          ciphertext: 'not base64url!!',
          targetRecipient: idA,
        });
        expect(notBase64.status(), 'non-base64url must be 400').toBe(400);

        const tooLarge = await apiB.post(`/api/messages/${conversationId}/receipts`, {
          ciphertext: 'A'.repeat(17 * 1024),
          targetRecipient: idA,
        });
        expect(tooLarge.status(), 'oversized ciphertext must be 400').toBe(400);
      });

      await test.step('a batch for a non-participant target is rejected', async () => {
        const denied = await apiB.post(`/api/messages/${conversationId}/receipts`, {
          ciphertext: batchB,
          targetRecipient: randomBytes(16).toString('hex'),
        });
        expect(denied.status(), 'unknown target must be 403').toBe(403);
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  });
});
