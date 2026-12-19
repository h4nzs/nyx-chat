# 13 — Troubleshooting

Known errors, their root causes, and fixes. Each entry was encountered in production or E2E at least once.

## Server

### `DriverAdapterError: DatabaseNotReachable`
The API cannot reach PostgreSQL (or the hostname doesn't resolve).
- Check `DATABASE_URL`/`DIRECT_URL` in `/root/nyx-app/server/.env` (prod) — remember deploys overwrite it from `/root/nyx-app/.env`.
- `pg_isready` on the VPS; DNS: `getent hosts <dbhost>`.
- After a DB outage, `pm2 restart nyx-api` re-establishes the pool.

### `TlsConnectionError: self-signed certificate`
The client is forcing TLS against local Postgres. `server/src/lib/prisma.ts` appends `sslmode=require` **only for non-local hosts** — if you see this against `127.0.0.1`, that guard regressed. Never add `sslmode=require` for localhost.

### `POST /api/auth/register → 500` (P2003 `RefreshToken_deviceId_fkey`)
Login/register attempted to create a refresh token with an empty/nonexistent `deviceId`. In `auth.ts:issueTokens`, refresh persistence is skipped when `!deviceId` or the user is `GUEST`. If this re-appears, check the device find/create logic in the login/recover routes.

### `POST /api/auth/login → 403 Invalid CSRF token`
CSRF state is keyed **per client** via the `x-nyx-installation-id` header. The client must send the exact same value on `/api/csrf-token` and every mutation. Mismatch sources: multiple tabs/browsers before the per-client keying fix, or a stale cached page. Hard reload usually clears it.

### Sweeper errors every minute (`messageSweeper`)
Usually a DB connectivity symptom (see above). If it's a query error, check the `Message.expiresAt` index exists (`prisma db push` after schema changes). The sweeper runs every minute (`* * * * *`) and deletes expired messages/receipts in batches (`SWEEP_BATCH_SIZE` 500, up to 20 batches per run).

### `POST /api/pir/<server>/query → 403 Invalid CSRF token` (via OHTTP)
OHTTP envelopes **do not carry session cookies**: the relay discards the client header, and its identity token is scoped in the envelope. The global CSRF layer (`server/src/app.ts`) skips CSRF for `/api/pir/<server>/(manifest|query)` and `/api/keys/kt/search` **only when the request has no session cookie** (`at`/`rt`). If this 403 appears, there was a session cookie on the request, or the exception in `app.ts` was lost. Do not extend the exception to other paths.

### `/api/pir/*` → 404 or `503 PIR_UNAVAILABLE`
- 404 = `PIR_ENABLED` is not `1`; the router is not mounted (not 403). A broken `PIR_SERVERS`/`PIR_MANIFEST_KEYS` instead makes the API **fail at boot** (`loadPirConfig()` throws in `app.ts`), not answer 503.
- 503 = a sidecar is unreachable, timed out, or returned an unexpected status: check `curl -fsS http://127.0.0.1:9470/health` **and** `http://127.0.0.1:9471/health` (returns role + loaded shard count), then `systemctl --user status nyx-pir@a nyx-pir@b` (unit `ops/systemd/user/nyx-pir@.service`). In the multi-host tier use the WG addresses (`10.44.0.4:9470`, `10.44.0.5:9471`; docs/10 §10.19).
- 404 `PIR_SHARD_UNKNOWN` = the shard has not been loaded in the sidecar. Build it with `pnpm --filter nyx-server run pir:snapshot` (needs `PIR_ENABLED=1`, `PIR_SERVERS`, `PIR_ADMIN_TOKEN`, `PIR_SIGNING_KEYS`; prints `PIR shard: epoch=… entries=… shards=… dir=…`). `entries=0` = no user has `oprfIndex`: confirm `PIR_OPRF_ENABLED=1` and measure with `pnpm --filter nyx-server run oprf:readiness` (old accounts get `oprfIndex` filled on next login, not by a server backfill). The command sends shards to both sidecars via `/admin/rebuild` (hot-swap), so **no need to restart** `nyx-pir@a`/`nyx-pir@b`.
- 502 `PIR_MANIFEST_INVALID` = the sidecar's manifest is not the v2 format, belongs to another shard, or its ML-DSA signature failed verification. Do not pass it on to the client: check alerts `NyxPirDesync`/`NyxPirTampered` and rebuild the stray shard.

### Search for newly registered users did not find anything (PIR active)
PIR indexes are built from snapshots, not read live from the DB. New accounts/changed profiles mark `pir:snapshot:gen` and the job interval (`*/3 * * * *`) rebuilds, so normally looks ≤ 3 minutes. If longer:

- check `redis-cli get pir:snapshot:gen` vs `redis-cli get pir:snapshot:built` — same means the tick has gone (or the marker never went up because Redis died during registration);
- check log `[PIR] shard updated (new changes): epoch=… entries=…`; `[PIR] marker status is unreadable` means Redis is not connected and the tick was intentionally skipped (daily 04:15 remains the safety net);
- manual rebuild: `pnpm --filter nyx-server run pir:snapshot` (builds shards then hot-swaps via `/admin/rebuild`; no restart). Then align `pir:snapshot:built` if necessary.

With PIR active the client **does not** silently fall back to `/api/users/search` (`web/src/lib/userSearch.ts` throws `PIR_REQUIRES_OPRF` when the query is a raw identifier and OPRF is off, and propagates PIR errors). The REST fallback only exists when PIR is off and OHTTP is unavailable.

### `/api/users/search/oprf → 503 PIR_OPRF_DISABLED`
`PIR_OPRF_ENABLED` is not `1`/`true`. Turn it on on the server **and** `VITE_PIR_OPRF_ENABLED=1` on the client (web rebuild), then restart the API. Default OPRF seed = `HMAC(NYX_AT_REST_PEPPER, "NYX_OPRF_SEED_V1")`; setting `NYX_OPRF_SEED` (base64url, exactly 32 bytes) overrides it. Replacing pepper/seed after an account exists makes its old `oprfIndex` no longer compatible.

## Frontend

### Lazy-loaded pages flash a full-screen loading screen on first use
Pages are `React.lazy` under the main `<Suspense fallback={<LoadingScreen/>}>`. Global modals are lazy too but sit in `ModalSuspense` (`fallback={null}`), and `ConfirmModal` is eager in the main bundle. `lib/prefetch.ts` (`prefetchAppChunks`) preloads hot/warm chunks in the background after login/bootstrap to hide the page-level flash.

### Group shows "Unknown" / group messages disappear
Group metadata is encrypted to the era `metadataKey` and decrypted from receiver state. The resolved `decryptedMetadata` is persisted by `saveConversation` to the local SQLite vault (`resolveGroupMetadata` → `shadowVault.saveConversation`), so reloads reuse it instead of decrypting again. If it still fails, the log says `Group metadata v2: no matching era state (metadata rejected)` or `era metadataKey is not available yet (waiting for distribution)` — the era key never reached the device (see the group era distribution entry below).

### Deleted conversation (burner / soft-delete) reappears after reload
The conversation record lives in the local SQLite vault (`putAppRow('conversations', …)`), not only in memory or the message table. `deleteConversation`/`removeConversation` now call `shadowVault.deleteConversation(id)` (messages + ratchet session + group states + conversation row); `removeConversation(id, { preserveHistory: true })` keeps history and calls `forgetConversation` to drop only the conversation row.

### CSP violation: "Missing 'unsafe-eval'" in `schemas-*.js`
Zod 4 JIT (`Function()`) executed — the jitless flag wasn't set before schemas were created. The flag is a **direct mutation** of `globalThis.__zod_globalConfig.jitless` in `packages/shared/src/schemas.ts` and `web/src/zodSetup.ts`. Do not switch to `zod.config()` (tree-shaken in prod — zod has `sideEffects: false`). Never re-add `'unsafe-eval'` to the nginx CSP.

### `i18next::translator: missingKey <lang> <ns> <key>`
A translation key exists in fewer than all four locales (`en/es/id/pt-BR`, seven namespaces). Add it to all four files. `load: 'languageOnly'` means en-US resolves to `en` — if you see `failed parsing /locales/en-US/*.json`, the languageOnly option was removed.

### "New Device Detected" modal flashes briefly on the same device
The modal is the recovery options dialog (`showRecoveryOptions` in `Login.tsx`, title `auth:messages.new_device_title`) shown when `accessToken && user && !hasRestoredKeys`. During login, `hasRestoredKeys` is `false` until key decryption finishes (~2–4s, Argon2), and `isUnlocking` suppresses the modal during that window; the modal also closes when `hasRestoredKeys` becomes true. If it flashes again, check both guards are intact.

### Login loops back to `/login` or recovery modal re-appears
- `ProtectedRoute` redirects unless both `user` and `hasRestoredKeys` are set. Don't add an unconditional `navigate("/chat")` after login.
- The recovery options modal re-opens unless dismissed per user (`dismissedRecoveryForUserId` in `Login.tsx`).

### `401 transport-ticket` spam after logout
The reconnect timer must skip when there's no access token (`connection.ts:scheduleReconnect`). If it returns, that guard regressed.

### `🔒 Failed to decrypt message (Key expired)` on own messages
Own-message ratchet/key failures (`Ratchet Advanced!`, `ciphertext cannot be decrypted`) are converted to `waiting_for_key` (retryable) in `messagePipeline.ts` and never rendered as an error bubble. Incoming messages with the same errors render `🔒 Failed to decrypt message (Key expired)`; `older than current state` renders `[Message too old to decrypt]`; other failures render `[Decryption Failed: Key out of sync]` (all non-`USER` messages are dropped). A genuine incoming failure is a session desync — check the session-key relay and the `session:request_key` repair flow (`repairSecureSession` in `store/message.ts`).

### Group: new member sees `waiting_for_key` → `[Key request timed out]` on old messages
Messages from eras **before the member joined** are permanently undecryptable —
that is forward secrecy working as designed (the member never possessed those
era keys). The unknown-era key request runs once per chainId (`unknownEraKeyRequested` in
`web/src/utils/crypto.ts`), so the bubble rests after a single request cycle
instead of looping; key requests timeout after 15 s and retry at most twice (`requestGroupKeyWithTimeout`). If a message from the **current** era also fails, check
whether the era distribution actually reached the device (`GROUP_KEY` SYSTEM
rows in the message list / `storeReceivedSessionKey` logs) and whether the
prekey-bundle fetch quota (30/pair/day, fail-closed 429, `utils/otpkQuota.ts`) was burned.

### Group metadata fails with `era metadataKey is not available yet`
The metadata blob's `chainId` matched no receiver state (live or archived). The usual cause is that the era distribution never reached the device (see above). `decryptGroupMetadata` logs `no matching era state (metadata rejected)` when states exist but none verifies the sender key/signature or decrypts, and requests the era key once (`requestMetadataEra`, `unknownEraKeyRequested` per `conversationId_meta_<chainId>`).

### Blank screen / "nf" when serving `dist/` locally
The SPA needs a fallback to `index.html` for unknown routes (nginx `try_files` in prod; a plain static server locally).

## WebTransport / sidecar

### "Opening handshake failed" in the browser
- Sidecar not running (check pm2 `nyx-sidecar` and UDP `:33333`).
- Dev: `VITE_TRANSPORT_CERT_HASH` in `web/.env` doesn't match the sidecar banner hash. The sidecar reuses its stored cert while it is still usable; it generates a new local self-signed cert only when the files are missing or invalid (local cert valid 10 days, from `CERT_PATH`/`KEY_PATH`). A regenerated cert changes the hash. Prod uses `PROD_CERT_PATH`/`PROD_KEY_PATH`.
- Headless Chromium may lack WebTransport entirely — use full Chrome (`--project=chrome`) or a desktop browser.

### No realtime delivery, but REST works
- Sidecar lost its Redis subscription (look for `Successfully subscribed to nyx:downstream` in its log).
- Node↔sidecar channel names drift: `nyx:upstream:<op>` / `nyx:downstream`.
- The single-active-device check (redisBridge) blocking a second device by design.

## Auth / session

### "Refresh token reuse detected" logs + random 401s on uploads/presigned
The refresh route rotates the `rt` cookie on every refresh, so a duplicate presentation used to look like theft and revoked the whole family. Current behavior:
- **Server** (`utils/refreshReplay.ts` + `auth.ts`): replay is *classified*. A token whose family/device has **no live token left** (`revokedAt: null`) is answered with a plain 401 (`Session has ended`) — no `session_hijacked` alarm and no broadcast. A token that is the **direct predecessor** of the live tip (`tip.replacedById === presentedId`) and was rotated within `REFRESH_REPLAY_GRACE_MS` (default 120 000 ms, max 24 h) is treated as a benign retry (lost/slow response, frozen tab) and the chain continues. Anything else is a genuine replay → family revoked.
- **Server**: `force_logout` (reuse detection and `DELETE /api/sessions/:jti`) is **device-scoped** — payload carries `deviceId` and the event targets only that device.
- **Client** (`store/auth.ts` + `lib/refreshLock.ts` + `lib/refreshRetry.ts`): `silentRefresh` is single-flight per tab and serialized across tabs (Web Locks API, then SW mutex, then localStorage fallback), retries up to 3×, and classifies the failure as **auth** (401/403) or **transient** (network/timeout/5xx).
- **Client** (`lib/api.ts` + `store/auth.ts`): only an *authoritative* refresh failure triggers the logout handler (which POSTs `/api/auth/logout` and therefore revokes the family). A transient failure keeps the session alive, and `bootstrap()` no longer wipes the local session when the failure looks transient.
- **Cleanup**: revoked `RefreshToken` rows are kept 7 days (`REVOKED_REFRESH_TOKEN_RETENTION_MS` in `jobs/cleanup.ts`) so the `replacedById` chain still exists for the classification above.
If you still see reuse logs on prod, the deploy is stale — confirm the latest `auth.ts` shipped.

### `⚠️ CSRF_SECRET not set` even though it's in `.env`
`config.ts` trims `CSRF_SECRET` and warns only when it's empty **and** `NODE_ENV=production`; it then falls back to `JWT_SECRET`. The prod env is copied from `/root/nyx-app/.env` over `server/.env` on deploy — set a non-empty `CSRF_SECRET` there (not just in `server/.env`). `CSRF_SECRET=` (empty) is treated as unset.

### App logs out intermittently on open / refresh
- A transient refresh failure does not trigger logout/revocation: the session only ends on 401/403 from `/api/auth/refresh`.
- `bootstrap` still falls back to a direct `GET /api/users/me` when the refresh failed transiently; it keeps the local session when the failure is transient (offline/timeout/5xx) instead of clearing `user` + `localStorage`.
- Known limitation: if the app is opened while the network is down, `bootstrap` has no server-validated user yet and the route guard still shows `/login` until connectivity returns (local session is preserved, so no data is lost).
- `/login?reason=revoked` is shown when the client processes a device-scoped `force_logout` (`lib/socketListeners.ts` → `lib/loginNotice.ts`). If it appears with no reuse log, check that the client build is current — an old bundle ignores the `deviceId` scope and logs out on any device's revocation.

### Biometric login then password login says "incorrect password"
WebAuthn PRF unlock (`unlockFromRecoveryPhrase`) loads keys **in memory only** (`setDecryptedKeys`) and must not overwrite the password-encrypted bundle in `STORAGE_KEYS.ENCRYPTED_KEYS`. A WebAuthn login on a new device still stores the server-returned `encryptedPrivateKey` via `saveEncryptedKeys`, which is the device's own password-encrypted bundle. Users whose bundle was overwritten by the old bug need one recovery pass.

### "New Device Detected" flashes during biometric login
The biometric flow sets `isUnlocking` for the whole WebAuthn + unlock sequence and clears it in `finally`, same as the password flow, so the recovery modal does not appear until keys settle.

### User's profile change doesn't propagate to other users' chatlist/header
`PUT /api/users/me` broadcasts `user:updated` to every peer sharing a conversation (`UserHiddenConversation`), not just to the user themselves. Previously peers only saw the new profile after a fresh message arrived.

Client side, three things had to line up or the event was invisible in the chat list and story tray (bubble + user-info modal come from a different path):

- `socketListeners.ts` calls `updateParticipantDetails` and `updateSenderDetails` on `user:updated`; `updateParticipantDetails` matches participants by id and persists the result to the local SQLite vault (otherwise the stale snapshot came back from the vault on reload).
- `useProfileStore.getCacheOnly` no longer falls back to the plain-id alias when the `encryptedProfile` differs — the SQLite cache is used only when `encryptedHash` matches, otherwise `decryptAndCache` runs on the new blob.
- `loadConversations` takes `encryptedProfile` from the sender of the last message (the same source that keeps bubbles fresh), and incoming 1:1 messages refresh their sender's participant entry.

If a peer still shows an old avatar in a client after this release, hard-reload that client first — a cached PWA bundle runs the old code.

## Database / deploy

### Deploy succeeded but new behavior doesn't show
The PWA service worker caches bundles — do a hard reload (twice) or DevTools → Application → Service Workers → Update.

### `prisma db push` refuses to run
Prisma 7's AI guard requires `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION` in the environment (or an interactive confirmation). The VPS deploy step sets it explicitly; `deploy.yml` stops before restarting pm2 if the push fails.

### Backup restore
```bash
PASS=$(cat /root/.nyx_db_pass)
pg_restore -h 127.0.0.1 -U nyx -d nyx_app --clean --if-exists /root/backups/nyx_<date>.dump
```
Stop `nyx-api` during restore to avoid writes. For the full restore drill see `docs/39` and `scripts/client-restore-drill.sh`.
