# 21 — Frontend Reference (Web App)

A complete inventory of `web/src`, written to help you find any module quickly. Feature-level behavior lives in `14`–`20`; this is the "what lives where and what it exposes" catalog.

## 21.1 Boot & shell

| File | Role |
|---|---|
| `main.tsx` | Entry: `zodSetup` (must be first) → i18n → render `App` → `registerServiceWorker`; injects `setAuthFailureHandler` (logout on final refresh failure, skipped during bootstrap) |
| `App.tsx` | BrowserRouter + routes; lazy pages under a routes-level `<Suspense>` (LoadingScreen); each global modal in its own `ModalSuspense` boundary (`fallback={null}`) + `preloadOnIdle` chunk warm-up; `bootstrap()`; socket connect; theme/accent; visibility lock; maintenance gate; toast limiter; static overlays for `ServerDownPage` and `ClientVersionRequiredPage` (426) |
| `zodSetup.ts` | `globalThis.__zod_globalConfig.jitless = true` (direct mutation — `zod.config()` is tree-shaken) |
| `i18n.ts` | i18next + HttpBackend + LanguageDetector; `load:'languageOnly'`, `fallbackLng:'en'`, 7 runtime namespaces |
| `index.css` | Tailwind v4 `@theme`, `@custom-variant dark (&:where(.dark,.dark *))`, neumorphic shadows, aurora gradient |

## 21.2 Zustand stores (`store/`, 22 files)

| Store | Key state | Key actions |
|---|---|---|
| `auth.ts` | `user`, `accessToken`, `isBootstrapping`, `hasRestoredKeys`, `isUnlocking`, `blockedUserIds`, in-memory private-key cache | `bootstrap`, `login`, `registerAndGeneratePhrase`, `logout`, `emergencyLogout`, `silentRefresh` (retry 3×), `tryAutoUnlock`, `lockApp`, `setDecryptedKeys`, key/prekey getters, `blockUser`/`unblockUser`, `loadBlockedUsers`. Exports `setupAndUploadPreKeyBundle` |
| `message.ts` (2646 L) | `messages[conv]`, `pendingDecryptions`, `hasMore`, `hasLoadedHistory`, `selectedMessageIds`, `isFetchingMore` | `sendMessage`, `sendReaction`, `uploadFile`, `loadMessagesForConversation`, `loadPreviousMessages`, `loadMessageContext`, `addOptimisticMessage`, `addIncomingMessage`, `updateMessageStatus`, `retrySendMessage`, `processOfflineQueue`, `repairSecureSession`, `reDecryptPendingMessages`, `addSystemMessage`; re-exports `decryptMessageObject` |
| `conversation.ts` (942 L) | `conversations`, `activeId`, `isSidebarOpen`, `loading`, `initialLoadCompleted` | `loadConversations`, `startConversation`, `createGroup`, `addOrUpdateConversation`, `updateConversation`, `deleteConversation`, `deleteGroup`, `addParticipants`/`removeParticipant`/`updateParticipantRole`, `togglePinConversation`, `performHandshake`, `markKeyRotationNeeded`, `updateConversationLastMessage`, `resyncState` |
| `messageInput.ts` | `replyingTo`, `editingMessage`, `expiresIn`, `isViewOnce`, `isHD`, `isVoiceAnonymized`, `stagedFiles` | `sendMessage`, `uploadFile`, `sendEdit`, `addStagedFiles`, `handleStopRecording`, `retrySendMessage` |
| `burner.ts` | `hostDeviceId/PqPk/ClassicalPk/UserId`, `activeSessions`, `messages`, `isInitialized` | `initializeFromHash`, `sendMessage`, `receiveMessage`, `terminateSession`, `destroyBurnerSession`, `reset`; exports `generateBurnerLink` |
| `callStore.ts` | `callState`, `remoteUsers/Streams/Media`, `isVideoCall`, `isGroupCall`, `isReceivingCall`, `isReconnecting`, `startedAt`, `localStream`, `isMinimized`, `ephemeralCallKey` | `setCallState`, `setIncomingCall`, `setOutgoingCall`, `add/removeRemote*`, `setRemoteMedia`, `setStartedAt`, `setReconnecting`, `setReceivingCall`, `toggleMinimize`, `endCall`, `setCallKey`. An idle key expires after 30 s (`IDLE_CALL_KEY_TTL_MS`); hangup and `setCallState('idle')` clear it; an active call rejects a different key |
| `commandPalette.ts` | `isOpen`, `commands[]` | `open`, `close`, `toggle`, `addCommands`, `removeCommands` |
| `connection.ts` | `status`, `myDevices`, `hasFetchedDevices` | `setStatus`, `fetchMyDevices`; exports `clearReconnectTimer` |
| `clientVersionGate.ts` | `rejection` (`too-old` \| `version-required`, `minimumVersion`, `clientVersion`), `dismissed` | `report` (severity: `too-old` never downgraded), `dismiss` (only `version-required`), `reset`; `reportClientVersionRejection` maps a 426 body. Rendered by `pages/ClientVersionRequiredPage.tsx` — a full screen, not a toast |
| `contextMenu.ts` | `isOpen`, `x`, `y`, `options[]`, `reactions` | `openMenu`, `closeMenu` |
| `dynamicIsland.ts` | `activities[]` | `addActivity`, `updateActivity`, `removeActivity` |
| `keychain.ts` | `lastUpdated` | `keysUpdated()` |
| `messageSearch.ts` | `searchResults[]`, `highlightedMessageId`, `searchQuery`, `isSearching` | `searchMessages`, `setHighlightedMessageId`, `clearSearch` |
| `modal.ts` | confirm/profile/password-prompt/chat-info flags | `showConfirm`/`hideConfirm`, `open/closeProfileModal`, `show/hidePasswordPrompt`, `open/closeChatInfoModal` |
| `notification.ts` | `notifications[]`, `unreadCount` | `addNotification`, `markAllAsRead`, `clearNotifications`, `removeNotificationsForConversation` |
| `presence.ts` | `onlineUsers` (Set), `typingIndicators` | `setOnlineUsers`, `userJoined`, `userLeft`, `addOrUpdate`, `clear` |
| `profile.ts` | `profiles` cache | `decryptAndCache`, `getCacheOnly` |
| `settings.ts` | `privacyCloak` | `setPrivacyCloak` |
| `story.ts` | `stories[]`, `hydrated`, `posting` | `hydrateStories`, `postStory`, `pruneExpiredStories`, `markStoryRead`, `deleteStory`, `retryStoryDelivery`, `sendStoryReaction` |
| `systemStore.ts` | `maintenance`, `banner` | `checkStatus` (60 s poll), `setBanner` |
| `theme.ts` | `theme`, `accent` | `toggleTheme`, `setAccent` |
| `verification.ts` | `verifiedStatus` | `loadInitialStatus`, `setVerified`, `unsetVerified`, `computeFingerprint` |

