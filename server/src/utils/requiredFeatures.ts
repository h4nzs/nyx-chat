// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { loadOhttpConfig } from '../ohttp/config.js'
import { loadPirConfig } from '../pir/config.js'
import { parseClientVersion } from './clientVersion.js'
import { isKnownRegistrationGuardModeValue } from './registrationGuard.js'

function requireEnv(env: NodeJS.ProcessEnv, names: readonly string[]): void {
  const missing = names.filter((name) => !(env[name] ?? '').trim())
  if (missing.length > 0) {
    throw new Error(`Required privacy config is missing: ${missing.join(', ')}`)
  }
}

// Runs at boot before Redis: default-on features fail fast when their config is absent.
export function validateRequiredFeatureConfig(env: NodeJS.ProcessEnv = process.env): void {
  loadOhttpConfig(env)
  loadPirConfig(env)
  requireEnv(env, ['KT_V2_SERVER_URL', 'KT_QUERY_URL'])
  requireEnv(env, ['VAPID_SUBJECT', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'])
  const vapidPublic = Buffer.from((env.VAPID_PUBLIC_KEY ?? '').trim(), 'base64url')
  if (vapidPublic.length !== 65 || vapidPublic[0] !== 4) {
    throw new Error('VAPID_PUBLIC_KEY must be a 65-byte uncompressed P-256 base64url key')
  }
  const vapidPrivate = Buffer.from((env.VAPID_PRIVATE_KEY ?? '').trim(), 'base64url')
  if (vapidPrivate.length !== 32) {
    throw new Error('VAPID_PRIVATE_KEY must be a 32-byte base64url key')
  }

  const minimum = (env.MIN_CLIENT_VERSION ?? '').trim()
  if (minimum && !parseClientVersion(minimum)) {
    throw new Error(`MIN_CLIENT_VERSION is not a valid version: ${minimum}`)
  }
  if (!isKnownRegistrationGuardModeValue(env.ABUSE_REGISTRATION_GUARD)) {
    throw new Error(
      `ABUSE_REGISTRATION_GUARD is not a known value: ${env.ABUSE_REGISTRATION_GUARD ?? ''}`
    )
  }
}
