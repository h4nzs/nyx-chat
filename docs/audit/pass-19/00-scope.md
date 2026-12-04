# Pass 19 — Cakupan: menghapus identitas klasik perangkat

Status: **selesai (2026-12-04)**. Langkah 1 (`pqSignature`), **Bagian A+B**
(transkrip X-Wing + nilai log KT baru, oracle/worker/proxy/klien/server), dan
**Bagian C** (skema, kontrak shared, vault/keygen, seal, burner, safety number,
gate) sudah dieksekusi. Catatan review keamanan Bagian C:
[`03-security-review-c.md`](./03-security-review-c.md). Rencana di bawah tinggal
sebagai catatan urutan kerja, bukan pekerjaan tersisa.

**Rencana eksekusi rinci (diverifikasi ke kode, menggantikan urutan kasar di
bawah): [`01-execution-plan.md`](./01-execution-plan.md).** Koreksi yang sudah
dimasukkan ke sana: tautan burner kini 6 bagian (bukan 5) dan akan menjadi **4
bagian** tanpa penanda versi, parser nilai KT memakai panjang eksak (bukan
minimum), dan payload worker tidak lagi butuh identitas klasik sama sekali.

Referensi kebijakan: `docs/43` §43.1 (satu versi, tanpa jalur baca kedua),
§43.4 (audit kripto), `AGENTS.md` (greenfield, tanpa kompatibilitas).

**Revisi 2026-12-03:** karena pra-launch tanpa data, rencana tidak lagi memakai
penanda skema/versi untuk data lama (tidak ada `scheme` pin, prefix fingerprint,
tag vault, atau penanda tautan burner). Lihat bagian "Prinsip" di
`01-execution-plan.md`.

## Keputusan

Satu perangkat = **satu identitas**: X-Wing (X25519 + ML-KEM-768) untuk KEM dan
ML-DSA-65 untuk tanda tangan.

X25519 **tidak** dicabut dari dalam X-Wing. Itu hedge hybrid, bukan identitas
kedua; mencabutnya hanya menghemat 32 B public key + 32 B ciphertext sambil
kehilangan hedge dan keluar dari konstruksi yang dipakai libsodium/circl.
Yang dihapus adalah **identitas klasik terpisah**, yang pada X3DH v2 tidak
melakukan DH sama sekali:

- `Device.publicKey` (X25519) dan `Device.signingKey` (Ed25519);
- `PreKeyBundle.identityKey`, `.key`, `.signature`, `.cryptoVersion`;
- `OneTimePreKey.publicKey`;
- `Device.cryptoVersion` (selalu 2 di praktik).

`responderIdentityKey` di transkrip hanya ikut ditandatangani. Menggantinya
dengan kunci X-Wing yang **benar-benar** menjadi target `ctId` justru lebih
kuat: transkrip mengikat kunci yang dipakai, bukan kunci lain yang tidak
berperan.

## Anggaran byte (diukur dari kode)

Bundle v2 ≈ 14,7 KB base64url:

| Field | base64url | Catatan |
|---|---|---|
| `pqIdentityKey` | 1.622 | X-Wing 1.216 B |
| `pqKey` | 1.622 | X-Wing 1.216 B |
| `signingKeyV2` | 2.603 | ML-DSA-65 1.952 B |
| `signatureV2` | 4.412 | ML-DSA-65 3.309 B |
| `pqSignature` | 4.412 | **dihapus pass-19 langkah 1** |
| field klasik (`identityKey`, `key`, `signature`) | ±215 | dihapus di langkah 3 |

Wire handshake v2 = `4 + 1120×2 (+1120) + 3309`; ia **tidak** memuat kunci
identitas, hanya ciphertext dan tanda tangan. Jadi penghapusan identitas klasik
tidak mengubah ukuran wire pesan sama sekali. Pesan tetap 8 KB (padding traffic
cover) — tidak ada penghematan bandwidth pesan, dan padding tidak boleh
dikecilkan.

## Peta berkas (semua titik sentuh)

