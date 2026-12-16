// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import sodium from 'libsodium-wrappers'

let sodiumInstance: typeof sodium | null = null

export async function getSodium (): Promise<typeof sodium> {
  if (sodiumInstance) {
    return sodiumInstance
  }
  await sodium.ready
  sodiumInstance = sodium
  return sodium
}
