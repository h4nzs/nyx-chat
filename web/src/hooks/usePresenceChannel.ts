// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect } from 'react';
import { subscribeConversationPresence } from '@lib/presenceChannel';

// Each channel is a held long poll, so only the open conversation may subscribe or the API budget runs out.
export function usePresenceChannel(conversationId: string | null | undefined): void {
  useEffect(() => {
    if (!conversationId) return;
    return subscribeConversationPresence(conversationId);
  }, [conversationId]);
}
