// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import './zodSetup'
import { Buffer } from 'buffer'
window.Buffer = Buffer

import './i18n'
import React from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { registerServiceWorker } from '@lib/serviceWorkerRegistration'
import { setAuthFailureHandler } from '@lib/api'
import { clientVersionHeaders } from '@lib/clientVersion'
import { useAuthStore } from '@store/auth'
import { installOtpkMidSessionRefill } from '@utils/crypto'
import { installFormA11y } from '@lib/formA11y'
import { createLogger } from '@lib/logger'

const globalLog = createLogger('Global')

function initWebMCP(): void {
  if (typeof navigator === 'undefined' || !('modelContext' in navigator)) return

  try {
    const mc = (
      navigator as unknown as { modelContext: { provideContext: (ctx: unknown) => void } }
    ).modelContext

    mc.provideContext({
      tools: [
        {
          name: 'search_users',
          description: 'Search for users by username hash to start a conversation',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Username hash to search for' }
            },
            required: ['query']
          },
          execute: async (args: { query: string }) => {
            const raw = args.query.trim()
            const isHash = /^[A-Za-z0-9_-]{43}$/.test(raw) || /^[a-f0-9]{64}$/i.test(raw)
            const query = isHash
              ? raw
              : await (await import('./lib/crypto-worker-proxy')).hashUsername(raw)
            const response = await fetch('/api/users/search?q=' + encodeURIComponent(query), {
              credentials: 'include',
              headers: clientVersionHeaders()
            })
            return response.json()
          }
        },
        {
          name: 'get_messages',
          description: 'Get messages from a specific conversation',
          inputSchema: {
            type: 'object',
            properties: {
              conversationId: {
                type: 'string',
                description: 'Conversation ID to fetch messages from'
              },
              limit: { type: 'integer', description: 'Max messages to return', default: 50 }
            },
            required: ['conversationId']
          },
          execute: async (args: { conversationId: string; limit?: number }) => {
            const { shadowVault } = await import('./lib/shadowVaultDb')
            const items = await shadowVault.getMessagesByConversation(
              args.conversationId,
              args.limit ?? 50
            )
            return { items, hasMore: false, nextCursor: null }
          }
        },
        {
          name: 'get_system_status',
          description: 'Check the current system status and any active banners',
          inputSchema: {
            type: 'object',
            properties: {}
          },
          execute: async () => {
            const response = await fetch('/api/system/status', {
              credentials: 'include',
              headers: clientVersionHeaders()
            })
            return response.json()
          }
        }
      ]
    })

    globalLog.info('[WebMCP] Tools registered with navigator.modelContext')
  } catch (e) {
    globalLog.debug('[WebMCP] Not available:', e)
  }
}

if (typeof window !== 'undefined') {
  setTimeout(initWebMCP, 2000)
}

if (typeof window !== 'undefined') {
  const insignia = `
  ███╗   ██╗██╗   ██╗██╗  ██╗
  ████╗  ██║╚██╗ ██╔╝╚██╗██╔╝
  ██╔██╗ ██║ ╚████╔╝  ╚███╔╝ 
  ██║╚██╗██║  ╚██╔╝   ██╔██╗ 
  ██║ ╚████║   ██║   ██╔╝ ██╗
  ╚═╝  ╚═══╝   ╚═╝   ╚═╝  ╚═╝
  
  ZERO-KNOWLEDGE MESSENGER
  Powered by NYX Core Architecture.
  License: AGPL-3.0-only
  `

  setTimeout(() => {
    console.log(
      `%c${insignia}`,
      'color: #00ffcc; font-family: monospace; font-weight: bold; text-shadow: 0 0 5px #00ffcc;'
    )
    console.log(
      '%c⚠️ SECURITY WARNING: If you are not the admin, someone might be trying to execute a Self-XSS attack. If you are an auditor, welcome to the Enigma.',
      'color: red; font-weight: bold; font-size: 14px;'
    )
  }, 1000)
}

window.onerror = function (message, source, lineno, colno) {
  globalLog.error('Uncaught error:', message, 'at', source, lineno + ':' + colno)
}

window.addEventListener('unhandledrejection', function (event) {
  globalLog.error('Unhandled Promise rejection:', event.reason)
})

setAuthFailureHandler(async () => {
  const { isBootstrapping, logout } = useAuthStore.getState()
  if (!isBootstrapping) {
    await logout()
  }
})

if (!import.meta.env.VITE_APP_SECRET) {
  const errorMessage =
    'FATAL: VITE_APP_SECRET is not defined in the environment. This is required for key encryption.'
  if (import.meta.env.PROD) {
    throw new Error(errorMessage)
  } else {
    globalLog.warn(`[Config] ${errorMessage}`)
  }
}

if (navigator.storage && navigator.storage.persist) {
  navigator.storage
    .persist()
    .then((persistent) => {
      if (persistent) {
        globalLog.info('Storage will not be cleared except by explicit user action.')
      } else {
        globalLog.warn('Storage may be cleared by the UA under storage pressure.')
      }
    })
    .catch((err) => {
      globalLog.warn('Persistent storage request rejected (best-effort, ignored):', err)
    })
}

import { HelmetProvider } from 'react-helmet-async'
import i18n from './i18n'

async function bootstrap() {
  try {
    if (!i18n.isInitialized) {
      await new Promise<void>((resolve) => {
        i18n.on('initialized', () => resolve())
        i18n.on('failedLoading', () => resolve())
      })
    }
  } catch (_e) {}
  installOtpkMidSessionRefill()
  installFormA11y()
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <HelmetProvider>
        <App />
      </HelmetProvider>
    </React.StrictMode>
  )
}

bootstrap()

registerServiceWorker()
