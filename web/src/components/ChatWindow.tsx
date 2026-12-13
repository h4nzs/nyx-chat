import DefaultAvatar from "@/components/ui/DefaultAvatar";
import { useCallback, useRef, useState, useEffect, useMemo, lazy, Suspense } from "react";
import { useAuthStore } from "@store/auth";
import { useTranslation } from "react-i18next";
import { transportClient, } from '@lib/transportClient';
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso';
import MessageItem from "@components/MessageItem";
import { useConversation } from "@hooks/useConversation";
import { Spinner } from "./Spinner";
import { useConversationStore, type Conversation, type Message } from "@store/conversation";
import { useMessageStore } from '@store/message';
import { authFetch } from '@lib/api';
import { useMessageInputStore } from '@store/messageInput';
import { scrollBehavior } from '@lib/motion';
import { getMyPseudonym, resolvePseudonymToUserId } from '@utils/crypto';
import { useMessageSearchStore } from '@store/messageSearch';
import { usePresenceStore } from "@store/presence";
import { toAbsoluteUrl } from "@utils/url";
import { useModalStore } from "@store/modal";
import { useShallow } from 'zustand/react/shallow';
import clsx from "clsx";
import { useVerificationStore } from '@store/verification';
import { FiShield, FiMoreHorizontal, FiArrowLeft, FiInfo, FiUsers, FiPhone, FiVideo, FiX, FiTrash2, FiChevronDown } from 'react-icons/fi';
import { motion, AnimatePresence } from 'framer-motion';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import MessageInput from './MessageInput';
import MessageSkeleton from './MessageSkeleton';
import MessageRequestBanner from './MessageRequestBanner';
import { useUserProfile } from '@hooks/useUserProfile';
import { useDecryptedAvatar } from '@hooks/useDecryptedAvatar';
import { useEdgeSwipe } from '@hooks/useEdgeSwipe';
// [docs/28 Tier 1.5 / D14] presence lazy (langganan per-kontak).
import { usePresenceChannel } from '@hooks/usePresenceChannel';
import { sendConversationTyping } from '@lib/presenceChannel';
import { useSettingsStore } from '@store/settings';
import { getParticipantUserId } from '@nyx/shared';
import type { MinimalProfile } from '@store/callStore';
import { asConversationId } from '@nyx/shared';

// ✅ 1. DYNAMIC IMPORTS: Komponen berat tidak perlu didownload di awal
const SearchMessages = lazy(() => import('./SearchMessages'));
const Lightbox = lazy(() => import('./Lightbox'));
const GroupInfoPanel = lazy(() => import('./GroupInfoPanel'));

const KeyRotationBanner = () => {
  const { t } = useTranslation(['chat']);
  return (
    <div className="bg-yellow-500/10 border-y border-yellow-500/20 px-4 py-3 text-yellow-600 dark:text-yellow-400">
      <div className="flex items-center gap-3">
        <FiShield className="flex-shrink-0 animate-pulse" size={18} />
        <div className="font-mono text-xs">
          <p className="font-bold uppercase tracking-wider">{t('banners.key_rotation')}</p>
          <p className="opacity-80">{t('banners.key_rotation_desc')}</p>
        </div>
      </div>
    </div>
  );
};

/**
 * [audit F-09] Indikator "kunci belum dibuktikan log".
 *
 * Pemeriksaan Key Transparency bisa gagal (log mati/tak terjangkau, WASM menolak,
 * atau username peer belum bisa diturunkan). Dulu kegagalan itu = tanpa jejak,
 * sehingga user mengira kunci sudah dibuktikan padahal belum. Banner ini TIDAK
 * memblokir kirim — hanya jujur soal statusnya (TOFU apa adanya).
 */
const KtUnavailableBanner = () => {
  const { t } = useTranslation(['chat']);
  return (
    <div className="bg-amber-500/10 border-y border-amber-500/20 px-4 py-3 text-amber-600 dark:text-amber-400">
      <div className="flex items-center gap-3">
        <FiShield className="flex-shrink-0" size={18} />
        <div className="font-mono text-xs flex-1">
          <p className="font-bold uppercase tracking-wider">{t('banners.kt_unavailable')}</p>
          <p className="opacity-80">{t('banners.kt_unavailable_desc')}</p>
        </div>
      </div>
    </div>
  );
};

