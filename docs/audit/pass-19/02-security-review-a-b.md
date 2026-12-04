# Pass-19 A+B — catatan review keamanan

Commit: `0190fa2a` (`feat(crypto): ikat identitas X-Wing di transkrip v2 dan
rampingkan nilai log KT`). Perubahan ini menyentuh properti kripto, jadi
alasannya dicatat di sini.

## Yang berubah

- **Transkrip X3DH v2.** Byte `responderIdentityKey` (32 B, X25519) diganti
  `responderPqIdentityKey` (1.216 B, X-Wing). Penerima menandatangani transkrip
  dengan ML-DSA-65 perangkatnya; pengirim memverifikasi terhadap
  `signingKeyV2` bundle. `HANDSHAKE_V2_VERSION` tetap `0x02` karena belum ada
  rilis (greenfield pra-launch, tanpa penanda versi/migrasi).
- **Nilai log KT.** `version(1)|keyVersion(1)|pqIdentityKey(1216)|signingKeyV2(1952)|day(4)`
  = 3.174 B, parser menuntut panjang **eksak**; field `identityKey` (32 B) dan
  `signingKey` (32 B) hilang. `KtVerdict.logPqIdentityKey` hanya membandingkan
  kunci PQ, dan pin peer (`peerIdentityTrust`) menerima `pqIdentityKey` bundle.
- **Backfill login dihapus.** `backfillKtV2IdentityOnLogin` dan flag
  `KT_V2_BACKFILL_ON_LOGIN` tidak ada lagi; tidak ada jalur penulisan yang bisa
  menghasilkan nilai lama.

## Properti yang dipertahankan / diperketat

- Transkrip tetap mengikat: versi, flag OTPK, identitas inisiator (X-Wing),
  identitas penerima (X-Wing), signed-prekey penerima, OTPK bila ada, dan ketiga
  ciphertext. Kontrol negatif membuktikan tanda tangan gagal saat salah satu
  byte berubah — termasuk saat hanya **kunci publik identitas PQ penerima**
  yang diklaim berbeda (private key tetap milik penerima).
- Tidak ada lagi bahan X25519 di transkrip, jadi kompromi kunci X25519 perangkat
  tidak bisa menggeser identitas handshake.
- Nilai log KT hanya memuat material publik; panjang eksak menolak nilai
  terpotong/berlebih, dan `signingKeyV2` wajib tepat 1.952 B
  (`KT_V2_SIGNING_KEY_INVALID`). Kunci hilang dibedakan sebagai
  `IDENTITY_KEYS_MISSING`.
- Rotasi hanya menulis bila material publik benar-benar berubah
  (`identityKeysChanged` membandingkan PQ + ML-DSA), sehingga unggah ulang yang
  identik tidak menambah entri.

## Risiko sisa (bukan regresi, dijadwalkan Bagian C)

- `Device.publicKey`/`signingKey`, `PreKeyBundle.identityKey`/`signature`, dan
  turunan X25519/Ed25519 di keygen masih ada; guard `check-pq-only` mencatat dua
  berkas `hybrid-v2-identity` dengan alasan yang sudah diperbarui. Selama field
  itu ada, klien masih menghitung material klasik, tetapi server tidak lagi
  membacanya di jalur v2 dan transkrip tidak memakainya.
- `web/src/store/auth.ts` masih menandatangani `PreKeyBundle.signature` klasik;
  server mengabaikannya. Penghapusan bersama field-nya ada di Bagian C.

## Bukti

- `tools/dr-oracle`: `go vet ./...`, `go run . -write`, `go run . -check` hijau;
  vektor v1 beku tidak berubah.
- Fixture KT diregenerasi (`kt-v2-fixtures`, nilai 3.174 B).
- Tes fokus: `pqHandshake` (6), `x3dhOracleVectors` (10, termasuk kontrol negatif
  identitas PQ lain), `ktBundleProofV2` (6), `peerIdentityTrust` (15),
  `keyTransparency`+`ktIdentityLog` (24) — semua lulus.
