// Copyright (c) 2026 [han]. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeEach, vi } from 'vitest'

const store = new Map<string, string>()
const localStorageStub = {
  getItem: vi.fn((k: string) => store.get(k) ?? null),
  setItem: vi.fn((k: string, v: string) => { store.set(k, v) }),
  removeItem: vi.fn((k: string) => { store.delete(k) }),
  clear: vi.fn(() => store.clear()),
}
vi.stubGlobal('localStorage', localStorageStub)

import {
  removeBioVaultEntry,
  clearAllBioVaults,
  hasAnyBioVault,
  browserSupportsWebAuthn,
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
  it('enroll dua akun/credential → dua entry terpisah, tidak saling menimpa', () => {
    simulateEnroll('cred-A')
    simulateEnroll('cred-B')

    const map = JSON.parse(localStorageStub.getItem(V2)!)
    expect(Object.keys(map).sort()).toEqual(['cred-A', 'cred-B'])
    expect(map['cred-A'].ciphertext).toBe('ct-cred-A')
    expect(map['cred-B'].ciphertext).toBe('ct-cred-B')
  })

  it('removeBioVaultEntry hapus SELEKTIF — credential lain selamat (regresi biometric_corrupt)', () => {
    simulateEnroll('cred-A')
    simulateEnroll('cred-B')

    removeBioVaultEntry('cred-A')

    const map = JSON.parse(localStorageStub.getItem(V2)!)
    expect(map['cred-A']).toBeUndefined()
    expect(map['cred-B']).toBeDefined()
    expect(map['cred-B'].ciphertext).toBe('ct-cred-B')
  })

  it('removeBioVaultEntry entry terakhir → key v2 dihapus bersih (bukan map kosong)', () => {
    simulateEnroll('cred-A')
    removeBioVaultEntry('cred-A')
    expect(localStorageStub.getItem(V2)).toBeNull()
  })

  it('clearAllBioVaults menghapus map per-credential (nuke/panic wipe)', () => {
    simulateEnroll('cred-A')

    clearAllBioVaults()

    expect(localStorageStub.getItem(V2)).toBeNull()
    expect(hasAnyBioVault()).toBe(false)
  })

  it('hasAnyBioVault: false saat kosong, true saat ada credential v2', () => {
    expect(hasAnyBioVault()).toBe(false)
    simulateEnroll('cred-A')
    expect(hasAnyBioVault()).toBe(true)
  })

  it('salt PRF per-credential ikut tersimpan dan tidak hilang saat entry lain dihapus', () => {
    localStorageStub.setItem(V2, JSON.stringify({
      'cred-new': { ciphertext: 'ct-new', iv: 'iv-new', salt: 'c2FsdC1uZXc=' },
      'cred-old': { ciphertext: 'ct-old', iv: 'iv-old' },
    }))

    removeBioVaultEntry('cred-old')

    const map = JSON.parse(localStorageStub.getItem(V2)!)
    expect(map['cred-new'].salt).toBe('c2FsdC1uZXc=')
  })
})

describe('deteksi dukungan WebAuthn', () => {
  it('tidak mensyaratkan isConditionalMediationAvailable (tidak relevan untuk PRF)', () => {
    vi.stubGlobal('PublicKeyCredential', {
      isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
    })
    expect(browserSupportsWebAuthn()).toBe(true)

    vi.stubGlobal('PublicKeyCredential', undefined)
    expect(browserSupportsWebAuthn()).toBe(false)

    vi.unstubAllGlobals()
  })
})
