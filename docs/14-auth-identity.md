# 14 — Authentication, Identity & Session Management

This document traces every authentication and identity flow end-to-end: what the client does, what the server does, and which files are involved. Read this together with `03-security-model.md` (threat model) and `04-crypto-protocol.md` (the crypto primitives).

## 14.1 Identity model

NYX has no phone number or email. Identity is built from three independent pieces:

| Piece | Where it lives | Purpose |
|---|---|---|
| `usernameHash` (blind index) | Server (`User.usernameHash`, unique) | Findable-but-anonymous handle. Computed client-side with Argon2id (64 MiB, 3 iter, fixed salt `NYX_BLIND_IDX_V1`). The server cannot reverse it. |
| Device key bundle | Server (`Device` + `PreKeyBundle` + `PreKeyPage`) | X-Wing (X25519 + ML-KEM-768) identity and signed pre-key, ML-DSA-65 signing key, PQ OTPKs (uploaded 50 per page row; max 100 per page). Used for PQX3DH. |
| Encrypted private keys | Client (local SQLite vault, key `nyx_encrypted_keys`) | The master seed, X-Wing encryption keys, ML-DSA-65 signing key — encrypted at rest with a password-derived KEK (Argon2id 128 MiB, 4 iter). The panic-password hash lives in the IndexedDB `nyx-key-vault`. |

**Key files:** `web/src/store/auth.ts`, `web/src/lib/keyStorage.ts`, `web/src/lib/crypto-worker-proxy.ts`, `web/src/workers/crypto.worker.ts`, `web/src/utils/crypto.ts`, `web/src/utils/fingerprint.ts`, `server/src/routes/auth.ts`, `server/src/routes/webauthn.ts`, `server/src/routes/users.ts`, `server/src/routes/keys.ts`, `server/src/routes/sessions.ts`.

## 14.2 Registration (anonymous)

```mermaid
sequenceDiagram
    participant U as User
    participant R as Register.tsx
    participant W as crypto.worker
    participant S as Server /api/auth
    U->>R: display name, username, password
    R->>W: registerAndGenerateKeys(password) -> { pqPublicKey, signingKeyV2, encryptedPrivateKeys, phrase (24 words) }
    R->>R: hashUsername(username) (Argon2id 64 MiB) + encryptProfile
    R->>S: POST /register (usernameHash, password, encryptedProfile, pqPublicKey, signingKeyV2, encryptedPrivateKeys, deviceName, turnstileToken[, attestation])
    S-->>R: { accessToken, user, deviceId, attestationTier }
    R->>R: saveEncryptedKeys(encryptedPrivateKeys) to the local SQLite vault
    R->>R: saveDeviceAutoUnlockKey(password) to sessionStorage
    R-->>U: RecoveryPhraseModal (24-word phrase)
```

- **Proof-of-Work (anti-bot / trust tier):** `GET /api/auth/pow/challenge` (auth) issues `{ salt, difficulty }` (`difficulty = min(4 + count, 8)`), `POST /api/auth/pow/verify` checks the Argon2-based sequence and sets `isVerified = true`. The Register "Proof of Trust" step mines it via `minePoW` in the worker.
- **Turnstile:** required at registration (`verifyTurnstileToken`, `VITE_TURNSTILE_SITE_KEY`; dummy key in dev).
- **Attestation:** optional at register (`attestation: { challenge, response }` or `attestationUnavailable: true` when `ABUSE_ATTESTATION_ALLOW_UNATTESTED=on`); the response reports `attestationTier`. See §14.11.
- **Profile:** the display name/bio/avatar are encrypted into `encryptedProfile` (ghost profile) — see §14.9.
- **Pre-key bundle:** after registration `setupAndUploadPreKeyBundle()` posts `/api/keys/prekey-bundle` (ML-DSA-65 `signatureV2`, signed pre-key) and tops up OTPKs with `/api/keys/upload-otpk` (batch 50, refill when `count-otpk < 50`).

## 14.3 Login — password

