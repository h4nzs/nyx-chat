// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// A proof is bound to a conversationId and one proof = one sync; PP_SYNC_REQUIRED makes it fail-closed.

export type SyncProofOutcome = 'ok' | 'spent' | 'invalid'

export interface SyncProofDecision {
  ok: boolean
  accepted: number
}

const MAX_PROOF_CONVERSATIONS = 10

export async function evaluateSyncProofs (input: {
  proofs: readonly string[]
  conversationIds: readonly string[]
  required: boolean
  redeem: (conversationId: string, token: string) => Promise<SyncProofOutcome>
}): Promise<SyncProofDecision> {
  const conversationIds = [...new Set(input.conversationIds)].slice(0, MAX_PROOF_CONVERSATIONS)

  for (const proof of input.proofs) {
    for (const conversationId of conversationIds) {
      if (await input.redeem(conversationId, proof) === 'ok') {
        return { ok: true, accepted: 1 }
      }
    }
  }

  return { ok: !input.required, accepted: 0 }
}
