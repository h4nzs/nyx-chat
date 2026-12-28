// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useCallback, useEffect } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useConversationStore } from '@store/conversation'
import { usePresenceStore } from '@store/presence'
import { useAuthStore, type User } from '@store/auth'
import { useShallow } from 'zustand/react/shallow'
import { searchUsersByHash } from '@lib/userSearch'
import { hashUsername } from '@lib/crypto-worker-proxy'
import i18n from '../i18n'
import { getParticipantUserId } from '@nyx/shared'
import { useTranslation } from 'react-i18next'
import { createLogger } from '../lib/logger'
import { markPerf, measurePerf } from '@lib/perfMarks'

const logger = createLogger('hooks/useChatList')

function debounce<A extends unknown[]>(fn: (...args: A) => void, wait: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return (...args: A): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      fn(...args)
    }, wait)
  }
}

export function useChatList() {
  const { t } = useTranslation(['common'])
  const navigate = useNavigate()
  const { conversationId: activeId } = useParams<{ conversationId: string }>()

  const {
    conversations,
    error,
    loading,
    loadConversations,
    startConversation,
    clearError,
    deleteGroup,
    deleteConversation,
    togglePinConversation
  } = useConversationStore(
    useShallow((state) => ({
      conversations: state.conversations,
      error: state.error,
      loading: state.loading,
      loadConversations: state.loadConversations,
      startConversation: state.startConversation,
      clearError: state.clearError,
      deleteGroup: state.deleteGroup,
      deleteConversation: state.deleteConversation,
      togglePinConversation: state.togglePinConversation
    }))
  )

  const onlineUsers = usePresenceStore((state) => state.onlineUsers)
  const meId = useAuthStore((state) => state.user?.id)
  const { blockUser, unblockUser, blockedUserIds } = useAuthStore(
    useShallow((state) => ({
      blockUser: state.blockUser,
      unblockUser: state.unblockUser,
      blockedUserIds: state.blockedUserIds
    }))
  )

  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<User[]>([])
  const [isSearching, setIsSearching] = useState(false)

  const handleSearch = useCallback(
    debounce(async (query: string) => {
      const rawQuery = query.trim()
      if (!rawQuery) {
        setSearchResults([])
        setIsSearching(false)
        return
      }
      setIsSearching(true)
      markPerf('search:user:start')
      try {
        const hashedQuery = await hashUsername(rawQuery)
        const users = (await searchUsersByHash(hashedQuery)) as unknown as User[]

        const knownUsers = useConversationStore
          .getState()
          .conversations.flatMap((c) => c.participants)

        const optimisticUsers = users.map((u) => {
          const known = knownUsers.find((k) => k.id === u.id)
          if (known?.name && known.name !== 'Unknown') {
            return { ...u, name: known.name, username: known.username || rawQuery }
          }
          return { ...u, username: rawQuery, name: rawQuery }
        })

        setSearchResults(optimisticUsers)
      } catch (err) {
        logger.error('Search failed', err)
        setSearchResults([])
      } finally {
        markPerf('search:user:end')
        measurePerf('search:user:total', 'search:user:start', 'search:user:end')
        setIsSearching(false)
      }
    }, 300),
    []
  )

  useEffect(() => {
    handleSearch(searchQuery)
  }, [searchQuery, handleSearch])

  const handleConversationClick = (id: string) => {
    navigate(`/chat/${id}`)
  }

  const handleSelectUser = async (user: User) => {
    const conversationId = await startConversation(user.id, {
      name: user.name || t('common:defaults.unknown', 'Unknown'),
      username: user.username || 'unknown'
    })
    navigate(`/chat/${conversationId}`)
    setSearchQuery('')
    setSearchResults([])
  }

  const handleRetry = () => {
    clearError()
    loadConversations()
  }

  const filteredConversations = conversations.filter((c) => {
    const title = c.isGroup
      ? c.decryptedMetadata?.title || i18n.t('common:defaults.unknown_group', 'Unknown Group')
      : c.participants.find((p) => getParticipantUserId(p) !== meId)?.name ||
        i18n.t('common:defaults.unknown_user', 'Unknown User')
    return title.toLowerCase().includes(searchQuery.toLowerCase())
  })
  const showSearchResults = searchQuery.trim().length > 0

  return {
    conversations: filteredConversations,
    searchResults,
    searchQuery,
    showSearchResults,
    isLoading: loading,
    isSearching,
    error,
    activeId,
    // Presence is token-scoped and a held poll; a dot per inbox row would drain the shared API budget.
    presence: Array.from(onlineUsers),
    meId,
    blockedUserIds,
    setSearchQuery,
    handleConversationClick,
    handleSelectUser,
    handleRetry,
    deleteGroup,
    deleteConversation,
    togglePinConversation,
    blockUser,
    unblockUser
  }
}
