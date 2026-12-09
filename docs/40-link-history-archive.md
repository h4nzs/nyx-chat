# 40 — One-Time History Archive for Link Yield Devices

> **Archive (2026-11-16).** Phases 0–2 have landed and this document **is not a plan
> active**; a follow-up phase was not scheduled. The single version policy is in place
> `38`/`43`. Applicable backup format: `docs/31`.

> **Status: PHASE 0–2 LANDED (2026-10-29).** Already running in code: submit
> `pqPublicKey` in `auth:linking_request`, gate `history` in status/approve,
> `/abort`, `limits`, and five other archive endpoints, export **contacts + conversation list + messages**,
> incremental import (batch 250, UI progress), `pushContactBundle` after import, and
> real e2e that rereads messages with new identity vault keys. Files:
> `server/src/utils/linkHistory.ts`, `server/src/utils/linkHistoryObject.ts`,
> `server/src/routes/linkHistory.ts`, `web/src/lib/linkHistory{Client,Export,Import}.ts`.
> Includes retries: import failure is flagged in `kvStore`
> (`nyx_link_history_pending`, boolean no timestamp), one autotry on app start, and
> "Retrieve history from previous devices" button in Settings → Active Sessions
> (`web/src/lib/linkHistoryRetry.ts`).
>
> **Phase 3 partially LANDED (2026-10-30):** metrics `nyx_link_history_ops_total`
> beserta alarm `NyxLinkHistoryConsumeFailing` + drill, `groupCachedParticipants`
> join archive, **measurable** 10k message benchmark (§40.7), and pagination test `seq`
> after import (§40.13 point 2). **Not yet:** e2e group message after link (§40.13
> point 1) — not verified, not claimed to work.
>
> No message format changed: archive uses container `NYXB` v1 apa
> presence with **random key** (not derived recovery phrase), and none
> new DB table.
>
> Context: `docs/14` §14.10 (`/link` flow), `docs/31` (`.nyxbak` format),
> `docs/28` (DB dump threat). Replacement of the concept of "transfer vault via QR"
> (`migration:*`) which was **deleted 10-29-2026**.

---

## 40.1 Problems

Device link (`/link`, 2026-10-18) creates **new identity**: new device
calls `registerAndGenerateKeys(password)` itself (`web/src/pages/LinkDevicePage.tsx`),
then `POST /api/auth/link/claim` sends the device's **public key** to
old device. The server creates a new row `Device` and publishes a KT entry.

As a result, after a successful link:

| What users expect | Today's reality |
|---|---|
| Chat history follow | Empty. `docs/14` §14.10 calls it explicit: "starts with a fresh identity and **no** history" |
| Contact along | Empty **and** contact bundle on server (`User.encryptedContactBundle`) cannot be opened again (see §40.2 finding 2) |
| Old attachments can be opened | No, because the message lines (including `fileKey`) are missing |

Design goal: one history archive **addressed to one device** (results
link), **single use**, **not server read**, with time window
limited. Not multi-device: NYX remains one account per active session.

---

## 40.2 Three code findings that determine the design

### Finding 1 — message body is sealed with derived vault key *identity private key*, not `masterSeed`

`web/src/lib/shadowVaultDb.ts` lowers the vault key:

```ts
const getVaultKey = async () => {
  const { privateKey } = await getMyEncryptionKeyPair();
  const key = sodium.crypto_generichash(32, privateKey, null); // BLAKE2b-256
  ...
};
```

`content`, `repliedTo`, `senderName/Username/AvatarUrl`, `fileMeta`, `participants`,
`decryptedMetadata` — all `encryptVaultText` (vault keys). `ENC1:`
(`masterSeed`) only for structure columns (`seq`, `expiresAt`, `autoDelete`,
`reactions`, `receipt`, and state ratchet/group).

Consequence: the linked device has a **new identity private key**, so
copying the lines `messages`/`conversations` as is produces a history that
appears **blank** (decryption failed per line), with no obvious errors.

That's the difference with `.nyxbak`: the restore was successful because of the recovery phrase
reproduce `masterSeed` **and** the same private key (`restoreFromPhrase`).
In the link, no phrase is typed — the new device creates a new identity.

### Finding 2 — contacts are also vault-keyed, including a copy on the server

`web/src/lib/contactStore.ts` seals all contact records with
`encryptVaultText` and upload `encryptedBundle` to
`PUT /api/users/me/contact-bundle` with the same key. After identity
changed, the old bundle on the server **cannot be opened** on the new device
(`restoreContactsFromBundle` → "Corrupt/unknown bundle", silent failure).

This loophole **already exists** today, not something this design introduced.

**Status 2026-10-29 (partially fixed):** link flow now calls
`replaceContactBundleWithLocal()` after `login()` and before navigation, so
The dead blob is no longer stored — the link device rewrites the bundle
from its own identity (usually an empty list) and the next restore does not
prints "Bundle corrupt". What still hasn't come back is **content** old contacts;
it's part of this archive (§40.8 step 6).

### Finding 3 — the archive container has received a random key

`CreateBackupOptions.key` in `web/src/lib/backupRestore.ts` is documented
as *"32 byte backup key (random for transfer, or `deriveBackupKey`
for file)"*. So random-key archives do not require format changes,
version, or AAD. The only things that change are **key origin** and **payload shape**.

