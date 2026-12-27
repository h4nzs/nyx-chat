// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { z } from 'zod'
import { createLogger } from '../lib/logger'

const logger = createLogger('store/theme')

export const ACCENT_COLORS = ['blue', 'green', 'purple', 'orange', 'red'] as const

export type AccentColor = (typeof ACCENT_COLORS)[number]

type ThemeState = {
  theme: 'light' | 'dark'
  accent: AccentColor
  toggleTheme: () => void
  setAccent: (accent: AccentColor) => void
}

const ThemeSchema = z
  .object({
    theme: z.enum(['light', 'dark']).optional(),
    accent: z.enum(['blue', 'green', 'purple', 'orange', 'red']).optional()
  })
  .passthrough()

const prefersLight =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  !window.matchMedia('(prefers-color-scheme: dark)').matches

export const useThemeStore = create<ThemeState>()(
  persist(
    (set) => ({
      theme: prefersLight ? 'light' : 'dark',
      accent: 'purple',
      toggleTheme: () =>
        set((state) => ({
          theme: state.theme === 'dark' ? 'light' : 'dark'
        })),
      setAccent: (accent) => set({ accent })
    }),
    {
      name: 'theme-storage',
      merge: (persistedState: unknown, currentState) => {
        if (!persistedState || typeof persistedState !== 'object') return currentState
        const parsed = ThemeSchema.safeParse(persistedState)
        if (parsed.success) {
          return { ...currentState, ...parsed.data }
        } else {
          logger.warn('[Zustand Persist] Corrupted theme data in localStorage, dropping...')
          return currentState
        }
      }
    }
  )
)
