# Pass 19 Bagian C — catatan review keamanan

Tanggal: 2026-12-04. Lingkup: penghapusan sisa identitas klasik perangkat
(`Device.publicKey`/`signingKey`, `PreKeyBundle.identityKey`/`key`/`signature`,
`OneTimePreKey.publicKey`, `cryptoVersion`) dari skema, kontrak `@nyx/shared`,
worker, klien, server, dan gate `check-pq-only`.

## Properti yang berubah dan alasannya

1. **Identitas perangkat = X-Wing + ML-DSA-65.** Bundle kini
   `{pqIdentityKey, signingKeyV2, signedPreKey.pqKey}`; OTPK `{keyId, pqKey}`.
   Tidak ada DH klasik yang hilang dari jalur v2: transkrip X3DH v2 sudah
   mengikat `responderPqIdentityKey` sejak Bagian A, dan kunci klasik tidak
   pernah dipakai untuk DH/tanda tangan di jalur itu.
2. **`sealForDevice`/`openSealedForDevice` murni X-Wing.** Parameter
   `_classicalPublicKey`/`_classicalPrivateKey` dihapus, bukan diabaikan: tidak
   ada lagi panggilan yang bisa terlihat seolah memakai kunci klasik.
3. **Akar kunci vault (`shadowVaultDb.getVaultKey`).** Diturunkan
   (`crypto_generichash`) dari **private key X-Wing** perangkat. Sebelumnya dari
   private key X25519. Konsekuensi: vault lokal (`.`nyxbak`/SQLite) yang dibuat
   sebelum perubahan ini tidak bisa dibuka lagi. Sah karena pra-launch tanpa
   data pengguna (docs/43 §43.1); tidak ada jalur baca kedua yang ditambahkan.
   Kunci tetap per-perangkat dan tidak pernah keluar dari proses.
4. **Identitas perangkat di distribusi kunci grup** (`groupMailbox`,
   `targetDeviceKey`, `senderDeviceKey`) kini base64url dari `pqPublicKey`.
   Pencocokan penerima (`resolveDeviceSigningKeys`, `storeReceivedSessionKey`,
   skip distribusi perangkat sendiri) memakai nilai yang sama, sehingga
   `signingKeyV2` yang dipakai memverifikasi pesan selalu milik perangkat yang
   dituju — bukan perangkat lain yang kebetulan berbagi identitas klasik.
5. **Tanda tangan ratchet grup** hanya ML-DSA-65 (`sigV: 2`); worker tidak lagi
   menerima/memakai `signingPrivateKey` Ed25519. Tanda tangan v4 tetap
   `ML-DSA(domain GROUP, n || ciphertext)` — tidak ada perubahan pada data yang
   ditandatangani, hanya primitifnya yang tunggal.
6. **Safety number** = `pqIdentityKey (1.216 B) || signingKeyV2 (1.952 B)` untuk
   kedua pihak, panjang eksak. Tidak ada lagi normalisasi 32/64 B atau field
   kosong: `signingKeyV2` yang hilang/panjang salah menolak verifikasi
   (fail-closed) alih-alih menghasilkan angka yang bisa disamakan.
7. **Device linking.** `linkTag` menandatangani
   `{token, pqPublicKey, signingKeyV2}`; perangkat lama menolak klaim yang
   `pqPublicKey`/`signingKeyV2`-nya tidak cocok, dan server tetap tidak bisa
   membuat tag (tidak memegang rahasia QR).
8. **Burner.** Tautan 4 bagian `#roomId:hostUserId:hostDeviceId:pqPk`; guest
   membandingkan `deviceId` + `pqPk` dengan baris host di server. Ikatan host
   tidak melemah: `pqPk` adalah kunci yang benar-benar dipakai X-Wing, dan
   `classicalPk` yang dulu ikut dibandingkan tidak lagi dipakai untuk apa pun.
   Worker burner sudah sejak sebelumnya hanya membaca `hostPqPk`/`hostPqSk`,
   jadi menghapus field klasik di klien tidak mengubah wire.

## Yang tidak berubah

- Padding 8 KB, envelope XChaCha, format at-rest `ENC2:`/`ENC1:`, domain
  separation ML-DSA, dan ukuran transkrip handshake v2.
- `LINK_TAG_TRANSCRIPT_VERSION` tetap `'1'` (pra-launch; tidak ada tautan lama).
- Server tetap tidak memegang plaintext maupun identitas; log KT hanya menerima
  material publik.

## Verifikasi

`pnpm --filter @nyx/shared run build`, `prisma generate` + server `tsc`, web
`tsc`, `go vet` + `go run . -check` (tanpa drift), `node
scripts/check-pq-only.mjs` (0 berkas, baseline & exceptions `{}`), `pnpm run
check:status`, `pnpm run lint` (0 error), build web+server. Tes terdampak yang
dijalankan: server `{pqBundle,keyBundle,burnerRooms,deviceLinking,linkHistory,
keyTransparency,ktIdentityLog,pirSnapshotJob,realtimeHandlers,mappers}` dan web
`{deviceLinkTag,linkHistory,contactStore,burnerSession,pqHandshake,
x3dhOracleVectors,x3dhOracleInterop,peerIdentityTrust,ktBundleProofV2,
groupV4Signature}` — semua lulus.