```mermaid
sequenceDiagram
    participant L as Login.tsx
    participant S as Server
    L->>S: POST /auth/login (usernameHash, password, pqPublicKey?, signingKeyV2?, encryptedPrivateKey?, deviceName?, deviceId?) + X-Nyx-Fingerprint / X-Nyx-Installation-Id
    S-->>L: { user, accessToken, deviceId, encryptedPrivateKey }
    L->>L: saveEncryptedKeys if new device; saveDeviceAutoUnlockKey(password)
    L->>L: retrievePrivateKeys(stored, password) -> set hasRestoredKeys
```

- `auth.login()` sets `isUnlocking: true` while decrypting keys, so the "New Device Detected" recovery modal does not flash (`Login.tsx` gates the modal on `!isUnlocking`).
- **Hardware binding:** the server stores an HMAC of `fingerprint` and `installationTag` (from `x-nyx-fingerprint` / `x-nyx-installation-id`) on the device. If the binding does not match, or keys arrive for an account that already has devices and no matching device exists, login answers `403 IDENTITY_RECOVERY_REQUIRED`. Trying to replace an existing device's identity keys at password login answers `409 DEVICE_KEY_MISMATCH` (rotation needs the recovery proof).
- `login()` with `restoredNotSynced = true` (from `/restore` verify mode) re-uploads the regenerated keys instead of keeping the existing bundle.

## 14.4 Login — biometric (WebAuthn PRF)

Biometric login uses WebAuthn with the PRF extension to derive a symmetric key that unlocks the vault **without the password**.

```mermaid
sequenceDiagram
    participant L as Login.tsx
    participant B as biometricUnlock.ts
    participant S as Server
    L->>S: GET /auth/webauthn/login/options
    S-->>L: options + challenge cookie
    L->>B: unlockWithBiometric(options)
    B-->>L: { authResp, recoveryPhrase, credentialId }
    L->>S: POST /auth/webauthn/login/verify (authResp)
    S-->>L: { verified, user, accessToken, encryptedPrivateKey? }
    L->>L: setAccessToken + setUser; saveEncryptedKeys(encryptedPrivateKey) if present
    Note over L: unlockFromRecoveryPhrase -> restoreFromPhrase -> retrievePrivateKeys -> setDecryptedKeys (RAM only)
```

- **PRF key derivation** (`biometricUnlock.ts`): the vault key is `generichash(32, 'NYX_BIO_VAULT_V2|prf|' || credentialId || 0x00 || prfOutput)`. New enrolments use a random 32-byte salt per credential stored with the entry in `localStorage.nyx_bio_vault_v2`; legacy entries without `salt` use the static `NYX_CYPHERPUNK_LOCAL_UNLOCK_SALT_V1` salt and the old KDF. `setupBiometricUnlock` / `setupBiometricUnlockWithExistingCredentials` encrypt the recovery phrase with the PRF key; `unlockWithBiometric` decrypts it back. If `create()` returns `prf.enabled` without results, the client performs a `get()` assertion with a local random challenge to evaluate PRF.
- **Important invariant:** the PRF unlock path loads decrypted keys **in memory only** (`unlockFromRecoveryPhrase` → `setDecryptedKeys`). It must **not** overwrite `nyx_encrypted_keys` — otherwise the password-derived bundle is replaced with a random session key and password login breaks. Password and biometric unlock are independent. A WebAuthn login on a new device still saves the server-returned `encryptedPrivateKey` bundle through `saveEncryptedKeys`.

## 14.5 Refresh token rotation & silent refresh

