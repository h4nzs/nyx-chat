// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mlDsaKeygen, sealedSenderBytesToBase64Url, signSealedSenderAssertion } from '@nyx/shared'
import {
  createRevealedSenderReport,
  isRevealedSenderKeyBound,
  verifyRevealedSenderAssertion,
  type ReportRevealDb,
  type ReportRevealStore
} from '../src/utils/reportReveal.js'

const KEYS = mlDsaKeygen(new Uint8Array(32).fill(0x51))
const HANDLE = sealedSenderBytesToBase64Url(Uint8Array.from({ length: 32 }, (_, i) => i + 1))
const FIELDS = {
  kind: 'MESSAGE' as const,
  conversationId: 'conv-1',
  recipientHandle: HANDLE,
  content: 'ciphertext',
  bucket: 1234
}
const signature = signSealedSenderAssertion(FIELDS, KEYS.secretKey)

function assertion(overrides: Record<string, unknown> = {}) {
  return {
    ...FIELDS,
    senderUserId: 'sender-account',
    senderSigningKeyV2: sealedSenderBytesToBase64Url(KEYS.publicKey),
    sig: sealedSenderBytesToBase64Url(signature),
    ...overrides
  }
}

test('report reveal: a valid sender assertion yields the sender account', () => {
  assert.deepEqual(verifyRevealedSenderAssertion(assertion()), {
    ok: true,
    senderUserId: 'sender-account'
  })
})

function dbWithDevices(rows: Array<{ userId: string; signingKeyV2: Uint8Array }>): ReportRevealDb {
  return {
    device: {
      findFirst: async ({ where }) => {
        const match = rows.find(
          (row) =>
            row.userId === where.userId && Buffer.from(row.signingKeyV2).equals(where.signingKeyV2)
        )
        return match ? { id: 'device-1' } : null
      }
    }
  }
}

test('report reveal: sender key must belong to the named account', async () => {
  const key = sealedSenderBytesToBase64Url(KEYS.publicKey)
  const other = mlDsaKeygen(new Uint8Array(32).fill(0x53))
  const db = dbWithDevices([
    { userId: 'sender-account', signingKeyV2: KEYS.publicKey },
    { userId: 'other-account', signingKeyV2: other.publicKey }
  ])

  assert.equal(
    await isRevealedSenderKeyBound(db, {
      senderUserId: 'sender-account',
      senderSigningKeyV2: key
    }),
    true
  )
  assert.equal(
    await isRevealedSenderKeyBound(db, {
      senderUserId: 'victim-account',
      senderSigningKeyV2: key
    }),
    false
  )
  assert.equal(
    await isRevealedSenderKeyBound(dbWithDevices([]), {
      senderUserId: 'victim-account',
      senderSigningKeyV2: key
    }),
    false
  )
})

test('report reveal handler: unbound key does not create a report', async () => {
  const expiresAt = new Date('2027-01-01T00:00:00.000Z')
  const seal = async (value: string) => `sealed:${value}`
  let createdArgs: Parameters<ReportRevealStore['report']['create']>[0] | undefined
  const makeStore = (
    rows: Array<{ userId: string; signingKeyV2: Uint8Array }>
  ): ReportRevealStore => ({
    device: dbWithDevices(rows).device,
    report: {
      create: async (args) => {
        createdArgs = args
        return { id: 'report-1', createdAt: new Date('2026-12-23T00:00:00.000Z') }
      }
    }
  })

  const rejected = await createRevealedSenderReport(
    makeStore([{ userId: 'other-account', signingKeyV2: KEYS.publicKey }]),
    assertion({ senderUserId: 'victim-account' }),
    { reporterId: 'reporter-1', expiresAt, seal }
  )
  assert.deepEqual(rejected, { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' })
  assert.equal(createdArgs, undefined)

  const accepted = await createRevealedSenderReport(
    makeStore([{ userId: 'sender-account', signingKeyV2: KEYS.publicKey }]),
    assertion({ reason: '  spam  ' }),
    { reporterId: 'reporter-1', expiresAt, seal }
  )
  assert.deepEqual(accepted, {
    ok: true,
    report: { id: 'report-1', createdAt: new Date('2026-12-23T00:00:00.000Z') }
  })
  assert.deepEqual(createdArgs, {
    data: {
      kind: 'USER',
      reporterSealed: 'sealed:reporter-1',
      reportedSealed: 'sealed:sender-account',
      detailsSealed: 'sealed:spam',
      expiresAt
    },
    select: { id: true, createdAt: true }
  })
})

test('report reveal: tampered fields, wrong key and malformed values are rejected', () => {
  assert.deepEqual(verifyRevealedSenderAssertion(assertion({ content: 'tampered' })), {
    ok: false,
    error: 'SEALED_SENDER_SIGNATURE_INVALID'
  })
  const other = mlDsaKeygen(new Uint8Array(32).fill(0x52))
  assert.deepEqual(
    verifyRevealedSenderAssertion(
      assertion({ senderSigningKeyV2: sealedSenderBytesToBase64Url(other.publicKey) })
    ),
    { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' }
  )
  assert.deepEqual(verifyRevealedSenderAssertion(assertion({ kind: 'CHAT' })), {
    ok: false,
    error: 'SEALED_SENDER_SIGNATURE_INVALID'
  })
  assert.deepEqual(verifyRevealedSenderAssertion(assertion({ sig: 'not-base64url+' })), {
    ok: false,
    error: 'SEALED_SENDER_SIGNATURE_INVALID'
  })
  assert.deepEqual(verifyRevealedSenderAssertion(assertion({ bucket: -1 })), {
    ok: false,
    error: 'SEALED_SENDER_SIGNATURE_INVALID'
  })
})
