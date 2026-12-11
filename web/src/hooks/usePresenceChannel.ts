// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { useEffect } from 'react';
import { subscribeConversationPresence } from '@lib/presenceChannel';

/**
 * Presence/typing for one open conversation. Only the conversation on screen
 * polls: each channel is a held long poll, so subscribing the whole inbox would
 * exhaust the shared API budget (and make send/history answer 429).
 */
export function usePresenceChannel(conversationId: string | null | undefined): void {
  useEffect(() => {
    if (!conversationId) return;
    return subscribeConversationPresence(conversationId);
  }, [conversationId]);
}
