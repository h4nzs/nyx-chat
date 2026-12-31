// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { useCallStore } from '../store/callStore'
import { api } from './api'
import { asUserId, getParticipantUserId, type UserId } from '@nyx/shared'
import { WebRTCSignalingSchema } from '@nyx/shared'
import i18n from '../i18n'
import { transportClient } from './transportClient'
import { TransportOpCode, BinaryPayload } from '@nyx/shared'
import {
  callRelayTokenFor,
  ensureCallRelayTokens,
  userIdForCallRelayToken
} from './callRelayTokens'
import { computeIceCacheExpiry } from './callIceCache'
import { createCallPeerState } from './callPeerState'
import { createLogger } from './logger'
import type { MinimalProfile } from '../store/callStore'

const logger = createLogger('lib/webrtc')

const RING_TIMEOUT_MS = 45_000
const RECONNECT_GRACE_MS = 6_000
const CALL_KEY_WAIT_MS = 15_000
const GROUP_INVITE_RETRY_MS = 5_000
const KEY_REQUEST_THROTTLE_MS = 2_000

let cachedIceServers: RTCIceServer[] | null = null
let turnCacheExp = 0

let iceUnavailable = false
export const isIceUnavailable = (): boolean => iceUnavailable

const notifyError = (message: string) => {
  void import('react-hot-toast').then((m) => m.default.error(message))
}
const notifyInfo = (message: string) => {
  void import('react-hot-toast').then((m) => m.default(message, { icon: '📞' }))
}

const isMediaError = (error: unknown): boolean => {
  const name = error instanceof Error ? error.name : ''
  return name === 'NotAllowedError' || name === 'NotFoundError' || name === 'NotReadableError'
}

const getDynamicIceServers = async (forceRefresh = false): Promise<RTCIceServer[]> => {
  if (!forceRefresh && cachedIceServers && Date.now() < turnCacheExp) {
    return cachedIceServers
  }
  try {
    const res = await api<{ iceServers: RTCIceServer[]; stunOnly?: boolean; expiresAt?: number }>(
      '/api/keys/turn'
    )
    if (res && Array.isArray(res.iceServers) && res.iceServers.length > 0) {
      if (res.stunOnly) {
        logger.warn(
          '[WebRTC] Only STUN is available (TURN is not configured on the server) — calls may fail outside the local network.'
        )
      }
      cachedIceServers = res.iceServers
      turnCacheExp = computeIceCacheExpiry(res.expiresAt, Date.now())
      iceUnavailable = false
      return cachedIceServers
    }
    throw new Error('TURN_NOT_AVAILABLE')
  } catch (err) {
    iceUnavailable = true
    logger.error(
      '[WebRTC] ICE server unavailable — without TURN only host (LAN) candidates can be used:',
      err
    )
    return []
  }
}

const peerConnections = new Map<string, RTCPeerConnection>()
const candidateQueues = new Map<string, RTCIceCandidateInit[]>()
const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>()
let localMediaStream: MediaStream | null = null
let ringTimer: ReturnType<typeof setTimeout> | null = null
let groupInviteTimer: ReturnType<typeof setTimeout> | null = null
let groupInviteRetryTimer: ReturnType<typeof setInterval> | null = null
let callStartedAt = 0
let activeConversationId: string | null = null
const peerState = createCallPeerState(KEY_REQUEST_THROTTLE_MS)
let selfProfile: MinimalProfile | null = null
let selfId: string | null = null
let localAudioEnabled = true
let localVideoEnabled = true

const clearRingTimer = () => {
  if (ringTimer) {
    clearTimeout(ringTimer)
    ringTimer = null
  }
}

const startRingTimer = (onTimeout: () => void) => {
  clearRingTimer()
  ringTimer = setTimeout(() => {
    ringTimer = null
    onTimeout()
  }, RING_TIMEOUT_MS)
}

const clearGroupInviteTimer = () => {
  if (groupInviteTimer) {
    clearTimeout(groupInviteTimer)
    groupInviteTimer = null
  }
}

const clearGroupInviteRetryTimer = () => {
  if (groupInviteRetryTimer) {
    clearInterval(groupInviteRetryTimer)
    groupInviteRetryTimer = null
  }
}

