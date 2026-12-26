// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, Browser, Page } from '@playwright/test'
import { randomBytes, createHash } from 'node:crypto'
import { registerUser } from './helpers/registration'
import { apiFor, CLIENT_VERSION_HEADERS, csrfFor } from './helpers/api'

const RUN = Date.now()

async function currentUserId(page: Page): Promise<string> {
  const response = await page.request.get('/api/users/me')
  expect(response.status(), 'GET /api/users/me must return 200').toBe(200)
  const body = (await response.json()) as { id?: string }
  expect(body.id, 'user id must be present').toBeTruthy()
  return body.id as string
}

test.describe('Group lifecycle (API contract)', () => {
  test.setTimeout(600000)

  test('admin rotate/kick/purge enforce gates and token eras', async ({
    browser
  }: {
    browser: Browser
  }) => {
    const contexts = await Promise.all([
      browser.newContext(),
      browser.newContext(),
      browser.newContext()
    ])
    const pageA = await contexts[0]!.newPage()
    const pageB = await contexts[1]!.newPage()
    const pageC = await contexts[2]!.newPage()

    try {
      await test.step('three accounts register through the UI', async () => {
        await registerUser(pageA, 'Group Admin A', `groupadmin_${RUN}`)
        await registerUser(pageB, 'Group Member B', `groupmemberb_${RUN}`)
        await registerUser(pageC, 'Group Member C', `groupmemberc_${RUN}`)
      })

      const [idA, idB, idC] = await Promise.all([
        currentUserId(pageA),
        currentUserId(pageB),
        currentUserId(pageC)
      ])
      const apiA = await apiFor(pageA, 'e2e-group-a')
      const apiB = await apiFor(pageB, 'e2e-group-b')

      const adminToken = randomBytes(32).toString('base64url')
      const adminSecretHash = createHash('sha256').update(adminToken).digest('hex')
      const tokenA = randomBytes(32).toString('base64url')
      const tokenB = randomBytes(32).toString('base64url')
      const tokenC = randomBytes(32).toString('base64url')
      const wrongGroupToken = randomBytes(32).toString('base64url')

      let conversationId = ''
      let groupToken = ''

      await test.step('group without adminSecretHash is rejected; with a hash it is accepted', async () => {
        const missing = await apiA.post('/api/conversations', {
          userIds: [idB],
          isGroup: true,
          deliveryTokens: { [idA]: tokenA, [idB]: tokenB }
        })
        expect(missing.status(), 'group without adminSecretHash must return 400').toBe(400)
        expect(((await missing.json()) as { error: string }).error).toContain('adminSecretHash')

        const created = await apiA.post('/api/conversations', {
          userIds: [idB],
          isGroup: true,
          adminSecretHash,
          deliveryTokens: { [idA]: tokenA, [idB]: tokenB }
        })
        expect(created.status(), 'group create must return 201').toBe(201)
        const body = (await created.json()) as {
          id: string
          authSecret: string
          groupEpoch?: number
        }
        conversationId = body.id
        groupToken = body.authSecret
        expect(conversationId).toBeTruthy()
        expect(groupToken, 'authSecret is only returned on create').toHaveLength(43)
        expect(body.groupEpoch ?? 0).toBe(0)
      })

      await test.step('add member: wrong token 403, correct token 201', async () => {
        const denied = await apiA.post(`/api/conversations/${conversationId}/participants`, {
          userIds: [idC],
          deliveryTokens: { [idC]: tokenC },
          groupToken: wrongGroupToken
        })
        expect(denied.status()).toBe(403)

        const headers = { 'x-group-token': groupToken }
        const added = await pageA.request.post(
          `/api/conversations/${conversationId}/participants`,
          {
            headers: {
              ...CLIENT_VERSION_HEADERS,
              ...headers,
              'x-nyx-installation-id': 'e2e-group-a',
              'csrf-token': (
                (await (
                  await pageA.request.get('/api/csrf-token', {
                    headers: { 'x-nyx-installation-id': 'e2e-group-a' }
                  })
                ).json()) as { csrfToken: string }
              ).csrfToken
            },
            data: { userIds: [idC], deliveryTokens: { [idC]: tokenC } }
          }
        )
        expect(added.status(), 'adding a member with the correct token must return 201').toBe(201)
      })

      await test.step('key rotation: without admin 403, with admin 200', async () => {
        const denied = await apiB.post(`/api/conversations/${conversationId}/key-rotation`, {})
        expect(denied.status(), 'non-admin must not rotate').toBe(403)

        const rotated = await pageA.request.post(
          `/api/conversations/${conversationId}/key-rotation`,
          {
            headers: {
              ...CLIENT_VERSION_HEADERS,
              'x-admin-token': adminToken,
              'x-nyx-installation-id': 'e2e-group-a',
              'csrf-token': await csrfFor(pageA, 'e2e-group-a')
            },
            data: {}
          }
        )
        expect(rotated.status(), 'admin may rotate').toBe(200)
      })

      await test.step('kick rotates the token: old era 403, new era 201', async () => {
        const kicked = await pageA.request.delete(
          `/api/conversations/${conversationId}/participants/${idC}`,
          {
            headers: {
              ...CLIENT_VERSION_HEADERS,
              'x-admin-token': adminToken,
              'x-nyx-installation-id': 'e2e-group-a',
              'csrf-token': await csrfFor(pageA, 'e2e-group-a')
            }
          }
        )
        expect(kicked.status(), 'admin kick must return 200').toBe(200)
        const body = (await kicked.json()) as { authSecret: string; epoch: number }
        expect(body.epoch, 'epoch must increase after kick').toBe(1)
        expect(body.authSecret, 'token must be rotated').not.toBe(groupToken)

        const staleHeaders = {
          ...CLIENT_VERSION_HEADERS,
          'x-nyx-installation-id': 'e2e-group-a',
          'csrf-token': (
            (await (
              await pageA.request.get('/api/csrf-token', {
                headers: { 'x-nyx-installation-id': 'e2e-group-a' }
              })
            ).json()) as { csrfToken: string }
          ).csrfToken
        }

        const withOldToken = await pageA.request.post(
          `/api/conversations/${conversationId}/participants`,
          {
            headers: { ...staleHeaders, 'x-group-token': groupToken },
            data: { userIds: [idC], deliveryTokens: { [idC]: tokenC } }
          }
        )
        expect(withOldToken.status(), 'old-era token must return 403').toBe(403)

        const withNewToken = await pageA.request.post(
          `/api/conversations/${conversationId}/participants`,
          {
            headers: { ...staleHeaders, 'x-group-token': body.authSecret },
            data: { userIds: [idC], deliveryTokens: { [idC]: tokenC } }
          }
        )
        expect(withNewToken.status(), 'new-era token must return 201').toBe(201)
        groupToken = body.authSecret
      })

      await test.step('purge: gate order token → admin → members, then 204', async () => {
        const csrfA = (
          (await (
            await pageA.request.get('/api/csrf-token', {
              headers: { 'x-nyx-installation-id': 'e2e-group-a' }
            })
          ).json()) as { csrfToken: string }
        ).csrfToken
        const baseHeaders = {
          ...CLIENT_VERSION_HEADERS,
          'x-nyx-installation-id': 'e2e-group-a',
          'csrf-token': csrfA
        }

        const noToken = await pageA.request.delete(`/api/conversations/${conversationId}/group`, {
          headers: baseHeaders
        })
        expect(noToken.status(), 'without X-Group-Token must return 403 token').toBe(403)
        expect(((await noToken.json()) as { error: string }).error).toContain('BLIND_AUTH_REQUIRED')

        const tokenOnly = await pageA.request.delete(`/api/conversations/${conversationId}/group`, {
          headers: { ...baseHeaders, 'x-group-token': groupToken }
        })
        expect(tokenOnly.status(), 'correct token without admin must return 403 admin').toBe(403)
        expect(((await tokenOnly.json()) as { error: string }).error).toContain(
          'ADMIN_AUTH_REQUIRED'
        )

        const blocked = await pageA.request.delete(`/api/conversations/${conversationId}/group`, {
          headers: {
            ...baseHeaders,
            'x-admin-token': adminToken,
            'x-group-token': groupToken
          }
        })
        expect(blocked.status(), 'purge with members left must return 409').toBe(409)
        expect(((await blocked.json()) as { error: string }).error).toContain('MEMBERS_REMAIN')

        const leavers: Array<{ page: Page; installationId: string }> = [
          { page: pageB, installationId: 'e2e-group-b' },
          { page: pageC, installationId: 'e2e-group-c' },
          { page: pageA, installationId: 'e2e-group-a' }
        ]
        for (const { page, installationId } of leavers) {
          const csrf = (
            (await (
              await page.request.get('/api/csrf-token', {
                headers: { 'x-nyx-installation-id': installationId }
              })
            ).json()) as { csrfToken: string }
          ).csrfToken
          const left = await page.request.delete(`/api/conversations/${conversationId}/leave`, {
            headers: {
              ...CLIENT_VERSION_HEADERS,
              'x-group-token': groupToken,
              'x-nyx-installation-id': installationId,
              'csrf-token': csrf
            },
            data: {}
          })
          expect(left.status(), `leave ${installationId}`).toBe(204)
        }

        const purged = await pageA.request.delete(`/api/conversations/${conversationId}/group`, {
          headers: {
            ...CLIENT_VERSION_HEADERS,
            'x-admin-token': adminToken,
            'x-group-token': groupToken,
            'x-nyx-installation-id': 'e2e-group-a',
            'csrf-token': csrfA
          }
        })
        expect(purged.status(), 'purge after everyone left must return 204').toBe(204)
      })
    } finally {
      await Promise.all(contexts.map((context) => context.close()))
    }
  })
})
