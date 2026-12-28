// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi } from 'vitest'

const NOW = Date.now()
const B64 = (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')

type Row = {
  id: string
  conversationId: string
  content: string | null
  createdAt: string | number | null
  senderId?: string
  senderName?: string
  seq?: number
  autoDelete?: boolean
  expiresAt?: number | null
  isViewOnce?: boolean
  isDeletedLocal?: boolean
  receipt?: string | null
}

const rows: Row[] = [
  {
    id: 'm-plain',
    conversationId: 'conv-1',
    content: 'VAULT:' + Buffer.from('hello world', 'utf8').toString('base64'),
    createdAt: new Date(NOW - 60_000).toISOString(),
    senderId: 'peer-a',
    senderName: 'VAULT:' + Buffer.from('Alice', 'utf8').toString('base64'),
    seq: 42,
    expiresAt: NOW + 60 * 60 * 1000,
    receipt: B64(JSON.stringify('READ'))
  },
  {
    id: 'm-expired',
    conversationId: 'conv-1',
    content: 'VAULT:' + Buffer.from('gone', 'utf8').toString('base64'),
    createdAt: new Date(NOW - 120_000).toISOString(),
    senderId: 'peer-a',
    autoDelete: true,
    expiresAt: NOW - 1_000
  },
  {
    id: 'm-plain-expired-deadline',
    conversationId: 'conv-1',
    content: 'VAULT:' + Buffer.from('not disappearing', 'utf8').toString('base64'),
    createdAt: new Date(NOW - 130_000).toISOString(),
    senderId: 'peer-a',
    expiresAt: NOW - 1_000
  },
  {
    id: 'm-view-once',
    conversationId: 'conv-1',
    content: 'VAULT:' + Buffer.from('secret media', 'utf8').toString('base64'),
    createdAt: new Date(NOW - 180_000).toISOString(),
    senderId: 'peer-a',
    isViewOnce: true
  },
  {
    id: 'm-waiting',
    conversationId: 'conv-1',
    content: 'VAULT:' + Buffer.from('waiting_for_key', 'utf8').toString('base64'),
    createdAt: new Date(NOW - 240_000).toISOString(),
    senderId: 'peer-a'
  },
  {
    id: 'm-tombstone',
    conversationId: 'conv-1',
    content: null,
    createdAt: new Date(NOW - 300_000).toISOString(),
    senderId: 'peer-a',
    isDeletedLocal: true
  }
]

const memoryRows = vi.hoisted(() => new Map<string, Record<string, unknown>>())

vi.mock('@lib/storage/sqliteMessages', async () => {
  const { memoryMessageModule } = await import('./helpers/memoryMessageModule')
  return memoryMessageModule(memoryRows as never)
})

for (const row of rows) memoryRows.set(String(row.id), row)

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: vi.fn(async () => ({
    crypto_generichash: () => new Uint8Array(32),
    to_base64: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64'),
    base64_variants: { URLSAFE_NO_PADDING: 1 }
  }))
}))

vi.mock('@store/auth', () => {
  const privateKey = new Uint8Array(32)
  return {
    useAuthStore: {
      getState: () => ({
        getPqEncryptionKeyPair: async () => ({ publicKey: new Uint8Array(32), privateKey }),
        getMasterSeedIfUnlocked: () => new Uint8Array(32)
      })
    }
  }
})

vi.mock('@lib/crypto-worker-proxy', () => ({
  workerXChaChaSeal: vi.fn(async (_key: string, text: string) => 'VAULT:' + text),
  workerXChaChaOpen: vi.fn(async (_key: string, encrypted: string) =>
    encrypted.startsWith('VAULT:')
      ? Buffer.from(encrypted.slice(6), 'base64').toString('utf8')
      : null
  )
}))