### Kontrak & skema
- `server/prisma/schema.prisma` — `Device` (buang `publicKey`, `signingKey`,
  `cryptoVersion`; `pqPublicKey`/`signingKeyV2` jadi wajib), `PreKeyBundle`
  (sisakan `pqIdentityKey`, `pqKey`, `signatureV2`), `OneTimePreKey` (sisakan
  `pqPublicKey`).
- `packages/shared/src/pqBundle.ts` — `BundleV2SigningFields` → `{pqIdentityKey,
  pqSignedPreKey, signingKeyV2}`; `BUNDLE_V2_FIELD_LENGTHS` ikut.
- `packages/shared/src/pqHandshake.ts` — `responderIdentityKey` (32 B) →
  `responderPqIdentityKey` (1.216 B), `assertLength` memakai
  `XWING_PUBLIC_KEY_BYTES`.
- `packages/shared/src/types.ts` — `ISignedPreKey` → `{pqKey}`,
  `IOneTimePreKey` → `{keyId, pqKey}`, `IDeviceTemplate`/`IPreKeyBundle` tanpa
  `identityKey`/`signingKey`; `Participant`/`ProfileUser`/`ContactRecord` hanya
  `pqPublicKey` + `signingKeyV2`.
- `packages/shared/src/ktValue.ts` — nilai log jadi
  `version|keyVersion|pqIdentityKey(1216)|signingKeyV2(1952)|day`. Nama format
  `nyx-kt-value-v2` dipertahankan karena log belum pernah ditulis (pra-launch);
  Go memperlakukan nilai sebagai opaque, jadi tidak ada perubahan Go.

### Server
- `server/src/utils/keyBundle.ts` — `toDeviceTemplate`,
  `toPublicDeviceBundle`, `requireBundleDevice`, `toOneTimePreKey`.
- `server/src/utils/mappers.ts` — `hoistKeys`, `toParticipant`,
  `PrismaUserProfileInput`, `HoistedDevice`.
- `server/src/routes/keys.ts` — zod body, verifikasi `signatureV2` (wajib, bukan
  opsional), upsert bundle/device, `identityKeysChanged`/`publishIdentityKeyChange`,
  `select` di `/public-keys`, `RETURNING` OTPK (`publicKey` → `pqPublicKey`),
  `/initial-session` (kembalikan `initiatorSigningKeyV2`).
- `server/src/routes/users.ts` — `PUT /me/keys` (zod + update + log KT).
- `server/src/routes/auth.ts` — `POST /register` (zod + `devices.create` + log
  KT), re-sync kunci saat login, dan **hapus** blok opt-in
  `KT_V2_BACKFILL_ON_LOGIN` (ikut `docker-compose.yml`, `scripts/check-status.mjs`,
  `STATUS.md`, docs/10/34/36/43).
- `server/src/network/realtimeHandlers.ts` (identitas perangkat 624/713/730),
  `server/src/utils/deviceLinking.ts` (pending link 32 B), dan
  `server/src/pir/snapshot.ts` + `server/src/jobs/pirSnapshot.ts` (rekaman PIR
  memuat `publicKey`/`signingKey`) — ikut berubah; lihat C8 di
  `01-execution-plan.md`.
- `server/src/utils/ktIdentityLog.ts` — `IdentityKeyChangeInput` hanya
  `pqIdentityKey` + `signingKeyV2`; `identityKeysChanged` membandingkan
  keduanya; `backfillKtV2IdentityOnLogin` **dihapus di commit yang sama** — ia
  memanggil `publishKeyTransparencyEntry` bentuk lama, jadi membiarkannya
  membuat `tsc` gagal.
- `server/src/utils/keyTransparency.ts` — `KtLogEntryInput` tanpa
  `identityKey`/`signingKey`; `encodeKtValueV2` bentuk baru.
- `server/scripts/{kt-v2-drill-entries,client-drill-seed}.ts` +
  `web/scripts/client-restore-drill.ts` / `scripts/client-restore-drill.sh` —
  konstruksi nilai/bundle uji ikut bentuk baru. `audit-v1-residuals.ts`
  **dihapus** (konsep Device v1 tidak ada lagi), bersama
  `server/tests/legacyV1Metrics.test.ts` dan counter `LEGACY_V1_USAGE`.

