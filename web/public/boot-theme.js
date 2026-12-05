/*
 * Terapkan tema tersimpan SEBELUM paint pertama supaya loader/theme-color
 * tidak berkedip mengikuti preferensi OS. File eksternal (bukan inline) karena
 * CSP produksi melarang `script-src 'unsafe-inline'`.
 *
 * Sumber kebenaran: zustand persist `theme-storage` (lihat store/theme.ts).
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
    /* localStorage rusak/diblokir → ikuti preferensi OS */
  }

  var root = document.documentElement;
  root.classList.add(theme);
  root.style.colorScheme = theme;
  root.setAttribute('data-boot-theme', theme);

  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'dark' ? '#0f172a' : '#f0f2f5';
})();
