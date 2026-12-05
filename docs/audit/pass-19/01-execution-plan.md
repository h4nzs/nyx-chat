# Pass 19 — Rencana eksekusi: transkrip X-Wing + nilai log KT

Status: **selesai (A+B+C, 2026-12-04; penyisiran akhir 2026-12-05)**.
Langkah 1 (`pqSignature`, commit `c082e1ab`) sudah lebih dulu.
Revisi 2 adalah tinjauan ulang di bawah aturan greenfield: semua penanda versi/skema yang hanya berguna untuk
membaca data lama **dicabut** dari rencana. Dokumen ini menggantikan urutan kerja
kasar di `00-scope.md` dengan langkah yang sudah diverifikasi ke kode saat ini
(baris/nama fungsi nyata).

## Prinsip: satu bentuk, tanpa penanda migrasi

`docs/43` §43.1: satu versi protokol, tanpa jalur baca kedua. Aplikasi
**pra-launch tanpa data**: tidak ada database, log KT, vault, pin identitas,
status verifikasi, atau tautan burner yang pernah dibuat pengguna nyata. Maka:

- tidak ada `scheme` pada rekaman pin peer — pin pertama yang pernah ada adalah
  pin PQ;
- tidak ada prefix skema pada fingerprint verifikasi;
- tidak ada tag versi pada vault kunci perangkat;
- tidak ada penanda versi pada tautan burner — cukup satu bentuk;
- tidak ada parser yang "menerima bentuk lama" atau backfill akun lama.

Konstanta yang **tetap** karena bukan jalur baca kedua: `HANDSHAKE_V2_VERSION`
(`0x02`), `LINK_TAG_TRANSCRIPT_VERSION` (`'1'`), `LINK_TAG_DOMAIN`
(`nyx-link-tag-v1`), dan nama nilai log `nyx-kt-value-v2`. Semuanya hanya punya
satu pembaca; menaikkan angkanya menyiratkan format lain yang tidak ada.

Konsekuensi operasional (bukan kode): perangkat dev yang sudah pernah membuka
aplikasi perlu membersihkan data situs **sekali** (pin/fingerprint/tautan lama
akan ditolak bentuk baru). Itu bukan alasan menambah kode kompatibilitas.

## Ringkasan keputusan

1. **Transkrip handshake mengikat identitas X-Wing**, bukan X25519:
   `responderIdentityKey` (32 B) → `responderPqIdentityKey` (1.216 B).
2. **Nilai log KT hanya berisi identitas PQ**:
   `version | keyVersion | pqIdentityKey(1216) | signingKeyV2(1952) | day(4)`.
3. Keduanya **satu perubahan atomik**: transkrip ditandatangani inisiator dan
   diverifikasi penerima; nilai log ditulis server dan dibandingkan klien. Tidak
   ada urutan commit yang hijau di tengah, karena tipe `@nyx/shared` dipakai
   server + web sekaligus (`dist/`). Commit tunggal + ledger ini adalah unit
   review-nya.

## Dampak terukur (dihitung dari kode, bukan perkiraan)

| Item | Sebelum | Sesudah | Selisih |
|---|---|---|---|
| Transkrip tanda tangan (plain) | 4.244 B | 5.428 B | **+1.184 B** |
| Transkrip (dengan OTPK) | 5.368 B | 6.552 B | +1.184 B |
| Wire handshake (plain / OTPK) | 5.553 / 6.673 B | **sama** | **0 B** |
| Nilai log KT | 3.238 B | 3.174 B | **−64 B** |
| Bundle v2 (setelah langkah 1) | ±14,5 KB | ±14,5 KB − 215 B | −215 B |
| Tautan burner | 6 bagian, ±44 char lebih panjang | 4 bagian | ±−44 char |

Transkrip **tidak dikirim**: penerima membangunnya ulang dari ciphertext yang
di-parse (`deserializeHandshakeV2`) + kunci publiknya sendiri. Jadi biaya
bandwidth perubahan ini nol; yang bertambah hanya CPU satu hash atas 1,2 KB.
Padding 8 KB tidak disentuh.

## Bagian A — transkrip handshake

### A1. `packages/shared/src/pqHandshake.ts`

- `buildHandshakeV2Transcript` input: `responderIdentityKey` →
  `responderPqIdentityKey`, `assertLength(..., XWING_PUBLIC_KEY_BYTES)`.
