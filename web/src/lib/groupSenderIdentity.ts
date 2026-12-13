// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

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
