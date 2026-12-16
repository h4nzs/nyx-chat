// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import vectors from './fixtures/x3dhOracleVectors.json'
import { trimPaddedPlaintext } from '../drProtocol'
import { b64uToBytes, bytesToB64u, callWorker, toHex } from './helpers/workerHarness'

const ORACLE_DIR =
  process.env.NYX_DR_ORACLE_DIR ?? path.resolve(process.cwd(), '../tools/dr-oracle')

interface OracleReply {
  ok: boolean
  sessionKey?: string
  expected?: string
  error?: string
  ciphertextBack?: string
  plaintext?: string
}

const goAvailable = ((): boolean => {
  try {
    execFileSync('go', ['version'], { stdio: 'ignore' })
    return true
  } catch (error) {
    console.warn('[interop] Go toolchain not available —', (error as Error).message)
    return false
  }
})()

const INTEROP_TIMEOUT_MS = 180_000

function runOracle(mode: '-recipient' | '-ratchet', request: unknown): OracleReply {
  const stdout = execFileSync('go', ['run', '.', mode], {
    cwd: ORACLE_DIR,
    input: JSON.stringify(request),
    encoding: 'utf8'
  })
  return JSON.parse(stdout) as OracleReply
}

function runOracleExpectingFailure(mode: '-recipient' | '-ratchet', request: unknown): OracleReply {
  try {
    return runOracle(mode, request)
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout ?? ''
    return JSON.parse(stdout) as OracleReply
  }
}

const vector = (vectors.x3dh as unknown as Record<string, unknown>[])[1]!
const bob = vector.bob as Record<string, { publicKey: string; privateKey: string }>

const plaintextBytes = (text: string) => new Uint8Array(Array.from(text, (c) => c.charCodeAt(0)))

describe.skipIf(!goAvailable)('interop NYX → oracle (Go: circl + x/crypto)', () => {
  it(
    'two-way ratchet + AEAD: the oracle opens NYX ciphertext, NYX opens oracle ciphertext',
    async () => {
      const sessionKey = b64uToBytes(vector.sessionKey as string)
      const plaintext = 'interop-nyx-frozen-ratchet-v1'
      const plaintextInput = plaintextBytes(plaintext)

      const initialState = await callWorker<Record<string, unknown>>('dr_init_alice', {
        sk: sessionKey,
        theirPqSignedPreKeyPublic: b64uToBytes(bob.pqSignedPreKey!.publicKey)
      })
      const ckSPreStepState = initialState.CKs as string
      const savedCt = initialState.savedCt as string

      const encrypted = await callWorker<{
        state: Record<string, unknown>
        header: { n: number }
        ciphertext: Uint8Array
        mk: Uint8Array
      }>('dr_ratchet_encrypt', { serializedState: initialState, plaintext: plaintextInput })

      const reply = runOracle('-ratchet', {
        sk: bytesToB64u(sessionKey),
        bobPqSpkPrivateKey: bob.pqSignedPreKey!.privateKey,
        savedCt,
        ckS: ckSPreStepState,
        messageKey: bytesToB64u(encrypted.mk),
        ciphertext: bytesToB64u(encrypted.ciphertext),
        plaintext
      })
      expect(reply.error ?? null).toBe(null)
      expect(reply.ok).toBe(true)
      expect(reply.plaintext).toBe(plaintext)
      expect(reply.ciphertextBack).toBeTruthy()

      const back = b64uToBytes(reply.ciphertextBack as string)
      const openedByNyx = await callWorker<Uint8Array>(
        'crypto_secretbox_xchacha20poly1305_open_easy',
        {
          ciphertext: back.slice(24),
          nonce: back.slice(0, 24),
          key: encrypted.mk
        }
      )
      expect(new TextDecoder().decode(trimPaddedPlaintext(openedByNyx))).toBe(plaintext)
    },
    INTEROP_TIMEOUT_MS
  )

  it(
    'negative control: wrong message key → the oracle CANNOT open NYX ciphertext',
    async () => {
      const sessionKey = b64uToBytes(vector.sessionKey as string)
      const initialState = await callWorker<Record<string, unknown>>('dr_init_alice', {
        sk: sessionKey,
        theirPqSignedPreKeyPublic: b64uToBytes(bob.pqSignedPreKey!.publicKey)
      })
      const encrypted = await callWorker<{ ciphertext: Uint8Array; mk: Uint8Array }>(
        'dr_ratchet_encrypt',
        {
          serializedState: initialState,
          plaintext: plaintextBytes('negative-control')
        }
      )
      const wrongKey = new Uint8Array(encrypted.mk)
      wrongKey[31] = wrongKey[31]! ^ 0x01

      const reply = runOracleExpectingFailure('-ratchet', {
        sk: bytesToB64u(sessionKey),
        bobPqSpkPrivateKey: bob.pqSignedPreKey!.privateKey,
        savedCt: initialState.savedCt as string,
        ckS: initialState.CKs as string,
        messageKey: bytesToB64u(wrongKey),
        ciphertext: bytesToB64u(encrypted.ciphertext),
        plaintext: 'negative-control'
      })
      expect(reply.ok).toBe(false)

      expect(toHex(wrongKey)).not.toBe(toHex(encrypted.mk))
    },
    INTEROP_TIMEOUT_MS
  )
})
