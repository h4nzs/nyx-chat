// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// GETDEL: reading and burning a recovery nonce must be one operation.
export interface RecoveryNonceStore {
  getDel(key: string): Promise<string | null>;
}

export async function consumeRecoveryNonce(
  store: RecoveryNonceStore,
  identifierCandidates: readonly string[],
): Promise<string | null> {
  for (const candidate of identifierCandidates) {
    const nonce = await store.getDel(`recover_nonce:${candidate}`);
    if (nonce) return nonce;
  }
  return null;
}