- Cookies: `at` (access, 15 min) and `rt` (refresh, 30 days), both `httpOnly`; `SameSite=None; Secure` when `NODE_ENV=production`, `SameSite=Lax` in dev. Token `typ` claims (`access`/`refresh`) are checked so one type cannot be used as the other.
- `POST /api/auth/refresh` rotates the refresh token: marks the old one `revokedAt`, creates a new row chained via `replacedById`, same `familyId`.
- **Replay classification** (`utils/refreshReplay.ts`):
  - no live token in the family/device → plain 401 `Session has ended`, no alarm;
  - direct predecessor of the live tip (`tip.replacedById === presentedId`) rotated within `REFRESH_REPLAY_GRACE_MS` (default **120 s**, max 24 h) → benign concurrent refresh, the chain continues;
  - anything else → theft signal: revoke the whole family and send a device-scoped `force_logout`.
  - Revoked `RefreshToken` rows stay 7 days (`REVOKED_REFRESH_TOKEN_RETENTION_MS`) so the chain remains classifiable.
- **Client side:** `auth.silentRefresh()` is single-flight per tab (`refreshPromise`) and serialized across tabs via `web/src/lib/refreshLock.ts` (Web Locks API → service-worker mutex → localStorage fallback). It retries up to 3× (`lib/refreshRetry.ts`) and classifies the failure as `auth` (401/403) or `transient` (network/timeout/5xx).
- **Bootstrap resilience:** on app load, `bootstrap()` tries `silentRefresh()`, then falls back to a direct `GET /api/users/me` (using the still-valid `at` cookie). A transient failure keeps the local session when a local user exists; only an authoritative 401 clears it.

## 14.6 Account recovery & "new device"

- **Recovery phrase:** a BIP39 English mnemonic encoding the 32-byte master seed (= **24 words**). `restoreFromPhrase` derives the whole key bundle deterministically from it (`pq-encryption`, `pq-signed-pre-key`, `signing-v2` seeds).
- **`/restore` (verify mode):** an already-authenticated device restores keys from the phrase, saves the new bundle and calls `login(hash, password, true)` to re-sync keys to the server.
- **`/restore` (recover mode) → `POST /api/auth/recover`:** for a lost device/account. The client fetches `GET /api/auth/recover/challenge?identifier=…` (nonce), signs `identifier:timestamp:nonce:newPassword:newEncryptedKeys:pqPublicKey:signingKeyV2` with ML-DSA-65 (`signatureV2`, domain `RECOVERY`) and posts `{ identifier, newPassword, newEncryptedKeys, pqPublicKey, signingKeyV2, signatureV2, timestamp, nonce }`. The nonce is single-use (5 min TTL) and `timestamp` must be within 5 min. The server verifies the signature against any existing device signing key, updates the password hash, deletes **all** devices and authenticators, creates one new device, revokes user tokens (`tokens_revoked_after` watermark), bumps conversation-token epochs, writes a KT entry, sends `force_logout` + `KICK`, issues cookies and returns `{ accessToken }`.
- **New device gate:** `ProtectedRoute` redirects to `/login` while `hasRestoredKeys === false`; `Login.tsx` opens the recovery-options modal ("New Device Detected") only after login state settles (the `isUnlocking` guard).

## 14.7 Single active device & sessions

An account can hold several `Device` rows (identity history), but only one session is active. A new login or device link revokes the previous session.

- **Active-device gate:** the relay (`server/src/network/redisBridge.ts`, shared by WebTransport and the WSS gateway) checks `active_device` — non-active device opcodes are blocked (`device_inactive`), and an AUTH/connect from a non-active device receives `KICK` with `SESSION_REVOKED`. `requireAuth` also rejects a non-active device (`401 This device session is no longer active.`). The Rust sidecar forwards frames to Redis and does not enforce the session itself.
- `SessionManagerPage` lists sessions (`GET /api/sessions`) and revokes by JTI (`DELETE /api/sessions/:jti` → family revoke + `revoked_jti:*` blacklist + `revokeUserTokens` watermark + conversation epoch bump + clears `active_device` + device-scoped `force_logout` + `KICK`).
- `POST /api/auth/logout-all` revokes every session for the user, blacklists all refresh JTIs, sets the watermark, bumps conversation epochs, clears `active_device` and sends global `force_logout` + `KICK`.
- **`POST /api/auth/logout`:** revokes the refresh *family*, sets the user `tokens_revoked_after` watermark, clears `active_device` and bumps conversation-token epochs, and sends `force_logout` + `KICK` **for that device only**. The kick is planned by `server/src/utils/logoutKick.ts`, which returns `null` when the device id is unknown, so a missing id can never degrade into a global kick. Access-token invalidation is by the watermark (all user tokens), not a per-JTI blacklist; per-JTI blacklisting (`revoked_jti:*`) remains `logout-all` / `DELETE /api/sessions/:jti` behaviour. Revoking the refresh family alone never closed a live relay socket because the relay does not consult a JTI blacklist per frame.
- **Burner guest ids:** `guest_<uuid>` uses the **full** UUID. Old ids were 8 hex chars (32 bit); because guests have no `User`/`Device` row there is no database uniqueness check, and two guests could share one relay channel at scale. E2EE content was never affected; the leak was addressing metadata. Guarded by `server/tests/guestIdEntropy.test.ts`.

