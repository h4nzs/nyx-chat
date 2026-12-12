// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import type {Participant} from '@nyx/shared';
import { asUserId, asConversationId, asMessageId } from '@nyx/shared';
import { createWithEqualityFn } from "zustand/traditional";
import { api } from "@lib/api";
// [2026-10-27] Upload errors are coded 4xx responses (`SANDBOX_UPLOAD_RESTRICTION`,
// `RATE_LIMITED`). Never show the raw code, and a sandbox limit is more than a toast.
import { apiErrorTranslator, formatApiError } from "@lib/apiErrorText";
import { reportSandboxLimit } from "@lib/sandboxLimitNotice";
import i18n from "../i18n";
import { ensureGroupSession } from "@utils/crypto";
import { generateTempId as generateTempIdSafe } from '@utils/tempId';
import { emitGroupKeyDistribution } from '@lib/transportClient';
import toast from "react-hot-toast";
import { useAuthStore } from "./auth";
import { useMessageStore } from "./message";
import { useConversationStore } from "./conversation";
import type { Message } from "./conversation";
import { prepareMediaForUpload } from "@lib/mediaUpload";
import useDynamicIslandStore, { UploadActivity } from "./dynamicIsland";

export type StagedFile = {
  id: string;
  file: File;
};

type State = {
  replyingTo: Message | null;
  expiresIn: number | null;
  isViewOnce: boolean;
  stagedFiles: StagedFile[];
  isHD: boolean;
  isVoiceAnonymized: boolean;
  editingMessage: Message | null;

  // Actions
  setReplyingTo: (message: Message | null) => void;
  setEditingMessage: (message: Message | null) => void;
  sendEdit: (conversationId: string, messageId: string, newText: string) => Promise<void>;
  setExpiresIn: (seconds: number | null) => void;
  setIsViewOnce: (value: boolean) => void;
  setIsHD: (value: boolean) => void;
  setIsVoiceAnonymized: (value: boolean) => void;
  addStagedFiles: (files: File[]) => void;
  updateStagedFile: (id: string, newFile: File) => void;
  removeStagedFile: (id: string) => void;
  clearStagedFiles: () => void;
  sendMessage: (conversationId: string, data: { content: string }, tempId?: number, isSilent?: boolean) => Promise<void>;
  uploadFile: (conversationId: string, file: File) => Promise<void>;
  handleStopRecording: (conversationId: string, blob: Blob, duration: number) => Promise<void>;
  retrySendMessage: (message: Message) => void;
};

const ensureGroupSessionIfNeeded = async (conversationId: string): Promise<boolean> => {
  const conversation = useConversationStore.getState().conversations.find(c => c.id === conversationId);
  if (!conversation) {
    toast.error(i18n.t('errors:internal_error_active_conversation_not_f', 'Internal error: Active conversation not found.'));
    return false;
  }

  // SPQR 1-1: session handled by doEncryptMessage, no group key distribution needed
  if (!conversation.isGroup) return true;

  // [OPAQUE MAILBOX FIX] Populate participants from cache if empty
  if (!conversation.participants || conversation.participants.length === 0) {
    const { getCachedGroupParticipants } = await import('@lib/keychainDb');
    const cachedUserIds = await getCachedGroupParticipants(conversationId);
    if (cachedUserIds && cachedUserIds.length > 0) {
      const currentUser = useAuthStore.getState().user;
      const reconstructedParticipants = cachedUserIds.map(id => ({
        id: asUserId(id), name: id === currentUser?.id ? currentUser.name || '' : '',
        role: 'MEMBER' as const
      })) as Participant[];
      await useConversationStore.getState().updateConversation(conversationId, { participants: reconstructedParticipants });
    }
  }
  
  // Re-read conversation after potential participant update
  const updatedConversation = useConversationStore.getState().conversations.find(c => c.id === conversationId);
  
  try {
    const distributionKeys = await ensureGroupSession(conversationId, updatedConversation?.participants || conversation.participants);
    if (distributionKeys && distributionKeys.length > 0) {
      await emitGroupKeyDistribution(conversationId, distributionKeys as { userId: string; key: string, targetDeviceId?: string, senderDeviceKey?: string }[]);
    }
  } catch (e: unknown) {
    console.error("Failed to ensure group session.", e);
    toast.error(i18n.t('errors:failed_to_establish_secure_session', { error: e instanceof Error ? e.message : i18n.t('common:errors.unknown') }));
    return false;
  }
  
  return true;
};

