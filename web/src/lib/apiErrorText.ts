// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export type Translator = (key: string, options?: Record<string, unknown>) => string

export function apiErrorTranslator(t: Translator): Translator {
  return (key, options) => t(`errors:${key}`, options)
}

export interface ApiErrorHint {
  status: number
  code: string | null
  prose: string | null
}

const CODE_RE = /^[A-Z][A-Z0-9_]{2,}$/

const ACCESS_DENIED = 'ACCESS DENIED'

export const API_ERROR_CODE_KEYS: Readonly<Record<string, string>> = {
  RATE_LIMITED: 'api_rate_limited',
  SEARCH_RATE_LIMITED: 'api_rate_limited',
  STORY_VIEW_RATE_LIMIT: 'api_rate_limited',
  CONTACT_BUNDLE_RATE_LIMIT: 'api_rate_limited',

  TOKEN_UNKNOWN: 'api_group_access_expired',
  TOKEN_STALE: 'api_group_access_expired',
  GROUP_AUTH_REQUIRED: 'api_group_access_expired',

  ADMIN_AUTH_REQUIRED: 'api_admin_required',
  BLIND_AUTH_REQUIRED: 'api_blind_auth_required',
  MEMBERS_REMAIN: 'api_members_remain',

  SANDBOX_LIMIT: 'api_unverified_limited',
  SANDBOX_LIMIT_REACHED: 'api_unverified_limited',
  SANDBOX_UPLOAD_RESTRICTION: 'api_unverified_limited',

  CSRF_UNAVAILABLE: 'api_csrf_unavailable',

  STORY_BLOCKED: 'api_story_blocked',
  PP_PROOF_REQUIRED: 'api_privacy_proof',
  PP_TOKEN_REJECTED: 'api_privacy_proof',
  ACCESS_DENIED: 'api_account_suspended'
}

export const API_ERROR_STATUS_KEYS: Readonly<Record<number, string>> = {
  400: 'api_bad_request',
  401: 'api_session_expired',
  403: 'api_forbidden',
  404: 'api_not_found',
  409: 'api_conflict',
  410: 'api_gone',
  413: 'api_too_large',
  422: 'api_bad_request',
  429: 'api_rate_limited'
}

export const API_ERROR_FALLBACKS: Readonly<Record<string, string>> = {
  api_rate_limited: 'Too many attempts. Wait a moment and try again.',
  api_csrf_unavailable:
    "Couldn't reach the server to prepare this request. Check your connection and try again — nothing was sent.",
  api_group_access_expired:
    'Your access to this group has expired. Rejoin from a new invite, or ask an admin to add you again.',
  api_admin_required:
    'Only a group admin can do this. Your admin capability may have been rotated — reopen the group and try again.',
  api_blind_auth_required:
    "This action needs the secret issued when it was created, and this device doesn't have it.",
  api_members_remain: 'Other members still have access. Remove them before deleting the group.',
  api_unverified_limited: 'Unverified accounts are limited. Verify your account to unlock this.',
  api_story_blocked: "You can't interact with this story.",
  api_privacy_proof: 'The privacy proof was rejected. Try again in a moment.',
  api_account_suspended:
    'Your account has been suspended. Contact support if you think this is a mistake.',
  api_session_expired: 'Your session has expired. Please sign in again.',
  api_bad_request: 'The request was rejected as invalid. Reload and try again.',
  api_forbidden: "You don't have permission to do that.",
  api_not_found: 'That item no longer exists.',
  api_conflict: "This can't be done in the current state. Reload and try again.",
  api_gone: 'This item has expired or was removed.',
  api_too_large: 'That file is too large. Try a smaller one.',
  api_unknown: 'Something went wrong. Please try again.'
}

const SANDBOX_CODES = ['SANDBOX_LIMIT', 'SANDBOX_LIMIT_REACHED', 'SANDBOX_UPLOAD_RESTRICTION']

