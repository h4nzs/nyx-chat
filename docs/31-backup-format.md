# 31 — Format Backup Ber-frame (spesifikasi)

> **Status: PHASE 1–5 COMPLETE, manual path + R2 reachable UI.** Byte form
> archive: `web/src/lib/backupFormat.ts`
> (13 crypto tests). Keychain payload association: `web/src/lib/backupPayload.ts`
> (12 crypto tests) — §31.6a. Transport `.nyxbak` manual + R2:
> `web/src/lib/backupTransport.ts` and `/api/backup/*` (10 + 11 tests), plus
> Create/Retrieve button in Settings (`BackupExportModal`) and deletion of cloud objects
> during wipe — §31.6b.
> Orchestration restore on replacement device (archive opened with recovery
> phrase): `web/src/lib/backupRestore.ts` (10 test) — §31.6c. Harness benchmark 10k
> message: `web/src/lib/backupBench.ts` — §31.6d (measured numbers, not assumptions).
>
> Context: `docs/45` §45.4 G6 (backup gap), `docs/31` §31.6c (WS-C) and §45.6
> (multi-device aborted → backup is the only recovery path besides
> recovery phrase, for **replacement device**).

---

## 31.1 Why frame

Old implementation (`exportDatabaseToJson`/`importDatabaseFromJson` in
`web/src/lib/keychainDb.ts`) exports **one big JSON** containing all the tables
vaults. Three issues the new format covers:

| Problem | Consequences | Treatment in new format |
|---|---|---|
| Total leak size | Number of messages/contacts/groups read from file length | Each payload is padded to a fixed block (§31.3) |
| Without integrity | Truncated/scrambled files are still "partially valid" | AEAD per frame + AAD binding `(type, index, count)` (§31.4) |
| Without form validation | Different versions/layouts are not detected before the data is used | Magic + `formatVersion` verified before decryption (§31.2) |
| Peak memory | `JSON.parse` entire vault | Parser runs per frame (§31.5) |

Design reference: `libsignal/rust/message-backup` (frame, padding, key.rs,
scramble) — it is the **properties** that are adopted, not the byte layout:
Signal validates `serialize(backup) == serialize(export(restoreFrom(backup)))`;
on NYX the property was tested as *byte-identical roundtrip for payload*, with
nonce that can be injected into the test.

---

## 31.2 Archive layout

Header (32 byte, absolute offset):

| Offset | Size | Fields | Value |
|---|---|---|---|
| 0 | 4 | `magic` | ASCII `NYXB` |
| 4 | 1 | `formatVersion` | `1` |
| 5 | 1 | `flags` | `0` (reserved) |
| 6 | 2 | `frameCount` | u16 BE, 1..65535 |
| 8 | 16 | `salt` | salt KDF (§31.3) |
| 24 | 8 | reserved | nol |

Frames (sequentially, without inter-frame padding):

| Size | Fields | Notes |
|---|---|---|
| 1 | `type` | `BackupFrameType` (1..7) |
| 4 | `index` | u32 BE, **required** 0,1,2,… (parser checked) |
| 24 | `nonce` | XChaCha20-Poly1305, random per frame |
| 4 | `ciphertextLength` | u32 BE, ≥ 16 (tag) |
| n | `ciphertext` | `payload ter-pad` + tag Poly1305 16 byte |

A valid archive ends **exactly** at the end of the last frame; Excess bytes are rejected.

---

## 31.3 Keys & padding

**KDF.** `deriveBackupKey(recoveryPhrase, salt)` = Argon2id over
`recoveryPhrase.normalize('NFKD')`, 32-byte output, parameters identical to
`ARGON_VAULT_CONFIG` (`workers/crypto.worker.ts`):

```
memorySize = 131072 KiB (128 MB), iterations = 4, parallelism = 1, hashLength = 32
```

The numbers are pinned by test (`BACKUP_KDF_PARAMS`), because it lowers them
adds to the load on low-end devices, and increasing it means old backups won't work
can be opened with the old assumptions (salt is still stored in the header, so changes
**fixed** parameters must be accompanied by increments of `formatVersion`).