- Ganti import `X25519_PUBLIC_KEY_BYTES` → `XWING_PUBLIC_KEY_BYTES`.
- Komentar fungsi: identitas penerima yang diikat adalah kunci yang **menjadi
  target `ctId`** (bukan kunci lain yang tidak berperan), jadi transkrip kini
  mengikat kunci yang benar-benar dipakai.
- `HANDSHAKE_V2_VERSION` tetap `0x02`: wire tidak berubah bentuk, dan tidak ada
  pembaca versi lain.

### A2. `tools/dr-oracle/main.go`

- `handshakeV2Transcript(initiatorSigningKeyV2, responderPqIdentityKey, ...)`:
  panic-check `xwingPKLen` (bukan `x25519PKLen`); komentar header ikut.
- `buildX3DHV2Vector`: kirim `bobPqIDPub` sebagai identitas penerima.
- `x3dhV2Recipient`: **hapus** field `IdentityKey` (X25519). Ia hanya dipakai
  transkrip v2 dan tidak lagi berperan.
- `runRecipient` (v1) tidak berubah: vektor `x3dh` (v1) adalah material uji
  ratchet lintas-implementasi, bukan jalur runtime NYX dan bukan cadangan.
- Jalankan `go vet ./...`, lalu `go run . -write` **dan** `go run . -check`.

### A3. `web/src/workers/crypto.worker.ts`

- `x3dh_v2_initiator`: payload `theirIdentityKey` **dihapus**; transkrip memakai
  `theirPqIdentityKey`.
- `x3dh_v2_recipient` + `_regenerate`: payload `myIdentityKey` dihapus; transkrip
  memakai `myPqIdentityKey.publicKey`.
- Tipe union payload di atas file (baris ±633–635) ikut disesuaikan.

### A4. `web/src/lib/crypto-worker-proxy.ts` + pemanggil

- `worker_x3dh_v2_initiator` / `_recipient` / `_recipient_regenerate`: buang
  `theirIdentityKey`/`myIdentityKey` dari signature dan `asBuffer(...)`.
- `web/src/utils/crypto.ts` `establishSessionFromPreKeyBundle`: hapus
  `const theirIdentityKey = ...` (±3038) dan argumennya.
- `deriveSessionKeyAsRecipient` (±3160): parameter pertama `myIdentityKeyPair`
  dihapus; pemanggil di ±3420 tidak lagi mengambil `getEncryptionKeyPair()`.

### A5. Tes + fixture

- `x3dhOracleVectors.test.ts`: `myIdentityKey` keluar dari payload; tipe vektor
  `bob.identityKey` keluar. Kasus negatif lama dipertahankan; tambah satu:
  **identitas PQ penerima lain** (ganti `myPqIdentityKey.publicKey`, private key
  tetap) → tanda tangan ditolak. Ini yang membuktikan ikatan baru bekerja.
- `pqHandshake.test.ts`: `responderIdentityKey` → `responderPqIdentityKey`
  (1.216 B); `new Uint8Array(32)` yang tersisa harus diubah karena
  `assertLength` kini menolaknya (tes lama gagal dengan pesan panjang — itu
  benar, bukan regresi).
- `fixtures/x3dhOracleVectors.json`: hasil `-write`.

## Bagian B — nilai log KT

### B1. `packages/shared/src/ktValue.ts`

```
0        version = 2
1        keyVersion
2        pqIdentityKey      1216  → 2..1218
1218     signingKeyV2       1952  → 1218..3170
3170     updatedAtDay        4    → 3170..3174
```

- `KT_VALUE_V2_BYTES = 1 + 1 + XWING_PUBLIC_KEY_BYTES + ML_DSA_65_PUBLIC_KEY_BYTES + 4`.
- **Parser memakai panjang eksak**, bukan minimum: `value.length !==
  KT_VALUE_V2_BYTES` → tolak. Ini validasi bentuk, bukan kompatibilitas: satu
  panjang yang sah, sisanya bukan nilai KT. (Dengan `>=`, nilai dengan offset
  bergeser akan "berhasil" di-parse dan verdict KT menjadi acak — kegagalan yang
  menyamar sebagai bukti sah.)
- `ParsedKtValue`: buang `identityKey` dan `signingKey` (termasuk konstanta
  `KT_ED25519_SIGNING_KEY_BYTES`).
- `encodeKtValueV2`: `pqIdentityKey` + `signingKeyV2` wajib, panjang tepat.

### B2. `server/src/utils/keyTransparency.ts`