## 21.3 Lib modules (`lib/`, 115 files)

**Private search & anonymous groups (docs/10 §10.18–§10.19):**
- `ohttpClient.ts` / `ohttpPin.ts` — take `application/ohttp-keys`, pin digest per key id (fail-closed if config changes without rotation). New client requests X-Wing hybrid suite via `Accept: application/ohttp-keys+xwing`; separate hybrid pins and rejects downgrade to P-256 (`OHTTP_HYBRID_REMOVED`). Request a 120 sec token then send an envelope via `/api/ohttp/relay` (default same-origin).
- `pirParams.ts` / `pirClient.ts` — PIR params (`ETag`, cache 60 sec, hint/filter/seed), query/process via WASM worker; `PIR_REQUIRES_OHTTP` if OHTTP is off (no fallback to `/search`).
- `searchOprfClient.ts` / `userSearch.ts` — blind index OPRF (43-char Argon2id → 64-hex) and **one-stop** search: OPRF → PIR if active, then OHTTP, no silent fallback.
- `groupSync.ts` / `groupMailbox.ts` / `groupPseudonyms.ts` / `privacyPass.ts` — anonymous group sync (token in body + OHTTP POST, optional Privacy Pass random token + sealed commit in `kvStore`).

**Crypto / storage**
- `crypto-worker-proxy.ts` — main↔worker proxy: `deriveKeyFromPassword`, `registerAndGenerateKeys`, `generateNewKeys`, `retrievePrivateKeys`, `restoreFromPhrase`, `recoverAccountWithSignature`, `getRecoveryPhrase`, `encryptProfile`/`decryptProfile`/`generateProfileKey`, `hashUsername`, `minePoW`, `generateSafetyNumber`, `worker_crypto_secretbox_xchacha20poly1305_*`, `worker_pq_box_seal_v2(_open)`, `workerXChaChaSeal/Open`, `worker_x3dh_v2_*`, `worker_file_encrypt/decrypt`, `reEncryptBundleFromMasterKey`.
- `keyStorage.ts` — `save/getEncryptedKeys`, `clearKeys`, `hasStoredKeys`, `save/getDeviceAutoUnlockKey`, `set/getDeviceAutoUnlockReady`, `setPanicPassword`/`checkPanicPassword`.
- `keychainDb.ts` — at-rest `ENC1:` encrypt/decrypt; group sender/receiver state; skipped keys; OTPK; session keys; profile key; cached group participants. (The plaintext JSON export/import pair was deleted 2026-10-29; `.nyxbak` in `backupRestore.ts` is the only backup path — `docs/31` §31.6.)
- `backupFormat.ts` / `backupPayload.ts` / `backupTransport.ts` / `backupRestore.ts` / `backupAttachments.ts` — framed `.nyxbak` backup: byte layout + AEAD, table↔frame mapping, manual/R2 transport, replacement-device restore (`createFramedBackup`, `restoreFramedBackup`, `openFramedBackupWithPhrase`), and attachment/media-key archive (frame type 8, derived key, chunking, strict validation, sample verification) — `docs/31`.
- `shadowVaultDb.ts` — `shadowVault` proxy: conversation + message + PQ-DR session + story key persistence; `encryptVaultText`/`decryptVaultText`.
- `storage/schema.ts` + `storage/sqliteStores.ts` + `storage/sqliteMessages.ts` + `storage/appStorage.ts` — SQLite DDL (v2, including `messages_fts` FTS5 trigram table and triggers) and the production readers/writers (messages, KvStore, search tables).
- `localAtRest.ts` — local IndexedDB metadata hardening: `sealLocalNumber`/`openLocalNumber`, `sealLocalText`/`openLocalText`, `sealLocalFlag`/`openLocalFlag`. Values are sealed on write (`sealLocal*`) and opened by `openLocal*`.
- `localOrderKey.ts` (+ leaf `localOrderBucket.ts`) — two-layer message ordering: plaintext `orderBucketMs` (range-scannable) + sealed `createdAtSealed` (precision). Readers must take the boundary bucket WHOLE; see `NOTICE`0.
- `searchIndex.ts` — legacy in-memory substring index kept as a parity/bench reference (`searchBench.ts`); it no longer has a 20,000-message default cap. Production search is `store/messageSearch.ts` over the FTS5 `messages_fts` table inside encrypted SQLite (schema v2): changed rows are synced by fingerprint, decrypted only when needed, and queried via FTS trigram candidates plus the exact substring filter (`storage/sqliteStores.ts`, `storage/sqliteMessages.ts`).
- `fuzzParsers.ts` — deterministic fuzz campaign for untrusted-input parsers (`parseTransportHello`, backup header/archive/chunk/padding); runner + self-test in `__tests__/fuzzParsers.test.ts` (`docs/11` §11.1c).
- `tokenStorage.ts` — `clearAuthCookies()`; never writes the session cookie names `at`/`rt` from JS.
- `biometricUnlock.ts` — WebAuthn PRF setup/unlock.
- `sodiumInitializer.ts` — `getSodium`, `initializeSodium`.
- `refreshLock.ts` — `runExclusive` cross-tab mutex.
- `opfsStorage.ts` — encrypted attachment OPFS cache.
- `burnerFileData.ts` — `extractBurnerFileData`.

