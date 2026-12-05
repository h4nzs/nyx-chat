import { createWithEqualityFn } from 'zustand/traditional';
import { api } from '@lib/api';
import { generateStoryKey, encryptStoryPayload, decryptStoryPayload } from '@lib/storyCrypto';
import { getStoryKey, saveStoryKey } from '@lib/shadowVaultDb';
import { useConversationStore } from './conversation';
import { useMessageStore } from './message';
import { encryptFile } from '@utils/crypto';
import { prepareMediaForUpload } from '@lib/mediaUpload';
import toast from 'react-hot-toast';
import { useAuthStore } from './auth';
import type { StoryId, UserId, ConversationId } from '@nyx/shared';import { asStoryId, asUserId, asConversationId, getParticipantUserId } from '@nyx/shared';
import type { Story, Participant } from '@nyx/shared';
import i18n from '../i18n';
// [2026-10-27] Posting story bisa ditolak 4xx (`STORY_BLOCKED`, `RATE_LIMITED`).
import { apiErrorTranslator, formatApiOrLocalError } from '@lib/apiErrorText';

type StoryState = {
  stories: Record<string, Story[]>;
  lastFetched: Record<string, number>;
  isLoading: boolean;
  fetchActiveStories: (userId: UserId) => Promise<void>;
  postStory: (file: File | null, text: string, privacy: 'ALL' | 'EXCLUDE' | 'ONLY', selectedUserIds: UserId[]) => Promise<void>;
};

