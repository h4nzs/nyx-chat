# 14 — Authentication, Identity & Session Management

This document traces every authentication and identity flow end-to-end: what the client does, what the server does, and which files are involved. Read this together with `03-security-model.md` (threat model) and `04-crypto-protocol.md` (the crypto primitives).

## 14.1 Identity model

NYX has no phone number or email. Identity is built from three independent pieces:

| Piece | Where it lives | Purpose |
|---|---|---|
| `usernameHash` (blind index) | Server (`User.usernameHash`, unique) | Findable-but-anonymous handle. Computed client-side with Argon2id (64 MB, 3 iter). The server cannot reverse it. |
| Device key bundle | Server (`Device` + `PreKeyBundle` + `PreKeyPage`) | X-Wing (X25519 + ML-KEM-768) identity and signed pre-key, ML-DSA-65 signing key, PQ OTPKs (one page row per 50 keys). Used for PQX3DH. |
| Encrypted private keys | Client (`IndexedDB kvStore.nyx_encrypted_keys`) | The master seed, X-Wing encryption keys, ML-DSA-65 signing key — encrypted at rest with a password-derived KEK (Argon2id). |

**Key files:** `web/src/store/auth.ts`, `web/src/lib/keyStorage.ts`, `web/src/lib/crypto-worker-proxy.ts`, `web/src/workers/crypto.worker.ts`, `web/src/utils/crypto.ts`, `web/src/utils/fingerprint.ts`, `server/src/routes/auth.ts`, `server/src/routes/users.ts`, `server/src/routes/keys.ts`, `server/src/routes/sessions.ts`.

## 14.2 Registration (anonymous)

```mermaid
sequenceDiagram
    participant U as User
    participant R as Register.tsx
    participant W as crypto.worker
    participant S as Server /api/auth
    U->>R: display name, username, password
    R->>W: registerAndGenerateKeys(password)
    W-->>R: { pqPublicKey, signingKeyV2, encryptedPrivateKeys, phrase }
    R->>R: hashUsername(username) (Argon2id 64MB)
    R->>S: POST /register (usernameHash, password, keys, encryptedPrivateKeys, deviceName, turnstileToken)
    S-->>R: { accessToken, user, deviceId }
    R->>R: saveEncryptedKeys(encryptedPrivateKeys) to IDB
    R->>R: saveDeviceAutoUnlockKey(password) to sessionStorage
    R-->>U: RecoveryPhraseModal (12-word phrase)
```

- **Proof-of-Work (anti-bot):** `Register.tsx` mines a BLAKE2b/Argon2 challenge via `minePoW` before/around registration; the server issues `GET /api/auth/pow/challenge` and validates `POST /api/auth/pow/verify`. Turnstile is optional and uses `VITE_TURNSTILE_SITE_KEY` (dummy key in dev).
- **Profile:** the display name/bio/avatar are encrypted into `encryptedProfile` (ghost profile) — see §14.9.

## 14.3 Login — password

```mermaid
sequenceDiagram
    participant L as Login.tsx
    participant S as Server
    L->>S: POST /auth/login (usernameHash, password, deviceId?, fingerprint, installationId)
    S-->>L: { user, accessToken, encryptedPrivateKey?, deviceId? }
    L->>L: saveEncryptedKeys if new device; saveDeviceAutoUnlockKey(password)
    L->>L: retrievePrivateKeys(stored, password) -> set hasRestoredKeys
```

- `auth.login()` sets `isUnlocking: true` while decrypting keys, so the "New Device Detected" recovery modal does not flash (`Login.tsx` gates the modal on `!isUnlocking`).
- **Hardware binding:** the server stores `fingerprint` + `installationId` on the device. A login from a different installation with the same account triggers the recovery flow (identity keys are device-bound).

## 14.4 Login — biometric (WebAuthn PRF)

Biometric login uses WebAuthn with the PRF extension to derive a symmetric key that unlocks the vault **without the password**.

```mermaid
sequenceDiagram
    participant L as Login.tsx
    participant B as biometricUnlock.ts
    participant S as Server
    L->>S: GET /auth/webauthn/login/options
    S-->>L: options
    L->>B: unlockWithBiometric(options)
    B-->>L: { authResp, recoveryPhrase }
    L->>S: POST /auth/webauthn/login/verify (authResp)
    S-->>L: { verified, user, accessToken }
    L->>L: setAccessToken + setUser
    Note over L: if recoveryPhrase: restoreFromPhrase -> retrievePrivateKeys -> setDecryptedKeys (RAM only)
```

