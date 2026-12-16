// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export function groupPlaintextSenderMismatch(
  plaintext: string,
  verifiedSenderUserId?: string,
): boolean {
  if (!verifiedSenderUserId) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const claimed = (parsed as { senderId?: unknown }).senderId;
  return typeof claimed === 'string' && claimed !== verifiedSenderUserId;
}