### Klien — kripto
- `web/src/workers/crypto.worker.ts` — `registerAndGenerateKeys` tidak lagi
  menurunkan `encryption`/`signing`/`signedPreKey` klasik; `storePrivateKeys`/
  `retrievePrivateKeys` hanya `pqEncryption`/`pqSignedPreKey`/`signingV2`/
  `masterSeed`; `generate_otpk_batch` hanya X-Wing; `x3dh_v2_*` memakai
  `responderPqIdentityKey`; `burner_dr_init_*` tanpa `hostClassicalPk`.
- `web/src/store/auth.ts` — upload bundle PQ-only; aksesornya **dihapus**
  (`getEncryptionKeyPair`/`getSigningPrivateKey`/`getSignedPreKeyPair`, termasuk
  wrapper `getMyEncryptionKeyPair` di `utils/crypto.ts:916`) dan semua pemanggil
  dikonversi (C8). `shadowVaultDb.getVaultKey` (kunci vault dari private key
  klasik) dan `groupMailbox` (identitas perangkat) wajib pilih akar PQ secara
  sadar — bukan penggantian nama.
- `web/src/utils/crypto.ts` — `PreKeyBundle` tanpa field klasik;
  `establishSessionFromPreKeyBundle` mengirim `responderPqIdentityKey`;
  `sealAdminTokenEnvelope`/`openSealedForDevice` menjadi X-Wing murni
  (`pq_box_seal_v2`); `peerClassicalPk`, `senderDeviceKey`, id state grup
  memakai `pqIdentityKey`.

### Klien — permukaan identitas
- `web/src/utils/safetyNumber.ts` — fingerprint = urutan kanonik
  `pqIdentityKey` + `signingKeyV2` (tanpa X25519/Ed25519).
- `web/src/lib/deviceLinkTag.ts` + `deviceLinking.ts` — transkrip tag hanya
  `{token, pqPublicKey, signingKeyV2}`; `LINK_TAG_TRANSCRIPT_VERSION` tetap
  `'1'` (tidak ada bentuk lama yang pernah dipakai).
- `web/src/store/burner.ts` — tautan **6 bagian → 4 bagian**
  (`#roomId:hostUserId:hostDeviceId:hostPqPk`); `hostClassicalPk`,
  `guestClassicalPk`, `pqOnly`, dan `burnerVersion` hilang dari state/payload,
  dan `classicalPk` hilang dari body pembuatan room + status room server.
- `web/src/lib/linkHistory{Export,Client}.ts`, `historyArchiveSignature.ts`,
  `peerIdentityTrust.ts`, `messagePipeline.ts`, `store/{message,conversation,verification}.ts`,
  `components/{UserInfoPanel,UserInfoModal,ProfilePage,LinkDevicePage,Restore}.tsx`
  — ganti `publicKey`/`signingKey` dengan `pqPublicKey`/`signingKeyV2`; UI
  "fingerprint" menampilkan kunci X-Wing.

### Vektor, tes, alat
- `tools/dr-oracle/main.go` — `handshakeV2Transcript` (identitas 1.216 B),
  `x3dhV2Recipient`/`interopRecipientRequest` tanpa `identityKey`/`signedPreKey`
  klasik; lalu `go run . -write` **dan** `-check`.
- `web/src/lib/__tests__/fixtures/x3dhOracleVectors.json` — regenerasi.
- `web/src/lib/__tests__/{pqHandshake,x3dhOracleVectors,x3dhOracleInterop,deviceLinkTag,linkHistory,burnerV2RootKey}.test.ts`,
  `server/tests/{pqBundle,keyBundle,ktIdentityLog,keyTransparency}.test.ts`
  — sesuaikan bentuk.
- `scripts/pq-only-baseline.json` + `pq-only-exceptions.json` — target akhir
  `{}` dan tier `hybrid-v2-identity` dihapus dari `scripts/check-pq-only.mjs`.
- `docs/{03,04,14,17,36,43}`, `STATUS.md` (bila kapabilitas berubah),
  `CHANGELOG.md`.

## Urutan kerja (satu pass, berurutan)