export const useStoryStore = createWithEqualityFn<StoryState>((set, get) => ({
  stories: {},
  lastFetched: {},
  isLoading: false,

  fetchActiveStories: async (userId) => {
    const now = Date.now();
    const lastTime = get().lastFetched[userId] || 0;
    
    // Jangan fetch ulang jika usianya kurang dari 60 detik (60000 ms)
    if (now - lastTime < 60000) {
        return; 
    }

    // WAJIB: Set state fetched segera sebelum eksekusi pemanggilan API
    // untuk mencegah race condition dari komponen lain yang merender secara paralel
    set((state) => ({ 
        lastFetched: { ...state.lastFetched, [userId]: now },
        isLoading: true 
    }));
    
    try {
      const rawStories = await api<Story[]>(`/api/stories/user/${userId}`);
      const me = useAuthStore.getState().user;

      // ZERO-KNOWLEDGE PRIVACY FILTER:
      // Backend returns ALL stories (it's zero-knowledge, so it doesn't know who was excluded).
      // We must filter client-side: only keep stories we have decryption keys for.
      const validStories: Story[] = [];

      for (const story of rawStories) {
        // Always allow our own stories
        if (story.senderId === me?.id) {
          validStories.push(story);
          continue;
        }

        // For other users' stories, ONLY keep them if we actually received the key
        // (i.e., we were NOT excluded from viewing this story)
        const key = await getStoryKey(story.id);
        if (key) {
          validStories.push(story);
        }
      }

      // Now decrypt the filtered stories
      const decryptedStories = await Promise.all(validStories.map(async (story) => {
        try {
          const base64Key = await getStoryKey(story.id);
          if (base64Key) {
            const decryptedData = await decryptStoryPayload(story.encryptedPayload, base64Key);
            return { ...story, decryptedData: decryptedData as Record<string, unknown> };
          }
        } catch (err) {
          console.error(`Failed to decrypt story ${story.id}`, err);
        }
        return story;
      }));

      set((state) => ({
        stories: {
          ...state.stories,
          [userId]: decryptedStories
        },
      }));
    } catch (e) {
      console.error('Failed to fetch stories', e);
    } finally {
      set({ isLoading: false });
    }
  },

  postStory: async (file, text, privacy, selectedUserIds) => {
    const toastId = toast.loading(i18n.t('common:posting_story', 'Posting story...'));
    try {
      const storyKey = await generateStoryKey();
      
      let mediaUrl: string | undefined = undefined;
      let mediaObjectKey: string | undefined = undefined;
      let mimeType: string | undefined = undefined;
      let fileKey: string | undefined = undefined;

      if (file) {
        toast.loading(i18n.t('common:story_processing_media', 'Processing media...'), { id: toastId });
        // [PRIVACY 2026-12-01] Jalur story memakai sanitizer yang sama; gambar
        // selalu di-re-encode, video diberi peringatan metadata.
        const prepared = await prepareMediaForUpload(file, { profile: 'story' });
        const fileToProcess = prepared.file;
        if (prepared.warning) {
          toast.error(i18n.t(
            prepared.warning === 'video' ? 'chat:metadata_notice.video' : 'chat:metadata_notice.document',
          ), { duration: 7000 });
        }

        const { encryptedBlob, key: rawFileKey } = await encryptFile(fileToProcess);
        fileKey = rawFileKey;
        mimeType = fileToProcess.type || file.type;

        const presignedRes = await api<{ uploadUrl: string, publicUrl: string, key: string }>('/api/uploads/presigned', {
            method: 'POST',
            body: JSON.stringify({
                fileType: 'application/octet-stream',
                folder: 'stories',
                fileSize: encryptedBlob.size,
                fileRetention: 86400 // 24 hours
            })
        });

        await fetch(presignedRes.uploadUrl, { method: 'PUT', body: encryptedBlob, headers: { 'Content-Type': 'application/octet-stream' } });
        mediaUrl = presignedRes.publicUrl;
        // [AUDIT media purge] Server menyimpan key objek agar hapus/expiry story
        // bisa menghapus blob R2 (bukan hanya baris DB).
        mediaObjectKey = presignedRes.key;
      }

      toast.loading(i18n.t('common:story_encrypting', 'Encrypting...'), { id: toastId });
      const payload = { text, mediaUrl, mimeType, fileKey };
      const encryptedPayload = await encryptStoryPayload(payload, storyKey);

      const response = await api<Story>('/api/stories', {
        method: 'POST',
        body: JSON.stringify({ encryptedPayload, mediaObjectKey })
      });

      // Save our own key so we can view our own stories
      await saveStoryKey(response.id, storyKey);
      
      // FAN-OUT TARGETING LOGIC
      const me = useAuthStore.getState().user;
      const conversations = useConversationStore.getState().conversations;
      
      // Map actual userId to conversationId for O(1) lookups
      const userToConvMap = new Map<UserId, ConversationId>(); 
      
      // [P2 NORMALISASI] getParticipantUserId menggantikan rantai cast manual
      // (satu semantik || dengan sisa codebase).
      conversations.forEach(c => {
        if (!c.isGroup && c.participants) {
          const otherParticipant = c.participants.find((p: Participant) => getParticipantUserId(p) !== me?.id);
          
          if (otherParticipant) {
            const actualUserId = getParticipantUserId(otherParticipant);
            if (actualUserId) {
              userToConvMap.set(asUserId(String(actualUserId)), c.id);
            }
          }
        }
      });

      // [P3 CONTACT STORE 2026-10-05] Hormati blocklist: user yang diblokir
      // TIDAK PERNAH jadi target fan-out — dulu mode 'ALL' masih mengirim
      // STORY_KEY ke peer yang diblokir (audit temuan #6).
      const blockedSet = new Set(useAuthStore.getState().blockedUserIds);
      const allContacts = Array.from(userToConvMap.keys()).filter(id => !blockedSet.has(String(id)));
      let targets: UserId[] = [];
      
      if (privacy === 'ALL') {
        targets = allContacts;
      } else if (privacy === 'EXCLUDE') {
        // Exclude the user IDs checked in the UI
        targets = allContacts.filter(id => !selectedUserIds.includes(id));
      } else if (privacy === 'ONLY') {
        // Only include the user IDs checked in the UI
        targets = selectedUserIds.filter(id => userToConvMap.has(id) && !blockedSet.has(String(id)));
      }

      // SEND SILENT KEYS
      const messageStore = useMessageStore.getState();
      toast.loading(i18n.t('common:story_distributing_keys', 'Distributing keys securely...'), { id: toastId });
      
      // [P3 2026-10-05] Retry kecil per-target + laporan kegagalan: STORY_KEY
      // yang hilang = penerima tak bisa melihat story 24 jam (tidak ada jalur
      // re-request). Dulu fire-and-forget (console.error saja).
      const failedTargets: UserId[] = [];
      for (const targetId of targets) {
        const convId = userToConvMap.get(targetId);
        if (!convId) continue;
        let delivered = false;
        for (let attempt = 0; attempt < 2 && !delivered; attempt++) {
          try {
            await messageStore.sendMessage(convId, {
              type: 'SYSTEM',
              content: `STORY_KEY:${JSON.stringify({ type: 'STORY_KEY', storyId: response.id, key: storyKey })}`,
              isSilent: true
            }, undefined, true);
            delivered = true;
          } catch (e) {
            if (attempt === 0) {
              await new Promise(r => setTimeout(r, 800));
            } else {
              failedTargets.push(targetId);
              console.error(`[Stories] Failed to send story key to user ${targetId}`, e);
            }
          }
        }
      }
      if (failedTargets.length > 0) {
        toast.error(i18n.t('common:story_keys_partial_fail', `${failedTargets.length} penerima gagal menerima story (coba posting ulang bila perlu)`), { id: toastId });
      }

      // Add optimistic story locally
      const currentUser = useAuthStore.getState().user;
      if (!currentUser) return; // Prevent crash if logged out during upload
      
      const myStories = get().stories[currentUser.id] || [];
      set((state) => ({
        stories: {
          ...state.stories,
          [currentUser.id]: [...myStories, { ...response, decryptedData: payload }]
        }
      }));

      toast.success(i18n.t('common:posting_success', 'Story posted!'), { id: toastId });
    } catch (e: unknown) {
      console.error(e);
      if (e instanceof Error && e.name === 'MediaSanitizationError') {
        toast.error(i18n.t('errors:image_sanitization_failed', 'This image could not be cleaned before sending. Try a different image.'), { id: toastId });
        return;
      }
      const msg = formatApiOrLocalError(
        e,
        apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined)),
        i18n.t('errors:api_unknown')
      );
      toast.error(i18n.t('common:posting_error', `Failed to post story: ${msg}`), { id: toastId });
    }
  }
}));
