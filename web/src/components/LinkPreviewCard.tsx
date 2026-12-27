// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState } from 'react'
import { useAuthStore } from '../store/auth'
import { clientVersionHeaders } from '../lib/clientVersion'
import { getApiBaseUrl, getClientInstallationId, getCsrfToken } from '../lib/api'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/LinkPreviewCard')

interface LinkPreviewProps {
  preview: {
    url: string
    title: string
    description: string
    image: string
    siteName: string
  }
}

export function safeExternalUrl(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

const LinkPreviewCard = ({ preview }: LinkPreviewProps) => {
  const [proxiedImage, setProxiedImage] = useState<string | null>(null)
  const [hasError, setHasError] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  const token = useAuthStore((s) => s.accessToken)

  useEffect(() => {
    if (!preview.image) {
      setIsLoading(false)
      return
    }

    let isMounted = true
    let objectUrl: string | null = null

    const fetchImage = async () => {
      setIsLoading(true)
      setHasError(false)
      try {
        const headers: Record<string, string> = {
          ...clientVersionHeaders(),
          'Content-Type': 'application/json',
          'CSRF-Token': await getCsrfToken(),
          'x-nyx-installation-id': await getClientInstallationId()
        }
        if (token) {
          headers['Authorization'] = `Bearer ${token}`
        }
        const res = await fetch(`${getApiBaseUrl()}/api/previews/image`, {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          headers,
          body: JSON.stringify({ url: preview.image })
        })

        if (res.ok && isMounted) {
          const blob = await res.blob()
          objectUrl = URL.createObjectURL(blob)
          setProxiedImage(objectUrl)
        } else {
          if (isMounted) setHasError(true)
        }
      } catch {
        logger.error('Failed to proxy image request.')
        if (isMounted) setHasError(true)
      } finally {
        if (isMounted) setIsLoading(false)
      }
    }

    fetchImage()

    return () => {
      isMounted = false
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl)
      }
      setProxiedImage(null)
    }
  }, [preview.image, token])

  const safeUrl = safeExternalUrl(preview.url)
  if (!preview.title || !safeUrl) return null

  return (
    <a
      href={safeUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="block mt-2 bg-bg-surface/50 p-3 rounded-lg hover:bg-secondary transition-colors max-w-sm border border-black/5 dark:border-white/5"
    >
      {preview.image && !hasError && (
        <div className="w-full h-32 bg-black/20 dark:bg-white/5 rounded-t-lg flex items-center justify-center overflow-hidden">
          {isLoading ? (
            <span className="animate-pulse w-6 h-6 rounded-full border-2 border-accent border-t-transparent" />
          ) : proxiedImage ? (
            <img
              width="400"
              height="128"
              loading="lazy"
              decoding="async"
              src={proxiedImage}
              alt={preview.title}
              className="w-full h-full object-cover"
            />
          ) : null}
        </div>
      )}
      <div className="p-2">
        <p className="text-xs text-text-secondary truncate">
          {preview.siteName || new URL(safeUrl).hostname}
        </p>
        <p className="font-bold text-text-primary truncate">{preview.title}</p>
        <p className="text-sm text-text-secondary line-clamp-2">{preview.description}</p>
      </div>
    </a>
  )
}

export default LinkPreviewCard
