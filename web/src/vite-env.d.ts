// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/// <reference types="vite/client" />

declare module 'libsodium-wrappers';
declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  readonly VITE_API_URL: string;
  readonly VITE_TRANSPORT_URL: string;
  readonly VITE_TRANSPORT_CERT_HASH: string;
  readonly VITE_OHTTP_TOKEN_MODE?: string;
  readonly VITE_PIR_OPRF_ENABLED?: string;
  readonly VITE_PIR_ENABLED?: string;
  // ML-DSA-65 public key per manifest server: JSON { "a": "<base64url>" }.
  readonly VITE_PIR_MANIFEST_KEYS?: string;
  // OHTTP relays, one per PIR server, comma separated.
  readonly VITE_PIR_RELAYS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  [key: `sys_key_req_reply_${string}`]: number | undefined;
  [key: `last_repair_history_${string}`]: number | undefined;
  [key: `last_repair_${string}`]: number | undefined;
  _nyxBlobCache?: Map<string, string>;
}

interface Navigator {
  deviceMemory?: number;
}