// Invitees who never answer would otherwise stay in the grid with an open PC forever.
const scheduleGroupInvitePrune = () => {
  if (groupInviteTimer || Date.now() >= callStartedAt + RING_TIMEOUT_MS) return
  const remaining = Math.max(5_000, RING_TIMEOUT_MS - (Date.now() - callStartedAt))
  groupInviteTimer = setTimeout(() => {
    groupInviteTimer = null
    // Keep ringing so their own timeout sends a reject; invite retries stay active.
    for (const pid of peerState.unaccepted(peerConnections.keys())) removePeer(pid)
  }, remaining)
}

const clearReconnectTimer = (peerId: string) => {
  const timer = reconnectTimers.get(peerId)
  if (timer) {
    clearTimeout(timer)
    reconnectTimers.delete(peerId)
  }
}

const flushCandidateQueue = async (peerId: string, pc: RTCPeerConnection) => {
  if (!pc.remoteDescription) return
  const queue = candidateQueues.get(peerId)
  if (!queue || queue.length === 0) return
  candidateQueues.delete(peerId)
  for (const candidate of queue) {
    await pc
      .addIceCandidate(new RTCIceCandidate(candidate))
      .catch((e) => logger.warn('[WebRTC] Failed to add queued ICE candidate', e))
  }
}

const sendLocalMediaState = async (target?: string) => {
  const targets = target ? [target] : Array.from(peerConnections.keys())
  for (const peerId of targets) {
    await sendSecureSignal(peerId, 'media-state', {
      audio: localAudioEnabled,
      video: localVideoEnabled
    })
  }
}

export const replaceVideoTrack = async (newVideoTrack: MediaStreamTrack) => {
  const replacements: Promise<void>[] = []
  peerConnections.forEach((pc) => {
    const sender = pc.getSenders().find((s) => s.track?.kind === 'video')
    if (sender) {
      replacements.push(
        sender
          .replaceTrack(newVideoTrack)
          .catch((e) => logger.error('[WebRTC] Failed to replace video track:', e))
      )
    } else if (localMediaStream) {
      pc.addTrack(newVideoTrack, localMediaStream)
    }
  })
  await Promise.all(replacements)

  if (!localMediaStream) {
    localMediaStream = new MediaStream()
  }
  localMediaStream.getVideoTracks().forEach((track) => {
    if (track !== newVideoTrack) localMediaStream!.removeTrack(track)
  })
  localMediaStream.addTrack(newVideoTrack)
  useCallStore.getState().setLocalStream(new MediaStream(localMediaStream.getTracks()))
}

export const setLocalAudioEnabled = (enabled: boolean) => {
  localAudioEnabled = enabled
  localMediaStream?.getAudioTracks().forEach((track) => {
    track.enabled = enabled
  })
  void sendLocalMediaState()
}

export const setLocalVideoEnabled = (enabled: boolean) => {
  localVideoEnabled = enabled
  localMediaStream?.getVideoTracks().forEach((track) => {
    track.enabled = enabled
  })
  void sendLocalMediaState()
}

export const getNetworkQuality = async (): Promise<'Good' | 'Fair' | 'Poor'> => {
  if (peerConnections.size === 0) return 'Good'
  for (const pc of peerConnections.values()) {
    try {
      const stats = await pc.getStats()
      let rtt = 0
      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded') {
          rtt = report.currentRoundTripTime || 0
        }
      })
      if (rtt > 0.5) return 'Poor'
      if (rtt > 0.2) return 'Fair'
    } catch {
      return 'Poor'
    }
  }
  return 'Good'
}

const removePeer = (peerId: string) => {
  clearReconnectTimer(peerId)
  peerState.forget(peerId)
  const pc = peerConnections.get(peerId)
  if (pc) {
    pc.onconnectionstatechange = null
    pc.onicecandidate = null
    pc.ontrack = null
    try {
      pc.close()
    } catch {}
    peerConnections.delete(peerId)
  }
  candidateQueues.delete(peerId)
  const store = useCallStore.getState()
  store.removeRemoteStream(asUserId(peerId))
  store.removeRemoteMedia(asUserId(peerId))
  store.removeRemoteUser(asUserId(peerId))
}

