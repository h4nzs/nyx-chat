// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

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
