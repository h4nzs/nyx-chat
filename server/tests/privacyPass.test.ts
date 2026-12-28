// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import {
  PP_TOKEN_TTL_SEC,
  ppCommitmentForToken,
  ppConsumeHandleSendToken,
  ppIssueCommitments,
  ppIssueHandleSendCommitments,
  ppIssueSendCommitments,
  ppRedeemSendToken,
  ppRedeemToken,
  ppMailboxEpoch,
  resolveMailboxSendEpoch
} from '../src/utils/privacyPass.js'

function newToken(): string {
  return randomBytes(32).toString('base64url')
}

function commitmentOf(token: string): string {
  return createHash('sha256').update(Buffer.from(token, 'base64url')).digest('base64url')
}

function fakeRedis() {
  const store = new Map<string, string>()
  const sets: Array<{ key: string; ttl: number }> = []
  const redis = {
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null
    },
    async set(
      key: string,
      value: string,
      options: { EX: number; NX: true }
    ): Promise<string | null> {
      assert.equal(value, '1')
      assert.ok(options && typeof options === 'object', 'SET must use an options object')
      assert.equal(options.NX, true, 'NX required: otherwise the token can be replayed')
      assert.ok(options.EX > 0, 'EX required: otherwise keys grow without bound')
      if (store.has(key)) return null
      store.set(key, value)
      sets.push({ key, ttl: options.EX })
      return 'OK'
    }
  }
  return { redis, store, sets }
}

test('privacy pass: commitment issued, token valid only in its original conversation', async () => {
  const token = newToken()
  const other = newToken()
  const { redis } = fakeRedis()

  assert.equal(
    await ppIssueCommitments(redis, 'conv-alpha', [commitmentOf(token), commitmentOf(other)]),
    2
  )
  assert.equal(await ppRedeemToken(redis, 'conv-alpha', token), 'ok')
  assert.equal(await ppRedeemToken(redis, 'conv-alpha', token), 'spent')
  assert.equal(await ppRedeemToken(redis, 'conv-alpha', other), 'ok')

  const third = newToken()
  assert.equal(await ppIssueCommitments(redis, 'conv-alpha', [commitmentOf(third)]), 1)
  assert.equal(
    await ppRedeemToken(redis, 'conv-beta', third),
    'invalid',
    'conversation binding must fail'
  )
  assert.equal(await ppRedeemToken(redis, 'conv-alpha', third), 'ok')
})

test('privacy pass: token/commitment never stored raw, 24 hour TTL', async () => {
  const token = newToken()
  const commitment = commitmentOf(token)
  const { redis, store, sets } = fakeRedis()

  await ppIssueCommitments(redis, 'conv-alpha', [commitment])
  await ppRedeemToken(redis, 'conv-alpha', token)

  assert.deepEqual(
    sets.map((entry) => entry.ttl),
    [PP_TOKEN_TTL_SEC, PP_TOKEN_TTL_SEC]
  )
  for (const key of store.keys()) {
    assert.equal(key.includes(token), false, 'the key must not contain the token')
    assert.equal(key.includes(commitment), false, 'the key must not contain the commitment')
    assert.match(key, /^pp:(issued|spent):[a-f0-9]{64}$/)
  }
})

test('privacy pass: never-issued / corrupt tokens rejected', async () => {
  const { redis } = fakeRedis()
  const token = newToken()
  assert.equal(await ppRedeemToken(redis, 'conv-alpha', token), 'invalid')

  await ppIssueCommitments(redis, 'conv-alpha', [commitmentOf(token)])
  assert.equal(await ppRedeemToken(redis, 'conv-alpha', 'not-a-token'), 'invalid')
  assert.equal(
    await ppRedeemToken(redis, 'conv-alpha', Buffer.alloc(31).toString('base64url')),
    'invalid'
  )
  assert.equal(ppCommitmentForToken('not-a-token'), null)
})

test('privacy pass: duplicate / invalid commitments are not half-issued', async () => {
  const token = newToken()
  const commitment = commitmentOf(token)
  const { redis } = fakeRedis()

  assert.equal(await ppIssueCommitments(redis, 'conv-alpha', [commitment]), 1)
  assert.equal(
    await ppIssueCommitments(redis, 'conv-alpha', [commitment]),
    0,
    'duplicates are no longer accepted'
  )
  await assert.rejects(
    () => ppIssueCommitments(redis, 'conv-alpha', ['AAAA']),
    /PP_INVALID_COMMITMENT/
  )
  await assert.rejects(
    () =>
      ppIssueCommitments(
        redis,
        'conv-alpha',
        Array.from({ length: 11 }, () => commitmentOf(newToken()))
      ),
    /PP_INVALID_COMMITMENT_COUNT/
  )
})

test('privacy pass mailbox send epoch: server epoch rejects a client mismatch', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0)
  const epoch = ppMailboxEpoch(now)
  assert.deepEqual(resolveMailboxSendEpoch(now, epoch), { ok: true, epoch })
  assert.deepEqual(resolveMailboxSendEpoch(now), { ok: true, epoch })
  assert.deepEqual(resolveMailboxSendEpoch(now, epoch + 1), {
    ok: false,
    error: 'PP_EPOCH_MISMATCH'
  })
})