// [docs/29 §7.2] Hard gate identitas: perubahan kunci peer yang belum diterima
// user memblokir pengiriman sampai user memverifikasi safety number baru.
const IdentityChangeBanner = ({
  peerId,
  source,
}: {
  peerId?: string;
  source?: 'tofu' | 'kt';
}) => {
  const { t } = useTranslation(['chat']);
  // [docs/34 §34.6 poin 1] `kt` = kunci bertentangan dengan log publik
  // (Key Transparency), bukan sekadar rotasi kunci biasa — copy-nya dibedakan
  // supaya user tahu bukti mana yang menolak kunci itu.
  const fromLog = source === 'kt';
  return (
    <div className="bg-red-500/10 border-y border-red-500/20 px-4 py-3 text-red-600 dark:text-red-400">
      <div className="flex items-center gap-3">
        <FiShield className="flex-shrink-0 animate-pulse" size={18} />
        <div className="font-mono text-xs flex-1">
          <p className="font-bold uppercase tracking-wider">
            {fromLog ? t('banners.identity_kt_mismatch') : t('banners.identity_changed')}
          </p>
          <p className="opacity-80">
            {fromLog ? t('banners.identity_kt_mismatch_desc') : t('banners.identity_changed_desc')}
          </p>
        </div>
        {peerId && (
          <button
            onClick={() => useModalStore.getState().openProfileModal(peerId)}
            className="flex-shrink-0 px-3 py-1.5 rounded-lg bg-red-500 text-white text-2xs font-bold uppercase tracking-wider active:scale-95 transition-all"
          >
            {t('banners.identity_changed_action')}
          </button>
        )}
      </div>
    </div>
  );
};

const NewConversationBanner = () => {
  const { t } = useTranslation(['chat']);
  return (
    <div className="bg-blue-500/10 border-y border-blue-500/20 px-4 py-3 text-blue-600 dark:text-blue-400">
      <div className="flex items-start gap-3">
        <FiInfo className="flex-shrink-0 mt-0.5" size={18} />
        <div className="font-mono text-xs">
          <p className="font-bold uppercase tracking-wider mb-1">{t('banners.encryption_recommendation')}</p>
          <p className="opacity-90 leading-relaxed">
            {t('banners.encryption_desc')}
          </p>
        </div>
      </div>
    </div>
  );
};

