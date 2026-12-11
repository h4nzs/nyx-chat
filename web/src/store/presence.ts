import { create } from 'zustand';
import { asConversationId } from '@nyx/shared';
import { useConversationStore } from './conversation';

export interface PresenceMember {
  userId: string;
  tag: string;
}

export interface PresenceEvent {
  type: 'join' | 'leave' | 'typing';
  tag: string;
  isTyping?: boolean;
}

type TypingIndicator = {
  id: string;
  conversationId: string;
  isTyping: boolean;
};

interface ChannelPresence {
  members: PresenceMember[];
  onlineTags: Set<string>;
  typingTags: Set<string>;
}

type State = {
  channels: Record<string, ChannelPresence>;
  onlineUsers: Set<string>;
  typingIndicators: TypingIndicator[];
  applySnapshot: (conversationId: string, members: PresenceMember[], onlineTags: string[]) => void;
  applyEvents: (conversationId: string, events: PresenceEvent[]) => void;
  applyOnline: (conversationId: string, onlineTags: string[]) => void;
  removeChannel: (conversationId: string) => void;
  clear: () => void;
};

function channelFor(state: State, conversationId: string): ChannelPresence {
  return state.channels[conversationId] ?? {
    members: [],
    onlineTags: new Set<string>(),
    typingTags: new Set<string>(),
  };
}

/** Derive the legacy UI shapes (union online users, per-conversation typing). */
function derived(channels: Record<string, ChannelPresence>): {
  onlineUsers: Set<string>;
  typingIndicators: TypingIndicator[];
} {
  const onlineUsers = new Set<string>();
  const typingIndicators: TypingIndicator[] = [];
  for (const [conversationId, channel] of Object.entries(channels)) {
    const byTag = new Map(channel.members.map((member) => [member.tag, member.userId]));
    for (const tag of channel.onlineTags) {
      const userId = byTag.get(tag);
      if (userId) onlineUsers.add(userId);
    }
    for (const tag of channel.typingTags) {
      const userId = byTag.get(tag);
      if (userId) typingIndicators.push({ id: userId, conversationId, isTyping: true });
    }
  }
  return { onlineUsers, typingIndicators };
}

function notifyPeerOnline(userId: string): void {
  // Existing behavior: a peer coming online may let a waiting_for_key message
  // decrypt without a manual refresh.
  void import('./message').then(({ useMessageStore }) => {
    const messageStore = useMessageStore.getState();
    const convIdsToRetry = new Set<string>(
      messageStore.pendingDecryptions
        .filter((message) => message.senderId === userId)
        .map((message) => String(message.conversationId)),
    );
    Object.entries(messageStore.messages).forEach(([conversationId, messages]) => {
      if (messages.some((message) => message.senderId === userId &&
        (message.content === 'waiting_for_key' || message.content === '[Requesting key to decrypt...]'))) {
        convIdsToRetry.add(conversationId);
      }
    });
    for (const conversationId of convIdsToRetry) {
      const conversation = useConversationStore.getState().conversations.find((item) => item.id === conversationId);
      if (conversation?.isGroup && !conversation.decryptedMetadata) continue;
      messageStore.reDecryptPendingMessages(asConversationId(conversationId));
      void messageStore.loadMessagesForConversation(conversationId).catch(() => {});
    }
  });
}

export const usePresenceStore = create<State>((set, get) => ({
  channels: {},
  onlineUsers: new Set(),
  typingIndicators: [],

  applySnapshot: (conversationId, members, onlineTags) => {
    const channels = {
      ...get().channels,
      [conversationId]: {
        members,
        onlineTags: new Set(onlineTags),
        typingTags: new Set(get().channels[conversationId]?.typingTags ?? []),
      },
    };
    set({ channels, ...derived(channels) });
  },

  applyOnline: (conversationId, onlineTags) => {
    const channel = channelFor(get(), conversationId);
    const next = new Set(onlineTags);
    const byTag = new Map(channel.members.map((member) => [member.tag, member.userId]));
    for (const tag of next) {
      if (!channel.onlineTags.has(tag)) {
        const userId = byTag.get(tag);
        if (userId) notifyPeerOnline(userId);
      }
    }
    const channels = { ...get().channels, [conversationId]: { ...channel, onlineTags: next } };
    set({ channels, ...derived(channels) });
  },

  applyEvents: (conversationId, events) => {
    const channel = channelFor(get(), conversationId);
    const onlineTags = new Set(channel.onlineTags);
    const typingTags = new Set(channel.typingTags);
    const byTag = new Map(channel.members.map((member) => [member.tag, member.userId]));

    for (const event of events) {
      if (typeof event.tag !== 'string' || event.tag.length === 0) continue;
      if (event.type === 'join') {
        if (!onlineTags.has(event.tag)) {
          onlineTags.add(event.tag);
          const userId = byTag.get(event.tag);
          if (userId) notifyPeerOnline(userId);
        }
      } else if (event.type === 'leave') {
        onlineTags.delete(event.tag);
        typingTags.delete(event.tag);
      } else if (event.type === 'typing') {
        if (event.isTyping === false) typingTags.delete(event.tag);
        else typingTags.add(event.tag);
      }
    }

    const channels = { ...get().channels, [conversationId]: { ...channel, onlineTags, typingTags } };
    set({ channels, ...derived(channels) });
  },

  removeChannel: (conversationId) => {
    const channels = { ...get().channels };
    delete channels[conversationId];
    set({ channels, ...derived(channels) });
  },

  clear: () => set({ channels: {}, onlineUsers: new Set(), typingIndicators: [] }),
}));
