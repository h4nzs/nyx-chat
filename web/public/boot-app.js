/*
 * Menyuntikkan modul entri SETELAH paint pertama.
 *
 * Kenapa: loader sudah inline di index.html, tetapi skrip entri `type="module"`
 * dieksekusi sebelum paint pada dokumen sekecil ini — diukur di stack sim
 * (Moto G / Slow 4G) render delay 5.910 ms sementara TTFB hanya 476 ms.
 * Dua `requestAnimationFrame` menjamin browser sudah mengecat loader lebih dulu
 * (rAF pertama = frame berikutnya, rAF kedua = sesudah frame itu dilukis).
 *
 * File terpisah, bukan inline, karena CSP produksi melarang
 * `script-src 'unsafe-inline'` (lihat catatan yang sama di boot-theme.js).
 * Preload chunk yang dipasang Vite tetap berjalan, jadi modul entri disajikan
 * dari cache HTTP saat disuntikkan di sini.
 */
(function () {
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
