// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Test-only values so the default-on privacy features can boot locally.
const TEST_VAPID_PUBLIC_KEY =
  'BNYEcWVRraWl7XItSzjDvBOcuUQn_RwFjC5yyxF2heBW7_LgoPqQPpsSazrX2UzmWzBNL_8n7LtU3Ab-bjY2K2s'
const TEST_VAPID_PRIVATE_KEY = '089Br5lHAdo9JMOCMkt08Q8as0zkdRm3s1tmRyPNktY'

export function playwrightServerEnv(
  overrides: Record<string, string> = {}
): Record<string, string> {
  return {
    KT_V2_SERVER_URL: process.env.KT_V2_SERVER_URL || 'http://127.0.0.1:18088',
    KT_QUERY_URL: process.env.KT_QUERY_URL || 'http://127.0.0.1:18089',
    VAPID_SUBJECT: process.env.VAPID_SUBJECT || 'mailto:e2e@localhost',
    VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY || TEST_VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY || TEST_VAPID_PRIVATE_KEY,
    OHTTP_ENABLED: '0',
    PIR_ENABLED: '0',
    ABUSE_REGISTRATION_GUARD: 'off',
    SKIP_RATE_LIMIT: '1',
    ...overrides
  }
}
