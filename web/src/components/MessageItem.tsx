import { memo, useEffect, useRef, useState } from "react";
import type { Message, Conversation, Participant, MessageStatus } from "@store/conversation";
import { useAuthStore } from "@store/auth";
import { useMessageInputStore } from "@store/messageInput";
import { transportClient, } from '@lib/transportClient';
import { toAbsoluteUrl } from "@utils/url";
import { useModalStore } from '@store/modal';
import { motion } from 'framer-motion';
import clsx from 'clsx';
import { FiRefreshCw, FiShield, FiCopy, FiTrash2, FiCornerUpLeft, FiClock, FiInfo, FiEdit2, FiCheckSquare, FiCheck, FiPaperclip, FiLock, FiAlertTriangle, FiMoreHorizontal } from 'react-icons/fi';
import { getUserColor } from '@utils/color';
import { FaCheck, FaCheckDouble } from 'react-icons/fa';
import { useMessageStore, deleteMessageOnServer } from '@store/message';
import { useShallow } from 'zustand/react/shallow';
import toast from 'react-hot-toast';
import MessageBubble from "./MessageBubble";
import { useUserProfile } from '@hooks/useUserProfile';
import SwipeableItem from "./SwipeableItem";
import { useContextMenuStore } from "../store/contextMenu";
import DefaultAvatar from '@/components/ui/DefaultAvatar';
import { useTranslation } from "react-i18next";
import { resolvePseudonymToUserId } from '@lib/groupPseudonyms';

const MessageStatusIcon = ({ message, participants, isGroup }: { message: Message; participants: Participant[]; isGroup: boolean }) => {
  const meId = useAuthStore((s) => s.user?.id);
  const retrySendMessage = useMessageInputStore(s => s.retrySendMessage);
  const { t } = useTranslation('chat');
  
  // [T3a] Di grup metadata v2, senderId pesan sendiri = pseudonym — cek kedua
  // bentuknya (grup v1/1:1 tetap userId langsung).
  const mineCheck = (senderId: string | null | undefined) =>
    senderId === meId || (senderId && resolvePseudonymToUserId(message.conversationId, senderId) === meId);
  
  if (!mineCheck(message.senderId)) return null;
  
  if (message.status === 'FAILED' || message.error) {
    return (
      <button type="button" onClick={() => retrySendMessage(message)} aria-label={t('messages.failed_retry')}>
        <FiRefreshCw className="text-red-500 cursor-pointer" size={14} />
      </button>
    );
  }

  if (message.status === 'SENDING' || message.optimistic) {
     return <FiClock size={14} className="text-text-secondary opacity-70" />;
  }

  const otherParticipants = participants.filter((p: Participant) => p.id !== meId) || [];
  if (otherParticipants.length === 0) return <FaCheck size={14} className="text-text-secondary" />;
  
  const statuses = message.statuses || [];
  // [T3a] Status pembaca grup v2 tersimpan dengan pseudonym — samakan dengan
  // participant via peta metadata (resolvePseudonymToUserId).
  // [docs/28 Tier 1.1 — D2] Di 1:1, server tidak lagi menyimpan identitas
  // pembaca (tag opaque per-percakapan) — pembacanya pasti satu-satunya peer,
  // jadi cukup cocokkan status-nya (tanpa mencoba menyamakan id).
  const statusMatches = (p: Participant, st: 'READ' | 'DELIVERED') =>
    isGroup
      ? statuses.some((s: MessageStatus) =>
          (s.userId === p.id || resolvePseudonymToUserId(message.conversationId, s.userId) === p.id) && s.status === st
        )
      : statuses.some((s: MessageStatus) => s.status === st);
  const isReadAll = otherParticipants.every((p: Participant) => statusMatches(p, 'READ'));
  if (isReadAll) return <FaCheckDouble size={14} className="text-blue-500" />;
  
  const isDeliveredAll = otherParticipants.every((p: Participant) => statusMatches(p, 'DELIVERED'));
  if (isDeliveredAll) return <FaCheckDouble size={14} className="text-text-secondary" />;
  
  return <FaCheck size={14} className="text-text-secondary" />;
};

