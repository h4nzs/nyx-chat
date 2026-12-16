// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { isPqSealV2 } from '@nyx/shared';
import { worker_pq_box_seal_v2, worker_pq_box_seal_v2_open } from './crypto-worker-proxy';

export async function sealForDevice(
  message: Uint8Array | string,
  pqPublicKey: Uint8Array
): Promise<Uint8Array> {
  return worker_pq_box_seal_v2(message, pqPublicKey);
}

export async function openSealedForDevice(
  sealed: Uint8Array,
  pqPrivateKey: Uint8Array
): Promise<Uint8Array> {
  if (!isPqSealV2(sealed)) {
    throw new Error('sealed box v1 is no longer supported (PQ-only)');
  }
  return worker_pq_box_seal_v2_open(sealed, pqPrivateKey);
}
