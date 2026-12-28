// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/*
 * Injects the entry module AFTER the first paint.
 *
 * Why: the loader is already inline in index.html, but a `type="module"` entry script
 * runs before paint on a document this small — on the sim stack (Moto G / Slow 4G)
 * render delay was 5,910 ms while TTFB was 476 ms. Two `requestAnimationFrame` calls
 * make the browser paint the loader first (the first rAF is the next frame, the second
 * runs after that frame is painted).
 *
 * A separate file, not inline, because the production CSP forbids
 * `script-src 'unsafe-inline'` (same note in boot-theme.js). The Vite chunk preload
 * still runs, so the entry module comes from the HTTP cache when injected here.
 */
(function () {
  if (window.performance && typeof performance.mark === 'function') {
    performance.mark('nyx:boot:start');
  }
  var el = document.currentScript;
  var src = el && el.getAttribute('data-nyx-entry');
  if (!src) return;

  var load = function () {
    var script = document.createElement('script');
    script.type = 'module';
    script.src = src;
    document.head.appendChild(script);
  };

  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(function () {
      window.requestAnimationFrame(load);
    });
  } else {
    load();
  }
})();
