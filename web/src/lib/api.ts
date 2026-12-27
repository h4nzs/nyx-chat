// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import toast from 'react-hot-toast'
import { CLIENT_VERSION_HEADER, CLIENT_VERSION_VALUE } from './clientVersion'
import { reportClientVersionRejection } from '@store/clientVersionGate'
import { apiErrorTranslator, formatApiError } from './apiErrorText'
import i18next from 'i18next'
import { parseRetryAfter } from './retryAfter'
import { createLogger } from './logger'

const logger = createLogger('lib/api')

function apiErrorToastText(error: unknown): string {
  return formatApiError(
    error,
    apiErrorTranslator((key, opts) => i18next.t(key, opts as Record<string, unknown> | undefined))
  )
}

const envUrl = import.meta.env.VITE_API_URL || ''

const API_URL = envUrl.replace(/\/api\/?$/, '').replace(/\/$/, '')

export function getApiBaseUrl(): string {
  return API_URL
}

let csrfTokenCache: string | null = null

let csrfTokenPromise: Promise<string> | null = null

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const CSRF_TIMEOUT_MS = 10_000

export interface ApiRequestOptions extends RequestInit {
  timeoutMs?: number
  anonymous?: boolean
}

function combineWithTimeout(
  timeoutMs: number,
  external: AbortSignal | null | undefined
): { signal: AbortSignal | undefined; cancel: () => void } {
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort(external?.reason)
  if (external) {
    if (external.aborted) onExternalAbort()
    else external.addEventListener('abort', onExternalAbort, { once: true })
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  if (timeoutMs > 0) {
    timer = setTimeout(
      () =>
        controller.abort(new DOMException(`Request timeout after ${timeoutMs}ms`, 'TimeoutError')),
      timeoutMs
    )
  }
  return {
    signal: controller.signal,
    cancel: () => {
      if (timer) clearTimeout(timer)
      if (external) external.removeEventListener('abort', onExternalAbort)
    }
  }
}

let onAuthFailure: (() => Promise<void>) | null = null

let clientInstallationIdPromise: Promise<string> | null = null

export function getClientInstallationId(): Promise<string> {
  if (!clientInstallationIdPromise) {
    clientInstallationIdPromise = import('@utils/fingerprint')
      .then((m) => m.getPersistentInstallationId())
      .catch(() => {
        let iid = sessionStorage.getItem('nyx_installation_id')
        if (!iid) {
          iid = crypto.randomUUID()
          sessionStorage.setItem('nyx_installation_id', iid)
        }
        return iid
      })
  }
  return clientInstallationIdPromise
}

export function setAuthFailureHandler(handler: () => Promise<void>) {
  onAuthFailure = handler
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
    public retryAfterMs?: number
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export async function getCsrfToken(): Promise<string> {
  if (csrfTokenCache) return csrfTokenCache
  if (csrfTokenPromise) return csrfTokenPromise

  csrfTokenPromise = (async () => {
    const { signal, cancel } = combineWithTimeout(CSRF_TIMEOUT_MS, null)

    try {
      const res = await fetch(`${API_URL}/api/csrf-token`, {
        credentials: 'include',
        headers: { 'x-nyx-installation-id': await getClientInstallationId() },
        signal
      })
      if (!res.ok) {
        if (res.status === 426) {
          try {
            reportClientVersionRejection(await res.json())
          } catch {}
        }
        throw new Error(`Failed to fetch CSRF token: ${res.status}`)
      }

      const data = await res.json()
      csrfTokenCache = data.csrfToken
      return csrfTokenCache!
    } catch (error) {
      logger.error('Error fetching CSRF token:', error)
      return ''
    } finally {
      cancel()
    }
  })()

  try {
    return await csrfTokenPromise
  } finally {
    csrfTokenPromise = null
  }
}

export async function api<T = unknown>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const { anonymous = false, ...requestOptions } = options
  const userHeaders = (requestOptions.headers as Record<string, string> | undefined) || {}
  const hasInstallationId = Object.keys(userHeaders).some(
    (k) => k.toLowerCase() === 'x-nyx-installation-id'
  )
  const headers: Record<string, string> = {
    ...(anonymous || hasInstallationId
      ? {}
      : { 'x-nyx-installation-id': await getClientInstallationId() }),
    [CLIENT_VERSION_HEADER]: CLIENT_VERSION_VALUE,
    ...userHeaders
  }

  if (options.method && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(options.method.toUpperCase())) {
    if (!(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json'
    }
    if (!anonymous) {
      let token = await getCsrfToken().catch(() => '')
      if (!token) token = await getCsrfToken().catch(() => '')
      if (!token) {
        throw Object.assign(
          new Error('CSRF_UNAVAILABLE: CSRF token cannot be fetched; request not sent'),
          { status: 0 }
        )
      }
      headers['CSRF-Token'] = token
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const { signal: combinedSignal, cancel } = combineWithTimeout(timeoutMs, options.signal)

  try {
    const res = await fetch(API_URL + path, {
      cache: 'no-store',
      ...requestOptions,
      credentials: anonymous ? 'omit' : 'include',
      headers,
      signal: combinedSignal
    })

    if (!res.ok) {
      const text = await res.text()

      if (res.status === 403 && text.toLowerCase().includes('csrf')) {
        csrfTokenCache = null
      }

      let details
      let errorMessage = res.statusText
      try {
        details = JSON.parse(text)
        if (details.error) errorMessage = details.error
        if (details.message) errorMessage = details.message
      } catch {
        errorMessage = text || `Request failed with status ${res.status}`
        details = { raw: text }
      }

      if (res.status === 426) {
        reportClientVersionRejection(details)
      }

      if (res.status === 429) {
        toast.error(apiErrorToastText({ status: res.status, details }), {
          id: 'rate-limit-error',
          duration: 5000,
          icon: '⏳',
          style: {
            background: '#fee2e2',
            color: '#b91c1c',
            fontWeight: '600'
          }
        })
      }

      const retryAfterMs = parseRetryAfter(res.headers?.get('Retry-After') ?? null)
      throw new ApiError(res.status, errorMessage, details, retryAfterMs)
    }

    if (res.status === 204) {
      return {} as T
    }

    return await res.json()
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new ApiError(0, `Request timeout after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    cancel()
  }
}

export async function authFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  try {
    return await api<T>(url, options)
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      const { useAuthStore, getLastRefreshFailureKind } = await import('@store/auth')
      const user = useAuthStore.getState().user

      if (user?.role === 'GUEST' || user?.id.startsWith('guest_')) {
        throw err
      }

      try {
        const success = await useAuthStore.getState().silentRefresh()

        if (success) {
          return await api<T>(url, options)
        } else {
          if (getLastRefreshFailureKind() !== 'transient') {
            if (onAuthFailure) await onAuthFailure()
          } else {
            logger.warn('[Auth] Transient refresh failure — session kept.')
          }
        }
      } catch (refreshErr) {
        logger.error('Token refresh failed:', refreshErr)
        if (getLastRefreshFailureKind() !== 'transient') {
          if (onAuthFailure) await onAuthFailure()
        }
      }
    }
    throw err
  }
}

export function handleApiError(e: unknown): string {
  return formatApiError(e)
}