1. `schema.prisma` + `packages/shared` (bundle, transkrip, tipe, ktValue) →
   `pnpm --filter @nyx/shared run build` + `npx prisma generate`.
2. `tools/dr-oracle` ikut berubah **sebelum** klien, lalu `-write` → `-check`.
3. Worker + proxy + `store/auth.ts` (keygen/recovery/OTPK).
4. `utils/crypto.ts` (handshake, seal, state grup) + `messagePipeline.ts`.
5. Kontrak API server (`keys`, `users`, `auth`, `ktIdentityLog`,
   `keyTransparency`, `mappers`, `keyBundle`).
6. Permukaan identitas klien (safety number, device link, link history, burner,
   UI profil).
7. Gate: `node scripts/check-pq-only.mjs` (target 0 berkas), hapus tier
   `hybrid-v2-identity`, `pq-only-baseline.json` → `{}`.
8. Dokumen + CHANGELOG + ledger ini.

## Verifikasi

```
pnpm --filter @nyx/shared run build
(cd server && npx prisma generate && npx tsc --noEmit)
(cd web && npx tsc --noEmit)
pnpm -r --if-present run test
(cd tools/dr-oracle && go vet ./... && go test ./... && go run . -check)
node scripts/check-pq-only.mjs
pnpm run lint
```

`pnpm -r run build` (web `tsc -b && vite build`) sebelum menutup pass, karena
`@nyx/shared` dikonsumsi dari `dist/`.

## Risiko yang harus disadari

- Transkrip handshake berubah → semua sesi lama tidak bisa dilanjutkan. Aman
  hanya karena pra-launch tanpa data; jangan dijalankan bila ada klien hidup.
- Nilai log KT berubah bentuk. Tidak ada log lama di greenfield; bila ada di
  lingkungan dev, buang — jangan diterjemahkan (tidak boleh ada pembaca kedua).
- Data lokal browser dev (pin identitas, fingerprint terverifikasi, vault,
  tautan burner) berformat lama dan akan ditolak bentuk baru. Bersihkan sekali;
  tidak perlu kode kompatibilitas karena belum ada pengguna.
- `AGENTS.md` mewajibkan review keamanan tertulis untuk perubahan properti
  kripto; catat hasil review di ledger pass ini sebelum merge.
- Jangan mengecilkan padding 8 KB "karena hemat byte": penghematan nyata ada di
  bundle dan penyimpanan, bukan di pesan.

## Yang sudah selesai di pass ini

**Bagian A+B (2026-12-04).** Transkrip handshake v2 kini mengikat
`responderPqIdentityKey` (1.216 B); nilai log KT menjadi 3.174 B tanpa field
klasik; `backfillKtV2IdentityOnLogin` + flag `KT_V2_BACKFILL_ON_LOGIN` dihapus;
vektor oracle dan fixture KT diregenerasi (`go run . -write`, `kt-v2-fixtures`).
Handler `x3dh_v2_*` tidak lagi menerima identitas klasik; pin peer dan verdict
KT hanya membandingkan kunci PQ (`logPqIdentityKey`).

`PeerIdentityTrust` hanya membaca blob `nyx_peer_identity_v1`. Jalur baca pin
lama `ID_PUB_*` (`legacyTrustedKey`) dan helper `savePeerIdentityKey`/
`getPeerIdentityKey` dihapus; tabel `identityKeys` tinggal menyimpan kunci
profil (`saveProfileKey`) dan ikut jalur backup/wipe.

`PreKeyBundle.pqSignature` dihapus dari skema, kontrak `@nyx/shared`, respons
server (`keyBundle.ts`), validasi/upsert `routes/keys.ts`, tipe API klien, dan
pengiriman bundle (`store/auth.ts`). Field itu tidak pernah dibaca jalur v2
(autentikasi bundle ada di `signatureV2`), jadi tidak ada kehilangan keamanan.
Efek terukur: satu bundle turun ±4,4 KB base64url (±30%), dan satu panggilan
`crypto_sign_detached` hilang dari `web/src/store/auth.ts` (baseline gate
PQ-only ikut turun 2 → 1).
