// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/43 §43.3.2] Sender attribution for group messages.
 *
 * A group wrapper is signed with the sender's own ML-DSA-65 key, but the
 * pseudonym it claims is chosen by the client. The receiver state binds the
 * pseudonym to an account verified from a v5 distribution envelope
 * (`senderUserId`); the decrypted plaintext carries the real author id. When
 * those two disagree the signature is valid but the attribution is forged — a
 * member signing under its own key while claiming someone else's pseudonym.
 *
 * Kept as a pure helper (no worker/store imports) so the rule is unit-testable.
 */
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
