// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export type DocumentTheme = 'light' | 'dark';

/**
 * Terapkan tema ke dokumen. `data-boot-theme` juga diperbarui: atribut itu
 * dipakai CSS loader di `index.html` yang lebih spesifik daripada `body`, jadi
 * membiarkannya pada nilai boot membuat latar gelap menempel setelah pindah
 * ke tema terang.
 */
export function applyDocumentTheme(theme: DocumentTheme, accent: string): void {
  const root = document.documentElement;
  root.classList.remove('light', 'dark');
  root.classList.add(theme);
  root.dataset.accent = accent;
  root.dataset.bootTheme = theme;
  root.style.colorScheme = theme;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'dark' ? '#0f172a' : '#f0f2f5';
}
