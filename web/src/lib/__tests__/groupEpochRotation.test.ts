// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const NOW = Date.parse('2026-10-24T12:00:00.000Z')
const authFetchMock = vi.fn<(path: string, options?: Record<string, unknown>) => Promise<unknown>>()
const adminState = { admin: true, token: 'ADMIN' as string | undefined }
const rotateGroupKeyMock = vi.fn(async () => undefined)
const setLocalGroupTokenMock = vi.fn((_token: string) => {})

vi.mock('@lib/api', () => ({
  authFetch: (...args: [string, Record<string, unknown>?]) => authFetchMock(...args)
}))

vi.mock('@lib/groupPseudonyms', () => ({
  amIGroupAdmin: () => adminState.admin,
  getMyAdminToken: () => adminState.token,
  hydrateMyAdminTokens: async () => {},
  setLocalGroupToken: (_conversationId: string, token: string) => setLocalGroupTokenMock(token)
}))

vi.mock('@utils/crypto', () => ({
  rotateGroupKey: (...args: unknown[]) => rotateGroupKeyMock(...(args as []))
}))

const kv = new Map<string, unknown>()

vi.mock('@lib/storage/sqliteMessages', () => ({
  openSqliteKvStore: async () => ({
    get: async (key: string) => kv.get(key),
    put: async (row: { key: string; value: unknown }) => {
      kv.set(row.key, row.value)
    },
    delete: async (key: string) => {
      kv.delete(key)
    },
    deleteByPrefix: async (prefix: string) => {
      for (const key of kv.keys()) if (key.startsWith(prefix)) kv.delete(key)
    },
    clear: async () => kv.clear(),
    keys: async () => [...kv.keys()]
  })
}))

vi.mock('@lib/keychainDb', () => ({
  encryptValueAtRest: async (value: string) => `ENC1:${value}`,
  decryptValueAtRest: async (value: string) => (value.startsWith('ENC1:') ? value.slice(5) : null)
}))

const {
  maybeRotateGroupEpoch,
  rotateGroupEpochNow,
  resumePendingGroupRotations,
  resetGroupEpochStateForTests
} = await import('@lib/groupEpochRotation')

function statusRoute(status: Record<string, unknown>) {
  authFetchMock.mockImplementation(async (path: string, options?: Record<string, unknown>) => {
    if (options?.method === 'POST') return { token: 'NEW_TOKEN', epoch: 4 }
    if (path.endsWith('/epoch')) return status
    throw new Error(`unexpected path ${path}`)
  })
}

beforeEach(() => {
  authFetchMock.mockReset()
  rotateGroupKeyMock.mockReset()
  rotateGroupKeyMock.mockResolvedValue(undefined)
  setLocalGroupTokenMock.mockClear()
  kv.clear()
  adminState.admin = true
  adminState.token = 'ADMIN'
  resetGroupEpochStateForTests()
})

