// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { loadOhttpConfig } from '../ohttp/config.js'
import { loadPirConfig } from '../pir/config.js'
import { parseClientVersion } from './clientVersion.js'
import { isFlagEnabled } from './featureFlags.js'
import { parseRegistrationGuardMode } from './registrationGuard.js'
import { validateRequiredFeatureConfig } from './requiredFeatures.js'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function validateProductionPrivacyProfile(env: NodeJS.ProcessEnv = process.env): void {
  const requiredOn = [
    { name: 'OHTTP_ENABLED', value: env.OHTTP_ENABLED },
    { name: 'PIR_ENABLED', value: env.PIR_ENABLED },
    { name: 'PIR_OPRF_ENABLED', value: env.PIR_OPRF_ENABLED },
    { name: 'PP_SYNC_REQUIRED', value: env.PP_SYNC_REQUIRED },
    { name: 'CLIENT_VERSION_REQUIRE_MUTATIONS', value: env.CLIENT_VERSION_REQUIRE_MUTATIONS }
  ]
    .filter((flag) => !isFlagEnabled(flag.value))
    .map((flag) => flag.name)
  if (requiredOn.length > 0) {
    throw new Error(
      `production profile requires default-on features enabled: ${requiredOn.join(', ')} (docs/10 §10.19)`
    )
  }

  if (parseRegistrationGuardMode(env.ABUSE_REGISTRATION_GUARD) !== 'on') {
    throw new Error('production profile requires ABUSE_REGISTRATION_GUARD=on (docs/10 §10.16)')
  }

  let ohttp
  try {
    ohttp = loadOhttpConfig(env)
  } catch (error) {
    throw new Error(`production profile OHTTP config is invalid: ${errorMessage(error)}`)
  }
  if (!ohttp) throw new Error('production profile OHTTP config is not enabled')

  let pir
  try {
    pir = loadPirConfig(env)
  } catch (error) {
    throw new Error(`production profile PIR config is invalid: ${errorMessage(error)}`)
  }
  if (!pir) throw new Error('production profile PIR config is not enabled')

  try {
    validateRequiredFeatureConfig(env)
  } catch (error) {
    throw new Error(`production profile feature config is invalid: ${errorMessage(error)}`)
  }

  const minimum = (env.MIN_CLIENT_VERSION ?? '').trim()
  if (minimum && !parseClientVersion(minimum)) {
    throw new Error(`production profile MIN_CLIENT_VERSION is invalid: ${minimum}`)
  }
}
