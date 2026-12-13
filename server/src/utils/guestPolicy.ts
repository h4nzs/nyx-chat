// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Guest identity is free, so these limits apply to data, not to the login form.
import { isEphemeralGuestSubject } from './sessionUtils.js'

export const MAX_RECIPIENTS = 500;

export const GUEST_MAX_RECIPIENTS = 2;

export const GUEST_CHAT_RATE_LIMIT = { limit: 20, windowSeconds: 60 } as const;

export const BURNER_EVENT_RATE_LIMIT = { limit: 30, windowSeconds: 60 } as const;

export function maxRecipientsFor (userId: string): number {
  return isEphemeralGuestSubject(userId) ? GUEST_MAX_RECIPIENTS : MAX_RECIPIENTS;
}
