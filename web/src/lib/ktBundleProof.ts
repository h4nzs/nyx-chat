// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { api } from './api'
import { clientVersionHeaders } from './clientVersion'
import { ohttpFetch, ohttpServerAvailable } from './ohttpClient'
import {
  hexToBytes,
  ktSearchKeyHex,
  loadKtStates,
  planKtMonitor,
  runKtMonitorOnce,
  saveKtState,
  type KtMonitorOutcome,
  type KtStateUpdate,
  type KtStoredState
} from './ktMonitoring'
import { getLocalAnchor, storeAnchor, type KtHeadAnchor } from './ktGossip'
import {
  ktConfigPinMatches,
  resolveKtConfigPin,
  parseKtConfigPin,
  saveKtConfigPin,
  type KtConfigPin
} from './ktConfigPin'
import { parseKtValueBytes } from '@nyx/shared'
import {
  KT_MODE_CONTACT_MONITORING,
  KtVerificationError,
  type KeyTransparencyVerifier,
  type KtConfig,
  type KtVerifySearchResult
} from './keyTransparencyV2'
import { createLogger } from './logger'

const logger = createLogger('lib/ktBundleProof')

export const KT_SEARCH_PREFIX = 0x75
export const KT_UNAVAILABLE_BACKOFF_MS = 5 * 60 * 1000
export const KT_CONFIRMATION_TTL_MS = 24 * 60 * 60 * 1000

export type KtVerdictStatus =
  | 'confirmed'
  | 'mismatch'
  | 'unverifiable'
  | 'unavailable'
  | 'unknown-subject'

export interface KtVerdict {
  status: KtVerdictStatus
  reason?: string
  keyVersion?: number
  logPqIdentityKey?: string
  logSigningKeyV2?: string
}

export interface KtRemoteConfig {
  mode: number
  signatureKey: string
  auditorKeys?: string[]
  valueFormat?: string
  abiVersion?: number
}

type KtVerifier = KeyTransparencyVerifier

type ResolvedKtConfig = { config: KtConfig; pin: KtConfigPin; pinChanged: boolean }

export interface KtProof {
  fullTreeHead: Uint8Array
  condensed: Uint8Array
}

export interface KtProofQuery {
  searchKey: Uint8Array
  last?: number
  distinguished?: number
}

export interface KtBundleCheckInput {
  userId: string
  username?: string | null
  usernameHash?: string | null
  pqIdentityKey: string
  signingKeyV2?: string | null
  now?: Date | number
}

export interface KtBundleDeps {
  hashUsername?: (username: string) => Promise<string>
  fetchConfig?: () => Promise<KtRemoteConfig>
  fetchHead?: () => Promise<KtHeadAnchor>
  fetchProof?: (query: KtProofQuery) => Promise<KtProof>
  fetchAnchor?: (query: { last?: number; distinguished?: number }) => Promise<KtProof>
  verifier?: KtVerifier
  loadStates?: () => Promise<KtStoredState[]>
  saveState?: (update: KtStateUpdate) => Promise<void>
  log?: (event: string, detail: Record<string, unknown>) => void
}

export interface ParsedKtValue {
  version: number
  keyVersion: number
  pqIdentityKey: Uint8Array
  signingKeyV2: Uint8Array
  updatedAtDay: number
}

const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/

export function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  const out = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index)
  return out
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

export function ktSearchKeyFromUsernameHash(usernameHashB64Url: string): Uint8Array {
  if (!BASE64URL_32.test(usernameHashB64Url)) {
    throw new Error('kt: usernameHash must be base64url of 32 bytes')
  }
  const hash = base64UrlToBytes(usernameHashB64Url)
  const searchKey = new Uint8Array(1 + hash.length)
  searchKey[0] = KT_SEARCH_PREFIX
  searchKey.set(hash, 1)
  return searchKey
}

export function parseKtValue(value: Uint8Array): ParsedKtValue {
  return parseKtValueBytes(value)
}