Design conclusion: **export via decrypting reader, import via writer
which re-seal.** There are no new column maps that must be maintained manually, and
no private key/session key crossing.

---

## 40.3 Promised property

| Property | How |
|---|---|
| Addressed to one device | Archive key `K` (32 B random) is sealed to **X-Wing public key** new device (`pq_box_seal_v2`, envelope `NYS2`) |
| Server cannot read | The server only stores pointers: `sealedKey` (ciphertext), `size`, `digest`. Fill the AEAD archive with `K` |
| Single use | Object R2 is deleted when `consume` (after successful import); state Redis TTL 30 minutes; lifecycle rule `link-history/` as net |
| Only that device can download | Download endpoints use sessions; `req.deviceId` itself is the state name (without a predictable ID parameter) |
| Narrow window | Objects may only be uploaded to newly created devices (≤30 minutes), and can only be retrieved ≤30 minutes after `ready` |
| History can still be read | Contents are archived as **domain objects** (`Message`, `Conversation`, contacts) that have been decrypted, then resealed with new device keys on import |
| Does not duplicate crypto logic | Export using existing reader; import using existing writers (`upsertMessages`, `saveConversation`, `encryptRecord`) |

What **isn't** promised: confidentiality from the server about the *size* of archives and
*time* of transfer (leaked via `size` and timing), and confidentiality of the device
long time (he is the source).

---

## 40.4 Flow

```mermaid
sequenceDiagram
    participant O as Old device
    participant S as Server (REST + Redis)
    participant R as R2
    participant N as New device

    N->>S: POST /link/claim {token, new public key}
    S-->>O: auth:linking_request {pendingId, deviceName, pqPublicKey, signingKeyV2, linkToken, linkTag}
    Note over O: user ticks "Include history (N messages)"
    O->>S: POST /link/approve {pendingId, expectHistory: true}
    S-->>O: {ok, deviceId}
    O->>O: export (reader) → random K → NYXB(K)
    O->>S: POST /link/history/presign {deviceId, size}
    S-->>O: {uploadUrl}
    O->>R: PUT archive (application/octet-stream)
    O->>S: POST /link/history/ready {deviceId, size, digest, records, sealedKey(K→pqKey_new), signature, signingKeyV2}
    N->>S: GET /link/status/:pendingId → {state: approved, history: ready}
    N->>S: POST /link/complete {pendingId, password}
    N->>S: POST /login (existing session path)
    N->>S: POST /link/history/download
    S-->>N: {downloadUrl, sealedKey, size, digest}
    N->>R: GET archive
    N->>N: verify size+digest → open K → parse → import (writer)
    N->>S: POST /link/history/consume {digest}
    S->>R: DELETE object
```

### Gate `history` (important)

The old device is logged out **as soon as** the new device is logged in (one active device).
If the new device immediately calls `complete` after `approve`, upload
slow ones will be truncated by session revocation.

Therefore `approve` receives `expectHistory: true`, and
`GET /link/status/:id` returns additional:

```json
{ "state": "approved", "history": "preparing" | "ready" | "none" }
```

`LinkDevicePage.waitForApproval` waits for `history !== "preparing"` before
calls `complete`, with a 60 second limit (then continue without history; object
late ones become orphans and the lifecycle rule is removed). Unchecked, `history`
directly `none` and no delay.

---

## 40.5 Format & kripto

| Element | Value |
|---|---|
| Container | `NYXB` v1, header 32 B, frame AEAD, AAD `nyxb:v1:<type>:<index>:<count>` — **unchanged** |
| Content key `K` | 32 random bytes (`random_bytes`), only lives in old device memory |
| Frame length | Existing 1024 B padding (total size hides length per message) |
| Salt headers | 16 random bytes (not used by `K` line; written anyway so header is valid) |
| `scramble` | `true` — frames of the same type are not arranged according to social structure |
| `digest` | BLAKE2b-256 over the final archive bytes, hex 64 |
| Key wrapper | `pq_box_seal_v2(JSON{v:1, k:b64, n:<jumlah pesan>, d:<ISO>}, pqPublicKey_new)` → envelope `NYS2` |
| Sign "this is not .nyxbak" | Each chunk carries `k: "history"` **inside plaintext AEAD** (see below) |

### Why is the marker in the frame, not new magic

`readBackupChunk` validates the chunk shape (`{table, records}`) and frame type.
Add field `k` in chunk object:

- **authenticated** (follow AEAD, not unAADed header bytes),
- does not change layout, version, or AAD,
- gives two explicit objections that are easy to test:
  - `BackupRestoreModal` rejects history archive: *"this archive is a device history archive, not a backup — open from link flow"*,
  - history import rejects a regular `.nyxbak`.

Rejected alternative: new magic (`NYXH`) — forces a second parse path to
the same benefits, and `docs/31` intentionally keeps one implementation.

**Important consequence:** the history archive payload is a **domain object**, not
storage row (`.nyxbak` = row). Therefore this archive **shouldn't** ever be
enter `writeTables` restore — marker `k` is the runtime fence for it.

---

## 40.6 Kontrak server

### Endpoint

