// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import { useCallStore } from '../store/callStore';
import { api } from './api';
import { asUserId, getParticipantUserId } from '@nyx/shared';
import { WebRTCSignalingSchema } from '@nyx/shared';
import i18n from '../i18n';
import { transportClient } from './transportClient';
import { TransportOpCode, BinaryPayload } from '@nyx/shared';
import { callRelayTokenFor, ensureCallRelayTokens, userIdForCallRelayToken } from './callRelayTokens';

let cachedIceServers: RTCIceServer[] | null = null;
let turnCacheExp = 0;

let iceUnavailable = false;
export const isIceUnavailable = (): boolean => iceUnavailable;

const getDynamicIceServers = async (): Promise<RTCIceServer[]> => {
  if (cachedIceServers && Date.now() < turnCacheExp) {
    return cachedIceServers;
  }
  try {
    const res = await api<{ iceServers: RTCIceServer[]; stunOnly?: boolean }>('/api/keys/turn');
    if (res && Array.isArray(res.iceServers) && res.iceServers.length > 0) {
      if (res.stunOnly) {
        console.warn('[WebRTC] Hanya STUN yang tersedia (TURN tidak dikonfigurasi di server) — panggilan mungkin gagal di luar jaringan lokal.');
      }
      cachedIceServers = res.iceServers;
      turnCacheExp = Date.now() + (12 * 60 * 60 * 1000);
      iceUnavailable = false;
      return cachedIceServers;
    }
    throw new Error('TURN_NOT_AVAILABLE');
  } catch (err) {
    iceUnavailable = true;
    console.error('[WebRTC] ICE server tidak tersedia — tanpa TURN hanya kandidat host (LAN) yang bisa dipakai:', err);
    return [];
  }
};

const peerConnections = new Map<string, RTCPeerConnection>();
const candidateQueues = new Map<string, RTCIceCandidateInit[]>();
let localMediaStream: MediaStream | null = null;

export const replaceVideoTrack = async (newVideoTrack: MediaStreamTrack) => {
  peerConnections.forEach(async (pc) => {
      const sender = pc.getSenders().find(s => s.track?.kind === 'video');
      if (sender) {
        await sender.replaceTrack(newVideoTrack);
      }
  });

  if (localMediaStream) {
    localMediaStream.getVideoTracks().forEach(t => {
      t.stop();
      localMediaStream!.removeTrack(t);
    });
    localMediaStream.addTrack(newVideoTrack);
  } else {
    localMediaStream = new MediaStream([newVideoTrack]);
  }
};

export const getNetworkQuality = async (): Promise<'Good' | 'Fair' | 'Poor'> => {
  if (peerConnections.size === 0) return 'Good';
  for (const pc of peerConnections.values()) {
      try {
        const stats = await pc.getStats();
        let rtt = 0;
        stats.forEach(report => {
          if (report.type === 'candidate-pair' && report.state === 'succeeded') {
            rtt = report.currentRoundTripTime || 0;
          }
        });
        if (rtt > 0.5) return 'Poor';
        if (rtt > 0.2) return 'Fair';
      } catch {}
  }
  return 'Good';
};

export const cleanupCall = () => {
  if (localMediaStream) {
    localMediaStream.getTracks().forEach((track) => track.stop());
    localMediaStream = null;
  }
  
  peerConnections.forEach((pc) => {
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.close();
  });
  peerConnections.clear();
  
  useCallStore.getState().endCall();
};

const sendSecureSignal = async (to: string, type: string, payload: object = {}) => {
  const callKey = useCallStore.getState().ephemeralCallKey;
  if (!callKey) {
    console.error(`Cannot send secure signal ${type}: Missing Call Key`);
    return;
  }
  const relayToken = await callRelayTokenFor(to);
  if (!relayToken) {
    console.error(`Cannot send secure signal ${type}: alamat relay tidak tersedia (fail-closed)`);
    return;
  }
  try {
    const { encryptCallSignal } = await import('../utils/crypto');
    const encryptedPayload = await encryptCallSignal(payload, callKey);
    const data = { to: relayToken, type, payload: encryptedPayload };
    const buffer = new TextEncoder().encode(JSON.stringify(data));
    
    if (type === 'ice-candidate') {
      transportClient.sendDatagram(TransportOpCode.WEBRTC_ICE, buffer);
    } else {
      transportClient.sendStream(TransportOpCode.WEBRTC_SIGNAL, buffer);
    }
  } catch (e) {
    console.error(`Failed to encrypt signal ${type}`, e);
  }
};