export function treeSizeFromFullTreeHead(fullTreeHead: Uint8Array): number {
  let index = 0
  const varint = (): number => {
    let value = 0
    let shift = 0
    while (index < fullTreeHead.length) {
      const byte = fullTreeHead[index++]!
      value |= (byte & 0x7f) << shift
      if ((byte & 0x80) === 0) return value >>> 0
      shift += 7
    }
    throw new Error('kt: truncated varint in FullTreeHead')
  }

  while (index < fullTreeHead.length) {
    const key = varint()
    const wire = key & 0x07
    if (wire === 2) {
      const length = varint()
      if (key >> 3 === 1) {
        const sub = fullTreeHead.subarray(index, index + length)
        if (sub[0]! >> 3 !== 1 || (sub[0]! & 0x07) !== 0) {
          throw new Error('kt: tree head does not start with tree_size')
        }
        let subIndex = 1
        let size = 0
        let shift = 0
        while (subIndex < sub.length) {
          const byte = sub[subIndex++]!
          size |= (byte & 0x7f) << shift
          if ((byte & 0x80) === 0) return size >>> 0
          shift += 7
        }
        throw new Error('kt: tree_size truncated')
      }
      index += length
    } else if (wire === 0) {
      varint()
    } else if (wire === 5) {
      index += 4
    } else if (wire === 1) {
      index += 8
    } else {
      throw new Error(`kt: wire-type ${wire} is not supported`)
    }
  }
  throw new Error('kt: FullTreeHead without tree_head')
}

let verifierPromise: Promise<KtVerifier> | undefined
let cachedConfig: ResolvedKtConfig | null = null
let lastUnavailableAt = 0

export function resetKtBundleProofCaches(): void {
  verifierPromise = undefined
  cachedConfig = null
  lastUnavailableAt = 0
}

