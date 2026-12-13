// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { api } from './api';
import { getBrowserFingerprint } from '../utils/fingerprint';

export const LINK_TOKEN_QUERY_PARAM = 't';

export const LINK_SECRET_HASH_PARAM = 's';

export const LINK_SIGNER_PIN_HASH_PARAM = 'k';

const LINK_SECRET_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export type DeviceLinkState = 'pending' | 'approved' | 'expired';

export interface DeviceLinkClaimInput {
  token: string;
  pqPublicKey: string;
  signingKeyV2: string;
  encryptedPrivateKey: string;
  deviceName?: string;
  linkTag: string;
}

export interface DeviceLinkClaimResult {
  pendingId: string;
}

export interface DeviceLinkCompletion {
  deviceId: string;
  usernameHash: string;
}

export function buildDeviceLinkUrl(
  origin: string,
  linkingToken: string,
  linkSecret: string,
  signerKeyPin?: string
): string {
  const base = `${origin.replace(/\/$/, '')}/link?${LINK_TOKEN_QUERY_PARAM}=${encodeURIComponent(linkingToken)}#${LINK_SECRET_HASH_PARAM}=${encodeURIComponent(linkSecret)}`;
  return signerKeyPin
    ? `${base}&${LINK_SIGNER_PIN_HASH_PARAM}=${encodeURIComponent(signerKeyPin)}`
    : base;
}

export function parseDeviceLinkSignerPin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;

  const hashText = value.startsWith('#') ? value.slice(1) : value;
  if (!value.includes('?') && !value.includes('://') && !value.startsWith('/')) {
    const pin = new URLSearchParams(hashText).get(LINK_SIGNER_PIN_HASH_PARAM)?.trim();
    return pin && LINK_SECRET_FORMAT.test(pin) ? pin : null;
  }

  try {
    const url = new URL(value, 'https://nyx.invalid');
    const pin = new URLSearchParams(url.hash.replace(/^#/, '')).get(LINK_SIGNER_PIN_HASH_PARAM)?.trim();
    return pin && LINK_SECRET_FORMAT.test(pin) ? pin : null;
  } catch {
    return null;
  }
}

export function parseDeviceLinkSecret(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;

  const hashText = value.startsWith('#') ? value.slice(1) : value;
  if (!value.includes('?') && !value.includes('://') && !value.startsWith('/')) {
    const secret = new URLSearchParams(hashText).get(LINK_SECRET_HASH_PARAM)?.trim();
    return secret && LINK_SECRET_FORMAT.test(secret) ? secret : null;
  }

  try {
    const url = new URL(value, 'https://nyx.invalid');
    const secret = new URLSearchParams(url.hash.replace(/^#/, '')).get(LINK_SECRET_HASH_PARAM)?.trim();
    return secret && LINK_SECRET_FORMAT.test(secret) ? secret : null;
  } catch {
    return null;
  }
}

export function parseDeviceLinkToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  const looksLikeLink = hasScheme || value.startsWith('/') || value.includes('?');
  if (looksLikeLink) {
    try {
      const url = new URL(value, 'https://nyx.invalid');
      const fromQuery = url.searchParams.get(LINK_TOKEN_QUERY_PARAM);
      const parsed = fromQuery?.trim();
      return parsed ? parsed : null;
    } catch {
      return null;
    }
  }

  return value;
}

export async function claimDeviceLink(input: DeviceLinkClaimInput): Promise<DeviceLinkClaimResult> {
  const fingerprint = await getBrowserFingerprint();
  return api<DeviceLinkClaimResult>('/api/auth/link/claim', {
    method: 'POST',
    headers: { 'X-Nyx-Fingerprint': fingerprint },
    body: JSON.stringify(input),
  });
}

export type DeviceLinkHistoryStatus = 'none' | 'preparing' | 'ready';

export interface DeviceLinkStatus {
  state: DeviceLinkState;
  history: DeviceLinkHistoryStatus;
}

export async function getDeviceLinkStatus(pendingId: string): Promise<DeviceLinkStatus> {
  const res = await api<{ state?: DeviceLinkState; history?: DeviceLinkHistoryStatus }>(
    `/api/auth/link/status/${encodeURIComponent(pendingId)}`
  );
  const state = res?.state;
  const history = res?.history;
  return {
    state: state === 'approved' || state === 'expired' ? state : 'pending',
    history: history === 'preparing' || history === 'ready' ? history : 'none',
  };
}

export async function approveDeviceLink(
  pendingId: string,
  options: { expectHistory?: boolean } = {}
): Promise<{ deviceId: string }> {
  return api<{ deviceId: string }>('/api/auth/link/approve', {
    method: 'POST',
    body: JSON.stringify({
      pendingId,
      ...(options.expectHistory ? { expectHistory: true } : {}),
    }),
  });
}

export async function denyDeviceLink(pendingId: string): Promise<void> {
  await api('/api/auth/link/deny', {
    method: 'POST',
    body: JSON.stringify({ pendingId }),
  });
}

export async function completeDeviceLink(
  pendingId: string,
  password: string
): Promise<DeviceLinkCompletion> {
  return api<DeviceLinkCompletion>('/api/auth/link/complete', {
    method: 'POST',
    body: JSON.stringify({ pendingId, password }),
  });
}