- `KtLogEntryInput`: buang `identityKey`/`signingKey`; `pqIdentityKey` wajib.
- `buildKtLogEntry`: tolak `pqIdentityKey.length !== XWING_PUBLIC_KEY_BYTES`
  dengan `KT_V2_PQ_IDENTITY_INVALID` (alasan terpisah dari
  `KT_V2_SIGNING_KEY_INVALID`, supaya metrik bisa membedakan).
- `ktValueDigest` tidak berubah.

### B3. `server/src/utils/ktIdentityLog.ts`

- `IdentityKeyChangeInput`: hanya `pqIdentityKey` + `signingKeyV2`.
- `publishIdentityKeyChange`: syarat awal `pqIdentityKey?.length &&
  signingKeyV2?.length`; `?? new Uint8Array(0)` untuk `pqIdentityKey` **dihapus**.
- `identityKeysChanged(before, after)`: bandingkan `before.pqPublicKey` vs
  `after.pqIdentityKey` dan `before.signingKeyV2` vs `after.signingKeyV2`.
  **Hapus** cabang "v2 belum tentu ada di kedua sisi" — kedua sisi selalu
  membawa `signingKeyV2` setelah pass ini, jadi perbandingan menjadi lugas
  (tidak sama = rotasi).
- `backfillKtV2IdentityOnLogin` **dihapus di commit ini**, bukan di commit
  terpisah: ia memanggil `publishKeyTransparencyEntry` dengan
  `identityKey`/`signingKey` yang hilang di B2, jadi membiarkannya berarti tree
  tidak lolos `tsc`. Ia juga hanya ada untuk akun yang mendaftar sebelum log v2
  hidup — akun seperti itu tidak pernah ada di greenfield. Satu paket, tanpa
  sisa referensi:
  - `ktIdentityLog.ts`: fungsi + `KtV2BackfillInput` + `KtV2BackfillDeps` +
    komentar bloknya (baris ±186–232); `publishKeyTransparencyEntry` di import
    tetap dipakai `publishIdentityKeyChange`.
  - `routes/auth.ts`: import (baris ±91) dan blok `if` opt-in di login
    (±751–768, termasuk `KT_V2_BACKFILL_ON_LOGIN` dan `KT_V2_SERVER_URL`).
  - `server/tests/ktIdentityLog.test.ts`: dua tes backfill (±377–415) dan tes
    wiring yang mengunci pemanggilannya (±418–424). Penggantinya satu assertion
    negatif: `assert.doesNotMatch(auth, /backfillKtV2IdentityOnLogin|
    KT_V2_BACKFILL_ON_LOGIN/)`, supaya jalur itu tidak diam-diam kembali.
  - Flag: `docker-compose.yml:184`; `scripts/check-status.mjs` entri
    `PRIVACY_SWITCHES` (±101) **bersamaan** dengan baris `STATUS.md:41` —
    `check:status` gagal bila hanya salah satu sisi yang hilang.
  - Dokumentasi: docs/10 §10.15 (baris ±1225), docs/34 butir 7 (±318),
    docs/36 (±119), docs/43 tabel flag (baris KT backfill).

### B4. Pembanding klien — `web/src/lib/ktBundleProof.ts` + `peerIdentityTrust.ts`

- `KtBundleCheckInput.identityKey` → `pqIdentityKey` (wajib). `parsed.pqIdentityKey`
  menjadi **satu-satunya** perbandingan identitas; `signingKeyV2` tetap
  dibandingkan bila dikirim.
- `KtVerdict.logIdentityKey` → `logPqIdentityKey`. Konsumen: `peerIdentityTrust.ts`,
  `components/UserInfoPanel.tsx`, `ktBundleProofV2.test.ts`.
- `observePeerIdentityKey(peerId, pqIdentityKey, ...)`: argumen pin menjadi
  `pqIdentityKey` bundle. **Tidak ada field `scheme`** pada `PeerIdentityTrust`:
  rekaman pertama yang pernah ada di greenfield sudah berisi kunci PQ, jadi tidak
  ada kasus "pin lama" yang perlu diabaikan. `ktMismatch.servedKey/logKey` juga
  berisi PQ.
- `getPeerIdentityTrust` hanya membaca blob KV. Adopsi pin `ID_PUB_*`
  (`legacyTrustedKey`) **sudah dihapus** sebelum pass ini, bersama
  `savePeerIdentityKey`/`getPeerIdentityKey` di `keychainDb.ts` dan tes
  adopsinya; tabel `identityKeys` kini tidak menyimpan pin peer lagi.

