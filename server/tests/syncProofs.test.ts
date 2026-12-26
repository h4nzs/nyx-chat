// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateSyncProofs, type SyncProofOutcome } from '../src/utils/syncProofs.js'

type Call = [conversationId: string, token: string]

function fakeRedeem(table: Record<string, Record<string, SyncProofOutcome>>) {
  const calls: Call[] = []
  return {
    calls,
    redeem: async (conversationId: string, token: string): Promise<SyncProofOutcome> => {
      calls.push([conversationId, token])
      return table[token]?.[conversationId] ?? 'invalid'
    }
  }
}

test('a proof is valid only for the conversation that issued it', async () => {
  const { calls, redeem } = fakeRedeem({ 'proof-a': { 'conv-a': 'ok' } })

  const denied = await evaluateSyncProofs({
    proofs: ['proof-a'],
    conversationIds: ['conv-b'],
    required: true,
    redeem
  })
  assert.deepEqual(denied, { ok: false, accepted: 0 })
  assert.deepEqual(calls, [['conv-b', 'proof-a']])

  const allowed = await evaluateSyncProofs({
    proofs: ['proof-a'],
    conversationIds: ['conv-b', 'conv-a'],
    required: true,
    redeem
  })
  assert.deepEqual(allowed, { ok: true, accepted: 1 })
})

test('stops at the first valid proof (one token = one sync)', async () => {
  const { calls, redeem } = fakeRedeem({
    'proof-1': { 'conv-a': 'spent' },
    'proof-2': { 'conv-a': 'ok' },
    'proof-3': { 'conv-a': 'ok' }
  })

  const decision = await evaluateSyncProofs({
    proofs: ['proof-1', 'proof-2', 'proof-3'],
    conversationIds: ['conv-a'],
    required: true,
    redeem
  })

  assert.deepEqual(decision, { ok: true, accepted: 1 })
  assert.deepEqual(calls, [
    ['conv-a', 'proof-1'],
    ['conv-a', 'proof-2']
  ])
})

test('no proof: rejected when required, allowed when not', async () => {
  const { redeem } = fakeRedeem({})

  assert.deepEqual(
    await evaluateSyncProofs({ proofs: [], conversationIds: ['conv-a'], required: true, redeem }),
    { ok: false, accepted: 0 }
  )
  assert.deepEqual(
    await evaluateSyncProofs({ proofs: [], conversationIds: ['conv-a'], required: false, redeem }),
    { ok: true, accepted: 0 }
  )
})

test('an invalid proof does not block sync when not required', async () => {
  const { redeem } = fakeRedeem({ 'proof-a': { 'conv-a': 'invalid' } })
  assert.deepEqual(
    await evaluateSyncProofs({
      proofs: ['proof-a'],
      conversationIds: ['conv-a'],
      required: false,
      redeem
    }),
    { ok: true, accepted: 0 }
  )
})

test('every conversation in the request is tried and duplicates are dropped', async () => {
  const { calls, redeem } = fakeRedeem({})
  const conversations = Array.from({ length: 15 }, (_, index) => `conv-${index}`)

  await evaluateSyncProofs({
    proofs: ['proof-a'],
    conversationIds: [...conversations, 'conv-0', 'conv-0'],
    required: true,
    redeem
  })

  assert.equal(calls.length, 15)
  assert.equal(new Set(calls.map(([conversationId]) => conversationId)).size, 15)
})
