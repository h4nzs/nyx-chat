// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useRef, useEffect } from 'react'
import type { Message } from '@store/conversation'
import { decryptFile } from '@utils/crypto'
import { useKeychainStore } from '@store/keychain'
import { useConversationStore } from '@store/conversation'
import { toAbsoluteUrl } from '@utils/url'
import { Spinner } from './Spinner'
import { FiAlertTriangle, FiImage, FiRefreshCw, FiDownload } from 'react-icons/fi'

import { readImageDimensions, type ImageDimensions } from '@lib/imageDimensions'
import { resolveFileMimeType } from '@lib/fileMetadata'
import { fetchEncryptedBlob, maxCiphertextBytesForFileSize } from '@lib/encryptedDownload'
import { useTranslation } from 'react-i18next'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/LazyImage')

interface LazyImageProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  message: Message
}

type DecryptionStatus = 'pending' | 'decrypting' | 'succeeded' | 'failed' | 'waiting_for_key'

export default function LazyImage({ message, alt, className, ...props }: LazyImageProps) {
  const { t } = useTranslation('chat')
  const [decryptionStatus, setDecryptionStatus] = useState<DecryptionStatus>('pending')
  const [, setError] = useState<string | null>(null)
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [dims, setDims] = useState<ImageDimensions | null>(null)
  const [retryCount, setRetryCount] = useState(0)

  const hasDecryptedSuccessfully = useRef(false)
  const lastAttachmentKey = useRef('')

  const lastKeychainUpdate = useKeychainStore((s) => s.lastUpdated)

  const isGroup = useConversationStore(
    (s) => s.conversations.find((c) => c.id === message.conversationId)?.isGroup || false
  )

  const imgRef = useRef<HTMLImageElement>(null)

  useEffect(() => {
    const attachmentKey = [
      message.conversationId,
      message.sessionId ?? '',
      message.fileUrl ?? '',
      message.isBlindAttachment ? 'blind' : 'normal'
    ].join('|')

    if (lastAttachmentKey.current !== attachmentKey) {
      hasDecryptedSuccessfully.current = false
      lastAttachmentKey.current = attachmentKey
      setRetryCount(0)
      setError(null)
      setDecryptionStatus('pending')
      setImageUrl(null)
      setDims(null)
    }

    if (hasDecryptedSuccessfully.current) return

    let objectUrl: string | null = null
    let isMounted = true

    const handleImageLoad = async () => {
      if (!message.fileUrl) {
        if (isMounted) {
          setDecryptionStatus('failed')
          setError('No file URL.')
        }
        return
      }

      if (message.optimistic && message.fileUrl.startsWith('blob:')) {
        if (isMounted) {
          const dims = await readImageDimensions(message.fileUrl)
          if (!isMounted) return
          setDims(dims)
          setImageUrl(message.fileUrl)
          setDecryptionStatus('succeeded')
          hasDecryptedSuccessfully.current = true
        }
        return
      }

      const isEncrypted =
        !!message.fileKey ||
        message.fileType?.includes('encrypted') ||
        message.isBlindAttachment ||
        !message.fileUrl

      if (!isEncrypted) {
        if (isMounted) {
          const absoluteUrl = toAbsoluteUrl(message.fileUrl)
          const dims = absoluteUrl ? await readImageDimensions(absoluteUrl) : null
          if (!isMounted) return
          setDims(dims)
          setImageUrl(absoluteUrl || null)
          setDecryptionStatus('succeeded')
          hasDecryptedSuccessfully.current = true
        }
        return
      }

      const encryptedFileKey = message.fileKey || ''

      if (!message.isBlindAttachment && !encryptedFileKey) {
        if (isMounted) {
          setDecryptionStatus('waiting_for_key')
          setError('Waiting for key...')
        }
        return
      }

      if (isMounted) {
        setDecryptionStatus('decrypting')
        setError(null)
      }

      try {
        const rawFileKey = encryptedFileKey

        const { getCachedBlobUrl } = await import('@utils/blobCache')
        const cachedUrl = getCachedBlobUrl(rawFileKey)
        if (cachedUrl) {
          if (isMounted) {
            const dims = await readImageDimensions(cachedUrl)
            if (!isMounted) return
            setDims(dims)
            setImageUrl(cachedUrl)
            setDecryptionStatus('succeeded')
            hasDecryptedSuccessfully.current = true
          }
          return
        }

        const { getEncryptedFromOPFS, saveEncryptedToOPFS, releaseOpfsTempBlob } =
          await import('@lib/opfsStorage')
        let encryptedBlob = await getEncryptedFromOPFS(rawFileKey)

        if (!encryptedBlob) {
          const absoluteUrl = toAbsoluteUrl(message.fileUrl)
          if (!absoluteUrl) throw new Error('Invalid URL')

          encryptedBlob = await fetchEncryptedBlob(absoluteUrl, {
            maxBytes: maxCiphertextBytesForFileSize(message.fileSize)
          })
          await saveEncryptedToOPFS(rawFileKey, encryptedBlob).catch(logger.warn)
        }

        const originalType = resolveFileMimeType(message.fileType, message.fileName)
        let decryptedBlob: Blob
        try {
          decryptedBlob = await decryptFile(encryptedBlob, rawFileKey, originalType)
        } finally {
          await releaseOpfsTempBlob(encryptedBlob).catch(() => {})
        }

        // Sanitize SVG before it becomes an object URL, or it can run script when opened.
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

          const { setCachedBlobUrl } = await import('@utils/blobCache')
          if (!isMounted) return
          setCachedBlobUrl(rawFileKey, objectUrl)

          setDims(dims)
          setImageUrl(objectUrl)
          setDecryptionStatus('succeeded')
          hasDecryptedSuccessfully.current = true
        }
      } catch (e: unknown) {
        logger.error('Image load/decrypt failed:', e)
        if (isMounted) {
          setError('Decryption failed')
          setDecryptionStatus('failed')
        }
      }
    }

    handleImageLoad()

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
    message.sessionId,
    lastKeychainUpdate,
    retryCount,
    message.conversationId,
    message.isBlindAttachment,
    isGroup
  ])

  const renderOverlay = () => {
    if (decryptionStatus === 'succeeded') return null

    const baseClasses =
      'absolute inset-0 flex flex-col items-center justify-center rounded-lg backdrop-blur-sm transition-all duration-300 z-10 p-2 text-center'

    if (decryptionStatus === 'decrypting' || decryptionStatus === 'pending') {
      return (
        <div className={`${baseClasses} bg-gray-100/50 dark:bg-gray-800/50`}>
          <Spinner size="sm" />
        </div>
      )
    }

    if (decryptionStatus === 'waiting_for_key') {
      return (
        <div className={`${baseClasses} bg-yellow-500/20 text-yellow-600 dark:text-yellow-400`}>
          <FiRefreshCw className="mb-1 text-xl animate-spin motion-reduce:animate-none" />
          <span className="text-2xs font-medium">{t('media.waiting_key')}</span>
        </div>
      )
    }

    if (decryptionStatus === 'failed') {
      return (
        <button
          type="button"
          className={`${baseClasses} bg-red-500/10 text-red-500 cursor-pointer`}
          onClick={() => {
            hasDecryptedSuccessfully.current = false
            setRetryCount((c) => c + 1)
          }}
        >
          <FiAlertTriangle className="mb-1 text-xl" />
          <span className="text-2xs font-medium">
            {t('messages.failed_retry', 'Failed. Click to retry.')}
          </span>
        </button>
      )
    }
    return null
  }

  return (
    <div
      className={`group relative overflow-hidden bg-gray-100 dark:bg-gray-800 rounded-lg flex items-center justify-center min-w-[200px] min-h-[150px] ${className || ''}`}
      style={dims ? { aspectRatio: `${dims.width} / ${dims.height}` } : undefined}
    >
      {renderOverlay()}
      {imageUrl ? (
        <>
          <img
            loading="lazy"
            decoding="async"
            ref={imgRef}
            src={imageUrl}
            alt={alt || t('media.image_alt')}
            width={dims?.width}
            height={dims?.height}
            className={`w-full h-full transition-opacity duration-300 ${decryptionStatus === 'succeeded' ? 'opacity-100' : 'opacity-0'} ${resolveFileMimeType(message.fileType, message.fileName) === 'image/svg+xml' ? 'object-contain bg-black/5 dark:bg-white/5 p-2' : 'object-cover'}`}
            {...props}
          />
          {decryptionStatus === 'succeeded' && (
            <a
              href={imageUrl}
              download={message.fileName || 'image'}
              aria-label={t('media.download')}
              className="absolute top-2 right-2 p-1.5 bg-black/40 hover:bg-black/60 text-white/80 hover:text-white rounded-full backdrop-blur-md opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100 transition-all z-20 active:scale-95"
              onClick={(e) => e.stopPropagation()}
            >
              <FiDownload size={16} />
            </a>
          )}
        </>
      ) : (
        <div className="w-full h-full flex items-center justify-center text-gray-300 dark:text-gray-600 min-h-[150px]">
          <FiImage size={48} />
        </div>
      )}
    </div>
  )
}
