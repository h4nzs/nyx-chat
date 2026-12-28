// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { compression } from 'vite-plugin-compression2'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { createRequire } from 'module'
import packageJson from './package.json' with { type: 'json' }

const require = createRequire(import.meta.url)

const sqliteOpfsProxyPath =
  require.resolve('@aztec-labs/sqlite3mc-wasm/vendor/jswasm/sqlite3-opfs-async-proxy.js')

// WebKit 27.2 delays/wakes Atomics.waitAsync unreliably; use the proxy's blocking fallback.
function patchedSqliteOpfsProxy(): string {
  const source = readFileSync(sqliteOpfsProxyPath, 'utf8')
  const waitAsyncProbe = 'const hasWaitAsync = !!Atomics.waitAsync;'
  if (!source.includes(waitAsyncProbe)) {
    throw new Error('sqlite3-opfs-async-proxy.js: waitAsync probe not found')
  }
  return source.replace(waitAsyncProbe, 'const hasWaitAsync = false;')
}

function sqliteOpfsProxyAsset(): Plugin {
  let outDir: string | undefined
  return {
    name: 'nyx-sqlite-opfs-proxy',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      if (!outDir || !existsSync(outDir)) return
      const copyInto = (directory: string) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const fullPath = path.join(directory, entry.name)
          if (entry.isDirectory()) {
            copyInto(fullPath)
          } else if (entry.name.startsWith('sqlite.worker-') && entry.name.endsWith('.js')) {
            writeFileSync(
              path.join(directory, 'sqlite3-opfs-async-proxy.js'),
              patchedSqliteOpfsProxy()
            )
          }
        }
      }
      copyInto(outDir)
    }
  }
}

function paintFirstEntry(): Plugin {
  return {
    name: 'nyx-paint-first-entry',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml(html) {
      return html.replace(
        /<script type="module" crossorigin src="([^"]+)"><\/script>/,
        (_match, entrySrc: string) =>
          `<script src="/boot-app.js" data-nyx-entry="${entrySrc}"></script>`
      )
    }
  }
}

