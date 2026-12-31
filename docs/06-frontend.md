# 06 — Frontend (Web App)

## 6.1 Tech stack

React 19, Vite 8, TypeScript (strict + `noUncheckedIndexedAccess`), Zustand v5, Tailwind v4, react-router v7, react-i18next, react-virtuoso, libsodium-wrappers (WASM, in a Web Worker), `@noble/post-quantum`, `vite-plugin-pwa`.

## 6.2 Boot sequence

1. `main.tsx`: `import './zodSetup'` (Zod jitless — must stay first) → `Buffer` polyfill → `import './i18n'` → `bootstrap()` waits for i18n `initialized` (or `failedLoading`) → renders `<App/>` → `registerServiceWorker()`.
2. `App.tsx`: calls `initSocketListeners()` at module load; its effect runs `bootstrap()` from the auth store (session check, silent refresh, logout on failure). Routes are `React.lazy`; global modals are lazy with their own boundaries.
3. After login (and only after login), modal chunks are preloaded on idle.
4. `main.tsx` also installs `setAuthFailureHandler`, the OTPK mid-session refill hook, form a11y, storage persistence request, and an optional WebMCP tool registration (2 s delay).

## 6.3 State — 22 Zustand stores

| Store | Responsibility |
|---|---|
| `auth.ts` | User, tokens, key unlock (`hasRestoredKeys`, `isUnlocking`), login/register/recover, auto-unlock, panic handling |
| `message.ts` | Message state per conversation, send/receive, optimistic updates, reactions, selection, offline queue |
| `conversation.ts` | Conversation list, participants, metadata, sync |
| `messageInput.ts` | Composer state: staged files, expiring, view-once, reply, edit, link preview |
| `presence.ts` | Online users, typing indicators |
| `connection.ts` | Transport status, known device records, reconnect scheduling |
| `profile.ts` | Decrypted profile cache |
| `keychain.ts` | Keychain revision counter (invalidates cached keys) |
| `burner.ts` | Burner chat sessions |
| `story.ts` | Stories state |
| `notification.ts` | Push/notification prefs |
| `settings.ts` | User settings (persisted) |
| `theme.ts` | Theme/accent (persisted) |
| `modal.ts` | Global modal flags (profile, password prompt, chat info, system init) |
| `callStore.ts` | WebRTC call state |
| `clientVersionGate.ts` | Client version gate status (426 `too-old`/`version-required`, `dismissed`) |
| `commandPalette.ts` | Command palette |
| `contextMenu.ts` | Right-click menu state |
| `dynamicIsland.ts` | Activity notifications |
| `messageSearch.ts` | Message search (FTS5 trigram over encrypted SQLite) |
| `verification.ts` | Safety-number verification status |
| `systemStore.ts` | System status/maintenance banner |

Rules: prefer granular selectors (`useShallow`), never call `set()` in loops (batch instead), and keep `messages` out of Virtuoso `itemContent` deps (reads via latest-value ref).

## 6.4 Rendering hot path

- Message list: `react-virtuoso` + `memo(MessageItem)` / `memo(MessageBubble)` / `memo(MarkdownMessage)`. Row identity via `computeItemKey` (temp vs server id).
- Profile enrichment is O(n+m) via a userId map — don't reintroduce per-message `Object.keys().find()`.
- Decryption happens once per message (worker round-trip), results persist to the Shadow Vault — UI re-renders reuse stored plaintext.

## 6.5 Storage layer

| Store | Purpose |
|---|---|
| SQLite over OPFS (`storage/schema.ts`, `sqliteStores.ts`, `sqliteMessages.ts`, `appStorage.ts`) | Messages vault, keychain tables, story keys, offline queue, profile cache, FTS5 search index |
| OPFS (`opfsStorage.ts`) | Encrypted attachment cache (500 MB total, oldest trimmed first) |
| `blobCache.ts` (RAM) | Decrypted `blob:` URLs for media rendering |
| `sessionStorage` | Scoped auto-unlock key + readiness flag, one-shot registration/update markers |
| `localStorage` | `user`, `deviceId`, installation id, push flag, OHTTP config pins, refresh-tab lock, settings |

Keychain writes go through a global write queue (`enqueueWrite` in `keychainDb.ts`).

### Lazy-chunk & modal Suspense pattern

