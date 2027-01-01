// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useCallback, useEffect, useRef, memo } from 'react'
import { motion } from 'framer-motion'
import { Link, useNavigate } from 'react-router-dom'
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso'
import clsx from 'clsx'

import { useChatList } from '@hooks/useChatList'
import { useUserProfile } from '@hooks/useUserProfile'
import { useDecryptedAvatar } from '@hooks/useDecryptedAvatar'
import { useModalStore } from '@store/modal'
import { useCommandPaletteStore } from '@store/commandPalette'
import { useAuthStore } from '@store/auth'
import { getParticipantUserId } from '@nyx/shared'
import { useShallow } from 'zustand/react/shallow'
import { markPerf } from '@lib/perfMarks'

import type { User } from '@store/auth'
import type { Conversation } from '@store/conversation'

import { toAbsoluteUrl } from '@utils/url'
import { formatClock, formatMonthDay } from '@utils/date'

import {
  FiUsers,
  FiSearch,
  FiSettings,
  FiLogOut,
  FiUser,
  FiMaximize2,
  FiSlash,
  FiTrash2,
  FiEye,
  FiEyeOff,
  FiLock,
  FiZap
} from 'react-icons/fi'
import { BiQrScan } from 'react-icons/bi'

import CreateGroupChat from './CreateGroupChat'
import CreateBurnerModal from './CreateBurnerModal'
import ScanQRModal from './ScanQRModal'
import ShareProfileModal from './ShareProfileModal'
import NotificationBell from './NotificationBell'
import { Spinner } from './Spinner'
import SwipeableItem from './SwipeableItem'
import { useContextMenuStore } from '../store/contextMenu'
import { useSettingsStore } from '@store/settings'
import { amIGroupAdmin } from '@lib/groupPseudonyms'
import { isViewOnceExpired } from '@lib/viewOnce'
import StoryTray from './StoryTray'
import type { UserId } from '@nyx/shared'
import DefaultAvatar from '@/components/ui/DefaultAvatar'
import { useTranslation } from 'react-i18next'