**Padding.** Before encrypting, the payload becomes:

```
[original length u32 BE][payload][zero padding to a multiple of 1024 bytes]
```

The original length is stored **inside** the plaintext, so without a key there is nothing
can differentiate a 10 byte payload from a 1000 byte payload — both produce frames
same size (tested). Non-zero padding after decryption = violation
integrity (`Frame padding is not zero`).

---

## 31.4 AAD (anti-tamper/reorder/truncate)

Each frame is AEADed with AAD ASCII:

```
nyxb:v<formatVersion>:<type>:<index>:<frameCount>
```

Consequently, without a separate checksum:

- **tamper** 1 byte → tag failed,
- **reorder** two frames of the same size → `index` in the frames no longer match
  with different reading order **and** AAD → failed,
- **truncate** (discard last frame / cut bytes) → `frameCount` no
  fulfilled / inconsistent length → failed,
- **wrong key** → tag failed (not producing garbage data).

---

## 31.5 API

```ts
// derive key from recovery phrase + salt in header
const key = await deriveBackupKey(phrase, salt);

// build archive (frames in final order)
const { bytes, salt } = buildBackupArchive({ frames, key, crypto });
// → 32 byte header + frame; random salt 16 bytes if not given

// read header without key (validate file type + fetch salt)
const { frameCount, salt, formatVersion } = readBackupHeader(bytes);

// parse + full verify (throws BackupFormatError for all cases in §31.4)
const { frames } = parseBackupArchive(bytes, key, crypto);
```

`crypto` is `BackupCryptoBackend` (`randomBytes`, `aeadSeal`, `aeadOpen`).
Production injects adapters from sodium worker instances
(`libsodiumBackupCrypto(sodium)`), test injects the same adapter as
direct libsodium-wrappers — **one implementation**, so production behavior and
the behavior being tested cannot deviate.

Environmental note: AAD and magic are built with internal ASCII encoders, right
`TextEncoder`, because in the jsdom/vitest environment `TextEncoder().encode()`
returns `Uint8Array` from another realm and libsodium rejects it
(`unsupported input type for additional_data`).

---

## 31.6a Phase 2 — payload association (completed)

`web/src/lib/backupPayload.ts` maps the vault table (Dexie version 8 era, present SQLite line)
into frame `backupFormat`, and back. Test at `backupPayload.test.ts` using crypto real
(libsodium + Argon2id + framed archive).

**Table → frame type** (`BACKUP_TABLE_FRAME_TYPE`, 25 tables). Type used:
`Account` (identity + crypto session: `identityKeys`, `preKeys`, `sessionKeys`,
`ratchetSessions`, `pqDrSessionsV2`), `Contacts` (`contacts`), `Conversation`
(`conversations`, `groupKeys`, `groupSenderStates`, `groupReceiverStates`,
`groupSkippedKeys`, `groupCachedParticipants`), `Message` (`messages`,
`messageKeys`, `skippedKeys`, `pendingHeaders`, `offlineQueue`,
`sqliteMessages`), `Story` (`storyKeys`), `Settings` (`kvStore`, `profileCache`,
`sqliteMeta`, `sqliteKv`), `Attachment` (`mediaKeys`, `attachments`; frame type
`8`, §31.6e). `Tombstone` is reserved (placeholder), not yet produced.

**Payload shape.** One frame = one *chunk*: `{ table, records: [...] }` in
JSON. Notes in `encodeBackupValue` are recursive first, so `Uint8Array`,
`ArrayBuffer`, all `ArrayBufferView`, and `Date` persist through markers
`__type` (compatible with legacy JSON exports). Unsupported type
(function/symbol/bigint) **rejected**, not silently discarded — backup that
"successful" but missing fields is a bug that is only seen on restore.

**What was intentionally NOT done:** the at-rest value (`ENC1:`) **wasn't** decrypted.
Backup contains the ciphertext as is; `masterSeed` comes from the recovery phrase
the same, so the value remains readable on the replacement device without creating
backups depend on the live state.

