// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { sendConversationTyping } from '@lib/presenceChannel'
import { useState, useRef, useEffect, useCallback, ChangeEvent, Suspense, lazy } from 'react'
import { motion } from 'framer-motion'
import {
  FiSmile,
  FiMic,
  FiAlertTriangle,
  FiPaperclip,
  FiSend,
  FiX,
  FiClock,
  FiPlus,
  FiEye,
  FiTrash2,
  FiEdit2,
  FiCpu,
  FiVolumeX,
  FiCrop,
  FiBarChart2,
  FiLink
} from 'react-icons/fi'
import clsx from 'clsx'
import toast from 'react-hot-toast'
import { useShallow } from 'zustand/react/shallow'
import { useMessageInputStore } from '@store/messageInput'
import { useConversationStore } from '@store/conversation'
import { TIMER_OPTIONS } from '@lib/disappearingMessages'
import { amIGroupAdmin } from '@lib/groupPseudonyms'
import { canUserSendMessages } from '@lib/groupPermissions'
import { useConnectionStore } from '@store/connection'
import { useAuthStore } from '@store/auth'
import { useThemeStore } from '@store/theme'
import { useSettingsStore } from '@store/settings'
import { useBurnerStore } from '@store/burner'
import { useVerificationStore } from '@store/verification'
import { LIMITS } from '@nyx/shared'
import { triggerSendFeedback } from '@utils/feedback'
import { useUserProfile } from '@hooks/useUserProfile'
import { isViewOnceComposerEligible } from '@lib/viewOnce'
import AttachmentCropperModal from './AttachmentCropperModal'
import PollCreateModal from './PollCreateModal'
import ImageEditorModal from './ImageEditorModal'
import Portal from './ui/Portal'
import LinkPreviewCard from './LinkPreviewCard'
import { findPreviewUrl, type LinkPreview } from '@lib/linkPreview'
import { fetchLinkPreviewForComposer } from '@lib/linkPreviewClient'
import { FiEdit3 } from 'react-icons/fi'
import { useTranslation } from 'react-i18next'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/MessageInput')

// About 250 KB of emoji picker, loaded only when the panel opens.
const EmojiPickerPanel = lazy(() => import('./EmojiPickerPanel'))

interface MessageInputProps {
  onSend: (data: { content: string; linkPreview?: LinkPreview }, whisper?: boolean) => void
  onTyping: () => void
  onVoiceSend: (blob: Blob, duration: number, whisper?: boolean) => void
  conversation: {
    id: string
    isGroup: boolean
    participants?: { id: string }[]
    expireTimer?: number | null
  }
}

function throttle<Args extends unknown[]>(func: (...args: Args) => void, limit: number) {
  let inThrottle = false
  return (...args: Args) => {
    if (!inThrottle) {
      func(...args)
      inThrottle = true
      setTimeout(() => {
        inThrottle = false
      }, limit)
    }
  }
}

const supportsFieldSizing = typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content')

const EditPreview = () => {
  const { t } = useTranslation('chat')
  const { editingMessage, setEditingMessage } = useMessageInputStore(
    useShallow((s) => ({
      editingMessage: s.editingMessage,
      setEditingMessage: s.setEditingMessage
    }))
  )
  if (!editingMessage) return null
  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 10 }}
      className="px-4 pb-2"
    >
      <div className="relative flex items-center justify-between bg-bg-main rounded-t-xl p-3 border-b border-accent/20 shadow-neumorphic-concave">
        <div className="flex flex-col border-l-2 border-accent pl-3">
          <span className="text-2xs font-mono uppercase tracking-widest text-accent flex items-center gap-1">
            <FiEdit2 size={10} /> {t('input.editing')}
          </span>
          <span className="text-xs text-text-secondary truncate max-w-[200px]">
            {editingMessage.content}
          </span>
        </div>
        <button
          onClick={() => setEditingMessage(null)}
          aria-label={t('common:actions.cancel')}
          className="p-1 rounded-full hover:bg-red-500/10 hover:text-red-500 transition-colors"
        >
          <FiX size={14} aria-hidden="true" />
        </button>
      </div>
    </motion.div>
  )
}

const ReplyPreview = () => {
  const { t } = useTranslation('chat')
  const { replyingTo, setReplyingTo } = useMessageInputStore(
    useShallow((state) => ({
      replyingTo: state.replyingTo,
      setReplyingTo: state.setReplyingTo
    }))
  )

  const profile = useUserProfile(
    replyingTo?.sender as { id: string; encryptedProfile?: string | null }
  )
  const currentUser = useAuthStore((state) => state.user)

  if (!replyingTo) return null

  const isMe = replyingTo.senderId === currentUser?.id
  const authorName = isMe ? t('input.you') : profile.name || t('input.unknown')
  let contentPreview = '...'

  if (replyingTo.poll) contentPreview = `📊 ${replyingTo.poll.question}`
  else if (replyingTo.isViewOnce) contentPreview = `[${t('messages.view_once_message')}]`
  else if (replyingTo.duration) contentPreview = `[${t('input.voice_transmission')}]`
  else if (replyingTo.fileName)
    contentPreview = `[${t('input.file_attachment', { fileName: replyingTo.fileName })}]`
  else if (replyingTo.fileUrl) contentPreview = `[${t('input.attachment')}]`
  else if (replyingTo.content) contentPreview = replyingTo.content

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 10 }}
      className="px-4 pb-2"
    >
      <div className="relative flex items-center justify-between bg-bg-main rounded-t-xl p-3 border-b border-accent/20 shadow-neumorphic-concave">
        <div className="flex flex-col border-l-2 border-accent pl-3">
          <span className="text-2xs font-mono uppercase tracking-widest text-accent">
            {t('input.replying_to', { name: authorName })}
          </span>
          <span className="text-xs text-text-secondary truncate max-w-[200px]">
            {contentPreview}
          </span>
        </div>
        <button
          onClick={() => setReplyingTo(null)}
          aria-label={t('common:actions.cancel')}
          className="p-1 rounded-full hover:bg-red-500/10 hover:text-red-500 transition-colors"
        >
          {' '}
          <FiX size={14} aria-hidden="true" />
        </button>
      </div>
    </motion.div>
  )
}

