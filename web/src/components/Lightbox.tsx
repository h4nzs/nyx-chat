import { useEffect, useState, useRef, useCallback } from 'react';
import FullScreenDialog from './ui/FullScreenDialog';
import type { Message } from '@store/conversation';
import { decryptFile } from '@utils/crypto';
import { useKeychainStore } from '@store/keychain';
import { useMessageStore } from '@store/message';
import { toAbsoluteUrl } from '@utils/url';
import { readImageDimensions, type ImageDimensions } from '@lib/imageDimensions';
import { Spinner } from './Spinner';
import { useTranslation } from 'react-i18next';
import { FiDownload, FiX } from 'react-icons/fi';

interface LightboxProps {
  message: Message;
  onClose: () => void;
}

export default function Lightbox({ message, onClose }: LightboxProps) {
  const { t } = useTranslation(['chat']);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [decryptedUrl, setDecryptedUrl] = useState<string | null>(null);
  const [imageDims, setImageDims] = useState<ImageDimensions | null>(null);
  const lastKeychainUpdate = useKeychainStore(s => s.lastUpdated);
  const isMountedRef = useRef(true);
  const hasDecryptedSuccessfully = useRef(false);

  useEffect(() => {
      isMountedRef.current = true;
      return () => { isMountedRef.current = false; };
  }, []);

  const handleClose = useCallback(() => {
    if (message.isViewOnce && !message.isViewed) {
      useMessageStore.getState().updateMessage(message.conversationId, message.id, { isViewed: true });
      // [docs/44 H] Opening a view-once message is token-authenticated too; the
      // account socket is no longer told who opened it.
      void import('@lib/conversationAuth').then(({ conversationFetch }) =>
        conversationFetch(
          message.conversationId,
          `/api/messages/${encodeURIComponent(message.conversationId)}/view-once-opened`,
          {
            method: 'POST',
            body: JSON.stringify({ messageId: message.id, targetRecipient: message.senderId }),
          },
        ),
      ).catch((error: unknown) => {
        // The local copy is already consumed; a failed open report must not
        // reopen it. The server row falls back to its expiry.
        console.warn('[ViewOnce] failed to report open:', error);
      });
      // Optionally clean up the file object locally so it can't be re-opened:
      useMessageStore.getState().updateMessage(message.conversationId, message.id, { fileUrl: undefined, content: null });
    }
    onClose();
  }, [message.conversationId, message.id, message.isViewOnce, message.isViewed, onClose]);

  useEffect(() => {
    let objectUrl: string | null = null;
    let isMounted = true;

    const handleDecryption = async () => {
      if (!message.fileUrl) {
        if (isMounted) setError(t('media.no_url'));
        return;
      }

      const rawFileKey = message.fileKey || '';

      if (!rawFileKey && message.content !== 'waiting_for_key') {
        if (isMounted) {
             setError(t('media.waiting_key'));
             setIsLoading(false);
        }
        return;
      } else if (!rawFileKey) {
        if (isMounted) {
          setError(t('media.waiting_key'));
          setIsLoading(false);
        }
        return;
      }

      if (isMounted) {
        setIsLoading(true);
        setError(null);
      }

      try {
        // 0. CHECK GLOBAL RAM CACHE (INSTANT)
        const { getCachedBlobUrl } = await import('@utils/blobCache');
        const cachedUrl = getCachedBlobUrl(rawFileKey);
        if (cachedUrl) {
            if (isMounted) {
                const dims = await readImageDimensions(cachedUrl);
                if (!isMounted) return;
                setImageDims(dims);
                setDecryptedUrl(cachedUrl);
                setIsLoading(false);
                hasDecryptedSuccessfully.current = true;
            }
            return;
        }

        // OPFS Caching
        const { getEncryptedFromOPFS, saveEncryptedToOPFS } = await import('@lib/opfsStorage');

        let encryptedBlob = await getEncryptedFromOPFS(rawFileKey);

        if (!encryptedBlob) {
            const absoluteUrl = toAbsoluteUrl(message.fileUrl);
            if (!absoluteUrl) throw new Error(t('media.invalid_url'));

            const response = await fetch(absoluteUrl);
            if (!response.ok) {
              if (response.status === 404) throw new Error(t('media.not_found'));
              throw new Error(`HTTP error! status: ${response.status}`);
            }
            encryptedBlob = await response.blob();
            
            // Save to OPFS for future reads
            saveEncryptedToOPFS(rawFileKey, encryptedBlob).catch(console.warn);
        }

        let originalType = message.fileType?.split(';')[0] || 'application/octet-stream';
        if (message.fileName?.toLowerCase().endsWith('.svg')) {
            originalType = 'image/svg+xml';
        }
        
        let decryptedBlob = await decryptFile(encryptedBlob, rawFileKey, originalType);

        // ✅ SECURITY: Sanitize SVG files to prevent XSS if opened directly
        if (originalType === 'image/svg+xml') {
            const svgText = await decryptedBlob.text();
            const DOMPurify = (await import('dompurify')).default;
            const sanitizedSvg = DOMPurify.sanitize(svgText, { USE_PROFILES: { svg: true } });
            decryptedBlob = new Blob([sanitizedSvg], { type: 'image/svg+xml' });
        }

        if (isMounted) {
          objectUrl = URL.createObjectURL(decryptedBlob);

          const dims = await readImageDimensions(objectUrl);
          if (!isMounted) return;

          // SAVE TO GLOBAL CACHE — setelah pengukuran, supaya cleanup yang
          // berjalan selama await tidak me-revoke URL yang sudah ada di cache.
          const { setCachedBlobUrl } = await import('@utils/blobCache');
          if (!isMounted) return;
          setCachedBlobUrl(rawFileKey, objectUrl);

          setImageDims(dims);
          setDecryptedUrl(objectUrl);
          hasDecryptedSuccessfully.current = true;
        }
      } catch (e: unknown) {
        console.error("Lightbox decryption failed:", e);
        if (isMounted) setError((e instanceof Error ? e.message : 'Unknown error') || t('media.decrypt_image_failed'));
      } finally {
        if (isMounted) setIsLoading(false);
      }
    };

    handleDecryption();

    return () => {
      isMounted = false;
      // JANGAN REVOKE di sini jika sudah masuk cache global!
      if (objectUrl && !hasDecryptedSuccessfully.current) {
          try { URL.revokeObjectURL(objectUrl); } catch (e) {}
      }
    };
  }, [message, lastKeychainUpdate, t]);

  // JANGAN REVOKE decryptedUrl di sini karena ia mungkin berasal dari cache global.


  const isVideo = message.fileType?.startsWith('video/');
  const isAudio = message.fileType?.startsWith('audio/');

  const content = (
    <FullScreenDialog
      label={t('media.lightbox_view', 'Lightbox view')}
      onClose={handleClose}
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/95 backdrop-blur-xl animate-fade-in p-4 md:p-8"
      onClick={handleClose}
    >
      <div className="absolute top-4 right-4 flex items-center gap-4 z-10">
        {!isLoading && decryptedUrl && (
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
      <div className="relative max-w-[90vw] max-h-[90vh] flex items-center justify-center" onClick={(e) => e.stopPropagation()}>
        {isLoading && <Spinner size="lg" />}
        {error && !isLoading && (
          <div className="text-white text-center p-4 bg-destructive/50 rounded-lg">
            <p>{error}</p>
          </div>
        )}
        {!isLoading && !error && decryptedUrl && (
          isVideo ? (
            <video src={decryptedUrl} autoPlay controls playsInline className="max-w-full max-h-[90vh] shadow-2xl rounded-lg outline-none bg-black" onEnded={handleClose} />
          ) : isAudio ? (
             <div className="bg-bg-surface p-8 rounded-3xl flex flex-col items-center justify-center gap-6 border border-text-secondary/10 shadow-2xl min-w-[280px]">
                <div className="w-24 h-24 bg-accent/20 rounded-full flex items-center justify-center relative">
                   <div className="absolute inset-0 rounded-full border-4 border-accent animate-ping opacity-50"></div>
                   <span className="text-4xl text-accent">🎵</span>
                </div>
                <audio src={decryptedUrl} autoPlay controls className="w-full outline-none" onEnded={handleClose} />
                <p className="text-xs text-text-secondary uppercase tracking-widest font-mono">{t('media.view_once_audio')}</p>
             </div>
          ) : (
            <img loading="eager" fetchPriority="high" decoding="async"
              src={decryptedUrl} 
              width={imageDims?.width}
              height={imageDims?.height}
              alt={message.fileName || t('media.lightbox_view')} 
              className={`object-contain max-w-full max-h-[90vh] select-none shadow-2xl rounded-lg ${message.fileType === 'image/svg+xml' ? 'bg-black/5 dark:bg-white/5 p-4' : ''}`} 
              onError={() => { setError(t('media.load_failed')); setIsLoading(false); }} 
            />
          )
        )}
      </div>
    </FullScreenDialog>
  );

  return content;
}
