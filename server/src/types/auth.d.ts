// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export interface AuthPayload {
  id: string;
  role?: string;
  deviceId?: string;
  jti?: string;
}

export type AuthJwtPayload = AuthPayload;
