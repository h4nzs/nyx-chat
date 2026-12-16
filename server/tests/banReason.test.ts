// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { BanReason } from '@prisma/client'
import { toBanReason } from '../src/utils/banReason.js'

const ALL = Object.values(BanReason) as string[]

describe('toBanReason', () => {
  it('a valid enum code is passed through as-is', () => {
    for (const code of ALL) {
      assert.equal(toBanReason(code), code)
    }
  })

  it('free text is mapped to an enum, the sentence is not stored', () => {
    assert.equal(toBanReason('bulk spam in DMs'), BanReason.SPAM)
    assert.equal(toBanReason('Harassment of another user'), BanReason.ABUSE)
    assert.equal(toBanReason('impersonating a staff account'), BanReason.IMPERSONATION)
    assert.equal(toBanReason('account security: credential leak'), BanReason.SECURITY)
    assert.equal(toBanReason('Violation of TOS'), BanReason.TOS_VIOLATION)
  })

  it('no reason → TOS_VIOLATION, unknown reason → OTHER', () => {
    assert.equal(toBanReason(undefined), BanReason.TOS_VIOLATION)
    assert.equal(toBanReason('   '), BanReason.TOS_VIOLATION)
    assert.equal(toBanReason('report #4821 from reporter a@b.c'), BanReason.OTHER)
  })

  it('the result is always a member of the enum (no free text passes)', () => {
    for (const input of ['x', '', 'TOS_VIOLATION ', '  spam', 'reporter name: Budi']) {
      assert.ok(
        ALL.includes(toBanReason(input)),
        `input ${JSON.stringify(input)} produces a value outside the enum`
      )
    }
  })
})
