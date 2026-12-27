// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

const rows = new Map<string, Record<string, unknown>>()
vi.mock('../storage/appStorage', () => ({
  putAppRow: async (_table: string, id: string, row: Record<string, unknown>) => {
    rows.set(id, row)
  },
  deleteAppRow: async (_table: string, id: string) => {
    rows.delete(id)
  },
  listAppRows: async () => [...rows.values()]
}))
vi.mock('../shadowVaultDb', () => ({
  encryptVaultText: vi.fn(
    async (value: string) => 'SEAL:' + Buffer.from(value, 'utf8').toString('base64')
  ),
  decryptVaultText: vi.fn(async (value: string) =>
    value.startsWith('SEAL:') ? Buffer.from(value.slice(5), 'base64').toString('utf8') : null
  )
}))

const { deleteInboundEnvelope, listInboundEnvelopes, saveInboundEnvelope } =
  await import('../inboundEnvelopeCache')

describe('inboundEnvelopeCache', () => {
  it('stores the envelope sealed and lists it back', async () => {
    rows.clear()
    const raw = {
      id: 'm1',
      type: 'USER' as const,
      conversationId: 'c1',
      senderId: 'u2',
      content: 'ciphertext-E',
      createdAt: '2026-01-01T00:00:00.000Z'
    }
    await saveInboundEnvelope('m1', raw)

    expect(JSON.stringify(rows.get('m1'))).not.toContain('ciphertext-E')
    expect(await listInboundEnvelopes()).toEqual([{ id: 'm1', raw }])

    await deleteInboundEnvelope('m1')
    expect(rows.has('m1')).toBe(false)
  })
})
