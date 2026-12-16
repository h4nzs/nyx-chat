// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'

import { ApiError } from '../api'
import {
  API_ERROR_CODE_KEYS,
  API_ERROR_FALLBACKS,
  API_ERROR_STATUS_KEYS,
  apiErrorHint,
  apiErrorKey,
  apiErrorTranslator,
  formatApiError,
  formatApiErrorCode,
  formatApiErrorOr,
  formatApiOrLocalError,
  hasApiErrorDetail,
  isSandboxLimit
} from '../apiErrorText'
import enErrors from '../../../public/locales/en/errors.json'
import esErrors from '../../../public/locales/es/errors.json'
import idErrors from '../../../public/locales/id/errors.json'
import ptBrErrors from '../../../public/locales/pt-BR/errors.json'

function fakeT(): {
  t: (key: string, options?: Record<string, unknown>) => string
  keys: string[]
} {
  const keys: string[] = []
  return {
    keys,
    t: (key, options) => {
      keys.push(key)
      return `t:${key}:${String(options?.defaultValue ?? '')}`
    }
  }
}

describe('apiErrorHint: separates status, machine code, and server sentence', () => {
  it('code + sentence with a prefix ":" are separated', () => {
    const hint = apiErrorHint(
      new ApiError(403, 'ADMIN_AUTH_REQUIRED: Invalid or missing X-Admin-Token', {
        error: 'ADMIN_AUTH_REQUIRED: Invalid or missing X-Admin-Token'
      })
    )
    expect(hint.status).toBe(403)
    expect(hint.code).toBe('ADMIN_AUTH_REQUIRED')
    expect(hint.prose).toBe('Invalid or missing X-Admin-Token')
  })

  it('`ACCESS DENIED: …` (space) is still recognized as a contract code', () => {
    const hint = apiErrorHint(
      new ApiError(403, 'ACCESS DENIED: Your account has been suspended.', {
        error: 'ACCESS DENIED: Your account has been suspended.',
        reason: 'spam'
      })
    )
    expect(hint.code).toBe('ACCESS_DENIED')
    expect(hint.prose).toBe('Your account has been suspended.')
  })

  it('raw string from a realtime payload is treated the same', () => {
    const hint = apiErrorHint('SANDBOX_LIMIT_REACHED: sandbox limit reached')
    expect(hint.code).toBe('SANDBOX_LIMIT_REACHED')
    expect(hint.prose).toBe('sandbox limit reached')
  })

  it('local network error is not treated as coded', () => {
    const hint = apiErrorHint(new Error('Failed to fetch'))
    expect(hint).toMatchObject({ status: 0, code: null, prose: 'Failed to fetch' })
  })

  it('empty values are safe', () => {
    expect(apiErrorHint(null)).toEqual({ status: 0, code: null, prose: null })
    expect(apiErrorHint(undefined)).toEqual({ status: 0, code: null, prose: null })
    expect(apiErrorHint(42)).toEqual({ status: 0, code: null, prose: null })
  })
})

describe('key selection: known code → key, unknown code → status', () => {
  it('mapped codes use their key', () => {
    expect(apiErrorKey(new ApiError(429, 'RATE_LIMITED', { error: 'RATE_LIMITED' }))).toBe(
      'api_rate_limited'
    )
    expect(apiErrorKey({ status: 410, details: { error: 'TOKEN_STALE' } })).toBe(
      'api_group_access_expired'
    )
    expect(
      apiErrorKey({
        status: 409,
        details: { error: 'MEMBERS_REMAIN: group still has active members' }
      })
    ).toBe('api_members_remain')
  })

  it('unknown codes never become text: fall back to the status key', () => {
    expect(apiErrorKey({ status: 400, details: { error: 'SOMETHING_BRAND_NEW' } })).toBe(
      'api_bad_request'
    )
    expect(apiErrorKey({ status: 418, details: { error: 'IM_A_TEAPOT' } })).toBe('api_unknown')
  })

  it('the server sentence wins over the status fallback when no code is known', () => {
    const error = new ApiError(410, 'Story has expired', { error: 'Story has expired' })
    expect(apiErrorKey(error)).toBeNull()
    expect(formatApiError(error)).toBe('Story has expired')
  })
})

