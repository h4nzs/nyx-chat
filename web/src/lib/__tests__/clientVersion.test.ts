// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { api, ApiError } from '../api'
import { CLIENT_VERSION_HEADER, CLIENT_VERSION_VALUE, clientVersionHeaders } from '../clientVersion'
import { useClientVersionGateStore } from '../../store/clientVersionGate'
import i18n from '../../i18n'
import enErrors from '../../../public/locales/en/errors.json'
import esErrors from '../../../public/locales/es/errors.json'
import idErrors from '../../../public/locales/id/errors.json'
import ptBrErrors from '../../../public/locales/pt-BR/errors.json'

vi.mock('@utils/fingerprint', () => ({
  getPersistentInstallationId: vi.fn(async () => 'iid-test'),
}))

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))
vi.mock('react-hot-toast', () => ({ default: { error: toastError, success: vi.fn() } }))

const fetchMock = vi.fn()

function okResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response
}

function errorResponse(status: number, body: unknown) {
  return {
    ok: false,
    status,
    statusText: 'Error',
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response
}

beforeAll(() => {
  i18n.addResourceBundle('en', 'errors', enErrors, true, true)
  i18n.language = 'en'
})

beforeEach(() => {
  fetchMock.mockReset()
  toastError.mockReset()
  useClientVersionGateStore.getState().reset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('client version header (R2)', () => {
  it('every request carries x-nyx-client-version = __APP_VERSION__', async () => {
    fetchMock.mockResolvedValue(okResponse({ ok: true }))

    await api('/api/whatever', { timeoutMs: 1000 })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const call = fetchMock.mock.calls[0]
    expect(call).toBeDefined()
    const init = (call?.[1] ?? {}) as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers[CLIENT_VERSION_HEADER]).toBe(CLIENT_VERSION_VALUE)
    expect(headers[CLIENT_VERSION_HEADER]).toBe(__APP_VERSION__)
    expect(headers['x-nyx-installation-id']).toBe('iid-test')
  })

  it('anonymous path sends no cookie, installation ID, or CSRF', async () => {
    fetchMock.mockResolvedValue(okResponse({ ok: true }))

    await api('/api/groups/sync', { method: 'POST', body: '{}', anonymous: true, timeoutMs: 1000 })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const init = (fetchMock.mock.calls[0]?.[1] ?? {}) as RequestInit
    expect(init.credentials).toBe('omit')
    const headers = init.headers as Record<string, string>
    expect(headers['x-nyx-installation-id']).toBeUndefined()
    expect(headers['CSRF-Token']).toBeUndefined()
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers[CLIENT_VERSION_HEADER]).toBe(CLIENT_VERSION_VALUE)
  })

  it('the build version sent is a real version, not an empty string', () => {
    expect(typeof __APP_VERSION__).toBe('string')
    expect(__APP_VERSION__).toMatch(/^\d+\.\d+\.\d+/)
  })
})

describe('426 response → dedicated screen, not a toast (R2)', () => {
  it('CLIENT_TOO_OLD turns on the full-screen view with the minimum version, no toast', async () => {
    fetchMock.mockResolvedValue(
      errorResponse(426, {
        error: 'CLIENT_TOO_OLD',
        message: 'This NYX version is no longer supported',
        minimumVersion: '3.1.0',
        clientVersion: '2.4.0',
      })
    )

    await expect(api('/api/messages', { timeoutMs: 1000 })).rejects.toBeInstanceOf(ApiError)

    expect(toastError).not.toHaveBeenCalled()
    expect(useClientVersionGateStore.getState().rejection).toEqual({
      kind: 'too-old',
      minimumVersion: '3.1.0',
      clientVersion: '2.4.0',
    })
  })

  it('426 on GET /api/csrf-token still turns on the too-old screen', async () => {
    fetchMock.mockResolvedValue(
      errorResponse(426, {
        error: 'CLIENT_TOO_OLD',
        minimumVersion: '3.1.0',
        clientVersion: '2.4.0',
      })
    )

    await expect(api('/api/messages', { method: 'POST', timeoutMs: 1000 })).rejects.toThrow(
      /CSRF_UNAVAILABLE/
    )

    expect(toastError).not.toHaveBeenCalled()
    expect(useClientVersionGateStore.getState().rejection).toEqual({
      kind: 'too-old',
      minimumVersion: '3.1.0',
      clientVersion: '2.4.0',
    })
  })

  it('CLIENT_VERSION_REQUIRED is distinguished from too-old (only mutations are rejected)', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        String(url).includes('/api/csrf-token')
          ? okResponse({ csrfToken: 'csrf-token' })
          : errorResponse(426, { error: 'CLIENT_VERSION_REQUIRED', minimumVersion: '3.2.0' })
      )
    )

    await expect(api('/api/messages', { method: 'POST', timeoutMs: 1000 })).rejects.toMatchObject({
      status: 426,
    })

    expect(useClientVersionGateStore.getState().rejection).toEqual({
      kind: 'version-required',
      minimumVersion: '3.2.0',
      clientVersion: undefined,
    })
  })

  it('426 without a contract code does not turn on the screen', async () => {
    fetchMock.mockResolvedValue(errorResponse(426, { error: 'SOMETHING_ELSE' }))

    await expect(api('/api/messages', { timeoutMs: 1000 })).rejects.toMatchObject({ status: 426 })
    expect(useClientVersionGateStore.getState().rejection).toBeNull()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('too-old beats version-required, cannot be dismissed, and the latest minimum is used', () => {
    const store = useClientVersionGateStore.getState()
    store.report('version-required', { minimumVersion: '3.2.0' })
    store.report('too-old', { minimumVersion: '3.1.0', clientVersion: '2.0.0' })

    store.report('version-required', { minimumVersion: '3.3.0' })
    expect(useClientVersionGateStore.getState().rejection).toMatchObject({
      kind: 'too-old',
      clientVersion: '2.0.0',
    })

    store.dismiss()
    expect(useClientVersionGateStore.getState().dismissed).toBe(false)
  })

  it('version-required can be dismissed, and a repeat of the same kind does not open it again', () => {
    const store = useClientVersionGateStore.getState()
    store.report('version-required', { minimumVersion: '3.2.0' })
    store.dismiss()
    expect(useClientVersionGateStore.getState().dismissed).toBe(true)

    store.report('version-required', { minimumVersion: '3.2.0' })
    expect(useClientVersionGateStore.getState().dismissed).toBe(true)

    store.report('too-old', { minimumVersion: '3.4.0' })
    expect(useClientVersionGateStore.getState().rejection).toMatchObject({ minimumVersion: '3.4.0' })
    expect(useClientVersionGateStore.getState().dismissed).toBe(false)
  })
})

