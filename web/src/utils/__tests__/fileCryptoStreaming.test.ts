// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi } from 'vitest'

const sessions = new Map<string, { kind: 'encrypt' | 'decrypt'; state: number }>()

const sodiumMock = vi.hoisted(() => {
  let sodiumPromise: Promise<any> | null = null
  const load = async () => {
    sodiumPromise ??= import('libsodium-wrappers').then(async (mod) => {
      const sodium = mod.default
      await sodium.ready
      return sodium
    })
    return sodiumPromise
  }
  return { load }
})

vi.mock('@lib/crypto-worker-proxy', () => ({
  async worker_file_encrypt_begin() {
    const sodium = await sodiumMock.load()
    const key = sodium.crypto_secretstream_xchacha20poly1305_keygen()
    const res = sodium.crypto_secretstream_xchacha20poly1305_init_push(key)
    const sessionId = sodium.to_hex(sodium.randombytes_buf(16))
    sessions.set(sessionId, { kind: 'encrypt', state: res.state })
    return { sessionId, header: res.header, key }
  },
  async worker_file_encrypt_push(sessionId: string, chunk: Uint8Array, final: boolean) {
    const sodium = await sodiumMock.load()
    const session = sessions.get(sessionId)
    if (!session || session.kind !== 'encrypt') throw new Error('encrypt session missing')
    const tag = final
      ? sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL
      : sodium.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE
    const encrypted = sodium.crypto_secretstream_xchacha20poly1305_push(
      session.state,
      new Uint8Array(chunk),
      null,
      tag
    )
    if (final) sessions.delete(sessionId)
    return encrypted
  },
  async worker_file_encrypt_abort(sessionId: string) {
    sessions.delete(sessionId)
  },
  async worker_file_decrypt_begin(header: Uint8Array, keyBytes: Uint8Array) {
    const sodium = await sodiumMock.load()
    const state = sodium.crypto_secretstream_xchacha20poly1305_init_pull(
      new Uint8Array(header),
      new Uint8Array(keyBytes)
    )
    const sessionId = sodium.to_hex(sodium.randombytes_buf(16))
    sessions.set(sessionId, { kind: 'decrypt', state })
    return sessionId
  },
  async worker_file_decrypt_push(sessionId: string, chunk: Uint8Array) {
    const sodium = await sodiumMock.load()
    const session = sessions.get(sessionId)
    if (!session || session.kind !== 'decrypt') throw new Error('decrypt session missing')
    const result = sodium.crypto_secretstream_xchacha20poly1305_pull(
      session.state,
      new Uint8Array(chunk),
      null
    )
    if (!result) throw new Error('File decryption failed or corrupted data')
    const final = result.tag === sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL
    if (final) sessions.delete(sessionId)
    return { plaintext: result.message, final }
  },
  async worker_file_decrypt_abort(sessionId: string) {
    sessions.delete(sessionId)
  }
}))

vi.mock('@lib/opfsStorage', () => ({
  createOpfsBlobWriter: vi.fn(async () => null),
  trackOpfsTempBlob: vi.fn(),
  isTrackedOpfsTempBlob: vi.fn(() => false),
  releaseOpfsTempBlob: vi.fn(async () => {})
}))

import { decryptFile, encryptFileViaWorker } from '../crypto'

describe('streaming file crypto', () => {
  it('round-trips a multi-chunk file through the secretstream worker session', async () => {
    const plaintext = new Uint8Array(1024 * 1024 + 137)
    for (let i = 0; i < plaintext.length; i += 1) plaintext[i] = i % 251

    const { encryptedBlob, key } = await encryptFileViaWorker(
      new Blob([plaintext], { type: 'application/octet-stream' })
    )
    expect(encryptedBlob.size).toBeGreaterThan(plaintext.length)

    const decrypted = await decryptFile(encryptedBlob, key, 'image/png')
    expect(decrypted.type).toBe('image/png')
    const decryptedBytes = Buffer.from(await decrypted.arrayBuffer())
    expect(decryptedBytes.equals(Buffer.from(plaintext))).toBe(true)
  }, 60_000)

  it('aborts a decrypt before reading a chunk when the signal is already set', async () => {
    const plaintext = new Uint8Array(64).fill(7)
    const { encryptedBlob, key } = await encryptFileViaWorker(
      new Blob([plaintext], { type: 'application/octet-stream' })
    )
    const controller = new AbortController()
    controller.abort()

    await expect(
      decryptFile(encryptedBlob, key, 'application/octet-stream', {
        signal: controller.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})
