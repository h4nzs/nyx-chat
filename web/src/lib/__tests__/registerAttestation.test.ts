// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

const { apiMock, startRegistrationMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  startRegistrationMock: vi.fn()
}))

vi.mock('../api', () => ({
  api: apiMock,
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      message: string
    ) {
      super(message)
      this.name = 'ApiError'
    }
  }
}))

vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: startRegistrationMock
}))

import { ApiError } from '../api'
import {
  ATTESTATION_NO_PLATFORM_AUTHENTICATOR,
  ATTESTATION_UNSUPPORTED_DEVICE,
  attestationErrorKey,
  createRegistrationAttestation,
  isAttestationRequiredError,
  isDeviceUnattestableError
} from '../registerAttestation'

const CHALLENGE = 'Y2hhbGxlbmdlLWJhc2U2NHVybC1jaGFsbGVuZ2U'

beforeEach(() => {
  apiMock.mockReset()
  startRegistrationMock.mockReset()
  Object.defineProperty(navigator, 'credentials', { value: {}, configurable: true })
})

describe('isAttestationRequiredError', () => {
  it('only 428 / ATTESTATION_REQUIRED is treated as an attestation request', () => {
    expect(isAttestationRequiredError(new ApiError(428, 'ATTESTATION_REQUIRED'))).toBe(true)
    expect(isAttestationRequiredError(new Error('ATTESTATION_REQUIRED'))).toBe(true)
    expect(
      isAttestationRequiredError(
        new ApiError(403, 'ATTESTATION_REJECTED: NOT_HARDWARE_ATTESTATION')
      )
    ).toBe(false)
    expect(isAttestationRequiredError(new ApiError(429, 'REGISTRATION_BURST_LIMIT'))).toBe(false)
    expect(isAttestationRequiredError(new Error('network'))).toBe(false)
    expect(isAttestationRequiredError(undefined)).toBe(false)
  })
})

