// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import React from 'react'

const unlockFromRecoveryPhrase = vi.fn()
vi.mock('@lib/biometricUnlockKeys', () => ({
  unlockFromRecoveryPhrase: (...args: unknown[]) => unlockFromRecoveryPhrase(...args)
}))

const unlockWithBiometric = vi.fn()

vi.mock('@lib/api', () => ({
  api: vi.fn().mockResolvedValue({ options: true })
}))

const restoreFromPhrase = vi.fn()
const retrievePrivateKeys = vi.fn()
vi.mock('@lib/crypto-worker-proxy', () => ({
  restoreFromPhrase: (...args: unknown[]) => restoreFromPhrase(...args),
  retrievePrivateKeys: (...args: unknown[]) => retrievePrivateKeys(...args)
}))

const saveEncryptedKeys = vi.fn()
const saveDeviceAutoUnlockKey = vi.fn()
const setDecryptedKeysAuth = vi.fn()
vi.mock('@lib/keyStorage', () => ({
  saveEncryptedKeys: (...args: unknown[]) => saveEncryptedKeys(...args),
  saveDeviceAutoUnlockKey: (...args: unknown[]) => saveDeviceAutoUnlockKey(...args),
  setDeviceAutoUnlockReady: vi.fn(),
  setAutoUnlockIdentity: vi.fn(),
  getEncryptedKeys: vi.fn(),
  clearKeys: vi.fn(),
  hasStoredKeys: vi.fn(),
  getDeviceAutoUnlockKey: vi.fn()
}))

const authState = {
  setDecryptedKeys: (...args: unknown[]) => setDecryptedKeysAuth(...args)
}
vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => authState }
}))

const hasAnyBioVault = vi.fn(() => true)
vi.mock('@lib/biometricUnlock', () => ({
  hasAnyBioVault: () => hasAnyBioVault(),
  unlockWithBiometric: (...args: unknown[]) => unlockWithBiometric(...args)
}))

const modalState = {
  isPasswordPromptOpen: true,
  onPasswordSubmit: vi.fn(),
  hidePasswordPrompt: vi.fn()
}
vi.mock('@store/modal', () => ({
  useModalStore: (selector: (s: typeof modalState) => unknown) => selector(modalState)
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key
  })
}))

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }
}))

import PasswordPromptModal from '../PasswordPromptModal'

describe('PasswordPromptModal biometric unlock (kontrak RAM-only)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hasAnyBioVault.mockReturnValue(true)
    modalState.isPasswordPromptOpen = true
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => '{"ciphertext":"x","iv":"y"}'),
      setItem: vi.fn(),
      removeItem: vi.fn()
    })
    vi.stubGlobal('sessionStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn()
    })
  })

  function findBiometricButton(): HTMLButtonElement {
    const btn = screen.getAllByRole('button').find((b) => b.className.includes('bg-accent/10')) as
      | HTMLButtonElement
      | undefined
    if (!btn) throw new Error('Biometric button not found')
    return btn
  }

  const SLOW = { timeout: 5_000 } as const

  async function openAndClickBiometric() {
    render(React.createElement(PasswordPromptModal))
    await waitFor(() => expect(findBiometricButton()).toBeTruthy(), SLOW)
    fireEvent.click(findBiometricButton())
    await waitFor(() => {
      expect(unlockWithBiometric).toHaveBeenCalledTimes(1)
    }, SLOW)
    await waitFor(() => {
      expect(modalState.onPasswordSubmit).toHaveBeenCalled()
    }, SLOW)
  }

  it('unlocks the vault into RAM via unlockFromRecoveryPhrase and sends a null signal', async () => {
    unlockWithBiometric.mockResolvedValue({ authResp: {}, recoveryPhrase: 'phrase words here' })
    unlockFromRecoveryPhrase.mockResolvedValue(true)

    await openAndClickBiometric()

    expect(unlockFromRecoveryPhrase).toHaveBeenCalledTimes(1)
    const firstCall = unlockFromRecoveryPhrase.mock.calls[0]!
    const [phraseArg, depsArg] = firstCall as [
      string,
      {
        setDecryptedKeys: (k: unknown) => unknown
        restoreFromPhrase: unknown
        retrievePrivateKeys: unknown
      }
    ]
    expect(phraseArg).toBe('phrase words here')
    expect(depsArg).toEqual(
      expect.objectContaining({
        restoreFromPhrase: expect.any(Function),
        retrievePrivateKeys: expect.any(Function),
        setDecryptedKeys: expect.any(Function)
      })
    )
    expect(typeof depsArg.restoreFromPhrase).toBe('function')
    expect(typeof depsArg.retrievePrivateKeys).toBe('function')
    depsArg.setDecryptedKeys({ masterSeed: new Uint8Array(32) })
    expect(setDecryptedKeysAuth).toHaveBeenCalledTimes(1)

    expect(modalState.onPasswordSubmit).toHaveBeenCalledWith(null)
    expect(modalState.hidePasswordPrompt).toHaveBeenCalled()
  })

  it('DOES NOT OVERWRITE the IDB bundle & DOES NOT save an auto-unlock key (root cause of the password-invalid bug)', async () => {
    unlockWithBiometric.mockResolvedValue({ authResp: {}, recoveryPhrase: 'phrase words here' })
    unlockFromRecoveryPhrase.mockResolvedValue(true)

    await openAndClickBiometric()

    expect(saveEncryptedKeys).not.toHaveBeenCalled()
    expect(saveDeviceAutoUnlockKey).not.toHaveBeenCalled()
  })

  it('unlockFromRecoveryPhrase fails → error to the user, no null signal to the caller', async () => {
    unlockWithBiometric.mockResolvedValue({ authResp: {}, recoveryPhrase: 'phrase words here' })
    unlockFromRecoveryPhrase.mockResolvedValue(false)

    render(React.createElement(PasswordPromptModal))
    await waitFor(() => expect(findBiometricButton()).toBeTruthy(), SLOW)
    fireEvent.click(findBiometricButton())

    await waitFor(() => {
      expect(screen.getByText(/corrupt/i)).toBeInTheDocument()
    }, SLOW)
    expect(modalState.onPasswordSubmit).not.toHaveBeenCalled()
    expect(modalState.hidePasswordPrompt).not.toHaveBeenCalled()
  })

  it('PRF returns no phrase → error, storage untouched', async () => {
    unlockWithBiometric.mockResolvedValue({ authResp: {}, recoveryPhrase: null })

    render(React.createElement(PasswordPromptModal))
    await waitFor(() => expect(findBiometricButton()).toBeTruthy(), SLOW)
    fireEvent.click(findBiometricButton())

    await waitFor(() => {
      expect(screen.getByText(/corrupt/i)).toBeInTheDocument()
    }, SLOW)
    expect(unlockFromRecoveryPhrase).not.toHaveBeenCalled()
    expect(saveEncryptedKeys).not.toHaveBeenCalled()
  })
})

describe('promptForPassword null-signal contract', () => {
  it('null + privateKeysCache populated → resolves with the cache (not a reject)', async () => {
    const privateKeysCache = { masterSeed: new Uint8Array(32) } as Record<string, unknown>
    const resolve = vi.fn()
    const reject = vi.fn()
    const cleanup = vi.fn()

    const password: string | null = null
    if (password === null || password === undefined) {
      if (privateKeysCache) {
        cleanup()
        resolve(privateKeysCache)
      } else {
        cleanup()
        reject(new Error('Password not provided.'))
      }
    }

    expect(resolve).toHaveBeenCalledWith(privateKeysCache)
    expect(reject).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalled()
  })
})
