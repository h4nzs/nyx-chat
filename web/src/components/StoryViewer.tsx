// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { findStoryConversation, useStoryStore } from '@store/story'
import { useAuthStore } from '@store/auth'
import { useUserProfile } from '@hooks/useUserProfile'
import {
  FiX,
  FiSend,
  FiTrash2,
  FiChevronLeft,
  FiChevronRight,
  FiPause,
  FiPlay,
  FiVolume2,
  FiVolumeX,
  FiInfo,
  FiEye,
  FiMessageCircle,
  FiRefreshCw
} from 'react-icons/fi'
import { toAbsoluteUrl } from '@utils/url'
import { useMessageStore } from '@store/message'
import { useConversationStore } from '@store/conversation'
import { decryptFile } from '@utils/crypto'
import { readImageDimensions, type ImageDimensions } from '@lib/imageDimensions'
import { resolveFileMimeType } from '@lib/fileMetadata'
import { fetchEncryptedBlob, maxCiphertextBytesForFileSize } from '@lib/encryptedDownload'
import { STORY_REACTION_EMOJIS } from '@lib/storyInbox'
import { canUserSendMessages } from '@lib/groupPermissions'
import { isStoryExpired } from '@lib/storyStorage'
import { getStoryDurationMs, STORY_PLAYBACK_MAX_VIDEO_MS } from '@lib/storyMedia'
import toast from 'react-hot-toast'
import type { UserId } from '@nyx/shared'
import { getParticipantUserId } from '@nyx/shared'
import { useTranslation } from 'react-i18next'
import { apiErrorTranslator, formatApiErrorOr } from '@lib/apiErrorText'
import DefaultAvatar from '@/components/ui/DefaultAvatar'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/StoryViewer')

const DEFAULT_STORY_DURATION_MS = 5000
const TICK_RATE_MS = 50
const CAPTION_LIMIT = 180

