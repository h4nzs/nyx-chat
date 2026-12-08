import { useState, useEffect, useRef } from 'react';
import { useStoryStore } from '@store/story';
import { useAuthStore } from '@store/auth';
import { useUserProfile } from '@hooks/useUserProfile';
import { FiX, FiSend, FiTrash2 } from 'react-icons/fi';
import { toAbsoluteUrl } from '@utils/url';
import { useMessageStore } from '@store/message';
import { useConversationStore } from '@store/conversation';
import { decryptFile } from '@utils/crypto';
import { api } from '@lib/api';
import { readImageDimensions, type ImageDimensions } from '@lib/imageDimensions';
import toast from 'react-hot-toast';
import type { UserId } from '@nyx/shared';
import { getParticipantUserId } from '@nyx/shared';
import { useTranslation } from 'react-i18next';
import { apiErrorTranslator, formatApiErrorOr } from '@lib/apiErrorText';
import DefaultAvatar from '@/components/ui/DefaultAvatar';

// Default durasi untuk Teks/Gambar
const DEFAULT_STORY_DURATION_MS = 5000;
const TICK_RATE_MS = 50;

export default function StoryViewer({ userId, onClose, onReply }: { userId: UserId; onClose: () => void, onReply?: (text: string) => void }) {
  const { t } = useTranslation(['chat', 'common']);
  const stories = useStoryStore(state => state.stories[userId] || []);
  const [currentIndex, setCurrentIndex] = useState(0);
  
  // States progress & timer control
  const [progress, setProgress] = useState(0);
  const [isPaused, setIsPaused] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [isMediaReady, setIsMediaReady] = useState(false);
  const [durationMs, setDurationMs] = useState(DEFAULT_STORY_DURATION_MS);

  const { user: me } = useAuthStore(state => ({ user: state.user }));
  
  // Find the actual user object from conversations to get encryptedProfile
  // [P2 NORMALISASI] getParticipantUserId (dulu p.id buta — bentuk userId terlewat).
  const targetUser = useConversationStore(state => {
    if (userId === me?.id) return me;
    for (const c of state.conversations) {
      if (!c.isGroup) {
        const p = c.participants.find(p => getParticipantUserId(p) === String(userId));
        if (p) return p;
      }
    }
    return { id: userId };
  });

  const profile = useUserProfile(targetUser as { id: string });
  const [mediaBlobUrl, setMediaBlobUrl] = useState<string | null>(null);
  const [imageDims, setImageDims] = useState<ImageDimensions | null>(null);
  const mediaBlobUrlRef = useRef<string | null>(null);
  const [replyText, setReplyText] = useState('');

  const currentStory = stories[currentIndex];
  const isMe = me?.id === userId;

  // 1. SIKLUS HIDUP MEDIA (DOWNLOAD & DECRYPT)
  useEffect(() => {
    let isActive = true;
    
    // Reset ke kondisi awal saat pindah story
    setProgress(0);
    setIsMediaReady(false);
    setDurationMs(DEFAULT_STORY_DURATION_MS);

    // Hapus referensi lokal saat pindah story, tapi JANGAN revoke 
    // karena sudah dikelola oleh blobCache.
    mediaBlobUrlRef.current = null;
    setMediaBlobUrl(null);
    setImageDims(null);

    if (!currentStory) return;

    const loadMedia = async () => {
      // Jika story hanya teks, bisa langsung jalan (ready)
      if (!currentStory.decryptedData?.mediaUrl) {
         if (isActive) setIsMediaReady(true);
         return;
      }

      if (currentStory.decryptedData.fileKey) {
        try {
          const rawFileKey = `story:${currentStory.id}`;
          
          // 0. CHECK GLOBAL RAM CACHE (INSTANT)
          const { getCachedBlobUrl, setCachedBlobUrl } = await import('@utils/blobCache');
          const cachedUrl = getCachedBlobUrl(rawFileKey);
          if (cachedUrl) {
              if (isActive) {
                  const isVideoStory = !!currentStory.decryptedData.mimeType?.startsWith('video/');
                  const dims = isVideoStory ? null : await readImageDimensions(cachedUrl);
                  if (!isActive) return;
                  if (dims) setImageDims(dims);
                  setMediaBlobUrl(cachedUrl);
                  mediaBlobUrlRef.current = cachedUrl;
                  if (!isVideoStory) {
                      setIsMediaReady(true);
                  }
              }
              return;
          }

          const res = await fetch(currentStory.decryptedData.mediaUrl);

          const encryptedBlob = await res.blob();
          let originalType = currentStory.decryptedData.mimeType?.split(';')[0] || 'application/octet-stream';
          if (currentStory.decryptedData.mediaUrl?.toLowerCase().endsWith('.svg') || currentStory.decryptedData.mimeType?.includes('svg')) {
              originalType = 'image/svg+xml';
          }
          let decryptedBlob = await decryptFile(encryptedBlob, currentStory.decryptedData.fileKey, originalType);
          
          // ✅ SECURITY: Sanitize SVG files to prevent XSS if opened directly
          if (originalType === 'image/svg+xml') {
              const svgText = await decryptedBlob.text();
              const DOMPurify = (await import('dompurify')).default;
              const sanitizedSvg = DOMPurify.sanitize(svgText, { USE_PROFILES: { svg: true } });
              decryptedBlob = new Blob([sanitizedSvg], { type: 'image/svg+xml' });
          }

          if (isActive) {
            const url = URL.createObjectURL(decryptedBlob);
            
            // SAVE TO GLOBAL CACHE
            const { setCachedBlobUrl } = await import('@utils/blobCache');
            setCachedBlobUrl(rawFileKey, url);

            mediaBlobUrlRef.current = url;
            setMediaBlobUrl(url);
            
            // Jika gambar, langsung ready. 
            // Jika video, biarkan false sampai onLoadedMetadata di-trigger oleh <video>
            if (!currentStory.decryptedData.mimeType?.startsWith('video/')) {
               const dims = await readImageDimensions(url);
               if (!isActive) return;
               if (dims) setImageDims(dims);
               setIsMediaReady(true);
            }
          }
        } catch (e) {
          console.error("Failed to load story media", e);
          if (isActive) setIsMediaReady(true); // Paksa jalan agar story tidak membeku selamanya jika error
        }
      }
    };
    
    loadMedia();

    return () => {
      isActive = false;
      // JANGAN REVOKE di sini jika sudah masuk cache global!
      // Karena kita menggunakan mediaBlobUrlRef untuk melacak apa yang kita buat secara lokal
      // Kita hanya membiarkannya tetap hidup di cache.
      mediaBlobUrlRef.current = null;
    };
  }, [currentIndex, currentStory, t]);

  // JANGAN REVOKE mediaBlobUrl di sini.


  // 2. SIKLUS HIDUP TIMER & PROGRESS BAR
  useEffect(() => {
    // Jangan jalan sebelum media diunduh & didekripsi
    if (!currentStory || !isMediaReady) return;
    
    // Jangan jalan jika user menahan layar atau sedang mengetik balasan
    if (isPaused || isTyping) return;
    
    const interval = setInterval(() => {
      setProgress(prev => {
        // Hitung penambahan proporsional berdasarkan durasi dinamis
        const increment = (TICK_RATE_MS / durationMs) * 100;
        const nextProgress = prev + increment;

        if (nextProgress >= 100) {
          if (currentIndex < stories.length - 1) {
            setCurrentIndex(idx => idx + 1);
            return 0; // Reset ke 0 untuk story berikutnya
          } else {
            onClose();
            return 100; // Batas mentok 100
          }
        }
        return nextProgress;
      });
    }, TICK_RATE_MS);

    return () => clearInterval(interval);
  }, [currentIndex, isPaused, isTyping, isMediaReady, durationMs, stories.length, onClose, currentStory]);

  if (!currentStory) {
    onClose();
    return null;
  }

  const handleNext = () => {
    if (currentIndex < stories.length - 1) {
      setCurrentIndex(i => i + 1);
    } else {
      onClose();
    }
  };

  const handlePrev = () => {
    if (currentIndex > 0) {
      setCurrentIndex(i => i - 1);
    }
  };

  const handleSendReply = async () => {
    if (!replyText.trim() || isMe) return;
    
    const conversation = useConversationStore.getState().conversations.find(
        c => !c.isGroup && c.participants.some(p => p.id === userId)
    );

    if (conversation) {
        const payload = {
          type: 'story_reply',
          text: replyText,
          storyId: currentStory.id,
          storyAuthorId: userId,
          storyText: currentStory.decryptedData?.text || '',
          hasMedia: !!currentStory.decryptedData?.mediaUrl
        };
        
        await useMessageStore.getState().sendMessage(conversation.id, {
            content: JSON.stringify(payload),
        });
        toast.success(t('stories.reply_sent'));
        onClose();
    }
  };

  const handleDelete = async () => {
    try {
      await api(`/api/stories/${currentStory.id}`, { method: 'DELETE' });
      useStoryStore.setState(state => ({
        stories: {
          ...state.stories,
          [userId]: (state.stories[userId] ?? []).filter(s => s.id !== currentStory.id)
        }
      }));
      toast.success(t('stories.story_deleted'));
      if (stories.length <= 1) {
          onClose();
      } else {
          // Tangani navigasi setelah menghapus
          if (currentIndex >= stories.length - 1) {
             setCurrentIndex(Math.max(0, currentIndex - 1));
          } else {
             setProgress(0); // Restart untuk story pengganti di posisi yang sama
          }
      }
    } catch (e: unknown) {
      // [2026-10-27] DELETE story bisa ditolak 403/404 berkode; jelaskan sebabnya.
      toast.error(formatApiErrorOr(e, apiErrorTranslator(t), t('stories.delete_failed')));
    }
  };

  return (
    <div 
      className="fixed inset-0 z-[100] bg-black flex flex-col" 
      onPointerDown={() => setIsPaused(true)} 
      onPointerUp={() => setIsPaused(false)}
      onPointerLeave={() => setIsPaused(false)}
    >
      {/* Progress Bars */}
      {/* Overlay penuh layar: `viewport-fit=cover` membuat notch/status bar
          menutupi `top-0`, jadi offset atas ikut inset. */}
      <div className="absolute top-[calc(0.5rem+env(safe-area-inset-top,0px))] left-0 right-0 px-2 flex gap-1 z-20">
        {stories.map((s, idx) => (
          <div key={s.id} className="h-1 flex-1 bg-white/20 rounded-full overflow-hidden">
            <div 
              className="h-full bg-white transition-all duration-75 ease-linear"
              style={{ width: `${idx < currentIndex ? 100 : idx === currentIndex ? progress : 0}%` }}
            />
          </div>
        ))}
      </div>

      {/* Header */}
      <div className="absolute top-[calc(1.5rem+env(safe-area-inset-top,0px))] left-0 right-0 px-4 flex justify-between items-center z-20 bg-gradient-to-b from-black/60 to-transparent pb-4 pt-2 pointer-events-auto">
        <div className="flex items-center gap-2">
          {profile.avatarUrl ? (
            <img width="32" height="32" loading="lazy" decoding="async" src={toAbsoluteUrl(profile.avatarUrl)} alt={t('common:defaults.avatar')} className="w-8 h-8 rounded-full border border-black/10 dark:border-white/10 object-cover" />
          ) : (
            <DefaultAvatar name={profile.name} id={targetUser?.id} className="w-8 h-8 border border-black/10 dark:border-white/10" />
          )}
          <div>
            <p className="text-white text-sm font-bold shadow-sm drop-shadow-md">{profile.name}</p>
            <p className="text-white/80 text-2xs font-medium drop-shadow-md">{new Date(currentStory.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>
          </div>
        </div>
        <div className="flex items-center gap-4">
          {isMe && (
            <button type="button" onClick={handleDelete} aria-label={t('common:actions.delete', 'Delete')} className="p-2 text-white/80 hover:text-red-500 transition-colors drop-shadow-md">
              <FiTrash2 size={20} />
            </button>
          )}
          <button type="button" onClick={onClose} aria-label={t('common:actions.close', 'Close')} className="p-2 text-white/80 hover:text-white transition-colors drop-shadow-md">
            <FiX size={24} />
          </button>
        </div>
      </div>

      {/* Main Content Area */}
      <div className="flex-1 relative flex items-center justify-center bg-stone-900 overflow-hidden">
        {/* Navigation Overlays */}
        <button
          type="button"
          aria-label={t('common:actions.previous', 'Previous')}
          className="absolute inset-y-0 left-0 z-10 w-1/3 cursor-pointer focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
          onClick={(e) => { e.stopPropagation(); handlePrev(); }}
        />
        <button
          type="button"
          aria-label={t('common:actions.next', 'Next')}
          className="absolute inset-y-0 right-0 z-10 w-1/3 cursor-pointer focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
          onClick={(e) => { e.stopPropagation(); handleNext(); }}
        />

        {currentStory.decryptedData ? (
          <>
            {mediaBlobUrl ? (
              currentStory.decryptedData.mimeType?.startsWith('video/') ? (
                 <video 
                    src={mediaBlobUrl} 
                    autoPlay 
                    playsInline 
                    className="w-full h-full object-contain" 
                    onLoadedMetadata={(e) => {
                        // Tarik durasi aktual video (e.currentTarget.duration dalam detik)
                        const vidDuration = e.currentTarget.duration;
                        if (vidDuration && vidDuration > 0 && isFinite(vidDuration)) {
                            setDurationMs(vidDuration * 1000);
                        }
                        setIsMediaReady(true);
                    }}
                    onEnded={() => {
                        // Failsafe auto-next ketika pemutar video selesai murni
                        if (!isPaused && !isTyping) handleNext();
                    }}
                 />
              ) : (
                 <img loading="eager" fetchPriority="high" decoding="async" src={mediaBlobUrl} width={imageDims?.width} height={imageDims?.height} alt={t('common:defaults.story')} className="w-full h-full object-contain" />
              )
            ) : currentStory.decryptedData.mediaUrl ? (
              // Loading state while decrypting
              <div className="flex flex-col items-center justify-center gap-3">
                 <div className="animate-spin w-8 h-8 border-4 border-black/10 dark:border-white/10 border-t-white rounded-full" />
                 <span className="text-white/60 text-xs font-medium uppercase tracking-wider">{t('media.decrypting', 'Decrypting...')}</span>
              </div>
            ) : null}

            {currentStory.decryptedData.text && (
              <div className={
                currentStory.decryptedData.mediaUrl
                  ? "absolute bottom-16 left-0 right-0 p-6 flex justify-center items-end bg-gradient-to-t from-black/80 via-black/40 to-transparent z-10 pt-16 pointer-events-none"
                  : "absolute inset-0 flex items-center justify-center p-8 z-0 pointer-events-none"
              }>
                <h2 className={
                  currentStory.decryptedData.mediaUrl
                    ? "text-white text-base md:text-lg font-medium text-center drop-shadow-md leading-relaxed mb-2"
                    : "text-white text-3xl font-black text-center drop-shadow-lg leading-snug"
                }>
                  {currentStory.decryptedData.text}
                </h2>
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-col items-center justify-center gap-3">
             <div className="animate-spin w-8 h-8 border-4 border-black/10 dark:border-white/10 border-t-white rounded-full" />
             <span className="text-white/60 text-xs font-medium uppercase tracking-wider">{t('media.decrypting', 'Decrypting...')}</span>
          </div>
        )}
      </div>

      {/* Reply Bar */}
      {!isMe && (
        <div className="absolute bottom-0 left-0 right-0 p-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] bg-gradient-to-t from-black/80 to-transparent z-20 pointer-events-auto">
           <form 
             onSubmit={(e) => { 
               e.preventDefault(); 
               handleSendReply(); 
               setIsTyping(false);
             }} 
             className="flex items-center gap-2 max-w-lg mx-auto bg-black/40 backdrop-blur-xl rounded-full px-4 py-2 border border-text-secondary/10 shadow-lg"
             // Hindari pause saat user memencet area ketik
             onPointerDown={(e) => e.stopPropagation()}
           >
             <input 
               type="text"
               name="storyReply"
               autoComplete="off"
               enterKeyHint="send"
               aria-label={t('input.message_text')}
               placeholder={t('stories.reply_placeholder', 'Reply to story...')} 
               value={replyText}
               onChange={e => setReplyText(e.target.value)}
               onFocus={() => setIsTyping(true)}
               onBlur={() => setIsTyping(false)}
               className="flex-1 bg-transparent border-none text-white text-sm focus:outline-none placeholder:text-white/60"
             />
             <button
               type="submit"
               disabled={!replyText.trim()}
               aria-label={t('input.send_message')}
               className="text-white p-1.5 hover:text-accent hover:scale-110 active:scale-95 transition-all disabled:opacity-30 disabled:hover:scale-100"
             >
               <FiSend size={18} aria-hidden="true" />
             </button>
           </form>
        </div>
      )}
    </div>
  );
}
