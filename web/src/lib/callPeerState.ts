// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export interface CallPeerState {
  clear: () => void
  setInvitees: (ids: Iterable<string>) => void
  isInvitee: (id: string) => boolean
  markAccepted: (id: string) => void
  isAccepted: (id: string) => boolean
  forget: (id: string) => void
  exclude: (id: string) => void
  isExcluded: (id: string) => boolean
  pendingInvitees: () => string[]
  unaccepted: (ids: Iterable<string>) => string[]
  isPendingInvite: (id: string, hasConnection: boolean) => boolean
  beginKeyRequest: (id: string, now: number) => boolean
}

export function createCallPeerState(keyRequestThrottleMs: number): CallPeerState {
  const accepted = new Set<string>()
  const invitees = new Set<string>()
  const excluded = new Set<string>()
  const keyRequestTimes = new Map<string, number>()

  return {
    clear() {
      accepted.clear()
      invitees.clear()
      excluded.clear()
      keyRequestTimes.clear()
    },

    setInvitees(ids) {
      invitees.clear()
      for (const id of ids) invitees.add(id)
    },

    isInvitee(id) {
      return invitees.has(id)
    },

    markAccepted(id) {
      accepted.add(id)
    },

    isAccepted(id) {
      return accepted.has(id)
    },

    forget(id) {
      accepted.delete(id)
    },

    exclude(id) {
      excluded.add(id)
    },

    isExcluded(id) {
      return excluded.has(id)
    },

    pendingInvitees() {
      const pending: string[] = []
      for (const id of invitees) {
        if (!accepted.has(id) && !excluded.has(id)) pending.push(id)
      }
      return pending
    },

    unaccepted(ids) {
      const pending: string[] = []
      for (const id of ids) {
        if (!accepted.has(id)) pending.push(id)
      }
      return pending
    },

    isPendingInvite(id, hasConnection) {
      if (accepted.has(id) || excluded.has(id)) return false
      return hasConnection || invitees.has(id)
    },

    beginKeyRequest(id, now) {
      const last = keyRequestTimes.get(id)
      if (last !== undefined && now - last < keyRequestThrottleMs) return false
      keyRequestTimes.set(id, now)
      return true
    }
  }
}
