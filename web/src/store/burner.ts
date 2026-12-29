// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createWithEqualityFn } from 'zustand/traditional'
import type { BurnerDoubleRatchetState, BurnerDoubleRatchetHeader } from '../workers/crypto.worker'
import { transportClient, connectSocket } from '../lib/transportClient'
import { api } from '../lib/api'
import {
  worker_burner_dr_init_guest,
  worker_burner_dr_encrypt,
  worker_burner_dr_decrypt
} from '../lib/crypto-worker-proxy'
import { getSodiumLib } from '../utils/crypto'
import { useAuthStore } from './auth'
import { extractBurnerFileData } from '../lib/burnerFileData'
import { createLogger } from '../lib/logger'

const logger = createLogger('store/burner')

export type BurnerMessage = {
  id: string
  senderId: string
  content: string
  createdAt: string
  // Guest and host send different file field names; normalize both here so the bubble can decrypt.
  fileUrl?: string
  fileName?: string
  fileType?: string
  fileSize?: number
  fileKey?: string
  keyToken?: string
}

interface BurnerState {
  hostDeviceId: string | null
  hostPqPk: string | null
  hostUserId: string | null

  activeSessions: Record<string, { drState: BurnerDoubleRatchetState | null }>

  messages: BurnerMessage[]
  isInitialized: boolean
  error: string | null
}

export interface BurnerSendResult {
  ok: boolean
  error?: string
}

interface BurnerActions {
  initializeFromHash: (hash: string) => Promise<void>
  sendMessage: (content: string) => Promise<BurnerSendResult>
  receiveMessage: (roomId: string, ciphertext: string) => Promise<void>
  terminateSession: (reason: string) => void
  markRoomDestroyed: (roomId: string) => void
  destroyBurnerSession: (roomId: string) => Promise<void>
  reset: () => void
}

const SEND_ACK_TIMEOUT_MS = 8000

export async function ensureBurnerTransport(
  opts: { forceNewToken?: boolean } = {}
): Promise<boolean> {
  if (transportClient.connected) return true

  const auth = useAuthStore.getState()
  let token = opts.forceNewToken ? null : auth.accessToken

  if (!token) {
    try {
      const res = await api<{ accessToken: string; user: import('./auth').User; deviceId: string }>(
        '/api/auth/burner',
        { method: 'POST' }
      )
      useAuthStore.getState().setAccessToken(res.accessToken)
      useAuthStore.getState().setUser(res.user)
      try {
        localStorage.setItem('deviceId', res.deviceId)
      } catch {}
      token = res.accessToken
    } catch (e) {
      logger.error('[Burner] Failed to get a guest token:', e)
      return false
    }
  }

  connectSocket()
  if (await waitForTransportConnected(5000)) return true

  if (!opts.forceNewToken) return ensureBurnerTransport({ forceNewToken: true })
  return false
}

interface BurnerRoomHost {
  userId: string
  deviceId: string
  pqPk: string
}

interface BurnerRoomStatus {
  terminated: boolean
  host: BurnerRoomHost | null
}

async function readRoomStatus(roomId: string): Promise<BurnerRoomStatus | null> {
  const path = `/api/burner/${encodeURIComponent(roomId)}/status`
  try {
    return await api<{ roomId: string } & BurnerRoomStatus>(path)
  } catch (e) {
    if ((e as { status?: number } | null)?.status === 401) {
      const ok = await ensureBurnerTransport()
      if (ok) {
        try {
          return await api<{ roomId: string } & BurnerRoomStatus>(path)
        } catch (retryError) {
          logger.warn('[Burner] Room status cannot be checked (after a new token):', retryError)
          return null
        }
      }
    }
    return null
  }
}

export function waitForTransportConnected(timeoutMs: number): Promise<boolean> {
  if (transportClient.connected) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      transportClient.off('connect', onConnect)
      resolve(value)
    }
    const onConnect = () => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    transportClient.on('connect', onConnect)
  })
}

const BURNED_ROOM_PREFIX = 'burned_'

export const BURNER_TERMINATED_MESSAGE = 'This secure session has been terminated by the host.'

const initialState: BurnerState = {
  hostDeviceId: null,
  hostPqPk: null,
  hostUserId: null,
  activeSessions: {},
  messages: [],
  isInitialized: false,
  error: null
}

const roomLocks: Record<string, Promise<void>> = {}

