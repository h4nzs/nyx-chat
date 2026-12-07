import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite';
import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { compression } from 'vite-plugin-compression2';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';
import { createRequire } from 'module';
import packageJson from './package.json' with { type: 'json' };

// Bikin fungsi 'require' palsu karena kita di environment Module (ESM)
const require = createRequire(import.meta.url);

// [docs/43 §43.11.6] Worker SQLite memuat proxy OPFS lewat URL relatif
// (`sqlite3-opfs-async-proxy.js`) terhadap `import.meta.url`. Di dev file itu
// disajikan langsung dari paket; saat build Vite hanya meng-emit worker + wasm,
// jadi proxy harus ikut disalin ke direktori worker.
const sqliteOpfsProxyPath = require.resolve(
  '@aztec-labs/sqlite3mc-wasm/vendor/jswasm/sqlite3-opfs-async-proxy.js',
);

function sqliteOpfsProxyAsset(): Plugin {
  let outDir: string | undefined;
  return {
    name: 'nyx-sqlite-opfs-proxy',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      if (!outDir || !existsSync(outDir)) return;
      const copyInto = (directory: string) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const fullPath = path.join(directory, entry.name);
          if (entry.isDirectory()) {
            copyInto(fullPath);
          } else if (
            entry.name.startsWith('sqlite.worker-') && entry.name.endsWith('.js')
          ) {
            copyFileSync(
              sqliteOpfsProxyPath,
              path.join(directory, 'sqlite3-opfs-async-proxy.js'),
            );
          }
        }
      };
      copyInto(outDir);
    },
  };
}

/**
 * [PERF 2026-12-07] Cat loader dulu, jalankan aplikasi sesudahnya.
 *
 * Loader (`#initial-loader`) sudah ada di HTML inline, tetapi skrip entri
 * `type="module"` tetap dieksekusi sebelum paint pertama pada dokumen sekecil
 * ini — terukur di stack sim (Moto G, Slow 4G): FCP/LCP 6,4 s dengan 5,9 s
 * di antaranya "render delay", bukan TTFB. Entri dipindah ke `boot-app.js`
 * (eksternal, karena CSP produksi melarang `script-src 'unsafe-inline'`) yang
 * menyuntikkan modul entri setelah dua `requestAnimationFrame` — yaitu setelah
 * loader terlihat. Preload 41 chunk tetap jalan, jadi modul entri mendarat dari
 * cache saat disuntikkan; yang hilang hanya "menunggu eksekusi 1 MB JS sebelum
 * pengguna melihat apa pun".
 */
function paintFirstEntry(): Plugin {
  return {
    name: 'nyx-paint-first-entry',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml(html) {
      return html.replace(
        /<script type="module" crossorigin src="([^"]+)"><\/script>/,
        (_match, entrySrc: string) =>
          `<script src="/boot-app.js" data-nyx-entry="${entrySrc}"></script>`,
      );
    },
  };
}