describe('formatApiError: never shows machine codes', () => {
  const CODES = [
    'RATE_LIMITED',
    'SEARCH_RATE_LIMITED',
    'TOKEN_UNKNOWN',
    'TOKEN_STALE',
    'GROUP_AUTH_REQUIRED',
    'ADMIN_AUTH_REQUIRED',
    'BLIND_AUTH_REQUIRED',
    'MEMBERS_REMAIN',
    'SANDBOX_LIMIT',
    'SANDBOX_LIMIT_REACHED',
    'SANDBOX_UPLOAD_RESTRICTION',
    'STORY_BLOCKED',
    'PP_PROOF_REQUIRED',
    'PP_TOKEN_REJECTED',
    'ACCESS DENIED',
    'SOMETHING_BRAND_NEW'
  ]

  it.each(CODES)('%s does not appear in the text', (code) => {
    const text = formatApiError({ status: 403, details: { error: code } })
    expect(text.length).toBeGreaterThan(0)
    expect(text).not.toContain(code)
    expect(text).not.toMatch(/^[A-Z][A-Z0-9_]{2,}$/)
  })

  it('code + English sentence: the local sentence is used, not the server prose', () => {
    const error = new ApiError(403, 'BLIND_AUTH_REQUIRED: Invalid or missing X-Group-Token', {
      error: 'BLIND_AUTH_REQUIRED: Invalid or missing X-Group-Token'
    })
    const text = formatApiError(error)
    expect(text).toContain('secret issued')
    expect(text).not.toContain('Invalid or missing X-Group-Token')
  })

  it('status fallback for 4xx without a code', () => {
    const expectations: Array<[number, string]> = [
      [400, 'rejected as invalid'],
      [401, 'session has expired'],
      [403, "don't have permission"],
      [404, 'no longer exists'],
      [409, 'current state'],
      [410, 'expired or was removed'],
      [413, 'too large'],
      [429, 'Too many attempts'],
      [0, 'Something went wrong']
    ]
    for (const [status, fragment] of expectations) {
      const text = formatApiError({ status })
      expect(text).toContain(fragment)
    }
  })

  it('translates through `t` and requests the right key', () => {
    const { t, keys } = fakeT()
    const text = formatApiError(new ApiError(429, 'RATE_LIMITED', { error: 'RATE_LIMITED' }), t)
    expect(text).toContain('t:api_rate_limited:')
    expect(keys).toEqual(['api_rate_limited'])
  })

  it('apiErrorTranslator always reads the `errors` namespace', () => {
    const { t, keys } = fakeT()
    apiErrorTranslator(t)('api_unknown')
    expect(keys).toEqual(['errors:api_unknown'])
  })

  it('formatApiErrorCode works for realtime payloads', () => {
    expect(formatApiErrorCode(null)).toBeNull()
    expect(formatApiErrorCode('TOKEN_STALE')).toContain('access to this group has expired')
    expect(formatApiErrorCode('SOMETHING_BRAND_NEW')).toContain('Something went wrong')
  })
})

describe('caller context', () => {
  it('hasApiErrorDetail is true only when there is a known code or a server sentence', () => {
    expect(
      hasApiErrorDetail(new ApiError(409, 'MEMBERS_REMAIN: x', { error: 'MEMBERS_REMAIN: x' }))
    ).toBe(true)
    expect(
      hasApiErrorDetail(new ApiError(404, 'Story has expired', { error: 'Story has expired' }))
    ).toBe(true)
    expect(hasApiErrorDetail({ status: 500 })).toBe(false)
    expect(hasApiErrorDetail(new Error('Failed to fetch'))).toBe(false)
  })

  it('formatApiErrorOr uses the context sentence when the server gives no detail', () => {
    const { t } = fakeT()
    expect(formatApiErrorOr({ status: 500 }, t, 'Failed to start chat')).toBe(
      'Failed to start chat'
    )
    expect(
      formatApiErrorOr(
        { status: 429, details: { error: 'RATE_LIMITED' } },
        apiErrorTranslator(t),
        'Failed'
      )
    ).toContain('errors:api_rate_limited')
  })

  it('formatApiOrLocalError only maps server errors, device errors stay as-is', () => {
    const { t } = fakeT()
    expect(formatApiOrLocalError({ status: 413 }, t, 'Upload failed')).toContain('api_too_large')
    expect(
      formatApiOrLocalError(
        { status: 403, details: { error: 'ADMIN_AUTH_REQUIRED: x' } },
        t,
        'Failed'
      )
    ).toContain('api_admin_required')
    expect(formatApiOrLocalError(new Error('EPOCH_ROTATION_timeout'), t, 'Failed')).toBe(
      'EPOCH_ROTATION_timeout'
    )
    expect(formatApiOrLocalError({}, t, 'Key rotation failed')).toBe('Key rotation failed')
  })

  it('isSandboxLimit recognizes all three codes and does not misclassify RATE_LIMITED', () => {
    for (const code of ['SANDBOX_LIMIT', 'SANDBOX_LIMIT_REACHED', 'SANDBOX_UPLOAD_RESTRICTION']) {
      expect(isSandboxLimit({ status: 403, details: { error: `${code}: nope` } })).toBe(true)
      expect(isSandboxLimit(code)).toBe(true)
    }
    expect(isSandboxLimit(new ApiError(429, 'RATE_LIMITED', { error: 'RATE_LIMITED' }))).toBe(false)
    expect(isSandboxLimit(new Error('Failed to fetch'))).toBe(false)
  })
})

describe('i18n keys for API errors exist in all four languages', () => {
  const bundles: Array<[string, Record<string, string>]> = [
    ['en', enErrors as Record<string, string>],
    ['es', esErrors as Record<string, string>],
    ['id', idErrors as Record<string, string>],
    ['pt-BR', ptBrErrors as Record<string, string>]
  ]

  const keys = [
    ...new Set([
      ...Object.values(API_ERROR_CODE_KEYS),
      ...Object.values(API_ERROR_STATUS_KEYS),
      ...Object.keys(API_ERROR_FALLBACKS),
      'sandbox_banner_message',
      'sandbox_banner_action'
    ])
  ].sort()

  it('every referenced key has an English fallback', () => {
    for (const key of keys) {
      if (key.startsWith('sandbox_banner')) continue
      expect(typeof API_ERROR_FALLBACKS[key]).toBe('string')
      expect(API_ERROR_FALLBACKS[key]?.length ?? 0).toBeGreaterThan(0)
    }
  })

  it.each(bundles)('%s', (_lang, bundle) => {
    for (const key of keys) {
      expect(typeof bundle[key], `${key} is missing`).toBe('string')
      expect(bundle[key]?.length ?? 0).toBeGreaterThan(0)
      expect(bundle[key]).not.toMatch(/\b[A-Z]{3,}_[A-Z0-9_]+\b/)
    }
  })
})