- **PRF key derivation** (`biometricUnlock.ts`): the PRF salt is `NYX_CYPHERPUNK_LOCAL_UNLOCK_SALT_V1` hashed via BLAKE2b. `setupBiometricUnlock` encrypts the recovery phrase into `localStorage.nyx_bio_vault` with the PRF key; `unlockWithBiometric` decrypts it back.
- **Important invariant (recent fix):** biometric unlock sets decrypted keys **in memory only** (`setDecryptedKeys`). It must **not** overwrite `nyx_encrypted_keys` in IndexedDB — otherwise the password-derived bundle is replaced with a random session key and password login breaks. Password and biometric unlock are fully independent.

## 14.5 Refresh token rotation & silent refresh

- Cookies: `at` (access, 15 min) and `rt` (refresh, 30 days), both `httpOnly`, `SameSite=None; Secure` in prod.
- `POST /api/auth/refresh` rotates the refresh token: marks the old one `revokedAt`, creates a new row chained via `replacedById`, same `familyId`.
- **Reuse detection:** a presented token that is already revoked/replaced is normally a theft signal → the whole family is revoked and the user is force-logged-out. A **5-second grace window** treats a same-device, recently-rotated duplicate as a benign concurrent refresh (multi-tab) and continues the chain instead of revoking.
- **Client side:** `auth.silentRefresh()` is single-flight per tab (`refreshPromise`) and serialized across tabs via `web/src/lib/refreshLock.ts` (Web Locks API, localStorage fallback). It retries up to 3× before giving up.
- **Bootstrap resilience:** on app load, `bootstrap()` tries `silentRefresh()`, then falls back to a direct `GET /api/users/me` (using the still-valid `at` cookie) before logging out. A transient refresh failure no longer nukes the session.

## 14.6 Account recovery & "new device"

- **Recovery phrase:** a 12-word mnemonic that encodes the master seed. `restoreFromPhrase` regenerates the whole key bundle deterministically.
- **`/restore`:** restores keys from the phrase, then logs in with `restoredNotSynced` to re-sync keys to the server.
- **`POST /api/auth/recover`:** recovers a *lost* account using a signature proof over the username hash + new password + new keys (`crypto_sign_verify_detached` against any device signing key). Wipes all devices + authenticators and recreates one.
- **New device gate:** `ProtectedRoute` redirects to `/login` while `hasRestoredKeys === false`; `Login.tsx` auto-opens the recovery-options modal only after login state settles (the `isUnlocking` guard).

## 14.7 Single active device & sessions

An account can hold several `Device` rows (identity history), but only one session is active. A new login or device link revokes the previous session.

- The Rust sidecar enforces **one active WebTransport session per user** (kicking the previous one with `SESSION_REVOKED`).
- `SessionManagerPage` lists sessions (`GET /api/sessions`) and revokes by JTI (`DELETE /api/sessions/:jti` → family revoke + Redis JTI blacklist + KICK + `force_logout`).
- `POST /api/auth/logout-all` revokes every session and blacklists all JTIs.
- **`POST /api/auth/logout` (2026-11-01, audit pass 6 N6-01):** revokes the refresh *family* **and** sends `force_logout` + `KICK` **for that device only** — the kick is planned by `server/src/utils/logoutKick.ts`, which returns `null` when the device id is unknown, so a missing id can never degrade into a global logout. Revoking tokens alone never closed a live relay socket (the relay does not consult the JTI blacklist per frame). It still does not blacklist the family's JTIs in Redis; that remains `logout-all` / `DELETE /api/sessions/:jti` behaviour.
- **Burner guest ids (audit pass 6 N6-02):** `guest_<uuid>` / `burner_<uuid>` use the **full** UUID. They used to be 8 hex chars (32 bit), and since guests have no `User`/`Device` row there is no database uniqueness check — two guests could share one relay channel at ~10k concurrent guests. E2EE content was never affected; the leak was addressing metadata. Guarded by `server/tests/guestIdEntropy.test.ts`.

## 14.8 Trust tiers, panic & emergency eject

