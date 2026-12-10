// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 G] Push verification state, kept on the device.
 *
 * A new push endpoint receives nothing until it answers the one-time challenge
 * push. The server sets `verifiedAt` only then, and removes an unverified row
 * after 24 hours. The client cannot read that column, so it tracks the same
 * window locally: pending from the moment the user turns notifications on,
 * cleared when the always-mounted shell answers the challenge in `App.tsx`.
 *
 * If the challenge never arrives (socket closed, no VAPID keys, Redis down) the
 * flag stays set and Settings says the device is still waiting instead of
 * claiming notifications work.
 */

const PENDING_KEY = 'nyx_push_pending';

/** Same-tab signal: a plain `storage` event does not fire in the tab that set it. */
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
