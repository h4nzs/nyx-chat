// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useEffect, useRef } from 'react'
import type { Message } from '@store/conversation'
import { toAbsoluteUrl } from '@utils/url'
import { Document, Page, pdfjs } from 'react-pdf'
import 'react-pdf/dist/Page/AnnotationLayer.css'
import 'react-pdf/dist/Page/TextLayer.css'
import { Spinner } from './Spinner'
import { decryptFile, decryptMessage } from '@utils/crypto'
import { useKeychainStore } from '@store/keychain'
import { useConversationStore } from '@store/conversation'
import {
  FiAlertTriangle,
  FiFile,
  FiDownload,
  FiMusic,
  FiVideo,
  FiImage,
  FiRefreshCw
} from 'react-icons/fi'
import { transportClient, emitSessionKeyRequest } from '@lib/transportClient'
import { readImageDimensions, type ImageDimensions } from '@lib/imageDimensions'
import { AUTO_DECRYPT_MAX_BYTES, resolveFileMimeType } from '@lib/fileMetadata'
import { fetchEncryptedBlob, maxCiphertextBytesForFileSize } from '@lib/encryptedDownload'
import { useTranslation } from 'react-i18next'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/FileAttachment')

pdfjs.GlobalWorkerOptions.workerSrc = `${import.meta.env.BASE_URL}pdf.worker.min.mjs`

function formatBytes(bytes: number, decimals = 2) {
  if (!bytes || bytes === 0) return '0 Bytes'
  const k = 1024
  const dm = decimals < 0 ? 0 : decimals
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i]
}

interface FileAttachmentProps {
  message: Message
  isOwn?: boolean
}

