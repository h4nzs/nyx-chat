// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { deriveMailboxGrantToken } from '@lib/mailboxCredential'

describe('deriveMailboxGrantToken', () => {
  it('matches the server HMAC vector and differs from the member token', async () => {
    const token = await deriveMailboxGrantToken('member-token-1')
    expect(token).toBe('DgTTtyD5SIurkSWfjfqeWafoTPt80oWmoWRCp_S-sJI')
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(token).not.toBe('member-token-1')
  })
})