function StoryPersonRow({ userId, subtitle }: { userId: string; subtitle?: string }) {
  const profile = useUserProfile({ id: userId })
  return (
    <div className="flex items-center gap-3 p-2 rounded-xl hover:bg-black/5 dark:hover:bg-white/5">
      {profile.avatarUrl ? (
        <img
          width="32"
          height="32"
          loading="lazy"
          decoding="async"
          src={toAbsoluteUrl(profile.avatarUrl)}
          alt=""
          className="w-8 h-8 rounded-full object-cover"
        />
      ) : (
        <DefaultAvatar name={profile.name} id={userId} className="w-8 h-8" />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-text-primary truncate">{profile.name}</p>
        {subtitle && <p className="text-xs text-text-secondary truncate">{subtitle}</p>}
      </div>
    </div>
  )
}

function formatClock(iso: string): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return ''
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function formatRemaining(expiresAt: string): string {
  const remaining = Date.parse(expiresAt) - Date.now()
  if (!Number.isFinite(remaining) || remaining <= 0) return '0m'
  const hours = Math.floor(remaining / 3_600_000)
  const minutes = Math.floor((remaining % 3_600_000) / 60_000)
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
}

export default function StoryViewer({ userId, onClose }: { userId: UserId; onClose: () => void }) {
  const { t } = useTranslation(['chat', 'common', 'modals', 'errors'])
  const allStories = useStoryStore((state) => state.stories[String(userId)] || [])
  const stories = useMemo(
    () => allStories.filter((story) => story.decryptedData && !isStoryExpired(story)),
    [allStories]
  )
  const [currentIndex, setCurrentIndex] = useState(0)

  const [progress, setProgress] = useState(0)
  const [isPaused, setIsPaused] = useState(false)
  const [pausedByVisibility, setPausedByVisibility] = useState(false)
  const [isTyping, setIsTyping] = useState(false)
  const [isMediaReady, setIsMediaReady] = useState(false)
  const [videoFailed, setVideoFailed] = useState(false)
  const [durationMs, setDurationMs] = useState(DEFAULT_STORY_DURATION_MS)
  const [muted, setMuted] = useState(false)
  const [showCaptionFull, setShowCaptionFull] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [showDetails, setShowDetails] = useState(false)
  const [detailsTab, setDetailsTab] = useState<'views' | 'replies'>('views')
  const [isRetrying, setIsRetrying] = useState(false)
  const [reactionSent, setReactionSent] = useState(false)
  const [isSendingReply, setIsSendingReply] = useState(false)

  const me = useAuthStore((state) => state.user)

  const targetUser = useConversationStore((state) => {
    if (String(userId) === String(me?.id)) return me
    for (const c of state.conversations) {
      if (!c.isGroup) {
        const p = c.participants.find((p) => getParticipantUserId(p) === String(userId))
        if (p) return p
      }
    }
    return { id: userId }
  })

  const profile = useUserProfile(targetUser as { id: string })
  const [mediaBlobUrl, setMediaBlobUrl] = useState<string | null>(null)
  const [imageDims, setImageDims] = useState<ImageDimensions | null>(null)
  const [replyText, setReplyText] = useState('')

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const progressRef = useRef(0)
  const lastTickRef = useRef(0)
  const advanceGuardRef = useRef<string | null>(null)
  const pointerStartRef = useRef<{ x: number; y: number; t: number } | null>(null)

  const currentStory = stories[currentIndex]
  const currentStoryId = currentStory ? String(currentStory.id) : ''
  const isMe = String(me?.id) === String(userId)
  const isVideoStory = !!currentStory?.decryptedData?.mimeType?.startsWith('video/') && !videoFailed
  const hasMedia = !!currentStory?.decryptedData?.mediaUrl
  const captionText = currentStory?.decryptedData?.text || ''
  const captionChars = Array.from(captionText)
  const isLongCaption = captionChars.length > CAPTION_LIMIT
  const visibleCaption =
    isLongCaption && !showCaptionFull
      ? `${captionChars.slice(0, CAPTION_LIMIT).join('')}…`
      : captionText

  useEffect(() => {
    if (currentIndex >= stories.length && currentIndex > 0) {
      setCurrentIndex(Math.max(0, stories.length - 1))
    }
  }, [stories.length, currentIndex])

  useEffect(() => {
    if (stories.length === 0) onClose()
  }, [stories.length, onClose])

  const resetPointer = () => {
    pointerStartRef.current = null
    setIsPaused(false)
  }

  const handleNext = useCallback(() => {
    if (!currentStoryId) return
    if (advanceGuardRef.current === currentStoryId) return
    advanceGuardRef.current = currentStoryId
    if (currentIndex < stories.length - 1) {
      setCurrentIndex((i) => i + 1)
    } else {
      onClose()
    }
  }, [currentIndex, currentStoryId, stories.length, onClose])

  const handlePrev = useCallback(() => {
    if (currentIndex <= 0) return
    setCurrentIndex((i) => i - 1)
  }, [currentIndex])

  useEffect(() => {
    advanceGuardRef.current = null
    progressRef.current = 0
    setProgress(0)
    setIsMediaReady(false)
    setVideoFailed(false)
    setIsPaused(false)
    setPausedByVisibility(false)
    setMuted(false)
    setShowCaptionFull(false)
    setShowDeleteConfirm(false)
    setShowDetails(false)
    setReactionSent(false)
    setReplyText('')
    setDurationMs(
      getStoryDurationMs({
        isVideo: !!currentStory?.decryptedData?.mimeType?.startsWith('video/'),
        text: currentStory?.decryptedData?.text,
        hasMedia: !!currentStory?.decryptedData?.mediaUrl
      })
    )
  }, [currentStory?.id])

  useEffect(() => {
    if (!currentStoryId || !currentStory) return
    if (String(currentStory.senderId) !== String(me?.id)) {
      void useStoryStore.getState().markStoryRead(currentStoryId)
    }
  }, [currentStoryId, currentStory?.senderId, me?.id])

  useEffect(() => {
    let isActive = true
    let decryptedTempBlob: Blob | null = null
    let localObjectUrl: string | null = null

    setMediaBlobUrl(null)
    setImageDims(null)

    if (!currentStory) return

    const loadMedia = async () => {
      if (!currentStory.decryptedData?.mediaUrl) {
        if (isActive) setIsMediaReady(true)
        return
      }

      if (currentStory.decryptedData.fileKey) {
        try {
          const rawFileKey = `story:${currentStory.id}`
          const { getCachedBlobUrl } = await import('@utils/blobCache')
          const cachedUrl = getCachedBlobUrl(rawFileKey)
          if (cachedUrl) {
            if (isActive) {
              const isVideo = !!currentStory.decryptedData.mimeType?.startsWith('video/')
              if (!isVideo) {
                const dims = await readImageDimensions(cachedUrl)
                if (!isActive) return
                if (dims) setImageDims(dims)
                setMediaBlobUrl(cachedUrl)
                setIsMediaReady(true)
              } else {
                setMediaBlobUrl(cachedUrl)
              }
            }
            return
          }

          const { releaseOpfsTempBlob, isTrackedOpfsTempBlob } = await import('@lib/opfsStorage')
          const mediaUrl = toAbsoluteUrl(currentStory.decryptedData.mediaUrl)
          if (!mediaUrl) throw new Error('Invalid story media URL')
          const encryptedBlob = await fetchEncryptedBlob(mediaUrl, {
            maxBytes: maxCiphertextBytesForFileSize(undefined)
          })
          const originalType = resolveFileMimeType(currentStory.decryptedData.mimeType)
          let decryptedBlob: Blob
          try {
            decryptedBlob = await decryptFile(
              encryptedBlob,
              currentStory.decryptedData.fileKey,
              originalType
            )
          } finally {
            await releaseOpfsTempBlob(encryptedBlob).catch(() => {})
          }
          if (isTrackedOpfsTempBlob(decryptedBlob)) decryptedTempBlob = decryptedBlob

          if (originalType === 'image/svg+xml') {
            const svgText = await decryptedBlob.text()
            const DOMPurify = (await import('dompurify')).default
            const sanitizedSvg = DOMPurify.sanitize(svgText, { USE_PROFILES: { svg: true } })
            decryptedBlob = new Blob([sanitizedSvg], { type: 'image/svg+xml' })
            if (decryptedTempBlob) {
              await releaseOpfsTempBlob(decryptedTempBlob).catch(() => {})
              decryptedTempBlob = null
            }
          }

          if (!isActive) {
            if (decryptedTempBlob) await releaseOpfsTempBlob(decryptedTempBlob).catch(() => {})
            return
          }

          const url = URL.createObjectURL(decryptedBlob)
          if (decryptedTempBlob) {
            localObjectUrl = url
          } else {
            const { setCachedBlobUrl } = await import('@utils/blobCache')
            setCachedBlobUrl(rawFileKey, url)
          }

          setMediaBlobUrl(url)

          if (!originalType.startsWith('video/')) {
            const dims = await readImageDimensions(url)
            if (!isActive) return
            if (dims) setImageDims(dims)
            setIsMediaReady(true)
          }
        } catch (e) {
          logger.error('Failed to load story media', e)
          if (isActive) {
            setVideoFailed(true)
            setIsMediaReady(true)
          }
        }
      }
    }

    void loadMedia()

    return () => {
      isActive = false
      if (localObjectUrl) URL.revokeObjectURL(localObjectUrl)
      if (decryptedTempBlob) {
        const blob = decryptedTempBlob
        decryptedTempBlob = null
        void import('@lib/opfsStorage').then((m) => m.releaseOpfsTempBlob(blob)).catch(() => {})
      }
    }
  }, [currentStoryId, currentStory?.decryptedData])

  useEffect(() => {
    const onVisibility = () => {
      const hidden = document.visibilityState === 'hidden'
      setPausedByVisibility(hidden)
      if (hidden) videoRef.current?.pause()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !isVideoStory) return
    const shouldPause = isPaused || isTyping || pausedByVisibility
    video.muted = muted
    if (shouldPause) {
      video.pause()
    } else {
      video.play().catch(() => {
        setIsPaused(true)
      })
    }
  }, [isPaused, isTyping, pausedByVisibility, muted, mediaBlobUrl, isVideoStory, currentStory?.id])

  useEffect(() => {
    if (
      !currentStoryId ||
      !isMediaReady ||
      isVideoStory ||
      isPaused ||
      isTyping ||
      pausedByVisibility
    )
      return
    lastTickRef.current = performance.now()
    const interval = setInterval(() => {
      const now = performance.now()
      const elapsed = now - lastTickRef.current
      lastTickRef.current = now
      const next = Math.min(100, progressRef.current + (elapsed / durationMs) * 100)
      progressRef.current = next
      setProgress(next)
      if (next >= 100) handleNext()
    }, TICK_RATE_MS)
    return () => clearInterval(interval)
  }, [
    currentStoryId,
    isMediaReady,
    isVideoStory,
    isPaused,
    isTyping,
    pausedByVisibility,
    durationMs,
    handleNext
  ])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showDeleteConfirm) setShowDeleteConfirm(false)
        else if (showDetails) setShowDetails(false)
        else onClose()
        return
      }
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return
      if (e.key === 'ArrowRight') {
        e.preventDefault()
        handleNext()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        handlePrev()
      } else if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault()
        if (!showDetails && !showDeleteConfirm) setIsPaused((p) => !p)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleNext, handlePrev, onClose, showDeleteConfirm, showDetails])

  if (!currentStory) return null

  const allowsReplies = currentStory.allowsReplies !== false
  const failedTargets = (currentStory.targets ?? []).filter((target) => target.status === 'failed')
  const views = currentStory.views ?? []
  const replies = currentStory.replies ?? []
  const reactions = currentStory.reactions ?? []

  const handleContentPointerDown = (e: React.PointerEvent) => {
    const target = e.target as HTMLElement | null
    if (target?.closest('button, input, textarea, a')) return
    pointerStartRef.current = { x: e.clientX, y: e.clientY, t: Date.now() }
    setIsPaused(true)
  }

  const handleContentPointerUp = (e: React.PointerEvent) => {
    const start = pointerStartRef.current
    pointerStartRef.current = null
    setIsPaused(false)
    if (!start) return
    const dx = e.clientX - start.x
    const dy = e.clientY - start.y
    const dt = Date.now() - start.t
    if (Math.abs(dx) > 60 && Math.abs(dy) < 60 && dt < 900) {
      if (dx < 0) handleNext()
      else handlePrev()
    }
  }

  const handleSendReply = async () => {
    const text = replyText.trim()
    if (!text || isMe || isSendingReply) return
    const conversationId = findStoryConversation(currentStory)
    if (!conversationId) {
      toast.error(t('chat:stories.conversation_missing', 'Open a chat with this contact to reply.'))
      return
    }
    const conversation = useConversationStore
      .getState()
      .conversations.find((c) => c.id === conversationId)
    if (conversation?.isGroup && me && !canUserSendMessages(conversationId, String(me.id))) {
      toast.error(
        t('errors:only_admins_can_send_messages', 'Only admins can send messages in this group.')
      )
      return
    }
    if (conversation && !conversation.isGroup) {
      try {
        const { hasPendingIdentityChangeForConversation } = await import('@lib/peerIdentityTrust')
        if (await hasPendingIdentityChangeForConversation(conversationId)) {
          toast.error(
            t(
              'errors:identity_changed_blocked',
              'This contact security key changed. Verify it in Contact Info before sending a message.'
            ),
            { icon: '🛡️', duration: 8000 }
          )
          return
        }
      } catch (e) {
        logger.warn('Failed to check the identity pin', e)
      }
    }
    setIsSendingReply(true)
    try {
      const payload = {
        type: 'story_reply',
        text,
        storyId: String(currentStory.id),
        storyAuthorId: String(currentStory.senderId)
      }
      await useMessageStore.getState().sendMessage(conversationId, {
        content: JSON.stringify(payload)
      })
      setReplyText('')
      setIsTyping(false)
      toast.success(t('chat:stories.reply_sent'))
    } catch (e) {
      logger.error('Failed to send story reply', e)
      toast.error(t('chat:stories.reply_failed', 'Failed to send reply'))
    } finally {
      setIsSendingReply(false)
    }
  }

  const handleReaction = async (emoji: string) => {
    if (reactionSent) return
    const ok = await useStoryStore.getState().sendStoryReaction(String(currentStory.id), emoji)
    if (ok) {
      setReactionSent(true)
      toast.success(t('chat:stories.reaction_sent', 'Reaction sent'))
    } else {
      toast.error(t('chat:stories.reaction_failed', 'Failed to send reaction'))
    }
  }

  const handleDelete = async () => {
    if (isDeleting) return
    setIsDeleting(true)
    try {
      await useStoryStore.getState().deleteStory(String(currentStory.id))
      toast.success(t('chat:stories.story_deleted'))
      setShowDeleteConfirm(false)
    } catch (e: unknown) {
      toast.error(formatApiErrorOr(e, apiErrorTranslator(t), t('chat:stories.delete_failed')))
    } finally {
      setIsDeleting(false)
    }
  }

  const handleRetry = async () => {
    if (isRetrying) return
    setIsRetrying(true)
    try {
      await useStoryStore.getState().retryStoryDelivery(String(currentStory.id))
    } finally {
      setIsRetrying(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[100] bg-black flex flex-col">
      <div className="absolute top-[calc(0.5rem+env(safe-area-inset-top,0px))] left-0 right-0 px-2 flex gap-1 z-30">
        {stories.map((s, idx) => (
          <div key={s.id} className="h-1 flex-1 bg-white/20 rounded-full overflow-hidden">
            <div
              className="h-full bg-white transition-all duration-75 ease-linear"
              style={{
                width: `${idx < currentIndex ? 100 : idx === currentIndex ? progress : 0}%`
              }}
            />
          </div>
        ))}
      </div>

      <div className="absolute top-[calc(1.5rem+env(safe-area-inset-top,0px))] left-0 right-0 px-4 flex justify-between items-center z-30 bg-gradient-to-b from-black/60 to-transparent pb-4 pt-2 pointer-events-auto">
        <div className="flex items-center gap-2 min-w-0">
          {profile.avatarUrl ? (
            <img
              width="32"
              height="32"
              loading="lazy"
              decoding="async"
              src={toAbsoluteUrl(profile.avatarUrl)}
              alt={t('common:defaults.avatar')}
              className="w-8 h-8 rounded-full border border-black/10 dark:border-white/10 object-cover"
            />
          ) : (
            <DefaultAvatar
              name={profile.name}
              id={targetUser?.id}
              className="w-8 h-8 border border-black/10 dark:border-white/10"
            />
          )}
          <div className="min-w-0">
            <p className="text-white text-sm font-bold shadow-sm drop-shadow-md truncate">
              {profile.name}
            </p>
            <p className="text-white/80 text-2xs font-medium drop-shadow-md">
              {formatClock(currentStory.createdAt)}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setIsPaused((p) => !p)}
            aria-label={
              isPaused ? t('chat:stories.resume', 'Resume') : t('chat:stories.pause', 'Pause')
            }
            className="p-2 text-white/80 hover:text-white transition-colors drop-shadow-md"
          >
            {isPaused ? <FiPlay size={20} /> : <FiPause size={20} />}
          </button>
          {isVideoStory && (
            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              aria-label={
                muted ? t('chat:stories.unmute', 'Unmute') : t('chat:stories.mute', 'Mute')
              }
              className="p-2 text-white/80 hover:text-white transition-colors drop-shadow-md"
            >
              {muted ? <FiVolumeX size={20} /> : <FiVolume2 size={20} />}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setDetailsTab('views')
              setShowDetails(true)
            }}
            aria-label={t('chat:stories.details', 'Details')}
            className="p-2 text-white/80 hover:text-white transition-colors drop-shadow-md"
          >
            <FiInfo size={20} />
          </button>
          {isMe && (
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(true)}
              aria-label={t('common:actions.delete', 'Delete')}
              className="p-2 text-white/80 hover:text-red-500 transition-colors drop-shadow-md"
            >
              <FiTrash2 size={20} />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:actions.close', 'Close')}
            className="p-2 text-white/80 hover:text-white transition-colors drop-shadow-md"
          >
            <FiX size={24} />
          </button>
        </div>
      </div>

      <div
        className="flex-1 relative flex items-center justify-center bg-stone-900 overflow-hidden group select-none"
        style={{ touchAction: 'pan-y' }}
        onPointerDown={handleContentPointerDown}
        onPointerUp={handleContentPointerUp}
        onPointerCancel={resetPointer}
        onPointerLeave={resetPointer}
      >
        <button
          type="button"
          aria-label={t('common:actions.previous', 'Previous')}
          onClick={(e) => {
            e.stopPropagation()
            handlePrev()
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute left-2 top-1/2 -translate-y-1/2 z-20 p-2 rounded-full bg-black/40 text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity disabled:opacity-0"
          disabled={currentIndex <= 0}
        >
          <FiChevronLeft size={26} />
        </button>
        <button
          type="button"
          aria-label={t('common:actions.next', 'Next')}
          onClick={(e) => {
            e.stopPropagation()
            handleNext()
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute right-2 top-1/2 -translate-y-1/2 z-20 p-2 rounded-full bg-black/40 text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
        >
          <FiChevronRight size={26} />
        </button>

        {currentStory.decryptedData ? (
          <>
            {mediaBlobUrl && !videoFailed ? (
              isVideoStory ? (
                <video
                  key={String(currentStory.id)}
                  ref={videoRef}
                  src={mediaBlobUrl}
                  autoPlay={!isPaused}
                  playsInline
                  muted={muted}
                  className="w-full h-full object-contain"
                  onLoadedMetadata={(e) => {
                    const video = e.currentTarget
                    const videoMs = Number.isFinite(video.duration)
                      ? video.duration * 1000
                      : STORY_PLAYBACK_MAX_VIDEO_MS
                    setDurationMs(Math.min(videoMs, STORY_PLAYBACK_MAX_VIDEO_MS))
                    setIsMediaReady(true)
                  }}
                  onTimeUpdate={(e) => {
                    const video = e.currentTarget
                    const videoMs = Number.isFinite(video.duration)
                      ? video.duration * 1000
                      : STORY_PLAYBACK_MAX_VIDEO_MS
                    const capMs = Math.min(videoMs, STORY_PLAYBACK_MAX_VIDEO_MS)
                    const currentMs = video.currentTime * 1000
                    const next = capMs > 0 ? Math.min(100, (currentMs / capMs) * 100) : 0
                    progressRef.current = next
                    setProgress(next)
                    if (currentMs >= capMs - 80) handleNext()
                  }}
                  onEnded={() => {
                    if (!isPaused && !isTyping) handleNext()
                  }}
                  onError={() => {
                    logger.warn('Story video failed to play; using timed fallback')
                    setVideoFailed(true)
                    setDurationMs(DEFAULT_STORY_DURATION_MS)
                    setIsMediaReady(true)
                  }}
                />
              ) : (
                <img
                  loading="eager"
                  fetchPriority="high"
                  decoding="async"
                  src={mediaBlobUrl}
                  width={imageDims?.width}
                  height={imageDims?.height}
                  alt={t('common:defaults.story')}
                  className="w-full h-full object-contain"
                />
              )
            ) : hasMedia && !videoFailed && !mediaBlobUrl ? (
              <div className="flex flex-col items-center justify-center gap-3">
                <div className="animate-spin w-8 h-8 border-4 border-black/10 dark:border-white/10 border-t-white rounded-full" />
                <span className="text-white/60 text-xs font-medium uppercase tracking-wider">
                  {t('media.decrypting', 'Decrypting...')}
                </span>
              </div>
            ) : null}

            {captionText && (
              <div
                className={
                  hasMedia
                    ? 'absolute bottom-28 left-0 right-0 px-6 pb-4 flex flex-col items-center bg-gradient-to-t from-black/80 via-black/40 to-transparent z-10 pt-16 pointer-events-none'
                    : 'absolute inset-0 flex flex-col items-center justify-center p-8 z-10 pointer-events-none'
                }
              >
                <h2
                  className={
                    hasMedia
                      ? 'text-white text-base md:text-lg font-medium text-center drop-shadow-md leading-relaxed'
                      : 'text-white text-3xl font-black text-center drop-shadow-lg leading-snug'
                  }
                >
                  {visibleCaption}
                </h2>
                {isLongCaption && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      setShowCaptionFull((v) => !v)
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    className="pointer-events-auto mt-2 text-xs font-bold text-white/90 underline drop-shadow-md"
                  >
                    {showCaptionFull
                      ? t('chat:stories.show_less', 'Show less')
                      : t('chat:stories.read_more', 'Read more')}
                  </button>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-col items-center justify-center gap-3">
            <div className="animate-spin w-8 h-8 border-4 border-black/10 dark:border-white/10 border-t-white rounded-full" />
            <span className="text-white/60 text-xs font-medium uppercase tracking-wider">
              {t('media.decrypting', 'Decrypting...')}
            </span>
          </div>
        )}
      </div>

      {!isMe && allowsReplies && (
        <div className="absolute bottom-0 left-0 right-0 p-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] bg-gradient-to-t from-black/80 to-transparent z-20 pointer-events-auto">
          <div className="max-w-lg mx-auto flex flex-col gap-2">
            <div className="flex items-center gap-1 sm:gap-2 justify-center">
              {STORY_REACTION_EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => void handleReaction(emoji)}
                  disabled={reactionSent}
                  aria-label={t('chat:stories.react_with', {
                    emoji,
                    defaultValue: `React ${emoji}`
                  })}
                  className="w-9 h-9 rounded-full bg-black/40 backdrop-blur-xl border border-white/10 text-lg leading-none hover:scale-110 active:scale-95 transition-all disabled:opacity-50"
                >
                  {emoji}
                </button>
              ))}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void handleSendReply()
              }}
              className="flex items-center gap-2 bg-black/40 backdrop-blur-xl rounded-full px-4 py-2 border border-text-secondary/10 shadow-lg"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <input
                type="text"
                name="storyReply"
                autoComplete="off"
                enterKeyHint="send"
                aria-label={t('input.message_text')}
                placeholder={t('chat:stories.reply_placeholder', 'Reply to story...')}
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                onFocus={() => setIsTyping(true)}
                onBlur={() => setIsTyping(false)}
                className="flex-1 bg-transparent border-none text-white text-sm focus:outline-none placeholder:text-white/60"
              />
              <button
                type="submit"
                disabled={!replyText.trim() || isSendingReply}
                aria-label={t('input.send_message')}
                className="text-white p-1.5 hover:text-accent hover:scale-110 active:scale-95 transition-all disabled:opacity-30 disabled:hover:scale-100"
              >
                <FiSend size={18} aria-hidden="true" />
              </button>
            </form>
          </div>
        </div>
      )}

      {showDetails && (
        <div className="absolute inset-0 z-40 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-bg-main w-full max-w-md max-h-[75vh] rounded-3xl border border-text-secondary/10 shadow-2xl overflow-hidden flex flex-col">
            <div className="p-4 border-b border-text-secondary/10 flex items-center justify-between gap-2">
              <h3 className="font-bold text-text-primary text-base">
                {t('chat:stories.details', 'Story details')}
              </h3>
              <button
                type="button"
                onClick={() => setShowDetails(false)}
                aria-label={t('common:actions.close', 'Close')}
                className="p-1.5 text-text-secondary hover:text-text-primary rounded-full bg-black/5 dark:bg-white/5"
              >
                <FiX size={18} />
              </button>
            </div>

            {isMe && (
              <div className="flex border-b border-text-secondary/10">
                <button
                  type="button"
                  onClick={() => setDetailsTab('views')}
                  className={`flex-1 py-2.5 text-xs font-bold flex items-center justify-center gap-1.5 transition-colors ${
                    detailsTab === 'views'
                      ? 'text-accent border-b-2 border-accent'
                      : 'text-text-secondary'
                  }`}
                >
                  <FiEye size={14} />
                  {t('chat:stories.views', 'Views')} ({views.length})
                </button>
                <button
                  type="button"
                  onClick={() => setDetailsTab('replies')}
                  className={`flex-1 py-2.5 text-xs font-bold flex items-center justify-center gap-1.5 transition-colors ${
                    detailsTab === 'replies'
                      ? 'text-accent border-b-2 border-accent'
                      : 'text-text-secondary'
                  }`}
                >
                  <FiMessageCircle size={14} />
                  {t('chat:stories.replies', 'Replies')} ({replies.length})
                </button>
              </div>
            )}

            <div className="p-3 overflow-y-auto flex-1">
              {isMe && detailsTab === 'views' && (
                <div className="space-y-1">
                  {views.length === 0 ? (
                    <p className="text-xs text-text-secondary text-center py-6">
                      {t('chat:stories.no_views', 'No views yet.')}
                    </p>
                  ) : (
                    views.map((view) => (
                      <StoryPersonRow
                        key={String(view.viewerId)}
                        userId={String(view.viewerId)}
                        subtitle={new Date(view.viewedAt).toLocaleString()}
                      />
                    ))
                  )}
                </div>
              )}

              {isMe && detailsTab === 'replies' && (
                <div className="space-y-1">
                  {replies.length === 0 && reactions.length === 0 ? (
                    <p className="text-xs text-text-secondary text-center py-6">
                      {t('chat:stories.no_replies', 'No replies yet.')}
                    </p>
                  ) : (
                    <>
                      {replies.map((reply) => (
                        <StoryPersonRow
                          key={reply.id}
                          userId={String(reply.senderId)}
                          subtitle={reply.text}
                        />
                      ))}
                      {reactions.length > 0 && (
                        <div className="pt-2 mt-2 border-t border-text-secondary/10 space-y-1">
                          {reactions.map((reaction) => (
                            <StoryPersonRow
                              key={`${String(reaction.senderId)}-${reaction.emoji}`}
                              userId={String(reaction.senderId)}
                              subtitle={reaction.emoji}
                            />
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              <div className="mt-3 pt-3 border-t border-text-secondary/10 space-y-2 text-xs text-text-secondary">
                <div className="flex justify-between gap-2">
                  <span>{t('chat:stories.posted_at', 'Posted')}</span>
                  <span className="text-text-primary">
                    {new Date(currentStory.createdAt).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span>{t('chat:stories.expires_in', 'Expires in')}</span>
                  <span className="text-text-primary">
                    {formatRemaining(currentStory.expiresAt)}
                  </span>
                </div>
                {isMe && (currentStory.targets ?? []).length > 0 && (
                  <div className="flex justify-between gap-2">
                    <span>{t('chat:stories.delivery', 'Delivery')}</span>
                    <span className="text-text-primary">
                      {t('chat:stories.delivered_count', {
                        delivered: (currentStory.targets ?? []).filter((x) => x.status === 'sent')
                          .length,
                        total: (currentStory.targets ?? []).length
                      })}
                    </span>
                  </div>
                )}
                {isMe && failedTargets.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleRetry()}
                    disabled={isRetrying}
                    className="w-full mt-2 py-2.5 rounded-xl bg-accent/10 text-accent font-bold flex items-center justify-center gap-2 hover:bg-accent/20 disabled:opacity-60 transition-colors"
                  >
                    <FiRefreshCw size={14} className={isRetrying ? 'animate-spin' : ''} />
                    {t('chat:stories.retry_failed', {
                      count: failedTargets.length,
                      defaultValue: `Retry failed delivery (${failedTargets.length})`
                    })}
                  </button>
                )}
              </div>

              {isMe && (
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(true)}
                  className="w-full mt-4 py-2.5 rounded-xl bg-red-500/10 text-red-500 font-bold flex items-center justify-center gap-2 hover:bg-red-500/20 transition-colors"
                >
                  <FiTrash2 size={14} />
                  {t('common:actions.delete', 'Delete')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showDeleteConfirm && (
        <div className="absolute inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-bg-main w-full max-w-sm rounded-2xl border border-text-secondary/10 shadow-2xl p-5 space-y-4">
            <div>
              <h3 className="font-bold text-text-primary text-base">
                {t('chat:stories.delete_confirm_title', 'Delete story?')}
              </h3>
              <p className="text-sm text-text-secondary mt-1">
                {t(
                  'chat:stories.delete_confirm_desc',
                  'This story will be removed for everyone right away.'
                )}
              </p>
            </div>
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                disabled={isDeleting}
                className="px-4 py-2 rounded-xl text-sm font-bold text-text-secondary hover:bg-black/5 dark:hover:bg-white/5 transition-colors"
              >
                {t('common:actions.cancel', 'Cancel')}
              </button>
              <button
                type="button"
                onClick={() => void handleDelete()}
                disabled={isDeleting}
                className="px-4 py-2 rounded-xl text-sm font-bold bg-red-500 text-white hover:bg-red-600 disabled:opacity-60 transition-colors"
              >
                {t('common:actions.delete', 'Delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