const dropPeer = (peerId: string) => {
  removePeer(peerId)
  const store = useCallStore.getState()
  if (store.callState === 'idle') return
  if (peerConnections.size === 0 || store.remoteUsers.length === 0) {
    notifyError(i18n.t('chat:calls.connection_lost', 'Connection lost'))
    cleanupCall()
  } else {
    store.setReconnecting(false)
  }
}

const handlePeerConnectionState = (peerId: string, pc: RTCPeerConnection) => {
  const store = useCallStore.getState()
  if (store.callState === 'idle') return

  switch (pc.connectionState) {
    case 'connected': {
      clearReconnectTimer(peerId)
      if (store.isReconnecting) store.setReconnecting(false)
      if (store.startedAt === null) store.setStartedAt(Date.now())
      if (store.callState === 'calling' || store.callState === 'ringing') {
        store.setCallState('connected')
      }
      void sendLocalMediaState(peerId)
      break
    }
    case 'disconnected': {
      store.setReconnecting(true)
      if (!reconnectTimers.has(peerId)) {
        const timer = setTimeout(() => {
          reconnectTimers.delete(peerId)
          const current = peerConnections.get(peerId)
          if (!current) return
          if (
            current.connectionState === 'disconnected' ||
            current.connectionState === 'failed' ||
            current.connectionState === 'closed'
          ) {
            dropPeer(peerId)
          }
        }, RECONNECT_GRACE_MS)
        reconnectTimers.set(peerId, timer)
      }
      break
    }
    case 'failed':
      dropPeer(peerId)
      break
    default:
      break
  }
}

export const cleanupCall = () => {
  clearRingTimer()
  clearGroupInviteTimer()
  clearGroupInviteRetryTimer()
  peerState.clear()
  activeConversationId = null
  callStartedAt = 0
  reconnectTimers.forEach((timer) => clearTimeout(timer))
  reconnectTimers.clear()
  candidateQueues.clear()

  if (localMediaStream) {
    localMediaStream.getTracks().forEach((track) => track.stop())
    localMediaStream = null
  }

  peerConnections.forEach((pc) => {
    pc.onconnectionstatechange = null
    pc.onicecandidate = null
    pc.ontrack = null
    try {
      pc.close()
    } catch {}
  })
  peerConnections.clear()

  selfProfile = null
  selfId = null
  localAudioEnabled = true
  localVideoEnabled = true

  useCallStore.getState().endCall()
}

const sendRelaySignal = async (to: string, type: string, payload: unknown = {}) => {
  const relayToken = await callRelayTokenFor(to)
  if (!relayToken) {
    logger.error(`Cannot send signal ${type}: relay address unavailable (fail-closed)`)
    return
  }
  const data = { to: relayToken, type, payload }
  const buffer = new TextEncoder().encode(JSON.stringify(data))
  transportClient.sendStream(TransportOpCode.WEBRTC_SIGNAL, buffer)
}

const sendSecureSignal = async (to: string, type: string, payload: object = {}) => {
  const callKey = useCallStore.getState().ephemeralCallKey
  if (!callKey) {
    logger.warn(`Cannot send secure signal ${type}: Missing Call Key`)
    return
  }
  try {
    const { encryptCallSignal } = await import('../utils/crypto')
    const encryptedPayload = await encryptCallSignal(payload, callKey)
    await sendRelaySignal(to, type, encryptedPayload)
  } catch (e) {
    logger.error(`Failed to encrypt signal ${type}`, e)
  }
}

// The envelope type is already visible to the relay, so a bare key request leaks
// nothing new; the reply (CALL_INIT) stays E2EE on the group mailbox.
const requestCallKey = async (from: string) => {
  if (!peerState.beginKeyRequest(from, Date.now())) return
  try {
    await sendRelaySignal(from, 'key-request')
  } catch (e) {
    logger.warn('[WebRTC] Failed to request the call key', e)
  }
}

const resendCallInit = async () => {
  const key = useCallStore.getState().ephemeralCallKey
  const conversationId = activeConversationId
  if (!key || !conversationId) return
  try {
    const { useMessageStore } = await import('../store/message')
    await useMessageStore
      .getState()
      .sendMessage(
        conversationId,
        { content: JSON.stringify({ type: 'CALL_INIT', key }) },
        undefined,
        { control: true }
      )
  } catch (e) {
    logger.warn('[WebRTC] Failed to resend CALL_INIT', e)
  }
}

