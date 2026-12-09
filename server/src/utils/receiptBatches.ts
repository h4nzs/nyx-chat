// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 A] Receipt batch wire rules.
 *
 * A receipt batch is one encrypted payload per reader acknowledgement batch:
 * `{ reader, status, readAt, messageIds }` sealed with the conversation key
 * (the group key, or the 1:1 message session key). The server stores the
 * ciphertext and a peppered per-conversation reader tag, so it cannot tell
 * which messages were acknowledged, and it no longer keeps one row per
 * message and reader.
 *
 * The client chunks by the same `MAX_RECEIPT_IDS` value that the old status
 * batch used. The ciphertext cap is larger than one message because a batch
 * carries up to 100 opaque message IDs.
 */

import { MAX_MESSAGE_TTL_SECONDS } from '@nyx/shared';

/** How long an offline sender can fetch a receipt batch (same as message TTL). */
export const RECEIPT_TTL_MS = MAX_MESSAGE_TTL_SECONDS * 1000;

/** Base64url envelope for 100 message IDs plus the reader pseudonym. */
export const MAX_RECEIPT_CIPHERTEXT = 16 * 1024;

/** Page size for `GET /api/messages/:conversationId/receipts`. */
export const MAX_RECEIPTS_PAGE = 200;

/** One page must stay under the ciphertext cap; mirrors the client chunk size. */
export const MAX_RECEIPT_IDS = 100;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Shape check only: the server cannot and must not inspect the plaintext. */
export function isReceiptCiphertext(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_RECEIPT_CIPHERTEXT
    && BASE64URL.test(value);
}

/** Expiry is derived from the bucketed creation time, as for messages. */
export function receiptExpiry(createdAt: Date): Date {
  return new Date(createdAt.getTime() + RECEIPT_TTL_MS);
}
