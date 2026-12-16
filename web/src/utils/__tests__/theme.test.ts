// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyDocumentTheme } from '../theme'

describe('applyDocumentTheme', () => {
  beforeEach(() => {
    const root = document.documentElement
    root.className = ''
    delete root.dataset.accent
    delete root.dataset.bootTheme
    root.style.colorScheme = ''

    const meta = document.createElement('meta')
    meta.name = 'theme-color'
    meta.content = '#0f172a'
    document.head.appendChild(meta)
  })

  afterEach(() => {
    document.querySelector('meta[name="theme-color"]')?.remove()
  })

  it('updates class, boot attribute, color-scheme, and meta when the theme changes', () => {
    applyDocumentTheme('dark', 'purple')
    const root = document.documentElement
    expect(root.classList.contains('dark')).toBe(true)
    expect(root.dataset.bootTheme).toBe('dark')
    expect(root.style.colorScheme).toBe('dark')
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
      '#0f172a'
    )

    applyDocumentTheme('light', 'blue')
    expect(root.classList.contains('light')).toBe(true)
    expect(root.classList.contains('dark')).toBe(false)
    expect(root.dataset.bootTheme).toBe('light')
    expect(root.dataset.accent).toBe('blue')
    expect(root.style.colorScheme).toBe('light')
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
      '#f0f2f5'
    )
  })
})