**Determinism & chunking.**

- Tables are processed in a fixed `BACKUP_TABLE_ORDER`; notes are sorted
  based on the primary key (`BACKUP_TABLE_KEY_PATH`). The input sequence does not
  influence the results (tested).
- When one table's JSON passes `chunkBytes` (default 256 KB), a new frame
  started — peak memory per frame is limited and `frameCount` remains below
  u16 limit as long as capacity is ≈ 16 GB. Exceeding `BACKUP_MAX_FRAMES` = error
  explicit, not silent cutting.
- `scramble` (optional, requires key): deterministic Fisher–Yates permutation
  has key seed + number of frames, so that frames of the same type are not arranged
  according to social structure, while re-exporting from the restored state remains the same
  byte-identik (diuji).

**Honest limitations:** `frameCount` is in the **plaintext** header, so it's a count
total frames remain visible from the file; all that scramble hides is
grouping (frames of the same type next to each other). Hides the number of frames
change format layout → mandatory raise `formatVersion`.

**Hard validation tested:** unknown tables (when building & when reading),
frame type does not match table, payload is not JSON, value marker is not
known, unsupported value type, and archive without records.

> Realm note: `encodeBackupValue` uses `ArrayBuffer.isView`, **not**
> `value instanceof Uint8Array`. In the jsdom/vitest typed array environment you can
> comes from another realm, and `instanceof` fails there so the value is binary
> incorrectly encoded into numeric keyed object `{0:..,1:..}` — a real bug that
> caught by this test, in line with the UTF-8 encoder reasoning in §31.5.

---

## 31.6b Phase 3 — transport `.nyxbak` (completed)

**Manual path (always available, serverless).** `web/src/lib/backupTransport.ts`:
`startBackupFileDownload` downloads the archive bytes as `nyx-backup-<UTC>.nyxbak`,
`readBackupFile` reads user selected file and **validates header**
(magic/version/long) before the data hits the lock. Foreign/truncated files
rejected early.

**UI entrance (2026-10-16).** Previously these functions had **zero
caller** for file path: archive at that time was only born from the QR path
(`MigrationSendPage`, random key sealed to receiver — deleted 10-29-2026),
so the phrase-keyed file path has no file source at all.
Now two buttons in the Data → Settings module close it:

| Component | Role |
|---|---|
| `web/src/components/BackupExportModal.tsx` (“Encrypted Backup (.nyxbak)” button”) | Take the recovery phrase (auto-unlock key, or password prompt) → random salt 16 bytes → `deriveBackupKey(normalizeBackupPhrase(phrase), salt)` → `createFramedBackup({ …, salt })` (the same salt is written in the header) → `startBackupFileDownload`. Optional: upload **same** bytes via `uploadBackupToCloud` |
| `BackupRestoreModal` (“Restore from .nyxbak File” button) | Two sources: user-selected file **or** `downloadCloudBackup()` (404 distinguished as “no cloud backup”). Both enter the same line `openFramedBackupWithPhrase` |

`normalizeBackupPhrase` (`trim` + `lowercase`, one implementation in
`backupRestore.ts`) is used in the export path **and** restore, so an archive is created
in one place it cannot fail to open because of different normalization rules.

**Delete when account is deleted.** `purgeUserCloudObjects`
(`server/src/utils/uploadsLedger.ts`) deletes the attachment via the ledger, then derives the
backup object key via `deriveBackupObjectKey(env.backupKeySecret, userId)` and deletes it. Used by `DELETE /api/users/me` **and** dead-man switch (`jobs/systemSweeper.ts`) so that both account
destruction paths sweep the same number of objects. This is not optional: the object key
deliberately **does** not carry the userId, so a prefix filter on `${userId}-` never
sweeps it.

