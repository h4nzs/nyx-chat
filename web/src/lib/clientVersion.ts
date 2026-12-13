// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const CLIENT_VERSION_HEADER = 'x-nyx-client-version';

export const CLIENT_VERSION_VALUE = __APP_VERSION__;

export function clientVersionHeaders(): Record<string, string> {
  return { [CLIENT_VERSION_HEADER]: CLIENT_VERSION_VALUE };
}