**Auth / API / transport**
- `api.ts` — `api`, `authFetch` (CSRF+401-refresh-retry), `getCsrfToken`, `handleApiError`, `setAuthFailureHandler`, `getPreKeyBundle`. Large uploads use XHR directly in `lib/r2.ts`/`store/messageInput.ts` (progress bar), not a separate helper.
- `apiErrorText.ts` — **the only** REST/realtime error mapping → display text: `apiErrorHint` (state + machine code + server sentence), `apiErrorKey`, `formatApiError`, `formatApiErrorOr` (context sentence when server is idle), `formatApiOrLocalError` (device error remains as is), `formatApiErrorCode`, `apiErrorTranslator` (read namespace `errors`). Machine codes (`RATE_LIMITED`, `TOKEN_STALE`, `MEMBERS_REMAIN`) are never text; the key is in `public/locales/*/errors.json`.
- `sandboxLimitNotice.ts` — `reportSandboxLimit(error?)`: unverified account limit (`SANDBOX_LIMIT*`) is a state, so it appears as `SystemBanner` with a verification CTA (holds when `systemStore.checkStatus` polls), not a quick toast.
- `transportClient.ts` — `NyxWebTransportClient` (EventEmitter), `connectSocket`, `disconnectSocket`, `emitSessionKeyRequest/Fulfillment`, `emitGroupKeyDistribution/Request/Fulfillment`, `emitMetadataUpdated`, `fireGhostSync`; singleton `transportClient`.
- `socketListeners.ts` — `initSocketListeners()`: transport events → stores; offline sync.
- `webrtc.ts` — call signaling, group mesh, and peer connections. Call key recovery uses the relay-only `key-request` signal plus a re-sent encrypted `CALL_INIT`; group invites retry every 5 s while the call runs and stop for peers that reject or leave. Key requests are throttled per peer. Other call helpers: `callPeerState.ts` (`createCallPeerState`: accepted/invited/excluded peers, pending invitees, key-request throttle), `callUtils.ts` (`shouldAcceptCallKey`, `formatCallDuration`), `callIceCache.ts` (`computeIceCacheExpiry`), `callRelayTokens.ts` (lazy relay token cache).
- `serviceWorkerRegistration.ts`.