describe('maybeRotateGroupEpoch', () => {
  it('not admin → no request', async () => {
    adminState.admin = false
    expect(await maybeRotateGroupEpoch('conv-1')).toBe('not_admin')
    expect(authFetchMock).not.toHaveBeenCalled()
    expect(rotateGroupKeyMock).not.toHaveBeenCalled()
  })

  it('admin without a capability token → no request', async () => {
    adminState.token = undefined
    expect(await maybeRotateGroupEpoch('conv-1')).toBe('not_admin')
    expect(authFetchMock).not.toHaveBeenCalled()
  })

  it('era still young → skipped without POST', async () => {
    statusRoute({
      epoch: 3,
      rotatedAt: new Date(NOW - 60_000).toISOString(),
      createdAt: null,
      messageSeq: 20
    })

    expect(await maybeRotateGroupEpoch('conv-1', { now: NOW })).toBe('skipped')
    expect(authFetchMock).toHaveBeenCalledTimes(1)
    expect(authFetchMock.mock.calls[0]![1]).toMatchObject({ headers: { 'X-Admin-Token': 'ADMIN' } })
    expect(rotateGroupKeyMock).not.toHaveBeenCalled()
  })

  it('due → POST epoch then metadata is rewritten with the new token', async () => {
    statusRoute({
      epoch: 3,
      rotatedAt: new Date(NOW - 48 * 3_600_000).toISOString(),
      createdAt: null,
      messageSeq: 120
    })

    expect(await maybeRotateGroupEpoch('conv-1', { now: NOW })).toBe('rotated')

    const post = authFetchMock.mock.calls.find(([, options]) => options?.method === 'POST')
    expect(post?.[0]).toBe('/api/groups/conv-1/epoch')
    expect(rotateGroupKeyMock).toHaveBeenCalledWith(
      'conv-1',
      'periodic_rotation',
      true,
      'NEW_TOKEN'
    )
    expect(setLocalGroupTokenMock).toHaveBeenCalledWith('NEW_TOKEN')

    const stored = JSON.parse(
      String((kv.get('nyx_group_epoch_state') as Record<string, string>)['conv-1']).slice(5)
    ) as Record<string, unknown>
    expect(stored).toMatchObject({ epoch: 4, messageSeq: 120 })
    expect(stored.pendingToken).toBeUndefined()
  })

  it('a manual rotation bypasses the policy', async () => {
    statusRoute({
      epoch: 1,
      rotatedAt: new Date(NOW).toISOString(),
      createdAt: null,
      messageSeq: 0
    })

    expect(await rotateGroupEpochNow('conv-1')).toBe('rotated')
    expect(rotateGroupKeyMock).toHaveBeenCalledTimes(1)
  })

  it('metadata write fails → retry uses the same token', async () => {
    statusRoute({
      epoch: 3,
      rotatedAt: new Date(NOW - 48 * 3_600_000).toISOString(),
      createdAt: null,
      messageSeq: 10
    })
    rotateGroupKeyMock.mockRejectedValueOnce(new Error('PUT details 500'))

    expect(await maybeRotateGroupEpoch('conv-1', { now: NOW })).toBe('unavailable')

    const postsAfterFailure = authFetchMock.mock.calls.filter(
      ([, options]) => options?.method === 'POST'
    )
    expect(postsAfterFailure).toHaveLength(1)

    statusRoute({
      epoch: 4,
      rotatedAt: new Date(NOW).toISOString(),
      createdAt: null,
      messageSeq: 10
    })
    expect(await maybeRotateGroupEpoch('conv-1', { now: NOW, force: true })).toBe('rotated')
    const postsAfterRecovery = authFetchMock.mock.calls.filter(
      ([, options]) => options?.method === 'POST'
    )
    expect(postsAfterRecovery).toHaveLength(1)
    expect(rotateGroupKeyMock).toHaveBeenLastCalledWith(
      'conv-1',
      'periodic_rotation',
      true,
      'NEW_TOKEN'
    )
  })

  it('era status unreadable → unavailable, no side effects', async () => {
    authFetchMock.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))

    expect(await maybeRotateGroupEpoch('conv-1', { now: NOW })).toBe('unavailable')
    expect(rotateGroupKeyMock).not.toHaveBeenCalled()
  })

  it('a pending rotation is finished even when the policy says skipped', async () => {
    statusRoute({
      epoch: 3,
      rotatedAt: new Date(NOW - 48 * 3_600_000).toISOString(),
      createdAt: null,
      messageSeq: 10
    })
    rotateGroupKeyMock.mockRejectedValueOnce(new Error('reload in the middle of rotation'))
    expect(await maybeRotateGroupEpoch('conv-1', { now: NOW })).toBe('unavailable')

    statusRoute({
      epoch: 4,
      rotatedAt: new Date(NOW).toISOString(),
      createdAt: null,
      messageSeq: 10
    })
    expect(await maybeRotateGroupEpoch('conv-1', { now: NOW })).toBe('rotated')
    expect(
      authFetchMock.mock.calls.filter(([, options]) => options?.method === 'POST')
    ).toHaveLength(1)
    expect(rotateGroupKeyMock).toHaveBeenLastCalledWith(
      'conv-1',
      'periodic_rotation',
      true,
      'NEW_TOKEN'
    )
  })
})

describe('resumePendingGroupRotations', () => {
  it('only touches groups that have a pendingToken', async () => {
    statusRoute({
      epoch: 3,
      rotatedAt: new Date(NOW - 48 * 3_600_000).toISOString(),
      createdAt: null,
      messageSeq: 10
    })
    rotateGroupKeyMock.mockRejectedValueOnce(new Error('reload in the middle of rotation'))
    expect(await maybeRotateGroupEpoch('conv-a', { now: NOW })).toBe('unavailable')

    authFetchMock.mockClear()
    rotateGroupKeyMock.mockClear()
    await resumePendingGroupRotations(async () => ['conv-a', 'conv-b'])

    expect(rotateGroupKeyMock).toHaveBeenCalledTimes(1)
    expect(rotateGroupKeyMock).toHaveBeenCalledWith(
      'conv-a',
      'periodic_rotation',
      true,
      'NEW_TOKEN'
    )
    expect(
      authFetchMock.mock.calls.filter(([path]) => String(path).includes('conv-b'))
    ).toHaveLength(0)
  })
})
