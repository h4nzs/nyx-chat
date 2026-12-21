// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { loadOhttpConfig } from '../ohttp/config.js'
import { loadPirConfig } from '../pir/config.js'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function validateProductionPrivacyProfile(env: NodeJS.ProcessEnv = process.env): void {
  if (env.OHTTP_ENABLED !== '1' || env.PIR_ENABLED !== '1' || env.PIR_OPRF_ENABLED !== '1') {
    throw new Error(
      'production profile requires OHTTP_ENABLED=1, PIR_ENABLED=1 and PIR_OPRF_ENABLED=1 (docs/10 §10.19)'
    )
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
}