### B5. `web/src/lib/messagePipeline.ts`, `server/src/routes/{keys,users,auth}.ts`

- Setiap `observePeerIdentityKey(peerId, bundle.identityKey, ...)` →
  `bundle.pqIdentityKey`; gate "kunci berubah" memakai PQ.
- `keys.ts`: zod body hanya `pqIdentityKey`/`signingKeyV2`,
  `signedPreKey.pqKey`, `signatureV2` **wajib**; `buildBundleV2Message` atas tiga
  field (`pqIdentityKey`, `pqSignedPreKey`, `signingKeyV2`); `previousIdentity`
  select `{ pqPublicKey, signingKeyV2 }`; upsert bundle tanpa
  `identityKey`/`key`/`signature`/`cryptoVersion`; OTPK `publicKey` keluar dari
  `RETURNING` dan respons `/public-keys`.
- `users.ts` `PUT /me/keys`, `auth.ts` `/register` + re-sync login: idem.
- `/initial-session` hanya mengembalikan `initiatorSigningKeyV2`.

## Bagian C — sisa identitas klasik (satu paket)

**Sudah dieksekusi (2026-12-04)**, seluruhnya dalam satu paket karena tipe
bersama berubah; tabel C8 di bawah adalah daftar temuannya, sudah disisir ke
kode.

1. **Skema** `server/prisma/schema.prisma`: `Device` buang `publicKey`,
   `signingKey`, `cryptoVersion`; `pqPublicKey`/`signingKeyV2` wajib.
   `PreKeyBundle` sisakan `pqIdentityKey`, `pqKey`, `signatureV2`.
   `OneTimePreKey` sisakan `pqPublicKey`. Lalu `npx prisma generate`.
2. **Kontrak** `packages/shared/src/types.ts` (`ISignedPreKey`,
   `IOneTimePreKey`, `IDeviceTemplate`, `IPreKeyBundle`, `Participant`,
   `ProfileUser`, `ContactRecord`) + `pqBundle.ts` (tiga field).
3. **Vault & keygen** `crypto.worker.ts`: empat blok `registerAndGenerateKeys`,
   `recoverAccount*`, `reEncryptBundleFromMasterKey` berhenti menurunkan
   `encryption`/`signing`/`signedPreKey` klasik. `storePrivateKeys` /
   `retrievePrivateKeys` hanya `pqEncryption`, `pqSignedPreKey`, `signingV2`,
   `masterSeed`. **Aksesor pasangan klasik di `store/auth.ts` ikut dihapus**
   (`getEncryptionKeyPair`/`getSignedPreKeyPair`/`getSigningPrivateKey`, deklarasi
   205–210 + implementasi 1103–1136) dan wrapper `getMyEncryptionKeyPair`
   (`utils/crypto.ts:916`). Ini akar `tsc`: ±30 pemanggil (C8 baris 1).
   **Tanpa tag versi.** Sebagai gantinya, satu validasi bentuk di
   `retrievePrivateKeys`: setelah `JSON.parse`, tolak objek yang tidak memuat
   `pqEncryption`/`pqSignedPreKey`/`signingV2` dengan pesan "pulihkan dari
   recovery phrase". Itu memeriksa kelengkapan data yang ditulis kode ini
   sendiri, bukan membaca format kedua.
4. **Seal admin token** `sealAdminTokenEnvelope`/`openSealedForDevice`:
   `crypto_box_seal` → `pq_box_seal_v2` (X-Wing); param `peerClassicalPk`
   hilang.