| Method | Path | Auth | Body / results |
|---|---|---|---|
| `GET` | `/api/auth/link/history/limits` | old device session | → `{maxBytes, verified}` (same number as presign enforcement) |
| `POST` | `/api/auth/link/history/presign` | session **old device** | `{deviceId, size}` → `{uploadUrl, size, urlTtl}` |
| `POST` | `/api/auth/link/history/ready` | old device session | `{deviceId, size, digest, records, sealedKey, signature, signingKeyV2}` → `{ok:true}`. `signingKeyV2` must be the same as the uploading device key |
| `POST` | `/api/auth/link/history/abort` | old device session | `{deviceId}` → `{ok:true}` (clear intent/presign/state + object) |
| `GET` | `/api/auth/link/history` | session **new device** | → `{state:'none'\|'ready', size?, digest?}` |
| `POST` | `/api/auth/link/history/download` | new device session | → `{downloadUrl, sealedKey, size, digest, urlTtl}` |
| `POST` | `/api/auth/link/history/consume` | new device session | `{digest}` → `{deleted:true}` |

`download` and `consume` do not receive `deviceId`: state read from
`req.deviceId` (`requireAuth` already filled it from the JWT claim), so there is no
enumerable ids and no "is this id mine" check can
typo.

### Upload authorization

`presign`/`ready`/`abort` (old device) checks:

1. `Device.userId === req.user.id`,
2. `Device.createdAt` ≤ 30 minutes ago → beyond that `409 DEVICE_LINK_WINDOW_CLOSED`
   (history archives should not be public storage).

**Unverified (sandbox) accounts are NOT rejected** — unlike
`/api/backup/presign`. The reason: this archive is single use, life ≤30 minutes,
deleted after import, and can only be created on devices that have logged in
QR token + approve. Rejecting it leaves the majority of new users out of touch
when changing HP. Cut size limit: **25 MB** until account is verified
(`LINK_HISTORY_SANDBOX_MAX_BYTES`), then move up to quota tier.

> Implementation note: `LINK_HISTORY_ENABLED` is the only new env.
> TTL (30 minute pointer, 10 minute presign/intent) is intentionally a constant in the code
> so that there are no two sources of truth; make env if operator true
> need to tune it.

### State (Redis, sealed `sealAtRest` like `deviceLinking.ts`)

| Key | Contents | TTL |
|---|---|---|
| `link_history_presign:<deviceId>` | `{size, at}` | 10 minutes |
| `link_history:<deviceId>` | `{size, digest, sealedKey, records, signature, signingKeyV2, at}` | 30 minutes |

`ready` is only valid if there is a presign with `size` that is **the same** (catches bug
client: presign 4 MB then PUT 40 MB), `digest` matches `^[0-9a-f]{64}$`, and
`sealedKey` base64url ≤ 4096 characters (X-Wing ct + small payload).

Since 2026-10-30 `ready` also does **HEAD object R2** (`headR2Object`) and
reject `409 HISTORY_OBJECT_MISSING` / `409 HISTORY_OBJECT_SIZE_MISMATCH` if
the object is missing or the size is different from that approved by the presign. Presigned
PUT only binds the size of the body sent via that URL; without HEAD, pointer
`{size, digest, sealedKey}` can point to objects that were never created, and
the new device only realizes it **after** logging in to revoke the old device's session.
The pure decision is on `checkHistoryObject()` so it can be tested without R2.
All `deviceId` in presign/ready/abort are now limited to `min(8).max(64)` in zod
(CUID/UUID load; this value enters HMAC object name and DB query).

### Lock the object

`linkHistoryObjectKey(secret, deviceId)` =
`link-history/<hex HMAC-SHA256(secret, "nyx:link-history:" + deviceId)>.nyxhist`

The extension is `.nyxhist`, **not** `.nyxbak`: the content is not a backup (payload =
domain objects), and operators that find orphaned objects in the bucket are not permitted
try restoring it as a backup.

Same pattern as `backupObject.ts`: deterministic, no `userId`/
`deviceId` is in the object name, and without it the server secret cannot be derived.

### Quota & rate limit

- Size limit = existing tier quota (`backupSizeLimit`: 100 MB FREE /
  500 MB SUBSCRIBER), cut to **25 MB** for unverified accounts
  (`LINK_HISTORY_SANDBOX_MAX_BYTES`).
- `uploadLimiter` (20/hour) for presign; `generalLimiter` for the rest.
- Content-Type locked `application/octet-stream`; `urlTtl` clamped 30–900 seconds.

### Configuration

| Env | Default | Notes |
|---|---|---|
| `LINK_HISTORY_ENABLED` | `on` | `off`/`0`/`false` → all `/link/history/*` endpoints are not mounted (404), not 403 |

TTL and size limits are deliberately **constants in the code** (single source of truth):
`LINK_HISTORY_TTL_SECONDS` 1800, `LINK_HISTORY_PRESIGN_TTL_SECONDS` and
`LINK_HISTORY_INTENT_TTL_SECONDS` 600, batas sandbox 25 MB. Env
`LINK_HISTORY_TTL_SECONDS`/`LINK_HISTORY_MAX_BYTES` which was planned
**not** present in this build — don't turn it on on `.env` and assume
berpengaruh.

`BACKUP_KEY_SECRET` is reused as an HMAC secret (already a pattern; rotation
makes old archives undiscoverable — just like backups).

