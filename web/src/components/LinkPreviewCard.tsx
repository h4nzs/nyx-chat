// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState } from 'react'
import { createLogger } from '../lib/logger'
import type { LinkPreview } from '@lib/linkPreview'
import { resolveLinkPreviewImageObjectUrl } from '@lib/linkPreviewClient'

const logger = createLogger('components/LinkPreviewCard')

interface LinkPreviewProps {
  preview: LinkPreview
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
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [hasError, setHasError] = useState(false)
  const [isLoading, setIsLoading] = useState(!!preview.image)
  const image = preview.image

  useEffect(() => {
    if (!image) {
      setIsLoading(false)
      setImageUrl(null)
      return
    }

    let isMounted = true
    let objectUrl: string | null = null

    const loadImage = async () => {
      setIsLoading(true)
      setHasError(false)
      setImageUrl(null)
      try {
        const resolved = await resolveLinkPreviewImageObjectUrl(image)
        if (!isMounted) {
          URL.revokeObjectURL(resolved)
          return
        }
        objectUrl = resolved
        setImageUrl(objectUrl)
      } catch {
        logger.warn('Failed to decrypt preview image.')
        if (isMounted) setHasError(true)
      } finally {
        if (isMounted) setIsLoading(false)
      }
    }

    void loadImage()

    return () => {
      isMounted = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      setImageUrl(null)
    }
  }, [image])

  const safeUrl = safeExternalUrl(preview.url)
  if (!preview.title || !safeUrl) return null

  return (
    <a
      href={safeUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="block mt-2 bg-bg-surface/50 p-3 rounded-lg hover:bg-secondary transition-colors max-w-sm border border-black/5 dark:border-white/5"
    >
      {image && !hasError && (
        <div className="w-full h-32 bg-black/20 dark:bg-white/5 rounded-t-lg flex items-center justify-center overflow-hidden">
          {isLoading ? (
            <span className="animate-pulse w-6 h-6 rounded-full border-2 border-accent border-t-transparent" />
          ) : imageUrl ? (
            <img
              width="400"
              height="128"
              loading="lazy"
              decoding="async"
              src={imageUrl}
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
