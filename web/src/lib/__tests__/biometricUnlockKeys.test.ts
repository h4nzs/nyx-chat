// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi } from 'vitest'
import { unlockFromRecoveryPhrase } from '../biometricUnlockKeys'
import type { RetrievedKeys } from '../crypto-worker-proxy'

const fakeKeys = { masterSeed: new Uint8Array(32) } as RetrievedKeys

function makeDeps(overrides: Record<string, unknown> = {}) {
  const restoreFromPhrase = vi.fn().mockResolvedValue({ encryptedPrivateKeys: 'enc-bundle' })
  const retrievePrivateKeys = vi.fn().mockResolvedValue({ success: true, keys: fakeKeys })
  const setDecryptedKeys = vi.fn().mockResolvedValue(undefined)
  return {
    restoreFromPhrase,
    retrievePrivateKeys,
    setDecryptedKeys,
    randomPassword: () => 'test-session-pass',
    ...overrides
  }
}

describe('unlockFromRecoveryPhrase (biometric → RAM only)', () => {
  it('decrypts the bundle from the phrase then sets keys in RAM — WITHOUT writing to IndexedDB', async () => {
    const deps = makeDeps()
    const ok = await unlockFromRecoveryPhrase('phrase-words', deps)

    expect(ok).toBe(true)
    expect(deps.restoreFromPhrase).toHaveBeenCalledWith('phrase-words', 'test-session-pass')
    expect(deps.retrievePrivateKeys).toHaveBeenCalledWith('enc-bundle', 'test-session-pass')
    expect(deps.setDecryptedKeys).toHaveBeenCalledWith(fakeKeys)

    const depsKeys = Object.keys(deps)
    expect(depsKeys).not.toContain('saveEncryptedKeys')
    expect(depsKeys).not.toContain('saveDeviceAutoUnlockKey')
  })

  it('reuses the keys returned by restoreFromPhrase without a second derivation', async () => {
    const deps = makeDeps({
      restoreFromPhrase: vi
        .fn()
        .mockResolvedValue({ encryptedPrivateKeys: 'enc-bundle', keys: fakeKeys })
    })
    const ok = await unlockFromRecoveryPhrase('phrase-words', deps)
    expect(ok).toBe(true)
    expect(deps.retrievePrivateKeys).not.toHaveBeenCalled()
    expect(deps.setDecryptedKeys).toHaveBeenCalledWith(fakeKeys)
  })

  it('decryption fails → false, no keys set', async () => {
    const deps = makeDeps({ retrievePrivateKeys: vi.fn().mockResolvedValue({ success: false }) })
    const ok = await unlockFromRecoveryPhrase('phrase-words', deps)
    expect(ok).toBe(false)
    expect(deps.setDecryptedKeys).not.toHaveBeenCalled()
  })
})