### Metrics — LANDED 2026-10-30

`nyx_link_history_ops_total{op,result}` (`server/src/utils/metrics.ts` →
`LINK_HISTORY_OPS`), without identity label (WS-G rule; `deviceId` UUID form
so metric keepers reject it):

- `op ∈ presign|ready|abort|download|consume`,
- `result ∈ ok|denied|missing|error`.

`denied` = intentional policy denial (4xx: device does not belong to account,
link window closed, wrong protocol/size order, `NO_HISTORY`), `missing` =
the condition is lost because the TTL is used / has been consumed (not an error
client: `GET /` → `none`, `download` → 404, `consume` idempotent), `error` =
infrastructure failure (R2/Redis/DB) — only the latter is feasible
alarms. `GET /limits` and `GET /` (status) are intentionally not counted: they are cheap
and called repeatedly while the client monitors.

Alarm `NyxLinkHistoryConsumeFailing`: `sum by (result) (increase(nyx_link_history_ops_total{op="consume",result="error"}[1h])) > 0`
for 10 minutes (severity high) — consumer failure means the archive has already been imported
but the object is left on R2, and the client only writes `console.warn`
so that without this alarm it is not visible from anywhere. The drill is in
`ops/prometheus/tests.yml` (one firing + one non-firing which proves
valid consumption of `ok`/`missing` does not trigger it); `scripts/drill-alerts.sh` passed
43 rules.

---

### 40.6.1 R2 not configured: 503 instead of 500 (2026-11-03)

