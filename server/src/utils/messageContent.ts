// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [C7] `Message.content` disimpan sebagai `bytea`, bukan base64url di `text`.
 *
 * Pengirim sudah mengirim ciphertext base64url (4/3 overhead). Menyimpannya
 * sebagai teks berarti ~33% byte tambahan per pesan; mendekode ke biner di
 * batas API memangkas ~25% storage tanpa mengubah wire format klien.
 *
 * Pesan SYSTEM bukan ciphertext: isinya JSON biasa (amplop kunci grup /
 * metadata) yang ditulis server dan dibaca kembali sebagai teks UTF-8. Tipe
 * baris adalah diskriminator yang sudah ada, jadi tidak perlu kolom baru.
 */
export type StoredMessageType = 'USER' | 'SYSTEM'

export function encodeMessageContent (
  content: string | null | undefined,
  type: StoredMessageType = 'USER'
): Uint8Array<ArrayBuffer> | null {
  if (content === null || content === undefined) return null
  // Prisma `Bytes` menuntut `Uint8Array<ArrayBuffer>`; Buffer membawa
  // `ArrayBufferLike`, jadi salin ke Uint8Array biasa.
  return new Uint8Array(Buffer.from(content, type === 'SYSTEM' ? 'utf8' : 'base64url'))
}

export function decodeMessageContent (
  content: Uint8Array | string | null | undefined,
  type: StoredMessageType = 'USER'
): string | null {
  if (content === null || content === undefined) return null
  // String = nilai dari fake Prisma di unit test (dan baris yang ditulis
  // sebelum C7 pada klaster non-produksi). Produksi selalu Buffer dari bytea.
  if (typeof content === 'string') return content
  return Buffer.from(content).toString(type === 'SYSTEM' ? 'utf8' : 'base64url')
}
