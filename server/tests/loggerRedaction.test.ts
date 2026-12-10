// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { redactHeaders } from '../src/utils/logger.js'

test('conversation token headers are redacted by name', () => {
  const redacted = redactHeaders({
    'X-Nyx-Conversation-Token': 'secret-token',
    'x-nyx-token-proof': 'secret-proof',
    'x-nyx-token-time': '1800000000',
    'x-nyx-token-epoch': '4',
    'X-Nyx-Client-Version': '3.0.0',
  })

  assert.equal(redacted['x-nyx-conversation-token'], '[REDACTED]')
  assert.equal(redacted['x-nyx-token-proof'], '[REDACTED]')
  assert.equal(redacted['x-nyx-token-time'], '[REDACTED]')
  assert.equal(redacted['x-nyx-token-epoch'], '[REDACTED]')
  assert.equal(redacted['x-nyx-client-version'], '3.0.0')
  assert.equal(JSON.stringify(redacted).includes('secret-token'), false)
  assert.equal(JSON.stringify(redacted).includes('secret-proof'), false)
})

test('cookie, authorization and capability headers never leak', () => {
  const redacted = redactHeaders({
    authorization: 'Bearer abc',
    cookie: 'sid=1',
    'x-delete-token': 'delete',
    'x-admin-token': 'admin',
    'x-group-token': 'group',
  })
  for (const value of Object.values(redacted)) assert.equal(value, '[REDACTED]')
})