const ReactionsDisplay = ({ reactions }: { reactions: Message['reactions'] }) => {
  if (!reactions || reactions.length === 0) return null;
  const grouped = reactions.reduce((acc, r: { emoji: string; }) => {
    acc[r.emoji] = (acc[r.emoji] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);
  return (
    <div className="flex gap-1 mt-1.5">
      {Object.entries(grouped).map(([emoji, count]) => (
        <span key={emoji} className="px-2 py-0.5 rounded-full bg-bg-surface/80 text-text-primary text-xs cursor-default">
          {emoji} {count > 1 ? count : ''}
        </span>
      ))}
    </div>
  );
};

interface MessageItemProps {
  message: Message;
  isGroup: boolean;
  participants: Participant[];
  isHighlighted?: boolean;
  onImageClick: (message: Message) => void;
  isFirstInSequence: boolean;
  isLastInSequence: boolean;
  onVisibilityChange?: (messageId: string, visible: boolean) => void;
}

const MessageItem = ({ message, isGroup, participants, isHighlighted, onImageClick, isFirstInSequence, isLastInSequence, onVisibilityChange }: MessageItemProps) => {
  const { t } = useTranslation(['chat', 'common']);
  const meId = useAuthStore((s) => s.user?.id);
  const setReplyingTo = useMessageInputStore(state => state.setReplyingTo);
  const setEditingMessage = useMessageInputStore(state => state.setEditingMessage);
  const showConfirm = useModalStore(state => state.showConfirm);
  const { selectedMessageIds, toggleMessageSelection, removeMessage, addOptimisticMessage, sendReaction, removeLocalReaction } = useMessageStore(useShallow(s => ({
      selectedMessageIds: s.selectedMessageIds,
      toggleMessageSelection: s.toggleMessageSelection,
      removeMessage: s.removeMessage,
      addOptimisticMessage: s.addOptimisticMessage,
      sendReaction: s.sendReaction,
      removeLocalReaction: s.removeLocalReaction
  })));
  const user = useAuthStore(useShallow((s) => s.user));

  const isSelectionMode = selectedMessageIds.length > 0;
  const isSelected = selectedMessageIds.includes(message.id);

  const profile = useUserProfile(message.sender as { id: string; encryptedProfile?: string | null });
  // [T3a] Di grup metadata v2 senderId pesan sendiri = pseudonym (bukan meId) —
  // cek keduanya (resolvePseudonymToUserId sinkron, baca peta metadata lokal).
  const mineCheck = (senderId: string | null | undefined) =>
    senderId === meId || (!!senderId && !!meId && resolvePseudonymToUserId(message.conversationId, senderId) === meId);
  const mine = mineCheck(message.senderId);
  const ref = useRef<HTMLDivElement>(null);
  const selectionRef = useRef<HTMLButtonElement>(null);
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  const openMenu = useContextMenuStore(s => s.openMenu);
  const openMenuAt = useContextMenuStore(s => s.openMenuAt);

  // Saat selection dimulai dari menu, pindahkan fokus ke checkbox pesan ini.
  const wasSelectedRef = useRef(isSelected);
  useEffect(() => {
    if (isSelectionMode && isSelected && !wasSelectedRef.current) {
      selectionRef.current?.focus();
    }
    wasSelectedRef.current = isSelected;
  }, [isSelectionMode, isSelected]);

  useEffect(() => {
    if (!ref.current || mine) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        onVisibilityChange?.(message.id, true);
        // [T3a] Pembaca grup v2 dikenali via pseudonym (bukan userId akun).
        Promise.all([
          import('@utils/crypto').then(({ getMyPseudonym }) => getMyPseudonym(message.conversationId)),
          // [26.10.5] Ephemeral receipts: jitter acak 0-45s untuk grup Maximum
          // (scheduleEphemeralReceipt mengirim langsung bila delay = 0 atau
          // percakapan tidak ephemeral — caller tak perlu tahu bedanya).
          import('@lib/groupPseudonyms').then(({ isEphemeralReceipts, scheduleEphemeralReceipt, RECEIPT_JITTER_MAX_MS }) => ({
            isEphemeral: isEphemeralReceipts(message.conversationId),
            jitter: scheduleEphemeralReceipt,
            maxJitter: RECEIPT_JITTER_MAX_MS,
          })),
        ]).then(([readerPseudonym, receiptCfg]) => {
          // [docs/28 Tier 1.1 — D2] 1:1: receipt saya tersimpan sebagai tag
          // opaque (bukan userId), dan pembacanya hanya bisa saya — jadi status
          // READ apa pun di sini adalah milik saya.
          const isMyRead = (s: MessageStatus) =>
            s.status === 'READ' &&
            (!isGroup || s.userId === meId || (!!meId && resolvePseudonymToUserId(message.conversationId, s.userId) === meId));
          const alreadyRead = message.statuses?.some(isMyRead);
          if (!alreadyRead) {
            const sendRead = () => transportClient.sendEvent('message:mark_as_read', { messageId: message.id, conversationId: message.conversationId, targetRecipient: message.senderId, readerPseudonym });
            if (receiptCfg.isEphemeral) receiptCfg.jitter(message.conversationId, receiptCfg.maxJitter, sendRead);
            else sendRead();
          }
        });
        observer.disconnect();
      }
    }, { threshold: 0.8 });
    observer.observe(ref.current);
    return () => {
      onVisibilityChange?.(message.id, false);
      observer.disconnect();
    };
  }, [message.id, message.conversationId, mine, meId, message.statuses, onVisibilityChange]);

  if (message.type === 'SYSTEM' || message.content?.startsWith('You sent') || message.content?.startsWith('Secure session') || message.content?.startsWith('System')) {
    const getSystemIcon = (text: string) => {
      const lowerText = text.toLowerCase();
      if (lowerText.includes('encrypt') || lowerText.includes('decrypt') || lowerText.includes('key')) return <FiLock size={12} className="text-emerald-500" />;
      if (lowerText.includes('file') || lowerText.includes('attachment')) return <FiPaperclip size={12} className="text-blue-400" />;
      if (lowerText.includes('restart') || lowerText.includes('sync')) return <FiRefreshCw size={12} className="text-blue-500" />;
      if (lowerText.includes('error') || lowerText.includes('failed')) return <FiAlertTriangle size={12} className="text-red-500" />;
      return <FiInfo size={12} className="text-text-secondary" />;
    };

    const isError = message.content?.includes('Error') || message.content?.includes('Unreadable') || message.content?.includes('Key out of sync');
    const isDesyncError = message.content?.includes('Key out of sync');

    return (
      <div className="flex justify-center my-4 w-full">
        <div className="flex flex-col items-center gap-2">
          <div className={clsx(
            "flex items-center gap-2 px-4 py-2 rounded-full text-xs font-medium shadow-neu-pressed-dark border border-text-secondary/10",
            isError 
              ? "bg-red-500/10 text-red-500" 
              : "bg-black/20 text-text-secondary"
          )}>
            {getSystemIcon(message.content || '')}
            <span>{message.content}</span>
          </div>
          
          {isDesyncError && (
              <button 
                  onClick={() => useMessageStore.getState().repairSecureSession(message.conversationId, isGroup)}
                  className="text-2xs text-blue-500 hover:text-blue-400 font-bold bg-blue-500/10 hover:bg-blue-500/20 px-3 py-1.5 rounded-lg transition-colors uppercase tracking-wide"
              >
                  {t('chat:messages.repair_session')}
              </button>
          )}
        </div>
      </div>
    );
  }

  const handleDelete = () => {
    showConfirm(
      t('chat:actions.delete_message_title'),
      t('chat:actions.delete_message_desc'),
      () => {
      // 1. Hapus dari UI dan Local Vault secara instan
      removeMessage(message.conversationId, message.id);

      // Metadata lampiran: URL objek + token kepemilikan dari presign.
      let r2Key: string | undefined;
      let targetUrl = message.fileUrl;
      try {
          if (message.content && message.content.startsWith('{')) {
              const metadata = JSON.parse(message.content) as { url?: string; keyToken?: string };
              if (metadata.url) targetUrl = metadata.url;
          }
      } catch (_e) {}
      if (targetUrl && !targetUrl.startsWith('blob:')) {
          try {
              r2Key = new URL(targetUrl).pathname.substring(1) || undefined;
          } catch (e) {
              console.error("Failed to parse file URL for deletion:", e);
          }
      }

      // Hanya kirim instruksi hapus ke server dan lawan bicara JIKA ini pesan milik kita
      if (mine) {
          // 2. E2EE TOMBSTONE: Selalu enqueue agar terkirim saat online kembali
          const unsendPayload = { type: "UNSEND", targetMessageId: message.id };
          useMessageStore.getState().sendMessage(message.conversationId, {
              content: JSON.stringify(unsendPayload),
              isSilent: true
          });

          // 3. Beritahu Server untuk memusnahkan baris + blob (online).
          // [AUDIT media purge] Rute `/api/uploads/file` tidak ada; jalur yang
          // benar adalah `DELETE /api/messages/:id` dengan token kepemilikan
          // objek (pola yang sama dengan hapus multi-pesan di store).
          if (transportClient?.connected) {
              const targetRecipients = participants?.filter(p => p.id !== meId)?.map(p => p.id) || [];
              transportClient.sendEvent("message:unsend", {
                  messageId: message.id,
                  conversationId: message.conversationId,
                  targetRecipients,
                  deleteSecret: message.deleteSecret,
                  r2Key,
              });
          }

          // [AUDIT media purge] Satu helper dengan hapus massal di store, supaya
          // protokol r2Key/r2KeyToken/X-Delete-Token tidak disalin dua kali.
          deleteMessageOnServer(message, { attachmentOnly: true }).catch(() => {});
      }
    });
  };

  const toggleSelection = () => {
    const wasSelected = isSelected;
    toggleMessageSelection(message.id);
    // Kalau ini pilihan terakhir yang dilepas, pulihkan fokus ke pemicu menu
    // setelah checkbox (yang ikut unmount) hilang dari DOM.
    if (wasSelected && selectedMessageIds.length === 1) {
      setTimeout(() => actionsButtonRef.current?.focus(), 0);
    }
  };

  const handleClick = (e: React.MouseEvent) => {
    if (isSelectionMode) {
        e.preventDefault();
        e.stopPropagation();
        toggleSelection();
    }
  };

  if (message.isDeletedLocal || message.deletedAt || message.content === "[This message was deleted]") {
    return (
      // `data-testid` dipakai E2E: teks tombstone berbeda per bahasa, jadi
      // assertion berbasis teks akan lolos/gagal karena locale, bukan karena bug.
      <div ref={ref} data-testid="message-tombstone" className={`flex items-center p-2 ${mine ? 'justify-end' : 'justify-start'}`}>
        <div className="flex items-center gap-2 text-xs italic text-text-secondary bg-bg-surface px-3 py-1.5 rounded-xl border border-text-secondary/10 shadow-sm">
           <FiTrash2 size={12} />
           <span>{t('chat:messages.message_deleted')}</span>
        </div>
      </div>
    );
  }

  const reactToMessage = async (emoji: string) => {
    if (!user) return;
    const userReaction = message.reactions?.find(r => r.userId === user.id);
    
    // SKENARIO 1: Pengguna mengklik emoji yang sama (HAPUS REAKSI)
    if (userReaction?.emoji === emoji) {
      removeLocalReaction(message.conversationId, message.id, userReaction.id);
      
      // E2EE Tombstone: Kirim sinyal hapus reaksi ke lawan bicara
      const removeReactPayload = { type: "reaction_remove", targetMessageId: message.id, emoji: emoji };
      useMessageStore.getState().sendMessage(message.conversationId, {
          content: JSON.stringify(removeReactPayload),
          isSilent: true
      });
      return;
    }

    // SKENARIO 2: Pengguna mengganti emoji (HAPUS YANG LAMA DULU)
    if (userReaction) {
        removeLocalReaction(message.conversationId, message.id, userReaction.id);
        const removeReactPayload = { type: "reaction_remove", targetMessageId: message.id, emoji: userReaction.emoji };
        useMessageStore.getState().sendMessage(message.conversationId, {
            content: JSON.stringify(removeReactPayload),
            isSilent: true
        });
    }

    // SKENARIO 3: Kirim Reaksi Baru
    try {
        await sendReaction(message.conversationId, message.id, emoji);
    } catch (e) {
        console.error("Failed to send reaction:", e);
    }
  };

  const buildMessageMenu = () => {
    // BLACK OPS: Temporarily store this specific message's reaction handler globally
    // so the expanded EmojiPicker in ContextMenu can access it.
    (window as { currentReactionHandler?: (emoji: string) => void }).currentReactionHandler = reactToMessage;

    // Limit edit window to 5 minutes (300,000 ms)
    // [docs/28 Tier 2 — B2] pakai waktu presisi (sentAt) bila ada.
    const isWithinEditWindow = (Date.now() - new Date(message.sentAt ?? message.createdAt).getTime()) < 5 * 60 * 1000;

    const isEditable = mine &&
                       !message.optimistic &&
                       !message.fileUrl &&
                       message.type !== 'SYSTEM' &&
                       !message.content?.startsWith('{') &&
                       !message.content?.startsWith('[') &&
                       isWithinEditWindow;

    // Clipboard bisa ditolak (izin browser, dokumen tidak fokus, konteks tidak
    // aman). Tanpa catch, promise-nya jadi unhandled rejection dan user tidak
    // tahu salinan gagal — dan tombolnya tidak boleh dinonaktifkan.
    const copyToClipboard = (text: string) => {
      navigator.clipboard.writeText(text).catch(() => {
        toast.error(t('common:actions.copy_failed'));
      });
    };

    const options = [
      { label: t('chat:actions.reply'), icon: <FiCornerUpLeft />, onClick: () => setReplyingTo(message) },
      { label: t('chat:actions.select'), icon: <FiCheckSquare />, onClick: toggleSelection },
      ...(isEditable ? [{ label: t('chat:actions.edit'), icon: <FiEdit2 />, onClick: () => setEditingMessage(message) }] : []),
      { label: t('chat:actions.copy_text'), icon: <FiCopy />, onClick: () => copyToClipboard(message.content || '') },
      { label: t('chat:actions.security_info'), icon: <FiShield />, onClick: () => toast(t('chat:messages.security_info')) },
      { label: t('chat:actions.copy_id'), icon: <FiInfo />, onClick: () => copyToClipboard(message.id) },
      ...(mine && !message.optimistic ? [{ label: t('chat:actions.delete'), icon: <FiTrash2 />, destructive: true, onClick: handleDelete }] : [])
    ];

    const reactions = [
      { emoji: '👍', onClick: () => reactToMessage('👍') },
      { emoji: '❤️', onClick: () => reactToMessage('❤️') },
      { emoji: '😂', onClick: () => reactToMessage('😂') },
      { emoji: '😮', onClick: () => reactToMessage('😮') },
      { emoji: '😢', onClick: () => reactToMessage('😢') },
    ];

    return { options, reactions };
  };

  const handleContextMenu = (e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
    if (isSelectionMode) return;
    const { options, reactions } = buildMessageMenu();
    openMenu(e, options, reactions);
  };

  const handleActionsClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (isSelectionMode) return;
    const { options, reactions } = buildMessageMenu();
    const rect = e.currentTarget.getBoundingClientRect();
    openMenuAt(rect.left, rect.bottom + 8, options, reactions);
  };

  return (
    <motion.div ref={ref} id={`msg-${message.id}`} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease: 'easeOut' }} className={clsx('group flex flex-col', isFirstInSequence ? 'mt-3' : 'mt-1', mine ? 'items-end' : 'items-start', isHighlighted && 'bg-accent/10 rounded-lg p-1 -mx-1')}>
      <SwipeableItem 
        leftAction={{ icon: <FiCornerUpLeft size={20} />, color: 'bg-blue-500/80', onAction: () => setReplyingTo(message) }}
        rightAction={{ icon: <FiInfo size={20} />, color: 'bg-bg-surface/80', onAction: () => toast(t('chat:messages.message_id_toast', { id: message.id })) }}
      >
        <div onContextMenu={handleContextMenu} onClick={handleClick} className={`flex items-end gap-2 w-full select-none ${mine ? 'flex-row-reverse justify-start' : 'flex-row justify-start'}`}>
          {isSelectionMode && (
              <div className="flex items-center justify-center px-2 z-10 transition-all">
                <button
                  ref={selectionRef}
                  type="button"
                  role="checkbox"
                  aria-checked={isSelected}
                  aria-label={`${t('chat:actions.select')}${profile.name ? ` — ${profile.name}` : ''}`}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleSelection();
                  }}
                  className={clsx(
                    "w-5 h-5 rounded-full border-2 flex items-center justify-center transition-colors shadow-sm focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg-main",
                    isSelected ? "bg-accent border-accent" : "border-text-secondary/50 bg-black/20"
                  )}
                >
                  {isSelected && <FiCheck size={14} className="text-white" />}
                </button>
              </div>
          )}
          {!mine && (
            <div className="w-8 flex-shrink-0 mb-1 self-end">
              {isLastInSequence && (
                profile.avatarUrl ? (
                  <img width="32" height="32" loading="lazy" decoding="async"
                    src={toAbsoluteUrl(profile.avatarUrl)} 
                    alt={t('common:defaults.avatar', 'Avatar')} 
                    className="w-8 h-8 rounded-full bg-secondary object-cover shadow-sm cursor-pointer hover:scale-105 transition-transform pointer-events-auto" 
                  />
                ) : (
                  <DefaultAvatar name={profile.name || t('common:defaults.user')} id={message.senderId} className="w-8 h-8 bg-secondary shadow-sm cursor-pointer hover:scale-105 transition-transform pointer-events-auto" />
                )
              )}
            </div>
          )}
          
          <div className={clsx("flex flex-col max-w-[85%] sm:max-w-[70%]", mine ? "items-end" : "items-start")}>
            {!mine && isGroup && profile.name && isFirstInSequence && (
              <p className="text-2xs font-bold mb-1 ml-1 user-color-name cursor-pointer hover:underline uppercase tracking-wide pointer-events-auto" style={{ '--user-color': getUserColor(message.senderId) } as React.CSSProperties}>
                {profile.name || t('common:defaults.user')}
              </p>
            )}
            
            <div className="pointer-events-auto w-full flex items-end gap-1 relative">
              <MessageBubble 
                message={message} 
                isOwn={mine} 
                onImageClick={onImageClick}
                isLastInSequence={isLastInSequence}
              />
              <div className="flex-shrink-0 mb-1">
                  <MessageStatusIcon message={message} participants={participants} isGroup={isGroup} />
              </div>
              {!isSelectionMode && (
                <button
                  ref={actionsButtonRef}
                  type="button"
                  onClick={handleActionsClick}
                  aria-label={t('common:actions.more_actions', 'More actions')}
                  aria-haspopup="menu"
                  title={t('common:actions.more_actions', 'More actions')}
                  className={clsx(
                    'z-10 grid h-7 w-7 flex-shrink-0 place-items-center rounded-full mb-1 md:absolute md:bottom-0 md:mb-0',
                    'bg-bg-surface/90 text-text-secondary shadow-sm ring-1 ring-border/60 backdrop-blur-sm',
                    'transition-[opacity,color,background-color,box-shadow] duration-150',
                    'hover:text-accent hover:bg-bg-surface focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent',
                    'opacity-80 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100',
                    mine ? 'md:-left-8' : 'md:-right-8'
                  )}
                >
                  <FiMoreHorizontal size={16} />
                </button>
              )}
            </div>
            
            <ReactionsDisplay reactions={message.reactions} />
          </div>
        </div>
      </SwipeableItem>
    </motion.div>
  );
};

export default memo(MessageItem);
