// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { useEffect } from 'react';
import { subscribeConversationPresence } from '@lib/presenceChannel';

// Each channel is a held long poll, so only the open conversation may subscribe or the API budget runs out.
export function usePresenceChannel(conversationId: string | null | undefined): void {
  useEffect(() => {
    if (!conversationId) return;
    return subscribeConversationPresence(conversationId);
  }, [conversationId]);
}
