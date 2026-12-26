// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, Browser } from '@playwright/test'
import { createHash, randomBytes } from 'node:crypto'
import { registerUser } from './helpers/registration'
import { apiFor, CLIENT_VERSION_HEADERS } from './helpers/api'

async function currentUserId(page: import('@playwright/test').Page): Promise<string> {
  const response = await page.request.get('/api/users/me')
  expect(response.status(), 'GET /api/users/me must return 200').toBe(200)
  const body = (await response.json()) as { id?: string }
  expect(body.id, 'user id must be present').toBeTruthy()
  return body.id as string
}

test.describe('Anonymous group sync (Privacy Pass)', () => {
  test.setTimeout(600_000)

  test('PP_SYNC_REQUIRED rejects sync without proof and accepts a single-use token with no cookie', async ({
    browser,
    request
  }: {
    browser: Browser
    request: import('@playwright/test').APIRequestContext
  }) => {
    const gateProbe = await request.post('/api/groups/sync', {
      headers: CLIENT_VERSION_HEADERS,
      data: { tokens: [randomBytes(32).toString('base64url')] }
    })
    const gateOn = gateProbe.status() === 403
    test.skip(
      !gateOn,
      'PP_SYNC_REQUIRED is not enabled in this stack (run test:e2e:ohttp for the Privacy Pass gate)'
    )

    const run = Date.now()
    const adminCtx = await browser.newContext()
    const memberCtx = await browser.newContext()
    const admin = await adminCtx.newPage()
    const member = await memberCtx.newPage()

    try {
      await registerUser(admin, 'PP Admin', `pp_admin_${run}`)
      await registerUser(member, 'PP Member', `pp_member_${run}`)
      const [adminId, memberId] = await Promise.all([currentUserId(admin), currentUserId(member)])

      const adminToken = randomBytes(32).toString('base64url')
      const adminSecretHash = createHash('sha256').update(adminToken).digest('hex')
      const memberToken = randomBytes(32).toString('base64url')
      const adminDeliveryToken = randomBytes(32).toString('base64url')

      const api = await apiFor(admin, 'e2e-pp-admin')
      const created = await api.post('/api/conversations', {
        userIds: [memberId],
        isGroup: true,
        adminSecretHash,
        deliveryTokens: { [adminId]: adminDeliveryToken, [memberId]: memberToken }
      })
      expect(created.status(), 'group create must return 201').toBe(201)
      const group = (await created.json()) as { id: string; authSecret: string }
      expect(group.id).toBeTruthy()
      expect(group.authSecret, 'group token is only returned on create').toHaveLength(43)

      const proof = randomBytes(32).toString('base64url')
      const commitment = createHash('sha256')
        .update(Buffer.from(proof, 'base64url'))
        .digest('base64url')
      const issued = await request.post('/api/groups/pp/issue', {
        headers: CLIENT_VERSION_HEADERS,
        data: { groupToken: group.authSecret, memberToken, commitments: [commitment] }
      })
      expect(issued.status(), 'commitment issue must return 200').toBe(200)
      expect(await issued.json()).toMatchObject({ accepted: 1 })

      const syncBody = { tokens: [memberToken] }
      const denied = await request.post('/api/groups/sync', {
        headers: CLIENT_VERSION_HEADERS,
        data: syncBody
      })
      expect(denied.status(), 'sync without proof while the gate is on must return 403').toBe(403)
      expect(((await denied.json()) as { error: string }).error).toBe('PP_PROOF_REQUIRED')

      const accepted = await request.post('/api/groups/sync', {
        headers: CLIENT_VERSION_HEADERS,
        data: { ...syncBody, proofs: [proof] }
      })
      expect(accepted.status(), 'sync with proof must return 200').toBe(200)
      const acceptedBody = (await accepted.json()) as {
        conversations: Array<{ id: string }>
        memberships: Array<{ conversationId: string }>
      }
      expect(acceptedBody.conversations.map((conversation) => conversation.id)).toContain(group.id)
      expect(acceptedBody.memberships.map((membership) => membership.conversationId)).toContain(
        group.id
      )

      const replay = await request.post('/api/groups/sync', {
        headers: CLIENT_VERSION_HEADERS,
        data: { ...syncBody, proofs: [proof] }
      })
      expect(replay.status(), 'an already spent proof must return 403').toBe(403)

      const stillAuthed = await admin.request.get('/api/users/me')
      expect(stillAuthed.status()).toBe(200)
    } finally {
      await Promise.all([adminCtx.close(), memberCtx.close()])
    }
  })
})