async function loadKtVerifier(): Promise<KtVerifier> {
  if (verifierPromise) {
    try {
      return await verifierPromise
    } catch (error) {
      verifierPromise = undefined
      throw error
    }
  }

  verifierPromise = (async (): Promise<KtVerifier> => {
    const [{ instantiateKeyTransparencyVerifier: instantiate }, wasmModule] = await Promise.all([
      import('./keyTransparencyV2'),
      import('../../../packages/keytrans-wasm-v2/dist/keytrans-v2.wasm?url')
    ])
    const url = (wasmModule as { default: string }).default
    const response = await fetch(url)
    if (!response.ok)
      throw new Error(`kt: failed to download the v2 verifier module (${response.status})`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    return instantiate(bytes as Uint8Array<ArrayBuffer>)
  })()

  try {
    return await verifierPromise
  } catch (error) {
    verifierPromise = undefined
    throw error
  }
}

const hexToBytesLocal = (value: string): Uint8Array => {
  if (value.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(value)) {
    throw new Error('kt: log public key is not hex')
  }
  return hexToBytes(value.toLowerCase())
}

async function defaultFetchConfig(): Promise<KtRemoteConfig> {
  return await api<KtRemoteConfig>('/api/keys/kt/config')
}

async function fetchKtProofAnonymously(
  body: string
): Promise<{ fullTreeHead: string; condensed: string }> {
  const response = await fetch('/api/keys/kt/search', {
    method: 'POST',
    credentials: 'omit',
    headers: { 'content-type': 'application/json', ...clientVersionHeaders() },
    body
  })
  if (!response.ok) {
    throw new Error(`kt: search dijawab HTTP ${response.status}`)
  }
  return (await response.json()) as { fullTreeHead: string; condensed: string }
}

async function defaultFetchProof(query: KtProofQuery): Promise<KtProof> {
  const body = JSON.stringify({
    hash: bytesToBase64Url(query.searchKey.subarray(1)),
    ...(query.last !== undefined ? { last: String(query.last) } : {}),
    ...(query.distinguished !== undefined ? { distinguished: String(query.distinguished) } : {})
  })
  type ProofResponse = { fullTreeHead: string; condensed: string }
  let response: ProofResponse | undefined

  if (await ohttpServerAvailable()) {
    let result: Awaited<ReturnType<typeof ohttpFetch>> | undefined
    try {
      result = await ohttpFetch('/api/keys/kt/search', {
        method: 'POST',
        headers: [['content-type', 'application/json']],
        body: new TextEncoder().encode(body),
        withToken: false
      })
    } catch (error) {
      defaultLog('kt.ohttp-degraded', {
        reason: error instanceof Error ? error.message : String(error),
        action: 'no-fallback'
      })
      throw error
    }

    if (result) {
      if (result.status >= 200 && result.status < 300) {
        response = JSON.parse(new TextDecoder().decode(result.body)) as ProofResponse
      } else if (result.status >= 500) {
        defaultLog('kt.ohttp-degraded', { status: result.status, action: 'no-fallback' })
        throw new Error(`kt: search answered HTTP ${result.status} over OHTTP`)
      } else {
        defaultLog('kt.ohttp-degraded', { status: result.status, action: 'no-fallback' })
        throw new Error(`kt: search answered HTTP ${result.status} over OHTTP`)
      }
    }
  }

  response ??= await fetchKtProofAnonymously(body)
  return {
    fullTreeHead: base64UrlToBytes(response.fullTreeHead),
    condensed: base64UrlToBytes(response.condensed)
  }
}

async function defaultFetchHead(): Promise<KtHeadAnchor> {
  const head = await api<{ treeSize: number; timestamp: number; root: string }>('/api/keys/kt/head')
  const anchor = parseHeadAnchorArg(head)
  if (!anchor) throw new Error('kt: invalid service head')
  return anchor
}

function parseHeadAnchorArg(value: unknown): KtHeadAnchor | undefined {
  const head = value as { treeSize?: unknown; root?: unknown } | null
  if (!head || typeof head.treeSize !== 'number' || typeof head.root !== 'string') return undefined
  return /^[0-9a-f]{64}$/.test(head.root) && Number.isInteger(head.treeSize) && head.treeSize > 0
    ? { root: head.root, treeSize: head.treeSize }
    : undefined
}

export async function refreshKtAnchor(
  fetchHead: () => Promise<KtHeadAnchor> = defaultFetchHead
): Promise<KtHeadAnchor | null> {
  try {
    const head = await fetchHead()
    const anchor = parseHeadAnchorArg(head)
    if (!anchor) return null
    await storeAnchor(anchor)
    return anchor
  } catch (error) {
    defaultLog('kt.head-unavailable', { reason: (error as Error).message })
    return null
  }
}

async function defaultFetchAnchor(query: {
  last?: number
  distinguished?: number
}): Promise<KtProof> {
  const params = new URLSearchParams()
  if (query.last !== undefined) params.set('last', String(query.last))
  if (query.distinguished !== undefined) params.set('distinguished', String(query.distinguished))
  const suffix = params.size > 0 ? `?${params.toString()}` : ''
  const response = await api<{ fullTreeHead: string; condensed: string }>(
    `/api/keys/kt/distinguished${suffix}`
  )
  return {
    fullTreeHead: base64UrlToBytes(response.fullTreeHead),
    condensed: base64UrlToBytes(response.condensed)
  }
}

class KtConfigPinMismatchError extends KtVerificationError {}

function assertV2Config(remote: KtRemoteConfig, pinnedToV2: boolean): void {
  if (remote.abiVersion !== 2) {
    const reason = `kt: read service is not a v2 log (abiVersion=${String(remote.abiVersion)}) — KT v1 is retired`
    if (pinnedToV2) throw new KtConfigPinMismatchError(reason)
    throw new Error(reason)
  }
  if (remote.valueFormat !== 'nyx-kt-value-v2') {
    const reason = 'kt: log value format does not match ABI 2'
    if (pinnedToV2) throw new KtConfigPinMismatchError(reason)
    throw new Error(reason)
  }
}

async function resolveConfig(
  fetchConfig: () => Promise<KtRemoteConfig>
): Promise<ResolvedKtConfig> {
  if (cachedConfig) return cachedConfig
  const remote = await fetchConfig()
  if (typeof remote.mode !== 'number' || !Number.isInteger(remote.mode) || !remote.signatureKey) {
    throw new Error('kt: log config is incomplete')
  }

  const pinState = await resolveKtConfigPin()
  if (pinState.status !== 'pin' && pinState.status !== 'empty') {
    throw new Error(`kt: config pin cannot be read (${pinState.status}) — verification deferred`)
  }
  const pin = pinState.status === 'pin' ? pinState.pin : undefined
  assertV2Config(remote, pin?.abiVersion === 2)

  const observed = parseKtConfigPin({
    abiVersion: 2,
    mode: remote.mode,
    signatureKey: remote.signatureKey,
    auditorKeys: remote.auditorKeys ?? []
  })
  if (!observed) throw new Error('kt: log config is invalid')

  let pinChanged = false
  if (!pin || !ktConfigPinMatches(pin, observed)) {
    if (pin) {
      throw new KtConfigPinMismatchError(
        'kt: log config changed from the pin (the server may have swapped the verification key)'
      )
    }
    pinChanged = true
  }

  const signatureKey = hexToBytesLocal(observed.signatureKey)
  const auditorKeys = observed.auditorKeys.map(hexToBytesLocal)
  cachedConfig = {
    config: {
      mode: observed.mode as KtConfig['mode'],
      signatureKey,
      auditorKeys
    },
    pin: observed,
    pinChanged
  }
  return cachedConfig
}

async function commitKtConfigPin(resolved: ResolvedKtConfig): Promise<void> {
  if (!resolved.pinChanged) return
  resolved.pinChanged = false
  await saveKtConfigPin(resolved.pin)
}

interface SearchVerificationInput {
  searchKey: Uint8Array
  condensedResponse: Uint8Array
  fullTreeHead: Uint8Array
  context?: {
    lastTreeHead?: Uint8Array
    lastDistinguishedTreeHead?: Uint8Array
    monitoringData?: Uint8Array
  }
  now?: number
}

function verifySearchWith(
  resolved: ResolvedKtConfig,
  verifier: KtVerifier,
  input: SearchVerificationInput
): KtVerifySearchResult {
  return verifier.verifySearch({ ...input, config: resolved.config })
}

const defaultLog = (event: string, detail: Record<string, unknown>) => {
  try {
    logger.warn(`[KT] ${event}`, detail)
  } catch {}
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let index = 0; index < a.length; index++) diff |= a[index]! ^ b[index]!
  return diff === 0
}

