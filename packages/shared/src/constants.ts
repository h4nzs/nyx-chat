// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export const LIMITS = {
  RATE_LIMITS: {
    MESSAGES_PER_MINUTE: {
      UNVERIFIED: 5,
      FREE: 50
    }
  },
  GROUP_CAPACITY: {
    UNVERIFIED: 0,
    FREE: 500
  },
  FILE_UPLOAD: {
    UNVERIFIED: 0, // In bytes
    FREE: 500 * 1024 * 1024, // 500 MB
    AVATAR: 5 * 1024 * 1024 // 5 MB
  }
};