- **Trust tier** (`verification.ts`): new accounts are **Sandbox** (rate-limited). Becoming **Verified** requires either WebAuthn registration or solving a PoW challenge (`/api/auth/pow/*`).
- **Panic password** (`keyStorage.ts` `setPanicPassword`/`checkPanicPassword`): a second password whose entry wipes the local vault (Argon2id 19 MB "panic" config).
- **Emergency eject** (`nukeProtocol.ts`): calls `/api/auth/logout-all` first (HttpOnly cookies can't be cleared client-side), then closes the DB, deletes IndexedDB (including dynamically-enumerated stores), OPFS, localStorage/sessionStorage, cookies, unregisters the service worker and redirects.

## 14.9 Ghost profiles & safety numbers

- **Ghost profile:** name/bio/avatar are encrypted with a `ProfileKey` (generated per account) into `encryptedProfile`. The key is shared only with approved contacts via E2EE payloads (`saveProfileKey`/`getProfileKey` in `keychainDb.ts`).
- **Propagation:** when a user edits their profile, the server emits `user:updated` to the user **and to every peer sharing a conversation** (via `UserHiddenConversation`), so chatlist/headers update without waiting for a new message.
- **Safety number** (`utils/safetyNumber.ts`, `SafetyNumberModal`): a fingerprint derived from both users' identity keys; verified state stored per-conversation (`verification.ts`).

## 14.10 Vault export/import & device migration

- **The plaintext JSON vault (`.nyxvault`, `exportDatabaseToJson`/`importDatabaseFromJson`) was removed on 2026-10-29** — see `docs/31` §31.6. It wrote the whole key store as readable JSON (raw `sessionKeys.key`/`groupKeys.key`) and could only be read back by the same dead code path. Backup/restore now has exactly one format: `.nyxbak` (recovery-phrase encrypted, 20 tables), reachable from Settings → Data and from the login recovery modal.
- **Device linking (QR, 2026-10-18) — `SessionManagerPage` → “Link a device” + `/link`:** the signed-in device calls `auth:request_linking_qr`, gets `auth:linking_qr_ready {linkingToken}` (5 min, single use) and renders `…/link?t=<token>`. The new device enters the account password, generates **its own** device keys locally (`registerAndGenerateKeys`, private bundle encrypted with that password — the server never sees plaintext), then `POST /api/auth/link/claim`. The old device receives `auth:linking_request` and approves/denies over REST (`/link/approve|deny`); approval creates the Device row and writes a Key Transparency entry. The new device polls `/link/status/:id` and, once approved, calls `/link/complete` → `{deviceId, usernameHash}` and finishes through the normal `login()` path (single session-creation path; no second token issuer). State machine: `server/src/utils/deviceLinking.ts` (`linking_token:* → link_pending:* → link_state: approved:<deviceId>`), all values sealed at rest. Because NYX enforces one active device, once the new device signs in the old session is revoked by `issueTokens` — the UI says so before scanning. Linking replaces the active device; it does not add a second concurrent device. The new identity also cannot open the server-side contact blob (it is sealed with the vault key derived from the *old* identity private key), so `finishLink` rewrites it via `replaceContactBundleWithLocal()` before navigating — the blob becomes the new identity's (usually empty) contact list instead of a permanently unreadable one; the old contacts themselves arrive through the history archive in `docs/40`, which is pushed back to the server once imported (`pushContactBundle`).
- **QR vault transfer was removed on 2026-10-29** (`MigrationSendPage`/`MigrationReceivePage`, the `migration:*` bridge events, and the 15-minute `is_migrating` two-device window). It required an already-authenticated session on the *new* device, had no e2e test, and left the imported device without a registered `Device` row — the L1 single-active-device check would reject it. History now reaches a replacement device through two paths: the `.nyxbak` archive below (same identity, recovery phrase) and, for `/link` (new identity), the one-time device-addressed archive in `docs/40` — contacts, conversation list and messages are exported after approve and imported after login, then deleted server-side. What does **not** move is crypto state (ratchet/sender-key/keys bound to the old identity) and view-once media.
- **Framed backup restore (`docs/31` §31.6c):** the framed, AEAD-authenticated `.nyxbak` archive built by `lib/backupRestore.ts` is restored per frame with 0–100 % progress, keyed from the recovery phrase via `openFramedBackupWithPhrase`. Entry points: `BackupRestoreModal` (user-picked file or R2 copy) in Settings → Data, and the same modal in the login recovery modal for a new device.
- **Manual backup path, both directions (`docs/31` §31.6b, `BackupExportModal`):** Settings → Data has an “Encrypted Backup (.nyxbak)” action that derives the archive key from the recovery phrase (`deriveBackupKey(normalizeBackupPhrase(phrase), salt)`, salt 16 B written into the header), downloads the archive and can optionally upload the same bytes to R2 (`uploadBackupToCloud`). `BackupRestoreModal` accepts either a user-picked file or a cloud copy (`downloadCloudBackup`, 404 = no cloud backup), so the phrase-keyed path is reachable end-to-end. `executeLocalWipe` deletes the cloud object (`deleteCloudBackup`) **before** `/api/auth/logout-all` — the delete needs a live session, and a “total” wipe that leaves the R2 blob behind would be a false claim.

## 14.11 WebAuthn: attestation, verify, and PRF unlock

Three flows use the same API (`navigator.credentials`), so all three bring up the OS's passkey UI (Google Password Manager on Android, iCloud Keychain on iOS/macOS, Windows Hello on Windows). Browsers **do not have a "local biometric key" API**: `authenticatorAttachment: 'platform'` means "use platform authenticator", and it is the provider who decides whether the credentials are synchronized or device-bound.

- **Registration attestation** (`/api/auth/register/attestation-options`): `direct` + `platform` + UV. The passkey policy (`ABUSE_ATTESTATION_ALLOW_NONE`/`ALLOW_SYNCED`) accepts synchronized passkeys as **unverified** accounts; only tier `hardware` is marked `isVerified=true`.
- **Verify biometric** (`/api/auth/webauthn/register/verify`): `isVerified` only if `credentialBackedUp === false` **and** `userVerified === true`. Synchronized passkeys no longer elevate account status (consistent with attestation policy); the response returns `{ verified, isVerified, deviceBound }` and the client uses that value instead of assuming `true`.
- **Login/unlock passkey** (`/api/auth/webauthn/login/options`): `userVerification: 'required'` and `requireUserVerification: true` — sessions must not be born from presence-only assertions. The challenge cookie is deleted after successful verification. `register/options` also asks UV `required` so that the credentials created can be used to log in.

PRF unlock flow (`web/src/lib/biometricUnlock.ts`):

- **One credential per account:** `GET /api/auth/webauthn/credentials` returns an existing ID credential (from attestation), and Settings uses `setupBiometricUnlockWithExistingCredentials` to enroll PRF on that credential — without creating a second passkey. Only accounts that register via the *untested* route (without an authenticator) will create new credentials.
- **Salt per credential:** new enrollees use a 32 byte random salt stored in the entry vault. Assertion uses `prf.evalByCredential` because the chosen credential is only known after the ceremony. Old entries (without `salt`) still use the legacy static salt + old KDF, so the old vault is not locked.
- **Domain separation:** vault key = `generichash(32, 'NYX_BIO_VAULT_V2|prf|' || credentialId || 0x00 || prfOutput)`. Without an ID label/credential, the raw PRF output becomes the same key for other purposes.
- **Fallback assertion:** if `create()` only returns `prf.enabled` without `results` (common in Chrome/Android), the client immediately performs `get()` with `allowCredentials` to a new credential and a local random challenge — PRF is only used to derive the key on the device, not sent to the server.

**Trust limits:** synced passkey means the private key is held by Google/Apple and is available on other devices. PRF unlock is therefore equivalent to "unlock by Google/Apple account", not device proof; The vault is only as strong as the provider's account. For device-bound assurance, the credential must be `backedUp=false` (Windows Hello/TPM, security key, "this device only"). Vault (`nyx_bio_vault_v2`) is deleted by panic wipe (`nukeProtocol.ts`).

## 14.12 Files to know

| File | Role |
|---|---|
| `web/src/store/auth.ts` | `bootstrap`, `login`, `registerAndGeneratePhrase`, `silentRefresh`, `tryAutoUnlock`, `lockApp`, `setDecryptedKeys`, key getters |
| `web/src/lib/keyStorage.ts` | encrypted keys, auto-unlock key (sessionStorage), panic password |
| `web/src/lib/biometricUnlock.ts` | WebAuthn PRF setup/unlock |
| `web/src/lib/refreshLock.ts` | cross-tab refresh mutex |
| `web/src/lib/nukeProtocol.ts` | emergency eject |
| `web/src/utils/fingerprint.ts` | `getBrowserFingerprint`, `getPersistentInstallationId` (CSRF key + header) |
| `web/src/utils/safetyNumber.ts` | safety number |
| `web/src/utils/verification.ts` | verified status |
| `server/src/routes/auth.ts` | register/login/refresh/recover/webauthn/pow/burner/logout |
| `server/src/routes/users.ts` | profile, devices, block, search, delete account |
| `server/src/routes/sessions.ts` | session list/revoke |
| `server/src/routes/keys.ts` | prekey bundle, OTPKs, initial session, TURN |