export default function FileAttachment({ message, isOwn }: FileAttachmentProps) {
  const { t } = useTranslation(['chat', 'common'])
  const [decryptedUrl, setDecryptedUrl] = useState<string | null>(null)
  const [imageDims, setImageDims] = useState<ImageDimensions | null>(null)
  const [status, setStatus] = useState<'idle' | 'decrypting' | 'waiting' | 'error' | 'success'>(
    'idle'
  )
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [progress, setProgress] = useState(0)
  const [numPages, setNumPages] = useState<number | null>(null)

  const hasDecryptedSuccessfully = useRef(false)
  const abortControllerRef = useRef<AbortController | null>(null)
  const pendingDownloadRef = useRef(false)
  const decryptedTempRef = useRef<Blob | null>(null)
  const largeObjectUrlRef = useRef<string | null>(null)
  const lastKeychainUpdate = useKeychainStore((s) => s.lastUpdated)

  const isGroup = useConversationStore(
    (s) => s.conversations.find((c) => c.id === message.conversationId)?.isGroup || false
  )

  const fileType = resolveFileMimeType(message.fileType, message.fileName)
  const isPdf = fileType === 'application/pdf'
  const isImage = fileType.startsWith('image/')
  const isVideo = fileType.startsWith('video/')
  const isAudio = fileType.startsWith('audio/')

  useEffect(() => {
    return () => {
      if (largeObjectUrlRef.current) {
        URL.revokeObjectURL(largeObjectUrlRef.current)
        largeObjectUrlRef.current = null
      }
      if (decryptedTempRef.current) {
        const blob = decryptedTempRef.current
        decryptedTempRef.current = null
        void import('@lib/opfsStorage').then((m) => m.releaseOpfsTempBlob(blob)).catch(() => {})
      }
    }
  }, [])

  useEffect(() => {
    if (hasDecryptedSuccessfully.current) return

    const isEncrypted =
      !!message.fileKey ||
      message.fileType?.includes('encrypted=true') ||
      message.isBlindAttachment ||
      !message.fileUrl
    const isSmallEnough =
      typeof message.fileSize === 'number' && message.fileSize <= AUTO_DECRYPT_MAX_BYTES
    const isOptimisticBlob = !!message.optimistic && !!message.fileUrl?.startsWith('blob:')
    const shouldAutoLoad = isOptimisticBlob || isSmallEnough || retryCount > 0

    if (!shouldAutoLoad) {
      setStatus('idle')
      return
    }

    const controller = new AbortController()
    abortControllerRef.current = controller
    let objectUrl: string | null = null
    let tempEncryptedBlob: Blob | null = null
    let cachePromise: Promise<void> | null = null
    let isMounted = true

    const wantsDimensions = fileType.startsWith('image/')
    const attachUrl = async (url: string | null) => {
      if (!isMounted) return
      const dims = wantsDimensions && url ? await readImageDimensions(url) : null
      if (!isMounted) return
      setImageDims(dims)
      setDecryptedUrl(url)
    }

    const triggerPendingDownload = (url: string | null) => {
      if (!url || !pendingDownloadRef.current) return
      pendingDownloadRef.current = false
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = message.fileName || 'file'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
    }

    const handleDecryption = async () => {
      if (!message.fileUrl) {
        if (isMounted) setStatus('error')
        return
      }

      if (message.optimistic && message.fileUrl.startsWith('blob:')) {
        if (isMounted) {
          await attachUrl(message.fileUrl)
          setStatus('success')
          hasDecryptedSuccessfully.current = true
        }
        return
      }

      if (!isEncrypted) {
        const absoluteUrl = toAbsoluteUrl(message.fileUrl)
        if (isMounted) {
          await attachUrl(absoluteUrl || null)
          setStatus('success')
          hasDecryptedSuccessfully.current = true
          triggerPendingDownload(absoluteUrl || null)
        }
        return
      }

      if (isMounted) {
        setStatus('decrypting')
        setErrorMsg(null)
        setProgress(0)
      }

      try {
        let rawFileKey: string | undefined = message.fileKey || undefined

        if (rawFileKey) {
          const { getCachedBlobUrl } = await import('@utils/blobCache')
          const cachedUrl = getCachedBlobUrl(rawFileKey)
          if (cachedUrl) {
            if (isMounted) {
              await attachUrl(cachedUrl)
              setStatus('success')
              hasDecryptedSuccessfully.current = true
            }
            return
          }
        }

        if (!rawFileKey && message.isBlindAttachment) {
          const finalSessionId = message.sessionId || (isGroup ? '' : message.conversationId)
          const targetSessionId = isGroup ? message.senderId : finalSessionId
          const keyResult = await decryptMessage(
            '',
            message.conversationId,
            isGroup,
            targetSessionId
          )

          if (keyResult.status === 'pending') {
            if (isMounted) {
              setStatus('waiting')
              const socket = transportClient
              const requestTargetId = message.senderId
              if (socket?.connected && targetSessionId && requestTargetId) {
                emitSessionKeyRequest(message.conversationId, targetSessionId, requestTargetId)
              }
              setTimeout(() => {
                if (isMounted) setRetryCount((c) => c + 1)
              }, 3000)
            }
            return
          }

          if (keyResult.status === 'error') throw keyResult.error
          rawFileKey = keyResult.value
        }

        if (!rawFileKey) {
          if (isMounted) setStatus('waiting')
          return
        }
        if (controller.signal.aborted) {
          const abort = new Error('Download aborted')
          abort.name = 'AbortError'
          throw abort
        }

        const {
          getEncryptedFromOPFS,
          saveEncryptedToOPFS,
          releaseOpfsTempBlob,
          isTrackedOpfsTempBlob
        } = await import('@lib/opfsStorage')
        let encryptedBlob = await getEncryptedFromOPFS(rawFileKey)

        if (!encryptedBlob) {
          const absoluteUrl = toAbsoluteUrl(message.fileUrl)
          if (!absoluteUrl) throw new Error('Invalid file URL')

          encryptedBlob = await fetchEncryptedBlob(absoluteUrl, {
            maxBytes: maxCiphertextBytesForFileSize(message.fileSize),
            signal: controller.signal,
            onProgress: (loaded, total) => {
              if (isMounted && total > 0) {
                setProgress(Math.min(55, Math.round((loaded / total) * 55)))
              }
            }
          })
          tempEncryptedBlob = encryptedBlob
          cachePromise = saveEncryptedToOPFS(rawFileKey, encryptedBlob).catch(logger.warn)
        }

        if (controller.signal.aborted) {
          const abort = new Error('Download aborted')
          abort.name = 'AbortError'
          throw abort
        }

        let decryptedBlob = await decryptFile(encryptedBlob, rawFileKey, fileType, {
          signal: controller.signal,
          onProgress: (loaded, total) => {
            if (isMounted && total > 0) {
              setProgress(60 + Math.round((loaded / total) * 35))
            }
          }
        })

        if (typeof message.fileSize === 'number' && decryptedBlob.size !== message.fileSize) {
          throw new Error('Decrypted file size does not match metadata')
        }

        if (fileType === 'image/svg+xml') {
          const svgText = await decryptedBlob.text()
          const DOMPurify = (await import('dompurify')).default
          const sanitizedSvg = DOMPurify.sanitize(svgText, { USE_PROFILES: { svg: true } })
          const oldBlob = decryptedBlob
          decryptedBlob = new Blob([sanitizedSvg], { type: 'image/svg+xml' })
          if (isTrackedOpfsTempBlob(oldBlob)) {
            await releaseOpfsTempBlob(oldBlob).catch(() => {})
          }
        }

        const isTempDecrypted = isTrackedOpfsTempBlob(decryptedBlob)
        if (isTempDecrypted) decryptedTempRef.current = decryptedBlob

        if (isMounted) {
          objectUrl = URL.createObjectURL(decryptedBlob)

          await attachUrl(objectUrl)
          if (!isMounted) return

          if (isTempDecrypted) {
            largeObjectUrlRef.current = objectUrl
          } else if (rawFileKey) {
            const { setCachedBlobUrl } = await import('@utils/blobCache')
            if (!isMounted) return
            setCachedBlobUrl(rawFileKey, objectUrl)
          }

          setProgress(100)
          setStatus('success')
          hasDecryptedSuccessfully.current = true
          triggerPendingDownload(objectUrl)
        }
      } catch (e: unknown) {
        if (e instanceof Error && e.name === 'AbortError') {
          if (isMounted) {
            setStatus('idle')
            setProgress(0)
            setRetryCount(0)
          }
          pendingDownloadRef.current = false
          return
        }
        logger.error('Decrypt failed:', e)
        if (isMounted) {
          const errorMessage =
            e instanceof Error ? e.message : t('chat:media.default_error', 'Failed to decrypt file')
          setErrorMsg(errorMessage)
          setStatus('error')
        }
      } finally {
        if (cachePromise) await cachePromise
        if (tempEncryptedBlob) {
          const { releaseOpfsTempBlob } = await import('@lib/opfsStorage')
          await releaseOpfsTempBlob(tempEncryptedBlob).catch(() => {})
        }
      }
    }

    handleDecryption()

    return () => {
      isMounted = false
      controller.abort()
      if (abortControllerRef.current === controller) abortControllerRef.current = null
      if (objectUrl && !hasDecryptedSuccessfully.current) {
        try {
          URL.revokeObjectURL(objectUrl)
        } catch {}
      }
    }
  }, [message, lastKeychainUpdate, retryCount, isGroup, t, fileType])

  const startManualDownload = () => {
    pendingDownloadRef.current = true
    setRetryCount((c) => c + 1)
  }

  const cancelLoad = () => {
    abortControllerRef.current?.abort()
  }

  const containerClass = `flex flex-col gap-2 p-3 rounded-lg my-2 max-w-sm transition-colors ${
    isOwn ? 'bg-primary-dark/20' : 'bg-gray-100 dark:bg-gray-800'
  }`

  const renderHeader = (icon: React.ReactNode, colorClass: string, label: string) => (
    <div className="flex items-center gap-2 mb-1">
      <div className={`${colorClass} p-1.5 rounded-lg bg-current/10`}>{icon}</div>
      <div className="flex-1 min-w-0">
        <p className="font-medium text-sm truncate">{message.fileName || label}</p>
        <p className="text-2xs opacity-60 uppercase font-bold tracking-tight">
          {message.fileSize
            ? formatBytes(message.fileSize)
            : t('common:defaults.unknown', 'Unknown')}
        </p>
      </div>
      {decryptedUrl && (
        <a
          href={decryptedUrl}
          download={message.fileName || 'file'}
          aria-label={t('chat:media.download')}
          className="p-1.5 bg-accent/10 hover:bg-accent/20 text-accent rounded-full transition-all active:scale-90"
        >
          <FiDownload size={16} />
        </a>
      )}
    </div>
  )

  if (status === 'idle') {
    return (
      <button
        type="button"
        onClick={startManualDownload}
        className={`${containerClass} w-full flex-row items-center gap-3 text-left cursor-pointer hover:bg-black/5 dark:hover:bg-white/5 active:scale-[0.98] transition-all`}
      >
        <div className="p-3 bg-gray-200 dark:bg-gray-700 rounded-full text-gray-500 dark:text-gray-300">
          <FiFile size={20} />
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-medium text-sm truncate">
            {message.fileName || t('chat:media.file_placeholder', 'File')}
          </p>
          <p className="text-2xs opacity-60 uppercase font-bold tracking-tight">
            {message.fileSize
              ? formatBytes(message.fileSize)
              : t('common:defaults.unknown', 'Unknown')}
          </p>
        </div>
        <span
          className="p-2 rounded-full bg-accent/10 text-accent"
          aria-label={t('chat:media.download')}
        >
          <FiDownload size={18} />
        </span>
      </button>
    )
  }

  if (status === 'decrypting') {
    return (
      <div className={containerClass}>
        <div className="flex items-center gap-2">
          <Spinner size="sm" />
          <span className="text-sm">{t('chat:media.decrypting')}</span>
          <span className="text-2xs opacity-60 ml-auto">{progress}%</span>
        </div>
        <div
          className="h-1.5 w-full rounded-full bg-black/10 dark:bg-white/10 overflow-hidden"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
        >
          <div className="h-full bg-accent transition-all" style={{ width: `${progress}%` }} />
        </div>
        <button
          type="button"
          onClick={cancelLoad}
          className="self-start text-xs font-bold uppercase tracking-wide text-text-secondary hover:text-accent"
        >
          {t('common:actions.cancel', 'Cancel')}
        </button>
      </div>
    )
  }

  if (status === 'waiting') {
    return (
      <div className={`${containerClass} border border-yellow-500/30 text-yellow-600`}>
        <FiRefreshCw className="animate-spin" />
        <span className="text-sm">{t('chat:media.waiting_key')}</span>
      </div>
    )
  }

  if (status === 'error') {
    return (
      <button
        type="button"
        className={`${containerClass} w-full border border-red-500/30 text-red-500 cursor-pointer hover:bg-red-500/10`}
        onClick={() => {
          hasDecryptedSuccessfully.current = false
          pendingDownloadRef.current = false
          setRetryCount((c) => c + 1)
        }}
      >
        <FiAlertTriangle />
        <span className="text-sm">
          {t('chat:media.decrypt_failed', { error: errorMsg })}. {t('chat:media.retry')}
        </span>
      </button>
    )
  }

  if (!decryptedUrl) return null

  if (isPdf) {
    return (
      <div className={containerClass}>
        {renderHeader(
          <FiFile size={18} />,
          'text-red-500',
          t('chat:media.document_placeholder', 'Document.pdf')
        )}
        <div className="mt-1 border rounded overflow-hidden">
          <Document
            file={decryptedUrl}
            onLoadSuccess={({ numPages }) => setNumPages(numPages)}
            loading={
              <div className="p-4 text-center">
                <Spinner size="sm" />
              </div>
            }
            error={<div className="p-4 text-center text-red-500">{t('chat:media.pdf_failed')}</div>}
          >
            <Page
              pageNumber={1}
              width={300}
              renderTextLayer={false}
              renderAnnotationLayer={false}
            />
          </Document>
          {numPages && numPages > 1 && (
            <div className="p-2 text-center text-2xs text-text-secondary uppercase font-bold tracking-widest bg-black/5 dark:bg-white/5">
              {numPages} {t('chat:media.pages', 'pages')}
            </div>
          )}
        </div>
      </div>
    )
  }

  if (isImage) {
    return (
      <div className={containerClass}>
        {renderHeader(
          <FiImage size={18} />,
          'text-blue-500',
          t('chat:media.image_placeholder', 'Image')
        )}
        <div className="mt-1 border rounded overflow-hidden max-h-64">
          <img
            loading="lazy"
            decoding="async"
            src={decryptedUrl}
            width={imageDims?.width}
            height={imageDims?.height}
            alt={message.fileName || t('chat:media.image_alt', 'Image attachment')}
            className="w-full h-auto object-contain max-h-64"
            onError={(e) => {
              const target = e.target as HTMLImageElement
              target.onerror = null
              target.src = '/fallback-image.svg'
            }}
          />
        </div>
      </div>
    )
  }

  if (isVideo) {
    return (
      <div className={containerClass}>
        {renderHeader(
          <FiVideo size={18} />,
          'text-purple-500',
          t('chat:media.video_placeholder', 'Video')
        )}
        <div className="mt-1 border rounded overflow-hidden">
          <video
            src={decryptedUrl}
            controls
            preload="metadata"
            className="w-full max-h-64"
            onError={(e) => {
              const target = e.target as HTMLVideoElement
              target.onerror = null
              logger.error('Video failed to load:', e)
            }}
          >
            {t('chat:media.browser_unsupported', { type: 'video' })}
          </video>
        </div>
      </div>
    )
  }

  if (isAudio) {
    return (
      <div className={containerClass}>
        {renderHeader(
          <FiMusic size={18} />,
          'text-green-500',
          t('chat:media.audio_placeholder', 'Audio')
        )}
        <div className="mt-1">
          <audio
            src={decryptedUrl}
            controls
            preload="metadata"
            className="w-full"
            onError={(e) => {
              const target = e.target as HTMLAudioElement
              target.onerror = null
              logger.error('Audio failed to load:', e)
            }}
          >
            {t('chat:media.browser_unsupported', { type: 'audio' })}
          </audio>
        </div>
      </div>
    )
  }

  return (
    <a
      href={decryptedUrl}
      download={message.fileName || 'download'}
      className={`${containerClass} flex items-center gap-3 cursor-pointer hover:bg-black/5 dark:hover:bg-white/5 active:scale-[0.98] transition-all`}
    >
      <div className="p-3 bg-gray-200 dark:bg-gray-700 rounded-full text-gray-500 dark:text-gray-300">
        <FiFile size={20} />
      </div>
      <div className="flex-1 min-w-0">
        <p className="font-medium text-sm truncate">
          {message.fileName || t('chat:media.file_placeholder', 'File')}
        </p>
        <p className="text-2xs opacity-60 uppercase font-bold tracking-tight">
          {message.fileSize
            ? formatBytes(message.fileSize)
            : t('common:defaults.unknown', 'Unknown')}
        </p>
      </div>
      <div className="p-2 rounded-full bg-accent/10 text-accent">
        <FiDownload size={18} />
      </div>
    </a>
  )
}