const UserProfile = memo(function UserProfile() {
  const { t } = useTranslation(['modals', 'common'])
  const { user, logout } = useAuthStore(
    useShallow((state) => ({ user: state.user, logout: state.logout }))
  )
  const { showConfirm: confirmLogout } = useModalStore(
    useShallow((state) => ({ showConfirm: state.showConfirm }))
  )
  const { privacyCloak, setPrivacyCloak } = useSettingsStore(
    useShallow((s) => ({ privacyCloak: s.privacyCloak, setPrivacyCloak: s.setPrivacyCloak }))
  )
  const profile = useUserProfile(user)

  const [showShareModal, setShowShareModal] = useState(false)

  const handleLogout = useCallback(() => {
    confirmLogout(
      t('modals:logout.title', 'Confirm Logout'),
      t('modals:logout.desc', 'Are you sure you want to end your session?'),
      logout
    )
  }, [logout, confirmLogout, t])

  if (!user) return null

  return (
    <>
      <div className="flex items-center justify-between px-6 py-6 bg-bg-main z-10">
        <button
          type="button"
          className="flex text-left items-center gap-3 overflow-hidden cursor-pointer group rounded-xl focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
          onClick={() => setShowShareModal(true)}
        >
          <div className="relative flex-shrink-0">
            {profile.avatarUrl ? (
              <img
                width="40"
                height="40"
                loading="eager"
                decoding="async"
                src={toAbsoluteUrl(profile.avatarUrl)}
                alt={t('common:defaults.avatar', 'Avatar')}
                className="w-10 h-10 rounded-full object-cover shadow-neu-flat dark:shadow-neu-flat-dark border-2 border-bg-main group-hover:border-accent transition-colors"
              />
            ) : (
              <DefaultAvatar
                name={profile.name || t('common:defaults.user')}
                id={user?.id}
                className="w-10 h-10 border-2 border-bg-main group-hover:border-accent transition-colors"
              />
            )}
            <div className="absolute bottom-0 right-0 w-2.5 h-2.5 bg-green-500 rounded-full border border-bg-surface"></div>
          </div>
          <div className="min-w-0">
            <p className="text-sm font-bold text-text-primary truncate group-hover:text-accent transition-colors">
              {profile.name}
            </p>
            {user.isVerified && (
              <span className="text-2xs text-accent font-bold tracking-wider">
                {t('modals:user_info.verified', 'VERIFIED')}
              </span>
            )}
          </div>
        </button>

        <div className="flex items-center gap-1 flex-shrink-0">
          <NotificationBell />
          <button
            type="button"
            onClick={() => setPrivacyCloak(!privacyCloak)}
            aria-pressed={privacyCloak}
            className={clsx(
              'p-2.5 rounded-xl transition-all shadow-neumorphic-concave focus:outline-none',
              privacyCloak
                ? 'text-accent bg-black/5 dark:bg-white/5'
                : 'text-text-secondary hover:text-accent hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5'
            )}
            title={t('common:actions.toggle_cloak', 'Toggle Privacy Cloak')}
            aria-label={t('common:actions.toggle_cloak', 'Toggle Privacy Cloak')}
          >
            {privacyCloak ? <FiEyeOff size={18} /> : <FiEye size={18} />}
          </button>
          <Link
            to="/settings"
            aria-label={t('common:actions.settings', 'Settings')}
            title={t('common:actions.settings', 'Settings')}
            className="btn-flat p-2 rounded-full text-text-secondary hover:text-text-primary transition-all"
          >
            <FiSettings size={20} />
          </Link>
          <button
            onClick={handleLogout}
            aria-label={t('common:actions.logout', 'Logout')}
            title={t('common:actions.logout', 'Logout')}
            className="btn-flat p-2 rounded-full text-text-secondary hover:text-red-500 transition-all"
          >
            <FiLogOut size={20} />
          </button>
        </div>
      </div>
      {showShareModal && <ShareProfileModal onClose={() => setShowShareModal(false)} />}
    </>
  )
})

const SearchResultItem = ({ user, onSelect }: { user: User; onSelect: (user: User) => void }) => {
  const { t } = useTranslation(['common'])
  const profile = useUserProfile(user)
  const displayName = user.name || profile.name || t('common:defaults.user')
  const displayUsername = user.username || t('common:defaults.unknown')

  return (
    <button
      onClick={() => onSelect(user)}
      className="
        w-[calc(100%-32px)] mx-4 mb-3 p-3 flex items-center gap-4 rounded-xl text-left
        bg-bg-main transition-all
        shadow-neu-flat dark:shadow-neu-flat-dark hover:-translate-y-0.5
      "
    >
      {profile.avatarUrl ? (
        <img
          width="40"
          height="40"
          loading="lazy"
          decoding="async"
          src={toAbsoluteUrl(profile.avatarUrl)}
          alt={t('common:defaults.avatar', 'Avatar')}
          className="w-10 h-10 rounded-full bg-secondary object-cover"
        />
      ) : (
        <DefaultAvatar name={displayName} id={user.id} className="w-10 h-10 shadow-sm" />
      )}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <p className="font-bold text-sm text-text-primary">{displayName}</p>
          {user.isVerified && (
            <div
              className="w-2 h-2 rounded-full bg-accent"
              title={t('modals:user_info.verified', 'Verified')}
            ></div>
          )}
        </div>
        <p className="text-xs text-text-secondary font-mono mt-0.5">@{displayUsername}</p>
      </div>
    </button>
  )
}

const SearchResults = memo(function SearchResults({
  results,
  onSelect
}: {
  results: User[]
  onSelect: (user: User) => void
}) {
  const { t } = useTranslation('chat')
  return (
    <Virtuoso
      style={{ height: '100%' }}
      data={results}
      components={{
        Header: () => (
          <p className="text-xs font-bold text-text-secondary px-6 mb-4 mt-2">
            {t('sidebar.global_search')}
          </p>
        ),
        EmptyPlaceholder: () => (
          <div className="p-6 text-center text-xs text-text-secondary">{t('sidebar.no_users')}</div>
        )
      }}
      itemContent={(index, user) => (
        <SearchResultItem key={user.id} user={user} onSelect={onSelect} />
      )}
    />
  )
})