5. **Permukaan identitas**:
   - `safetyNumber.ts`: kanonik `pqIdentityKey || signingKeyV2`, **keduanya
     wajib dan panjang tepat** (1.216 / 1.952). Hapus normalisasi 32/64 dan
     cabang "allow empty for legacy/fallback".
   - `store/verification.ts`: `computeFingerprint` tidak lagi jatuh ke
     `peer.publicKey` bila pasangan kunci tidak tersedia (kembalikan `null`);
     di `loadInitialStatus`, hapus cabang pembanding `storedKey ===
     peer.publicKey` (field itu hilang). Nilai tersimpan tetap string
     fingerprint polos — **tanpa prefix skema**.
   - `deviceLinkTag.ts`: transkrip `token|pqPublicKey|signingKeyV2`;
     `LINK_TAG_TRANSCRIPT_VERSION` **tetap `'1'`** (satu-satunya bentuk yang
     pernah ada).
   - `burner.ts`: tautan **4 bagian** `#roomId:hostUserId:hostDeviceId:pqPk`,
     parser menuntut `parts.length === 4` (menolak 5/6 bagian). Hapus
     `hostClassicalPk`, `guestClassicalPk`, `pqOnly` (worker sudah mengabaikannya
     — hanya parameter mati), `burnerVersion` dari state/payload, dan
     `classicalPk` dari body `POST /api/burner/rooms` serta respons status.
     Payload pesan burner tidak lagi membawa `burnerVersion`; host menginisialisasi
     ratchet X-Wing tanpa syarat.
   - `deviceLinking.ts`, `linkHistory*`, `peerIdentityTrust`, UI profil.
   - `transportClient.ts`: bukan hanya `senderDeviceKey` — event map
     `session:request_key`/`group:fulfill_key_request` (127/132) dan
     `emitGroupKeyRequest` (1068) membawa `requesterPublicKey` klasik yang dipakai
     server sebagai kunci perangkat; ganti ke kunci PQ (C8 baris 2).
6. **Server**: `keyBundle.ts`, `mappers.ts`, `routes/keys|users|auth`,
   `ktIdentityLog.ts`, `keyTransparency.ts`, **`network/realtimeHandlers.ts`**,
   **`utils/deviceLinking.ts`**, **`pir/snapshot.ts` + `jobs/pirSnapshot.ts`**,
   **`utils/metrics.ts` (`LEGACY_V1_USAGE`)**, skrip drill
   (`kt-v2-drill-entries`, `client-drill-seed`, `client-restore-drill.ts/.sh`),
   `sim/up.sh` dan skrip shell yang menyalin `publicKey`. `audit-v1-residuals`
   **dihapus**, bukan disesuaikan: konsep "Device v1" tidak ada lagi.
7. **Gate**: `scripts/pq-only-baseline.json` → `{}` dan
   `scripts/pq-only-exceptions.json` → `{}`; hapus tier `hybrid-v2-identity`
   dari `EXCEPTION_TIERS` di `scripts/check-pq-only.mjs`. Target keluaran:
   `Guard PQ-only lulus (0 berkas ...)`.

### C8. Sisir ulang 2026-12-04 — ketergantungan yang belum tercatat

Bagian A–C hanya menyebut berkas yang jelas memakai field klasik. Sisir ulang ke
kode menemukan jalur yang **memakai tipe/parameter yang hilang di pass ini
tetapi belum masuk daftar** — semuanya menggagalkan `tsc` atau mematikan fitur:

| # | Jalur | Titik sentuh | Akibat bila ditinggal |
|---|---|---|---|
| 1 | Aksesor kunci klasik | `store/auth.ts` 205–210/1103–1136; `utils/crypto.ts:916` | ±30 pemanggil gagal `tsc` |
| 2 | Kunci publik klasik sebagai **identitas perangkat** di jalur kunci realtime | `server/network/realtimeHandlers.ts` 624, 713 (`device.findFirst({ where: { publicKey } })`), 730–734; `utils/crypto.ts` 3166–3256 (`requesterPublicKey`, `sealForDevice(key, pq, classical)`, match `d.identityKey`); `lib/socketListeners.ts` 489–503; `lib/transportClient.ts` 127/132/1068; tes `lib/__tests__/socketListeners.test.ts` 406/414 dan `server/tests/realtimeHandlers.test.ts:43` | Fitur berhenti, bukan sekadar tsc: permintaan kunci sesi/grup tidak bisa merutekan atau menyegel |
| 3 | Konsumen bundle `identityKey` | `utils/crypto.ts` 1119, 1197, 1325, 1576, 1616; `store/message.ts` 1890/1948/2274/2776; `store/burner.ts` 507/704 | Distribusi kunci grup + burner memakai field yang hilang |
| 4 | Penautan perangkat (QR) masih mewajibkan kunci klasik | `server/routes/auth.ts` `/link/claim` zod 32 B + `/link/approve` create + counter `LEGACY_V1_USAGE`; `server/utils/deviceLinking.ts` 74–144; `web/pages/LinkDevicePage.tsx` 219/227, `components/LinkDeviceModal.tsx:267`, `store/auth.ts:808`, `lib/deviceLinkTag.ts:51`, `lib/deviceLinking.ts:48`, `packages/shared/src/socket.ts` 165–166/230 | Link/restore perangkat mati; pending link menolak payload PQ-only |
| 5 | PIR snapshot | `server/pir/snapshot.ts` 23–43, `server/jobs/pirSnapshot.ts:81`, `server/tests/pirSnapshotJob.test.ts:34` | `select` kolom terhapus → tsc; rekaman shard berubah isi |
| 6 | Kontrak & skrip | `web/src/lib/api.ts` 385–387 (`/public-keys`); `web/scripts/client-restore-drill.ts:53` + `scripts/client-restore-drill.sh:141`; `server/prisma/schema.prisma` `PreKeyBundle.cryptoVersion` (145) & `Device.cryptoVersion` (99) | Tipe respons klien + drill gagal; `db push` harus menjatuhkan kolom |