**Pipeline / media**
- `messagePipeline.ts` — `decryptMessageObject`, `evaluateControlMessage`, `createRepliedToForStoryReply`.
- `r2.ts` — `uploadToR2`.
- `fileUtils.ts` — `isImageFile`/`isVideoFile`/`isAudioFile`, `sanitizeDisplayFilename` (strip bidi/control chars), `compressImage`.
- `mediaSanitizer.ts` — MP4/WebP sanitizer backed by `packages/mediasan-wasm` (mp4san/webpsan), plus PDF and OOXML/ODF metadata scrubbing; `mediaUpload.ts` calls it through `prepareMediaForUpload`.
- `prefetch.ts` — `prefetchAppChunks()` (lazy-chunk warm-up).
- `nukeProtocol.ts` — `executeLocalWipe`.
- `offlineQueueDb.ts` — offline send queue.
- `storyCrypto.ts` — story encrypt/decrypt.

## 21.4 Pages (`pages/`, 20)

`Login`, `Register`, `Restore`, `Chat`, `SettingsPage`, `KeyManagementPage`, `SessionManagerPage`, `ProfilePage`, `BurnerChat` (`/drop`), `ConnectPage`, `EmbedChatPage`, `MaintenancePage`, `NotFoundPage`, `LinkDevicePage` (new device QR, `/link`; can also be opened from capital recovery in `/login`), `UsernameLinkPage`, `ServerDownPage`, `PqDeviceBenchPage`. (See the page table in `06-frontend.md` §6.8 and feature docs.)

## 21.5 Components (`components/`, 67 + 5 `ui/`)

- **Global modals (lazy in App.tsx):** `ConfirmModal`, `UserInfoModal`, `PasswordPromptModal`, `ChatInfoModal`, `DynamicIsland`, `CommandPalette`, `ContextMenu`, `CallOverlay`, `SystemInitModal`.
- **Chat core:** `ChatList`, `ChatWindow`, `ChatItem` (conversation row), `MessageItem`, `MessageBubble`, `MessageInput`, `MessageSkeleton`, `TypingIndicator`, `Reactions`, `FileAttachment`, `LazyImage`, `LinkPreviewCard`, `VoiceMessagePlayer`, `MarkdownMessage`, `NewMessageToast`, `EncryptionStatusNotification`, `AuthForm` (shared login/register form).
- **Panels/modals:** `GroupInfoPanel`, `UserInfoPanel`, `ParticipantList`, `SearchMessages`, `CreateGroupChat`, `EditGroupInfoModal`, `AddParticipantModal`, `CreateBurnerModal`, `RecoveryPhraseModal`, `BackupRestoreModal` (manual `.nyxbak` restore, from file or copy cloud — `docs/31` §31.6c), `BackupExportModal` (create `.nyxbak` with recovery phrase key + upload option to R2 — `docs/31` §31.6b), `CreateStoryModal`, `StoryViewer`, `StoryTray`, `ScanQRModal`, `ShareProfileModal`, `SafetyNumberModal`, `Lightbox`, `MediaGallery`, `ImageCropperModal`, `ImageEditorModal`, `AttachmentCropperModal`, `OnboardingTour`, `StartNewChat`, `KeyManagement`.
- **Chrome:** `ConnectionStatusBanner`, `SystemBanner`, `PrivacyCloak`, `ErrorBoundary`, `SEO`, `LanguageSwitcher`, `ProtectedRoute`, `NotificationBell` (bell + popover trigger), `NotificationPopover` (in-app notification list).
- **`ui/` primitives:** `ModalBase`, `Portal`, `card`, `DefaultAvatar`, `AnimatedTabs`; plus `Spinner`, `Alert`, `OnlineDot`, `SwipeableItem`.

