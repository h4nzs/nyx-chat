// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { RetrievedKeys } from './crypto-worker-proxy'

export interface UnlockFromRecoveryPhraseDeps {
  restoreFromPhrase: (
    phrase: string,
    password: string
  ) => Promise<{ encryptedPrivateKeys: string; keys?: RetrievedKeys }>
  retrievePrivateKeys: (
    encrypted: string,
    password: string
  ) => Promise<{ success: boolean; keys?: RetrievedKeys }>
  setDecryptedKeys: (keys: RetrievedKeys) => void | Promise<void>
  randomPassword?: () => string
}

export async function unlockFromRecoveryPhrase(
  recoveryPhrase: string,
  deps: UnlockFromRecoveryPhraseDeps
): Promise<boolean> {
  const sessionPassword = deps.randomPassword
    ? deps.randomPassword()
    : await (async () => {
        const sodium = await import('@lib/sodiumInitializer').then((m) => m.getSodium())
        return sodium.to_hex(sodium.randombytes_buf(16))
      })()

  const { encryptedPrivateKeys, keys: restoredKeys } = await deps.restoreFromPhrase(
    recoveryPhrase,
    sessionPassword
  )
  if (restoredKeys) {
    await deps.setDecryptedKeys(restoredKeys)
    return true
  }

  const dec = await deps.retrievePrivateKeys(encryptedPrivateKeys, sessionPassword)
  if (!dec.success || !dec.keys) return false

  await deps.setDecryptedKeys(dec.keys)
  return true
}
