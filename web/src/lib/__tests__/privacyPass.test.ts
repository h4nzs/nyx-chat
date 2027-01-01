// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiMock =
  vi.fn<(path: string, options?: { method?: string; body?: string }) => Promise<unknown>>()

vi.mock('@lib/api', () => ({
  api: (...args: [string, { method?: string; body?: string }?]) => apiMock(...args)
}))

const groupTokens = {
  group: 'GROUP_TOKEN' as string | undefined,
  member: 'MEMBER_TOKEN' as string | undefined
}

vi.mock('@lib/groupPseudonyms', () => ({
  getMyGroupToken: () => groupTokens.group,
  getMyDeliveryToken: () => groupTokens.member
}))

const resumeRotationMock = vi.fn(async (_conversationId: string) => {})
vi.mock('@lib/groupEpochRotation', () => ({
  resumePendingGroupRotation: (conversationId: string) => resumeRotationMock(conversationId)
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
  PP_SUITE,
  consumePrivacyPassProof,
  consumePrivacyPassSendProof,
  dropPrivacyPassTokens,
  ensurePrivacyPassProof,
  ensurePrivacyPassSendProof,
  issuePrivacyPassTokens,
  issuePrivacyPassSendTokens,
  issuePrivacyPassSendTokensForTag,
  privacyPassMailboxEpoch,
  takePrivacyPassSendProofForTag,
  prefetchPrivacyPassSendProof,
  resetPrivacyPassForTests,
  takePrivacyPassProof,
  takePrivacyPassSendProof
} = await import('@lib/privacyPass')

interface IssueBody {
  commitments?: string[]
  tokens?: string[]
  scope?: string
  groupToken?: string
  memberToken?: string
  recipientTag?: string
  epoch?: number
}

const SERVER_EPOCH = 30_000

function installIssue(
  accepted: (body: IssueBody) => number = (body) => body.commitments?.length ?? 0,
  suite = PP_SUITE,
  epoch = SERVER_EPOCH
) {
  apiMock.mockImplementation(async (path: string, options?: { body?: string }) => {
    if (path !== '/api/groups/pp/issue') throw new Error(`unexpected path ${path}`)
    const body = JSON.parse(options?.body ?? '{}') as IssueBody
    return {
      suite,
      accepted: accepted(body),
      ...(body.recipientTag ? { epoch } : {})
    }
  })
}

function lastIssueBody(): IssueBody {
  const call = apiMock.mock.calls.at(-1)
  return JSON.parse(call?.[1]?.body ?? '{}') as IssueBody
}

function storedTokens(conversationId = 'conv-1', key = 'nyx_pp_tokens'): string[] {
  const stored = kv.get(key) as Record<string, string> | undefined
  const value = stored?.[conversationId]
  if (!value) return []
  return (JSON.parse(String(value).slice(5)) as { tokens: string[] }).tokens
}

beforeEach(() => {
  apiMock.mockReset()
  resumeRotationMock.mockReset()
  kv.clear()
  groupTokens.group = 'GROUP_TOKEN'
  groupTokens.member = 'MEMBER_TOKEN'
  resetPrivacyPassForTests()
  installIssue()
})

describe('issuance', () => {
  it('sends a commitment, not the token, then stores the 256-bit token', async () => {
    expect(await issuePrivacyPassTokens('conv-1', 3)).toBe(3)

    const body = lastIssueBody()
    expect(body.commitments).toHaveLength(3)
    expect(body.tokens).toBeUndefined()
    for (const commitment of body.commitments ?? [])
      expect(commitment).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const tokens = storedTokens()
    expect(tokens).toHaveLength(3)
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(body.commitments).not.toContain(token)
    }
  })

  it('sends nothing without a group token or member token', async () => {
    groupTokens.group = undefined
    expect(await issuePrivacyPassTokens('conv-1')).toBe(0)
    groupTokens.group = 'GROUP_TOKEN'
    groupTokens.member = undefined
    expect(await issuePrivacyPassTokens('conv-1')).toBe(0)
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('refreshes a rotated group token and retries once on GROUP_AUTH_REQUIRED', async () => {
    let calls = 0
    apiMock.mockImplementation(async (_path: string, options?: { body?: string }) => {
      const body = JSON.parse(options?.body ?? '{}') as IssueBody
      calls += 1
      if (calls === 1) {
        expect(body.groupToken).toBe('GROUP_TOKEN')
        throw Object.assign(new Error('GROUP_AUTH_REQUIRED'), { status: 403 })
      }
      expect(body.groupToken).toBe('NEW_GROUP_TOKEN')
      return { suite: PP_SUITE, accepted: body.commitments?.length ?? 0 }
    })
    let resumed = false
    resumeRotationMock.mockImplementation(async () => {
      resumed = true
      groupTokens.group = 'NEW_GROUP_TOKEN'
    })

    expect(await issuePrivacyPassTokens('conv-1', 1)).toBe(1)
    expect(resumed).toBe(true)
    expect(resumeRotationMock).toHaveBeenCalledWith('conv-1')
  })

  it('refreshes an expired member token and retries issuance once on TOKEN_STALE', async () => {
    let issueCalls = 0
    apiMock.mockImplementation(async (path: string, options?: { body?: string }) => {
      const body = JSON.parse(options?.body ?? '{}') as IssueBody
      if (path === '/api/groups/token/refresh') {
        expect(body).toMatchObject({ token: 'MEMBER_TOKEN' })
        return { expiresAt: new Date().toISOString(), epoch: 0 }
      }
      issueCalls += 1
      if (issueCalls === 1) throw Object.assign(new Error('TOKEN_STALE'), { status: 410 })
      return { suite: PP_SUITE, accepted: body.commitments?.length ?? 0 }
    })

    expect(await issuePrivacyPassTokens('conv-1', 1)).toBe(1)
    expect(issueCalls).toBe(2)
  })

  it('uses a token already refreshed by an active rotation without resuming it', async () => {
    apiMock.mockImplementation(async (_path: string, options?: { body?: string }) => {
      const body = JSON.parse(options?.body ?? '{}') as IssueBody
      if (body.groupToken === 'GROUP_TOKEN') {
        groupTokens.group = 'NEW_GROUP_TOKEN'
        throw Object.assign(new Error('GROUP_AUTH_REQUIRED'), { status: 403 })
      }
      expect(body.groupToken).toBe('NEW_GROUP_TOKEN')
      return { suite: PP_SUITE, accepted: body.commitments?.length ?? 0 }
    })

    expect(await issuePrivacyPassTokens('conv-1', 1)).toBe(1)
    expect(resumeRotationMock).not.toHaveBeenCalled()
  })

  it('rejects other suites and does not store a token', async () => {
    installIssue(undefined, 'RSABSSA-SHA384-PSS-Deterministic')
    await expect(issuePrivacyPassTokens('conv-1', 1)).rejects.toThrow('PP_SUITE_MISMATCH')
    expect(storedTokens()).toEqual([])
  })

  it('rejects partial issuance and does not store a half-finished token', async () => {
    installIssue(() => 1)
    await expect(issuePrivacyPassTokens('conv-1', 3)).rejects.toThrow('PP_ISSUE_MALFORMED')
    expect(storedTokens()).toEqual([])
  })
})

describe('redemption', () => {
  it('takes one proof, and discards it after the server accepts it', async () => {
    await issuePrivacyPassTokens('conv-1', 2)

    const first = await takePrivacyPassProof('conv-1')
    expect(first).toBeTypeOf('string')
    await consumePrivacyPassProof('conv-1', first)

    const second = await takePrivacyPassProof('conv-1')
    expect(second).toBeTypeOf('string')
    expect(second).not.toBe(first)
  })

  it('empty stock: sync does not wait, issuance runs in the background', async () => {
    expect(await takePrivacyPassProof('conv-1')).toBeUndefined()

    await vi.waitFor(
      async () => {
        expect(apiMock.mock.calls.map(([path]) => path)).toEqual(['/api/groups/pp/issue'])
        expect(await takePrivacyPassProof('conv-1')).toBeTypeOf('string')
      },
      { timeout: 10_000, interval: 100 }
    )
  })

  it("drop deletes the group's entire stock", async () => {
    await issuePrivacyPassTokens('conv-1', 2)
    await dropPrivacyPassTokens('conv-1')
    expect(storedTokens()).toEqual([])
  })

  it('a failed issuance does not throw to the sync caller', async () => {
    apiMock.mockRejectedValue(new Error('network'))
    expect(await takePrivacyPassProof('conv-1')).toBeUndefined()
  })

  it('ensurePrivacyPassProof issues synchronously when the stock is empty', async () => {
    const proof = await ensurePrivacyPassProof('conv-1')
    expect(proof).toBeTypeOf('string')

    const callsAfterIssue = apiMock.mock.calls.length
    const again = await ensurePrivacyPassProof('conv-1')
    expect(again).toBe(proof)
    expect(apiMock.mock.calls.length).toBe(callsAfterIssue)
  })
})

describe('send quota scope', () => {
  it('issues a send-scope proof without a group token (1:1 conversation)', async () => {
    groupTokens.group = undefined
    expect(await issuePrivacyPassSendTokens('conv-1', 2)).toBe(2)
    const body = lastIssueBody()
    expect(body.scope).toBe('send')
    expect(body.groupToken).toBeUndefined()
    expect(body.memberToken).toBe('MEMBER_TOKEN')
    expect(storedTokens('conv-1', 'nyx_pp_send_tokens')).toHaveLength(2)
    expect(storedTokens('conv-1')).toEqual([])
  })

  it('coalesces background send issuance across repeated sends', async () => {
    let release: ((value: unknown) => void) | undefined
    apiMock.mockImplementationOnce(
      (_path: string, options?: { body?: string }) =>
        new Promise((resolve) => {
          const body = JSON.parse(options?.body ?? '{}') as IssueBody
          release = () => resolve({ suite: PP_SUITE, accepted: body.commitments?.length ?? 0 })
        })
    )

    prefetchPrivacyPassSendProof('conv-1')
    prefetchPrivacyPassSendProof('conv-1')
    prefetchPrivacyPassSendProof('conv-1')
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledTimes(1))
    release?.(undefined)
    await vi.waitFor(() => expect(storedTokens('conv-1', 'nyx_pp_send_tokens')).toHaveLength(5))
    expect(apiMock).toHaveBeenCalledTimes(1)
  })

  it('keeps send proofs separate from sync proofs and consumes one after send', async () => {
    await issuePrivacyPassTokens('conv-1', 1)
    await issuePrivacyPassSendTokens('conv-1', 1)
    const sync = await takePrivacyPassProof('conv-1')
    const send = await ensurePrivacyPassSendProof('conv-1')
    expect(send).toBeTypeOf('string')
    expect(send).not.toBe(sync)
    await consumePrivacyPassSendProof('conv-1', send)
    expect(storedTokens('conv-1', 'nyx_pp_send_tokens')).toEqual([])
    expect(storedTokens('conv-1')).toHaveLength(1)
  })

  it('takes send proofs atomically for concurrent sends', async () => {
    await issuePrivacyPassSendTokens('conv-1', 2)
    const [first, second] = await Promise.all([
      takePrivacyPassSendProof('conv-1'),
      takePrivacyPassSendProof('conv-1')
    ])
    expect(first).toBeTypeOf('string')
    expect(second).toBeTypeOf('string')
    expect(first).not.toBe(second)
    expect(storedTokens('conv-1', 'nyx_pp_send_tokens')).toEqual([])
  })

  it('issues mailbox send proofs scoped to a recipient tag + daily epoch', async () => {
    const tag = 'A'.repeat(43)
    expect(await issuePrivacyPassSendTokensForTag('conv-1', tag, 2)).toBe(2)
    const body = lastIssueBody()
    expect(body.scope).toBe('send')
    expect(body.recipientTag).toBe(tag)
    expect(body.epoch).toBeUndefined()
    const stored = kv.get('nyx_pp_send_tokens') as Record<string, string>
    expect(Object.keys(stored).some((key) => key.startsWith(`conv-1:${tag}:`))).toBe(true)

    const first = await takePrivacyPassSendProofForTag('conv-1', tag)
    expect(first?.proof).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(first?.epoch).toBe(SERVER_EPOCH)
    const second = await takePrivacyPassSendProofForTag('conv-1', tag)
    expect(second?.proof).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(second?.proof).not.toBe(first?.proof)
    expect(await takePrivacyPassSendProofForTag('conv-1', tag)).toBeUndefined()
  })

  it('uses the server epoch when the local clock is on a different day', async () => {
    const tag = 'B'.repeat(43)
    const serverEpoch = privacyPassMailboxEpoch() + 1
    installIssue(undefined, PP_SUITE, serverEpoch)

    expect(await issuePrivacyPassSendTokensForTag('conv-1', tag, 1)).toBe(1)
    expect(lastIssueBody().epoch).toBeUndefined()
    const proof = await takePrivacyPassSendProofForTag('conv-1', tag)
    expect(proof).toMatchObject({ epoch: serverEpoch })
    expect(proof?.epoch).not.toBe(privacyPassMailboxEpoch())
  })
})
