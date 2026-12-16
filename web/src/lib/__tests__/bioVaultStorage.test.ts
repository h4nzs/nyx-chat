// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeEach, vi } from 'vitest'

const store = new Map<string, string>()
const localStorageStub = {
  getItem: vi.fn((k: string) => store.get(k) ?? null),
  setItem: vi.fn((k: string, v: string) => {
    store.set(k, v)
  }),
  removeItem: vi.fn((k: string) => {
    store.delete(k)
  }),
  clear: vi.fn(() => store.clear())
}
vi.stubGlobal('localStorage', localStorageStub)

import {
  removeBioVaultEntry,
  clearAllBioVaults,
  hasAnyBioVault,
  browserSupportsWebAuthn
} from '../biometricUnlock'

const V2 = 'nyx_bio_vault_v2'

function simulateEnroll(credentialId: string) {
  const raw = localStorageStub.getItem(V2)
  const map: Record<string, { ciphertext: string; iv: string }> = raw ? JSON.parse(raw) : {}
  map[credentialId] = { ciphertext: `ct-${credentialId}`, iv: `iv-${credentialId}` }
  localStorageStub.setItem(V2, JSON.stringify(map))
}

beforeEach(() => {
  store.clear()
  vi.clearAllMocks()
})

describe('bio vault per-credential (kontrak storage)', () => {
  it('enroll two accounts/credentials → two separate entries, no overwrite', () => {
    simulateEnroll('cred-A')
    simulateEnroll('cred-B')

    const map = JSON.parse(localStorageStub.getItem(V2)!)
    expect(Object.keys(map).sort()).toEqual(['cred-A', 'cred-B'])
    expect(map['cred-A'].ciphertext).toBe('ct-cred-A')
    expect(map['cred-B'].ciphertext).toBe('ct-cred-B')
  })

  it('removeBioVaultEntry deletes SELECTIVELY — other credentials survive (biometric_corrupt regression)', () => {
    simulateEnroll('cred-A')
    simulateEnroll('cred-B')

    removeBioVaultEntry('cred-A')

    const map = JSON.parse(localStorageStub.getItem(V2)!)
    expect(map['cred-A']).toBeUndefined()
    expect(map['cred-B']).toBeDefined()
    expect(map['cred-B'].ciphertext).toBe('ct-cred-B')
  })

  it('removeBioVaultEntry on the last entry → v2 key is removed cleanly (not an empty map)', () => {
    simulateEnroll('cred-A')
    removeBioVaultEntry('cred-A')
    expect(localStorageStub.getItem(V2)).toBeNull()
  })

  it('clearAllBioVaults removes the per-credential map (nuke/panic wipe)', () => {
    simulateEnroll('cred-A')

    clearAllBioVaults()

    expect(localStorageStub.getItem(V2)).toBeNull()
    expect(hasAnyBioVault()).toBe(false)
  })

  it('hasAnyBioVault: false when empty, true when a v2 credential exists', () => {
    expect(hasAnyBioVault()).toBe(false)
    simulateEnroll('cred-A')
    expect(hasAnyBioVault()).toBe(true)
  })

  it('the per-credential PRF salt is stored and is not lost when another entry is deleted', () => {
    localStorageStub.setItem(
      V2,
      JSON.stringify({
        'cred-new': { ciphertext: 'ct-new', iv: 'iv-new', salt: 'c2FsdC1uZXc=' },
        'cred-old': { ciphertext: 'ct-old', iv: 'iv-old' }
      })
    )

    removeBioVaultEntry('cred-old')

    const map = JSON.parse(localStorageStub.getItem(V2)!)
    expect(map['cred-new'].salt).toBe('c2FsdC1uZXc=')
  })
})

describe('WebAuthn support detection', () => {
  it('does not require isConditionalMediationAvailable (irrelevant for PRF)', () => {
    vi.stubGlobal('PublicKeyCredential', {
      isUserVerifyingPlatformAuthenticatorAvailable: async () => true
    })
    expect(browserSupportsWebAuthn()).toBe(true)

    vi.stubGlobal('PublicKeyCredential', undefined)
    expect(browserSupportsWebAuthn()).toBe(false)

    vi.unstubAllGlobals()
  })
})
