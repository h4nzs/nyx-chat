// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { MAX_MESSAGE_TTL_SECONDS } from '@nyx/shared';

export const RECEIPT_TTL_MS = MAX_MESSAGE_TTL_SECONDS * 1000;

export const MAX_RECEIPT_CIPHERTEXT = 16 * 1024;

export const MAX_RECEIPTS_PAGE = 200;

export const MAX_RECEIPT_IDS = 100;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

// Shape check only: the server cannot and must not inspect the plaintext.
export function isReceiptCiphertext(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_RECEIPT_CIPHERTEXT
    && BASE64URL.test(value);
}

export function receiptExpiry(createdAt: Date): Date {
  return new Date(createdAt.getTime() + RECEIPT_TTL_MS);
}