vi.mock('../localAtRest', () => ({
  AT_REST_PREFIX: 'ENC1:',
  sealLocalNumber: vi.fn(async (value: number | null | undefined) =>
    typeof value === 'number' && Number.isFinite(value) ? B64(String(value)) : null
  ),
  openLocalNumber: vi.fn(async (raw: number | string | null | undefined) => {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
    if (typeof raw !== 'string' || !raw.startsWith('ENC1:')) return null
    const parsed = Number(Buffer.from(raw.slice(5), 'base64').toString('utf8'))
    return Number.isFinite(parsed) ? parsed : null
  }),
  sealLocalText: vi.fn(async (value: string | null | undefined) =>
    typeof value === 'string' && value.length > 0 ? B64(value) : null
  ),
  openLocalText: vi.fn(async (raw: unknown) => {
    if (typeof raw !== 'string' || raw.length === 0) return null
    if (!raw.startsWith('ENC1:')) return raw
    const payload = Buffer.from(raw.slice(5), 'base64').toString('utf8')
    return payload.length > 0 ? payload : null
  }),
  sealLocalFlag: vi.fn(async (value: boolean | null | undefined) =>
    typeof value === 'boolean' ? B64(value ? 'true' : 'false') : null
  ),
  openLocalFlag: vi.fn(async (raw: unknown) => {
    if (typeof raw === 'boolean') return raw
    if (typeof raw !== 'string' || raw.length === 0) return null
    const payload = raw.startsWith('ENC1:')
      ? Buffer.from(raw.slice(5), 'base64').toString('utf8')
      : raw
    if (payload === 'true') return true
    if (payload === 'false') return false
    return null
  }),
  readLocalExpiresAt: async (raw: string | number | null | undefined) => {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
    if (typeof raw !== 'string' || raw.length === 0) return null
    if (raw.startsWith('ENC1:')) {
      const parsed = Number(Buffer.from(raw.slice(5), 'base64').toString('utf8'))
      return Number.isFinite(parsed) ? parsed : null
    }
    const ms = Date.parse(raw)
    return Number.isFinite(ms) ? ms : null
  },
  isExpiredMessageRow: async (
    row: { expiresAt?: string | number | null; autoDelete?: boolean | string | null },
    now: number
  ) => {
    const flag = row.autoDelete
    let auto = flag === true
    if (typeof flag === 'string') {
      auto =
        flag === 'true' ||
        (flag.startsWith('ENC1:') &&
          Buffer.from(flag.slice(5), 'base64').toString('utf8') === 'true')
    }
    if (!auto) return false
    const raw = row.expiresAt
    let ms: number | null = null
    if (typeof raw === 'number') ms = raw
    else if (typeof raw === 'string') {
      if (raw.startsWith('ENC1:')) {
        const parsed = Number(Buffer.from(raw.slice(5), 'base64').toString('utf8'))
        ms = Number.isFinite(parsed) ? parsed : null
      } else {
        const parsed = Date.parse(raw)
        ms = Number.isFinite(parsed) ? parsed : null
      }
    }
    return ms !== null && ms <= now
  },
  openLocalFlags: vi.fn(async (raws: unknown[]) =>
    raws.map((raw) => {
      if (typeof raw === 'boolean') return raw
      if (typeof raw !== 'string' || raw.length === 0) return null
      const payload = raw.startsWith('ENC1:')
        ? Buffer.from(raw.slice(5), 'base64').toString('utf8')
        : raw
      if (payload === 'true') return true
      if (payload === 'false') return false
      return null
    })
  ),
  openLocalTexts: vi.fn(async (raws: unknown[]) =>
    raws.map((raw) => {
      if (typeof raw !== 'string' || raw.length === 0) return null
      if (!raw.startsWith('ENC1:')) return raw
      const payload = Buffer.from(raw.slice(5), 'base64').toString('utf8')
      return payload.length > 0 ? payload : null
    })
  ),
  openLocalNumbers: vi.fn(async (raws: unknown[]) =>
    raws.map((raw) => {
      if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
      if (typeof raw !== 'string' || raw.length === 0) return null
      if (!raw.startsWith('ENC1:')) return null
      const parsed = Number(Buffer.from(raw.slice(5), 'base64').toString('utf8'))
      return Number.isFinite(parsed) ? parsed : null
    })
  ),
  isExpiredMessageRows: async (
    rowsToCheck: { expiresAt?: string | number | null; autoDelete?: boolean | string | null }[],
    now: number
  ) => {
    return rowsToCheck.map((row) => {
      const flag = row.autoDelete
      let auto = false
      if (typeof flag === 'boolean') auto = flag
      else if (typeof flag === 'string') {
        auto =
          flag === 'true' ||
          (flag.startsWith('ENC1:') &&
            Buffer.from(flag.slice(5), 'base64').toString('utf8') === 'true')
      }
      if (!auto) return false
      const raw = row.expiresAt
      let ms: number | null = null
      if (typeof raw === 'number') ms = raw
      else if (typeof raw === 'string') {
        if (raw.startsWith('ENC1:')) {
          const parsed = Number(Buffer.from(raw.slice(5), 'base64').toString('utf8'))
          ms = Number.isFinite(parsed) ? parsed : null
        } else {
          const parsed = Date.parse(raw)
          ms = Number.isFinite(parsed) ? parsed : null
        }
      }
      return ms !== null && ms <= now
    })
  }
}))

vi.mock('../localOrderKey', () => ({
  ensureOrderFields: async (row: unknown) => row,
  hasIndexableOrder: () => true,
  openOrderInstant: async (row: { createdAt?: string | number | null }) => {
    const value = row?.createdAt
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN
    return Number.isFinite(ms) ? ms : null
  },
  orderBucketOf: () => 0,
  pickOlderPage: (page: unknown[]) => ({ page }),
  previousOrderBucket: () => null,
  resolveOrderInstants: async () => []
}))

import { shadowVault } from '../shadowVaultDb'

describe('history archive: message projection', () => {
  it('carries displayable messages as decrypted domain objects', async () => {
    const messages = await shadowVault.getMessagesForExport()
    const plain = messages.find((m) => m.id === 'm-plain')

    expect(plain?.content).toBe('hello world')
    expect(plain?.sender?.name).toBe('Alice')
    expect(plain?.seq).toBe(42)
    expect(plain?.createdAt).toBe(new Date(NOW - 60_000).toISOString())
    expect(plain?.receipt).toBeUndefined()
  })

  it('drops expired timer messages, view-once, and waiting_for_key', async () => {
    const messages = await shadowVault.getMessagesForExport()
    const ids = messages.map((m) => m.id)

    expect(ids).toEqual(['m-plain', 'm-plain-expired-deadline', 'm-tombstone'])
  })

  it('keeps tombstones so deleted messages do not come back', async () => {
    const messages = await shadowVault.getMessagesForExport()
    const tombstone = messages.find((m) => m.id === 'm-tombstone')

    expect(tombstone?.content).toBeNull()
    expect(tombstone?.isDeletedLocal).toBe(true)
  })
})