const ConversationItem = memo(
  function ConversationItem({
    conversation,
    meId,
    isOnline,
    isBlocked,
    blockUser,
    unblockUser,
    isActive,
    onClick,
    onUserClick,
    onMenuSelect,
    onTogglePin,
    privacyCloak
  }: {
    conversation: Conversation
    meId?: UserId
    isOnline: boolean
    isBlocked: boolean
    blockUser: (userId: UserId) => Promise<void>
    unblockUser: (userId: UserId) => Promise<void>
    isActive: boolean
    onClick: () => void
    onUserClick: (userId: UserId) => void
    onMenuSelect: (action: 'deleteGroup' | 'deleteChat') => void
    onTogglePin: (id: string) => void
    privacyCloak: boolean
  }) {
    const { t, i18n } = useTranslation(['chat', 'common'])
    const peerUser = !conversation.isGroup
      ? conversation.participants?.find((p) => getParticipantUserId(p) !== meId)
      : null
    const peerProfile = useUserProfile(peerUser as { id: string; encryptedProfile?: string | null })
    const title = conversation.isGroup
      ? conversation.decryptedMetadata?.title || t('common:defaults.group_unknown', 'Unknown Group')
      : peerProfile.name || t('common:defaults.conversation', 'Conversation')
    const isUnread = conversation.unreadCount > 0
    const isPinnedByMe = Boolean(
      conversation.participants?.some((p) => p.id === meId && p.isPinned)
    )
    const openMenu = useContextMenuStore((s) => s.openMenu)

    const cloakClass = privacyCloak
      ? 'blur-[6px] opacity-70 group-hover:blur-none group-hover:opacity-100 group-active:blur-none group-active:opacity-100 transition-all duration-300 select-none'
      : ''

    const groupAvatarUrl = useDecryptedAvatar(
      conversation.isGroup ? conversation.decryptedMetadata?.avatarUrl : undefined,
      conversation.isGroup ? conversation.decryptedMetadata?.avatarKey : undefined,
      conversation.isGroup ? conversation.decryptedMetadata?.avatarType : undefined
    )
    const avatarSrc = conversation.isGroup
      ? groupAvatarUrl
      : peerProfile.avatarUrl
        ? toAbsoluteUrl(peerProfile.avatarUrl)
        : undefined

    const formatConversationTime = useCallback(
      (timestamp: string) => {
        const date = new Date(timestamp)
        const now = new Date()

        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
        const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
        const messageDate = new Date(date.getFullYear(), date.getMonth(), date.getDate())

        if (messageDate.getTime() === today.getTime()) {
          return formatClock(date, i18n.language)
        }
        if (messageDate.getTime() === yesterday.getTime()) {
          return t('common:time.yesterday', 'Yesterday')
        }
        return formatMonthDay(date, i18n.language)
      },
      [i18n.language, t]
    )
    const renderPreviewText = () => {
      if (!conversation.lastMessage) return t('chat:messages.no_messages_yet', 'No messages yet')
      if (conversation.lastMessage.isViewOnce) {
        const last = conversation.lastMessage
        return (
          <span className="flex items-center gap-1 text-accent text-sm font-medium">
            {last.isViewed || last.viewOnceState === 'opened' ? (
              <span className="flex items-center gap-1">
                <FiLock size={12} /> {t('chat:messages.opened', 'Opened')}
              </span>
            ) : last.viewOnceState === 'expired' || isViewOnceExpired(last) ? (
              <span className="flex items-center gap-1">
                <FiEyeOff size={12} /> {t('chat:messages.view_once_expired', 'View once expired')}
              </span>
            ) : last.viewOnceState === 'invalid' ? (
              <span className="flex items-center gap-1">
                <FiEyeOff size={12} />
                {t('chat:messages.view_once_unavailable', 'View once unavailable')}
              </span>
            ) : (
              <span className="flex items-center gap-1">
                <FiEyeOff size={12} /> {t('chat:messages.view_once_message', 'View once message')}
              </span>
            )}
          </span>
        )
      }
      if (conversation.lastMessage.preview !== undefined) {
        return (
          conversation.lastMessage.preview || t('chat:messages.no_messages_yet', 'No messages yet')
        )
      }
      return (
        conversation.lastMessage.content || t('chat:messages.no_messages_yet', 'No messages yet')
      )
    }

    const previewText = renderPreviewText()

    const groupMeta = conversation.decryptedMetadata as
      | { participants?: string[]; members?: Array<{ userId: string }> }
      | undefined
    const otherMemberIds = new Set<string>()
    for (const participant of conversation.participants ?? []) {
      const uid = String(getParticipantUserId(participant))
      if (uid !== meId) otherMemberIds.add(uid)
    }
    for (const uid of groupMeta?.participants ?? []) if (uid !== meId) otherMemberIds.add(uid)
    for (const member of groupMeta?.members ?? []) {
      if (member.userId !== meId) otherMemberIds.add(member.userId)
    }
    const canDeleteGroup =
      !conversation.isGroup || (amIGroupAdmin(conversation.id) && otherMemberIds.size === 0)

    const handleContextMenu = (e: React.MouseEvent | React.TouchEvent) => {
      e.preventDefault()
      openMenu(e, [
        ...(peerUser
          ? [
              {
                label: t('chat:actions.view_profile', 'View Profile'),
                icon: <FiUser />,
                onClick: () => onUserClick(peerUser.id)
              }
            ]
          : []),
        {
          label: isPinnedByMe
            ? t('chat:actions.unpin_chat', 'Unpin Chat')
            : t('chat:actions.pin_chat', 'Pin Chat'),
          icon: <FiMaximize2 />,
          onClick: () => onTogglePin(conversation.id)
        },
        ...(!conversation.isGroup
          ? [
              {
                label: isBlocked
                  ? t('chat:actions.unblock_user', 'Unblock User')
                  : t('chat:actions.block_user', 'Block User'),
                icon: <FiSlash />,
                onClick: () => {
                  const other = conversation.participants.find(
                    (p) => getParticipantUserId(p) !== meId
                  )
                  if (other) {
                    if (isBlocked) unblockUser(other.id)
                    else blockUser(other.id)
                  }
                }
              }
            ]
          : []),
        ...(canDeleteGroup
          ? [
              {
                label: conversation.isGroup
                  ? t('chat:actions.delete_group', 'Delete Group')
                  : t('chat:actions.delete_chat', 'Delete Chat'),
                icon: <FiTrash2 />,
                destructive: true,
                onClick: () => onMenuSelect(conversation.isGroup ? 'deleteGroup' : 'deleteChat')
              }
            ]
          : [])
      ])
    }

    return (
      <motion.div
        key={conversation.id}
        className={clsx(
          'relative mx-4 my-3 rounded-2xl p-1 transition-all duration-200 select-none group',
          isActive
            ? 'bg-bg-main shadow-neu-pressed dark:shadow-neu-pressed-dark border border-transparent'
            : 'bg-bg-main shadow-neu-flat dark:shadow-neu-flat-dark border border-text-secondary/10 dark:border-white/5 active:scale-[0.98]'
        )}
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2 }}
      >
        <SwipeableItem
          leftAction={{
            icon: <FiMaximize2 size={24} />,
            color: isPinnedByMe ? 'bg-blue-500' : 'bg-green-500',
            onAction: () => onTogglePin(conversation.id)
          }}
          rightAction={
            canDeleteGroup
              ? {
                  icon: <FiTrash2 size={24} />,
                  color: 'bg-red-500',
                  onAction: () => onMenuSelect(conversation.isGroup ? 'deleteGroup' : 'deleteChat')
                }
              : undefined
          }
        >
          <div className="relative">
            <button
              type="button"
              onContextMenu={handleContextMenu}
              className="w-full text-left p-3 pr-4 flex items-center gap-4 cursor-pointer rounded-xl bg-bg-main"
              onClick={onClick}
            >
              <span className="relative flex-shrink-0">
                {avatarSrc ? (
                  <img
                    width="48"
                    height="48"
                    loading="lazy"
                    decoding="async"
                    src={avatarSrc}
                    alt={t('common:defaults.avatar', 'Avatar')}
                    className={clsx(
                      'w-12 h-12 rounded-full object-cover border-2 transition-all pointer-events-none',
                      isActive ? 'border-bg-surface shadow-inner' : 'border-bg-main shadow-sm',
                      cloakClass
                    )}
                  />
                ) : (
                  <DefaultAvatar
                    name={
                      conversation.isGroup
                        ? conversation.decryptedMetadata?.title || 'group'
                        : title
                    }
                    id={conversation.isGroup ? conversation.id : peerUser?.id}
                    className={clsx(
                      'w-12 h-12 border-2 pointer-events-none',
                      isActive ? 'border-bg-surface shadow-inner' : 'border-bg-main shadow-sm',
                      cloakClass
                    )}
                  />
                )}
                {peerUser && (
                  <span
                    className={`absolute bottom-0 right-0 w-3 h-3 rounded-full border-2 border-bg-surface ${isOnline ? 'bg-green-500' : 'bg-gray-400'}`}
                  />
                )}
              </span>

              <span className="flex-1 min-w-0 pointer-events-none">
                <div className="flex justify-between items-center mb-0.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {isPinnedByMe && (
                      <span className="text-accent flex-shrink-0">
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          className="h-3 w-3"
                          viewBox="0 0 24 24"
                          fill="currentColor"
                        >
                          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                          <circle cx="9" cy="7" r="4" />
                          <path d="M22 21v-2a4 8 0 0 0-3-3.87" />
                          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                        </svg>
                      </span>
                    )}
                    <p
                      className={clsx(
                        'text-sm font-bold truncate transition-colors',
                        isActive ? 'text-accent' : 'text-text-primary',
                        cloakClass
                      )}
                    >
                      {title}
                    </p>
                    {peerUser?.id === 'nyx_system_id' && (
                      <span className="text-2xs font-bold px-1.5 py-0.5 rounded-full bg-accent/20 text-accent border border-accent/30 leading-none flex-shrink-0">
                        ADMIN
                      </span>
                    )}
                  </div>
                  {conversation.lastMessage && (
                    <p className="text-2xs font-medium text-text-secondary flex-shrink-0">
                      {formatConversationTime(
                        conversation.lastMessage.sentAt
                          ? new Date(conversation.lastMessage.sentAt).toISOString()
                          : conversation.lastMessage.createdAt
                      )}
                    </p>
                  )}
                </div>

                <div className="flex justify-between items-center">
                  <div
                    className={clsx(
                      'text-xs truncate max-w-[85%]',
                      isUnread ? 'font-bold text-text-primary' : 'text-text-secondary',
                      cloakClass
                    )}
                  >
                    {previewText}
                  </div>
                  {isUnread && (
                    <span
                      className="
                  flex items-center justify-center min-w-[1.25rem] h-5 px-1.5
                  bg-accent text-white text-2xs font-bold
                  rounded-full shadow-sm
                "
                    >
                      {conversation.unreadCount}
                    </span>
                  )}
                </div>
              </span>
            </button>
            {peerUser && (
              <button
                type="button"
                onClick={() => onUserClick(peerUser.id)}
                onContextMenu={handleContextMenu}
                aria-label={t('chat:actions.view_profile', 'View Profile')}
                className="absolute left-3 top-1/2 h-12 w-12 -translate-y-1/2 rounded-full"
              />
            )}
          </div>
        </SwipeableItem>
      </motion.div>
    )
  },
  (prev, next) => {
    return (
      prev.conversation === next.conversation &&
      prev.isActive === next.isActive &&
      prev.isOnline === next.isOnline &&
      prev.isBlocked === next.isBlocked &&
      prev.meId === next.meId &&
      prev.privacyCloak === next.privacyCloak
    )
  }
)