const ChatHeader = ({ conversation, onBack, onInfoToggle, onMenuClick }: { conversation: Conversation; onBack: () => void; onInfoToggle: () => void; onMenuClick: () => void; }) => {
  const { t } = useTranslation(['chat', 'common']);
  const user = useAuthStore((s) => s.user);
  const meId = user?.id;
  const onlineUsers = usePresenceStore((s) => s.onlineUsers);
  const { openProfileModal, openChatInfoModal } = useModalStore(useShallow(s => ({ openProfileModal: s.openProfileModal, openChatInfoModal: s.openChatInfoModal })));
  const { verifiedStatus } = useVerificationStore();
  const privacyCloak = useSettingsStore(s => s.privacyCloak);
  
  const cloakClass = privacyCloak ? "blur-[6px] opacity-70 group-hover:blur-none group-hover:opacity-100 group-active:blur-none group-active:opacity-100 transition-all duration-300 select-none" : "";

  // [UI AUDIT 2026-10-05] getParticipantUserId (dulu p.id buta — 1:1 aman, tapi
  // konsisten dengan sisa codebase).
  const peerUser = !conversation.isGroup ? conversation.participants?.find((p) => getParticipantUserId(p) !== meId) : null;
  const peerProfile = useUserProfile(peerUser as { id: string; encryptedProfile?: string | null });
  const title = conversation.isGroup 
    ? (conversation.decryptedMetadata?.title || t('common:defaults.group_unknown', 'Unknown Group'))
    : peerProfile.name;
  // [PRIVACY 2026-12-01] Avatar grup berupa ciphertext + kunci di metadata;
  // dekripsi ke object URL sebelum dipakai <img>.
  const groupAvatarUrl = useDecryptedAvatar(
    conversation.isGroup ? conversation.decryptedMetadata?.avatarUrl : undefined,
    conversation.isGroup ? conversation.decryptedMetadata?.avatarKey : undefined,
    conversation.isGroup ? conversation.decryptedMetadata?.avatarType : undefined,
  );
  const avatarUrl = conversation.isGroup ? groupAvatarUrl : peerProfile.avatarUrl;
  // Presence/typing are scoped to this conversation's membership token.
  usePresenceChannel(conversation.id);

  const isOnline = peerUser ? onlineUsers.has(peerUser.id) : false;
  const isConvVerified = verifiedStatus[conversation.id] || false;

  const handleHeaderClick = () => {
    if (peerUser) {
      openProfileModal(peerUser.id);
    } else {
      onInfoToggle();
    }
  };

  const getStatus = () => {
    if (conversation.isGroup) {
      return t('header.members', { count: conversation.participants.length });
    }
    return isOnline ? t('header.online') : t('header.offline');
  };

  const handleVoiceCall = async () => {
    if (peerUser) {
      const { startCall } = await import('@lib/webrtc');
      startCall(peerUser.id, false, (user as MinimalProfile) || { id: user?.id || 'unknown' });
    }
  };

  const handleVideoCall = async () => {
    if (peerUser) {
      const { startCall } = await import('@lib/webrtc');
      startCall(peerUser.id, true, (user as MinimalProfile) || { id: user?.id || 'unknown' });
    }
  };

  const isBurner = conversation.id.startsWith('burner_');

  const handleDestroyBurner = async () => {
    const { useBurnerStore } = await import('@store/burner');
    useBurnerStore.getState().destroyBurnerSession(conversation.id);
    import('react-hot-toast').then(m => m.default.success(t('chat:burner.burner_destroyed')));
    useConversationStore.getState().openConversation(null);
  };

  return (
    <div className="
      flex items-center justify-between px-4 py-3 z-30
      bg-bg-main
      border-b border-text-secondary/10
      shadow-[0_1px_0_rgba(255,255,255,0.05)] dark:shadow-[0_1px_0_rgba(0,0,0,0.2)]
      relative
    ">
      <div className="flex items-center gap-4">
        {/* Mobile Back Button */}
        <button 
          onClick={onMenuClick} 
          aria-label={t('common:actions.menu', 'Menu')} 
          className="md:hidden p-3 text-text-secondary active:scale-95 transition-transform"
        >
          <FiMoreHorizontal size={24} />
        </button>
        <button 
          onClick={onBack} 
          aria-label={t('common:actions.back', 'Back')} 
          className="hidden md:block p-3 text-text-secondary hover:text-accent active:scale-95 transition-transform"
        >
          <FiArrowLeft size={20} />
        </button>

        {/* Identity Plate */}
        <button
          type="button"
          onClick={handleHeaderClick}
          className="group flex items-center gap-3 p-1 pr-4 rounded-xl transition-all"
        >
          <div className="relative">
             <div className="w-10 h-10 rounded-full shadow-neu-pressed dark:shadow-neu-pressed-dark border-2 border-bg-main p-0.5">
                {avatarUrl ? (
                  <img width="40" height="40" loading="eager" decoding="async"
                    src={toAbsoluteUrl(avatarUrl)}
                    alt={t('common:defaults.avatar', 'Avatar')}
                    className={clsx("w-full h-full rounded-full object-cover", cloakClass)}
                  />
                ) : (
                  <DefaultAvatar
                    name={title}
                    id={conversation.isGroup ? conversation.id : peerUser?.id}
                    className={clsx("w-full h-full", cloakClass)}
                  />
                )}
             </div>
             {isOnline && <div className="absolute bottom-0 right-0 w-2.5 h-2.5 bg-green-500 rounded-full border-2 border-bg-surface shadow-sm"></div>}
          </div>
          
          <div className="text-left">
            <div className="flex items-center gap-2">
              <p className={clsx("font-bold text-text-primary text-sm group-hover:text-accent transition-colors", cloakClass)}>{title}</p>
              {isConvVerified && <FiShield className="text-accent w-3 h-3" />}
            </div>
            <p className="text-xs text-text-secondary">
              {getStatus()}
            </p>
          </div>
        </button>
      </div>

      {/* Action Module */}
      <div className="flex items-center gap-2 md:gap-3">
        {isBurner && (
          <button
            onClick={handleDestroyBurner}
            aria-label={t('chat:burner.burner_destroy')}
            className="flex items-center justify-center px-3 h-9 rounded-full bg-red-500/10 text-red-500 hover:bg-red-500/20 active:bg-red-500/30 transition-all duration-200 border border-red-500/20 text-xs font-bold uppercase tracking-wider"
          >
            Destroy
          </button>
        )}
        
        {!conversation.isGroup && !isBurner && (
          <>
            <button
              onClick={handleVoiceCall}
              aria-label={t('actions.voice_call')}
              className="flex items-center justify-center w-9 h-9 rounded-full bg-bg-main text-text-secondary shadow-neu-flat dark:shadow-neu-flat-dark hover:text-accent active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark transition-all duration-200"
            >
              <FiPhone size={16} />
            </button>
            <button
              onClick={handleVideoCall}
              aria-label={t('actions.video_call')}
              className="flex items-center justify-center w-9 h-9 rounded-full bg-bg-main text-text-secondary shadow-neu-flat dark:shadow-neu-flat-dark hover:text-accent active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark transition-all duration-200"
            >
              <FiVideo size={16} />
            </button>
          </>
        )}
        
        {/* ✅ SUSPENSE: Jaring pengaman saat fitur Search dimuat */}
        <Suspense fallback={<div className="w-9 h-9"></div>}>
            <SearchMessages conversationId={conversation.id} />
        </Suspense>

        <button
          onClick={openChatInfoModal}
          aria-label={t('actions.info')}
          className="
            flex items-center justify-center w-9 h-9 rounded-full
            bg-bg-main text-text-secondary
            shadow-neu-flat dark:shadow-neu-flat-dark hover:text-accent
            active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark transition-all duration-200
          "
        >
          {conversation.isGroup ? <FiUsers size={18} /> : <FiInfo size={18} />}
        </button>
      </div>    </div>
  );
};