Rincian pemanggil aksesor klasik (baris 1) yang wajib dikonversi, bukan
dibiarkan: `utils/crypto.ts` 205, 208, 942, 1108, 1110, 1205, 1331, 1333, 1639,
2328, 3420–3422; `store/verification.ts` 72–78; `components/UserInfoPanel.tsx`
164–172; `components/UserInfoModal.tsx` 102–110; `lib/shadowVaultDb.ts:83`;
`lib/groupMailbox.ts:258`; `lib/transportClient.ts` 1068–1069;
`lib/messagePipeline.ts` 401; `store/message.ts` 1890/1948/2274/2776;
`store/burner.ts` 507/704; `store/auth.ts` 83–88 & 140 (`cryptoVersion` di body
bundle). Tes yang memalsukan aksesornya:
`store/__tests__/{clearMessagesPreserveVault,offlineQueueGuard,sendMessageWatchdog}.test.ts`,
`lib/__tests__/{shadowVaultOrderIndex,linkHistoryMessages,groupMailbox}.test.ts`.

Tiga hal di jalur itu **bukan penggantian nama** dan wajib masuk catatan review
keamanan:

- `shadowVaultDb.getVaultKey()` menurunkan kunci vault dari private key klasik
  (`crypto_generichash(32, privateKey)`). Akar baru harus dipilih sadar (private
  key X-Wing atau `masterSeed`), bukan "pakai aksesor PQ" begitu saja; nilai
  vault lama tidak dapat dibaca lagi dan itu sah pra-launch.
- `groupMailbox` memakai kunci publik klasik sebagai identitas perangkat untuk
  memilih envelope; penggantinya harus kunci PQ yang sama dengan yang dipakai
  `storeReceivedSessionKey` mencocokkan envelope, kalau tidak mailbox mengambil
  item yang salah secara diam-diam.
- `sealForDevice(key, pq, classical)` menjadi X-Wing murni (`pq_box_seal_v2`),
  sama seperti `sealAdminTokenEnvelope`; pemeriksaan kewajiban field di
  `socketListeners` ikut disederhanakan ke kunci PQ saja.

Kontrak runtime yang tidak menggagalkan `tsc` tetapi harus ikut dirapikan:
`packages/shared/src/schemas.ts` `ParticipantSchema` (masih menerima
`publicKey`/`signingKey`) dan `cryptoSuite.ts` `CRYPTO_VERSION_V1` +
`describeCryptoSuite` yang tidak punya pemakai — hapus bila `rg` mengonfirmasi
kosong, jangan bawa label versi ke UI.

Tes yang belum tercatat dan wajib berubah:
`server/tests/{realtimeHandlers,pirSnapshotJob,keyTransparency}` (assertion wiring
405–406 & 449 menyebut `identityKey`/`Device.publicKey`), `keyBundle`,
`server/tests/legacyV1Metrics.test.ts` (dihapus bersama `LEGACY_V1_USAGE`), dan
`web/src/lib/__tests__/{socketListeners,deviceLinking,pqHandshake}`.

## Yang **tidak** perlu ditambahkan (greenfield)

