// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useMemo, useState, memo, lazy, Suspense } from 'react'
import { Message } from '@store/conversation'
import { useAuthStore } from '@store/auth'
import { FiClock, FiEyeOff, FiCamera, FiVideo, FiEye, FiVolumeX } from 'react-icons/fi'
import LinkPreviewCard from './LinkPreviewCard'
import LazyImage from './LazyImage'
import { formatTime } from '@utils/date'
import MarkdownMessage from './MarkdownMessage'
import clsx from 'clsx'
import { useUserProfile } from '@hooks/useUserProfile'
import { useSettingsStore } from '@store/settings'
import { useMessageStore } from '@store/message'
import { formatTimerDuration } from '@lib/disappearingMessages'
import { subscribeExpiryClock } from '@lib/expiryClock'
import { AUTO_DECRYPT_MAX_BYTES, resolveFileMimeType } from '@lib/fileMetadata'
import { isViewOnceExpired } from '@lib/viewOnce'
import { useTranslation } from 'react-i18next'
import PollMessage from './PollMessage'
import { createPollState, parsePollCreatePayload } from '@lib/polls'
import { parseLinkPreviewPayload } from '@lib/linkPreview'

const FileAttachment = lazy(() => import('./FileAttachment'))
const VoiceMessagePlayer = lazy(() => import('./VoiceMessagePlayer'))

const ReplyQuote = ({ message }: { message: Message }) => {
  const { t } = useTranslation('chat')
  const profile = useUserProfile(message.sender as { id: string; encryptedProfile?: string | null })
  const currentUser = useAuthStore.getState().user
  const isMe = message.senderId === currentUser?.id
  const authorName = isMe ? 'You' : profile.name || 'Unknown'
  let contentPreview: string

  if (message.poll) contentPreview = `📊 ${message.poll.question}`
  else if (message.isViewOnce) contentPreview = `[${t('messages.view_once_message')}]`
  else if (message.duration) contentPreview = 'Voice Message'
  else if (message.fileName) contentPreview = message.fileName
  else if (message.fileUrl) contentPreview = 'File'
  else contentPreview = message.content || '...'

  return (
    <div className="mb-1.5 p-2 rounded-lg bg-black/20 border-l-4 border-accent/50">
      <p className="text-xs font-bold text-accent/80">{authorName}</p>
      <div className="text-text-primary/70 truncate text-sm">
        <MarkdownMessage content={contentPreview} isOwn={isMe} />
      </div>
    </div>
  )
}

interface Props {
  message: Message
  isOwn: boolean
  onImageClick?: (message: Message) => void
  isLastInSequence?: boolean
}