const ChatSpinner = () => (
  <div className="py-6 flex justify-center items-center">
    <Spinner size="sm" />
  </div>
);

export default function ChatWindow({ id, onMenuClick }: { id: string, onMenuClick: () => void }) {
  const { t } = useTranslation(['chat', 'common']);
  const meId = useAuthStore((s) => s.user?.id);
  const { conversation, messages: rawMessages, isLoading, error, actions, isFetchingMore } = useConversation(id);
  const messages = useMemo(() => rawMessages.filter(m => m.type !== 'SYSTEM' && String(m.type) !== 'SYSTEM_KEY_REQUEST'), [rawMessages]);
  const { loadMessagesForConversation, selectedMessageIds, clearMessageSelection, removeMessages } = useMessageStore(useShallow(s => ({
      loadMessagesForConversation: s.loadMessagesForConversation,
      selectedMessageIds: s.selectedMessageIds,
      clearMessageSelection: s.clearMessageSelection,
      removeMessages: s.removeMessages
  })));
  const isSelectionMode = selectedMessageIds.length > 0;
  const messageRequest = useMessageStore(s => s.messageRequests[id]);
  const resolveMessageRequest = useMessageStore(s => s.resolveMessageRequest);
  const loadMessageContext = useMessageStore(s => s.loadMessageContext);
  const openConversation = useConversationStore(state => state.openConversation);
  const showConfirm = useModalStore(s => s.showConfirm);
  
  useEdgeSwipe(() => {
    if (window.innerWidth < 768) {
      openConversation(null);
    }
  });

  const { highlightedMessageId, setHighlightedMessageId } = useMessageSearchStore(useShallow(state => ({
    highlightedMessageId: state.highlightedMessageId,
    setHighlightedMessageId: state.setHighlightedMessageId,
  })));

  const handleStopRecording = useMessageInputStore(state => state.handleStopRecording);
  
  const typingIndicators = usePresenceStore(state => state.typingIndicators);
  // [docs/29 §7.2] Perubahan kunci identitas peer yang belum diterima user:
  // banner + hard gate kirim (composer dinonaktifkan; lihat MessageInput).
  const identityAlert = useVerificationStore(s => s.identityAlerts[id]);
  // [audit F-09] Peer ini pernah gagal diperiksa di log KT (informasi, bukan gate).
  const ktUnavailable = useVerificationStore(s => s.identityKtUnavailable[id]);
  const gatePeerId = conversation && !conversation.isGroup
    ? conversation.participants?.find(p => getParticipantUserId(p) !== meId)
    : undefined;
  const gatePeerUserId = gatePeerId ? String(getParticipantUserId(gatePeerId)) : undefined;
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const [lightboxMessage, setLightboxMessage] = useState<Message | null>(null);
  const [isGroupInfoOpen, setIsGroupInfoOpen] = useState(false);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const navigate = useNavigate();

  const scrollToBottom = useCallback(() => {
    virtuosoRef.current?.scrollToIndex({
      index: messages.length - 1,
      align: 'end',
      behavior: scrollBehavior()
    });
  }, [messages.length]);

  useEffect(() => {
    if (id) {
        // Muat riwayat dan sinkronisasi pesan tertunda DARI SERVER
        loadMessagesForConversation(id);
    }
    // Bersihkan mode seleksi setiap kali pindah ruang chat
    clearMessageSelection();
  }, [id, loadMessagesForConversation, clearMessageSelection]);


  // 2. MARK AS READ: Hanya ACK pesan yang benar-benar terlihat di viewport
  // Menggunakan IntersectionObserver dari MessageItem.tsx yang sudah ada
  // untuk menghindari ACK pesan off-screen
  const visibleMessageIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!id || !messages || !meId) return;

    const markUnreadAsRead = async () => {
         // Beri sedikit jeda agar pesan selesai di-render ke DOM (Virtuoso)
         await new Promise(r => setTimeout(r, 300));

         const socket = transportClient;
         if (!socket?.connected) return;

         // [T3a] Pseudonym saya untuk grup metadata v2 — dipakai untuk (a)
         // mendeteksi pesan sendiri (senderId = pseudonym, bukan meId) dan (b)
         // cek own-read (receipt sendiri tersimpan dengan pseudonym).
         const myPseudonym = await getMyPseudonym(id);
         // Hanya ACK pesan yang terlihat di viewport DAN belum READ
         const visibleMessageIds = visibleMessageIdsRef.current;
         const isMine = (senderId: string) =>
             senderId === meId || (myPseudonym !== undefined && senderId === myPseudonym);
         // [docs/44 A + §44.13 item 3] Aggregate receipt: `receipt: 'READ'` on a
         // message I received means my own READ batch already covered it.
         const unreadVisible = messages.filter(m =>
             !isMine(m.senderId) &&
             visibleMessageIds.has(m.id) &&
             m.receipt !== 'READ'
         );

         // [docs/44 A] READ is one sealed receipt batch per (sender, session).
         // The batch carries only message IDs and status inside the ciphertext;
         // the server stores it opaque. A failed batch is logged and dropped,
         // never retried in a loop.
         const msgsToAck = unreadVisible.slice(-20);
         if (msgsToAck.length === 0) return;
         const { sendDeliveryReceipts } = await import('@lib/deliveryReceipts');
         await sendDeliveryReceipts(
           id,
           isGroup,
           msgsToAck.map((m) => ({ id: m.id, senderId: m.senderId, sessionId: m.sessionId ?? null })),
           'READ',
           (m) => resolvePseudonymToUserId(id, m.senderId as string) ?? (m.senderId as string),
         ).catch((error: unknown) => console.warn('[Receipt] READ batch gagal:', error));
    };

    markUnreadAsRead();
  }, [id, meId, messages.length]);

  // Expose visibility tracking ref untuk MessageItem
  const trackMessageVisibility = useCallback((messageId: string, visible: boolean) => {
    if (visible) {
      visibleMessageIdsRef.current.add(messageId);
    } else {
      visibleMessageIdsRef.current.delete(messageId);
    }
  }, []);

  const handleImageClick = useCallback((message: Message) => setLightboxMessage(message), []);

  const handleBulkDelete = () => {
    if (!conversation || !messages || !meId) return;

    const selectedMessages = messages.filter(m => selectedMessageIds.includes(m.id));
    const allMine = selectedMessages.every(m => m.senderId === meId);

    const confirmMessage = allMine 
      ? t('messages.bulk_delete_confirm', { count: selectedMessageIds.length })
      : t('messages.bulk_delete_confirm_mixed', { 
          count: selectedMessageIds.length, 
          defaultValue: `${t('messages.bulk_delete_confirm', { count: selectedMessageIds.length })} ${t('messages.bulk_delete_desc')}` 
        });

    showConfirm(
      t('actions.bulk_delete_title'),
      confirmMessage,
      async () => {
          await removeMessages(conversation.id, selectedMessageIds);
          toast.success(t('messages.processed', { count: selectedMessageIds.length }));
      }
    );
  };
  
  useEffect(() => {
    if (!highlightedMessageId) return;

    const handleJump = async () => {
      let el = document.getElementById(`msg-${highlightedMessageId}`);
      
      if (!el) {
        await loadMessageContext(highlightedMessageId);
        await new Promise(resolve => setTimeout(resolve, 300));
        el = document.getElementById(`msg-${highlightedMessageId}`);
      }

      if (el) {
        el.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
        el.classList.add('ring-2', 'ring-accent', 'ring-offset-2', 'ring-offset-bg-main', 'scale-[1.02]', 'transition-all', 'duration-500', 'z-10');
        
        setTimeout(() => {
          el?.classList.remove('ring-2', 'ring-accent', 'ring-offset-2', 'ring-offset-bg-main', 'scale-[1.02]', 'z-10');
          setHighlightedMessageId(null);
        }, 2000);
      }
    };

    handleJump();
  // ✅ 2. FIX DEPENDENCY: Hapus `messages` agar tidak re-render saat pesan baru masuk
  }, [highlightedMessageId, loadMessageContext, setHighlightedMessageId]);

  const typingUsersInThisConvo = typingIndicators.filter(i => i.conversationId === id && i.id !== meId && i.isTyping);
  const typingTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const handleTyping = useCallback(() => {
    sendConversationTyping(id, true);
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      sendConversationTyping(id, false);
    }, 3500);
  }, [id]);

  const handleMessageRequest = async (decision: 'accept' | 'decline') => {
    try {
      await authFetch(`/api/conversations/${id}/message-request/${decision}`, { method: 'POST' });
      resolveMessageRequest(id, decision === 'accept' ? 'ACCEPTED' : 'DECLINED');
      if (decision === 'accept') void loadMessagesForConversation(id);
    } catch (error) {
      console.warn('[MessageRequest] decision failed:', error);
      toast.error(t('banners.message_request_failed'));
    }
  };

  const handleSendMessage = (data: { content: string }) => {
    actions.sendMessage(data);
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    sendConversationTyping(id, false);
    setTimeout(scrollToBottom, 100);
  };

  const handleVoiceSend = (blob: Blob, duration: number) => {
    handleStopRecording(id, blob, duration);
  };

  const participants = useMemo(() => conversation?.participants || [], [conversation?.participants]);
  const isGroup = conversation?.isGroup || false;

  // ✅ 3. FIX RE-RENDER MASSAL: itemContent STABIL — tidak lagi bergantung pada `messages`.
  // Daftar pesan dibaca dari ref "latest value" sehingga callback tidak pernah berubah
  // identitasnya saat pesan baru masuk. Baris Virtuoso hanya re-render bila data itemnya
  // berubah (computeItemKey + memo(MessageItem)).
  const messagesRef = useRef<Message[]>([]);
  messagesRef.current = messages; // Latest-value ref (synchronous — mencegah bubble-shape flicker 1 frame)

  const itemContent = useCallback((index: number, message: Message) => {
      // Cek pesan sebelum dan sesudahnya untuk menentukan bentuk gelembung chat
      const currentMessages = messagesRef.current;
      const prevMessage = currentMessages[index - 1];
      const nextMessage = currentMessages[index + 1];
      
      const isFirstInSequence = !prevMessage || prevMessage.senderId !== message.senderId;
      const isLastInSequence = !nextMessage || nextMessage.senderId !== message.senderId;
  
      return (
        <div className="px-1 md:px-4 py-0.5" key={message.id}>
          <MessageItem
            message={message}
            isGroup={isGroup}
            participants={participants}
            isHighlighted={message.id === highlightedMessageId}
            onImageClick={handleImageClick}
            isFirstInSequence={isFirstInSequence} // 👈 Props ini wajib ada
            isLastInSequence={isLastInSequence}   // 👈 Props ini wajib ada
            onVisibilityChange={trackMessageVisibility}
          />
        </div>
      );
    }, [isGroup, participants, highlightedMessageId, handleImageClick, trackMessageVisibility]);

  return (
    <AnimatePresence mode="wait">
      <motion.div
        key={id}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="flex flex-col h-full bg-bg-main relative overflow-hidden"
      >
        {(() => {
          if (error) {
            return (
              <div className="flex-1 flex flex-col items-center justify-center text-red-500 font-mono">
                <FiShield size={40} className="mb-4 opacity-50" />
                <p className="uppercase tracking-widest">{t('status.signal_lost')}</p>
                <p className="text-xs mt-2 opacity-70">{error}</p>
              </div>
            );
          }

          if (isLoading || !conversation) {
            return (
              <div className="flex-1 flex flex-col justify-end pb-20">
                <MessageSkeleton />
              </div>
            );
          }

          return (
            <>
              {isSelectionMode ? (
                  <div
                      role="toolbar"
                      aria-label={t('messages.selected_count', { count: selectedMessageIds.length })}
                      className="h-14 sm:h-16 flex items-center justify-between gap-3 px-3 sm:px-4 bg-accent/10 border-b border-text-secondary/10 backdrop-blur-md z-30"
                  >
                      <div className="flex min-w-0 items-center gap-2 sm:gap-4">
                          <button
                              type="button"
                              onClick={clearMessageSelection}
                              aria-label={t('common:actions.cancel_bracket')}
                              className="p-2.5 rounded-full text-text-secondary hover:text-text-primary hover:bg-black/10 dark:hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-colors"
                          >
                              <FiX size={20} />
                          </button>
                          <span className="truncate font-bold text-sm sm:text-lg text-accent tracking-wide">
                              {t('messages.selected_count', { count: selectedMessageIds.length })}
                          </span>
                      </div>
                      <button
                          type="button"
                          onClick={handleBulkDelete}
                          className="flex min-h-10 min-w-10 shrink-0 items-center justify-center gap-2 rounded-full bg-red-500/10 px-2.5 py-2 text-red-500 hover:bg-red-500/20 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 transition-all"
                          title={t('actions.delete_selected')}
                          aria-label={t('actions.delete_selected')}
                      >
                          <FiTrash2 size={18} />
                          <span className="hidden sm:inline text-sm font-semibold">{t('actions.delete_selected')}</span>
                      </button>
                  </div>
              ) : (
                  <ChatHeader 
                    conversation={conversation} 
                    onBack={() => navigate('/chat')} 
                    onInfoToggle={() => setIsGroupInfoOpen(true)} 
                    onMenuClick={onMenuClick} 
                  />
              )}
              
              {messages.length === 0 && messageRequest !== 'PENDING' && messageRequest !== 'DECLINED' && (
                <NewConversationBanner />
              )}
              {messageRequest === 'PENDING' && (
                <MessageRequestBanner
                  onAccept={() => { void handleMessageRequest('accept'); }}
                  onDecline={() => { void handleMessageRequest('decline'); }}
                />
              )}
              {messageRequest === 'DECLINED' && (
                <div className="bg-bg-surface border-y border-text-secondary/20 px-4 py-3 text-text-secondary">
                  <p className="font-mono text-xs uppercase tracking-wider">{t('banners.message_request_declined')}</p>
                </div>
              )}

              {/* Main Display Screen */}
              <div className="flex-1 min-h-0 relative z-0 shadow-neu-pressed dark:shadow-neu-pressed-dark mx-2 md:mx-4 my-2 rounded-2xl bg-bg-main overflow-hidden">
                <div className="h-full px-4 md:px-6 pt-6 pb-2">
                  <Virtuoso
                    ref={virtuosoRef}
                    initialTopMostItemIndex={messages.length - 1}
                    data={messages}
                    startReached={actions.loadPrevious}
                    components={{ Header: () => isFetchingMore ? <ChatSpinner /> : <div className="h-4" /> }}
                    itemContent={itemContent}
                    followOutput="auto"
                    atBottomStateChange={(bottom) => setIsAtBottom(bottom)}
                    increaseViewportBy={200} // 🔥 Optimasi scroll cepat
                    computeItemKey={(index, item) => item.tempId ? `virtuoso-t-${item.tempId}` : `virtuoso-r-${item.id}`} // 🔥 Ini menghilangkan kedip/glitch dari framework list
                  />
                </div>

                {/* Typing Indicator Overlay */}
                <AnimatePresence>
                  {typingUsersInThisConvo.length > 0 && (
                    <motion.div 
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: 10 }}
                      className="absolute bottom-4 left-6 z-20"
                    >
                      <div className="
                        px-4 py-2 rounded-full
                        bg-bg-surface/80 backdrop-blur-md border border-text-secondary/10
                        shadow-neumorphic-convex
                        flex items-center gap-3
                      ">
                        <div className="flex gap-1">
                          <span className="w-1.5 h-1.5 bg-accent rounded-full animate-bounce [animation-delay:-0.3s]"></span>
                          <span className="w-1.5 h-1.5 bg-accent rounded-full animate-bounce [animation-delay:-0.15s]"></span>
                          <span className="w-1.5 h-1.5 bg-accent rounded-full animate-bounce"></span>
                        </div>
                        <span className="text-2xs font-bold uppercase tracking-wider text-text-secondary">{t('header.typing')}</span>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
                
                {/* Scroll to Bottom Button */}
                <AnimatePresence>
                  {!isAtBottom && (
                    <motion.button
                      initial={{ opacity: 0, scale: 0.8 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.8 }}
                      onClick={scrollToBottom}
                      className="absolute bottom-4 right-6 z-20 p-3 rounded-full bg-bg-surface/80 backdrop-blur-md border border-text-secondary/10 shadow-neumorphic-convex text-text-primary hover:text-accent transition-colors"
                      aria-label={t('chat:burner.scroll_to_bottom')}
                    >
                      <FiChevronDown size={20} />
                    </motion.button>
                  )}
                </AnimatePresence>
              </div>

              {conversation.keyRotationPending && <KeyRotationBanner />}
              {identityAlert && (
                <IdentityChangeBanner peerId={gatePeerUserId} source={identityAlert.source} />
              )}
              {ktUnavailable && !identityAlert && <KtUnavailableBanner />}
              
              {messageRequest !== 'PENDING' && messageRequest !== 'DECLINED' && (
                <MessageInput
                  onSend={handleSendMessage}
                  onTyping={handleTyping}
                  onVoiceSend={handleVoiceSend}
                  conversation={conversation}
                />
              )}

              {/* ✅ SUSPENSE: Jaring pengaman saat Lightbox atau Info Grup dipanggil */}
              <Suspense fallback={null}>
                {lightboxMessage && <Lightbox message={lightboxMessage} onClose={() => setLightboxMessage(null)} />}
                {isGroupInfoOpen && <GroupInfoPanel conversationId={asConversationId(id)} onClose={() => setIsGroupInfoOpen(false)} />}
              </Suspense>
            </>
          );
        })()}
      </motion.div>
    </AnimatePresence>
  );
}