async function withRoomLock<T>(roomId: string, task: () => Promise<T>): Promise<T> {
  const previous = roomLocks[roomId] || Promise.resolve()
  const { promise: next, resolve: release } = Promise.withResolvers<void>()
  roomLocks[roomId] = previous.then(() => next)

  try {
    await previous
    return await task()
  } finally {
    release()
  }
}

export const useBurnerStore = createWithEqualityFn<BurnerState & BurnerActions>((set, get) => ({
  ...initialState,

  reset: () => set(initialState),

  terminateSession: (reason: string) => {
    set({ error: reason, isInitialized: true, activeSessions: {} })
  },

  markRoomDestroyed: (roomId: string) => {
    try {
      localStorage.setItem(BURNED_ROOM_PREFIX + roomId, 'true')
    } catch {}
    set({ error: BURNER_TERMINATED_MESSAGE, isInitialized: true, activeSessions: {}, messages: [] })
  },

  initializeFromHash: async (hash: string) => {
    try {
      const cleanHash = hash.replace('#', '')
      const parts = cleanHash.split(':')
      if (parts.length !== 4) {
        throw new Error('Invalid burner link format.')
      }

      const roomId = parts[0] ?? ''
      const hostUserId = parts[1] ?? ''
      const hostDeviceId = parts[2] ?? ''
      const hostPqPk = parts[3] ?? ''

      if (localStorage.getItem(BURNED_ROOM_PREFIX + roomId)) {
        set({ error: BURNER_TERMINATED_MESSAGE, isInitialized: true })
        return
      }
      let status: BurnerRoomStatus | null = null
      try {
        status = await readRoomStatus(roomId)
        if (status?.terminated) {
          localStorage.setItem(BURNED_ROOM_PREFIX + roomId, 'true')
          set({ error: BURNER_TERMINATED_MESSAGE, isInitialized: true })
          return
        }
      } catch (e) {
        logger.warn('[Burner] Room status cannot be checked:', e)
      }

      if (status && !status.host) {
        set({ error: 'This burner link is no longer valid.', isInitialized: true })
        return
      }
      if (status?.host) {
        const linkPqPk = decodeURIComponent(hostPqPk)
        if (
          status.host.userId !== hostUserId ||
          status.host.deviceId !== hostDeviceId ||
          status.host.pqPk !== linkPqPk
        ) {
          set({
            error: 'This burner link does not match the host session on the server.',
            isInitialized: true
          })
          return
        }
      }

      const sodium = await getSodiumLib()
      const safePqPk = decodeURIComponent(hostPqPk)
      const hostPqPkBytes = sodium.from_base64(safePqPk, sodium.base64_variants.URLSAFE_NO_PADDING)

      const initResult = await worker_burner_dr_init_guest({ hostPqPk: hostPqPkBytes })
      const stateFromWorker = initResult.state
      const ct =
        (initResult as Record<string, unknown>).ct ||
        (initResult as Record<string, unknown>).savedCt ||
        ''

      set((state) => ({
        hostUserId,
        hostDeviceId,
        hostPqPk,
        activeSessions: {
          ...state.activeSessions,
          [roomId]: { drState: stateFromWorker, ct }
        },
        isInitialized: true,
        error: null
      }))
    } catch (e) {
      logger.error('Failed to initialize burner session:', e)
      set({ error: 'Invalid or expired burner link.' })
    }
  },

  sendMessage: async (content: string): Promise<BurnerSendResult> => {
    const roomId = Object.keys(get().activeSessions)[0]
    if (!roomId) return { ok: false, error: 'NO_SESSION' }

    if (!transportClient.connected) {
      const connected = await ensureBurnerTransport()
      if (!connected) return { ok: false, error: 'OFFLINE' }
    }

    return await withRoomLock(roomId, async (): Promise<BurnerSendResult> => {
      const session = get().activeSessions[roomId]
      const state = session?.drState
      const { hostDeviceId, hostUserId } = get()
      if (!state || !hostDeviceId || !hostUserId || !session)
        return { ok: false, error: 'NO_SESSION' }

      try {
        const {
          state: newState,
          header,
          ciphertext
        } = await worker_burner_dr_encrypt({
          state,
          plaintext: content
        })

        set((s) => ({
          activeSessions: {
            ...s.activeSessions,
            [roomId]: { ...session, drState: newState }
          }
        }))

        const sodium = await getSodiumLib()
        const ciphertextU8 =
          ciphertext instanceof Uint8Array ? ciphertext : new Uint8Array(ciphertext as ArrayBuffer)
        const ciphertextB64 = sodium.to_base64(
          ciphertextU8,
          sodium.base64_variants.URLSAFE_NO_PADDING
        )

        const payload = {
          header: { ...header, ct: state.savedCt || '' },
          ciphertext: ciphertextB64
        }

        const currentUser = useAuthStore.getState().user
        const storedHostId = get().hostUserId
        let isHost = false
        if (currentUser) {
          if (storedHostId) {
            isHost = currentUser.id === storedHostId
          } else {
            isHost = true
          }
        }

        const emitPromise = new Promise<{ ok?: boolean; error?: string }>((resolve) => {
          const timer = setTimeout(
            () => resolve({ ok: false, error: 'TIMEOUT' }),
            SEND_ACK_TIMEOUT_MS
          )

          const onAck = (err: unknown, res: { ok?: boolean; error?: string } | undefined) => {
            clearTimeout(timer)
            if (err) {
              resolve({
                ok: false,
                error: err instanceof Error && err.message === 'timeout' ? 'TIMEOUT' : 'NETWORK'
              })
            } else {
              resolve(res && typeof res === 'object' ? res : { ok: true })
            }
          }

          if (isHost) {
            transportClient.sendEvent(
              'burner:reply',
              {
                roomId,
                ciphertext: JSON.stringify(payload)
              },
              onAck
            )
          } else {
            transportClient.sendEvent(
              'burner:send',
              {
                roomId,
                targetDeviceId: hostDeviceId,
                hostUserId,
                ciphertext: JSON.stringify(payload)
              },
              onAck
            )
          }
        })

        const res = await emitPromise
        if (res && res.ok) {
          let parsedContent = content
          let fileData = {}
          try {
            if (content.startsWith('{')) {
              const data = JSON.parse(content)
              if (data.type === 'file') {
                parsedContent = data.text || ''
                fileData = extractBurnerFileData(data)
              }
            }
          } catch {}

          const msg: BurnerMessage = {
            id: Date.now().toString(),
            senderId: isHost ? 'host' : 'guest',
            content: parsedContent,
            createdAt: new Date().toISOString(),
            ...fileData
          }
          set((s) => ({ messages: [...s.messages, msg] }))
          return { ok: true }
        }

        const reason = res?.error || 'UNKNOWN'
        logger.error('Failed to send burner message:', reason)
        if (reason === 'ROOM_TERMINATED') {
          get().markRoomDestroyed(roomId)
          return { ok: false, error: reason }
        }
        return { ok: false, error: reason }
      } catch (e) {
        logger.error('Burner encrypt failed:', e)
        return { ok: false, error: 'ENCRYPT_FAILED' }
      }
    })
  },

  receiveMessage: async (roomId: string, cipherString: string) => {
    if (localStorage.getItem('burned_' + roomId)) return

    await withRoomLock(roomId, async () => {
      const session = get().activeSessions[roomId] || { drState: null }
      let state = session.drState

      try {
        const payload = JSON.parse(cipherString)
        const { header, ciphertext: ciphertextB64 } = payload

        const sodium = await getSodiumLib()

        const tryDecrypt = async (
          currentState: BurnerDoubleRatchetState | null
        ): Promise<{ state: BurnerDoubleRatchetState; plaintext: Uint8Array }> => {
          if (!currentState) throw new Error('No state')
          const ciphertext = sodium.from_base64(
            ciphertextB64,
            sodium.base64_variants.URLSAFE_NO_PADDING
          )
          const result = await worker_burner_dr_decrypt({
            state: currentState,
            header: header as BurnerDoubleRatchetHeader,
            ciphertext
          })
          return { state: result.state, plaintext: result.plaintext }
        }

        let decryptionResult: { state: BurnerDoubleRatchetState; plaintext: Uint8Array } | null =
          null

        if (state) {
          try {
            decryptionResult = await tryDecrypt(state)
          } catch (e) {
            logger.warn('[Burner] Decryption failed with existing state, attempting recovery...', e)
            state = null
          }
        }

        if (!state) {
          {
            const myPqKeys = await useAuthStore.getState().getPqEncryptionKeyPair()
            const ctStr = String((header as Record<string, unknown>).ct)
            if (!ctStr) {
              throw new Error('KEM Ciphertext missing')
            }
            const savedCtBytes = sodium.from_base64(
              ctStr,
              sodium.base64_variants.URLSAFE_NO_PADDING
            )

            const { worker_burner_dr_init_host } = await import('../lib/crypto-worker-proxy')
            const initRes = await worker_burner_dr_init_host({
              hostPqSk: myPqKeys.privateKey,
              savedCt: savedCtBytes
            })

            state = initRes.state

            decryptionResult = await tryDecrypt(state)
          }
        }

        if (!decryptionResult) return

        const { state: newState, plaintext } = decryptionResult

        set((s) => ({
          activeSessions: {
            ...s.activeSessions,
            [roomId]: { ...s.activeSessions[roomId], drState: newState }
          }
        }))

        const content = new TextDecoder().decode(plaintext)
        let parsedContent = content
        let fileData = {}

        {
          const { isCoverPayload } = await import('@lib/coverTraffic')
          if (isCoverPayload(content)) return
        }

        if (content.startsWith('{')) {
          try {
            const data = JSON.parse(content)
            if (data.type === 'file') {
              parsedContent = data.text || ''
              fileData = extractBurnerFileData(data)
            }
          } catch (e) {
            logger.warn('Failed to parse message JSON:', e)
          }
        }

        const currentUser = useAuthStore.getState().user
        const storedHostId = get().hostUserId

        let isHost = false
        if (currentUser) {
          if (storedHostId) {
            isHost = currentUser.id === storedHostId
          } else {
            isHost = true
          }
        }

        const msg: BurnerMessage = {
          id: Date.now().toString(),
          senderId: isHost ? 'guest' : 'host',
          content: parsedContent,
          createdAt: new Date().toISOString(),
          ...fileData
        }

        if (isHost) {
          const { useMessageStore } = await import('./message')
          const mainMsg = {
            id: msg.id,
            conversationId: roomId,
            senderId: 'guest_user',
            content: msg.content,
            createdAt: msg.createdAt,
            updatedAt: msg.createdAt,
            isSilent: false,
            isEdited: false,
            isViewOnce: false,
            isViewed: false,
            ...fileData
          }
          const { asMessageId, asConversationId, asUserId } = await import('@nyx/shared')
          const mainMsgTyped: import('@nyx/shared').Message = {
            ...mainMsg,
            id: asMessageId(mainMsg.id),
            conversationId: asConversationId(mainMsg.conversationId),
            senderId: asUserId(mainMsg.senderId)
          }
          useMessageStore.getState().addOptimisticMessage(roomId, mainMsgTyped)

          const { useConversationStore } = await import('./conversation')
          useConversationStore.getState().updateConversationLastMessage(roomId, mainMsgTyped)
        }

        set((s) => ({ messages: [...s.messages, msg] }))
      } catch (e) {
        logger.error('Burner decrypt failed:', e)
      }
    })
  },

  destroyBurnerSession: async (roomId: string) => {
    localStorage.setItem('burned_' + roomId, 'true')

    set((s) => {
      const newSessions = { ...s.activeSessions }
      delete newSessions[roomId]
      return { activeSessions: newSessions }
    })

    const { useConversationStore } = await import('./conversation')
    await useConversationStore.getState().deleteConversation(roomId)

    const { useMessageStore } = await import('./message')
    useMessageStore.getState().clearMessagesForConversation(roomId)

    if (!transportClient.connected) {
      connectSocket()
      await waitForTransportConnected(3000)
    }
    if (transportClient.connected) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000)
        transportClient.sendEvent('burner:destroy', { roomId }, () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }

    window.location.hash = ''
    if (window.location.pathname.includes('/drop')) {
      window.location.href = '/chat'
    }
  }
}))

export async function generateBurnerLink(): Promise<string> {
  const sodium = await getSodiumLib()

  const authStore = useAuthStore.getState()
  const myUserId = authStore.user?.id

  if (!myUserId) throw new Error('User not authenticated')

  const { useConnectionStore } = await import('@store/connection')
  const devices = await useConnectionStore.getState().fetchMyDevices()
  const currentDevice = devices.find((d) => d.isCurrent)
  if (!currentDevice) throw new Error('Could not determine current device ID')
  const myDeviceId = currentDevice.id

  const myPqKeys = await authStore.getPqEncryptionKeyPair()
  const myPqPkB64 = sodium.to_base64(myPqKeys.publicKey, sodium.base64_variants.URLSAFE_NO_PADDING)

  const { roomId } = await api<{ roomId: string }>('/api/burner/rooms', {
    method: 'POST',
    body: JSON.stringify({ deviceId: myDeviceId, pqPk: myPqPkB64 })
  })

  return `${window.location.origin}/drop/#${roomId}:${myUserId}:${myDeviceId}:${encodeURIComponent(myPqPkB64)}`
}
