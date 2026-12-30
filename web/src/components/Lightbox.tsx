// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState, useRef, useCallback } from 'react'
import FullScreenDialog from './ui/FullScreenDialog'
import type { Message } from '@store/conversation'
import { decryptFile } from '@utils/crypto'
import { useKeychainStore } from '@store/keychain'
import { useMessageStore } from '@store/message'
import { useAuthStore } from '@store/auth'
import { toAbsoluteUrl } from '@utils/url'
import { readImageDimensions, type ImageDimensions } from '@lib/imageDimensions'
import { resolveFileMimeType } from '@lib/fileMetadata'
import { fetchEncryptedBlob, maxCiphertextBytesForFileSize } from '@lib/encryptedDownload'
import { isViewOnceExpired, isViewOnceUsable } from '@lib/viewOnce'
import { resolvePseudonymToUserId } from '@lib/groupPseudonyms'
import { Spinner } from './Spinner'
import { useTranslation } from 'react-i18next'
import { FiDownload, FiX } from 'react-icons/fi'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/Lightbox')

interface LightboxProps {
  message: Message
  onClose: () => void
}

export default function Lightbox({ message, onClose }: LightboxProps) {
  const { t } = useTranslation(['chat'])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [decryptedUrl, setDecryptedUrl] = useState<string | null>(null)
  const [imageDims, setImageDims] = useState<ImageDimensions | null>(null)
  const lastKeychainUpdate = useKeychainStore((s) => s.lastUpdated)
  const hasDecryptedSuccessfully = useRef(false)
  const hasMarkedOpened = useRef(false)
  const isViewOnce = message.isViewOnce === true

  const handleClose = useCallback(() => {
    onClose()
  }, [onClose])

  useEffect(() => {
    let objectUrl: string | null = null
    let isMounted = true

    const handleDecryption = async () => {
      if (isViewOnce) {
        const me = useAuthStore.getState().user?.id
        const resolvedSender = resolvePseudonymToUserId(
          message.conversationId,
          String(message.senderId ?? '')
        )
        const isOwn = String(message.senderId ?? '') === String(me ?? '') || resolvedSender === me
        if (isOwn || !isViewOnceUsable(message)) {
          if (isMounted) {
            setError(
              isViewOnceExpired(message)
                ? t('messages.view_once_expired', 'View once expired')
                : t('messages.view_once_unavailable', 'View once unavailable')
            )
            setIsLoading(false)
          }
          return
        }
      }

      if (!message.fileUrl) {
        if (isMounted) {
          setError(t('media.no_url'))
          setIsLoading(false)
        }
        return
      }

      const rawFileKey = message.fileKey || ''

      if (!rawFileKey && message.content !== 'waiting_for_key') {
        if (isMounted) {
          setError(t('media.waiting_key'))
          setIsLoading(false)
        }
        return
      } else if (!rawFileKey) {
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
        if (!isViewOnce) {
          const { getCachedBlobUrl } = await import('@utils/blobCache')
          const cachedUrl = getCachedBlobUrl(rawFileKey)
          if (cachedUrl) {
            if (isMounted) {
              const dims = await readImageDimensions(cachedUrl)
              if (!isMounted) return
              setImageDims(dims)
              setDecryptedUrl(cachedUrl)
              setIsLoading(false)
              hasDecryptedSuccessfully.current = true
            }
            return
          }
        }

        const {
          getEncryptedFromOPFS,
          saveEncryptedToOPFS,
          releaseOpfsTempBlob,
          removeEncryptedFromOPFS
        } = await import('@lib/opfsStorage')

        let encryptedBlob = await getEncryptedFromOPFS(rawFileKey)

        if (!encryptedBlob) {
          const absoluteUrl = toAbsoluteUrl(message.fileUrl)
          if (!absoluteUrl) throw new Error(t('media.invalid_url'))

          try {
            encryptedBlob = await fetchEncryptedBlob(absoluteUrl, {
              maxBytes: maxCiphertextBytesForFileSize(message.fileSize)
            })
          } catch (error) {
            if (error instanceof Error && error.message.includes('status: 404')) {
              throw new Error(t('media.not_found'))
            }
            throw error
          }
          if (!isViewOnce) {
            await saveEncryptedToOPFS(rawFileKey, encryptedBlob).catch(logger.warn)
          }
        }

        const originalType = resolveFileMimeType(message.fileType, message.fileName)

        let decryptedBlob: Blob
        try {
          decryptedBlob = await decryptFile(encryptedBlob, rawFileKey, originalType)
        } finally {
          await releaseOpfsTempBlob(encryptedBlob).catch(() => {})
        }

        if (originalType === 'image/svg+xml') {
          const svgText = await decryptedBlob.text()
          const DOMPurify = (await import('dompurify')).default
          const sanitizedSvg = DOMPurify.sanitize(svgText, { USE_PROFILES: { svg: true } })
          decryptedBlob = new Blob([sanitizedSvg], { type: 'image/svg+xml' })
        }

        if (isMounted) {
          objectUrl = URL.createObjectURL(decryptedBlob)

          const dims = await readImageDimensions(objectUrl)
          if (!isMounted) return

          if (isViewOnce) {
            await removeEncryptedFromOPFS(rawFileKey).catch(() => {})
            const { deleteCachedBlobUrl } = await import('@utils/blobCache')
            deleteCachedBlobUrl(rawFileKey)
            if (!hasMarkedOpened.current) {
              hasMarkedOpened.current = true
              useMessageStore.getState().openViewOnceMessage(message.conversationId, message.id)
            }
          } else {
            const { setCachedBlobUrl } = await import('@utils/blobCache')
            if (!isMounted) return
            setCachedBlobUrl(rawFileKey, objectUrl)
          }

          setImageDims(dims)
          setDecryptedUrl(objectUrl)
          hasDecryptedSuccessfully.current = true
        }
      } catch (e: unknown) {
        logger.error('Lightbox decryption failed:', e)
        if (isMounted)
          setError(
            (e instanceof Error ? e.message : 'Unknown error') || t('media.decrypt_image_failed')
          )
      } finally {
        if (isMounted) setIsLoading(false)
      }
    }

    handleDecryption()

    return () => {
      isMounted = false
      if (objectUrl && (isViewOnce || !hasDecryptedSuccessfully.current)) {
        try {
          URL.revokeObjectURL(objectUrl)
        } catch {}
      }
    }
  }, [message, isViewOnce ? 0 : lastKeychainUpdate, t, isViewOnce])

  const resolvedFileType = resolveFileMimeType(message.fileType, message.fileName)
  const isVideo = resolvedFileType.startsWith('video/')
  const isAudio = resolvedFileType.startsWith('audio/')

  const content = (
    <FullScreenDialog
      label={t('media.lightbox_view', 'Lightbox view')}
      onClose={handleClose}
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/95 backdrop-blur-xl animate-fade-in p-4 md:p-8"
      onClick={handleClose}
    >
      <div className="absolute top-4 right-4 flex items-center gap-4 z-10">
        {!isViewOnce && !isLoading && decryptedUrl && (
          <a
            href={decryptedUrl}
            download={message.fileName || 'download'}
            className="text-white/80 hover:text-white transition-all p-2 bg-black/5 dark:bg-white/5 hover:bg-black/10 dark:hover:bg-black/10 dark:bg-white/10 rounded-full active:scale-95"
            onClick={(e) => e.stopPropagation()}
            aria-label={t('media.download')}
          >
            <FiDownload size={24} />
          </a>
        )}
        <button
          type="button"
          aria-label={t('common:actions.close')}
          className="text-white/80 hover:text-white transition-all p-2 bg-black/5 dark:bg-white/5 hover:bg-black/10 dark:hover:bg-black/10 dark:bg-white/10 rounded-full active:scale-95"
          onClick={handleClose}
        >
          <FiX size={24} />
        </button>
      </div>
      <div
        className={`relative max-w-[90vw] max-h-[90vh] flex items-center justify-center ${isViewOnce ? 'select-none' : ''}`}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(event) => {
          if (isViewOnce) event.preventDefault()
        }}
      >
        {isLoading && <Spinner size="lg" />}
        {error && !isLoading && (
          <div className="text-white text-center p-4 bg-destructive/50 rounded-lg">
            <p>{error}</p>
          </div>
        )}
        {!isLoading &&
          !error &&
          decryptedUrl &&
          (isVideo ? (
            <video
              src={decryptedUrl}
              autoPlay
              controls={!isViewOnce}
              loop={isViewOnce}
              disablePictureInPicture={isViewOnce}
              draggable={isViewOnce ? false : undefined}
              playsInline
              className="max-w-full max-h-[90vh] shadow-2xl rounded-lg outline-none bg-black"
              onEnded={isViewOnce ? undefined : handleClose}
            />
          ) : isAudio ? (
            <div className="bg-bg-surface p-8 rounded-3xl flex flex-col items-center justify-center gap-6 border border-text-secondary/10 shadow-2xl min-w-[280px]">
              <div className="w-24 h-24 bg-accent/20 rounded-full flex items-center justify-center relative">
                <div className="absolute inset-0 rounded-full border-4 border-accent animate-ping opacity-50"></div>
                <span className="text-4xl text-accent">🎵</span>
              </div>
              <audio
                src={decryptedUrl}
                autoPlay
                controls={!isViewOnce}
                loop={isViewOnce}
                className="w-full outline-none"
                onEnded={isViewOnce ? undefined : handleClose}
              />
              <p className="text-xs text-text-secondary uppercase tracking-widest font-mono">
                {t('media.view_once_audio')}
              </p>
            </div>
          ) : (
            <img
              loading="eager"
              fetchPriority="high"
              decoding="async"
              src={decryptedUrl}
              width={imageDims?.width}
              height={imageDims?.height}
              draggable={isViewOnce ? false : undefined}
              onContextMenu={(event) => {
                if (isViewOnce) event.preventDefault()
              }}
              alt={message.fileName || t('media.lightbox_view')}
              className={`object-contain max-w-full max-h-[90vh] select-none shadow-2xl rounded-lg ${resolvedFileType === 'image/svg+xml' ? 'bg-black/5 dark:bg-white/5 p-4' : ''}`}
              onError={() => {
                setError(t('media.load_failed'))
                setIsLoading(false)
              }}
            />
          ))}
      </div>
    </FullScreenDialog>
  )

  return content
}
