// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { groupPlaintextSenderMismatch } from '@lib/groupSenderIdentity'

const verified = 'user-0123456789abcdef'

describe('groupPlaintextSenderMismatch', () => {
  it('accepts the verified author', () => {
    expect(
      groupPlaintextSenderMismatch(JSON.stringify({ content: 'hi', senderId: verified }), verified)
    ).toBe(false)
  })

  it('rejects a claim of another account', () => {
    expect(
      groupPlaintextSenderMismatch(
        JSON.stringify({ content: 'hi', senderId: 'user-ffffffffffffffff' }),
        verified
      )
    ).toBe(true)
  })

  it('ignores the claim when the device has no verified account yet', () => {
    expect(
      groupPlaintextSenderMismatch(JSON.stringify({ senderId: 'user-ffffffffffffffff' }), undefined)
    ).toBe(false)
  })

  it('ignores plaintext without a usable author field', () => {
    expect(groupPlaintextSenderMismatch('not json', verified)).toBe(false)
    expect(groupPlaintextSenderMismatch('[]', verified)).toBe(false)
    expect(groupPlaintextSenderMismatch(JSON.stringify({ content: 'hi' }), verified)).toBe(false)
    expect(groupPlaintextSenderMismatch(JSON.stringify({ senderId: 42 }), verified)).toBe(false)
  })
})