const handleKeyRequest = async (from: string) => {
  const store = useCallStore.getState()
  if (store.callState === 'idle' || !store.ephemeralCallKey || !activeConversationId) return
  const knownPeer =
    peerConnections.has(from) ||
    peerState.isInvitee(from) ||
    store.remoteUsers.some((u) => u.id === from)
  if (!knownPeer || peerState.isExcluded(from)) return
  await resendCallInit()
  const current = useCallStore.getState()
  const pendingInvite = peerState.isPendingInvite(from, peerConnections.has(from))
  if (pendingInvite && current.callState !== 'idle') {
    void sendSecureSignal(from, 'request', {
      isVideo: current.isVideoCall,
      callerProfile: selfProfile ?? undefined,
      group: current.isGroupCall,
      conversationId: activeConversationId
    })
  }
}

const createPeerConnection = (targetUserId: string, iceServers: RTCIceServer[]) => {
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' })
  peerConnections.set(targetUserId, pc)

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      let candidate: RTCIceCandidateInit
      try {
        candidate = event.candidate.toJSON()
      } catch {
        candidate = event.candidate
      }
      void sendSecureSignal(targetUserId, 'ice-candidate', { candidate })
    }
  }

  pc.ontrack = (event) => {
    const stream = event.streams[0] ?? new MediaStream([event.track])
    useCallStore.getState().addRemoteStream(asUserId(targetUserId), stream)
  }

  if (localMediaStream) {
    localMediaStream.getTracks().forEach((track) => pc.addTrack(track, localMediaStream!))
  }

  pc.onconnectionstatechange = () => handlePeerConnectionState(targetUserId, pc)

  return pc
}

const getMediaStream = async (video: boolean) => {
  try {
    const constraints: MediaStreamConstraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: video ? { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } } : false
    }
    const stream = await navigator.mediaDevices.getUserMedia(constraints)
    localMediaStream = stream
    localAudioEnabled = true
    localVideoEnabled = video
    useCallStore.getState().setLocalStream(stream)
    return stream
  } catch (error: unknown) {
    logger.error('Error accessing media devices.', error)
    const name = error instanceof Error ? error.name : ''
    const denied = name === 'NotAllowedError' || name === 'SecurityError'
    notifyError(
      denied
        ? i18n.t(
            'chat:calls.media_permission_denied',
            'Microphone or camera permission was denied.'
          )
        : i18n.t('chat:calls.media_unavailable', 'No microphone or camera was found.')
    )
    throw error
  }
}

