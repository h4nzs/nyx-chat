// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { ML_DSA_65_PUBLIC_KEY_BYTES, PIR_SUITE } from '@nyx/shared'
import { isFlagEnabled } from '../utils/featureFlags.js'
import { parsePirRecordBytes } from './snapshot.js'

export interface PirServer {
  id: string
  url: string
}

export interface PirConfig {
  servers: PirServer[]
  manifestKeys: Map<string, Uint8Array>
  adminToken: string | null
  recordBytes: number
  shardDir: string | null
  signingKeys: Map<string, string>
}

export const PIR_MIN_SERVERS = 2
const ID_PATTERN = /^[a-z0-9_-]{1,16}$/

// Default on: missing sidecars/keys fail boot unless PIR_ENABLED=0 is set as a kill switch.
export function isPirEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isFlagEnabled(env.PIR_ENABLED)
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]'
  )
}

function parseServerUrl(raw: unknown, id: string, allowInsecureHttp: boolean): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`PIR: server ${id} URL is empty`)
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`PIR: server ${id} URL is invalid`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`PIR: server ${id} URL must be http(s)`)
  }
  if (isLoopbackHostname(url.hostname) && url.protocol !== 'http:') {
    throw new Error(`PIR: loopback server ${id} must be http:// without TLS`)
  }
  if (!isLoopbackHostname(url.hostname) && url.protocol !== 'https:') {
    if (!allowInsecureHttp) {
      throw new Error(
        `PIR: non-loopback server ${id} must be https:// ` +
          '(set PIR_ALLOW_INSECURE_HTTP=1 only for an internal network)'
      )
    }
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`PIR: server ${id} URL must not contain credentials/path/query/hash`)
  }
  return url.origin
}

function parseServers(raw: string | undefined, allowInsecureHttp: boolean): PirServer[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw ?? '')
  } catch {
    throw new Error('PIR: PIR_SERVERS must be a JSON array [{ "id": "a", "url": "http://…" }]')
  }
  if (!Array.isArray(parsed) || parsed.length < PIR_MIN_SERVERS) {
    throw new Error(`PIR: PIR_SERVERS needs at least ${PIR_MIN_SERVERS} servers`)
  }
  const seen = new Set<string>()
  return parsed.map((entry) => {
    const record = entry as Record<string, unknown>
    const id = String(record?.id ?? '')
    if (!ID_PATTERN.test(id)) {
      throw new Error('PIR: server id must be 1..16 characters [a-z0-9_-]')
    }
    if (seen.has(id)) throw new Error(`PIR: server id ${id} is duplicated`)
    seen.add(id)
    return { id, url: parseServerUrl(record?.url, id, allowInsecureHttp) }
  })
}

function parseManifestKeys(raw: string | undefined, servers: PirServer[]): Map<string, Uint8Array> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw ?? '')
  } catch {
    throw new Error('PIR: PIR_MANIFEST_KEYS must be a JSON object { "a": "<base64url pubkey>" }')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PIR: PIR_MANIFEST_KEYS must be an object')
  }
  const keys = new Map<string, Uint8Array>()
  const seen = new Map<string, string>()
  for (const server of servers) {
    const value = (parsed as Record<string, unknown>)[server.id]
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`PIR: no manifest key for server ${server.id}`)
    }
    const bytes = new Uint8Array(Buffer.from(value.trim(), 'base64url'))
    if (bytes.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
      throw new Error(
        `PIR: manifest key ${server.id} must be ${ML_DSA_65_PUBLIC_KEY_BYTES} bytes of ML-DSA-65`
      )
    }
    const fingerprint = Buffer.from(bytes).toString('hex')
    const duplicate = seen.get(fingerprint)
    if (duplicate) {
      throw new Error(
        `PIR: manifest key of server ${server.id} equals server ${duplicate}; ` +
          'each server must use its own key'
      )
    }
    seen.set(fingerprint, server.id)
    keys.set(server.id, bytes)
  }
  return keys
}

function parseSigningKeys(raw: string | undefined, servers: PirServer[]): Map<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw ?? '')
  } catch {
    throw new Error('PIR: PIR_SIGNING_KEYS must be a JSON object { "a": "/path/a.key" }')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PIR: PIR_SIGNING_KEYS must be an object')
  }
  const keys = new Map<string, string>()
  for (const server of servers) {
    const value = (parsed as Record<string, unknown>)[server.id]
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`PIR: no manifest key file for server ${server.id} in PIR_SIGNING_KEYS`)
    }
    keys.set(server.id, value.trim())
  }
  return keys
}

export function loadPirConfig(env: NodeJS.ProcessEnv = process.env): PirConfig | null {
  if (!isPirEnabled(env)) return null

  const servers = parseServers(env.PIR_SERVERS, env.PIR_ALLOW_INSECURE_HTTP === '1')
  const manifestKeys = parseManifestKeys(env.PIR_MANIFEST_KEYS, servers)

  const suite = env.PIR_SUITE?.trim()
  if (suite && suite !== PIR_SUITE) {
    throw new Error(`PIR: PIR_SUITE ${suite} is not supported (must be ${PIR_SUITE})`)
  }

  return {
    servers,
    manifestKeys,
    adminToken: env.PIR_ADMIN_TOKEN?.trim() || null,
    recordBytes: parsePirRecordBytes(env.PIR_RECORD_BYTES),
    shardDir: env.PIR_SHARD_DIR?.trim() || null,
    signingKeys: parseSigningKeys(env.PIR_SIGNING_KEYS, servers)
  }
}

export function findPirServer(config: PirConfig, id: string): PirServer | null {
  return config.servers.find((server) => server.id === id) ?? null
}
