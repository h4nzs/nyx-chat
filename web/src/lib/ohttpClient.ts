// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  OHTTP_DEFAULT_ALLOWLIST,
  OHTTP_KEM_XWING,
  OHTTP_XWING_ACCEPT,
  decodeOhttpKeyConfigCollection,
  isOhttpTargetAllowed,
  type OhttpAllowRule
} from '@nyx/shared'
import { authFetch, getClientInstallationId, getCsrfToken } from '@lib/api'
import { CLIENT_VERSION_HEADER, CLIENT_VERSION_VALUE, clientVersionHeaders } from './clientVersion'
import { evaluateOhttpConfigPin, OHTTP_CONFIG_PIN_KEY, OHTTP_HYBRID_PIN_KEY } from './ohttpPin'
import { isClientFlagEnabled } from './clientFlags'

export interface OhttpHttpResult {
  status: number
  headers: [string, string][]
  body: Uint8Array
}

export interface OhttpKeyMaterial {
  configB64: string
  keyId: number
}

export interface OhttpConfigOptions {
  url?: string
  pinKey?: string
  hybridPinKey?: string
  cacheKey?: string
}

interface WorkerSuccess {
  id: number
  ok: true
  status: number
  headers: [string, string][]
  bodyB64: string
}

interface WorkerFailure {
  id: number
  ok: false
  error: string
}

interface OhttpTokenResponse {
  token: string
  expiresInSeconds: number
}

const TOKEN_REFRESH_SKEW_MS = 20_000

export function ohttpEnabled(): boolean {
  return isClientFlagEnabled(import.meta.env.VITE_OHTTP_ENABLED)
}

