// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

const PENDING_KEY = 'nyx_push_pending';

export const PUSH_VERIFY_STATE_EVENT = 'nyx-push-verify-state';

function broadcast(): void {
  window.dispatchEvent(new Event(PUSH_VERIFY_STATE_EVENT));
}

export function isPushVerificationPending(): boolean {
  return localStorage.getItem(PENDING_KEY) === 'true';
}

export function markPushVerificationPending(): void {
  localStorage.setItem(PENDING_KEY, 'true');
  broadcast();
}

export function markPushVerified(): void {
  localStorage.removeItem(PENDING_KEY);
  broadcast();
}
