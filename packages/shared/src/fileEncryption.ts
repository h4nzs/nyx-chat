// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Wire format for encrypted chat files: secretstream header, then 1 MiB plaintext
// chunks. Every plaintext starts with a 4-byte big-endian size, then the file, then
// zero padding to a 5% bucket so storage size does not leak the exact file size.

export const FILE_CRYPTO_CHUNK_BYTES = 1024 * 1024
export const FILE_CRYPTO_HEADER_BYTES = 24
export const FILE_CRYPTO_ABYTES = 17
export const FILE_CRYPTO_SIZE_HEADER_BYTES = 4
export const FILE_CRYPTO_MIN_PADDED_BYTES = 541

export function logPadSize(size: number): number {
  if (!Number.isFinite(size) || size <= 0) return FILE_CRYPTO_MIN_PADDED_BYTES
  return Math.max(
    FILE_CRYPTO_MIN_PADDED_BYTES,
    Math.floor(1.05 ** Math.ceil(Math.log(size) / Math.log(1.05)))
  )
}

export function paddedPlaintextSize(plaintextSize: number): number {
  const size = Number.isFinite(plaintextSize) ? Math.max(0, Math.trunc(plaintextSize)) : 0
  return logPadSize(FILE_CRYPTO_SIZE_HEADER_BYTES + size)
}

export function encryptedFileSize(plaintextSize: number): number {
  const padded = paddedPlaintextSize(plaintextSize)
  const chunks = Math.max(1, Math.ceil(padded / FILE_CRYPTO_CHUNK_BYTES))
  return FILE_CRYPTO_HEADER_BYTES + padded + chunks * FILE_CRYPTO_ABYTES
}

export function maxEncryptedFileSize(maxPlaintextBytes: number): number {
  return encryptedFileSize(maxPlaintextBytes)
}