export default function MessageInput({
  onSend,
  onTyping,
  onVoiceSend,
  conversation
}: MessageInputProps) {
  const { t } = useTranslation(['chat', 'common'])

  const inputRef = useRef<HTMLTextAreaElement>(null)

  const [hasTextUI, setHasTextUI] = useState(false)

  useEffect(() => {
    if (!hasTextUI && inputRef.current) inputRef.current.style.height = ''
  }, [hasTextUI])

  const [showEmojiPicker, setShowEmojiPicker] = useState(false)
  const [showTimerMenu, setShowTimerMenu] = useState(false)
  const [showPlusMenu, setShowPlusMenu] = useState(false)
  const [showPollModal, setShowPollModal] = useState(false)
  const [isSilentSend, setIsSilentSend] = useState(false)
  const [previewCandidate, setPreviewCandidate] = useState<string | null>(null)
  const [linkPreview, setLinkPreview] = useState<LinkPreview | null>(null)
  const [isLoadingPreview, setIsLoadingPreview] = useState(false)
  const previewAbortRef = useRef<AbortController | null>(null)
  const linkPreviewsEnabled = useSettingsStore((s) => s.linkPreviewsEnabled)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const emojiPickerRef = useRef<HTMLDivElement>(null)
  const timerMenuRef = useRef<HTMLDivElement>(null)
  const plusMenuRef = useRef<HTMLDivElement>(null)
  const audioContextRef = useRef<AudioContext | null>(null)

  useEffect(() => {
    setIsSilentSend(false)
  }, [conversation.id])

  const {
    replyingTo,
    isViewOnce,
    setIsViewOnce,
    stagedFiles,
    addStagedFiles,
    removeStagedFile,
    clearStagedFiles,
    updateStagedFile,
    isHD,
    setIsHD,
    isVoiceAnonymized,
    setIsVoiceAnonymized,
    editingMessage,
    sendEdit
  } = useMessageInputStore(
    useShallow((s) => ({
      replyingTo: s.replyingTo,
      isViewOnce: s.isViewOnce,
      setIsViewOnce: s.setIsViewOnce,
      stagedFiles: s.stagedFiles,
      addStagedFiles: s.addStagedFiles,
      removeStagedFile: s.removeStagedFile,
      clearStagedFiles: s.clearStagedFiles,
      updateStagedFile: s.updateStagedFile,
      isHD: s.isHD,
      setIsHD: s.setIsHD,
      isVoiceAnonymized: s.isVoiceAnonymized,
      setIsVoiceAnonymized: s.setIsVoiceAnonymized,
      editingMessage: s.editingMessage,
      setEditingMessage: s.setEditingMessage,
      sendEdit: s.sendEdit
    }))
  )

  const expiresIn = conversation.expireTimer ?? null
  const canChangeTimer = !conversation.isGroup || amIGroupAdmin(conversation.id)
  const meId = useAuthStore((state) => state.user?.id)
  const canSendMessages = !conversation.isGroup || canUserSendMessages(conversation.id, meId ?? '')
  const { status: connectionStatus } = useConnectionStore(useShallow((s) => ({ status: s.status })))
  const blockedUserIds = useAuthStore((state) => state.blockedUserIds)
  const theme = useThemeStore((state) => state.theme)

  const [cropTarget, setCropTarget] = useState<{ id: string; url: string; file: File } | null>(null)
  const [paintTarget, setPaintTarget] = useState<{ id: string; file: File } | null>(null)

  const [isRecording, setIsRecording] = useState(false)
  const [recordingTime, setRecordingTime] = useState(0)
  const recordingTimeRef = useRef(0)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const recordingIntervalRef = useRef<NodeJS.Timeout | null>(null)
  const audioChunksRef = useRef<Blob[]>([])
  const shouldSendVoiceRef = useRef<boolean>(true)

  const isOneToOne = !conversation.isGroup
  const otherParticipant =
    isOneToOne &&
    (conversation.participants as { id: string }[] | undefined)?.find(
      (p) => p.id !== useAuthStore.getState().user?.id
    )
  const isOtherParticipantBlocked =
    isOneToOne && otherParticipant && blockedUserIds.includes(otherParticipant.id)
  const isConnected = connectionStatus === 'connected'

  const isBurner = conversation.id.startsWith('burner_')
  const burnerSession = useBurnerStore((s) => s.activeSessions[conversation.id])
  const isWaitingForGuest = isBurner && !burnerSession?.drState && !!useAuthStore.getState().user

  const hasIdentityAlert = useVerificationStore((s) => !!s.identityAlerts[conversation.id])
  const isOffline = !isConnected
  const canUseViewOnce =
    !editingMessage &&
    !replyingTo &&
    stagedFiles.length === 1 &&
    isViewOnceComposerEligible({
      fileType: stagedFiles[0]?.file.type,
      fileName: stagedFiles[0]?.file.name,
      hasQuote: false
    })

  useEffect(() => {
    if (isViewOnce && !canUseViewOnce) setIsViewOnce(false)
  }, [canUseViewOnce, isViewOnce, setIsViewOnce])

  useEffect(() => {
    if (!isViewOnce) return
    if (inputRef.current?.value) {
      inputRef.current.value = ''
      setHasTextUI(false)
    }
  }, [isViewOnce])
  // An unaccepted peer key change disables the composer, so nothing is sent to the new key.
  const isTextDisabled =
    !canSendMessages ||
    isOtherParticipantBlocked ||
    isWaitingForGuest ||
    hasIdentityAlert ||
    (isOffline && (isBurner || !!editingMessage))
  const isMediaDisabled = isTextDisabled || isOffline

  const getPlaceholderText = () => {
    if (!canSendMessages) return t('chat:input.placeholder_admins_only')
    if (isWaitingForGuest) return 'Waiting for guest to establish secure connection...'
    if (isOffline) return t('chat:input.placeholder_offline')
    return t('chat:input.placeholder')
  }

  useEffect(() => {
    if (editingMessage && inputRef.current) {
      inputRef.current.value = editingMessage.content || ''
      setHasTextUI(!!editingMessage.content)
      inputRef.current.focus()
    } else if (inputRef.current) {
      inputRef.current.value = ''
      setHasTextUI(false)
    }
  }, [editingMessage, setHasTextUI])

  useEffect(() => {
    previewAbortRef.current?.abort()
    previewAbortRef.current = null
    setIsLoadingPreview(false)
    setLinkPreview(null)
    const text = inputRef.current?.value || ''
    const canPreview =
      linkPreviewsEnabled &&
      !isBurner &&
      !isTextDisabled &&
      !editingMessage &&
      !isViewOnce &&
      stagedFiles.length === 0
    setPreviewCandidate(canPreview ? findPreviewUrl(text) : null)
  }, [
    conversation.id,
    linkPreviewsEnabled,
    isBurner,
    isTextDisabled,
    editingMessage,
    isViewOnce,
    stagedFiles.length
  ])

  const throttledTypingSignal = useCallback(
    throttle(() => {
      if (isConnected) onTyping()
    }, 3000),
    [isConnected, onTyping]
  )

  const sendTypingStop = useCallback(() => {
    sendConversationTyping(conversation.id, false)
  }, [conversation.id])

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (emojiPickerRef.current && !emojiPickerRef.current.contains(event.target as Node))
        setShowEmojiPicker(false)
      if (timerMenuRef.current && !timerMenuRef.current.contains(event.target as Node))
        setShowTimerMenu(false)
      if (plusMenuRef.current && !plusMenuRef.current.contains(event.target as Node))
        setShowPlusMenu(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  const [filePreviews, setFilePreviews] = useState<Map<string, string>>(new Map())
  const previewsRef = useRef<Map<string, { url: string; file: File }>>(new Map())

  useEffect(() => {
    const currentMap = previewsRef.current
    let changed = false
    const activeIds = new Set(stagedFiles.map((sf) => sf.id))

    for (const [id, data] of currentMap.entries()) {
      if (!activeIds.has(id)) {
        URL.revokeObjectURL(data.url)
        currentMap.delete(id)
        changed = true
      }
    }

    stagedFiles.forEach((sf) => {
      if (sf.file.type.startsWith('image/')) {
        const existing = currentMap.get(sf.id)

        if (!existing || existing.file !== sf.file) {
          if (existing) URL.revokeObjectURL(existing.url)

          const url = URL.createObjectURL(sf.file)
          currentMap.set(sf.id, { url, file: sf.file })
          changed = true
        }
      }
    })

    if (changed) {
      const justUrls = new Map<string, string>()
      currentMap.forEach((v, k) => justUrls.set(k, v.url))
      setFilePreviews(justUrls)
    }
  }, [stagedFiles])

  useEffect(() => {
    return () => {
      previewsRef.current.forEach((data) => URL.revokeObjectURL(data.url))
      previewsRef.current.clear()
      previewAbortRef.current?.abort()
    }
  }, [])

  const handleTextChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const newText = e.target.value
    const canPreview =
      linkPreviewsEnabled &&
      !isBurner &&
      !isTextDisabled &&
      !editingMessage &&
      !isViewOnce &&
      stagedFiles.length === 0
    const candidate = canPreview ? findPreviewUrl(newText) : null
    setPreviewCandidate(candidate)
    if (linkPreview && linkPreview.url !== candidate) {
      previewAbortRef.current?.abort()
      previewAbortRef.current = null
      setIsLoadingPreview(false)
      setLinkPreview(null)
    }

    const currentHasText = newText.trim().length > 0
    if (currentHasText !== hasTextUI) {
      setHasTextUI(currentHasText)
    }

    if (isConnected) {
      if (newText.length > 0) {
        throttledTypingSignal()
      } else {
        sendConversationTyping(conversation.id, false)
      }
    }
  }

  const handleLoadPreview = async () => {
    if (!previewCandidate || isLoadingPreview) return
    previewAbortRef.current?.abort()
    const controller = new AbortController()
    previewAbortRef.current = controller
    setIsLoadingPreview(true)
    try {
      const preview = await fetchLinkPreviewForComposer(previewCandidate, controller.signal)
      if (controller.signal.aborted) return
      if (preview) {
        setLinkPreview(preview)
      } else {
        toast.error(t('chat:input.link_preview_failed'))
      }
    } catch {
      if (!controller.signal.aborted) toast.error(t('chat:input.link_preview_failed'))
    } finally {
      if (previewAbortRef.current === controller) {
        previewAbortRef.current = null
        setIsLoadingPreview(false)
      }
    }
  }

  const handleEmojiClick = (emoji: string) => {
    if (inputRef.current) {
      inputRef.current.value += emoji
      setHasTextUI(true)
    }
    setShowEmojiPicker(false)
    setShowPlusMenu(false)
  }

  const handleLocalFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const selectedFiles = Array.from(e.target.files)
      const validFiles: File[] = []
      const MAX_FILE_SIZE = LIMITS.FILE_UPLOAD.FREE
      const MAX_FILES_PER_MESSAGE = 10

      if (stagedFiles.length + selectedFiles.length > MAX_FILES_PER_MESSAGE) {
        toast.error(
          t('chat:messages.max_files', {
            count: MAX_FILES_PER_MESSAGE,
            defaultValue: `You can only send up to ${MAX_FILES_PER_MESSAGE} files at once.`
          })
        )
        if (fileInputRef.current) fileInputRef.current.value = ''
        return
      }

      for (const file of selectedFiles) {
        if (file.size > MAX_FILE_SIZE) {
          toast.error(
            t('chat:messages.file_too_large', {
              size: Math.round(file.size / (1024 * 1024)),
              max: Math.round(MAX_FILE_SIZE / (1024 * 1024))
            })
          )
          continue
        }
        validFiles.push(file)
      }

      if (validFiles.length > 0) addStagedFiles(validFiles)
    }
    if (fileInputRef.current) fileInputRef.current.value = ''
  }
  const hasContentToSend = hasTextUI || stagedFiles.length > 0

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    if (!canSendMessages) return
    const currentText = inputRef.current?.value || ''

    if (!currentText.trim() && stagedFiles.length === 0) return
    if (!isConnected && (editingMessage || stagedFiles.length > 0 || isBurner)) return

    const silent = isSilentSend
    triggerSendFeedback()

    if (editingMessage) {
      await sendEdit(conversation.id, editingMessage.id, currentText)
      if (inputRef.current) inputRef.current.value = ''
      setHasTextUI(false)
      if (isConnected) sendTypingStop()
      return
    }

    if (stagedFiles.length > 0) {
      const filesToProcess = [...stagedFiles]
      clearStagedFiles()
      ;(async () => {
        for (const staged of filesToProcess) {
          await useMessageInputStore.getState().uploadFile(conversation.id, staged.file, silent)
        }
      })()
    }

    if (currentText.trim() && !isViewOnce) {
      const previewForMessage =
        linkPreview && previewCandidate && linkPreview.url === previewCandidate
          ? linkPreview
          : undefined
      onSend(
        { content: currentText, ...(previewForMessage ? { linkPreview: previewForMessage } : {}) },
        silent
      )

      previewAbortRef.current?.abort()
      previewAbortRef.current = null
      setIsLoadingPreview(false)
      setLinkPreview(null)
      setPreviewCandidate(null)
      if (inputRef.current) inputRef.current.value = ''
      setHasTextUI(false)
      setIsHD(false)
      setIsVoiceAnonymized(false)
    }

    if (silent) setIsSilentSend(false)
    if (isConnected) sendTypingStop()
    setShowEmojiPicker(false)
    setShowPlusMenu(false)
    setShowTimerMenu(false)
  }

  const handleStartRecording = async () => {
    if (!isConnected || !canSendMessages) return
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      let finalStream = stream

      if (isVoiceAnonymized) {
        const AudioContextClass =
          window.AudioContext ||
          (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        const audioCtx = new AudioContextClass()
        audioContextRef.current = audioCtx
        const source = audioCtx.createMediaStreamSource(stream)
        const filter = audioCtx.createBiquadFilter()
        filter.type = 'lowpass'
        filter.frequency.value = 800
        const oscillator = audioCtx.createOscillator()
        oscillator.type = 'sine'
        oscillator.frequency.value = 40
        const ringModulator = audioCtx.createGain()
        ringModulator.gain.value = 0
        oscillator.connect(ringModulator.gain)
        source.connect(ringModulator)
        ringModulator.connect(filter)
        const destination = audioCtx.createMediaStreamDestination()
        filter.connect(destination)
        oscillator.start()
        finalStream = destination.stream
      }

      const options = { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 64000 }
      mediaRecorderRef.current = new MediaRecorder(finalStream, options)
      audioChunksRef.current = []
      shouldSendVoiceRef.current = true

      mediaRecorderRef.current.ondataavailable = (event) => audioChunksRef.current.push(event.data)
      mediaRecorderRef.current.onstop = () => {
        if (shouldSendVoiceRef.current) {
          const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' })
          onVoiceSend(audioBlob, recordingTimeRef.current, isSilentSend)
          if (isSilentSend) setIsSilentSend(false)
        }
        stream.getTracks().forEach((track) => track.stop())
        setRecordingTime(0)
        recordingTimeRef.current = 0
      }

      mediaRecorderRef.current.start()
      setIsRecording(true)
      recordingIntervalRef.current = setInterval(() => {
        setRecordingTime((prev) => {
          const newTime = prev + 1
          recordingTimeRef.current = newTime
          return newTime
        })
      }, 1000)
    } catch (error) {
      logger.error('Mic access denied:', error)
    }
  }

  const handleStopRecording = () => {
    if (mediaRecorderRef.current && isRecording) {
      shouldSendVoiceRef.current = true
      mediaRecorderRef.current.stop()
      if (audioContextRef.current) {
        audioContextRef.current.close().catch(() => {})
        audioContextRef.current = null
      }
      setIsRecording(false)
      if (recordingIntervalRef.current) clearInterval(recordingIntervalRef.current)
    }
  }

  const handleCancelRecording = () => {
    if (mediaRecorderRef.current && isRecording) {
      shouldSendVoiceRef.current = false
      mediaRecorderRef.current.stop()
      if (audioContextRef.current) {
        audioContextRef.current.close().catch(() => {})
        audioContextRef.current = null
      }
      setIsRecording(false)
      if (recordingIntervalRef.current) clearInterval(recordingIntervalRef.current)
    }
  }

  return (
    <div className="bg-bg-main border-t border-text-secondary/10 z-20 relative pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] md:pb-0">
      <div className="absolute bottom-full left-0 w-full">
        <div className="px-4">
          <EditPreview />
          <ReplyPreview />

          {linkPreviewsEnabled &&
            !isBurner &&
            !editingMessage &&
            !isViewOnce &&
            stagedFiles.length === 0 &&
            previewCandidate &&
            (linkPreview ? (
              <div className="mb-2 relative max-w-sm">
                <LinkPreviewCard preview={linkPreview} />
                <button
                  type="button"
                  onClick={() => setLinkPreview(null)}
                  aria-label={t('chat:input.link_preview_remove')}
                  title={t('chat:input.link_preview_remove')}
                  className="absolute top-2 right-2 p-1.5 rounded-full bg-black/50 text-white hover:bg-red-500 transition-colors z-10"
                >
                  <FiX size={14} aria-hidden="true" />
                </button>
              </div>
            ) : (
              <div className="mb-2 flex items-center justify-between gap-3 p-2.5 rounded-xl bg-bg-surface shadow-neu-flat-light dark:shadow-neu-flat-dark border border-text-secondary/10 max-w-md">
                <span className="text-xs text-text-secondary truncate flex items-center gap-1.5 min-w-0">
                  <FiLink size={14} aria-hidden="true" />
                  <span className="truncate">{new URL(previewCandidate).hostname}</span>
                </span>
                <button
                  type="button"
                  onClick={handleLoadPreview}
                  disabled={isLoadingPreview || !isConnected || isTextDisabled}
                  className="px-3 py-1.5 rounded-lg text-xs font-bold uppercase tracking-wider bg-accent/10 text-accent hover:bg-accent/20 active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  {isLoadingPreview
                    ? t('chat:input.link_preview_loading')
                    : t('chat:input.link_preview')}
                </button>
              </div>
            ))}

          {stagedFiles.length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              className="mb-2 p-3 bg-bg-surface backdrop-blur-md rounded-2xl shadow-neumorphic-convex border border-text-secondary/10 flex gap-3 overflow-x-auto scrollbar-hide"
            >
              {stagedFiles.map((staged) => {
                const isImage = staged.file.type.startsWith('image/')
                const url = isImage ? filePreviews.get(staged.id) : null
                return (
                  <div
                    key={staged.id}
                    className="relative w-20 h-20 flex-shrink-0 rounded-xl shadow-neumorphic-concave overflow-hidden border border-text-secondary/10 group bg-bg-main"
                  >
                    {isImage && url ? (
                      <>
                        <img
                          width="80"
                          height="80"
                          loading="lazy"
                          decoding="async"
                          src={url}
                          alt={t('common:defaults.preview')}
                          className="w-full h-full object-cover opacity-80 group-hover:opacity-100 transition-opacity"
                        />
                        <div className="absolute top-1 left-1 flex items-center gap-1 z-10">
                          <button
                            type="button"
                            aria-label={t('modals:editor.draw')}
                            onClick={(e) => {
                              e.preventDefault()
                              setPaintTarget({ id: staged.id, file: staged.file })
                            }}
                            className="bg-black/60 hover:bg-accent text-white p-1 rounded-full backdrop-blur-md transition-colors"
                          >
                            <FiEdit3 size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            aria-label={t('modals:editor.crop')}
                            onClick={(e) => {
                              e.preventDefault()
                              setCropTarget({ id: staged.id, url, file: staged.file })
                            }}
                            className="bg-black/60 hover:bg-accent text-white p-1 rounded-full backdrop-blur-md transition-colors"
                          >
                            <FiCrop size={12} aria-hidden="true" />
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center text-text-secondary">
                        <FiPaperclip size={20} />
                        <span className="text-3xs mt-1 px-1 truncate w-full text-center">
                          {staged.file.name}
                        </span>
                      </div>
                    )}
                    <button
                      type="button"
                      aria-label={t('modals:editor.remove')}
                      onClick={() => removeStagedFile(staged.id)}
                      className="absolute top-1 right-1 bg-black/60 hover:bg-red-500 text-white p-1 rounded-full backdrop-blur-md transition-colors"
                    >
                      <FiX size={12} aria-hidden="true" />
                    </button>
                  </div>
                )
              })}
            </motion.div>
          )}
        </div>
      </div>

      {showEmojiPicker && (
        <div
          ref={emojiPickerRef}
          className="absolute bottom-24 left-4 z-50 shadow-2xl rounded-xl overflow-hidden"
        >
          <Suspense
            fallback={
              <div className="w-[350px] h-[450px] bg-bg-surface flex items-center justify-center text-text-secondary">
                {t('common:actions.loading')}
              </div>
            }
          >
            <EmojiPickerPanel dark={theme === 'dark'} onPick={handleEmojiClick} />
          </Suspense>
        </div>
      )}

      {showTimerMenu && (
        <div
          ref={timerMenuRef}
          className="absolute bottom-full left-10 mb-2 z-50 bg-bg-surface border border-text-secondary/10 rounded-xl shadow-xl overflow-hidden min-w-[120px]"
        >
          <div className="p-2 text-2xs uppercase font-bold text-text-secondary border-b border-text-secondary/10">
            {t('chat:input.auto_delete', 'Auto-Delete')}
          </div>
          {TIMER_OPTIONS.map((opt) => (
            <button
              key={opt.label}
              disabled={!canChangeTimer}
              onClick={() => {
                if (!canChangeTimer) return
                void useConversationStore
                  .getState()
                  .setConversationTimer(conversation.id, opt.value)
                setShowTimerMenu(false)
                setShowPlusMenu(false)
              }}
              className={clsx(
                'w-full text-left px-4 py-2 text-sm hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 transition-colors flex items-center justify-between disabled:opacity-40 disabled:cursor-not-allowed',
                expiresIn === opt.value ? 'text-orange-500 font-bold' : 'text-text-primary'
              )}
            >
              {opt.value === null ? t('chat:input.timer_off', 'Off') : opt.label}
              {expiresIn === opt.value && (
                <div className="w-1.5 h-1.5 rounded-full bg-orange-500" />
              )}
            </button>
          ))}
        </div>
      )}

      {showPlusMenu && (
        <div
          ref={plusMenuRef}
          className="absolute bottom-full left-4 mb-2 z-50 bg-bg-surface border border-text-secondary/10 rounded-xl shadow-xl overflow-hidden min-w-[160px] flex flex-col p-1"
        >
          <button
            onClick={() => {
              fileInputRef.current?.click()
              setShowPlusMenu(false)
            }}
            className="flex items-center gap-3 w-full text-left px-4 py-3 text-sm hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 rounded-lg transition-colors text-text-primary"
          >
            <FiPaperclip size={18} />
            <span>{t('input.attach_file')}</span>
          </button>
          <button
            disabled={!canChangeTimer}
            onClick={() => {
              if (!canChangeTimer) return
              setShowTimerMenu(true)
              setShowPlusMenu(false)
            }}
            className="flex items-center gap-3 w-full text-left px-4 py-3 text-sm hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 rounded-lg transition-colors text-text-primary disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <FiClock size={18} className={expiresIn ? 'text-orange-500' : ''} />
            <span>{t('input.set_timer')}</span>
          </button>
          <button
            type="button"
            aria-pressed={isViewOnce}
            disabled={isMediaDisabled || !canUseViewOnce}
            onClick={() => {
              setIsViewOnce(!isViewOnce)
              setShowPlusMenu(false)
            }}
            className="flex items-center gap-3 w-full text-left px-4 py-3 text-sm hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 rounded-lg transition-colors text-text-primary disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <FiEye size={18} className={isViewOnce ? 'text-accent' : ''} />
            <span>{t('input.toggle_view_once')}</span>
          </button>
          <button
            type="button"
            aria-pressed={isSilentSend}
            disabled={isTextDisabled}
            onClick={() => {
              setIsSilentSend(!isSilentSend)
              setShowPlusMenu(false)
            }}
            className="flex items-center gap-3 w-full text-left px-4 py-3 text-sm hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 rounded-lg transition-colors text-text-primary disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <FiVolumeX size={18} className={isSilentSend ? 'text-accent' : ''} />
            <span>{t('input.send_silent')}</span>
          </button>
          <button
            type="button"
            aria-pressed={isHD}
            onClick={() => {
              setIsHD(!isHD)
              setShowPlusMenu(false)
            }}
            className="flex items-center gap-3 w-full text-left px-4 py-3 text-sm hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 rounded-lg transition-colors text-text-primary font-bold"
          >
            <span className={isHD ? 'text-accent' : 'text-text-secondary'}>HD</span>
            <span>
              {isHD
                ? t('chat:input.hd_on', 'HD Quality: ON')
                : t('chat:input.hd_off', 'Standard Quality')}
            </span>
          </button>
          <button
            type="button"
            aria-pressed={isVoiceAnonymized}
            onClick={() => {
              setIsVoiceAnonymized(!isVoiceAnonymized)
              setShowPlusMenu(false)
            }}
            className="flex items-center gap-3 w-full text-left px-4 py-3 text-sm hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 rounded-lg transition-colors text-text-primary font-bold"
          >
            <FiCpu
              size={18}
              className={isVoiceAnonymized ? 'text-red-500' : 'text-text-secondary'}
            />
            <span className={isVoiceAnonymized ? 'text-red-500' : ''}>
              {isVoiceAnonymized
                ? t('chat:input.anon_on', 'Anon Voice: ON')
                : t('chat:input.anon_off', 'Anon Voice: OFF')}
            </span>
          </button>
          <button
            type="button"
            disabled={isTextDisabled}
            onClick={() => {
              setShowPollModal(true)
              setShowPlusMenu(false)
            }}
            className="flex items-center gap-3 w-full text-left px-4 py-3 text-sm hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 rounded-lg transition-colors text-text-primary disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <FiBarChart2 size={18} />
            <span>{t('input.create_poll')}</span>
          </button>
          <button
            onClick={() => {
              setShowEmojiPicker(true)
              setShowPlusMenu(false)
            }}
            className="flex items-center gap-3 w-full text-left px-4 py-3 text-sm hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 rounded-lg transition-colors text-text-primary"
          >
            <FiSmile size={18} />
            <span>{t('input.insert_emoji')}</span>
          </button>
        </div>
      )}

      {isOtherParticipantBlocked ? (
        <div className="flex items-center justify-between p-4 bg-red-500/10 rounded-xl border border-red-500/20 m-4">
          <div className="flex items-center gap-3 text-red-500">
            <FiAlertTriangle size={20} />
            <span className="font-bold text-sm">{t('input.transmission_blocked')}</span>
          </div>
          <button
            onClick={() => useAuthStore.getState().unblockUser(otherParticipant.id)}
            className="text-xs font-mono uppercase bg-red-500 text-white px-3 py-1.5 rounded-lg shadow-sm hover:bg-red-600"
          >
            {t('input.unblock_signal')}
          </button>
        </div>
      ) : isRecording ? (
        <div className="flex items-center gap-2 md:gap-4 animate-fade-in p-2 md:p-4 w-full">
          <button
            type="button"
            onClick={handleCancelRecording}
            aria-label={t('input.cancel_voice')}
            className="p-3 rounded-full text-text-secondary hover:text-red-500 hover:bg-red-500/10 transition-all flex-shrink-0"
          >
            <FiTrash2 size={20} />
          </button>
          <div className="flex-1 bg-bg-main shadow-neu-pressed dark:shadow-neu-pressed-dark rounded-full h-12 flex items-center px-4 md:px-6 gap-3 min-w-0">
            <div className="w-3 h-3 bg-red-500 rounded-full animate-pulse shadow-[0_0_8px_red] flex-shrink-0"></div>
            <span className="font-mono text-sm md:text-lg text-text-primary tracking-widest flex-shrink-0">
              {new Date(recordingTime * 1000).toISOString().slice(14, 19)}
            </span>
            <span className="hidden md:inline text-xs text-text-secondary uppercase tracking-wider ml-auto truncate">
              {t('input.recording_state')}
            </span>
          </div>
          <button
            type="button"
            onClick={handleStopRecording}
            aria-label={t('input.send_voice')}
            className="p-3 rounded-full bg-accent text-white shadow-neu-icon hover:scale-110 active:scale-95 transition-all flex-shrink-0"
          >
            <FiSend size={20} />
          </button>
        </div>
      ) : (
        <form
          onSubmit={handleSubmit}
          className="relative flex items-center gap-2 p-2 rounded-2xl bg-bg-main w-full m-2 md:m-4 shadow-neu-pressed dark:shadow-neu-pressed-dark max-w-[calc(100%-1rem)] md:max-w-[calc(100%-2rem)]"
        >
          <div className="hidden md:flex items-center gap-1">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              aria-label={t('chat:input.attach_file')}
              disabled={isMediaDisabled}
              className="p-3 rounded-xl text-text-secondary transition-all hover:text-accent active:scale-95 shadow-neu-icon dark:shadow-neu-icon-dark"
            >
              <FiPaperclip size={18} />
            </button>
            <button
              type="button"
              onClick={() => setShowTimerMenu(!showTimerMenu)}
              aria-label={t('chat:input.set_timer')}
              disabled={isMediaDisabled || !canChangeTimer}
              className={clsx(
                'p-3 rounded-xl transition-all active:scale-95 shadow-neu-icon dark:shadow-neu-icon-dark disabled:opacity-40 disabled:cursor-not-allowed',
                expiresIn
                  ? 'text-orange-500 bg-orange-500/10'
                  : 'text-text-secondary hover:text-orange-500'
              )}
            >
              <FiClock size={18} />
            </button>
            <button
              type="button"
              onClick={() => setIsViewOnce(!isViewOnce)}
              aria-label={t('chat:input.toggle_view_once')}
              aria-pressed={isViewOnce}
              disabled={isMediaDisabled || !canUseViewOnce}
              className={clsx(
                'p-3 rounded-xl transition-all active:scale-95 shadow-neu-icon dark:shadow-neu-icon-dark disabled:opacity-40 disabled:cursor-not-allowed',
                isViewOnce ? 'text-accent bg-accent/10' : 'text-text-secondary hover:text-accent'
              )}
            >
              <FiEye size={18} />
            </button>
            <button
              type="button"
              onClick={() => setIsSilentSend(!isSilentSend)}
              aria-label={t('chat:input.send_silent')}
              aria-pressed={isSilentSend}
              title={t('chat:input.send_silent')}
              disabled={isTextDisabled}
              className={clsx(
                'p-3 rounded-xl transition-all active:scale-95 shadow-neu-icon dark:shadow-neu-icon-dark disabled:opacity-40 disabled:cursor-not-allowed',
                isSilentSend ? 'text-accent bg-accent/10' : 'text-text-secondary hover:text-accent'
              )}
            >
              <FiVolumeX size={18} />
            </button>
            <button
              type="button"
              onClick={() => setIsHD(!isHD)}
              aria-label={t('chat:input.toggle_hd')}
              aria-pressed={isHD}
              disabled={isMediaDisabled}
              className={clsx(
                'p-3 rounded-xl transition-all active:scale-95 shadow-neu-icon dark:shadow-neu-icon-dark font-bold text-xs flex items-center justify-center',
                isHD ? 'text-accent bg-accent/10' : 'text-text-secondary hover:text-accent'
              )}
            >
              HD
            </button>
            <button
              type="button"
              onClick={() => setIsVoiceAnonymized(!isVoiceAnonymized)}
              aria-label={t('chat:input.toggle_anon_voice')}
              aria-pressed={isVoiceAnonymized}
              disabled={isMediaDisabled}
              className={clsx(
                'p-3 rounded-xl transition-all active:scale-95 shadow-neu-icon dark:shadow-neu-icon-dark font-bold text-xs flex items-center gap-1 justify-center',
                isVoiceAnonymized
                  ? 'text-red-500 bg-red-500/10 shadow-[inset_2px_2px_4px_rgba(0,0,0,0.4)]'
                  : 'text-text-secondary hover:text-red-400'
              )}
            >
              <FiCpu size={14} /> ANON
            </button>
            <button
              type="button"
              onClick={() => setShowEmojiPicker(!showEmojiPicker)}
              aria-label={t('chat:input.insert_emoji')}
              disabled={isTextDisabled}
              className="p-3 rounded-xl text-text-secondary transition-all hover:text-yellow-500 active:scale-95 shadow-neu-icon dark:shadow-neu-icon-dark"
            >
              <FiSmile size={18} />
            </button>
            <button
              type="button"
              onClick={() => setShowPollModal(true)}
              aria-label={t('chat:input.create_poll')}
              title={t('chat:input.create_poll')}
              disabled={isTextDisabled}
              className="p-3 rounded-xl text-text-secondary transition-all hover:text-accent active:scale-95 shadow-neu-icon dark:shadow-neu-icon-dark disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <FiBarChart2 size={18} />
            </button>
          </div>
          <div className="md:hidden flex items-center">
            <button
              type="button"
              onClick={() => setShowPlusMenu(!showPlusMenu)}
              aria-label={t('chat:input.more_actions')}
              disabled={isMediaDisabled}
              className={clsx(
                'p-3 rounded-xl transition-all active:scale-95 shadow-neu-icon dark:shadow-neu-icon-dark',
                showPlusMenu ? 'text-accent bg-accent/10' : 'text-text-secondary'
              )}
            >
              <motion.div
                animate={{ rotate: showPlusMenu ? 45 : 0 }}
                transition={{ duration: 0.2 }}
              >
                <FiPlus size={20} />
              </motion.div>
            </button>
          </div>

          <input
            type="file"
            multiple
            ref={fileInputRef}
            className="hidden"
            onChange={handleLocalFileChange}
            disabled={isMediaDisabled}
          />

          <div className="flex-1 relative group">
            <label htmlFor="message-composer" className="sr-only">
              {t('chat:input.message_text')}
            </label>
            <textarea
              id="message-composer"
              ref={inputRef}
              rows={1}
              onChange={handleTextChange}
              onInput={
                supportsFieldSizing
                  ? undefined
                  : (event) => {
                      const el = event.currentTarget
                      el.style.height = 'auto'
                      el.style.height = `${Math.min(el.scrollHeight, 128)}px`
                    }
              }
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.shiftKey) return
                event.preventDefault()
                // Safari sends the confirming Enter after compositionend with isComposing already false.
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                event.currentTarget.form?.requestSubmit()
              }}
              disabled={isTextDisabled || isViewOnce}
              enterKeyHint="send"
              placeholder={getPlaceholderText()}
              className="w-full h-auto max-h-32 min-h-10 resize-none overflow-y-auto bg-transparent border-none outline-none text-text-primary placeholder:text-text-secondary px-2 py-2 font-medium [field-sizing:content]"
            />
          </div>

          <div className="relative">
            {hasContentToSend ? (
              <button
                type="submit"
                aria-label={t('chat:input.send_message')}
                disabled={isTextDisabled}
                className="p-3 rounded-xl bg-accent text-white shadow-neu-flat dark:shadow-neu-flat-dark hover:-translate-y-0.5 active:translate-y-0 transition-all"
              >
                <FiSend size={18} className={hasContentToSend ? 'translate-x-0.5' : ''} />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStartRecording}
                aria-label={t('chat:input.record_voice')}
                disabled={isMediaDisabled}
                className="p-3 rounded-xl text-text-secondary shadow-neu-icon dark:shadow-neu-icon-dark hover:text-red-500 active:scale-95 transition-all"
              >
                <FiMic size={18} />
              </button>
            )}
          </div>
        </form>
      )}

      {cropTarget && (
        <Portal>
          <AttachmentCropperModal
            file={cropTarget.file}
            url={cropTarget.url}
            onClose={() => setCropTarget(null)}
            onSave={(newFile) => {
              updateStagedFile(cropTarget.id, newFile)
              setCropTarget(null)
            }}
          />
        </Portal>
      )}
      {showPollModal && (
        <PollCreateModal
          onClose={() => setShowPollModal(false)}
          onCreate={(content) => {
            setShowPollModal(false)
            useMessageInputStore.getState().setReplyingTo(null)
            useMessageInputStore.getState().setEditingMessage(null)
            triggerSendFeedback()
            onSend({ content })
            if (isConnected) sendTypingStop()
          }}
        />
      )}
      {paintTarget && (
        <Portal>
          <ImageEditorModal
            file={paintTarget.file}
            onSave={(newFile) => {
              updateStagedFile(paintTarget.id, newFile)
              setPaintTarget(null)
            }}
            onCancel={() => setPaintTarget(null)}
          />
        </Portal>
      )}
    </div>
  )
}
