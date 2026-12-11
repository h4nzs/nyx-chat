// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { useEffect, useMemo } from 'react';
import { subscribeConversationPresence } from '@lib/presenceChannel';

/** Presence/typing for one open conversation. */
export function usePresenceChannel(conversationId: string | null | undefined): void {
  useEffect(() => {
    if (!conversationId) return;
    return subscribeConversationPresence(conversationId);
  }, [conversationId]);
}

/** Presence for every conversation currently visible in a list. */
export function usePresenceChannels(conversationIds: Array<string | undefined | null>): void {
  const key = useMemo(
    () => Array.from(new Set(conversationIds.filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    ))).sort().join(','),
    [conversationIds],
  );

  useEffect(() => {
    const ids = key ? key.split(',') : [];
    const releases = ids.map((id) => subscribeConversationPresence(id));
    return () => {
      for (const release of releases) release();
    };
  }, [key]);
}