**Boundary layout (don't put them together again).** Pages are `React.lazy` under one `<Suspense fallback={<LoadingScreen/>}>` that wraps ONLY the routes tree. Each lazy global modal (UserInfoModal, PasswordPromptModal, ChatInfoModal, DynamicIsland, CommandPalette, ContextMenu, CallOverlay, SystemInitModal) gets its OWN `<Suspense fallback={null}>` boundary (the `ModalSuspense` helper in `App.tsx`). `ConfirmModal` is imported eagerly into the main bundle because its lazy Suspense path failed to mount.

**Why:** with a single shared boundary, opening any modal whose chunk wasn't loaded yet replaced the ENTIRE app (routes included) with the full-screen LoadingScreen — the user saw a blink "like a DOM refresh" (first right-click → ContextMenu was the visible case). With per-modal boundaries, a suspending modal never disturbs the surrounding app; only that modal is briefly absent.

**Preload (two layers):**
- `utils/modalPreload.ts` (`preloadOnIdle`) — warms the 8 lazy modal chunks after login on idle (`requestIdleCallback`, 3 s timeout, sequential queue) so in the normal path Suspense never suspends at all.
- `lib/prefetch.ts` (`prefetchAppChunks`) — after login/registration/bootstrap, warms hot components (ConfirmModal, ContextMenu, Lightbox, UserInfoModal, ChatInfoModal, SearchMessages, CommandPalette), pages/panels (Settings, Profile, KeyManagement, SessionManager, Connect, GroupInfoPanel, UserInfoPanel, PasswordPromptModal, CreateGroupChat, EditGroupInfoModal, StoryViewer), and utilities (opfsStorage, blobCache, safetyNumber, dompurify) in idle batches of 3, skipped when Save-Data or slow 2G is detected.

Both fail silently on error and degrade to plain on-demand loading. When adding a new lazy global modal: add it to `App.tsx` (lazy import + its own `ModalSuspense` + entry in `MODAL_PRELOADERS`) and to `lib/prefetch.ts`. Never render a global modal inside the routes-level Suspense boundary.

## 6.6 i18n

- Locales: `public/locales/{en,es,id,pt-BR}`, 6 runtime namespaces: `common, auth, errors, chat, settings, modals`.
- Config (`i18n.ts`): `load: 'languageOnly'` (en-US → en), `fallbackLng: 'en'`, `react.useSuspense: false`, `defaultNS: 'common'`, `partialBundledLanguages: true`, `documentElement.lang` follows `languageChanged`.
- **Adding a key requires adding it to all four languages** — otherwise the console spams `missingKey`.
- Extra locale files (`help.json`, `landing.json`, `privacy.json`) belong to the marketing site flow and are not loaded by the app.

## 6.7 PWA / Service worker

- `vite-plugin-pwa` (injectManifest) + `web/src/sw.ts`: `precacheAndRoute` over the app shell, `skipWaiting`/`clientsClaim`, `cleanupOutdatedCaches`, and a navigation fallback to `/index.html` that denies `/api`, `/api-docs`, `/.well-known/`, `/uploads/`. **No `/api` runtime caching** (privacy-first, by design).
- Push notifications show generic content; E2EE decryption happens app-side. The SW also forwards `PUSH_VERIFY` challenges to open windows, handles `notificationclick` (focus an existing same-origin window or open a new one) and serves the cross-tab mutex bridge (`swMutexCore.ts`).

## 6.8 Key components worth knowing

- `MessageInput.tsx` — composer with voice recording (anonymization DSP), file staging, expiring/view-once, explicit opt-in link preview button, silent menu.
- `ChatWindow.tsx` — Virtuoso list, mark-as-read ACK batching, typing protocol, bulk delete, KT verdict banner.
- `Login.tsx` — password/biometric login, panic password check, recovery-options modal (auto-opens only after login state settles — `isUnlocking` guard).
- `SystemInitModal.tsx` — onboarding chain: Proof of Trust → Recovery phrase → Verify sequence → System init.
- `nukeProtocol.ts` — local wipe (server logout first, then IDB/OPFS/blob/cookies/SW).

## 6.9 Environment (client)

| Var | Purpose |
|---|---|
| `VITE_APP_SECRET` | Client key-encryption secret; required in production builds (boot fails without it) |
| `VITE_API_URL` | REST API origin (dev: `http://localhost:4000`) |
| `VITE_TRANSPORT_URL` | WebTransport origin (dev: `http://localhost:33333`) |
| `VITE_TRANSPORT_CERT_HASH` | SHA-256 pin for the sidecar cert (dev and sim prod; empty in real production) |
| `VITE_FORCE_WSS` | Force the socket.io/WSS fallback instead of WebTransport |
| `VITE_WSS_URL` | Override the WSS gateway URL |
| `VITE_WSS_TRANSPORTS` | Socket.io transports list for the WSS fallback |
| `VITE_OHTTP_ENABLED` | Route supported REST calls through OHTTP |
| `VITE_OHTTP_RELAY_URL` | OHTTP relay endpoint override |
| `VITE_OHTTP_TOKEN_MODE` | OHTTP bearer-token mode |
| `VITE_PIR_ENABLED` / `VITE_PIR_OPRF_ENABLED` | Enable PIR user lookup / OPRF mode |
| `VITE_TURNSTILE_SITE_KEY` | Cloudflare Turnstile site key |
| `VITE_VAPID_PUBLIC_KEY` | Web Push VAPID |
| `VITE_PQ_BENCH` | Enable the PQ benchmark page/build |
| `INDEXNOW_API_KEY` | Post-build SEO ping (optional, read by `scripts/ping-indexnow.js`) |

> **Full module catalog:** see [21-frontend-reference.md](21-frontend-reference.md) for the complete inventory of stores, libs, pages, components, workers, hooks, and utils.
