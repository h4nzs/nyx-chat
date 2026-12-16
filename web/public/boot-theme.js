// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/*
 * Applies the saved theme BEFORE the first paint so the loader/theme-color does not
 * flash to the OS preference. An external file (not inline) because the production CSP
 * forbids `script-src 'unsafe-inline'`.
 *
 * Source of truth: the zustand persist store `theme-storage` (see store/theme.ts).
 */
(function () {
  var theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';

  try {
    var raw = localStorage.getItem('theme-storage');
    var saved = raw ? JSON.parse(raw) : null;
    var stored = saved && saved.state ? saved.state.theme : null;
    if (stored === 'light' || stored === 'dark') theme = stored;
  } catch (e) {
    /* localStorage corrupt/blocked → follow the OS preference */
  }

  var root = document.documentElement;
  root.classList.add(theme);
  root.style.colorScheme = theme;
  root.setAttribute('data-boot-theme', theme);

  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'dark' ? '#0f172a' : '#f0f2f5';
})();
