// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { api, ApiError } from './api';

export const ATTESTATION_REQUIRED_STATUS = 428;

export const ATTESTATION_UNSUPPORTED_DEVICE = 'ATTESTATION_UNSUPPORTED_DEVICE';

export const ATTESTATION_NO_PLATFORM_AUTHENTICATOR = 'ATTESTATION_NO_PLATFORM_AUTHENTICATOR';

export interface RegistrationAttestation {
  challenge: string;
  response: unknown;
}

export function isAttestationRequiredError(error: unknown): boolean {
  if (error instanceof ApiError && error.status === ATTESTATION_REQUIRED_STATUS) return true;
  return error instanceof Error && error.message.includes('ATTESTATION_REQUIRED');
}

type PlatformAuthenticatorProbe = {
  isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>;
};

async function hasUserVerifyingPlatformAuthenticator(): Promise<boolean> {
  const ctor = (globalThis as { PublicKeyCredential?: PlatformAuthenticatorProbe }).PublicKeyCredential;
  if (!ctor || typeof ctor.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') return false;
  try {
    return await ctor.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

export async function createRegistrationAttestation(): Promise<RegistrationAttestation> {
  if (typeof navigator === 'undefined' || !navigator.credentials) {
    throw new Error(ATTESTATION_UNSUPPORTED_DEVICE);
  }

  const options = await api<{ challenge?: unknown } & Record<string, unknown>>(
    '/api/auth/register/attestation-options',
    { method: 'POST' }
  );
  if (typeof options.challenge !== 'string' || options.challenge.length === 0) {
    throw new Error('ATTESTATION_OPTIONS_INVALID');
  }

  const attachment = (
    options as { authenticatorSelection?: { authenticatorAttachment?: unknown } }
  ).authenticatorSelection?.authenticatorAttachment;
  if (attachment === 'platform' && !(await hasUserVerifyingPlatformAuthenticator())) {
    throw new Error(ATTESTATION_NO_PLATFORM_AUTHENTICATOR);
  }

  const { startRegistration } = await import('@simplewebauthn/browser');
  const response = await startRegistration({ optionsJSON: options as never });

  return { challenge: options.challenge, response };
}

export function isDeviceUnattestableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes(ATTESTATION_NO_PLATFORM_AUTHENTICATOR) ||
    message.includes(ATTESTATION_UNSUPPORTED_DEVICE) ||
    message.includes('WebAuthn is not supported')
  );
}

export function attestationErrorKey(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const name = (error as { name?: unknown } | null)?.name;

  if (message.includes(ATTESTATION_NO_PLATFORM_AUTHENTICATOR)) return 'registration_attestation_no_platform';
  if (message.includes(ATTESTATION_UNSUPPORTED_DEVICE)) return 'registration_attestation_unsupported';
  if (message.includes('ATTESTATION_CHALLENGE_INVALID')) return 'registration_attestation_expired';
  if (message.includes('ATTESTATION_INVALID')) return 'registration_attestation_invalid';
  if (
    message.includes('NOT_HARDWARE_ATTESTATION') ||
    message.includes('SELF_ATTESTATION_NOT_ALLOWED') ||
    message.includes('ATTESTATION_FORMAT_NOT_ALLOWED') ||
    message.includes('SYNCED_AUTHENTICATOR_NOT_ALLOWED') ||
    message.includes('AAGUID_BLOCKED') ||
    message.includes('CHAIN_TOO_SHORT') ||
    message.includes('CHAIN_NOT_LINKED') ||
    message.includes('CHAIN_UNPARSEABLE') ||
    message.includes('TOP_NOT_SELF_SIGNED') ||
    message.includes('ROOT_NOT_TRUSTED') ||
    message.includes('PINNED_ROOT_UNPARSEABLE') ||
    message.includes('CERTIFICATE_EXPIRED') ||
    message.includes('CERTIFICATE_NOT_YET_VALID') ||
    message.includes('LEAF_IS_CA') ||
    message.includes('TPM_AIK_EKU_MISSING')
  ) {
    return 'registration_attestation_hardware_required';
  }
  if (message.includes('USER_VERIFICATION_REQUIRED')) return 'registration_attestation_user_verification';
  if (name === 'NotAllowedError') return 'registration_attestation_cancelled';
  return 'registration_attestation_invalid';
}