// [Temuan #3] Skema packing bit tahan collision antar-tab — lihat utils/tempId.ts.
const generateTempId = () => generateTempIdSafe();

export const useMessageInputStore = createWithEqualityFn<State>((set, get) => ({
  replyingTo: null,
  expiresIn: null,
  isViewOnce: false,
  stagedFiles: [],
  isHD: false,
  isVoiceAnonymized: false,
  editingMessage: null,

  setReplyingTo: (message) => set({ replyingTo: message }),
  setEditingMessage: (message) => set({ editingMessage: message }),
  sendEdit: async (conversationId, messageId, newText) => {
      const payload = { type: 'edit', targetMessageId: messageId, text: newText };
      const tempId = generateTempId();
      await get().sendMessage(conversationId, { content: JSON.stringify(payload) }, tempId, true);
      set({ editingMessage: null });
      useMessageStore.getState().updateMessage(conversationId, messageId, { content: newText, isEdited: true });
  },
  setExpiresIn: (seconds) => set({ expiresIn: seconds }),
  setIsViewOnce: (value) => set({ isViewOnce: value }),
  setIsHD: (value) => set({ isHD: value }),
  setIsVoiceAnonymized: (value) => set({ isVoiceAnonymized: value }),
  addStagedFiles: (files) => set((state) => ({ 
    stagedFiles: [
      ...state.stagedFiles, 
      ...files.map(f => ({ id: Math.random().toString(36).substring(2, 15) + Date.now().toString(36), file: f }))
    ] 
  })),
  updateStagedFile: (id, newFile) => set((state) => ({
    stagedFiles: state.stagedFiles.map(sf => sf.id === id ? { ...sf, file: newFile } : sf)
  })),
  removeStagedFile: (id) => set((state) => ({ stagedFiles: state.stagedFiles.filter(sf => sf.id !== id) })),
  clearStagedFiles: () => set({ stagedFiles: [] }),

  sendMessage: async (conversationId, data, tempId?: number, isSilent = false) => {
    const { sendMessage: coreSendMessage } = useMessageStore.getState();
    const { replyingTo, expiresIn, isViewOnce } = get();

    await coreSendMessage(conversationId, {
      ...data,
      repliedToId: replyingTo?.id,
      repliedTo: replyingTo || undefined,
      expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined,
      isViewOnce,
    }, tempId, isSilent);

    set({ replyingTo: null, isViewOnce: false });
  },
  
  uploadFile: async (conversationId, file) => {
    const { addActivity, updateActivity, removeActivity } = useDynamicIslandStore.getState();
    const activity: Omit<UploadActivity, 'id'> = { type: 'upload', fileName: `Processing ${file.name}...`, progress: 0 };
    const activityId = addActivity(activity);
    const { replyingTo, expiresIn, isViewOnce, isHD } = get();
    
    // FIX 1: Extract functions correctly
    const { addOptimisticMessage, updateMessage, sendMessage: coreSendMessage } = useMessageStore.getState();
    const me = useAuthStore.getState().user;
    const isGuestBurner = !me && conversationId.startsWith('burner_');
    
    if (!me && !isGuestBurner) {
      removeActivity(activityId);
      toast.error(i18n.t('errors:user_not_authenticated', 'User not authenticated.'));
      return;
    }

    if (!isGuestBurner && !await ensureGroupSessionIfNeeded(conversationId)) {
      removeActivity(activityId);
      return;
    }

    const tempId = generateTempId();
    const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;

    // FIX 2: Use underscore for tempId consistency (temp_12345)
    if (!isGuestBurner) {
      const optimisticMessage: Message = {
        id: asMessageId(`temp_${tempId}`),
        tempId,
        conversationId: asConversationId(conversationId),
        senderId: asUserId(me!.id),
        sender: me!,
        createdAt: new Date().toISOString(),
        // [docs/28 Tier 2 — B2] precise send time (the server stores a coarse createdAt).
        sentAt: Date.now(),
        optimistic: true,
        fileUrl: URL.createObjectURL(file), 
        fileName: file.name,
        fileType: file.type,
        fileSize: file.size,
        sessionId: conversationId.startsWith('group_') ? null : conversationId, // Recipient ID for 1:1
        expiresAt,
        repliedTo: replyingTo || undefined,
        isViewOnce,
      };
      addOptimisticMessage(conversationId, optimisticMessage);
    }
    
    set({ replyingTo: null, isViewOnce: false, isHD: false });

    try {
      // [PRIVACY 2026-12-01] Images are ALWAYS re-encoded (EXIF/GPS removed),
      // including small files and HD mode. A failed sanitization fails the
      // upload — there is no silent fallback to the original file.
      updateActivity(activityId, { progress: 10, fileName: `Preparing ${file.name}...` });
      const prepared = await prepareMediaForUpload(file, { isHD });
      const fileToProcess = prepared.file;
      if (prepared.warning) {
        toast.error(i18n.t(
          prepared.warning === 'video' ? 'chat:metadata_notice.video' : 'chat:metadata_notice.document',
        ), { duration: 7000 });
      }

      updateActivity(activityId, { progress: 25, fileName: `Encrypting ${file.name}...` });
      
      const { encryptFileViaWorker } = await import('@utils/crypto');
      // Fix 3: Ensure we are extracting string 'key' if that's what API expects
      const encryptRes = await encryptFileViaWorker(fileToProcess);
      const encryptedBlob = encryptRes.encryptedBlob;
      const rawFileKey = encryptRes.key;

      if (!isGuestBurner) {
          updateMessage(conversationId, `temp_${tempId}`, { fileKey: rawFileKey });
      }
      
      updateActivity(activityId, { progress: 30, fileName: `Uploading ${file.name}...` });
      
      // Save encrypted blob to OPFS cache so the sender doesn't have to download it later
      import('@lib/opfsStorage').then(m => m.saveEncryptedToOPFS(rawFileKey, encryptedBlob));
      
      const fileRetention = expiresIn ? expiresIn : (isViewOnce ? 1209600 : 0);
      const endpoint = conversationId.startsWith('burner_') ? '/api/uploads/burner-presigned' : '/api/uploads/presigned';

      const presignedRes = await api<{ uploadUrl: string, publicUrl: string, key: string, keyToken?: string }>(endpoint, {
          method: 'POST',
          body: JSON.stringify({
              fileType: 'application/octet-stream',
              folder: 'attachments',
              fileSize: encryptedBlob.size,
              fileRetention,
              // Burner conversations carry the room id as conversationId; the
              // preset endpoint only signs uploads for a live room.
              ...(conversationId.startsWith('burner_') ? { roomId: conversationId } : {})
          })
      });

      await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('PUT', presignedRes.uploadUrl, true);
          xhr.setRequestHeader('Content-Type', 'application/octet-stream');
          
          xhr.upload.onprogress = (e) => {
              if (e.lengthComputable) {
                  const percentComplete = (e.loaded / e.total) * 60;
                  updateActivity(activityId, { progress: 30 + percentComplete });
              }
          };
          
          xhr.onload = () => xhr.status === 200 ? resolve() : reject(new Error('Upload failed'));
          xhr.onerror = () => reject(new Error('Network error'));
          xhr.send(encryptedBlob);
      });

      updateActivity(activityId, { progress: 95, fileName: 'Finalizing...' });

      const metadata = {
          type: 'file',
          url: presignedRes.publicUrl,
          key: rawFileKey, 
          // [docs/43 T2] proof of object ownership for server-side file deletion.
          keyToken: presignedRes.keyToken,
          name: file.name,
          size: file.size,
          mimeType: file.type,
      };

      if (isGuestBurner) {
        const { useBurnerStore } = await import('./burner');
        await useBurnerStore.getState().sendMessage(JSON.stringify(metadata));
      } else {
        await coreSendMessage(conversationId, {
            content: JSON.stringify(metadata),
            repliedToId: replyingTo?.id || undefined,
            repliedTo: replyingTo || undefined,
            expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined,
            isViewOnce
        }, tempId);
      }
      
      updateActivity(activityId, { progress: 100, fileName: 'Done!' });
      setTimeout(() => removeActivity(activityId), 1000); 

    } catch (error: unknown) {
      console.error("Upload error:", error);
      // `SANDBOX_UPLOAD_RESTRICTION` is an account state, not a broken upload.
      reportSandboxLimit(error);
      const sanitizeFailed = error instanceof Error && error.name === 'MediaSanitizationError';
      const errorMsg = formatApiError(error, apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined)));
      toast.error(sanitizeFailed
        ? i18n.t('errors:image_sanitization_failed', 'This image could not be cleaned before sending. Try a different image.')
        : i18n.t('errors:file_upload_failed', 'File upload failed: {{error}}', { error: errorMsg }));
      removeActivity(activityId);
      // FIX 4: Use consistent temp_ prefix
      if (!isGuestBurner) {
        updateMessage(conversationId, `temp_${tempId}`, { error: true, optimistic: false });
      }
    }
  },

  handleStopRecording: async (conversationId, blob, duration) => {
    const { addActivity, updateActivity, removeActivity } = useDynamicIslandStore.getState();
    const activity: Omit<UploadActivity, 'id'> = { type: 'upload', fileName: 'Processing Voice...', progress: 0 };
    const activityId = addActivity(activity);
    const { replyingTo, expiresIn, isViewOnce } = get();
    
    // FIX 5: Extract functions correctly
    const { addOptimisticMessage, updateMessage, sendMessage: coreSendMessage } = useMessageStore.getState();
    const me = useAuthStore.getState().user;
    const isGuestBurner = !me && conversationId.startsWith('burner_');
    
    if (!me && !isGuestBurner) {
      removeActivity(activityId);
      return;
    }
    
    if (!isGuestBurner && !await ensureGroupSessionIfNeeded(conversationId)) {
      removeActivity(activityId);
      return;
    }

    const tempId = generateTempId();
    const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;

    // FIX 6: Use underscore for tempId consistency (temp_12345)
    if (!isGuestBurner) {
      const optimisticMessage: Message = {
        id: asMessageId(`temp_${tempId}`),
        tempId,
        conversationId: asConversationId(conversationId),
        senderId: asUserId(me!.id),
        sender: me!,
        createdAt: new Date().toISOString(),
        // [docs/28 Tier 2 — B2] precise send time (the server stores a coarse createdAt).
        sentAt: Date.now(),
        optimistic: true,
        fileUrl: URL.createObjectURL(blob),
        fileName: "voice-message.webm",
        fileType: "audio/webm",
        fileSize: blob.size,
        duration,
        sessionId: conversationId.startsWith('group_') ? null : conversationId, // Recipient ID for 1:1
        expiresAt,
        repliedTo: replyingTo || undefined,
        isViewOnce,
      };
      
      addOptimisticMessage(conversationId, optimisticMessage);
    }
    set({ replyingTo: null, isViewOnce: false });

    try {
      updateActivity(activityId, { progress: 20, fileName: 'Encrypting voice...' });
      
      const { encryptFileViaWorker } = await import('@utils/crypto');
      const encryptRes = await encryptFileViaWorker(blob);
      const encryptedBlob = encryptRes.encryptedBlob;
      const rawFileKey = encryptRes.key;

      if (!isGuestBurner) {
          updateMessage(conversationId, `temp_${tempId}`, { fileKey: rawFileKey });
      }

      updateActivity(activityId, { progress: 40, fileName: 'Uploading voice...' });
      
      // Save encrypted blob to OPFS cache so the sender doesn't have to download it later
      import('@lib/opfsStorage').then(m => m.saveEncryptedToOPFS(rawFileKey, encryptedBlob));
      
      const fileRetention = expiresIn ? expiresIn : (isViewOnce ? 1209600 : 0);
      const endpoint = conversationId.startsWith('burner_') ? '/api/uploads/burner-presigned' : '/api/uploads/presigned';

      const presignedRes = await api<{ uploadUrl: string, publicUrl: string, key: string, keyToken?: string }>(endpoint, {
          method: 'POST',
          body: JSON.stringify({
              fileType: "application/octet-stream",
              folder: 'attachments',
              fileSize: encryptedBlob.size,
              fileRetention
          })
      });

      await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('PUT', presignedRes.uploadUrl, true);
          xhr.setRequestHeader('Content-Type', "application/octet-stream");
          xhr.upload.onprogress = (e) => {
              if (e.lengthComputable) {
                  const percentComplete = (e.loaded / e.total) * 50; 
                  updateActivity(activityId, { progress: 40 + percentComplete });
              }
          };
          xhr.onload = () => xhr.status === 200 ? resolve() : reject(new Error('Upload failed'));
          xhr.onerror = () => reject(new Error('Network error'));
          xhr.send(encryptedBlob);
      });

      updateActivity(activityId, { progress: 95, fileName: 'Finalizing...' });

      const metadata = {
          type: 'file',
          url: presignedRes.publicUrl,
          key: rawFileKey,
          // [docs/43 T2] proof of object ownership for server-side file deletion.
          keyToken: presignedRes.keyToken,
          name: "voice-message.webm",
          size: blob.size,
          mimeType: "audio/webm",
          duration
      };

      if (isGuestBurner) {
        const { useBurnerStore } = await import('./burner');
        await useBurnerStore.getState().sendMessage(JSON.stringify(metadata));
      } else {
        await coreSendMessage(conversationId, {
            content: JSON.stringify(metadata),
            repliedToId: replyingTo?.id || undefined,
            repliedTo: replyingTo || undefined,
            expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined,
            isViewOnce
        }, tempId);
      }
      
      updateActivity(activityId, { progress: 100, fileName: 'Sent!' });
      setTimeout(() => removeActivity(activityId), 1000); 

    } catch (error: unknown) {
      reportSandboxLimit(error);
      const errorMsg = formatApiError(error, apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined)));
      toast.error(i18n.t('errors:voice_message_failed', `Voice message failed: ${errorMsg}`, { error: errorMsg }));
      removeActivity(activityId);
      // FIX 7: Use consistent temp_ prefix
      if (!isGuestBurner) {
        updateMessage(conversationId, `temp_${tempId}`, { error: true, optimistic: false });
      }
    }
  },

  retrySendMessage: (message: Message) => {
    const { conversationId, content, fileUrl, repliedTo, tempId } = message;

    useMessageStore.getState().removeMessage(conversationId, message.id);

    if (fileUrl) {
      toast.error(i18n.t('errors:cannot_retry_file_messages_automatically', 'Cannot retry file messages automatically. Please try uploading again.'));
      return;
    }

    if (repliedTo) {
      set({ replyingTo: repliedTo });
    }
    get().sendMessage(conversationId, { content: content || '' }, tempId);
  },
}));