describe('createRegistrationAttestation', () => {
  it('fetches options from the server then runs the ceremony with those options', async () => {
    apiMock.mockResolvedValueOnce({
      challenge: CHALLENGE,
      rp: { id: 'app.example.test' },
      pubKeyCredParams: []
    })
    startRegistrationMock.mockResolvedValueOnce({
      id: 'cred-id',
      rawId: 'cred-id',
      type: 'public-key',
      response: {}
    })

    const result = await createRegistrationAttestation()

    expect(apiMock).toHaveBeenCalledWith('/api/auth/register/attestation-options', {
      method: 'POST'
    })
    expect(startRegistrationMock).toHaveBeenCalledTimes(1)
    const ceremonyArg = (startRegistrationMock.mock.calls[0] ?? [])[0] as
      | { optionsJSON: { challenge: string } }
      | undefined
    expect(ceremonyArg?.optionsJSON.challenge).toBe(CHALLENGE)
    expect(result.challenge).toBe(CHALLENGE)
    expect(result.response).toMatchObject({ id: 'cred-id' })
  })

  it('options without a challenge → fails clearly (sends no empty proof)', async () => {
    apiMock.mockResolvedValueOnce({ rp: { id: 'app.example.test' } })
    await expect(createRegistrationAttestation()).rejects.toThrow('ATTESTATION_OPTIONS_INVALID')
    expect(startRegistrationMock).not.toHaveBeenCalled()
  })

  it('device without navigator.credentials → ATTESTATION_UNSUPPORTED_DEVICE', async () => {
    Object.defineProperty(navigator, 'credentials', { value: undefined, configurable: true })
    await expect(createRegistrationAttestation()).rejects.toThrow(ATTESTATION_UNSUPPORTED_DEVICE)
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('platform policy without a platform authenticator → fails before the ceremony', async () => {
    Object.defineProperty(globalThis, 'PublicKeyCredential', {
      value: undefined,
      configurable: true
    })
    apiMock.mockResolvedValueOnce({
      challenge: CHALLENGE,
      authenticatorSelection: { authenticatorAttachment: 'platform' }
    })

    await expect(createRegistrationAttestation()).rejects.toThrow(
      ATTESTATION_NO_PLATFORM_AUTHENTICATOR
    )
    expect(startRegistrationMock).not.toHaveBeenCalled()
  })

  it('isUserVerifyingPlatformAuthenticatorAvailable() false → fails before the ceremony', async () => {
    Object.defineProperty(globalThis, 'PublicKeyCredential', {
      value: { isUserVerifyingPlatformAuthenticatorAvailable: async () => false },
      configurable: true
    })
    apiMock.mockResolvedValueOnce({
      challenge: CHALLENGE,
      authenticatorSelection: { authenticatorAttachment: 'platform' }
    })

    await expect(createRegistrationAttestation()).rejects.toThrow(
      ATTESTATION_NO_PLATFORM_AUTHENTICATOR
    )
    expect(startRegistrationMock).not.toHaveBeenCalled()
  })

  it('platform available → the ceremony still runs', async () => {
    Object.defineProperty(globalThis, 'PublicKeyCredential', {
      value: { isUserVerifyingPlatformAuthenticatorAvailable: async () => true },
      configurable: true
    })
    apiMock.mockResolvedValueOnce({
      challenge: CHALLENGE,
      authenticatorSelection: { authenticatorAttachment: 'platform' }
    })
    startRegistrationMock.mockResolvedValueOnce({ id: 'cred-id' })

    const result = await createRegistrationAttestation()

    expect(startRegistrationMock).toHaveBeenCalledTimes(1)
    expect(result.challenge).toBe(CHALLENGE)
  })
})

describe('isDeviceUnattestableError', () => {
  it('only device capability failures, not user cancellation', () => {
    expect(isDeviceUnattestableError(new Error(ATTESTATION_NO_PLATFORM_AUTHENTICATOR))).toBe(true)
    expect(isDeviceUnattestableError(new Error(ATTESTATION_UNSUPPORTED_DEVICE))).toBe(true)
    expect(isDeviceUnattestableError(new Error('WebAuthn is not supported in this browser'))).toBe(
      true
    )

    const cancelled = new Error('The operation either timed out or was not allowed.')
    cancelled.name = 'NotAllowedError'
    expect(isDeviceUnattestableError(cancelled)).toBe(false)
    expect(isDeviceUnattestableError(new Error('ATTESTATION_CHALLENGE_INVALID'))).toBe(false)
  })
})

describe('attestationErrorKey', () => {
  it('maps server rejection to the right i18n key', () => {
    expect(attestationErrorKey(new Error(ATTESTATION_UNSUPPORTED_DEVICE))).toBe(
      'registration_attestation_unsupported'
    )
    expect(attestationErrorKey(new Error('ATTESTATION_CHALLENGE_INVALID'))).toBe(
      'registration_attestation_expired'
    )
    expect(attestationErrorKey(new Error('ATTESTATION_INVALID'))).toBe(
      'registration_attestation_invalid'
    )
    expect(attestationErrorKey(new Error('ATTESTATION_REJECTED: NOT_HARDWARE_ATTESTATION'))).toBe(
      'registration_attestation_hardware_required'
    )
    expect(
      attestationErrorKey(new Error('ATTESTATION_REJECTED: SELF_ATTESTATION_NOT_ALLOWED'))
    ).toBe('registration_attestation_hardware_required')
    expect(
      attestationErrorKey(new Error('ATTESTATION_REJECTED: SYNCED_AUTHENTICATOR_NOT_ALLOWED'))
    ).toBe('registration_attestation_hardware_required')
    expect(attestationErrorKey(new Error('ATTESTATION_REJECTED: USER_VERIFICATION_REQUIRED'))).toBe(
      'registration_attestation_user_verification'
    )
    expect(attestationErrorKey(new Error('something else'))).toBe(
      'registration_attestation_invalid'
    )
  })

  it('a device without a platform authenticator has its own message', () => {
    expect(attestationErrorKey(new Error(ATTESTATION_NO_PLATFORM_AUTHENTICATOR))).toBe(
      'registration_attestation_no_platform'
    )
  })

  it('NotAllowedError (cancelled/timeout) is not a generic "verification failed" generic', () => {
    const cancelled = new Error('The request is not allowed by the user agent…')
    cancelled.name = 'NotAllowedError'
    expect(attestationErrorKey(cancelled)).toBe('registration_attestation_cancelled')
  })
})
