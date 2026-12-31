// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const example = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8')

const REQUIRED = [
  'JWT_SECRET',
  'CSRF_SECRET',
  'COOKIE_DOMAIN',
  'NYX_AT_REST_PEPPER',
  'OHTTP_ENABLED',
  'OHTTP_PRIVATE_KEY',
  'OHTTP_PUBLIC_KEY',
  'OHTTP_TOKEN_MODE',
  'OHTTP_INTERNAL_TOKEN',
  'OHTTP_GATEWAY_TARGET',
  'OHTTP_GATEWAY_TRUSTED_HOSTS',
  'PREVIEW_TOKEN_SECRET',
  'PREVIEW_OHTTP_PRIVATE_KEY',
  'PREVIEW_OHTTP_PUBLIC_KEY',
  'PREVIEW_OHTTP_INTERNAL_TOKEN',
  'EGRESS_HOST',
  'EGRESS_PORT',
  'PP_SYNC_REQUIRED',
  'LINK_HISTORY_ENABLED',
  'KT_QUERY_URL',
  'KT_SNAPSHOT_DIR',
  'PIR_ADMIN_TOKEN'
]

test('.env.example includes envs used by security features', () => {
  const missing = REQUIRED.filter((name) => !new RegExp(`^${name}=`, 'm').test(example))
  assert.deepEqual(missing, [], `env not documented in .env.example: ${missing.join(', ')}`)
})

test('.env.example uses placeholders, not real secrets', () => {
  const looksReal = (value: string): boolean => {
    if (!value) return false
    if (/YOUR|changeme|CHANGE_ME|\*|example|\.\.\./i.test(value)) return false
    if (
      /^(https?:\/\/|redis:\/\/|wss?:\/\/|postgres(ql)?:\/\/|localhost|127\.0\.0\.1|[0-9]+$|true$|false$|\.?\/|\.nyx-app)/i.test(
        value
      )
    )
      return false
    return /^[A-Za-z0-9+/_-]{32,}$/.test(value)
  }
  const suspicious = example
    .split('\n')
    .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line))
    .filter((line) => looksReal(line.slice(line.indexOf('=') + 1).trim()))
  assert.deepEqual(
    suspicious,
    [],
    `possible real secrets in .env.example: ${suspicious.join(', ')}`
  )
})