function relayUrl(): string {
  const configured = import.meta.env.VITE_OHTTP_RELAY_URL
  if (typeof configured === 'string' && configured.length > 0) return configured
  return `${window.location.origin}/api/ohttp/relay`
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

const cachedConfigs = new Map<string, OhttpKeyMaterial>()

export async function loadOhttpConfig(options: OhttpConfigOptions = {}): Promise<OhttpKeyMaterial> {
  const cacheKey = options.cacheKey ?? 'default'
  const cached = cachedConfigs.get(cacheKey)
  if (cached) return cached
  const response = await fetch(options.url ?? '/api/ohttp/config', {
    credentials: 'include',
    headers: {
      ...clientVersionHeaders(),
      accept: OHTTP_XWING_ACCEPT
    }
  })
  if (!response.ok) throw new Error(`OHTTP config: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const configs = decodeOhttpKeyConfigCollection(bytes)
  const hybrid = configs.some((config) => config.kemId === OHTTP_KEM_XWING)
  const hybridPinKey = options.hybridPinKey ?? OHTTP_HYBRID_PIN_KEY
  if (!hybrid && localStorage.getItem(hybridPinKey)) {
    throw new Error('OHTTP_HYBRID_REMOVED')
  }
  const pinKey = hybrid ? hybridPinKey : (options.pinKey ?? OHTTP_CONFIG_PIN_KEY)
  const decision = await evaluateOhttpConfigPin(configs, localStorage.getItem(pinKey))
  if (decision.changed) localStorage.setItem(pinKey, decision.pinJson)
  const material = { configB64: bytesToBase64(bytes), keyId: decision.keyId }
  cachedConfigs.set(cacheKey, material)
  return material
}

export async function ohttpServerAvailable(): Promise<boolean> {
  if (!ohttpEnabled()) return false
  await loadOhttpConfig()
  return true
}

let cachedToken: { token: string; expiresAt: number } | null = null

export async function getOhttpToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt - TOKEN_REFRESH_SKEW_MS > Date.now()) {
    return cachedToken.token
  }
  const issued = await authFetch<OhttpTokenResponse>('/api/auth/ohttp-token', { method: 'POST' })
  if (!issued?.token || typeof issued.expiresInSeconds !== 'number') {
    throw new Error('OHTTP_TOKEN_INVALID')
  }
  cachedToken = {
    token: issued.token,
    expiresAt: Date.now() + issued.expiresInSeconds * 1000
  }
  return cachedToken.token
}

let worker: Worker | null = null
let nextId = 1
const pending = new Map<
  number,
  { resolve: (value: OhttpHttpResult) => void; reject: (error: Error) => void }
>()

function noteOhttpRoundTrip(): void {
  void import('./privacyEvidence')
    .then(({ recordPrivacyRoundTrip }) => recordPrivacyRoundTrip('ohttp'))
    .catch(() => {})
}

function ensureWorker(): Worker {
  if (worker) return worker
  worker = new Worker(new URL('../workers/ohttp.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (event: MessageEvent<WorkerSuccess | WorkerFailure>) => {
    const message = event.data
    const slot = pending.get(message.id)
    if (!slot) return
    pending.delete(message.id)
    if (message.ok) {
      noteOhttpRoundTrip()
      slot.resolve({
        status: message.status,
        headers: message.headers,
        body: base64ToBytes(message.bodyB64)
      })
    } else {
      slot.reject(new Error(message.error))
    }
  }
  worker.onerror = (event) => {
    const error = new Error(event.message || 'OHTTP worker error')
    for (const slot of pending.values()) slot.reject(error)
    pending.clear()
    worker = null
  }
  return worker
}

function ohttpTokenMode(): 'on' | 'off' {
  return import.meta.env.VITE_OHTTP_TOKEN_MODE === 'off' ? 'off' : 'on'
}

export async function ohttpFetch(
  input: string,
  init: {
    method?: string
    headers?: [string, string][]
    body?: Uint8Array
    withToken?: boolean
    relayUrl?: string
    allowlist?: readonly OhttpAllowRule[]
    config?: OhttpConfigOptions
  } = {}
): Promise<OhttpHttpResult> {
  if (!ohttpEnabled()) throw new Error('OHTTP_DISABLED')
  const url = new URL(input, window.location.origin)
  const method = (init.method ?? 'GET').toUpperCase()
  if (url.origin !== window.location.origin) throw new Error('OHTTP_CROSS_ORIGIN')
  if (!isOhttpTargetAllowed(method, url.pathname, init.allowlist ?? OHTTP_DEFAULT_ALLOWLIST)) {
    throw new Error('OHTTP_TARGET_NOT_ALLOWED')
  }

  const tokenMode = ohttpTokenMode()
  const headers: [string, string][] = [...(init.headers ?? [])]
  let csrfToken: string | undefined
  let installationId: string | undefined

  if (tokenMode === 'off') {
    for (let i = headers.length - 1; i >= 0; i -= 1) {
      const header = headers[i]
      if (header && header[0].toLowerCase() === 'authorization') headers.splice(i, 1)
    }
    ;[csrfToken, installationId] = await Promise.all([getCsrfToken(), getClientInstallationId()])
  } else if (
    init.withToken !== false &&
    !headers.some(([name]) => name.toLowerCase() === 'authorization')
  ) {
    headers.push(['authorization', `Bearer ${await getOhttpToken()}`])
  }
  // The gateway forwards inner requests into the API, which enforces the version gate.
  if (!headers.some(([name]) => name.toLowerCase() === CLIENT_VERSION_HEADER)) {
    headers.push([CLIENT_VERSION_HEADER, CLIENT_VERSION_VALUE])
  }

  const config = await loadOhttpConfig(init.config)
  const id = nextId++
  const request = {
    id,
    configB64: config.configB64,
    keyId: config.keyId,
    relayUrl: init.relayUrl ?? relayUrl(),
    method,
    url: url.toString(),
    headers,
    bodyB64: init.body ? bytesToBase64(init.body) : undefined,
    csrfToken,
    installationId,
    credentials: tokenMode === 'off' ? ('include' as const) : ('omit' as const)
  }

  return new Promise<OhttpHttpResult>((resolve, reject) => {
    pending.set(id, { resolve, reject })
    ensureWorker().postMessage(request)
  })
}

export async function ohttpJson<T>(input: string): Promise<T> {
  const result = await ohttpFetch(input)
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`OHTTP_HTTP_${result.status}`)
  }
  return JSON.parse(new TextDecoder().decode(result.body)) as T
}

function resetOhttpClient(errorMessage: string): void {
  cachedConfigs.clear()
  cachedToken = null
  worker?.terminate()
  worker = null
  const error = new Error(errorMessage)
  for (const slot of pending.values()) slot.reject(error)
  pending.clear()
  nextId = 1
}

export function resetOhttpClientSession(): void {
  resetOhttpClient('OHTTP session ended')
}

export function _resetOhttpClientForTests(): void {
  resetOhttpClient('OHTTP client reset')
}
