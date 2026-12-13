// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Every bundle upload rewrites device.encryptedPrivateKey, or a new device restores a stale identity.

import { ApiError } from './errors.js';

export const ENCRYPTED_KEYS_MAX_LENGTH = 100_000;

export const validateEncryptedPrivateKeysPayload = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > ENCRYPTED_KEYS_MAX_LENGTH) {
    throw new ApiError(400, 'encryptedPrivateKeys must be a non-empty base64 string.');
  }
  return value;
};

export const toEncryptedPrivateKeyPatch = (encryptedPrivateKeys: string) => ({
  encryptedPrivateKey: Buffer.from(encryptedPrivateKeys, 'utf8'),
});