export function apiErrorHint(error: unknown): ApiErrorHint {
  const hint: ApiErrorHint = { status: 0, code: null, prose: null }
  if (error === null || error === undefined) return hint

  if (typeof error === 'string') {
    return applyMachineString(hint, error)
  }

  if (typeof error !== 'object') return hint

  const status = (error as { status?: unknown }).status
  if (typeof status === 'number' && Number.isFinite(status)) hint.status = status

  const details = (error as { details?: unknown }).details
  if (typeof details === 'object' && details !== null) {
    const body = details as { error?: unknown; message?: unknown }
    if (typeof body.error === 'string') applyMachineString(hint, body.error)
    if (typeof body.message === 'string' && body.message.trim()) hint.prose = body.message.trim()
  }

  if (!hint.code && !hint.prose) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) applyMachineString(hint, message)
  }

  return hint
}

function applyMachineString(hint: ApiErrorHint, raw: string): ApiErrorHint {
  const text = raw.trim()
  if (!text) return hint

  const separator = text.indexOf(':')
  const head = (separator >= 0 ? text.slice(0, separator) : text).trim()
  const tail = separator >= 0 ? text.slice(separator + 1).trim() : ''

  if (head === ACCESS_DENIED) {
    hint.code = 'ACCESS_DENIED'
    if (tail) hint.prose = tail
    return hint
  }

  if (CODE_RE.test(head)) {
    hint.code = head
    if (tail) hint.prose = tail
    return hint
  }

  if (CODE_RE.test(text)) {
    hint.code = text
    return hint
  }
  hint.prose = text
  return hint
}

export function apiErrorKey(error: unknown): string | null {
  const hint = apiErrorHint(error)
  const fromCode = hint.code ? API_ERROR_CODE_KEYS[hint.code] : undefined
  if (fromCode) return fromCode

  if (hint.prose) return null

  return API_ERROR_STATUS_KEYS[hint.status] ?? 'api_unknown'
}

export function formatApiError(error: unknown, t?: Translator): string {
  const hint = apiErrorHint(error)
  const key = apiErrorKey(error)

  if (!key)
    return (
      hint.prose ?? API_ERROR_FALLBACKS.api_unknown ?? 'Something went wrong. Please try again.'
    )

  const fallback =
    API_ERROR_FALLBACKS[key] ??
    API_ERROR_FALLBACKS.api_unknown ??
    'Something went wrong. Please try again.'
  return t ? t(key, { defaultValue: fallback }) : fallback
}

export function formatApiErrorOr(error: unknown, t: Translator, fallback: string): string {
  return hasApiErrorDetail(error) ? formatApiError(error, t) : fallback
}

export function formatApiOrLocalError(error: unknown, t?: Translator, fallback?: string): string {
  const hint = apiErrorHint(error)
  const isServerError =
    hint.status >= 400 || (hint.code !== null && API_ERROR_CODE_KEYS[hint.code] !== undefined)
  if (isServerError) return formatApiError(error, t)
  return (
    hint.prose ??
    fallback ??
    API_ERROR_FALLBACKS.api_unknown ??
    'Something went wrong. Please try again.'
  )
}

export function formatApiErrorCode(code: string | null | undefined, t?: Translator): string | null {
  if (!code) return null
  return formatApiError({ status: 0, details: { error: code } }, t)
}

export function hasApiErrorDetail(error: unknown): boolean {
  const hint = apiErrorHint(error)
  if (hint.code && API_ERROR_CODE_KEYS[hint.code]) return true
  return hint.status >= 400 && typeof hint.prose === 'string' && hint.prose.length > 0
}

export function isSandboxLimit(error: unknown): boolean {
  const hint = apiErrorHint(error)
  if (hint.code && SANDBOX_CODES.includes(hint.code)) return true
  const text = typeof error === 'string' ? error : (hint.prose ?? '')
  return SANDBOX_CODES.some((code) => text.includes(code))
}
