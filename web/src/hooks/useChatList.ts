import { useState, useCallback, useEffect, useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useConversationStore } from '@store/conversation';
import { usePresenceStore } from '@store/presence';
import { useAuthStore, type User } from '@store/auth';
import { useShallow } from 'zustand/react/shallow';
import { searchUsersByHash } from '@lib/userSearch';
import { hashUsername } from '@lib/crypto-worker-proxy';
import i18n from '../i18n';
import { getParticipantUserId } from '@nyx/shared';
import { useTranslation } from 'react-i18next';
// [docs/28 Tier 1.5 / D14] presence lazy: daftar chat yang meminta status kontak
// yang sedang ditampilkan.
import { usePresenceChannels } from './usePresenceChannel';

// Debounce minimal (pengganti lodash-es): panggilan terakhir yang menang
function debounce<A extends unknown[]>(fn: (...args: A) => void, wait: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: A): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; fn(...args); }, wait);
  };
}

export function useChatList() {
  const { t } = useTranslation(['common']);
  const navigate = useNavigate();
  const { conversationId: activeId } = useParams<{ conversationId: string }>();

    const {
      conversations,
      error,
      loading,
      loadConversations,
      startConversation,
      clearError,
      deleteGroup,
      deleteConversation,
      togglePinConversation,
    } = useConversationStore(useShallow(state => ({
      conversations: state.conversations,
      error: state.error,
      loading: state.loading,
      loadConversations: state.loadConversations,
      startConversation: state.startConversation,
      clearError: state.clearError,
      deleteGroup: state.deleteGroup,
      deleteConversation: state.deleteConversation,
      togglePinConversation: state.togglePinConversation,
    })));

    const onlineUsers = usePresenceStore(state => state.onlineUsers);
    const meId = useAuthStore(state => state.user?.id);
    const { blockUser, unblockUser, blockedUserIds } = useAuthStore(useShallow(state => ({
      blockUser: state.blockUser,
      unblockUser: state.unblockUser,
      blockedUserIds: state.blockedUserIds,
    })));
  
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState<User[]>([]);
    const [isSearching, setIsSearching] = useState(false);
  
    const handleSearch = useCallback(debounce(async (query: string) => {
      const rawQuery = query.trim();
      if (!rawQuery) {
        setSearchResults([]);
        setIsSearching(false);
        return;
      }
      setIsSearching(true);
      try {
        const hashedQuery = await hashUsername(rawQuery);
        // [docs/35 Fase 3] OHTTP bila aktif; tanpa fallback diam-diam.
        const users = await searchUsersByHash(hashedQuery) as unknown as User[];
        
        // Inject optimistic query as username/name since it was an exact hash match
        // Guard: If we already know the user locally (friend/existing chat), use their real name.
        const knownUsers = useConversationStore.getState().conversations.flatMap(c => c.participants);
        
        const optimisticUsers = users.map(u => {
            const known = knownUsers.find(k => k.id === u.id);
            if (known?.name && known.name !== 'Unknown') {
                return { ...u, name: known.name, username: known.username || rawQuery };
            }
            return { ...u, username: rawQuery, name: rawQuery };
        });
        
        setSearchResults(optimisticUsers);
      } catch (err) {
        console.error("Search failed", err);
        setSearchResults([]);
      } finally {
        setIsSearching(false);
      }
    }, 300), []);
  
    useEffect(() => {
      handleSearch(searchQuery);
    }, [searchQuery, handleSearch]);
  
    const handleConversationClick = (id: string) => {
      navigate(`/chat/${id}`);
    };
  
    const handleSelectUser = async (user: User) => {
      const conversationId = await startConversation(user.id, { name: user.name || t('common:defaults.unknown', 'Unknown'), username: user.username || 'unknown' });
      navigate(`/chat/${conversationId}`);
      setSearchQuery('');
      setSearchResults([]);
    };
    
    const handleRetry = () => {
      clearError();
      loadConversations();
    }
  
    const filteredConversations = conversations.filter(c => {
      const title = c.isGroup 
          ? (c.decryptedMetadata?.title || i18n.t('common:defaults.unknown_group', 'Unknown Group')) 
          : (c.participants.find(p => getParticipantUserId(p) !== meId)?.name || i18n.t('common:defaults.unknown_user', 'Unknown User'));
      return title.toLowerCase().includes(searchQuery.toLowerCase());
    });  
    const showSearchResults = searchQuery.trim().length > 0;

    // Presence is conversation-token scoped; one channel per visible chat.
    // Burner rooms have no membership token and are intentionally excluded.
    const presenceConversationIds = useMemo(
      // One long poll per conversation; cap the visible window so a huge inbox
      // cannot open thousands of connections. The open chat always has its own.
      () => conversations.filter((c) => !c.id.startsWith('burner_')).slice(0, 50).map((c) => c.id),
      [conversations]
    );
    usePresenceChannels(presenceConversationIds);
  
    return {
      // State
      conversations: filteredConversations,
      searchResults,
      searchQuery,
      showSearchResults,
      isLoading: loading,
      isSearching,
      error,
      activeId,
      presence: Array.from(onlineUsers),
      meId,
      blockedUserIds,
      // Actions
      setSearchQuery,
      handleConversationClick,
      handleSelectUser,
      handleRetry,
      deleteGroup,
      deleteConversation,
      togglePinConversation,
      blockUser,
      unblockUser,
    };
  }