describe('single source of truth for the version header (R2)', () => {
  it('the helper returns the same header that api() uses', () => {
    expect(clientVersionHeaders()).toEqual({ [CLIENT_VERSION_HEADER]: CLIENT_VERSION_VALUE })
    expect(CLIENT_VERSION_VALUE).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('NO REST path outside lib/api.ts forgets to send the version header', () => {
    const root = path.resolve(__dirname, '..', '..')
    const offenders: string[] = []

    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry)
        if (statSync(full).isDirectory()) {
          if (entry === '__tests__' || entry === 'node_modules') continue
          walk(full)
          continue
        }
        if (!/\.(ts|tsx)$/.test(entry)) continue
        if (full.endsWith(path.join('lib', 'api.ts'))) continue

        const source = readFileSync(full, 'utf8')
        const fetchCall = /fetch\(\s*[`'"][^`'"]*\/api\//g
        let match: RegExpExecArray | null
        while ((match = fetchCall.exec(source)) !== null) {
          const start = Math.max(
            source.lastIndexOf('async', match.index),
            source.lastIndexOf('function', match.index),
            source.lastIndexOf('=>', match.index),
            source.lastIndexOf('});', match.index) + 3
          )
          const callSite = source.slice(start, match.index + 400)
          if (!callSite.includes('clientVersionHeaders')) {
            const line = source.slice(0, match.index).split('\n').length
            offenders.push(`${path.relative(root, full)}:${line}`)
          }
        }
      }
    }
    walk(root)

    expect(offenders).toEqual([])
  })
})

describe('client version screen i18n keys exist in all four languages (R2)', () => {
  const REQUIRED_KEYS = [
    'client_too_old',
    'client_version_too_old_title',
    'client_version_too_old_body',
    'client_version_required_title',
    'client_version_required_body',
    'client_version_current',
    'client_version_minimum',
    'client_version_unknown_minimum',
    'client_version_reload',
    'client_version_continue',
    'client_version_pwa_hint',
  ] as const

  it.each([
    ['en', enErrors],
    ['es', esErrors],
    ['id', idErrors],
    ['pt-BR', ptBrErrors],
  ])('%s', (_lang, bundle) => {
    const strings = bundle as Record<string, string>
    for (const key of REQUIRED_KEYS) {
      expect(typeof strings[key]).toBe('string')
      expect(strings[key]?.length ?? 0).toBeGreaterThan(0)
    }

    expect(strings.client_too_old).toContain('{{minimum}}')
    for (const key of ['client_version_too_old_body', 'client_version_required_body'] as const) {
      expect(strings[key]).toContain('{{minimum}}')
      expect(strings[key]).toContain('{{version}}')
    }
  })
})
