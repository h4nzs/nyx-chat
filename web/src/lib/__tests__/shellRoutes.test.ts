// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { isChatShellPath } from '../shellRoutes'

describe('isChatShellPath', () => {
  it('keeps chat routes in the chat shell', () => {
    for (const path of [
      '/chat',
      '/chat/abc/',
      '/settings',
      '/settings/keys',
      '/profile',
      '/profile/alice',
      '/connect',
      '/connect/123',
      '/u/hash'
    ]) {
      expect(isChatShellPath(path), path).toBe(true)
    }
  })

  it('keeps public, unknown, and prefix-collision paths in the public shell', () => {
    for (const path of [
      '/',
      '/login',
      '/register',
      '/restore',
      '/link',
      '/drop',
      '/benchmark',
      '/chats',
      '/users',
      '/unknown'
    ]) {
      expect(isChatShellPath(path), path).toBe(false)
    }
  })
})
