// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isPushSupported } from '../pushSupport'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (relative: string) => readFileSync(path.join(here, relative), 'utf8')

describe('pushSupport', () => {
  it('dev/test builds never open the push path', () => {
    expect(import.meta.env.PROD).toBe(false)
    expect(isPushSupported()).toBe(false)
  })

  it('logout and the settings page use the same gate, not a raw check', () => {
    const auth = read('../../store/auth.ts')
    const hook = read('../../hooks/usePushNotifications.ts')

    expect(auth).not.toMatch(/'PushManager' in window/)
    expect(hook).not.toMatch(/'PushManager' in window/)

    expect((auth.match(/isPushSupported\(\)/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect(hook).toMatch(/isPushSupported\(\)/)
  })

  it('push retry is gated on the enabled flag and cancelled on disable', () => {
    const hook = read('../../hooks/usePushNotifications.ts')
    const unsubscribe = hook.slice(hook.indexOf('const unsubscribeFromPush'))

    expect(hook).toMatch(/localStorage\.getItem\('nyx_push_enabled'\) !== 'true'\) return/)
    expect(unsubscribe).toMatch(/clearTimeout\(retryTimerRef\.current\)/)
  })

  it('SW registration and wipe only touch the service worker in production builds', () => {
    const registration = read('../serviceWorkerRegistration.ts')
    const nuke = read('../nukeProtocol.ts')

    expect(registration).toMatch(/if \(!import\.meta\.env\.PROD\) return;?/)
    expect(nuke).toMatch(/import\.meta\.env\.PROD && 'serviceWorker' in navigator/)
  })
})
