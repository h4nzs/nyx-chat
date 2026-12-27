// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef, useState } from 'react'
import { FiCamera } from 'react-icons/fi'
import ModalBase from './ui/ModalBase'
import { useTranslation } from 'react-i18next'
import type { Html5Qrcode } from 'html5-qrcode'
import { parseProfileShareLink } from '@utils/usernameLink'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/ScanQRModal')

interface Props {
  onClose: () => void
  onScanSuccess: (connectQuery: string) => void
}

export default function ScanQRModal({ onClose, onScanSuccess }: Props) {
  const { t } = useTranslation(['modals'])
  const scannerRef = useRef<Html5Qrcode | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let localScanner: Html5Qrcode | null = null

    const timer = setTimeout(async () => {
      const { Html5Qrcode } = await import('html5-qrcode')
      if (cancelled) return

      localScanner = new Html5Qrcode('nyx-qr-reader')
      scannerRef.current = localScanner
      localScanner
        .start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 250, height: 250 } },
          async (decodedText) => {
            const connectQuery = parseProfileShareLink(decodedText)
            if (!connectQuery) return
            if (scannerRef.current) {
              await scannerRef.current.stop()
            }
            onScanSuccess(connectQuery)
          },
          () => {}
        )
        .catch((err) => {
          if (cancelled) return
          logger.error('Camera start failed', err)
          setError(t('scan.camera_error'))
        })
    }, 200)

    return () => {
      cancelled = true
      clearTimeout(timer)
      if (localScanner?.isScanning) {
        localScanner.stop().catch(() => {})
        localScanner.clear()
      }
    }
  }, [onScanSuccess, t])

  return (
    <ModalBase isOpen onClose={onClose} title={t('scan.title')}>
      <div className="text-center mb-6">
        <div className="w-12 h-12 rounded-full bg-accent/20 text-accent flex items-center justify-center mx-auto mb-3">
          <FiCamera size={24} />
        </div>
        <p className="text-xs text-text-secondary mt-1 font-mono">{t('scan.desc')}</p>
      </div>

      <div className="w-full aspect-square bg-black rounded-2xl overflow-hidden relative shadow-inner border-2 border-text-secondary/10">
        {error ? (
          <div className="absolute inset-0 flex items-center justify-center text-red-500 text-sm text-center p-4">
            {error}
          </div>
        ) : (
          <div id="nyx-qr-reader" className="w-full h-full" />
        )}
      </div>

      <div className="mt-6 text-center">
        <p className="text-2xs text-text-secondary uppercase tracking-widest">
          {t('scan.awaiting')}
        </p>
      </div>
    </ModalBase>
  )
}