function MessageBubble({ message, isOwn, onImageClick, isLastInSequence = true }: Props) {
  const { t } = useTranslation('chat')
  const privacyCloak = useSettingsStore((s) => s.privacyCloak)
  const [timeLeft, setTimeLeft] = useState<string | null>(null)
  const [isTextExpanded, setIsTextExpanded] = useState(false)

  const fallbackPollPayload = message.poll ? null : parsePollCreatePayload(message.content)
  const poll =
    message.poll ??
    (fallbackPollPayload
      ? createPollState(fallbackPollPayload, String(message.senderId))
      : undefined)
  const content = poll ? '' : message.content || ''
  const linkPreview = useMemo(
    () => parseLinkPreviewPayload(message.linkPreview, content),
    [message.linkPreview, content]
  )
  const isLongMessage = content.length > 800 || content.split('\n').length > 12
  const isDecryptionFailure =
    content === '<Decryption Failed>' || content.includes('[Decryption Failed')
  const isPlaceholder =
    content === 'waiting_for_key' ||
    content.startsWith('[') ||
    content === 'Decryption failed' ||
    isDecryptionFailure

  const cloakClass = privacyCloak
    ? 'blur-[6px] opacity-75 hover:blur-none hover:opacity-100 active:blur-none active:opacity-100 transition-all duration-300 select-none'
    : ''

  useEffect(() => {
    if (!message.autoDelete || message.deletedAt) {
      setTimeLeft(null)
      return
    }
    if (!message.expiresAt) {
      setTimeLeft(message.expireTimer ? formatTimerDuration(message.expireTimer) : null)
      return
    }

    const checkExpiration = () => {
      const expireTime = new Date(message.expiresAt!).getTime()
      const now = Date.now()
      const diff = expireTime - now

      if (diff <= 0) {
        useMessageStore.getState().expireMessage(message.conversationId, message.id)
        setTimeLeft(null)
      } else {
        const hours = Math.floor(diff / 3600000)
        const minutes = Math.floor((diff % 3600000) / 60000)

        if (hours > 0) {
          setTimeLeft(`${hours}h ${minutes}m`)
        } else if (minutes > 0) {
          setTimeLeft(`${minutes}m`)
        } else {
          setTimeLeft(`< 1m`)
        }
      }
    }

    checkExpiration()

    return subscribeExpiryClock(checkExpiration)
  }, [
    message.autoDelete,
    message.expiresAt,
    message.expireTimer,
    message.deletedAt,
    message.id,
    message.conversationId
  ])

  useEffect(() => {
    if (
      !message.isViewOnce ||
      message.isViewed ||
      message.viewOnceState ||
      message.isDeletedLocal
    ) {
      return
    }
    const checkViewOnceExpiry = () => {
      if (isViewOnceExpired(message, Date.now())) {
        useMessageStore.getState().expireViewOnceMessage(message.conversationId, message.id)
      }
    }
    checkViewOnceExpiry()
    return subscribeExpiryClock(checkViewOnceExpiry)
  }, [
    message.isViewOnce,
    message.isViewed,
    message.viewOnceState,
    message.isDeletedLocal,
    message.createdAt,
    message.sentAt,
    message.conversationId,
    message.id
  ])

  const resolvedFileType = resolveFileMimeType(message.fileType, message.fileName)
  const viewOnceExpiredNow = message.isViewOnce && isViewOnceExpired(message, Date.now())
  const hasKnownSmallSize =
    typeof message.fileSize === 'number' && message.fileSize <= AUTO_DECRYPT_MAX_BYTES
  const isImage = resolvedFileType.startsWith('image/') && hasKnownSmallSize
  const isVoiceMessage = resolvedFileType === 'audio/webm' && hasKnownSmallSize
  const isDeleted = !!message.deletedAt

  const hasBubbleStyle =
    !isPlaceholder && (!message.fileUrl || (message.fileUrl && !isImage && !isVoiceMessage))

  const bubbleClasses = clsx('relative max-w-md md:max-w-lg shadow-neumorphic-bubble rounded-2xl', {
    'px-4 py-3': hasBubbleStyle,
    'bg-accent text-accent-foreground': isOwn && !isDeleted,
    'bg-bg-surface text-text-primary': !isOwn && !isDeleted,
    'bg-bg-main text-text-secondary rounded-xl shadow-neumorphic-concave italic text-xs py-2 px-3':
      isDeleted,
    'rounded-bl-2xl': isOwn,
    'rounded-br-2xl': !isOwn,
    'rounded-br-sm': isOwn && isLastInSequence,
    'rounded-bl-sm': !isOwn && isLastInSequence,
    'p-1': isImage && !message.content
  })

  return (
    <div className={bubbleClasses}>
      {message.repliedTo && <ReplyQuote message={message.repliedTo} />}

      <div className={cloakClass}>
        {isDeleted ? (
          <span className="flex items-center gap-2 opacity-60">🚫 Message deleted</span>
        ) : (
          <>
            {message.isViewOnce ? (
              <div className="p-3 bg-black/20 rounded-xl flex items-center justify-center min-w-[160px] my-1 mx-2 border border-text-secondary/10">
                {message.isViewed || message.viewOnceState === 'opened' ? (
                  <div className="flex items-center gap-2 text-text-secondary italic select-none">
                    <FiEyeOff size={18} />
                    <span className="text-sm font-medium">{t('messages.opened', 'Opened')}</span>
                  </div>
                ) : message.viewOnceState === 'expired' || viewOnceExpiredNow ? (
                  <div className="flex items-center gap-2 text-text-secondary italic select-none">
                    <FiClock size={18} />
                    <span className="text-sm font-medium">
                      {t('messages.view_once_expired', 'View once expired')}
                    </span>
                  </div>
                ) : message.viewOnceState === 'invalid' ? (
                  <div className="flex items-center gap-2 text-text-secondary italic select-none">
                    <FiEyeOff size={18} />
                    <span className="text-sm font-medium">
                      {t('messages.view_once_unavailable', 'View once unavailable')}
                    </span>
                  </div>
                ) : isOwn ? (
                  <div className="flex items-center gap-2 text-text-secondary italic select-none">
                    <FiEye size={18} />
                    <span className="text-sm font-medium">
                      {t('messages.view_once_message', 'View once message')}
                    </span>
                  </div>
                ) : (
                  <button
                    onClick={() => onImageClick?.(message)}
                    className="flex items-center gap-2 text-accent hover:text-indigo-400 hover:scale-105 active:scale-95 transition-all"
                  >
                    {resolvedFileType.startsWith('video/') ? (
                      <FiVideo size={20} />
                    ) : message.fileUrl ? (
                      <FiCamera size={20} />
                    ) : (
                      <FiEye size={20} />
                    )}
                    <span className="text-sm font-bold tracking-wider uppercase">
                      {t('messages.view_once', 'View Once')}
                    </span>
                  </button>
                )}
              </div>
            ) : (
              <>
                {poll ? <PollMessage message={message} poll={poll} isOwn={isOwn} /> : null}
                {isVoiceMessage && message.fileUrl && (
                  <div className="p-2 w-full max-w-[280px]">
                    <Suspense fallback={null}>
                      <VoiceMessagePlayer message={message} />
                    </Suspense>
                  </div>
                )}

                {message.fileUrl && isImage && (
                  <button
                    onClick={() => onImageClick?.(message)}
                    className="block w-full min-w-[200px] sm:min-w-[250px] relative"
                  >
                    <LazyImage
                      message={message}
                      alt={message.fileName || t('media.image_alt')}
                      className="rounded-lg max-h-[350px] w-full object-cover cursor-pointer hover:opacity-95"
                    />
                  </button>
                )}

                {message.fileUrl && !isImage && !isVoiceMessage && (
                  <Suspense fallback={null}>
                    <FileAttachment message={message} isOwn={isOwn} />
                  </Suspense>
                )}

                {!!content && (
                  <div className={message.fileUrl ? 'mt-2' : ''}>
                    {isPlaceholder ? (
                      <p className="text-base whitespace-pre-wrap break-words italic text-text-secondary">
                        {isDecryptionFailure
                          ? 'Waiting for the key of this message. The message will appear when the sender is online.'
                          : content}
                      </p>
                    ) : (
                      <div
                        className={clsx('text-base break-words w-full', {
                          'text-white/95': isOwn,
                          'text-text-primary': !isOwn
                        })}
                      >
                        <div
                          className={clsx('relative overflow-hidden transition-all duration-300', {
                            'max-h-[250px]': isLongMessage && !isTextExpanded,
                            'max-h-none': !isLongMessage || isTextExpanded
                          })}
                          style={
                            isLongMessage && !isTextExpanded
                              ? {
                                  maskImage:
                                    'linear-gradient(to bottom, black 60%, transparent 100%)',
                                  WebkitMaskImage:
                                    'linear-gradient(to bottom, black 60%, transparent 100%)'
                                }
                              : {}
                          }
                        >
                          <MarkdownMessage content={content} isOwn={isOwn} />
                        </div>

                        {isLongMessage && (
                          <button
                            onClick={() => setIsTextExpanded(!isTextExpanded)}
                            className={clsx(
                              'mt-2 text-xs font-bold uppercase tracking-wider block active:scale-95 transition-all',
                              {
                                'text-white/80 hover:text-white': isOwn,
                                'text-accent hover:text-indigo-400': !isOwn
                              }
                            )}
                          >
                            {isTextExpanded ? 'Show Less' : 'Read More'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {linkPreview && !message.fileUrl && !message.isViewOnce && (
              <div className="mt-2">
                <LinkPreviewCard preview={linkPreview} />
              </div>
            )}
          </>
        )}
      </div>

      <div
        className={clsx('text-xs mt-1.5 flex items-center gap-1.5 select-none', {
          'absolute bottom-2 right-2 bg-black/40 backdrop-blur-sm px-1.5 py-0.5 rounded text-white shadow-sm':
            isImage && !message.content && !message.isViewOnce,
          'justify-end': !isImage || message.content || message.isViewOnce,
          'text-white/80': isOwn && (!isImage || message.content || message.isViewOnce),
          'text-text-secondary': !isOwn && (!isImage || message.content || message.isViewOnce)
        })}
      >
        {message.isViewOnce && <FiEye size={12} className="opacity-70" />}
        {message.isSilent && (
          <FiVolumeX
            size={12}
            className="opacity-60 text-text-secondary"
            title={t('messages.sent_silently')}
          />
        )}
        {timeLeft && (
          <span className="flex items-center gap-1 text-2xs font-bold text-red-500 bg-red-500/10 px-1 rounded mr-1">
            <FiClock size={10} /> {timeLeft}
          </span>
        )}
        <time
          className="text-2xs font-medium tracking-wide opacity-90"
          dateTime={message.sentAt ? new Date(message.sentAt).toISOString() : message.createdAt}
        >
          {formatTime(message.sentAt ? new Date(message.sentAt).toISOString() : message.createdAt)}
        </time>
        {message.isEdited && (
          <span className="opacity-70 italic text-2xs">{t('messages.edited', '(edited)')}</span>
        )}
      </div>
    </div>
  )
}

export default memo(MessageBubble)