export async function checkBundleAgainstKeyTransparency(
  input: KtBundleCheckInput,
  deps: KtBundleDeps = {}
): Promise<KtVerdict> {
  const log = deps.log ?? defaultLog
  const username = input.username?.trim()
  const providedHash =
    typeof input.usernameHash === 'string' && /^[A-Za-z0-9_-]{43}$/.test(input.usernameHash)
      ? input.usernameHash
      : undefined
  if (!username && !providedHash) {
    return { status: 'unknown-subject', reason: 'peer username is not known yet' }
  }

  const now =
    input.now === undefined
      ? Date.now()
      : typeof input.now === 'number'
        ? input.now
        : input.now.getTime()
  if (now - lastUnavailableAt < KT_UNAVAILABLE_BACKOFF_MS) {
    return { status: 'unavailable', reason: 'backoff after a previous failure' }
  }

  try {
    const hashUsername = deps.hashUsername ?? (await import('./crypto-worker-proxy')).hashUsername
    const usernameHash = providedHash ?? (await hashUsername(username!.toLowerCase()))
    const searchKey = ktSearchKeyFromUsernameHash(usernameHash)

    const loadStates = deps.loadStates ?? loadKtStates
    const states = await loadStates()
    const wanted = ktSearchKeyHex(searchKey)
    const state = states.find((candidate) => ktSearchKeyHex(candidate.searchKey) === wanted)

    const fetchConfig = deps.fetchConfig ?? defaultFetchConfig
    const fetchProof = deps.fetchProof ?? defaultFetchProof
    const fetchAnchor = deps.fetchAnchor ?? defaultFetchAnchor
    const saveState = deps.saveState ?? saveKtState
    const resolved = await resolveConfig(fetchConfig)
    const verifier = deps.verifier ?? (await loadKtVerifier())

    const proof = await fetchProof({ searchKey, last: state?.treeSize })
    const result = verifySearchWith(resolved, verifier, {
      searchKey,
      condensedResponse: proof.condensed,
      fullTreeHead: proof.fullTreeHead,
      context: state
        ? {
            lastTreeHead: state.treeHead,
            lastDistinguishedTreeHead: state.distinguishedTreeHead,
            monitoringData: state.monitoringData
          }
        : undefined,
      now
    })

    await commitKtConfigPin(resolved)

    const parsed = parseKtValue(result.value)
    const treeSize = treeSizeFromFullTreeHead(proof.fullTreeHead)

    let anchor = state?.distinguishedTreeHead
    if (!anchor) {
      try {
        const anchorProof = await fetchAnchor({})
        anchor = verifySearchWith(resolved, verifier, {
          searchKey: new TextEncoder().encode('distinguished'),
          condensedResponse: anchorProof.condensed,
          fullTreeHead: anchorProof.fullTreeHead,
          now
        }).treeHead
      } catch (error) {
        log('kt.anchor-unavailable', { reason: (error as Error).message })
      }
    }

    await saveState({
      searchKey,
      treeHead: result.treeHead,
      monitoringData: result.monitoringData,
      distinguishedTreeHead: anchor,
      keyVersion: parsed.keyVersion,
      treeSize
    })

    if (!getLocalAnchor()) await refreshKtAnchor(deps.fetchHead)

    let servedPq: Uint8Array
    try {
      servedPq = base64UrlToBytes(input.pqIdentityKey)
    } catch {
      return { status: 'unavailable', reason: 'bundle pqIdentityKey is not base64url' }
    }

    if (!bytesEqual(parsed.pqIdentityKey, servedPq)) {
      log('kt.pq-key-mismatch', {
        userId: input.userId,
        logPqIdentityKey: bytesToHex(parsed.pqIdentityKey),
        keyVersion: parsed.keyVersion
      })
      return {
        status: 'mismatch',
        keyVersion: parsed.keyVersion,
        logPqIdentityKey: bytesToHex(parsed.pqIdentityKey)
      }
    }

    if (input.signingKeyV2) {
      let servedV2: Uint8Array
      try {
        servedV2 = base64UrlToBytes(input.signingKeyV2)
      } catch {
        return { status: 'unavailable', reason: 'bundle signingKeyV2 is not base64url' }
      }
      if (!bytesEqual(parsed.signingKeyV2, servedV2)) {
        log('kt.signing-key-v2-mismatch', {
          userId: input.userId,
          logSigningKeyV2: bytesToHex(parsed.signingKeyV2),
          keyVersion: parsed.keyVersion
        })
        return {
          status: 'mismatch',
          keyVersion: parsed.keyVersion,
          logPqIdentityKey: bytesToHex(parsed.pqIdentityKey),
          logSigningKeyV2: bytesToHex(parsed.signingKeyV2)
        }
      }
    }

    return { status: 'confirmed', keyVersion: parsed.keyVersion }
  } catch (error) {
    if (
      error instanceof KtVerificationError ||
      (error instanceof Error && error.name === 'KtVerificationError')
    ) {
      log('kt.proof-rejected', { userId: input.userId, reason: error.message })
      return { status: 'unverifiable', reason: error.message }
    }
    lastUnavailableAt = now
    const reason = error instanceof Error ? error.message : String(error)
    log('kt.unavailable', { userId: input.userId, reason })
    return { status: 'unavailable', reason }
  }
}

