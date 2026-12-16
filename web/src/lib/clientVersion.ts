// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export const CLIENT_VERSION_HEADER = 'x-nyx-client-version';

export const CLIENT_VERSION_VALUE = __APP_VERSION__;

export function clientVersionHeaders(): Record<string, string> {
  return { [CLIENT_VERSION_HEADER]: CLIENT_VERSION_VALUE };
}
