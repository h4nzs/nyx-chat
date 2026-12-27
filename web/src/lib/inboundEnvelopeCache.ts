// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { RawServerMessage } from '@nyx/shared'
import { deleteAppRow, listAppRows, putAppRow } from './storage/appStorage'
import { decryptVaultText, encryptVaultText } from './shadowVaultDb'
import { createLogger } from './logger'

const logger = createLogger('lib/inboundEnvelopeCache')

// Raw encrypted server envelopes are sealed at rest before any decrypt attempt.
export async function saveInboundEnvelope(id: string, raw: RawServerMessage): Promise<void> {
  const payload = await encryptVaultText(JSON.stringify(raw))
  await putAppRow('inboundEnvelopes', id, { id, payload })
}

export async function deleteInboundEnvelope(id: string): Promise<void> {
  await deleteAppRow('inboundEnvelopes', id)
}

export async function listInboundEnvelopes(): Promise<
  Array<{ id: string; raw: RawServerMessage }>
> {
  const rows = await listAppRows<{ id: string; payload: string }>('inboundEnvelopes')
  const envelopes: Array<{ id: string; raw: RawServerMessage }> = []
  for (const row of rows) {
    const plain = await decryptVaultText(row.payload)
    if (!plain) continue
    try {
      const raw = JSON.parse(plain) as RawServerMessage
      if (raw && typeof raw.id === 'string') envelopes.push({ id: row.id, raw })
    } catch (error) {
      logger.warn('[Inbound] Failed to parse cached envelope:', error)
    }
  }
  return envelopes
}
