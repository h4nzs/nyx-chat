// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { OHTTP_PREVIEW_ALLOWLIST, type OhttpAllowRule } from '@nyx/shared'
import { loadOhttpKeySet, type OhttpConfig } from '../ohttp/config.js'

export interface PreviewEgressConfig extends OhttpConfig {
  allowlist: readonly OhttpAllowRule[]
  tokenSecret: string
}

export function loadPreviewEgressConfig(env: NodeJS.ProcessEnv = process.env): PreviewEgressConfig {
  const tokenSecret = (env.PREVIEW_TOKEN_SECRET ?? '').trim()
  if (tokenSecret.length < 32) {
    throw new Error('preview egress: PREVIEW_TOKEN_SECRET must be at least 32 characters')
  }
  const internalToken = (env.PREVIEW_OHTTP_INTERNAL_TOKEN ?? '').trim()
  if (internalToken.length < 32) {
    throw new Error('preview egress: PREVIEW_OHTTP_INTERNAL_TOKEN must be at least 32 characters')
  }
  const { keys, publicConfigs, pqPublicConfigs } = loadOhttpKeySet(env, 'PREVIEW_OHTTP')
  return {
    keys,
    publicConfigs,
    pqPublicConfigs,
    relayTarget: '',
    allowlist: OHTTP_PREVIEW_ALLOWLIST,
    tokenMode: 'on',
    internalToken,
    tokenSecret
  }
}
