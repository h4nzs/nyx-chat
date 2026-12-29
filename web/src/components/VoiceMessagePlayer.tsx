// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef, useState, memo } from 'react'
import WaveSurfer from 'wavesurfer.js'
import { FiPlay, FiPause, FiAlertTriangle, FiDownload } from 'react-icons/fi'
import { Message } from '@store/conversation'
import { decryptFile } from '@utils/crypto'
import { toAbsoluteUrl } from '@utils/url'
import { Spinner } from './Spinner'
import { resolveFileMimeType } from '@lib/fileMetadata'
import { fetchEncryptedBlob, maxCiphertextBytesForFileSize } from '@lib/encryptedDownload'
import { useKeychainStore } from '@store/keychain'
import { useTranslation } from 'react-i18next'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/VoiceMessagePlayer')

interface VoiceMessagePlayerProps {
  message: Message
}

const VoiceMessagePlayer = ({ message }: VoiceMessagePlayerProps) => {
  const { t } = useTranslation(['chat'])
  const containerRef = useRef<HTMLDivElement>(null)
  const wavesurferRef = useRef<WaveSurfer | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [duration, setDuration] = useState(0)
  const [currentTime, setCurrentTime] = useState(0)
  const [isReady, setIsReady] = useState(false)

  const [audioSrc, setAudioSrc] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const hasDecryptedSuccessfully = useRef(false)

  const lastKeychainUpdate = useKeychainStore((s) => s.lastUpdated)

  useEffect(() => {
    if (hasDecryptedSuccessfully.current) return

    let objectUrl: string | null = null
    let isMounted = true

    const handleDecryption = async () => {
      if (message.optimistic && message.fileUrl?.startsWith('blob:')) {
        if (isMounted) {
          setAudioSrc(message.fileUrl)
          hasDecryptedSuccessfully.current = true
          setIsLoading(false)
        }
        return
      }

      let rawFileKey: string = message.fileKey || ''

      if (!message.fileUrl) {
        if (isMounted) setError(t('media.missing_url'))
        return
      }

      if (!rawFileKey) {
        if (message.content === 'waiting_for_key' || message.content?.startsWith('[')) {
          if (isMounted) setError(message.content)
          return
        }

        if (message.isBlindAttachment) {
          if (isMounted) setIsLoading(true)
          return
        }

        if (isMounted) {
          setError(t('media.waiting_key'))
          setIsLoading(false)
        }
        return
      }

      if (isMounted) {
        setIsLoading(true)
        setError(null)
      }

      try {
        const { getCachedBlobUrl } = await import('@utils/blobCache')
        const cachedUrl = getCachedBlobUrl(rawFileKey)
        if (cachedUrl) {
          if (isMounted) {
            setAudioSrc(cachedUrl)
            hasDecryptedSuccessfully.current = true
            setIsLoading(false)
          }
          return
        }

        const absoluteUrl = toAbsoluteUrl(message.fileUrl)
        if (!absoluteUrl) {
          throw new Error(t('media.invalid_url'))
        }

        const { releaseOpfsTempBlob } = await import('@lib/opfsStorage')
        const encryptedBlob = await fetchEncryptedBlob(absoluteUrl, {
          maxBytes: maxCiphertextBytesForFileSize(message.fileSize)
        }).catch((error) => {
          if (error instanceof Error && error.message.includes('status: 404')) {
            throw new Error(t('media.not_found'))
          }
          throw error
        })
        let decryptedBlob: Blob
        try {
          decryptedBlob = await decryptFile(
            encryptedBlob,
            rawFileKey,
            resolveFileMimeType(message.fileType, message.fileName)
          )
        } finally {
          await releaseOpfsTempBlob(encryptedBlob).catch(() => {})
        }

        if (isMounted) {
          objectUrl = URL.createObjectURL(decryptedBlob)

          const { setCachedBlobUrl } = await import('@utils/blobCache')
          setCachedBlobUrl(rawFileKey, objectUrl)

          setAudioSrc(objectUrl)
          hasDecryptedSuccessfully.current = true
        }
      } catch (e: unknown) {
        logger.error('Voice message decryption failed:', e)
        if (isMounted)
          setError(
            (e instanceof Error ? e.message : 'Unknown error') || t('media.decrypt_voice_failed')
          )
      } finally {
        if (isMounted) setIsLoading(false)
      }
    }

    if (message.fileKey || message.isBlindAttachment || !message.fileUrl) {
      handleDecryption()
    } else if (message.fileUrl) {
      const absoluteUrl = toAbsoluteUrl(message.fileUrl)
      if (absoluteUrl) {
        setAudioSrc(absoluteUrl)
        hasDecryptedSuccessfully.current = true
      } else {
        setError(t('media.invalid_audio_url'))
      }
    }

    return () => {
      isMounted = false
      if (objectUrl && !hasDecryptedSuccessfully.current) {
        try {
          URL.revokeObjectURL(objectUrl)
        } catch {}
      }
    }
  }, [
    message.fileUrl,
    message.fileType,
    message.fileKey,
    message.isBlindAttachment,
    lastKeychainUpdate,
    t
  ])

  useEffect(() => {
    if (!containerRef.current || !audioSrc) return

    const ws = WaveSurfer.create({
      container: containerRef.current,
      waveColor: '#4f46e5',
      progressColor: '#818cf8',
      cursorColor: 'transparent',
      barWidth: 2,
      barGap: 2,
      barRadius: 2,
      height: 32,
      url: audioSrc
    })

    wavesurferRef.current = ws

    ws.on('ready', () => {
      setDuration(ws.getDuration())
      setIsReady(true)
    })

    ws.on('audioprocess', () => {
      setCurrentTime(ws.getCurrentTime())
    })

    ws.on('interaction', () => {
      setCurrentTime(ws.getCurrentTime())
    })

    ws.on('play', () => setIsPlaying(true))
    ws.on('pause', () => setIsPlaying(false))

    ws.on('finish', () => {
      setIsPlaying(false)
      setCurrentTime(0)
      ws.seekTo(0)
    })

    return () => {
      ws.destroy()
    }
  }, [audioSrc])

  const togglePlay = async () => {
    if (wavesurferRef.current) {
      try {
        if (wavesurferRef.current.isPlaying()) {
          wavesurferRef.current.pause()
        } else {
          await wavesurferRef.current.play()
        }
      } catch (e) {
        logger.error('Playback failed:', e)
      }
    }
  }

  const formatTime = (time: number) => {
    if (isNaN(time)) return '0:00'
    const mins = Math.floor(time / 60)
    const secs = Math.floor(time % 60)
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`
  }

  if (isLoading) {
    return (
      <div className="flex items-center gap-3 w-full max-w-[280px] h-[60px] bg-bg-main/50 p-2 rounded-2xl border border-text-secondary/10">
        <Spinner size="sm" />
        <span className="text-sm text-text-secondary">{t('media.decrypting')}</span>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex items-center gap-2 w-full max-w-[280px] p-3 bg-destructive/10 rounded-2xl border border-destructive/20">
        <FiAlertTriangle className="text-destructive flex-shrink-0" />
        <p className="text-xs text-destructive italic line-clamp-2">{error}</p>
      </div>
    )
  }

  return (
    <div className="flex items-center gap-3 w-full bg-bg-main/50 p-2 rounded-2xl border border-text-secondary/10 shadow-inner">
      <button
        type="button"
        onClick={togglePlay}
        disabled={!isReady}
        aria-label={isPlaying ? t('media.pause_voice') : t('media.play_voice')}
        aria-pressed={isPlaying}
        className="w-10 h-10 flex-shrink-0 rounded-full bg-accent text-white flex items-center justify-center disabled:opacity-50 hover:bg-indigo-600 transition-colors shadow-md active:scale-95"
      >
        {isPlaying ? <FiPause size={18} /> : <FiPlay size={18} className="ml-1" />}
      </button>

      <div className="flex-1 flex flex-col justify-center min-w-0 overflow-hidden cursor-pointer">
        <div ref={containerRef} className="w-full relative z-10" />

        <div className="text-2xs text-text-secondary mt-1 flex justify-between items-center font-mono font-medium">
          <div className="flex gap-1.5">
            <span>{formatTime(currentTime)}</span>
            <span className="opacity-40">/</span>
            <span>{formatTime(message.duration || duration)}</span>
          </div>

          {audioSrc && (
            <a
              href={audioSrc}
              download={message.fileName || `voice-note-${Date.now()}.webm`}
              className="hover:text-accent transition-all p-0.5 active:scale-90"
              onClick={(e) => e.stopPropagation()}
              aria-label={t('media.download')}
            >
              <FiDownload size={14} />
            </a>
          )}
        </div>
      </div>
    </div>
  )
}

export default memo(VoiceMessagePlayer)
