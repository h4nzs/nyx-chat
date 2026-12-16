// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { AuthPayload } from './auth';

declare module 'socket.io' {
  interface Socket {
    user?: AuthPayload;
    announcedCapabilities?: string[];
  }
}
