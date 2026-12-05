import { useState, useRef, useEffect } from 'react';
import type { Message } from '@store/conversation';
import { decryptFile } from '@utils/crypto';
import { useKeychainStore } from '@store/keychain';
import { useConversationStore } from '@store/conversation';
import { toAbsoluteUrl } from '@utils/url';
import { Spinner } from './Spinner';
import { FiAlertTriangle, FiImage, FiRefreshCw, FiDownload } from 'react-icons/fi';
import { transportClient, } from '@lib/transportClient'; 
import { readImageDimensions, type ImageDimensions } from '@lib/imageDimensions';
import { useTranslation } from 'react-i18next';

interface LazyImageProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  message: Message;
}

type DecryptionStatus = 'pending' | 'decrypting' | 'succeeded' | 'failed' | 'waiting_for_key';

export default function LazyImage({ 
  message, 
  alt, 
  className,
  ...props 
}: LazyImageProps) {
  const { t } = useTranslation('chat');
  const [decryptionStatus, setDecryptionStatus] = useState<DecryptionStatus>('pending');
  const [error, setError] = useState<string | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  // Ukuran intrinsik dipakai untuk mengunci rasio kotak SEBELUM gambar tampil
  // (atribut width/height + aspect-ratio) → tidak ada CLS saat dekripsi selesai.
  const [dims, setDims] = useState<ImageDimensions | null>(null);
  const [retryCount, setRetryCount] = useState(0); 
  
  // ✅ OPTIMASI 1: Kunci agar tidak re-download berkali-kali!
  const hasDecryptedSuccessfully = useRef(false);
  const lastAttachmentKey = useRef('');

  const lastKeychainUpdate = useKeychainStore(s => s.lastUpdated);
  
  // ✅ OPTIMASI 2: Surgical Subscription (Hanya pantau boolean isGroup)
  const isGroup = useConversationStore(s => 
    s.conversations.find(c => c.id === message.conversationId)?.isGroup || false
  );

  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const attachmentKey = [
      message.conversationId,
      message.sessionId ?? '',
      message.fileUrl ?? '',
      message.isBlindAttachment ? 'blind' : 'normal',
    ].join('|');

    // Jika sidik jarinya BERBEDA dengan yang sebelumnya, barulah kita reset statusnya
    if (lastAttachmentKey.current !== attachmentKey) {
      hasDecryptedSuccessfully.current = false;
      lastAttachmentKey.current = attachmentKey;
      // ✅ FIX: Reset all per-attachment runtime state to avoid leaking from prior attachment
      setRetryCount(0);
      setError(null);
      setDecryptionStatus('pending');
      setImageUrl(null);
      setDims(null);
    }

    // Jika sudah sukses untuk sidik jari ini, JANGAN eksekusi ulang!
    if (hasDecryptedSuccessfully.current) return;

    let objectUrl: string | null = null;
    let isMounted = true;

    const handleImageLoad = async () => {
      // 1. Validasi URL
      if (!message.fileUrl) {
        if (isMounted) { setDecryptionStatus('failed'); setError("No file URL."); }
        return;
      }

      // Local optimistic preview bypass (do not decrypt unencrypted local blob URLs)
      if (message.optimistic && message.fileUrl.startsWith('blob:')) {
          if (isMounted) {
              const dims = await readImageDimensions(message.fileUrl);
              if (!isMounted) return;
              setDims(dims);
              setImageUrl(message.fileUrl);
              setDecryptionStatus('succeeded');
              hasDecryptedSuccessfully.current = true;
          }
          return;
      }

      // 2. Cek Enkripsi (All NYX media with a fileKey is E2EE encrypted)
      const isEncrypted = !!message.fileKey || message.fileType?.includes('encrypted') || message.isBlindAttachment || !message.fileUrl;

      if (!isEncrypted) {
        if (isMounted) {
          const absoluteUrl = toAbsoluteUrl(message.fileUrl);
          const dims = absoluteUrl ? await readImageDimensions(absoluteUrl) : null;
          if (!isMounted) return;
          setDims(dims);
          setImageUrl(absoluteUrl || null);
          setDecryptionStatus('succeeded');
          hasDecryptedSuccessfully.current = true;
        }
        return;
      }

      // 3. Ambil Kunci
      const encryptedFileKey = message.fileKey || ''; // Menggunakan fileKey dari message
      
      // Jika ini bukan blind attachment dan tidak ada kunci, maka tunggu kunci
      if (!message.isBlindAttachment && !encryptedFileKey) {
        if (isMounted) { setDecryptionStatus('waiting_for_key'); setError("Waiting for key..."); }
        return;
      }

      if (isMounted) {
        setDecryptionStatus('decrypting');
        setError(null);
      }

      try {
        const rawFileKey = encryptedFileKey;
        
        // 0. CHECK GLOBAL RAM CACHE (INSTANT)
        const { getCachedBlobUrl, setCachedBlobUrl } = await import('@utils/blobCache');
        const cachedUrl = getCachedBlobUrl(rawFileKey);
        if (cachedUrl) {
            if (isMounted) {
                const dims = await readImageDimensions(cachedUrl);
                if (!isMounted) return;
                setDims(dims);
                setImageUrl(cachedUrl);
                setDecryptionStatus('succeeded');
                hasDecryptedSuccessfully.current = true;
            }
            return;
        }

        // DEKRIPSI FILE BLOB
        // 1. Check OPFS cache
        const { getEncryptedFromOPFS, saveEncryptedToOPFS } = await import('@lib/opfsStorage');
        let encryptedBlob = await getEncryptedFromOPFS(rawFileKey);

        if (!encryptedBlob) {
            // Not in cache, fetch from R2
            const absoluteUrl = toAbsoluteUrl(message.fileUrl);
            if (!absoluteUrl) throw new Error("Invalid URL");

            const response = await fetch(absoluteUrl);
            if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
            encryptedBlob = await response.blob();

            // Save to OPFS
            saveEncryptedToOPFS(rawFileKey, encryptedBlob).catch(console.warn);
        }

        const originalType = message.fileType?.split(';')[0] || 'image/jpeg';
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

          setDims(dims);
          setImageUrl(objectUrl);
          setDecryptionStatus('succeeded');
          hasDecryptedSuccessfully.current = true; // KUNCI!
        }
      } catch (e: unknown) {
        console.error("Image load/decrypt failed:", e);
        if (isMounted) {
          setError("Decryption failed");
          setDecryptionStatus('failed');
        }
      }
    };

    handleImageLoad();

    return () => {
      isMounted = false;
      // JANGAN REVOKE di sini jika sudah masuk cache global!
      // Kita hanya revoke jika proses gagal di tengah jalan dan URL belum dibagikan ke cache.
      if (objectUrl && !hasDecryptedSuccessfully.current) {
          try { URL.revokeObjectURL(objectUrl); } catch (e) {}
      }
    };
  // ✅ OPTIMASI 3: Bersihkan dependency array
  }, [message.fileUrl, message.fileType, message.fileKey, message.sessionId, lastKeychainUpdate, retryCount, message.conversationId, message.isBlindAttachment, isGroup]);

  // JANGAN REVOKE imageUrl di sini karena ia mungkin berasal dari cache global 
  // atau merupakan URL optimistik yang masih digunakan komponen lain.
  // PWA/Virtual List membutuhkan URL ini tetap valid selama sesi aktif.


  // --- RENDER HELPERS ---
  const renderOverlay = () => {
    if (decryptionStatus === 'succeeded') return null;

    const baseClasses = "absolute inset-0 flex flex-col items-center justify-center rounded-lg backdrop-blur-sm transition-all duration-300 z-10 p-2 text-center";

    if (decryptionStatus === 'decrypting' || decryptionStatus === 'pending') {
      return <div className={`${baseClasses} bg-gray-100/50 dark:bg-gray-800/50`}><Spinner size="sm" /></div>;
    }
    
    if (decryptionStatus === 'waiting_for_key') {
      return (
        <div className={`${baseClasses} bg-yellow-500/20 text-yellow-600 dark:text-yellow-400`}>
          <FiRefreshCw className="mb-1 text-xl animate-spin motion-reduce:animate-none" />
          <span className="text-[11px] font-medium">{t('media.waiting_key')}</span>
        </div>
      );
    }

    if (decryptionStatus === 'failed') {
      return (
        <button
            type="button"
            className={`${baseClasses} bg-red-500/10 text-red-500 cursor-pointer`}
            onClick={() => {
                hasDecryptedSuccessfully.current = false; // Buka kunci
                setRetryCount(c => c + 1); // Coba lagi
            }}
        >
          <FiAlertTriangle className="mb-1 text-xl" />
          <span className="text-[11px] font-medium">{t('messages.failed_retry', 'Failed. Click to retry.')}</span>
        </button>
      );
    }
    return null;
  };

  return (
    <div
      className={`group relative overflow-hidden bg-gray-100 dark:bg-gray-800 rounded-lg flex items-center justify-center min-w-[200px] min-h-[150px] ${className || ''}`}
      style={dims ? { aspectRatio: `${dims.width} / ${dims.height}` } : undefined}
    >
      {renderOverlay()}
      {imageUrl ? (
        <>
          <img loading="lazy" decoding="async"
            ref={imgRef}
            src={imageUrl}
            alt={alt || t('media.image_alt')}
            width={dims?.width}
            height={dims?.height}
            className={`w-full h-full transition-opacity duration-300 ${decryptionStatus === 'succeeded' ? 'opacity-100' : 'opacity-0'} ${message.fileType === 'image/svg+xml' ? 'object-contain bg-black/5 dark:bg-white/5 p-2' : 'object-cover'}`}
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
  );
}