| Usulan revisi 1 | Keputusan | Alasan |
|---|---|---|
| `scheme: 'pq-identity-v1'` pada pin peer | **dibatalkan** | Tidak ada pin lama; pin pertama sudah PQ. Field skema = jalur baca kedua. |
| Prefix `pq-identity-v1:` pada fingerprint | **dibatalkan** | Tidak ada fingerprint lama; cabang pembanding lama justru dihapus. |
| Tag `v: 2` pada vault perangkat | **dibatalkan** | Tidak ada vault lama; cukup validasi kelengkapan field. |
| Penanda `3` pada tautan burner | **dibatalkan** | Cukup satu bentuk tautan (4 bagian); penanda versi mengundang parser kedua. |
| `backfillKtV2IdentityOnLogin` di-porting | **dihapus di commit pass-19** (bukan commit terpisah) | Akun pra-v2 tidak pernah ada, dan pemanggilnya memakai `publishKeyTransparencyEntry` bentuk lama → tree gagal `tsc`. |
| Adopsi pin `ID_PUB_*` (`legacyTrustedKey`) | **sudah dihapus** (sebelum pass-19) | Tidak ada pin lama di greenfield; jalur baca kedua dibuang bersama tesnya. |
| Dua kunci perangkat (klasik + PQ) di jalur kunci realtime | **dibatalkan** | Kunci PQ mengambil peran identitas perangkat sepenuhnya; menyisakan `requesterPublicKey` klasik = jalur kedua yang harus disegel |

## Urutan eksekusi (satu commit, gate per langkah)

```
1  schema.prisma + packages/shared (pqBundle, pqHandshake, ktValue, types)
   pnpm --filter @nyx/shared run build
   (cd server && npx prisma generate)
2  tools/dr-oracle (A2) → go vet ./... && go run . -write && go run . -check
3  crypto.worker.ts + crypto-worker-proxy.ts (A3, A4, C3)
4  web/src/utils/crypto.ts + messagePipeline.ts + transportClient.ts (A4, C4)
5  server routes/utils/skrip (B2, B3, B5, C6, C8 baris 2/4/5) — termasuk hapus
   backfillKtV2IdentityOnLogin + flag KT_V2_BACKFILL_ON_LOGIN
6  permukaan identitas klien + aksesor (B4, C5, C8 baris 1/2/3)
7  gate + docs (STATUS.md, docs/10, 34, 36, 43) + CHANGELOG + ledger
```

Langkah 1–6 belum bisa `tsc` hijau sampai semuanya selesai; jangan commit di
tengah. Jalankan seluruh matriks di bawah pada tree final, baru commit.

## Matriks verifikasi

```
pnpm --filter @nyx/shared run build                       # 0
(cd server && npx prisma generate && npx tsc --noEmit)    # 0
(cd web && npx tsc --noEmit)                              # 0
(cd tools/dr-oracle && go vet ./... && go run . -check)   # OK, tanpa drift
pnpm -r --if-present run test                             # termasuk 4 tes oracle
node scripts/check-pq-only.mjs                            # "0 berkas", Tier A 0
pnpm run check:status                                     # 0 (baris STATUS.md ikut hilang)
! rg -q 'KT_V2_BACKFILL_ON_LOGIN|backfillKtV2IdentityOnLogin' \
    server/src server/tests scripts docker-compose.yml     # tanpa sisa referensi
! rg -q 'getEncryptionKeyPair|getSigningPrivateKey|getSignedPreKeyPair|getPeerIdentityKey|legacyTrustedKey|ID_PUB_|cryptoVersion' \
    web/src server/src server/scripts web/scripts scripts   # hanya nama PQ/baru
                                                           # (komentar riwayat dicabut juga)
pnpm run lint                                             # 0 error
pnpm -r run build                                         # web: tsc -b && vite build
```

Tes yang wajib berubah dan wajib lulus: `pqHandshake`, `x3dhOracleVectors`,
`x3dhOracleInterop`, `deviceLinkTag`, `linkHistory`, `burnerV2RootKey`,
`server/tests/{pqBundle,keyBundle,ktIdentityLog,keyTransparency}` (di
`ktIdentityLog`: tes backfill/wiring diganti assertion negatif di B3), klien
`ktBundleProofV2` + `peerIdentityTrust`. Tambahan yang wajib:
tautan burner 4 bagian diterima, 5 dan 6 bagian ditolak; vault tanpa
`pqEncryption`/`signingV2` ditolak dengan pesan restore; safety number menolak
`signingKeyV2` yang bukan 1.952 B.

## Risiko & mitigasi

| Risiko | Mitigasi |
|---|---|
| Data lokal dev (pin/fingerprint/vault/tautan) berformat lama | Dibersihkan sekali di perangkat dev; tidak ada kode kompatibilitas. Bukan risiko rilis: pengguna belum ada. |
| Entri KT dengan panjang lain di-parse sebagai 3.174 B | parser panjang eksak (B1) |
| Vektor oracle "diperbaiki" dengan mengubah tes, bukan kode | `-write` lalu `-check`; kasus negatif identitas PQ ditambah (A5) |
| Review keamanan | catat di ledger: transkrip kini mengikat kunci target `ctId`; tidak ada DH/klasik yang hilang dari jalur v2 karena memang tidak dipakai |
| Sesi/vektor lama | batal secara desain; sah karena pra-launch tanpa data (docs/43 §43.1) |