export const startCall = async (
  to: string,
  isVideo: boolean,
  callerProfile: MinimalProfile,
  peerProfile?: MinimalProfile
) => {
  if (useCallStore.getState().callState !== 'idle') {
    notifyInfo(i18n.t('chat:calls.already_in_call', 'You are already in a call.'))
    return
  }
  try {
    const { useConversationStore } = await import('../store/conversation')
    const { user: currentUser } = (await import('../store/auth')).useAuthStore.getState()
    const conversations = useConversationStore.getState().conversations
    let conversation = conversations.find((c) => c.id === to)
    if (!conversation) {
      conversation = conversations.find(
        (c) =>
          !c.isGroup &&
          c.participants.some(
            (p: { userId?: string; id?: string }) => p.userId === to || p.id === to
          ) &&
          c.participants.some(
            (p: { userId?: string; id?: string }) =>
              p.userId === currentUser?.id || p.id === currentUser?.id
          )
      )
    }
    if (!conversation) {
      throw new Error('Cannot start E2EE call: Conversation not found.')
    }

    const { generateCallKey } = await import('../utils/crypto')
    const callKey = await generateCallKey()
    selfId = currentUser?.id ?? callerProfile.id ?? null
    selfProfile = {
      ...callerProfile,
      name: callerProfile.name || currentUser?.name || callerProfile.name
    }

    const peerProfiles: MinimalProfile[] = conversation.isGroup
      ? conversation.participants
          .map((p) => {
            const pid = getParticipantUserId(p)
            if (!pid || pid === currentUser?.id) return null
            return {
              id: asUserId(pid),
              username: p.username ?? 'Unknown',
              name: p.name || p.username || 'Unknown User',
              avatarUrl: p.avatarUrl ?? undefined
            } as MinimalProfile
          })
          .filter((p): p is MinimalProfile => p !== null)
      : [
          peerProfile ?? {
            id: asUserId(to),
            username: 'Unknown',
            name: 'Unknown User'
          }
        ]
    const peerIds: UserId[] = peerProfiles.map((p) => p.id)
    if (peerIds.length === 0) {
      throw new Error('Cannot start E2EE call: No callable participants.')
    }
    useCallStore
      .getState()
      .setOutgoingCall(
        conversation.isGroup ? peerIds : asUserId(to),
        isVideo,
        conversation.isGroup ? peerProfiles : peerProfiles[0],
        callKey,
        conversation.isGroup
      )

    await getMediaStream(isVideo)
    const iceServers = await getDynamicIceServers()
    if (isIceUnavailable()) {
      notifyError(
        i18n.t(
          'errors:call_no_turn',
          'Call relay server (TURN) is unavailable — calls may fail outside the local network.'
        )
      )
    }

    activeConversationId = conversation.id
    const { useMessageStore } = await import('../store/message')
    await useMessageStore
      .getState()
      .sendMessage(
        conversation.id,
        { content: JSON.stringify({ type: 'CALL_INIT', key: callKey }) },
        undefined,
        { control: true }
      )
    await new Promise((r) => setTimeout(r, 500))

    if (conversation.isGroup) await ensureCallRelayTokens(peerIds)
    callStartedAt = Date.now()

    const sendRequest = (pid: string) =>
      sendSecureSignal(pid, 'request', {
        isVideo,
        callerProfile: selfProfile,
        group: conversation.isGroup,
        conversationId: conversation.id
      })

    for (const pid of peerIds) {
      createPeerConnection(pid, iceServers)
      await sendRequest(pid)
    }

    // Offline invitees can come online after the ring prune; retry while the call runs.
    if (conversation.isGroup) {
      peerState.setInvitees(peerIds)
      clearGroupInviteRetryTimer()
      groupInviteRetryTimer = setInterval(() => {
        const store = useCallStore.getState()
        if (store.callState === 'idle') {
          clearGroupInviteRetryTimer()
          return
        }
        const pending = peerState.pendingInvitees()
        if (pending.length === 0) {
          clearGroupInviteRetryTimer()
          return
        }
        for (const pid of pending) void sendRequest(pid)
      }, GROUP_INVITE_RETRY_MS)
    }

    startRingTimer(() => {
      for (const pid of peerIds) void sendSecureSignal(pid, 'end', { reason: 'timeout' })
      notifyInfo(i18n.t('chat:calls.no_answer', 'No answer'))
      cleanupCall()
    })
  } catch (err) {
    logger.error('Failed to start call', err)
    if (!isMediaError(err)) {
      notifyError(i18n.t('errors:call_failed', 'Failed to start E2EE call.'))
    }
    cleanupCall()
  }
}

export const acceptCall = async () => {
  const state = useCallStore.getState()
  if (state.remoteUsers.length === 0 || state.callState === 'idle') return

  try {
    clearRingTimer()
    await getMediaStream(state.isVideoCall)
    const iceServers = await getDynamicIceServers()

    try {
      const { user } = (await import('../store/auth')).useAuthStore.getState()
      if (user) {
        selfId = user.id
        selfProfile = selfProfile ?? {
          id: user.id,
          username: user.username,
          name: user.name,
          avatarUrl: user.avatarUrl
        }
      }
    } catch {}

    state.remoteUsers.forEach((user) => {
      peerState.markAccepted(user.id)
      if (!peerConnections.has(user.id)) {
        createPeerConnection(user.id, iceServers)
      }
      void sendSecureSignal(user.id, 'accept', { profile: selfProfile ?? undefined })
    })

    useCallStore.getState().setReceivingCall(false)
    useCallStore.getState().setCallState('connected')
    void sendLocalMediaState()
  } catch (err) {
    logger.error('Failed to accept call', err)
    state.remoteUsers.forEach(
      (user) => void sendSecureSignal(user.id, 'reject', { reason: 'failed' })
    )
    cleanupCall()
  }
}