export default defineConfig(({ mode }) => {
  const isTest = mode === 'test';
  // [E2E OHTTP] Target proxy bisa di-override supaya stack uji OHTTP berjalan di
  // port sendiri (lihat playwright.ohttp.config.ts) tanpa menyentuh dev server
  // 4000 yang mungkin sedang dipakai. Default tetap 4000.
  const apiProxyTarget = process.env.NYX_E2E_API_PROXY_TARGET || 'http://localhost:4000';
  // [docs/37 P7] Relay OHTTP proses terpisah (nyx-ohttp-relay). Sama seperti
  // nginx (`location = /api/ohttp/relay`), path ini HARUS di atas '/api' agar
  // tidak tertelan proxy API — kalau tertelan, jawabannya 404 OHTTP_RELAY_EXTERNAL.
  const ohttpRelayTarget = process.env.NYX_OHTTP_RELAY_PROXY_TARGET || 'http://127.0.0.1:4100';
  // [E2E OHTTP] Relay proses terpisah melayani `POST /relay` (nginx membuang
  // prefix `/api/ohttp`). Tetapi `OHTTP_TOKEN_MODE=off` MEWAJIBKAN relay hidup di
  // proses API — hanya di sana ia bisa mencetak token sesi — sehingga route-nya
  // `/api/ohttp/relay`. Stack uji menyalakan `NYX_OHTTP_RELAY_PROXY_KEEP_PATH=1`
  // supaya proxy tidak membuang prefix itu; tanpa ini request mendarat di
  // `POST /relay` milik API dan dijawab 404 `Cannot POST /relay`.
  const ohttpRelayRewrite =
    process.env.NYX_OHTTP_RELAY_PROXY_KEEP_PATH === '1'
      ? undefined
      : (proxyPath: string) => proxyPath.replace(/^\/api\/ohttp\/relay/, '/relay');
  // [docs/43 §43.11.3] VFS SQLite `opfs` butuh SharedArrayBuffer, jadi dokumen
  // HARUS cross-origin isolated. Sejak Dexie dilepas (B3) tidak ada lagi jalur
  // cadangan, jadi header ini selalu dipasang di dev — sama seperti produksi
  // (`ops/nginx/nyx.conf`). Sebelumnya opt-in `NYX_SQLITE_OPFS=1`, dan suite
  // E2E default tanpa header itu gagal total (`sqlite3mc_vfs_create` rc 12).
  const sqliteOpfsHeaders = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    // [nightly 45151288651] WebKit menolak worker dev-client Vite
    // (`/@fs/.../vite/dist/client/env.mjs`) di bawah COEP tanpa CORP:
    // "Worker load was blocked by Cross-Origin-Embedder-Policy" lalu
    // "Importing a module script failed", sehingga halaman tidak pernah siap
    // dan registrasi menunggu 180 dtk. Aset produksi sudah terkemas; header ini
    // hanya untuk dev/preview dan membuat worker dev-client lolos COEP.
    'Cross-Origin-Resource-Policy': 'cross-origin',
  };

  return {
  plugins: [
    sqliteOpfsProxyAsset(),
    paintFirstEntry(),
    tailwindcss(),
    react(),
    // 1. Kompresi Brotli (Terbaik untuk Browser Modern)
    compression({
      algorithm: 'brotliCompress',
      exclude: [/\.(br)$/, /\.(gz)$/],
    }),
    // 2. Kompresi Gzip (Fallback untuk Browser Lama)
    compression({
      algorithm: 'gzip',
      exclude: [/\.(br)$/, /\.(gz)$/],
    }),
    VitePWA({
      strategies: 'injectManifest', // Kita pakai custom SW
        srcDir: 'src',
        filename: 'sw.ts',
        registerType: 'autoUpdate',
        injectRegister: 'script-defer',
        // [BUG 2026-12-02] SW dev mengintersepsi modul lazy Vite
        // (`/src/components/ConfirmModal.tsx` → "No route found"), jadi modal
        // konfirmasi (Emergency Eject) tidak pernah muncul. `registerServiceWorker`
        // juga sudah menolak registrasi saat `!PROD`; PWA hanya diuji lewat
        // `playwright.pwa.config.ts` terhadap `vite build` + `preview`.
        devOptions: {
          enabled: false,
          type: 'module',
        },
        injectManifest: {
          // Naikkan limit ke 5 MB (5 * 1024 * 1024)
          // Defaultnya cuma 2 MB, sedangkan libsodium bikin bundle jadi besar
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024, 
          globPatterns: [
            '**/*.js',
            '**/*.css',
            '**/*.html',
            '**/*.ico',
            '**/*.png',
            '**/*.mjs',
            // [docs/33 §33.10] Modul WASM jalur v2 (`spqr-*.wasm`, 506 KiB) dan
            // verifier KT (`keytrans-*.wasm`) ikut di-precache supaya keduanya
            // tersedia offline sejak install, bukan mengandalkan cache HTTP
            // yang bisa di-revalidate. Biaya: install PWA bertambah ±0,8 MB.
            '**/*.wasm',
            '**/*.json'
          ],
        },
        manifest: {
          name: 'Nyx Chat',
          short_name: 'Nyx',
          description: 'Zero-knowledge, post-quantum encrypted messenger.',
          // Harus sama dengan `theme-color` di index.html dan latar loader
          // (#0f172a): manifest yang berbeda membuat status bar Android dan
          // splash screen standalone berganti warna tepat saat app tampil.
          theme_color: '#0f172a',
          background_color: '#0f172a',
          display: 'standalone', // Hapus browser UI (Address bar)
          orientation: 'portrait',
          start_url: '/',
          icons: [
            {
              src: 'pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png'
            },
            {
              src: 'pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png'
            },
            {
              // Berkas terpisah: safe zone maskable (ink ≤ 80% kanvas) berbeda
              // dari ikon `any` (padding 0.17), jadi tidak boleh satu berkas.
              src: 'pwa-maskable-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable' // Icon bulat/kotak adaptif (Android 12+)
            }
          ]
        }
      })
    ],

  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, "src"),
      '@components': path.resolve(import.meta.dirname, './src/components'),
      '@store': path.resolve(import.meta.dirname, './src/store'),
      '@utils': path.resolve(import.meta.dirname, './src/utils'),
      '@lib': path.resolve(import.meta.dirname, './src/lib'),
      '@pages': path.resolve(import.meta.dirname, './src/pages'),
      '@hooks': path.resolve(import.meta.dirname, './src/hooks'),
      '@services': path.resolve(import.meta.dirname, './src/services'),
      '@tests': path.resolve(import.meta.dirname, './src/tests'),
      'libsodium-wrappers': require.resolve('libsodium-wrappers'),
    },
  },

  optimizeDeps: {
    // Paksa Vite untuk tidak meng-optimasi libsodium-wrappers
    // Ini memperbaiki error "Could not resolve ./libsodium.mjs"
    include: [
      'libsodium-wrappers',
      // [E2E storage] Ketiga paket ini baru ditemukan saat runtime (jalur
      // worker/SW), dan dep optimizer lalu mengirim full-reload beberapa detik
      // setelah halaman dimuat. Di dev-server dengan cache `.vite` dingin itu
      // menghancurkan handle yang baru dipasang skrip E2E. Pre-bundle saat start
      // menghapus reload-nya; tidak berpengaruh ke build produksi.
      'workbox-core',
      'workbox-precaching',
      'workbox-routing',
    ],
    // [docs/43 §43.11.6] Paket ini memuat `sqlite3-opfs-async-proxy.js` lewat
    // URL relatif terhadap modulnya. Dep optimizer menyalin ke `.vite/deps`
    // tanpa file proxy itu, sehingga VFS OPFS gagal dipasang.
    exclude: ['@aztec-labs/sqlite3mc-wasm'],
  },
  define: {
    // Only inject Buffer polyfill if NOT in test mode to avoid Vitest serialization crash
    ...(isTest ? {} : { 'global.Buffer': ['buffer', 'Buffer'] }),
    __APP_VERSION__: JSON.stringify(packageJson.version),
  },
  server: {
    allowedHosts: true as const,
    headers: sqliteOpfsHeaders,
    fs: {
      allow: ['..']
    },
    proxy: {
      '/api/ohttp/relay': {
        target: ohttpRelayTarget,
        changeOrigin: true,
        secure: false,
        rewrite: ohttpRelayRewrite,
      },
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
        secure: false,
      },
      '/uploads': {
        target: apiProxyTarget,
        changeOrigin: true,
        secure: false,
      },
      // Fallback WSS memakai origin aplikasi (sama seperti nginx produksi);
      // tanpa entri ini socket.io menabrak Vite dan koneksi tidak pernah jadi.
      '/socket.io': {
        target: apiProxyTarget,
        changeOrigin: true,
        ws: true,
      },
    }
  },
  // FIX: Konfigurasi untuk npm run build && npm run preview (Port 4173)
  preview: {
    allowedHosts: true as const,
    headers: sqliteOpfsHeaders,
    port: 4173,
    // Tambahkan Proxy di sini agar preview bisa bicara ke backend lokal
    proxy: {
      '/api/ohttp/relay': {
        target: ohttpRelayTarget,
        changeOrigin: true,
        secure: false,
        rewrite: ohttpRelayRewrite,
      },
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
        secure: false,
      },
      '/uploads': {
        target: 'http://localhost:4000',
        changeOrigin: true,
        secure: false,
      },
      // Fallback WSS memakai origin aplikasi (sama seperti nginx produksi);
      // tanpa entri ini socket.io menabrak Vite dan koneksi tidak pernah jadi.
      '/socket.io': {
        target: 'http://localhost:4000',
        changeOrigin: true,
        ws: true,
      },
    }
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            // Urutan PENTING: paket fitur diperiksa SEBELUM aturan react generik.
            // Path pnpm menyisipkan peer dep ke nama folder paket
            // (`emoji-picker-react@4.22.2_react@19.3.0_react-dom@19.3.0/`), jadi
            // `id.includes('react-dom')` ikut menangkap emoji-picker-react dan
            // react-pdf lalu menaruhnya di `core-react` — chunk yang di-preload
            // di halaman login. Hasilnya ~400 KB kode tak terpakai per kunjungan.

            // 1. ISOLASI FITUR RAKSASA (Hanya didownload saat fitur dipakai)
            if (id.includes('@simplewebauthn')) {
              return 'feature-passkey'; // Didownload SAAT tombol "Login with Passkey" diklik
            }
            if (id.includes('@scure/bip39')) {
              return 'feature-bip39'; // Didownload SAAT membuka menu Recovery Phrase
            }
            if (id.includes('wavesurfer.js')) {
              return 'feature-audio'; // Didownload SAAT memutar Voice Note
            }
            if (id.includes('react-sketch-canvas') || id.includes('react-advanced-cropper') || id.includes('browser-image-compression')) {
              return 'feature-editor'; // Didownload SAAT membuat Stories / Edit Foto
            }
            if (id.includes('emoji-picker-react')) {
              return 'feature-emoji'; // Didownload SAAT membuka panel Emoji
            }
            // react-pdf + pdfjs-dist SENGAJA tidak punya aturan di sini. Memberi
            // mereka nama grup membuat rolldown menarik chunk itu ke graf entry
            // (`<link rel="modulepreload">` di index.html) walau satu-satunya
            // importer adalah `FileAttachment` yang lazy. Tanpa aturan, pdfjs
            // menempel di chunk async FileAttachment dan baru diunduh saat PDF
            // dibuka. Jangan tambahkan kembali tanpa mengukur index.html.

            // 2. CORE: Wajib ada, jarang berubah, cache abadi (Sangat Cepat).
            // Cocokkan nama paket persis (`/node_modules/react/`), bukan substring.
            if (/[\\/]node_modules[\\/](react|react-dom|react-router-dom|scheduler)[\\/]/.test(id)) {
              return 'core-react';
            }
            if (id.includes('zustand') || id.includes('idb')) {
              return 'core-data';
            }
            if (id.includes('i18next')) {
              return 'core-i18n';
            }

            // 3. CRYPTO ENGINE: Berat, tapi vital untuk E2EE
            if (id.includes('libsodium') || id.includes('hash-wasm')) {
              return 'engine-crypto';
            }
            
            // Catatan: react-icons dan framer-motion sengaja TIDAK KITA MASUKKAN ke manualChunks.
            // Biarkan Vite yang memotong-motong (Tree-Shaking) ikon/animasi secara otomatis 
            // sesuai komponen yang membutuhkannya di halaman tersebut.
          }
        }
      }
    },
    chunkSizeWarningLimit: 1000,
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/SetupTests.ts',
    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/.cache/**'],
    // [docs/41 §6.1] Coverage = alat diagnosis, bukan target kosong.
    // Angka global dibiarkan 0 sampai baseline stabil; modul berisiko dikunci
    // per-glob supaya "global naik" tidak menutupi modul kritis yang tak diuji.
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'html', 'lcov'],
      reportsDirectory: './coverage',
      // Default Vitest: laporan TIDAK ditulis bila ada tes gagal. Untuk alat
      // diagnosis itu justru kebalikan dari yang dibutuhkan — run merah butuh
      // angka "sebelum vs sesudah" lebih dari run hijau.
      reportOnFailure: true,
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.d.ts',
        'src/**/__tests__/**',
        'src/**/*.test.*',
        'src/**/generated/**',
        'src/**/dist/**',
      ],
      // [docs/41 §6.1] Ini LANTAI, bukan target: angka diambil dari run
      // penuh 4 Nov 2026 (137 berkas lulus) lalu diturunkan beberapa poin supaya
      // mesin CI yang lebih lambat tidak menggagalkan run, sementara penurunan
      // nyata tetap tertangkap. Global dibiarkan 0 karena angka global (30%
      // lines) bisa naik-turun karena berkas yang sudah teruji dan justru
      // menutupi modul kritis yang tak diuji — itu yang dikunci per-glob.
      // Naikkan bertahap setiap kali tes ditambah; jangan turunkan tanpa catatan
      // di `docs/11` §11.1d (angka acuan tiap modul ada di sana).
      thresholds: {
        lines: 0,
        functions: 0,
        branches: 0,
        statements: 0,
        // Protokol ratchet v2 + parsing header/frame: paling berisiko, paling
        // teruji (5 dari 6 berkas >90% lines).
        'src/lib/spqr*.ts': { lines: 90, branches: 66 },
        // Verifier/state key transparency (pin, gossip, monitor, bundel bukti).
        'src/lib/kt*.ts': { lines: 58, branches: 46 },
        // Siklus hidup grup: era, rotasi epoch, mailbox, pseudonim.
        'src/lib/group*.ts': { lines: 45, branches: 41 },
        'src/lib/privacy*.ts': { lines: 52, branches: 56 },
        // Penyimpanan kunci lokal: 32% karena banyak jalur hanya dijalankan di
        // browser sungguhan (E2E), bukan di jsdom.
        'src/lib/keychainDb.ts': { lines: 30, branches: 21 },
        // Pipeline pesan nyaris tak tersentuh unit test (2%) — jalurnya diuji
        // E2E. Angka ini mencegahnya jadi 0 tanpa suara, bukan mengklaim aman.
        'src/lib/messagePipeline.ts': { lines: 2, branches: 3 },
        // `src/utils/crypto.ts` (3.744 baris) sengaja TIDAK dikunci: 1,2% lines
        // karena hampir semua permukaannya berjalan di crypto worker/E2E. Lantai
        // 0% hanya akan jadi hiasan; celahnya dicatat di docs/11 §11.1d.
      },
    },
  }
};
});