`POST /history/presign` calls presign R2 without checking credentials, so
deployment without `R2_*` answered 500 from the Aws SDK ("No value provided for input
HTTP label: Bucket"). In e2e/CI it reads like a client, and device bug
keep exporting archives for a long time (can be tens of MB) before being rejected. Now:

- `r2Configured()` (`server/src/utils/r2.ts`, one source with
  `/api/uploads`) checked first → **503 `LINK_HISTORY_UNAVAILABLE`**.
- `GET /history/limits` includes `available: boolean`; client
  (`getHistoryLimits`) uses it to stop **before** exporting the archive.
- `web/e2e/deviceLinking.spec.ts` reads that value: if `false`, archive assertion
marked **skipped** via test annotation (QR flow → secret tag → approve → fixed login
fully tested), and what was proven was just the opposite — no contact nor
conversations that cross without R2. Fields that the old server did not send
treated as “don't know” (`available !== false`), not “no
available."

## 40.7 Export on legacy devices

New module `web/src/lib/linkHistoryExport.ts`, uses existing **reader
exists** — not a raw query to storage:1. `HISTORY_TABLES = ['contacts','conversations','messages','groupCachedParticipants']`.
   `groupCachedParticipants` (2026-10-30) joined because the content is only **id**
   group members — are not secrets, and without them the imported groups appear without
   member list until the server resends its cache. It was written as is
   (without resealing), different from `profileCache` which remains thrown away
   (the profile blob is sealed with the old key).
2. **Contact**: `getAllContacts()` (already decrypted `data`), form = regular contact record.
3. **Percakapan**: `shadowVault.getAllConversations()` → objek `Conversation`
with `participants`/`decryptedMetadata` already decrypted. `unreadCount`
   zeroed in the copy (badge 99+ on new device = lie).
4. **Message**: `shadowVault.getMessagesForExport()` → `db.messages.toArray()`
   then decode with the same **line→`Message`** function used
   `getMessagesByConversation`. Small refactor **inside** `shadowVaultDb.ts`
   (fixed “don't break crypto files” rule): `decodeMessageRecord(row)`
   extracted and called old reader or export. There is no new column map.
5. **What is discarded on export** (conscious choice, not forgetting):
   - line `waiting_for_key` / `error` (no contents to display),
   - messages whose `expiresAt` have passed,
   - view-once (view-once media metadata **not** included; see §40.13 point 4),
   - `receipt` (delivered/read tick) → empty, so that import does not send a receipt,
   - `seq` **maintained** (server sequence number per conversation is still valid for
     the same account; without it "load old messages" loses cursor),
   - `offlineQueue`, `pendingHeaders`, `messageKeys`, `skippedKeys`, all
     `identityKeys`/`preKeys`/`sessionKeys`/`ratchetSessions`/`pqDrSessionsV2`,
state group, `kvStore`, `storyKeys` — see §40.11.
6. Bangun arsip: `createFramedBackup({ store: historyStore, key: K, salt, tables: HISTORY_TABLES, chunkBytes: 256 KB, scramble: true, marker: 'history' })`
(+ small `marker` option in `buildBackupFrames`). **`historyStore` it's not
   `liveBackupStore()`**: `readTables` returns the result domain object
   steps 2–4, not the storage row — that's the point that differentiates this archive from `.nyxbak`.
7. `sealedKey = await sealForDevice(JSON.stringify({v:1,k,n,d}), pqPublicKey_new)`.
8. Before presign, read `GET /link/history/limits` (account effective quota: tier,
   25 MB deducted if not verified). If `size > maxBytes`, cancel
   **no upload** and throw `HistoryArchiveTooLargeError` which brings
both numbers; UI displays "archive {{size}} MB exceeds {{limit}} MB quota —
delete some media then link the device again" and exporter calls
   `abort` so new devices don't wait 60 seconds. Endpoint `limits`
   used to prevent clients from saving copies of quota constants; if that endpoint
   unreachable, the presign server remains the last enforcer.

### On-device cost (measured 2026-10-30)

`web/src/lib/linkHistoryBench.ts` (`pnpm --filter nyx-web run bench:linkhistory`,
same pattern as `backupBench`) on a 10,000 message fixture (160 B contents,
10% with `fileMeta`) + 20 conversations + 200 contacts + 7 group participant cache:

| Phase | Time | Top of the heap | RSS Peak |
|---|---|---|---|
| export (table → AEAD frame + digest) | 932 ms | 106MB | 268MB |
| import (parse + verify + write) | 240 ms | 106MB | 282 MB |

Final archive **3.46 MB / 17 frames**. Gate limits are coded
(`LINK_HISTORY_BENCH_BUDGET`): 30 s per phase, 256 MB archive — deliberately loose,
the figures reported. Rerun in the same session (after link hardening)
gave export **960 ms** / import **249 ms** with a fixed archive of 3.46 MB / 17
frame — inter-run variation ±5%, gate unchanged.

The limitations are honest: the import writer was injected as a no-op, so **resealing
(crypto worker) and real SQLite/OPFS writes not included**; this figure is the limit
bottom for serialization + archive. The 3.46 MB figure also indicates 1 KB padding
per frame hides per message length but **not** total volume —
archive size still gives away roughly the amount of history (§40.10).

## 40.8 Import on new device

New module `web/src/lib/linkHistoryImport.ts`:

1. `GET /api/auth/link/history` → if `none`, finished without UI.
2. `POST …/download` → download (regular fetch, not `api()` because the R2 URL is full).
3. Verify `size` **and** `digest` before touching the key. Wrong → stop
   **without** `consume` (archives can still be retrieved up to the TTL).
4. `openSealedForDevice(sealedKey, pqPrivateKey)` — `pqPrivateKey` from
   `useAuthStore.getState().getPqEncryptionKeyPair()` (already there; don't need it
   password again because the vault was just opened by `login()`).
5. `parseBackupArchive(bytes, K)` → per chunk `readBackupChunk` → **required**
   `k === 'history'`; then write **per batch 250** via existing writer:
   - `messages` → `shadowVault.upsertMessages(batch)` (re-sealing `content`
with **new** vault key, filling `orderBucketMs`, and filter "Shield"
     create idempotent repetition),
   - `conversations` → `shadowVault.saveConversation(conv)`,
   - `contacts` → penulis kontak (`encryptRecord` + `notifyContactsChanged`),
- `groupCachedParticipants` → direct write (not secret; name cache).
6. After success: `pushContactBundle()` so that you can bundle on the server again
   opened new identity (closing finding 2), then `POST …/consume`.
7. `consume` failed (network) → do not fail import: row is safe; servers
   delete objects via TTL.

Due to import **merge** (`bulkPut` per id, without `clear()`), reimport does not
duplicates and does not delete anything the new device creates itself.
This is the reason `writeTables` restore (which replaces the contents of the table) **isn't** reused.

UI: new phase in `LinkDevicePage` (`'importing'`) with number of messages already
enter the vault; failure → `markHistoryImportPending()` (boolean plaintext in
`kvStore`, not identity data and no precision time), toast, and
`linkHistoryRetry.ts` which:
- run **one** automatic test at next app start (effect in
  `App.tsx`, just after `user && hasRestoredKeys`; `autoAttempted` holds
  StrictMode so as not to fire twice, and concurrent attempts share one
  promise so a 10 MB file isn't downloaded twice),
- displays the "Retrieve history from previous devices" button in Settings →
  Active Sessions as long as the marker exists,
- clears marker on success, on `{state:'none'}` (TTL timed out /
  already consumed → nothing can be repeated), and on normal imports that
  success; subsequent failures retain the marker as long as the archive exists.

---

## 40.9 Failure matrix

| Kejadian | Perilaku |
|---|---|
| Old device never uploads (crashes/closes tab) | `history: preparing` → timeout 60 s → advanced link without history; no orphan states (TTL 10/30 minutes) |
| Upload completed, new device never `download` | State + expired object; lifecycle `link-history/` deletes objects ≤24 hours |
| Download truncated / objects swapped | `size`/`digest` failed → import aborted, state **not** burned, user can try again |
| `sealedKey` cannot be opened (wrong device / wrong key) | `openSealedForDevice` throws → import abort, state intact |
| Import failed in the middle (browser storage quota, tab closed) | The previous batch has been saved; reimport resume (idempotent per id) |
| `consume` failed | Imports remain successful; object deleted TTL/lifecycle |
| `LINK_HISTORY_ENABLED=off` | All endpoints `/link/history/*` are missing (404). Link still works; old device displays failed toast and new device continues after waiting ≤60 sec |
| History archive opened via "Restore from .nyxbak" | Rejected by marker `k` (§40.5), instead written as broken line |
| `.nyxbak` is fed to history import | Rejected: no marker `k` |

---

## 40.10 Privacy & residuals

**What the server sees:** archive size, digest (ciphertext hash), upload time
and download, `deviceId` is involved. No content, no contact list,
no message count (message count is in `sealedKey`, which is also
ciphertext).

**What R2 sees:** opaque blob below `link-history/` (do not render
public domain — same rules as `backups/`, `docs/10`).

**Honest residual:**

- Archive size leaks *roughly* the amount of history (1 KB padding per frame
  only hides the length per payload).
- Message timestamps are carried over; that is indeed the purpose of the new feature, and device
  into a second copy of history (new device dump = old history).
- The server can **remove** the archive (DoS) or reject `download`. Integrity
  contents are AEAD guaranteed, so substitution results in failure, not false data.
### 40.10.1 Recipient key authenticity: QR secret + tag (2026-12-03)

Previously the old device sealed `K` to `pqPublicKey` which **it received via
server** (`auth:linking_request`). A malicious/compromised server could swap
key it with his own, sealing `K` into the fake key, then reading the entire thing
archive. Import on new device fails to open `sealedKey`, but data confidentiality
it's gone — with no sign of anything on the old device.

A comparison of 6 digit codes (SAS 2026-10-30) does not close this: the codes only
20 bits, and the server can generate random X-Wing key pairs **offline** until the
code happened to be the same (±10^6 tries) before sending that key, so both
screens display the same numbers. The code is also not committed before is
displayed.

**Current model — secret in URL fragment + MAC:**

- Legacy devices create a 256-bit secret `s` per QR and put it in
  **fragment** of the link (`/link?t=… #s=…`, `web/src/lib/deviceLinkTag.ts`).
The fragment never joins the HTTP request, so the server never sees `s`.
- The new device reads `s` from the fragment (scan result or link
  pasted), then send `tag = keyed-BLAKE2b(s, transcript)` to `claim`.
  Transcript = domain + version + QR token + `pqPublicKey` + `signingKeyV2`;
all bytes are counted canonical.
- Legacy devices verify tags with that token's `s` **before**
  approve; approve button is locked and `sendHistoryArchive` recalculates tags
  right before sealing `K` (fail-closed: no `presign`, no
  `ready`). The server only forwards `linkTag` and `linkToken`; he couldn't
  create a tag for another key because it doesn't have `s`.
- Server swapping `pqPublicKey` generated mismatched tags → no
  no approval, no archive. There are no numbers to compare
  human; no path depends on user precision.
- `s` missing (link without fragment, broken fragment, secret not 32 bytes
  base64url) → new device shows “incomplete link” and button
  submit dead; old device refuses to approve.

**Remaining residual (honest):**

- Tags bind **archive recipient key** and QR token, not the entire session.
  `/login` still sends the password to the server to verify the account, so
  A malicious server can still try to read the encrypted key bundle through
  that password. This mechanism covers archive theft, not replaces it
  server-honest-but-curious assumption on password path.
- [SEC 2026-12-03] Proof of filing now EXISTS: legacy device
  signs the manifest `domain‖version‖recipient deviceId‖size‖records‖digest`
with the ML-DSA-65 identity key (`PQ_V2_DOMAINS.HISTORY`), and a new device
  verify it BEFORE opening `sealedKey` or writing a single line
  (`web/src/lib/historyArchiveSignature.ts`). The server must match
  `signingKeyV2` with the upload device lock, so the session cannot be acknowledged
  use another device key.
- [SEC 2026-12-03] Signer key tied to QR: legacy device put
  `k = BLAKE2b-256(signingKeyV2)` in fragment (`/link?t=…#s=…&k=…`). Fragment
  is never sent to the server, so the server cannot present the key
  self-made: the key that comes with the archive must hash the same as
  that pin (`verifyHistoryManifest(..., expectedSignerPin)`), and the pin is saved
  on the new device to keep import retries checking.
- Why not KT: when `approve`/login, the account identity has been rotated to
  NEW device key, so KT at import only loads the new key.
  Comparing with older entries requires historical lookup which is not provided
  KT API. QR pins are existing, independent off-line channels
  on KT and its availability.
- `s` lives in the new device's browser history (fragment) until the page
  closed; whoever reads that history can claim the link first.
  It's the same as holding a physical QR, and the link still requires approval
  old device.
- The server can still hold `sealedKey`; without `K` the blob is useless.

### 40.10.2 Overview of relay path adversarial & Redis (2026-10-30)

Tested question: when realtime relay (`realtimeHandlers.ts` →
`socket.io`/sidecar → `redisBridge.ts` pub/sub) or the contents of Redis are read by the attacker,
Can historical archives be read, falsified or replayed?

| Surface | The passing | Why not open the archive |
|---|---|---|
| Relays, `auth:request_linking_qr` | random 32 byte token (hex), TTL 300 s | token only for devices that display QR (`emitEventToUser(..., deviceId)` limits to that device) |
| Relays, `auth:linking_request` | `pendingId`, device name, `pqPublicKey`/`signingKeyV2`, `linkToken`, `linkTag` | PUBLIC key + MAC; `K` and archive contents are missing. `linkTag` is useless without `s` (never goes to server) |
| Redis `linking_token:<token>` | `{userId, deviceId}` | sealed `sealAtRest`, and token expires 5 minutes |
| Redis `link_history*` | sealed pointer `{size, digest, sealedKey, records, signature, signingKeyV2}` | `sealedKey` = X-Wing ciphertext to new devices; the server can open it but the contents still cannot be decrypted. `signature`/`signingKeyV2` = ML-DSA archiver, client verified |
| R2 `link-history/<hmac>.nyxhist` | archive blob | PUT/GET directly from the client via presigned URL; archive bytes **never** pass through relays or API processes |
| HTTP `download` | `sealedKey`, `records`, `signature`, `signerSigningKeyV2`, `deviceId` + URL GET 300 s | only for that device session (`req.deviceId`), state name = `deviceId` session, not request parameter → no enumerable id |

Review conclusion (no code changes required):

- **Read:** no path takes `K` to the server. The only path that
  used to be able to leak it — server swapped `pqPublicKey` — closed QR secret tag (§40.10.1)
  (§40.10.1), and `sendHistoryArchive` recalculates the code from that key
  actually used to seal.
- **Fake:** AEAD bound archive bytes; client verifies `size` **and**
  `digest` before the lock is opened (`receiveLinkedHistory`), so substitute the contents
  ends up as a failure, not fake data. The server can't either
  registering a pointer to a non-existent object: `ready` commits `HEAD`
  (`checkHistoryObject`) and the object key is HMAC, not a predictable name.
- **Enumeration:** `pendingId` = UUID v4 (122 bit) and `GET /link/status/:id`
  public only opens `pending`/`approved`/`history`, without account identity;
  the archive status itself can never be read via another device ID.
- **DoSing/removing:** the server can hold `download`, delete objects,
  or don't forward `pqPublicKey` (old device then can't downgrade
  code → archive is not sent, and the new device only loses history).
  Everything loses availability, not confidentiality — and it's all visible
  as a failure at the client, not a successful silent import.

**New residuals logged here (not yet closed):** malicious servers and
saves a copy of the `sealedKey` + object from the previous **link to the device
Same** can play back the old archive (deterministic object key per device,
The old `sealedKey` can also still be saved). The contents are original — made on old devices
valid — so all that can be achieved is **rollback history** to the snapshot
older, not a forgery or read. Closing it requires a nonce per link in
in AAD archive (or server committed counter) and it changes format;
not done.

---

## 40.11 The opt-outs (and why it's not "like Signal")

Signal transfers **entire database** on link because identity is shared
between devices (multi-device, same identity, session can be continued on
any device). NYX is intentionally different: link = **new** identity, one session
active. Copying crypto state is therefore not only unnecessary, but wrong:
The state is bound to a private key that does not move.

| Not participating | Reason |
|---|---|
| `identityKeys`, `preKeys`, `sessionKeys`, `ratchetSessions`, `pqDrSessionsV2` | Bound to a new identity; copying it creates an unusable and confusing state `PROTOCOL_RESET` |
| `groupKeys`, `groupSenderStates`, `groupReceiverStates`, `groupSkippedKeys` | Addressed to old `deviceKey`; **new** group messages arrive via distribution to new key |
| `messageKeys`, `skippedKeys` | Just to decrypt ciphertext; content has been carried as plaintext-inside-`K` |
| `kvStore` | Device local preferences (theme, auto-unlock, state KT/gossip) — not history |
| `storyKeys`/story | Ephemeral (24 hours); moving it turns on content that would otherwise be dead |
| `offlineQueue`, `pendingHeaders` | The send queue belongs to the old device; bring it = resend message |
| `profileCache` | Can be re-fetched from the server; bring along the profile blob sealed with the old key |

---

## 40.12 Phase, file, and gate plans

### Phase 0 — road opening (no data) — **LANDED**
- `server/src/routes/auth.ts`: `auth:linking_request` sends `pqPublicKey`
  (without this the archive key cannot be sealed to the new device).
- `GET /link/status/:id` + `approve {expectHistory}`: field `history`
  (`none|preparing|ready`).
- Test: `server/tests/deviceLinking.test.ts` (payload contains `pqPublicKey`).

### Phase 1 — transport & key (payload: contacts + conversations) — **LANDED**
- `server/src/utils/linkHistory.ts` (pure state machine above
  `LinkingStore`/`LinkingSealer`) + `linkHistoryObject.ts` (HMAC key, quota,
  clamp TTL).
- `server/src/routes/linkHistory.ts` (7 endpoints, including `abort` and `limits`) installed in
  `app.ts` behind `LINK_HISTORY_ENABLED`.
- `web/src/lib/linkHistoryClient.ts` (REST + seal/open + upload/download),
`linkHistoryExport.ts`/`linkHistoryImport.ts` with stage 1 table.
- `LinkDeviceModal` (tick + upload progress) and `importing` phase in
  `LinkDevicePage`; i18n key in **4 languages** (`en/es/id/pt-BR`).
- Gate: `server/tests/linkHistory.test.ts` (13 cases) +
  `web/src/lib/__tests__/linkHistory.test.ts` (6 cases) + e2e
  `web/e2e/deviceLinking.spec.ts` (contact actually reaches the new device,
  server state `none` after import).

Evidence e2e 2026-10-29: old device seeds one contact → link → archive
uploaded → new device reads it with new identity vault key →
`GET /api/auth/link/history` becomes `none`.

### Phase 2 — messages & progress — **LANDED**
- `decodeMessageRecord` extracted in `shadowVaultDb.ts`; `getMessagesForExport()`
  discard expired, view-once, and `waiting_for_key` messages, as well
  empty `receipt` (no fake receipts when importing).
- Import write messages per batch of 250 via `upsertMessages` and report
  `{frame, totalFrames, messages}` to UI (`auth:link.import_progress`, 4 languages).
  Since 2026-10-30 **all** frames are validated (marker `k` + table name) before
  first text, so that the final frame is deformed and does not leave a line
  partial; locked `linkHistory.test.ts` (batch 1 + wrong marked end frame).
- `pushContactBundle()` after import + `loadConversations()` for conversation
  Import results immediately appear in the sidebar.
- Gate: `web/src/lib/__tests__/linkHistoryMessages.test.ts` (message projection) +
  batch/progress case in `linkHistory.test.ts`; e2e expands
  `web/e2e/deviceLinking.spec.ts` (3 old messages → link → new device reading
  repeat all three via `getMessagesByConversation`, contacts appear,
  `GET /history` → `none`). Separate spec `linkHistory.spec.ts` not created:
  The QR + approve flow is already expensive, and adds a second context in the same spec
  maintain a single user journey.
- Retry: `web/src/lib/linkHistoryRetry.ts` + on button
  `SessionManagerPage` + effect app start on `App.tsx`; test
`web/src/lib/__tests__/linkHistoryRetry.test.ts` (7 cases: no marker no
  touches server, success/expired clears marker, fails
  maintain it, two simultaneous calls = one download, auto attempt once
  per app start).
- Not yet: 10k message benchmark.

### Phase 3 — operational & evidence — **PARTIALLY LANDED (2026-10-30)**
- `metrics.ts` (`LINK_HISTORY_OPS`) + increment at 5 op + alarm
  `NyxLinkHistoryConsumeFailing` + drill `tests.yml` — **LANDED** (§40.6).
- `LINK_HISTORY_ENABLED` is already in `.env.example` and is being guarded
  `server/tests/envExample.test.ts` (Phase 1 section).
- Benchmark 10k messages (pattern `backupBench`) — **LANDED**: harness
  `web/src/lib/linkHistoryBench.ts` + runner `linkHistoryBench.test.ts`
(`bench:linkhistory`), figure noted in §40.7.
- Pagination `seq` after import — **LANDED**: `olderPageCursor`
  (`web/src/utils/messageOrder.ts`) is used `loadPreviousMessages`,
  locked by `web/src/lib/__tests__/linkHistoryPagination.test.ts`.
- **NOT:** e2e group message after link (§40.13 point 1). Not because of the code
  declared correct, but because there has been no valid run: E2E on this machine
  must be run against a local API (`docs/11` §11.2 — `VITE_API_URL` absolute
  in `web/.env` used to point the suite to the production API; now forced
  relative by `playwright.config.ts`).

### Quality gate (same as repo rules)
- `npx tsc --noEmit` server & web, `pnpm -r --if-present run test`, `pnpm run lint`
  (oxlint, 0 error), `npx oxlint <file> --report-unused-disable-directives`.
- Fuzz: marker `k` touches `readBackupChunk` → execute
  `pnpm --filter nyx-web run fuzz:parsers`.

---

## 40.13 Open question (requires decision before Phase 2)

1. **Group message after link — NOT VERIFIED (still open).**
   The distribution sender-key is addressed to `deviceKey`; after the new key link.
   E2E two clients (send to the group after the link, the old peer must read) yet
   never run against the correct local stack, so no claims
   "work" in this document. What is known from reading the code: yield device
   a link can send to a group only if it has **decrypted group metadata**
   (pseudonymMap + token map) — and the only source is this archive
   (`conversations.decryptedMetadata` co-exported and rewritten by
   `saveConversation`). If the history import fails/is skipped, the client refuses
   sending with `Group sender pseudonym not available … group metadata v2/v3 undecrypted`; that's the right behavior, but the UX is necessary
   seen. When running its e2e: make sure the API is local (§11.2), not the API
   produksi.
2. **`seq` import — RESPONDED.** The server sequence number remains valid for the account
   same. `olderPageCursor` (`web/src/utils/messageOrder.ts`) selects `seq` message
   **oldest** owned (fallback `createdAt` only for legacy lines) and
   `loadPreviousMessages` sends it as `?before=<seq>`; test
   `web/src/lib/__tests__/linkHistoryPagination.test.ts` imports a real archive
then paginates 60 more messages: no duplicates, no skips,
   stops when `nextCursor` is null.
3. **Contact.** Is `pushContactBundle()` after import enough, or bundle in
   the server needs to be marked "belongs to identity X" so that other devices know when
   should I ignore it? (Recommendation: just push; new bookmark if it appears
   real case.)
4. **View-once.** Disconnected: **not transferred at all** (not tombstone)
   — moving it animates already “burned” content, and tombstones
   without context it's just confusing. View filters in `getMessagesForExport()`.
5. **Range/options.** Full exports can exceed the FREE quota. Phase 3 Options:
   export only the last N months or selected conversations, with preview
   size before uploading.
6. **Object retention.** 30 minutes is enough for one import, but users with
   bad network may need more. Alternative: 2 hours + 6 hour lifecycle,
   with greater temporary storage costs.