export const rejectCall = () => {
  clearRingTimer()
  const state = useCallStore.getState()
  state.remoteUsers.forEach((u) => void sendSecureSignal(u.id, 'reject', { reason: 'declined' }))
  cleanupCall()
}

export const hangup = () => {
  clearRingTimer()
  const state = useCallStore.getState()
  state.remoteUsers.forEach((u) => void sendSecureSignal(u.id, 'end', { reason: 'hangup' }))
  cleanupCall()
}

type SignalingPayload =
  | { type?: string; isVideo: boolean; callerProfile: MinimalProfile }
  | { type?: string; offer: RTCSessionDescriptionInit }
  | { type?: string; answer: RTCSessionDescriptionInit }
  | { type?: string; candidate: RTCIceCandidateInit }
  | { type?: string; reason?: string; callerProfile?: MinimalProfile }
  | Record<string, unknown>

const waitForKeyMatching = async (matches: (key: string) => boolean): Promise<string | null> => {
  const deadline = Date.now() + CALL_KEY_WAIT_MS
  while (Date.now() < deadline) {
    const key = useCallStore.getState().ephemeralCallKey
    if (key && matches(key)) return key
    await new Promise((r) => setTimeout(r, 100))
  }
  return null
}

const waitForCallKey = async (initial: string | null): Promise<string | null> => {
  if (initial) return initial
  return waitForKeyMatching(() => true)
}