const createPeerConnection = (targetUserId: string, iceServers: RTCIceServer[]) => {
  const pc = new RTCPeerConnection({ iceServers });
  peerConnections.set(targetUserId, pc);

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      sendSecureSignal(targetUserId, 'ice-candidate', { candidate: event.candidate });
    }
  };

  pc.ontrack = (event) => {
    if (event.streams && event.streams[0]) {
      useCallStore.getState().addRemoteStream(asUserId(targetUserId), event.streams[0]);
    }
  };

  if (localMediaStream) {
      localMediaStream.getTracks().forEach(track => pc.addTrack(track, localMediaStream!));
  }

  return pc;
};

const getMediaStream = async (video: boolean) => {
  try {
    const constraints: MediaStreamConstraints = {
      audio: true,
      video: video ? { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    localMediaStream = stream;
    useCallStore.getState().setLocalStream(stream);
    return stream;
  } catch (error: unknown) {
    console.error('Error accessing media devices.', error);
    import('react-hot-toast').then(m => m.default.error(`Media Error: ${(error instanceof Error ? error.message : 'Unknown error') || 'Permission denied'}`));
    throw error;
  }
};

export const startCall = async (to: string, isVideo: boolean, callerProfile: MinimalProfile) => {
  try {
    const { generateCallKey } = await import('../utils/crypto');
    const callKey = await generateCallKey();
    
    useCallStore.getState().setOutgoingCall(asUserId(to), isVideo, callerProfile, callKey);

    const { useConversationStore } = await import('../store/conversation');
    const { user: currentUser } = (await import('../store/auth')).useAuthStore.getState();

    const conversations = useConversationStore.getState().conversations;
    let conversation = conversations.find(c => c.id === to);
    
    if (!conversation) {
        conversation = conversations.find(c =>
          !c.isGroup &&
          c.participants.some((p: { userId?: string; id?: string }) => p.userId === to || p.id === to) &&
          c.participants.some((p: { userId?: string; id?: string }) => p.userId === currentUser?.id || p.id === currentUser?.id)
        );
    }

    if (!conversation) {
      throw new Error("Cannot start E2EE call: Conversation not found.");
    }

    const { useMessageStore } = await import('../store/message');
    await useMessageStore.getState().sendMessage(conversation.id, { 
       content: JSON.stringify({ type: 'CALL_INIT', key: callKey }), 
       isSilent: true 
    });

    await new Promise(r => setTimeout(r, 500));

    await getMediaStream(isVideo);
    
    const iceServers = await getDynamicIceServers();
    if (isIceUnavailable()) {
      import('react-hot-toast').then(m => m.default.error(i18n.t('errors:call_no_turn', 'Server relay panggilan (TURN) tidak tersedia — panggilan mungkin gagal di luar jaringan lokal.')));
    }

    if (conversation.isGroup) {
        const peerIds = conversation.participants
            .map(p => getParticipantUserId(p))
            .filter((pid): pid is string => Boolean(pid) && pid !== currentUser?.id);
        await ensureCallRelayTokens(peerIds);
        for (const pid of peerIds) {
            createPeerConnection(pid, iceServers);
            await sendSecureSignal(pid, 'request', { isVideo, callerProfile });
        }
    } else {
        createPeerConnection(to, iceServers);
        await sendSecureSignal(to, 'request', { isVideo, callerProfile });
    }

  } catch (err) {
    console.error('Failed to start call', err);
    import('react-hot-toast').then(m => m.default.error(i18n.t('errors:call_failed', 'Failed to start E2EE call.')));
    cleanupCall();
  }
};

export const acceptCall = async () => {
  const state = useCallStore.getState();
  
  const initiators = state.remoteUsers; 
  if (initiators.length === 0) return;

  try {
    await getMediaStream(state.isVideoCall);
    const iceServers = await getDynamicIceServers();

    initiators.forEach(user => {
        if (!peerConnections.has(user.id)) {
            createPeerConnection(user.id, iceServers);
        }
        sendSecureSignal(user.id, 'accept');
    });
    
    useCallStore.getState().setCallState('connected');
  } catch (err) {
    console.error('Failed to accept call', err);
    cleanupCall();
  }
};

export const rejectCall = () => {
  const state = useCallStore.getState();
  state.remoteUsers.forEach(u => sendSecureSignal(u.id, 'reject', { reason: 'declined' }));
  cleanupCall();
};

export const hangup = () => {
  const state = useCallStore.getState();
  state.remoteUsers.forEach(u => sendSecureSignal(u.id, 'end'));
  cleanupCall();
};

import type { MinimalProfile } from '../store/callStore';

type SignalingPayload = 
  | { type?: string; isVideo: boolean; callerProfile: MinimalProfile }
  | { type?: string; offer: RTCSessionDescriptionInit }
  | { type?: string; answer: RTCSessionDescriptionInit }
  | { type?: string; candidate: RTCIceCandidateInit }
  | { type?: string; reason?: string; callerProfile?: MinimalProfile }
  | Record<string, unknown>;

export const initWebRTCListeners = () => {
  if (transportClient.listenerCount('webrtc:signal') > 0) return;

  transportClient.on('webrtc:signal', async (rawPayload: BinaryPayload) => {
    let rawJson: unknown;
    try {
        const decoded = new TextDecoder().decode(rawPayload);
        rawJson = JSON.parse(decoded);
    } catch {
        console.error("Failed to decode and parse webrtc signal payload");
        return;
    }

    const parsed = WebRTCSignalingSchema.safeParse(rawJson);

    if (!parsed.success) {
        console.error("[WebRTC Zod Shield] Dropping invalid signaling payload:", parsed.error.format());
        return; 
    }

    const senderId = await userIdForCallRelayToken(parsed.data.from);
    if (!senderId) {
        console.warn('[WebRTC] SECURITY BLOCK: Dropping signal dengan alamat relay tidak dikenal.');
        return;
    }
    const data = { ...parsed.data, from: asUserId(senderId) };
    const state = useCallStore.getState();
    let callKey = state.ephemeralCallKey;

    if (!callKey) {
        for (let i = 0; i < 50; i++) {
            await new Promise(r => setTimeout(r, 100));
            callKey = useCallStore.getState().ephemeralCallKey;
            if (callKey) break;
        }
        
        if (!callKey) {
            console.warn(`[WebRTC] SECURITY BLOCK: Dropping signal ${data.type} because callKey is missing after timeout.`);
            return;
        }
    }

    try {
        const { decryptCallSignal } = await import('../utils/crypto');
        
        let decryptedPayload: SignalingPayload;

        if (typeof data.payload === 'string') {
            decryptedPayload = (await decryptCallSignal(data.payload, callKey)) as SignalingPayload;
        } else if (import.meta.env.DEV && typeof data.payload === 'object' && data.payload !== null) {
            console.warn(`[WebRTC] DEV MODE: Menerima payload tidak terenkripsi untuk tipe ${data.type}`);
            decryptedPayload = data.payload as SignalingPayload;
        } else {
            console.warn(`[WebRTC] SECURITY BLOCK: Dropping signal ${data.type} with unencrypted payload.`);
            return;
        }

        if (data.type === 'request') {
            if (typeof (decryptedPayload as { isVideo?: unknown }).isVideo !== 'boolean') {
                console.warn('[WebRTC] Invalid request payload: isVideo missing or not boolean');
                return;
            }
        } else if (data.type === 'offer') {
            const payloadWithOffer = decryptedPayload as { offer?: { type?: string; sdp?: string } };
            const offer = payloadWithOffer.offer;
            if (!offer || typeof offer !== 'object' || offer.type !== 'offer' || typeof offer.sdp !== 'string') {
                console.warn('[WebRTC] Invalid offer payload');
                return;
            }
        } else if (data.type === 'answer') {
            const payloadWithAnswer = decryptedPayload as { answer?: { type?: string; sdp?: string } };
            const answer = payloadWithAnswer.answer;
            if (!answer || typeof answer !== 'object' || answer.type !== 'answer' || typeof answer.sdp !== 'string') {
                console.warn('[WebRTC] Invalid answer payload');
                return;
            }
        } else if (data.type === 'ice-candidate') {
            const candidate = (decryptedPayload as { candidate?: unknown }).candidate;
            if (!candidate || typeof candidate !== 'object') {
                console.warn('[WebRTC] Invalid ice candidate payload');
                return;
            }
        }

        let pc = peerConnections.get(data.from);

        switch (data.type) {
            case 'request':
                if (state.callState === 'idle') {
                    useCallStore.getState().setIncomingCall(data.from, (decryptedPayload as { isVideo: boolean }).isVideo, (decryptedPayload as { callerProfile: MinimalProfile }).callerProfile, callKey);
                } else {
                    if (state.ephemeralCallKey === callKey) {
                         useCallStore.getState().addRemoteUser((decryptedPayload as { callerProfile?: MinimalProfile }).callerProfile || { id: data.from });
                    } else {
                         sendSecureSignal(data.from, 'reject', { reason: 'busy' });
                    }
                }
                break;
            case 'accept':
                useCallStore.getState().setCallState('connected');
                useCallStore.getState().addRemoteUser({ id: data.from });

                if (!pc) {
                    const iceServers = await getDynamicIceServers();
                    pc = createPeerConnection(data.from, iceServers);
                }

                try {
                  const offer = await pc.createOffer();
                  await pc.setLocalDescription(offer);
                  sendSecureSignal(data.from, 'offer', { offer });
                } catch (e) {
                  console.error('Failed to create offer', e);
                }
                break;
            case 'reject':
            case 'end':
                if (pc) {
                    pc.close();
                    peerConnections.delete(data.from);
                }
                const store = useCallStore.getState();
                store.removeRemoteStream(data.from);
                store.removeRemoteUser(data.from);

                if (useCallStore.getState().remoteUsers.length === 0) {
                    cleanupCall();
                }
                break;
            case 'offer':
                if (!pc) {
                    const iceServers = await getDynamicIceServers();
                    pc = createPeerConnection(data.from, iceServers);
                }
                try {
                  await pc.setRemoteDescription(new RTCSessionDescription((decryptedPayload as { offer: RTCSessionDescriptionInit }).offer));
                  const answer = await pc.createAnswer();
                  await pc.setLocalDescription(answer);
                  sendSecureSignal(data.from, 'answer', { answer });
                } catch (e) {
                  console.error('Failed to handle offer', e);
                }
                break;
            case 'answer':
                if (!pc) return;
                try {
                  await pc.setRemoteDescription(new RTCSessionDescription((decryptedPayload as { answer: RTCSessionDescriptionInit }).answer));
                  
                  const queue = candidateQueues.get(data.from);
                  if (queue) {
                      for (const c of queue) {
                          await pc.addIceCandidate(new RTCIceCandidate(c)).catch(e => console.error('Failed to add queued ice candidate', e));
                      }
                      candidateQueues.delete(data.from);
                  }
                } catch (e) {
                  console.error('Failed to handle answer', e);
                }
                break;
            case 'ice-candidate':
                if (!pc) return;
                try {
                  await pc.addIceCandidate(new RTCIceCandidate((decryptedPayload as { candidate: RTCIceCandidateInit }).candidate));
                } catch (e) {
                  console.error('Failed to add ice candidate', e);
                }
                break;
        }
    } catch (e) {
        console.error(`Failed to decrypt and process secure signal ${data.type}`, e);
        if (e instanceof DOMException || (e as Error).name === 'OperationError') {
            console.warn(`[WebRTC] Invalid call key detected for peer ${data.from}. Removing peer from call.`);
            const peerIdStr = data.from;
            const pc = peerConnections.get(peerIdStr);
            if (pc) {
                pc.close();
                peerConnections.delete(peerIdStr);
            }
            const store = useCallStore.getState();
            store.removeRemoteStream(data.from);
            store.removeRemoteUser(data.from);

            if (useCallStore.getState().remoteUsers.length === 0) {
                console.warn(`[WebRTC] No peers left. Purging current call state to allow recovery.`);
                cleanupCall();
            }
        }
    }
  });
};;