// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState, memo, useMemo } from 'react'
import { useConversationStore } from '@store/conversation'
import { useAuthStore } from '@store/auth'
import { useStoryStore } from '@store/story'
import { isStoryExpired } from '@lib/storyStorage'
import { useShallow } from 'zustand/react/shallow'
import { FiPlus } from 'react-icons/fi'
import CreateStoryModal from './CreateStoryModal'
import StoryViewer from './StoryViewer'
import { useUserProfile } from '@hooks/useUserProfile'
import { toAbsoluteUrl } from '@utils/url'
import clsx from 'clsx'
import type { Participant, UserId } from '@nyx/shared'
import { asUserId, getParticipantUserId } from '@nyx/shared'
import DefaultAvatar from '@/components/ui/DefaultAvatar'
import { useTranslation } from 'react-i18next'

const UserStoryRing = memo(function UserStoryRing({
  userId,
  onClick
}: {
  userId: UserId
  onClick: () => void
}) {
  const { t } = useTranslation(['common'])
  const user = useConversationStore((state) => {
    for (const c of state.conversations) {
      if (!c.isGroup) {
        const p = c.participants.find((p) => getParticipantUserId(p) === String(userId))
        if (p) return p
      }
    }
    return { id: userId, encryptedProfile: null } as Participant
  })

  const [contactFallback, setContactFallback] = useState<{
    id: string
    encryptedProfile?: string | null
  } | null>(null)
  useEffect(() => {
    if (user.encryptedProfile) return
    let cancelled = false
    import('@lib/contactStore')
      .then(({ getContact }) => getContact(String(userId)))
      .then((rec) => {
        if (!cancelled && rec?.encryptedProfile)
          setContactFallback({ id: rec.userId, encryptedProfile: rec.encryptedProfile })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [userId, user.encryptedProfile])
  const profile = useUserProfile(
    (user.encryptedProfile ? user : (contactFallback ?? user)) as {
      id: string
      encryptedProfile?: string | null
    }
  )
  const allStories = useStoryStore((state) => state.stories[String(userId)] || [])
  const stories = useMemo(
    () => allStories.filter((story) => story.decryptedData && !isStoryExpired(story)),
    [allStories]
  )

  if (stories.length === 0) return null

  const hasUnseen = stories.some((story) => !story.readAt)

  return (
    <button
      onClick={onClick}
      className="flex flex-col items-center gap-1 min-w-[70px] shrink-0 group focus:outline-none"
    >
      <div
        className={clsx(
          'relative w-14 h-14 rounded-full p-[2px] transition-all duration-300 shadow-neu-flat dark:shadow-neu-flat-dark group-active:scale-95',
          hasUnseen ? 'bg-gradient-to-tr from-accent to-orange-400' : 'bg-black/10 dark:bg-white/10'
        )}
      >
        <div className="w-full h-full rounded-full border-2 border-bg-main overflow-hidden bg-bg-main">
          {profile.avatarUrl ? (
            <img
              width="56"
              height="56"
              loading="lazy"
              decoding="async"
              src={toAbsoluteUrl(profile.avatarUrl)}
              alt={profile.name || t('common:defaults.user')}
              className="w-full h-full object-cover"
            />
          ) : (
            <DefaultAvatar
              name={profile.name || t('common:defaults.user')}
              id={userId}
              className="w-full h-full"
            />
          )}
        </div>
      </div>
      <span className="text-2xs font-medium text-text-secondary truncate w-full text-center">
        {profile.name?.split(' ')[0] || t('common:defaults.user')}
      </span>
    </button>
  )
})

export default function StoryTray() {
  const { t } = useTranslation(['chat', 'common', 'modals'])
  const { user: me, blockedUserIds } = useAuthStore(
    useShallow((s) => ({ user: s.user, blockedUserIds: s.blockedUserIds }))
  )
  const { hydrateStories, pruneExpiredStories, stories } = useStoryStore(
    useShallow((s) => ({
      hydrateStories: s.hydrateStories,
      pruneExpiredStories: s.pruneExpiredStories,
      stories: s.stories
    }))
  )

  const [showCreateModal, setShowCreateModal] = useState(false)
  const [viewingUserId, setViewingUserId] = useState<UserId | null>(null)

  useEffect(() => {
    if (!me) return
    void hydrateStories()
    const timer = setInterval(() => {
      void pruneExpiredStories()
    }, 60_000)
    return () => clearInterval(timer)
  }, [me, hydrateStories, pruneExpiredStories])

  const usersWithStories = useMemo(() => {
    const now = Date.now()
    const blocked = new Set(blockedUserIds.map(String))
    const entries = Object.entries(stories)
      .filter(([id, list]) => {
        if (id === String(me?.id) || blocked.has(id)) return false
        return list.some((story) => story.decryptedData && !isStoryExpired(story, now))
      })
      .map(([id, list]) => {
        const visible = list.filter((story) => story.decryptedData && !isStoryExpired(story, now))
        const unseen = visible.some((story) => !story.readAt)
        const latest = Math.max(...visible.map((story) => Date.parse(story.createdAt) || 0))
        return { id: asUserId(id), unseen, latest }
      })
      .sort((a, b) => {
        if (a.unseen !== b.unseen) return a.unseen ? -1 : 1
        return b.latest - a.latest
      })
    return entries.map((entry) => entry.id)
  }, [stories, me?.id, blockedUserIds])

  const myProfile = useUserProfile(me)
  const myStories = useMemo(() => {
    if (!me) return []
    const list = stories[String(me.id)] || []
    return list.filter(
      (story) => story.decryptedData && !isStoryExpired(story) && story.senderId === me.id
    )
  }, [stories, me])

  return (
    <>
      <div className="w-full overflow-x-auto no-scrollbar py-4 px-4 border-b border-text-secondary/10 bg-bg-main">
        <div className="flex items-start gap-4">
          <div className="relative flex flex-col items-center gap-1 min-w-[70px] shrink-0">
            <button
              onClick={() =>
                myStories.length > 0 ? setViewingUserId(me!.id) : setShowCreateModal(true)
              }
              className="group focus:outline-none"
            >
              <span className="sr-only">{t('chat:stories.your_story')}</span>
              <div
                className={clsx(
                  'relative w-14 h-14 rounded-full p-[2px] transition-all duration-300 shadow-neu-flat dark:shadow-neu-flat-dark group-active:scale-95',
                  myStories.length > 0
                    ? 'bg-gradient-to-tr from-text-secondary to-text-secondary/50'
                    : 'bg-transparent'
                )}
              >
                <div className="w-full h-full rounded-full border-2 border-bg-main overflow-hidden bg-bg-main relative">
                  {myProfile.avatarUrl ? (
                    <img
                      width="56"
                      height="56"
                      loading="lazy"
                      decoding="async"
                      src={toAbsoluteUrl(myProfile.avatarUrl)}
                      alt={t('chat:stories.your_story')}
                      className={clsx(
                        'w-full h-full object-cover transition-all',
                        myStories.length === 0 && 'opacity-80'
                      )}
                    />
                  ) : (
                    <DefaultAvatar
                      name={myProfile.name || t('common:defaults.me')}
                      id={me?.id}
                      className={clsx(
                        'w-full h-full transition-all',
                        myStories.length === 0 && 'opacity-80'
                      )}
                    />
                  )}
                </div>
              </div>
            </button>

            <button
              onClick={(e) => {
                e.stopPropagation()
                setShowCreateModal(true)
              }}
              aria-label={t('modals:create_story.title')}
              className="absolute top-9 right-1 bg-accent text-white rounded-full p-[3px] border-[3px] border-bg-main z-10 hover:scale-110 transition-transform shadow-sm cursor-pointer"
            >
              <FiPlus size={12} strokeWidth={3} />
            </button>

            <span className="text-2xs font-medium text-text-primary truncate w-full text-center">
              {t('chat:stories.your_story')}
            </span>
          </div>

          {usersWithStories.map((userId) => (
            <UserStoryRing key={userId} userId={userId} onClick={() => setViewingUserId(userId)} />
          ))}
        </div>
      </div>

      {showCreateModal && <CreateStoryModal onClose={() => setShowCreateModal(false)} />}

      {viewingUserId && (
        <StoryViewer userId={viewingUserId} onClose={() => setViewingUserId(null)} />
      )}
    </>
  )
}
