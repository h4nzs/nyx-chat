// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand'
import type { UserId, MinimalProfile } from '@nyx/shared'
import { shouldAcceptCallKey } from '../lib/callUtils'
export type { MinimalProfile }

export type CallState = 'idle' | 'ringing' | 'calling' | 'connected'

// CALL_INIT lands before the invite signal, so an idle key is short-lived.
export const IDLE_CALL_KEY_TTL_MS = 30_000

let idleCallKeyTimer: ReturnType<typeof setTimeout> | null = null

function clearIdleCallKeyTimer() {
  if (idleCallKeyTimer) {
    clearTimeout(idleCallKeyTimer)
    idleCallKeyTimer = null
  }
}

function scheduleIdleCallKeyClear() {
  clearIdleCallKeyTimer()
  idleCallKeyTimer = setTimeout(() => {
    idleCallKeyTimer = null
    if (useCallStore.getState().callState === 'idle') {
      useCallStore.setState({ ephemeralCallKey: null })
    }
  }, IDLE_CALL_KEY_TTL_MS)
}

export interface RemoteMediaState {
  audio: boolean
  video: boolean
}

interface CallStoreState {
  callState: CallState
  remoteUsers: MinimalProfile[]
  remoteStreams: Record<string, MediaStream>
  remoteMedia: Record<string, RemoteMediaState>
  isVideoCall: boolean
  isGroupCall: boolean
  isReceivingCall: boolean
  isReconnecting: boolean
  startedAt: number | null
  localStream: MediaStream | null
  isMinimized: boolean
  ephemeralCallKey: string | null

  setCallState: (state: CallState) => void
  setIncomingCall: (
    from: UserId,
    isVideo: boolean,
    profile?: MinimalProfile,
    key?: string,
    isGroup?: boolean
  ) => void
  setOutgoingCall: (
    to: UserId | UserId[],
    isVideo: boolean,
    profile?: MinimalProfile | MinimalProfile[],
    key?: string,
    isGroup?: boolean
  ) => void
  setLocalStream: (stream: MediaStream | null) => void
  addRemoteStream: (userId: UserId, stream: MediaStream) => void
  removeRemoteStream: (userId: UserId) => void
  setRemoteMedia: (userId: UserId, state: RemoteMediaState) => void
  removeRemoteMedia: (userId: UserId) => void
  addRemoteUser: (profile: MinimalProfile) => void
  removeRemoteUser: (userId: UserId) => void
  setStartedAt: (startedAt: number | null) => void
  setReconnecting: (reconnecting: boolean) => void
  setReceivingCall: (receiving: boolean) => void
  toggleMinimize: () => void
  setMinimized: (minimized: boolean) => void
  endCall: () => void
  setCallKey: (key: string) => void
}

export const useCallStore = create<CallStoreState>((set, get) => ({
  callState: 'idle',
  remoteUsers: [],
  remoteStreams: {},
  remoteMedia: {},
  isVideoCall: false,
  isGroupCall: false,
  isReceivingCall: false,
  isReconnecting: false,
  startedAt: null,
  localStream: null,
  isMinimized: false,
  ephemeralCallKey: null,

  setCallState: (state) => {
    if (state === 'idle') {
      clearIdleCallKeyTimer()
      set({ callState: 'idle', ephemeralCallKey: null })
      return
    }
    set({ callState: state })
  },
  setLocalStream: (stream) => set({ localStream: stream }),
  toggleMinimize: () => set((state) => ({ isMinimized: !state.isMinimized })),
  setMinimized: (minimized) => set({ isMinimized: minimized }),
  setCallKey: (key) => {
    const { callState, ephemeralCallKey } = get()
    if (!shouldAcceptCallKey(callState, ephemeralCallKey, key)) return
    set({ ephemeralCallKey: key })
    if (callState === 'idle') scheduleIdleCallKeyClear()
    else clearIdleCallKeyTimer()
  },
  setStartedAt: (startedAt) => set({ startedAt }),
  setReconnecting: (reconnecting) => set({ isReconnecting: reconnecting }),
  setReceivingCall: (receiving) => set({ isReceivingCall: receiving }),

  addRemoteStream: (userId, stream) =>
    set((state) => ({ remoteStreams: { ...state.remoteStreams, [userId]: stream } })),

  removeRemoteStream: (userId) =>
    set((state) => {
      const stream = state.remoteStreams[userId]
      if (stream) {
        stream.getTracks().forEach((t) => t.stop())
      }
      const newStreams = { ...state.remoteStreams }
      delete newStreams[userId]
      return { remoteStreams: newStreams }
    }),

  setRemoteMedia: (userId, media) =>
    set((state) => ({ remoteMedia: { ...state.remoteMedia, [userId]: media } })),

  removeRemoteMedia: (userId) =>
    set((state) => {
      if (!state.remoteMedia[userId]) return state
      const next = { ...state.remoteMedia }
      delete next[userId]
      return { remoteMedia: next }
    }),

  addRemoteUser: (profile) =>
    set((state) => {
      const existing = state.remoteUsers.find((u) => u.id === profile.id)
      if (!existing) {
        return { remoteUsers: [...state.remoteUsers, profile] }
      }
      const merged: MinimalProfile = {
        ...existing,
        ...profile,
        name:
          profile.name && profile.name !== 'Unknown User'
            ? profile.name
            : existing.name || profile.name
      }
      return { remoteUsers: state.remoteUsers.map((u) => (u.id === profile.id ? merged : u)) }
    }),

  removeRemoteUser: (userId) =>
    set((state) => ({
      remoteUsers: state.remoteUsers.filter((u) => u.id !== userId)
    })),

  setIncomingCall: (from, isVideo, profile, key, isGroup) => {
    clearIdleCallKeyTimer()
    set({
      callState: 'ringing',
      remoteUsers: profile ? [profile] : [{ id: from, username: 'Unknown', name: 'Unknown User' }],
      remoteStreams: {},
      remoteMedia: {},
      isVideoCall: isVideo,
      isGroupCall: isGroup === true,
      isReceivingCall: true,
      isReconnecting: false,
      startedAt: null,
      isMinimized: false,
      ephemeralCallKey: key || null
    })
  },

  setOutgoingCall: (to, isVideo, profile, key, isGroup) => {
    clearIdleCallKeyTimer()
    const toArray = Array.isArray(to) ? to : [to]
    const profileArray = Array.isArray(profile) ? profile : profile ? [profile] : []

    const initialUsers = toArray.map((id) => {
      const existing = profileArray.find((p) => p.id === id)
      return existing || { id, username: 'Unknown', name: 'Unknown User' }
    })

    set({
      callState: 'calling',
      remoteUsers: initialUsers,
      remoteStreams: {},
      remoteMedia: {},
      isVideoCall: isVideo,
      isGroupCall: isGroup === true,
      isReceivingCall: false,
      isReconnecting: false,
      startedAt: null,
      isMinimized: false,
      ephemeralCallKey: key || null
    })
  },

  endCall: () => {
    clearIdleCallKeyTimer()
    const state = get()

    if (state.localStream) {
      state.localStream.getTracks().forEach((track) => track.stop())
    }

    Object.values(state.remoteStreams).forEach((stream) => {
      stream.getTracks().forEach((track) => track.stop())
    })

    set({
      callState: 'idle',
      remoteUsers: [],
      remoteStreams: {},
      remoteMedia: {},
      isVideoCall: false,
      isGroupCall: false,
      isReceivingCall: false,
      isReconnecting: false,
      startedAt: null,
      localStream: null,
      isMinimized: false,
      ephemeralCallKey: null
    })
  }
}))