export default function ChatList() {
  const { t } = useTranslation(['chat', 'common'])
  useEffect(() => {
    markPerf('chat:list-ready')
  }, [])
  const navigate = useNavigate()
  const {
    conversations,
    searchResults,
    searchQuery,
    showSearchResults,
    isLoading,
    error,
    activeId,
    presence,
    meId,
    setSearchQuery,
    handleConversationClick,
    handleSelectUser,
    handleRetry,
    deleteGroup,
    deleteConversation,
    togglePinConversation
  } = useChatList()

  const { blockedUserIds, blockUser, unblockUser } = useAuthStore(
    useShallow((state) => ({
      blockedUserIds: state.blockedUserIds,
      blockUser: state.blockUser,
      unblockUser: state.unblockUser
    }))
  )

  const { openProfileModal } = useModalStore(
    useShallow((state) => ({
      openProfileModal: state.openProfileModal
    }))
  )

  const [showGroupModal, setShowGroupModal] = useState(false)
  const [showBurnerModal, setShowBurnerModal] = useState(false)
  const [showScanModal, setShowScanModal] = useState(false)
  const virtuosoRef = useRef<VirtuosoHandle>(null)
  const { addCommands, removeCommands } = useCommandPaletteStore(
    useShallow((s) => ({
      addCommands: s.addCommands,
      removeCommands: s.removeCommands
    }))
  )
  const privacyCloak = useSettingsStore((s) => s.privacyCloak)

  const openCreateGroupModal = useCallback(() => setShowGroupModal(true), [])
  const handleCreateBurner = useCallback(() => setShowBurnerModal(true), [])

  useEffect(() => {
    const commands = [
      {
        id: 'new-group',
        name: t('chat:sidebar.new_group'),
        action: openCreateGroupModal,
        icon: <FiUsers />,
        section: 'General',
        keywords: 'create group chat conversation'
      },
      {
        id: 'new-burner',
        name: t('chat:sidebar.new_burner', 'New Burner Chat'),
        action: handleCreateBurner,
        icon: <FiZap />,
        section: 'General',
        keywords: 'create burner temporary secure incognito'
      }
    ]
    addCommands(commands)
    return () => removeCommands(commands.map((c) => c.id))
  }, [addCommands, removeCommands, openCreateGroupModal, handleCreateBurner, t])

  const itemContent = useCallback(
    (index: number, c: Conversation) => {
      const peerUser = !c.isGroup ? c.participants?.find((p) => p.id !== meId) : null
      const isOnline = peerUser ? presence.includes(peerUser.id) : false
      const isBlocked = peerUser ? blockedUserIds.includes(peerUser.id) : false

      return (
        <ConversationItem
          conversation={c}
          meId={meId}
          isOnline={isOnline}
          isBlocked={isBlocked}
          blockUser={blockUser}
          unblockUser={unblockUser}
          isActive={c.id === activeId}
          onClick={() => handleConversationClick(c.id)}
          onUserClick={openProfileModal}
          onMenuSelect={(action) => {
            if (action === 'deleteGroup') deleteGroup(c.id)
            else deleteConversation(c.id)
          }}
          onTogglePin={togglePinConversation}
          privacyCloak={privacyCloak}
        />
      )
    },
    [
      meId,
      presence,
      blockedUserIds,
      activeId,
      handleConversationClick,
      openProfileModal,
      deleteGroup,
      deleteConversation,
      togglePinConversation,
      blockUser,
      unblockUser,
      privacyCloak
    ]
  )

  return (
    <div
      className="
      h-full flex flex-col bg-bg-main relative overflow-hidden
      border-r border-black/5 dark:border-white/5 
      shadow-[1px_0_0_rgba(255,255,255,0.5)] dark:shadow-[1px_0_0_rgba(0,0,0,0.5)]
    "
    >
      <UserProfile />

      <div className="px-6 pb-2">
        <div className="relative group">
          <div className="absolute left-4 top-1/2 -translate-y-1/2 text-text-secondary z-10 pointer-events-none">
            <FiSearch size={18} />
          </div>
          <input
            id="global-search-input"
            type="text"
            placeholder={t('chat:sidebar.search_placeholder')}
            className="
              w-full h-12 pl-12 pr-12 rounded-full
              bg-bg-main text-text-primary font-medium
              shadow-neu-pressed dark:shadow-neu-pressed-dark
              focus:ring-2 focus:ring-accent/50 outline-none
              transition-all placeholder:text-text-secondary
            "
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center">
            <button
              onClick={() => setShowScanModal(true)}
              title={t('chat:sidebar.scan_qr')}
              aria-label={t('chat:sidebar.scan_qr')}
              className="
                p-2 rounded-full text-text-secondary
                hover:text-accent active:scale-95 transition-all
              "
            >
              <BiQrScan size={18} />
            </button>
            <button
              onClick={handleCreateBurner}
              title={t('chat:sidebar.new_burner', 'Create Burner Link')}
              aria-label={t('chat:sidebar.new_burner', 'Create Burner Link')}
              className="
                p-2 rounded-full text-text-secondary
                hover:text-accent active:scale-95 transition-all
              "
            >
              <FiZap size={20} />
            </button>
            <button
              onClick={openCreateGroupModal}
              title={t('chat:sidebar.new_group')}
              aria-label={t('chat:sidebar.new_group')}
              className="
                p-2 rounded-full text-text-secondary
                hover:text-accent active:scale-95 transition-all
              "
            >
              <FiUsers size={20} />
            </button>
          </div>
        </div>
      </div>

      {!searchQuery && <StoryTray />}

      <div className="flex-1 overflow-y-auto min-h-0 pb-4 pt-2 scrollbar-hide">
        {isLoading && (
          <div className="flex justify-center items-center h-full">
            <Spinner />
          </div>
        )}

        {error && !isLoading && (
          <div className="p-6 mx-4 text-center">
            <div className="text-red-500 font-bold mb-2 text-sm">
              {t('chat:sidebar.connection_error')}
            </div>
            <button
              onClick={handleRetry}
              className="px-4 py-2 rounded-full bg-bg-surface shadow-neumorphic-convex text-xs font-bold hover:text-red-500 active:shadow-neumorphic-pressed"
            >
              {t('chat:sidebar.reconnect')}
            </button>
          </div>
        )}

        {!error &&
          !isLoading &&
          (showSearchResults ? (
            <SearchResults results={searchResults} onSelect={handleSelectUser} />
          ) : (
            <Virtuoso
              ref={virtuosoRef}
              style={{ height: '100%' }}
              data={conversations}
              components={{
                Header: () => <div className="h-2"></div>,
                EmptyPlaceholder: () => (
                  <div className="flex flex-col items-center justify-center h-40 text-text-secondary">
                    <p className="text-sm font-medium">{t('chat:sidebar.no_conversations')}</p>
                  </div>
                )
              }}
              itemContent={itemContent}
            />
          ))}
      </div>

      {showGroupModal && <CreateGroupChat onClose={() => setShowGroupModal(false)} />}
      {showBurnerModal && <CreateBurnerModal onClose={() => setShowBurnerModal(false)} />}
      {showScanModal && (
        <ScanQRModal
          onClose={() => setShowScanModal(false)}
          onScanSuccess={(searchQueryString) => {
            setShowScanModal(false)
            navigate(`/connect${searchQueryString}`)
          }}
        />
      )}
    </div>
  )
}