## Yang **tidak** dilakukan

- Mencabut X25519 dari dalam X-Wing (hedge hybrid; hemat 64 B, keluar dari
  konstruksi libsodium/circl).
- Mengubah `HANDSHAKE_V2_VERSION` atau ukuran/padding wire.
- Menulis ulang vektor v1 `tools/dr-oracle` (material uji ratchet beku).
- Menambah penanda skema/versi untuk data yang tidak pernah ada.

## Status eksekusi (2026-12-04)

Bagian C selesai dalam satu paket (tipe bersama berubah): skema Prisma, kontrak
`@nyx/shared` (`pqBundle`, `types`, `schemas`), server (routes/utils/scripts),
worker keygen/OTPK/burner/ratchet grup, proxy, auth store, `utils/crypto.ts`,
safety number, device linking/tag, burner klien+server, contact store, UI, dan
gate. `scripts/pq-only-baseline.json` dan `pq-only-exceptions.json` kini `{}`;
tier `hybrid-v2-identity` dihapus dari `scripts/check-pq-only.mjs`.

Matriks terarah yang dijalankan sebelum commit (bukan suite penuh): shared
build; `prisma generate` + server `tsc`; web `tsc`; `go vet` + `-check` (tanpa
drift); `check-pq-only` (0 berkas); `check:status`; `lint` (0 error); build web
+ server; tes terdampak server (10 berkas) dan web (10 berkas). Catatan review
keamanan: [`03-security-review-c.md`](./03-security-review-c.md).

## Penyisiran akhir pasca-CI (2026-12-05)

Pemeriksaan ulang rencana ke kode setelah Bagian A–C di-commit menemukan sisa
kecil di luar daftar C8; semuanya dirapikan:

- `packages/shared/src/cryptoSuite.ts`: `CRYPTO_VERSION_V1`,
  `CryptoSuiteDescriptor`, dan `describeCryptoSuite` (deskriptor `nyx-v1`
  X25519/Ed25519) dihapus — `rg` mengonfirmasi tidak ada pemakai. Ini butir C8
  yang belum dieksekusi. `CRYPTO_VERSION_V2`/`PQ_V2_PRIMITIVES` tetap (satu
  suite, masih diekspor).
- `web/src/store/auth.ts`: import `CRYPTO_VERSION_V2` yang tertinggal setelah
  `cryptoVersion` keluar dari body bundle dihapus.
- `PqDrSessionRecord` (`web/src/lib/storage/types.ts`), `store/conversation.ts`,
  dan tes `keychainResidualSqlite`: field `peerClassicalPk` (tulis-saja, tidak
  pernah dibaca) dihapus; identitas peer sesi PQ-DR tidak lagi dinamai klasik.
- `server/scripts/load-test-user.ts`: pembuatan device load test masih menulis
  `publicKey`/`signingKey` dan `pqPublicKey: null`, yang sudah ditolak skema.
  Kini `pqPublicKey`/`signingKeyV2` dengan panjang X-Wing/ML-DSA. Skrip ini di
  luar `include` tsconfig server, jadi `tsc` CI tidak menangkapnya.
- `server/src/utils/keyTransparency.ts`: komentar header masih menyebut nilai
  log v1 (`identityKey`/`signingKey`); diperbarui ke bentuk v2 3.174 B
  (`docs/34`). `docs/32` §32.2 sengaja tetap sebagai catatan desain era v1
  (banner di atas dokumen menyatakannya).
- Komentar `web/src/lib/peerIdentityTrust.ts` masih mencontohkan
  `bundle.identityKey`/`savePeerIdentityKey` (keduanya sudah tidak ada);
  diganti nama field PQ saat ini tanpa mengubah perilaku.
- Ringkasan `scripts/check-pq-only.mjs` masih mencetak `hybrid v2 identity: 0`
  untuk tier yang sudah dihapus; label itu dibuang dari keluaran gate.

Tidak ada butir rencana lain yang tersisa: schema, kontrak `@nyx/shared`,
worker/proxy, server, permukaan identitas, gate, dan dokumen sudah sesuai
Bagian A–C di atas.