**Delete on wipe.** `executeLocalWipe` calls `deleteCloudBackup()` **before**
`/api/auth/logout-all` (endpoint `DELETE` needs a live session; after logging out the object in
R2 cannot be deleted anymore). The failure is best-effort and does not stop the wipe
local. Locked by `web/src/lib/__tests__/nukeCloudBackup.test.ts` (sequence +
“Failed to delete but continue”).

**R2 path (optional).** Endpoint at `server/src/routes/backup.ts`:

| Method | Path | Role |
|---|---|---|
| `POST` | `/api/backup/presign` | URL PUT presigned; body `{ size, urlTtl? }`; `uploadLimiter` (20/hour) |
| `POST` | `/api/backup/download-url` | Presigned GET URL to restore; `generalLimiter` |
| `DELETE` | `/api/backup` | Delete account backup object — called `executeLocalWipe` before `logout-all` (nuke flow section) |

**Object key without userId.** `deriveBackupObjectKey(secret, userId)` =
`backups/<HMAC-SHA256(secret, "nyx:backup:<userId>")>.nyxbak` (64 hex).
Its properties: deterministic without state, does not contain userId, and without secrets
Key servers cannot be derived from leaked userIds. Because it is deterministic,
one account = one object (next upload overrides) — **no new DB table**
and no history of backups piling up.

**Secret.** `BACKUP_KEY_SECRET` (fallback `JWT_SECRET` with warning
startup). The rotation consequences are noted in `docs/10` and `.env.example`: replace
The secret to making old cloud backups can no longer be found (old objects remain).
Production should set stable independent values.

**Quota per account.** `BACKUP_MAX_BYTES` = 500 MB (`server/src/utils/backupObject.ts`). The presigned TTL is clamped to 30–900 seconds
(default 300). The account verification gate is the same as `/api/uploads/presigned`
(sandbox accounts may not store blobs).

**Metrics.** `nyx_backup_ops_total{op,result}` (presign/download/delete) — only
event count, without identity (WS-G rule).

**Verify.** `server/tests/backupObject.test.ts` (10 tests: key determinism,
no userId leaks, quota per tier, TTL clamping, validation matrix) +
`web/src/lib/__tests__/backupTransport.test.ts` (11 tests with `api` stubbed but
real header validation: reject magic false/short file, endpoint & body true,
PUT identical bytes, presign failed → PUT does not work, 404 → `ApiError(404)`).