export default defineConfig(({ mode }) => {
  const isTest = mode === 'test'
  const apiProxyTarget = process.env.NYX_E2E_API_PROXY_TARGET || 'http://localhost:4000'
  const ohttpRelayTarget = process.env.NYX_OHTTP_RELAY_PROXY_TARGET || 'http://127.0.0.1:4100'
  const ohttpRelayRewrite =
    process.env.NYX_OHTTP_RELAY_PROXY_KEEP_PATH === '1'
      ? undefined
      : (proxyPath: string) => proxyPath.replace(/^\/api\/ohttp\/relay/, '/relay')
  const sqliteOpfsHeaders = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'cross-origin'
  }

  return {
    plugins: [
      sqliteOpfsProxyAsset(),
      paintFirstEntry(),
      tailwindcss(),
      react(),
      compression({
        algorithm: 'brotliCompress',
        exclude: [/\.(br)$/, /\.(gz)$/]
      }),
      compression({
        algorithm: 'gzip',
        exclude: [/\.(br)$/, /\.(gz)$/]
      }),
      VitePWA({
        strategies: 'injectManifest',
        srcDir: 'src',
        filename: 'sw.ts',
        registerType: 'autoUpdate',
        injectRegister: 'script-defer',
        devOptions: {
          enabled: false,
          type: 'module'
        },
        injectManifest: {
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
          globPatterns: ['**/*.js', '**/*.css', '**/*.html', '**/*.ico', '**/*.png', '**/*.mjs'],
          globIgnores: ['**/*.wasm', '**/locales/**']
        },
        manifest: {
          id: '/',
          name: 'Nyx Chat',
          short_name: 'Nyx',
          description: 'Zero-knowledge, post-quantum encrypted messenger.',
          theme_color: '#0f172a',
          background_color: '#0f172a',
          display: 'standalone',
          display_override: ['standalone'],
          orientation: 'portrait',
          start_url: '/',
          scope: '/',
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
              src: 'pwa-maskable-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable'
            }
          ]
        }
      })
    ],

    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, 'src'),
        '@components': path.resolve(import.meta.dirname, './src/components'),
        '@store': path.resolve(import.meta.dirname, './src/store'),
        '@utils': path.resolve(import.meta.dirname, './src/utils'),
        '@lib': path.resolve(import.meta.dirname, './src/lib'),
        '@pages': path.resolve(import.meta.dirname, './src/pages'),
        '@hooks': path.resolve(import.meta.dirname, './src/hooks'),
        '@services': path.resolve(import.meta.dirname, './src/services'),
        '@tests': path.resolve(import.meta.dirname, './src/tests')
      }
    },

    optimizeDeps: {
      include: [
        'libsodium-wrappers',
        'workbox-core',
        'workbox-precaching',
        'workbox-routing',
        // Lazy KDF worker imports these on first registration; prebundle them or Vite reloads the page mid-test.
        '@scure/bip39',
        '@scure/bip39/wordlists/english.js'
      ],
      exclude: ['@aztec-labs/sqlite3mc-wasm']
    },
    define: {
      ...(isTest ? {} : { 'global.Buffer': ['buffer', 'Buffer'] }),
      __APP_VERSION__: JSON.stringify(packageJson.version)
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
          rewrite: ohttpRelayRewrite
        },
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true,
          secure: false
        },
        '/uploads': {
          target: apiProxyTarget,
          changeOrigin: true,
          secure: false
        },
        '/socket.io': {
          target: apiProxyTarget,
          changeOrigin: true,
          ws: true
        }
      }
    },
    preview: {
      allowedHosts: true as const,
      headers: sqliteOpfsHeaders,
      port: 4173,
      proxy: {
        '/api/ohttp/relay': {
          target: ohttpRelayTarget,
          changeOrigin: true,
          secure: false,
          rewrite: ohttpRelayRewrite
        },
        '/api': {
          target: 'http://localhost:4000',
          changeOrigin: true,
          secure: false
        },
        '/uploads': {
          target: 'http://localhost:4000',
          changeOrigin: true,
          secure: false
        },
        '/socket.io': {
          target: 'http://localhost:4000',
          changeOrigin: true,
          ws: true
        }
      }
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules')) {
              if (id.includes('@simplewebauthn')) {
                return 'feature-passkey'
              }
              if (id.includes('@scure/bip39')) {
                return 'feature-bip39'
              }
              if (id.includes('wavesurfer.js')) {
                return 'feature-audio'
              }
              if (id.includes('react-sketch-canvas') || id.includes('react-advanced-cropper')) {
                return 'feature-editor'
              }
              if (id.includes('emoji-picker-react')) {
                return 'feature-emoji'
              }

              if (
                /[\\/]node_modules[\\/](react|react-dom|react-router-dom|scheduler)[\\/]/.test(id)
              ) {
                return 'core-react'
              }
              if (id.includes('zustand') || id.includes('idb')) {
                return 'core-data'
              }
              if (id.includes('i18next')) {
                return 'core-i18n'
              }

              if (id.includes('libsodium') || id.includes('hash-wasm')) {
                return 'engine-crypto'
              }
            }
          }
        }
      },
      chunkSizeWarningLimit: 1000
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: './src/SetupTests.ts',
      exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/.cache/**'],
      coverage: {
        provider: 'v8',
        reporter: ['text', 'json-summary', 'html', 'lcov'],
        reportsDirectory: './coverage',
        reportOnFailure: true,
        include: ['src/**/*.{ts,tsx}'],
        exclude: [
          'src/**/*.d.ts',
          'src/**/__tests__/**',
          'src/**/*.test.*',
          'src/**/generated/**',
          'src/**/dist/**'
        ],
        thresholds: {
          lines: 0,
          functions: 0,
          branches: 0,
          statements: 0,
          'src/lib/spqr*.ts': { lines: 90, branches: 66 },
          'src/lib/kt*.ts': { lines: 58, branches: 46 },
          'src/lib/group*.ts': { lines: 45, branches: 41 },
          'src/lib/privacy*.ts': { lines: 52, branches: 56 },
          'src/lib/keychainDb.ts': { lines: 30, branches: 21 },
          'src/lib/messagePipeline.ts': { lines: 2, branches: 3 }
        }
      }
    }
  }
})
