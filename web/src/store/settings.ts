// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { z } from 'zod'
import { createLogger } from '../lib/logger'

const logger = createLogger('store/settings')

interface SettingsState {
  privacyCloak: boolean
  setPrivacyCloak: (val: boolean) => void
  linkPreviewsEnabled: boolean
  setLinkPreviewsEnabled: (val: boolean) => void
  coverTrafficMasterEnabled: boolean
  setCoverTrafficMasterEnabled: (val: boolean) => void
  coverTrafficMaximumGroups: string[]
  setGroupCoverTraffic: (conversationId: string, enabled: boolean) => void
  ephemeralReceiptsGroups: string[]
  setGroupEphemeralReceipts: (conversationId: string, enabled: boolean) => void
}

const SettingsSchema = z
  .object({
    privacyCloak: z.boolean().optional(),
    linkPreviewsEnabled: z.boolean().optional(),
    coverTrafficMasterEnabled: z.boolean().optional(),
    coverTrafficMaximumGroups: z.array(z.string()).optional(),
    ephemeralReceiptsGroups: z.array(z.string()).optional()
  })
  .passthrough()

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      privacyCloak: false,
      setPrivacyCloak: (val) => set({ privacyCloak: val }),
      // Opt-in like Signal: sites must not be contacted until the user asks for a preview.
      linkPreviewsEnabled: false,
      setLinkPreviewsEnabled: (val) => set({ linkPreviewsEnabled: val }),
      coverTrafficMasterEnabled: true,
      setCoverTrafficMasterEnabled: (val) => set({ coverTrafficMasterEnabled: val }),
      coverTrafficMaximumGroups: [],
      setGroupCoverTraffic: (conversationId, enabled) =>
        set((s) => ({
          coverTrafficMaximumGroups: enabled
            ? Array.from(new Set([...s.coverTrafficMaximumGroups, conversationId]))
            : s.coverTrafficMaximumGroups.filter((id) => id !== conversationId)
        })),
      ephemeralReceiptsGroups: [],
      setGroupEphemeralReceipts: (conversationId, enabled) =>
        set((s) => ({
          ephemeralReceiptsGroups: enabled
            ? Array.from(new Set([...s.ephemeralReceiptsGroups, conversationId]))
            : s.ephemeralReceiptsGroups.filter((id) => id !== conversationId)
        }))
    }),
    {
      name: 'nyx-app-settings',
      merge: (persistedState: unknown, currentState) => {
        if (!persistedState || typeof persistedState !== 'object') return currentState
        const parsed = SettingsSchema.safeParse(persistedState)
        if (parsed.success) {
          return { ...currentState, ...parsed.data }
        } else {
          logger.warn('[Zustand Persist] Corrupted settings data in localStorage, dropping...')
          return currentState
        }
      }
    }
  )
)