## 14.8 Trust tiers, panic & emergency eject

- **Trust tier:** accounts start with `isVerified = false` and are **Sandbox**-restricted: at most 3 new chats/day (`SANDBOX_LIMIT`), file upload and backup storage refused (`SANDBOX_UPLOAD_RESTRICTION`), smaller link-history object limit. Becoming **Verified** (`isVerified = true`) requires a device-bound WebAuthn credential (`credentialBackedUp === false && userVerified === true`) or solving a PoW challenge (`/api/auth/pow/*`).
- **Panic password** (`keyStorage.ts` `setPanicPassword`/`checkPanicPassword`): a second password whose entry wipes the local vault (Argon2id 19 MiB, 2 iter; hash stored in the IndexedDB `nyx-key-vault`).
- **Emergency eject** (`nukeProtocol.ts` `executeLocalWipe`): deletes the cloud backup (`deleteCloudBackup`) and calls `/api/auth/logout-all` first (HttpOnly cookies can't be cleared client-side), then closes the SQLite database, clears blob cache, SPQR states and KT gossip, wipes OPFS (SQLite vault files), clears the IDB key vault and deletes all IndexedDB databases, localStorage/sessionStorage, the bio vault (`clearAllBioVaults`), caches, unregisters the service worker and redirects. Server calls are bounded by a timeout so a dead network cannot keep local secrets on disk.

## 14.9 Ghost profiles & safety numbers

- **Ghost profile:** name/bio/avatar are encrypted with a `ProfileKey` (generated per account) into `encryptedProfile`. The key is shared only with approved contacts via E2EE payloads (`saveProfileKey`/`getProfileKey` in `keychainDb.ts`).
- **Propagation:** when a user edits their profile, the server emits `user:updated` to the user **and to every peer sharing a conversation** (via `UserHiddenConversation`), so chatlist/headers update without waiting for a new message.
- **Safety number** (`utils/safetyNumber.ts`, `SafetyNumberModal`): a fingerprint derived from both users' identity keys; verified status and identity-alert state live in `web/src/store/verification.ts`, persisted sealed in the local SQLite KV (`nyx_conversation_verification_v1`).

## 14.10 Vault export/import & device migration

- **The plaintext JSON vault (`.nyxvault`, `exportDatabaseToJson`/`importDatabaseFromJson`) was removed on 2026-10-29** — see `docs/31` §31.6. It wrote the whole key store as readable JSON (raw `sessionKeys.key`/`groupKeys.key`) and could only be read back by the same dead code path. Backup/restore now has exactly one format: `.nyxbak` (recovery-phrase encrypted, **25 tables** in `BACKUP_TABLE_ORDER`, including `mediaKeys`/`attachments` with frame type 8), reachable from Settings → Data and from the login recovery modal.
- **Device linking (QR) — `SessionManagerPage` → “Link a device” + `/link`:** the signed-in device calls `auth:request_linking_qr`, gets `auth:linking_qr_ready {linkingToken}` (5 min, single use) and renders `…/link?t=<token>`. The new device enters the account password, generates **its own** device keys locally (`registerAndGenerateKeys`, private bundle encrypted with that password — the server never sees plaintext), then `POST /api/auth/link/claim` with `{ token, pqPublicKey, signingKeyV2, encryptedPrivateKey, linkTag }`. The old device receives `auth:linking_request` and approves/denies over REST (`/api/auth/link/approve|deny`); approval creates the Device row and writes a Key Transparency entry. The new device polls `/api/auth/link/status/:pendingId` and, once approved, calls `/api/auth/link/complete` and finishes through the normal `login()` path (single session-creation path; no second token issuer). State machine: `server/src/utils/deviceLinking.ts` (`linking_token:* → link_pending:* → link_state: pending → approving → approved:<deviceId>`), all values sealed at rest. Because NYX enforces one active device, once the new device signs in the old session is revoked by `issueTokens` — the UI says so before scanning. Linking replaces the active device; it does not add a second concurrent device. The new identity also cannot open the server-side contact blob (sealed with the vault key derived from the *old* identity private key), so `finishLink` rewrites it via `replaceContactBundleWithLocal()` before navigating — the blob becomes the new identity's (usually empty) contact list instead of a permanently unreadable one; the old contacts themselves arrive through the history archive in `docs/40`, which is pushed back to the server once imported (`pushContactBundle`).
- **QR vault transfer was removed on 2026-10-29** (`MigrationSendPage`/`MigrationReceivePage`, the `migration:*` bridge events, and the 15-minute `is_migrating` two-device window). History now reaches a replacement device through two paths: the `.nyxbak` archive (same identity, recovery phrase) and, for `/link` (new identity), the one-time device-addressed archive in `docs/40` — contacts, conversation list and messages are exported after approve and imported after login, then deleted server-side. What does **not** move is crypto state (ratchet/sender-key/keys bound to the old identity) and view-once media.
- **Framed backup restore (`docs/31` §31.6c):** the framed, AEAD-authenticated `.nyxbak` archive built by `lib/backupRestore.ts` is restored per frame with 0–100 % progress, keyed from the recovery phrase via `openFramedBackupWithPhrase`. Entry points: `BackupRestoreModal` (user-picked file or R2 copy) in Settings → Data, and the same modal in the login recovery modal for a new device.
- **Manual backup path, both directions (`docs/31` §31.6b, `BackupExportModal`):** Settings → Data has an “Encrypted Backup (.nyxbak)” action that derives the archive key from the recovery phrase (`deriveBackupKey(normalizeBackupPhrase(phrase), salt)`, salt 16 B written into the header), downloads the archive and can optionally upload the same bytes to R2 (`uploadBackupToCloud`). `BackupRestoreModal` accepts either a user-picked file or a cloud copy (`downloadCloudBackup`, 404 = no cloud backup), so the phrase-keyed path is reachable end-to-end. `executeLocalWipe` deletes the cloud object (`deleteCloudBackup`) **before** `/api/auth/logout-all` — the delete needs a live session, and a “total” wipe that leaves the R2 blob behind would be a false claim.

## 14.11 WebAuthn: attestation, verify, and PRF unlock

Three flows use the same API (`navigator.credentials`), so all three bring up the OS's passkey UI (Google Password Manager on Android, iCloud Keychain on iOS/macOS, Windows Hello on Windows). Browsers **do not have a "local biometric key" API**: `authenticatorAttachment: 'platform'` means "use platform authenticator", and it is the provider who decides whether the credentials are synchronized or device-bound.

- **Registration attestation** (`POST /api/auth/register/attestation-options`): `direct` + `platform` + UV `required`. Policy comes from env: `ABUSE_ATTESTATION_ALLOW_NONE=on` accepts `none` attestation (synced passkeys) as unverified, `ABUSE_ATTESTATION_ALLOW_SYNCED=on` drops the single-device requirement, `ABUSE_ATTESTATION_ALLOW_UNATTESTED=on` allows `attestationUnavailable: true` (no authenticator). Only tier `hardware` is created with `isVerified = true`.
- **Verify biometric** (`POST /api/auth/webauthn/register/verify`): `isVerified` only if `credentialBackedUp === false` **and** `userVerified === true`. Synchronized passkeys do not elevate account status; the response returns `{ verified, isVerified, deviceBound }` and the client uses that value instead of assuming `true`.
- **Login/unlock passkey** (`GET /api/auth/webauthn/login/options`): `userVerification: 'required'` and `requireUserVerification: true` — sessions must not be born from presence-only assertions. The `webauthn_challenge` cookie (60 s) is deleted after successful verification. `register/options` also asks UV `required` so that the credentials created can be used to log in.

PRF unlock flow (`web/src/lib/biometricUnlock.ts`):

- **One credential per account:** `GET /api/auth/webauthn/credentials` returns an existing ID credential (from attestation), and Settings uses `setupBiometricUnlockWithExistingCredentials` to enroll PRF on that credential — without creating a second passkey. Only accounts that register via the *untested* route (without an authenticator) will create new credentials.
- **Salt per credential:** new enrollees use a 32-byte random salt stored in the entry vault (`nyx_bio_vault_v2`). Assertion uses `prf.evalByCredential` because the chosen credential is only known after the ceremony. Old entries (without `salt`) still use the legacy static salt + old KDF, so the old vault is not locked.
- **Domain separation:** vault key = `generichash(32, 'NYX_BIO_VAULT_V2|prf|' || credentialId || 0x00 || prfOutput)`. Without an ID label/credential, the raw PRF output becomes the same key for other purposes.
- **Fallback assertion:** if `create()` only returns `prf.enabled` without `results` (common in Chrome/Android), the client immediately performs `get()` with `allowCredentials` to a new credential and a local random challenge — PRF is only used to derive the key on the device, not sent to the server.

**Trust limits:** synced passkey means the private key is held by Google/Apple and is available on other devices. PRF unlock is therefore equivalent to "unlock by Google/Apple account", not device proof; the vault is only as strong as the provider's account. For device-bound assurance, the credential must be `backedUp=false` (Windows Hello/TPM, security key, "this device only"). The vault (`nyx_bio_vault_v2`) is deleted by the panic wipe (`nukeProtocol.ts` → `clearAllBioVaults`).

## 14.12 Files to know

| File | Role |
|---|---|
| `web/src/store/auth.ts` | `bootstrap`, `login`, `registerAndGeneratePhrase`, `silentRefresh`, `tryAutoUnlock`, `lockApp`, `setDecryptedKeys`, key getters |
| `web/src/lib/keyStorage.ts` | encrypted keys (`nyx_encrypted_keys`), auto-unlock key (sessionStorage), panic password |
| `web/src/lib/biometricUnlock.ts` | WebAuthn PRF setup/unlock (v2 vault) |
| `web/src/lib/biometricUnlockKeys.ts` | `unlockFromRecoveryPhrase` (memory only) |
| `web/src/lib/refreshLock.ts` | cross-tab refresh mutex |
| `web/src/lib/refreshRetry.ts` | refresh retry + auth/transient classification |
| `web/src/lib/nukeProtocol.ts` | emergency eject |
| `web/src/utils/fingerprint.ts` | `getBrowserFingerprint`, `getPersistentInstallationId` (CSRF key + headers) |
| `web/src/utils/safetyNumber.ts` | safety number |
| `web/src/store/verification.ts` | verified status, identity alerts (sealed in SQLite KV) |
| `server/src/routes/auth.ts` | register/login/refresh/recover/webauthn/pow/burner/logout/link |
| `server/src/routes/webauthn.ts` | WebAuthn options/verify/credentials |
| `server/src/routes/users.ts` | profile, devices, block, search, delete account |
| `server/src/routes/sessions.ts` | session list/revoke |
| `server/src/routes/keys.ts` | prekey bundle, OTPKs, initial session, TURN |