## 21.6 Workers (`workers/`)

- `ohttp.worker.ts` (120 L) — wrap/unwrap the OHTTP (HPKE + Binary HTTP) envelope in the worker so that the session key does not touch the main thread.
- `crypto.worker.ts` (2498 L) — 45+ operations: identity keys, XChaCha primitives, Argon2id KDF, PoW, profiles, PQX3DH, Double Ratchet, group sender-key, burner PQ-DR, file secretstream, safety number. Protocol `{id,type,payload}` → `{id,success,result,error}`.
- `transport.worker.ts` (472 L) — WebTransport QUIC: CONNECT/DISCONNECT/SEND_STREAM/SEND_DATAGRAM/START_HANDSHAKE; chaffing loop; frame parsing.

## 21.7 Hooks (`hooks/`, 10) & utils (`utils/`, 17 + tests)

- Hooks: `useChatList`, `useConversation`, `useEdgeSwipe`, `useGlobalEscape`, `useGlobalShortcut`, `useOrientation`, `usePushNotifications`, `useUserProfile`, `useUserSearch` (OPRF/PIR path), `usePresenceSubscription`.
- Utils: `crypto.ts` (main key engine), `safetyNumber.ts`, `fingerprint.ts`, `typeGuards.ts`, `sanitize.ts`, `url.ts`, `feedback.ts`, `date.ts`, `color.ts`, `canvasUtils.ts`, `blobCache.ts`, `messageOrder.ts`, `messagePreview.ts`, `modalPreload.ts`, `tempId.ts`, `usernameLink.ts`.

## 21.7b Types & test setup

- `types/crypto-common.ts` — `CryptoBuffer`, `SodiumKeyPair`, ratchet state/header aliases.
- `types/declarations.d.ts`, `vite-env.d.ts` — global/Vite declarations.
- `SetupTests.ts` — Vitest setup (mocks `localStorage` + `Web Worker`, Buffer polyfill).

## 21.8 i18n & PWA

- Locales `public/locales/{en,es,id,pt-BR}` × 7 namespaces (`common, auth, errors, chat, settings, modals, admin`) — exactly matching the `ns` array in `i18n.ts`. Every key must exist in all four languages. (Former `privacy/help/landing` namespaces were dead copies of the marketing site's locales and were removed — the marketing Astro site keeps its own under `marketing/src/locales`.)
- PWA: `vite-plugin-pwa` injectManifest, source `src/sw.ts`; no `/api` runtime caching by design.

## 21.9 E2E (`e2e/`, 14 specs + global setup)

`auth` (register/login), `chat` (2-page messaging), `profile` (name/bio), `security` (sessions), `settings` (emergency eject), `transport` (WebTransport latency + unsend, auto-skip when unsupported), `call` (real coturn relay, skip without TURN), `deviceLinking` (QR), `recovery` (phrase restore), `regression` (UI burner/story/trap), `spqr` (ratchet v2 + rollback), `pqV2`, `pqBenchThrottle`, `ohttp` (relay path→gateway in separate stack, `playwright.ohttp.config.ts`), `privacyPassSync` (gate `PP_SYNC_REQUIRED=1` in the same stack), `global.setup` (DB+Redis reset). Run serially (`workers: 1`).