export const initWebRTCListeners = () => {
  if (transportClient.listenerCount('webrtc:signal') > 0) return

  transportClient.on('webrtc:signal', async (rawPayload: BinaryPayload) => {
    let rawJson: unknown
    try {
      const decoded = new TextDecoder().decode(rawPayload)
      rawJson = JSON.parse(decoded)
    } catch {
      logger.error('Failed to decode and parse webrtc signal payload')
      return
    }

    const parsed = WebRTCSignalingSchema.safeParse(rawJson)
    if (!parsed.success) {
      logger.error('[WebRTC Zod Shield] Dropping invalid signaling payload:', parsed.error.format())
      return
    }

    const senderId = await userIdForCallRelayToken(parsed.data.from)
    if (!senderId) {
      logger.warn('[WebRTC] SECURITY BLOCK: Dropping signal with an unknown relay address.')
      return
    }
    const data = { ...parsed.data, from: asUserId(senderId) }

    if (data.type === 'key-request') {
      void handleKeyRequest(senderId)
      return
    }

    let callKey = useCallStore.getState().ephemeralCallKey
    if (!callKey) {
      void requestCallKey(senderId)
      callKey = await waitForCallKey(null)
    }
    if (!callKey) {
      logger.warn(
        `[WebRTC] SECURITY BLOCK: Dropping signal ${data.type} because callKey is missing after timeout.`
      )
      return
    }

    try {
      const isEncrypted = typeof data.payload === 'string'
      if (
        !isEncrypted &&
        !(import.meta.env.DEV && typeof data.payload === 'object' && data.payload !== null)
      ) {
        logger.warn(
          `[WebRTC] SECURITY BLOCK: Dropping signal ${data.type} with unencrypted payload.`
        )
        return
      }
      const decryptWith = async (key: string): Promise<SignalingPayload> => {
        if (!isEncrypted) {
          logger.warn(`[WebRTC] DEV MODE: Receiving unencrypted payload for type ${data.type}`)
          return data.payload as SignalingPayload
        }
        const { decryptCallSignal } = await import('../utils/crypto')
        return (await decryptCallSignal(data.payload as string, key)) as SignalingPayload
      }

      let decryptedPayload: SignalingPayload
      try {
        decryptedPayload = await decryptWith(callKey)
      } catch (decryptErr) {
        if (!isEncrypted) throw decryptErr
        // A stale key from an earlier call must not silently drop this call's signals.
        logger.warn(
          `[WebRTC] Signal ${data.type} from ${senderId} failed to decrypt; requesting the current call key.`
        )
        void requestCallKey(senderId)
        const refreshedKey = await waitForKeyMatching((key) => key !== callKey)
        if (!refreshedKey) {
          logger.warn(
            `[WebRTC] Dropping signal ${data.type} from ${senderId}: no matching call key.`
          )
          return
        }
        callKey = refreshedKey
        decryptedPayload = await decryptWith(callKey)
      }

      if (data.type === 'request') {
        if (typeof (decryptedPayload as { isVideo?: unknown }).isVideo !== 'boolean') {
          logger.warn('[WebRTC] Invalid request payload: isVideo missing or not boolean')
          return
        }
      } else if (data.type === 'offer') {
        const offer = (decryptedPayload as { offer?: { type?: string; sdp?: string } }).offer
        if (
          !offer ||
          typeof offer !== 'object' ||
          offer.type !== 'offer' ||
          typeof offer.sdp !== 'string'
        ) {
          logger.warn('[WebRTC] Invalid offer payload')
          return
        }
      } else if (data.type === 'answer') {
        const answer = (decryptedPayload as { answer?: { type?: string; sdp?: string } }).answer
        if (
          !answer ||
          typeof answer !== 'object' ||
          answer.type !== 'answer' ||
          typeof answer.sdp !== 'string'
        ) {
          logger.warn('[WebRTC] Invalid answer payload')
          return
        }
      } else if (data.type === 'ice-candidate') {
        const candidate = (decryptedPayload as { candidate?: unknown }).candidate
        if (!candidate || typeof candidate !== 'object') {
          logger.warn('[WebRTC] Invalid ice candidate payload')
          return
        }
      }

      switch (data.type) {
        case 'request': {
          const payload = decryptedPayload as {
            isVideo: boolean
            callerProfile?: MinimalProfile
            group?: boolean
            conversationId?: string
          }
          const requestConversationId =
            typeof payload.conversationId === 'string' && payload.conversationId.length > 0
              ? payload.conversationId
              : null
          const store = useCallStore.getState()
          if (store.callState === 'idle') {
            if (requestConversationId) activeConversationId = requestConversationId
            store.setIncomingCall(
              data.from,
              payload.isVideo,
              payload.callerProfile,
              callKey,
              payload.group === true
            )
            selfProfile = selfProfile ?? null
            startRingTimer(() => {
              void sendSecureSignal(data.from, 'reject', { reason: 'timeout' })
              notifyInfo(i18n.t('chat:calls.missed_call', 'Missed call'))
              cleanupCall()
            })
          } else if (store.ephemeralCallKey === callKey) {
            if (!activeConversationId && requestConversationId) {
              activeConversationId = requestConversationId
            }
            const profile = payload.callerProfile ?? {
              id: data.from,
              username: 'Unknown',
              name: 'Unknown User'
            }
            store.addRemoteUser(profile)
            if (
              !store.isReceivingCall &&
              payload.group === true &&
              !peerState.isAccepted(data.from)
            ) {
              peerState.markAccepted(data.from)
              if (!peerConnections.has(data.from)) {
                const iceServers = await getDynamicIceServers()
                createPeerConnection(data.from, iceServers)
              }
              void sendSecureSignal(data.from, 'accept', { profile: selfProfile ?? undefined })
              void sendLocalMediaState(data.from)
            }
          } else {
            void sendSecureSignal(data.from, 'reject', { reason: 'busy' })
          }
          break
        }
        case 'accept': {
          const payload = decryptedPayload as { profile?: MinimalProfile }
          const store = useCallStore.getState()
          if (store.callState === 'idle') break
          clearRingTimer()
          const profile = payload.profile ?? {
            id: data.from,
            username: 'Unknown',
            name: 'Unknown User'
          }
          store.addRemoteUser(profile)
          if (store.callState !== 'connected') store.setCallState('connected')

          let pc = peerConnections.get(data.from)
          if (!pc) {
            const iceServers = await getDynamicIceServers()
            pc = createPeerConnection(data.from, iceServers)
          }
          if (pc.signalingState === 'stable' && !pc.remoteDescription) {
            try {
              const offer = await pc.createOffer()
              await pc.setLocalDescription(offer)
              void sendSecureSignal(data.from, 'offer', { offer })
            } catch (e) {
              logger.error('Failed to create offer', e)
            }
          }
          void sendLocalMediaState(data.from)

          if (store.isGroupCall) {
            peerState.markAccepted(data.from)
            scheduleGroupInvitePrune()
            const others = useCallStore
              .getState()
              .remoteUsers.filter((u) => u.id !== data.from && peerState.isAccepted(u.id))
            for (const other of others) {
              void sendSecureSignal(data.from, 'peer-joined', { user: other })
              void sendSecureSignal(other.id, 'peer-joined', { user: profile })
            }
          }
          break
        }
        case 'peer-joined': {
          const payload = decryptedPayload as { user?: MinimalProfile }
          const user = payload.user
          if (!user?.id || user.id === selfId) break
          const store = useCallStore.getState()
          if (store.callState === 'idle' || store.ephemeralCallKey !== callKey) break
          store.addRemoteUser(user)
          if (store.isReceivingCall) break
          if (!peerConnections.has(user.id) && selfId && selfId < user.id) {
            const iceServers = await getDynamicIceServers()
            createPeerConnection(user.id, iceServers)
            await ensureCallRelayTokens([user.id])
            void sendSecureSignal(user.id, 'request', {
              isVideo: store.isVideoCall,
              callerProfile: selfProfile ?? undefined,
              group: true,
              conversationId: activeConversationId ?? undefined
            })
          }
          break
        }
        case 'reject':
        case 'end': {
          const payload = decryptedPayload as { reason?: string }
          const store = useCallStore.getState()
          const wasRingingOutgoing = store.callState === 'calling'
          peerState.exclude(data.from)
          removePeer(data.from)
          if (useCallStore.getState().remoteUsers.length === 0) {
            if (wasRingingOutgoing) {
              const reason = payload.reason
              if (reason === 'busy') {
                notifyInfo(i18n.t('chat:calls.user_busy', 'Contact is busy'))
              } else if (reason === 'timeout') {
                notifyInfo(i18n.t('chat:calls.no_answer', 'No answer'))
              } else if (reason === 'declined') {
                notifyInfo(i18n.t('chat:calls.call_declined', 'Call declined'))
              }
            }
            cleanupCall()
          }
          break
        }
        case 'offer': {
          let pc = peerConnections.get(data.from)
          if (!pc) {
            if (useCallStore.getState().callState === 'idle') break
            const iceServers = await getDynamicIceServers()
            pc = createPeerConnection(data.from, iceServers)
          }
          try {
            const offer = (decryptedPayload as { offer: RTCSessionDescriptionInit }).offer
            await pc.setRemoteDescription(new RTCSessionDescription(offer))
            await flushCandidateQueue(data.from, pc)
            const answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)
            void sendSecureSignal(data.from, 'answer', { answer })
            void sendLocalMediaState(data.from)
          } catch (e) {
            logger.error('Failed to handle offer', e)
          }
          break
        }
        case 'answer': {
          const pc = peerConnections.get(data.from)
          if (!pc) break
          try {
            if (pc.signalingState !== 'have-local-offer') break
            const answer = (decryptedPayload as { answer: RTCSessionDescriptionInit }).answer
            await pc.setRemoteDescription(new RTCSessionDescription(answer))
            await flushCandidateQueue(data.from, pc)
          } catch (e) {
            logger.error('Failed to handle answer', e)
          }
          break
        }
        case 'ice-candidate': {
          const candidate = (decryptedPayload as { candidate: RTCIceCandidateInit }).candidate
          const pc = peerConnections.get(data.from)
          if (!pc || !pc.remoteDescription) {
            const queue = candidateQueues.get(data.from) ?? []
            queue.push(candidate)
            candidateQueues.set(data.from, queue)
            break
          }
          try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate))
          } catch (e) {
            logger.warn('[WebRTC] Failed to add ice candidate', e)
          }
          break
        }
        case 'media-state': {
          const payload = decryptedPayload as { audio?: boolean; video?: boolean }
          useCallStore.getState().setRemoteMedia(data.from, {
            audio: payload.audio !== false,
            video: payload.video !== false
          })
          break
        }
      }
    } catch (e) {
      logger.error(`Failed to decrypt and process secure signal ${data.type}`, e)
      if (e instanceof DOMException || (e as Error).name === 'OperationError') {
        logger.warn(
          `[WebRTC] Invalid call key detected for peer ${data.from}. Removing peer from call.`
        )
        removePeer(data.from)
        if (useCallStore.getState().remoteUsers.length === 0) {
          logger.warn(`[WebRTC] No peers left. Purging current call state to allow recovery.`)
          cleanupCall()
        }
      }
    }
  })
}
