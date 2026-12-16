// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'

describe('T2: key delivery wire format', () => {
  it('fulfilled_key payload carries envelope + routing, with no plaintext key', () => {
    const fulfillment = {
      requesterId: 'user-1',
      conversationId: 'conv-abc',
      encryptedKey: 'sealed-envelope-b64',
      targetDeviceId: 'dev-2',
      senderDeviceKey: 'sender-device-b64',
      senderPseudonym: 'AAAAAAAAAAAAAAAAAAAAAA'
    }
    expect(fulfillment.encryptedKey).not.toMatch(/^ck_/)
    expect(Object.keys(fulfillment).sort()).toEqual([
      'conversationId',
      'encryptedKey',
      'requesterId',
      'senderDeviceKey',
      'senderPseudonym',
      'targetDeviceId'
    ])
  })

  it('GROUP_KEY control payload in silent shape (type + groupKey.key)', () => {
    const controlPayload = JSON.stringify({
      type: 'GROUP_KEY',
      groupKey: {
        key: 'sealed-envelope-b64',
        targetDeviceId: 'dev-2',
        targetDeviceKey: 'identity-key-b64',
        senderId: 'AAAAAAAAAAAAAAAAAAAAAA',
        senderDeviceKey: 'sender-device-b64'
      }
    })
    const parsed = JSON.parse(controlPayload) as {
      type: string
      groupKey?: { key: string; targetDeviceKey?: string }
    }
    expect(parsed.type).toBe('GROUP_KEY')
    expect(parsed.groupKey?.key).toBe('sealed-envelope-b64')
    expect(parsed.groupKey?.targetDeviceKey).toBe('identity-key-b64')
  })
})
