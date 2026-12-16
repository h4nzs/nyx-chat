// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  sanitizeImage: vi.fn(
    async (file: File) => new File([new Uint8Array(8)], file.name, { type: 'image/jpeg' })
  ),
  encryptFileViaWorker: vi.fn(async () => ({
    encryptedBlob: new Blob([new Uint8Array(16)], { type: 'application/octet-stream' }),
    key: 'file-key'
  })),
  decryptFile: vi.fn(async () => new Blob([new Uint8Array(8)], { type: 'image/jpeg' })),
  uploadToR2: vi.fn(async () => 'https://cdn.example/avatars/cipher')
}))
const { sanitizeImage, encryptFileViaWorker, decryptFile, uploadToR2 } = mocks

vi.mock('../imageSanitizer', () => ({ sanitizeImage: mocks.sanitizeImage }))
vi.mock('@utils/crypto', () => ({
  encryptFileViaWorker: mocks.encryptFileViaWorker,
  decryptFile: mocks.decryptFile
}))
vi.mock('../r2', () => ({ uploadToR2: mocks.uploadToR2 }))

import { resolveAvatarObjectUrl, uploadEncryptedAvatar } from '../encryptedAvatar'

describe('encrypted avatars', () => {
  beforeEach(() => {
    sanitizeImage.mockClear()
    encryptFileViaWorker.mockClear()
    uploadToR2.mockClear()
    decryptFile.mockClear()
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn(() => 'blob:decrypted-avatar'),
      configurable: true
    })
  })

  it('sanitizes, encrypts, and uploads only ciphertext', async () => {
    const file = new File([new Uint8Array(32)], 'me.png', { type: 'image/png' })

    const result = await uploadEncryptedAvatar(file, 'avatars')

    expect(sanitizeImage).toHaveBeenCalledWith(file, { maxWidthOrHeight: 384, maxSizeMB: 0.35 })
    expect(encryptFileViaWorker).toHaveBeenCalledTimes(1)
    expect(uploadToR2).toHaveBeenCalledWith(expect.any(Blob), 'avatars')
    expect(result).toEqual({
      url: 'https://cdn.example/avatars/cipher',
      key: 'file-key',
      type: 'image/jpeg'
    })
  })

  it('returns public URLs unchanged for legacy (unencrypted) avatars', async () => {
    const resolved = resolveAvatarObjectUrl('https://cdn/old.png', null)
    await expect(resolved).resolves.toBe('https://cdn/old.png')
    expect(decryptFile).not.toHaveBeenCalled()
  })

  it('decrypts once and reuses the cached object URL', async () => {
    const fetchMock = vi.fn(async () => new Response(new Blob(['cipher']), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const first = await resolveAvatarObjectUrl('https://cdn/groups/a', 'k1', 'image/webp')
    const second = await resolveAvatarObjectUrl('https://cdn/groups/a', 'k1', 'image/webp')

    expect(first).toBe('blob:decrypted-avatar')
    expect(second).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(decryptFile).toHaveBeenCalledWith(expect.any(Blob), 'k1', 'image/webp')
  })

  it('does not cache failures', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(new Blob(['cipher']), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(resolveAvatarObjectUrl('https://cdn/groups/b', 'k2')).rejects.toThrow('offline')
    await expect(resolveAvatarObjectUrl('https://cdn/groups/b', 'k2')).resolves.toBe(
      'blob:decrypted-avatar'
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