async function defaultFetchMonitor(request: Uint8Array): Promise<Uint8Array> {
  const response = await api<{ monitorResponse: string }>('/api/keys/kt/monitor', {
    method: 'POST',
    body: JSON.stringify({ monitorRequest: bytesToBase64Url(request) })
  })
  return base64UrlToBytes(response.monitorResponse)
}

export interface KtMonitorDeps {
  verifier?: KtVerifier
  fetchConfig?: () => Promise<KtRemoteConfig>
  fetchMonitor?: (request: Uint8Array) => Promise<Uint8Array>
  fetchHead?: () => Promise<KtHeadAnchor>
  states?: KtStoredState[]
  now?: Date | number
}

export async function monitorKeyTransparency(deps: KtMonitorDeps = {}): Promise<KtMonitorOutcome> {
  const states = deps.states ?? (await loadKtStates())
  if (planKtMonitor(states) === null) return { checked: 0, changed: [] }

  const resolved = await resolveConfig(deps.fetchConfig ?? defaultFetchConfig)
  const verifier = deps.verifier ?? (await loadKtVerifier())
  const outcome = await runKtMonitorOnce({
    verifier,
    config: resolved.config,
    fetchMonitor: deps.fetchMonitor ?? defaultFetchMonitor,
    states,
    now: deps.now
  })
  await commitKtConfigPin(resolved)
  await refreshKtAnchor(deps.fetchHead)
  return outcome
}

export const KT_DEFAULT_MODE = KT_MODE_CONTACT_MONITORING