**Honest limitations (don't claim more):**

- Quotas are enforced against **client-claimed** `size`, just like paths
  upload attachments; hard enforcement must be via the R2 bucket/lifecycle policy.
- Bucket R2 is shared. For a backup object to be truly private, the operator must
  ensure the prefix `backups/` is not presented in the public domain R2 (or use
  a separate bucket) — see `docs/10`.
- No truth-check endpoint yet (`HEAD`); UI restore using `download-url`
  + 404 as a "no backup" signal (already used, see the "Retrieve
  from the clouds").
- Presigned PUT does not limit the size of objects; rogue clients can upload
  greater than the quota. The content remains opaque, but this can be enforced in
  bucket policy.

---

## 31.6c Phase 4 — restore replacement device (completed)

`web/src/lib/backupRestore.ts` connects three layers without duplicating them
any logic:

| Fungsi | Peran |
|---|---|
| `liveBackupStore()` | Production store on top of SQLite (`storage/schema.ts` + OPFS store); opened **dynamically** so that this module is safe in a test environment without Workers |
| `createFramedBackup` | Read table → `buildBackupFrames` → `buildBackupArchive`; report `{ size, frameCount, records, tables }` |
| `restoreFramedBackup` | `readBackupHeader` → `parseBackupArchive` → decode **per frame** (`readBackupChunk`, `done/total` progress) → write |
| `openFramedBackupWithPhrase` | Manual file path: salt from header → `deriveBackupKey(phrase)` → restore |
| `formatBackupSize` / `averageFrameBytes` | Size report for UI |

**One keypath, generic fixed byte form.** Framed archives do not specify
key origin, but the production caller only has one path:

| Path | Key | Need phrases on an old device? |
|---|---|---|
| file `.nyxbak` (includes R2 copy) | `deriveBackupKey(recoveryPhrase, salt)` | no (phrase typed on alternate device) |

Second path, direct transfer `migration:*` (random key sealed to public key
recipient via QR), **deleted 10-29-2029**: it demands a login session on the device
just went ahead, didn't have e2e test, and left the imported device
without `Device` row. API `createFramedBackup`/`restoreFramedBackup` still accepts
lock it from the outside because the test and harness bench uses it.

**Wiring UI.** `BackupRestoreModal` reads user selected file (or
`downloadCloudBackup()`) → `openFramedBackupWithPhrase` → `restoreFramedBackup`
with progress 0–100 % **per frame**. Header validation occurs before the key
lowered, so foreign/truncated files are rejected early.

**Validation tested** (`web/src/lib/__tests__/backupRestore.test.ts`, 10 tests,
real crypto): binary roundtrip/`Date`/`ENC1:` value as is; progress per
frame (number of calls = `frameCount`, monotonic); wrong key rejected
**before** `writeTables`; empty archive rejected; wrong phrase rejected; pre-SQLite archive
rejected(`assertRestorableBackupTables`); size format.

**Honest limitations:**

- Cloud backup is **opt-in**: checkbox in the Create modal (default is off),
  because the sandbox account rejected 403 on `/api/backup/presign`. Local files always
  created first — upload failure never invalidates a valid backup.
- `restoreFramedBackup` still contains all frames resulting from `parseBackupArchive` and
  note the decoded results in memory before writing (writing must be one
  transaction). The benefits of streaming formats are therefore not yet complete; peak measurement
  memory is phase 5.
- Writes only touch tables that are **present** in the archive; Local data is not
  is in the archive not deleted (safer than wipe-before-restore, but
  not "clean all").
- **Manual file path** (file selector + recovery phrase prompt) is available
  installed: `web/src/components/BackupRestoreModal.tsx`, opened from the button
  "Restore from .nyxbak File" in the Data → Settings module (the source file
  `.nyxbak` from the "Encrypted Backup (.nyxbak)" button or cloud copy).
  Alurnya: `readBackupFile`
(validate header **before** phrase is touched) → `openFramedBackupWithPhrase`
(KDF 128 MB, once) → delete `deviceId` + clear `identityKeys` (bootstrap
new identity, same as "Import Vault") → reload. Tested on
  `src/components/__tests__/backupRestoreModal.test.tsx` (4 test: foreign file
  rejected without restore, inactive button until complete, phrase normalized
  `trim`+`lowercase`, wrong phrase → error without claim of success).

---

## 31.6 What has not been done (continued phase)

1. ~~**Phase 2 — payload association:** maps the Keychain table into frames per type.~~
**END** ​​— see §31.6a.
2. ~~**Phase 3 — transport:** download/upload manual `.nyxbak` **and** endpoint
`POST /api/backup/presign`.~~ **END** ​​— see §31.6b.
3. ~~**Phase 4 — UX restore:** restore flow on the replacement device
   (with `migration:*`), progress per frame, size report.~~
**END** ​​— see §31.6c.
4. ~~**Phase 5 — measurement:** benchmark harness export/import 10k messages (time +
   memory peak) as gate `docs/31`.~~ **END** — see §31.6d.

Since **2026-10-29** `.nyxbak` is the **only** backup path: QR flow
`migration:*` was removed on the same date.

> **Related designs (already coded, 2026-10-29):** `docs/40` designs
> **history archive** for result device `/link` — same `NYXB` v1 container but with
> **32 byte random key** (sealed into new X-Wing devices) and payload in the form of
> domain objects, not Dexie rows. That's **not** a backup and shouldn't be
> restored via the path in this document; the distinction is maintained by the marker `k:"history"`
> in the AEAD payload of each chunk.

**Deleted (2026-10-29):** legacy JSON export/import
(`exportDatabaseToJson`/`importDatabaseFromJson`, file `.nyxvault`) discarded
from `keychainDb.ts`, from Settings (`Ekspor/Impor Brankas`), from capital
recovery in `/login`, and from `ChatInfoModal` (help text). The reason is not
merely duplication:

- **Exports plaintext.** There is no code that creates an envelope
  `{encrypted, salt, data}` which reads `importDatabaseFromJson` (grep
  `encrypted: true` = 0), so the "Export Vault" button always writes JSON
  read. In it `sessionKeys.key` and `groupKeys.key` are written raw
  (`keychainDb.ts`), not `ENC1:` — meaning the session/group key comes out
  exists.
- **Smaller scope:** 16 tables (without `conversations`, `contacts`,
  `profileCache`, `groupCachedParticipants`) and `Date` disappear into strings,
  while `.nyxbak` contains 25 tables with the marker `__type`.
- **The import doesn't run `normalizeOrderIndex()`**, so order from
  Pre-v9 vaults can be saved but never appear in paginated queries, and
  it deletes `identityKeys` (not just `deviceId`).

Consequences received: user still holding file `.nyxvault`
can't recover it anymore. The replacement existed before the deletion
(file `.nyxbak` and cloud copy R2), and the file itself
is never the only safe backup because its contents are exposed.

**Audit `7544c18` (2026-10-30):** no symbol `exportDatabaseToJson` /
remaining `importDatabaseFromJson` (grep = 0 outside explanatory comments),
`web tsc` is clean, and the login/restore path remains intact — recovery modal `/login`
open `BackupRestoreModal` (`.nyxbak` + recovery phrase), Settings use
same line, and suite `backupFormat`/`backupPayload`/`backupRestore`/
`backupTransport`/`keychainDbPersistence` pass. **No migration** for
the file `.nyxvault` is old, and that's on purpose: it contains open JSON (key
raw sessions/groups), so those files should be **deleted**, not imported.
There's no UI to import or detect it; user trying to open
the file in modal restore will be rejected as an unknown archive (not
half-written).

---

## 31.6d Phase 5 — 10k message benchmark (completed)

`web/src/lib/backupBench.ts` changes the claim "framed format fits 10k
message" becomes a number. Deterministic fixture (LCG, no `Math.random`) loads
10 000 messages + 10 000 message keys + conversations/contacts/identities; `restore`
returns a different table and its integrity is verified via
`countsEqual` (count-per-table comparison **without** caring about key order,
because `createFramedBackup` scrambles frames by default).

**How ​​to run.**

```bash
# normal suite remains fast: 200 messages (sanity + integrity test)
pnpm --filter nyx-web run test

# full benchmark 10k messages (prints time report + memory peak)
pnpm --filter nyx-web run bench:backup
```

**Measured results (Linux dev machine, Node 26, one process, `chunkBytes` 64 KB,
libsodium real crypto; this path does not use Argon2 because the key is random).
The ranges below are from **two consecutive executions** — inter-run variation
≈ ±10 %:**

| Metric | Export | Restore |
|---|---|---|
| Time | **1.34 – 1.51 s** | **0.62 – 0.77 s** |
| Puncak heap | **~146–147 MB** | **~146–147 MB** |
| RSS Peak | **~296–297 MB** | **~311–312 MB** |

Archive: **4.62 MB** for **20 272 records** in **79 frames**; integrity `OK`.

**Gate** is at `BACKUP_BENCH_BUDGET` (`exportMs` ≤ 30 s, `restoreMs` ≤ 30 s,
`archiveBytes` ≤ 256 MB) — loose threshold to avoid being vulnerable to differences
CI/VPS engine; the actual number is always printed.

**Honest limitations:**

- **IndexedDB I/O is not included.** Storage is injected as a store
  in-memory, so the above number is the lower bound for crypto+serialization+
  AEAD, not a browser profile (SQLite/OPFS can add hundreds of ms to the device
  lower class).
- Memory peaks are measured via sampling `process.memoryUsage()` every 10 ms; on
  very short phase the actual peak can be slightly higher than that the sample
  was taken.
- The fixture uses a synthetic ciphertext with a fixed length; real device have
  variations in payload size (media, replied-to, etc.).
- `restoreFramedBackup` still holds the entire frame + decoded record in
  memory before one write transaction (see §31.6c), so peak heap restore
  not yet down even though the archive is small.

---

## 31.6e Phase 4 — attachments and media keys in `.nyxbak` (completed 2026-12-20)

`web/src/lib/backupAttachments.ts` extends the same `NYXB` v1 archive with the
encrypted attachment cache in OPFS. `formatVersion` remains **1**; the new
`mediaKeys` and `attachments` tables use frame type **8 `Attachment`**
(`BACKUP_TABLE_FRAME_TYPE` now has 25 entries). An old client rejects the
unknown frame type, so older builds cannot restore archives that contain
attachments until they are updated.

**Key and format.**

- Attachment key = `SHA-256("nyx-backup-attachment-key-v1" || 0x00 || backupKey)`
  (domain-separated from the archive key; the backup key still comes from the
  recovery phrase).
- Each OPFS file name is a 43-character base64url media key id (32 bytes, the
  secretstream key). The id is sealed with XChaCha20-Poly1305 under the derived
  attachment key using nonce `SHA-256(attachmentKey ||
  "nyx-backup-attachment-nonce-v1" || 0x00 || id)[0..24]` and AAD
  `nyxb:v1:attachment:<id>`. Deterministic nonce + sorted input makes re-export
  byte-identical with the same key and archive salt.
- `mediaKeys` row: `{id, nonce, sealedKey, size, parts, sha256}`. The encrypted
  blob bytes are split into `parts` chunks of at most **4 MiB**; `attachments`
  rows are `{id: "<id>:<part>", attachmentId, part, data}`. Maximum size per
  attachment is **500 MiB**; base64 JSON chunking still splits frames at the
  normal `chunkBytes` boundary.

**Strict validation on restore.** `validateBackupAttachmentTables` requires
both tables together (either may be empty), exact allowed fields, unique ids,
valid 43-char base64url ids, exact nonce/sealed-key lengths, integer sizes in
`1..500 MiB`, `parts == ceil(size / 4 MiB)`, 64-hex lowercase SHA-256, chunk
id matching `attachmentId:part`, contiguous parts, exact chunk byte lengths and
no extra/unknown chunks. `verifyBackupAttachmentTables` then opens **every**
sealed media key (AEAD authentication + id match), verifies the first sorted
attachment's SHA-256 and secretstream final tag (`verifyAttachmentBlob`), and
only then clears/writes the OPFS cache. `restoreFramedBackup` also runs the
structural validation before calling any store, so a malformed attachment table
writes nothing.

**Tests.** `web/src/lib/__tests__/backupAttachments.test.ts` (7 tests):
key derivation; 4 MiB+ chunk split, archive size bounds, roundtrip, sample
verification and `restoreFramedBackup` table mapping; malformed records (extra
fields, bad nonce/sealed key/size/parts/hash, missing/duplicate/oversized
chunks, complete-table/duplicate checks, truncated blob); tampered checksum,
sealed key and data writing nothing; tamper/reorder/truncate archive rejection.
`web/scripts/client-restore-drill.ts` seeds two encrypted attachments, checks
frame type 8, restored blob count and sample verification, re-export identity,
and zero writes on wrong phrase/corrupted archive.

**Honest limitations.**

- Only attachment files present in the OPFS encrypted cache at export time are
  included; remote/uncached media is not downloaded into the backup.
- Restore verifies the sample attachment blob with secretstream; the remaining
  attachments are structurally validated and their media-key seals authenticated,
  but their blob SHA-256/secretstream stream is not re-verified during write.
- Raw OPFS page/file bytes are not inspected in the Node test harness; SQLite3MC
  encrypts the page file and attachment bytes are already secretstream
  ciphertext sealed with the media key.
- The archive holds all decoded frames/records in memory during restore (same
  limitation as §31.6c); a 500 MiB attachment is far beyond the current
  benchmark fixture and should be treated as a hard ceiling, not a target.