test('privacy pass consume: proof check, rate limits, and spend share one atomic script', async () => {
  const token = newToken()
  const secondToken = newToken()
  const handleA = 'A'.repeat(43)
  const handleB = 'B'.repeat(43)
  const base = fakeRedis()
  const counters = new Map<string, number>()
  const spentKeys: string[] = []
  let evalCalls = 0
  const redis = {
    ...base.redis,
    async eval(_script: string, options: { keys: string[]; arguments: string[] }): Promise<string> {
      evalCalls += 1
      const { keys, arguments: args } = options
      const n = Number(args[0])
      const postLimit = Number(args[2])
      const dailyLimit = Number(args[4])
      if (!base.store.has(keys[0]!)) return 'invalid'
      if (base.store.has(keys[1]!)) return 'spent'
      let limited = false
      for (let i = 2; i < 2 + n; i++) {
        const current = (counters.get(keys[i]!) ?? 0) + 1
        counters.set(keys[i]!, current)
        if (current > postLimit) limited = true
      }
      if (limited) return 'rate_limited'
      for (let i = 2 + n; i < 2 + 2 * n; i++) {
        const current = (counters.get(keys[i]!) ?? 0) + 1
        counters.set(keys[i]!, current)
        if (current > dailyLimit) limited = true
      }
      if (limited) return 'rate_limited'
      if (base.store.has(keys[1]!)) return 'spent'
      base.store.set(keys[1]!, '1')
      spentKeys.push(keys[1]!)
      return 'ok'
    }
  }
  assert.equal(await ppIssueHandleSendCommitments(redis, handleA, 20473, [commitmentOf(token)]), 1)
  assert.equal(
    await ppIssueHandleSendCommitments(redis, handleA, 20473, [commitmentOf(secondToken)]),
    1
  )
  const limits = {
    postLimit: { limit: 1, windowSeconds: 60 },
    dailyLimit: { limit: 10, windowSeconds: 86_400 }
  }
  assert.equal(
    await ppConsumeHandleSendToken(redis, {
      recipientTag: handleB,
      epoch: 20473,
      token,
      tags: [handleA],
      ...limits
    }),
    'invalid',
    'a proof is bound to its rotated handle'
  )
  assert.equal(
    await ppConsumeHandleSendToken(redis, {
      recipientTag: handleA,
      epoch: 20472,
      token,
      tags: [handleA],
      ...limits
    }),
    'invalid',
    'a proof is bound to its daily epoch'
  )
  await assert.rejects(
    () => ppIssueHandleSendCommitments(base.redis, 'short', 20473, [commitmentOf(token)]),
    /PP_INVALID_HANDLE/
  )

  assert.equal(
    await ppConsumeHandleSendToken(redis, {
      recipientTag: handleA,
      epoch: 20473,
      token,
      tags: [handleA, handleB],
      ...limits
    }),
    'ok'
  )
  assert.equal(
    await ppConsumeHandleSendToken(redis, {
      recipientTag: handleA,
      epoch: 20473,
      token,
      tags: [handleA, handleB],
      ...limits
    }),
    'spent'
  )
  assert.equal(
    await ppConsumeHandleSendToken(redis, {
      recipientTag: handleA,
      epoch: 20473,
      token: secondToken,
      tags: [handleA, handleB],
      ...limits
    }),
    'rate_limited'
  )
  assert.equal(spentKeys.length, 1, 'rate-limited proofs must not be spent')
  assert.ok(spentKeys[0]!.startsWith('pp:mailbox-send-spent:'))
  const callsBeforeInvalid = evalCalls
  assert.equal(
    await ppConsumeHandleSendToken(redis, {
      recipientTag: handleA,
      epoch: 20473,
      token: 'bad',
      tags: [handleA],
      ...limits
    }),
    'invalid'
  )
  assert.equal(evalCalls, callsBeforeInvalid, 'invalid input never reaches Redis')
})

test('privacy pass send quota: epoch-bound, single use, replay rejected', async () => {
  const token = newToken()
  const other = newToken()
  const { redis, store, sets } = fakeRedis()

  assert.equal(
    await ppIssueSendCommitments(redis, 'conv-alpha', 3, [
      commitmentOf(token),
      commitmentOf(other)
    ]),
    2
  )
  assert.equal(await ppRedeemSendToken(redis, 'conv-alpha', 2, token), 'invalid')
  assert.equal(await ppRedeemSendToken(redis, 'conv-alpha', 3, token), 'ok')
  assert.equal(await ppRedeemSendToken(redis, 'conv-alpha', 3, token), 'spent')
  assert.equal(await ppRedeemSendToken(redis, 'conv-beta', 3, other), 'invalid')
  assert.equal(await ppRedeemSendToken(redis, 'conv-alpha', 3, other), 'ok')
  assert.equal(await ppRedeemSendToken(redis, 'conv-alpha', 4, other), 'invalid')

  assert.equal(await ppIssueSendCommitments(redis, 'conv-alpha', 4, [commitmentOf(token)]), 1)
  assert.equal(
    await ppRedeemSendToken(redis, 'conv-alpha', 4, token),
    'ok',
    'a fresh proof in the next epoch is valid'
  )
  await assert.rejects(
    ppIssueSendCommitments(redis, 'conv-alpha', -1, [commitmentOf(other)]),
    /PP_INVALID_EPOCH/
  )
  assert.deepEqual(
    sets.map((entry) => entry.ttl),
    [
      PP_TOKEN_TTL_SEC,
      PP_TOKEN_TTL_SEC,
      PP_TOKEN_TTL_SEC,
      PP_TOKEN_TTL_SEC,
      PP_TOKEN_TTL_SEC,
      PP_TOKEN_TTL_SEC
    ]
  )
  for (const key of store.keys()) {
    assert.match(key, /^pp:send-(issued|spent):[a-f0-9]{64}$/)
    assert.equal(key.includes(token), false)
  }
})
