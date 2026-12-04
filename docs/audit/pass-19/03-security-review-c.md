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
8. **Burner.** Tautan tepat 4 bagian `#roomId:hostUserId:hostDeviceId:pqPk`;
   parser menolak 5/6 bagian (format lama). Guest membandingkan `userId`,
   `deviceId`, dan `pqPk` dengan baris host di server — `userId` wajib ikut,
   karena tanpa itu penyerang bisa membuat room dengan kunci miliknya lalu
   menempelkan userId korban di link. Ikatan host tidak melemah: `pqPk` adalah
   kunci yang benar-benar dipakai X-Wing, dan `classicalPk` yang dulu ikut
   dibandingkan tidak lagi dipakai untuk apa pun.
   Worker burner sudah sejak sebelumnya hanya membaca `hostPqPk`/`hostPqSk`,
   jadi menghapus field klasik di klien tidak mengubah wire.

## Yang tidak berubah

- Padding 8 KB, envelope XChaCha, format at-rest `ENC2:`/`ENC1:`, domain
  separation ML-DSA, dan ukuran transkrip handshake v2.
- `LINK_TAG_TRANSCRIPT_VERSION` tetap `'1'` (pra-launch; tidak ada tautan lama).
- Server tetap tidak memegang plaintext maupun identitas; log KT hanya menerima
  material publik.

## Tindak lanjut — jalur tanda tangan v1 dihapus

`group_ratchet_decrypt`/`group_decrypt_skipped` masih menerima
`senderSigningPublicKey` + `signatureVersion` opsional walau tidak ada produsen
`sigV: 1` lagi. Jalur itu dihapus: worker/proxy hanya menerima
`senderSigningKeyV2` (wajib) dan memverifikasi ML-DSA-65 domain `GROUP`, tanpa
cabang `signatureVersion ?? 1` yang bisa meloloskan Ed25519. Resolusi
`senderSigningKey` Ed25519 (receiver state + fallback `fetchPreKeyBundles`) ikut
dihapus karena hanya dipakai untuk parameter tersebut — satu jalur fetch bundle
per pesan grup hilang. `store/verification.ts` membuang flag `migrated` yang
tidak pernah `true` (tidak ada migrasi format lama sejak purge).

Wire `sigV` di envelope tetap ditulis `2` dan tetap divalidasi `!== 2` di
penerima: itu penanda satu-satunya format, bukan jalur kedua.

Verifikasi: web `tsc -b` (0), `oxlint src` (0 error; 177 warning, turun dari
180), `vitest run src/lib/__tests__/groupV4Signature.test.ts` (4/4 lulus).
Tidak dijalankan: suite penuh, e2e, uji browser.

## Tindak lanjut — pembawa `senderSigningKey` (Ed25519) dihapus

Sisa jalur kedua setelah verifikasi v1 hilang: `senderSigningKey` Ed25519 masih
ditulis ke receiver state (`GroupRatchetState.signingKey`) dan diteruskan di
seluruh envelope distribusi grup, padahal tidak ada pembaca verifikasi lagi.
Semua dihapus:

- **Receiver state:** field `signingKey` dibuang dari `GroupRatchetState`
  (`types/crypto-common.ts`) dan dari baca/tulis/arsip/list `keychainDb.ts`;
  `handleGroupKeyDistribution` tidak lagi menerima `senderSigningKey`, tidak
  menghitung `effectiveSigningKey`, dan tidak menulisnya ke state (termasuk
  jalur replay era sama). `resolveDeviceSigningKeys` kini hanya mengembalikan
  `signingKeyV2`.
- **Envelope distribusi:** `groupMailbox` (`ss`), `transportClient`
  (`session:new_key`, `emitGroupKeyDistribution`, `emitGroupKeyFulfillment`),
  `socketListeners`, `messagePipeline`, `store/message`, dan
  `ReceiveKeyPayload` tidak lagi membawa/meneruskan field itu.
- **Server:** `group:fulfilled_key` tidak lagi menyalin `senderSigningKey` ke
  relay `session:new_key` maupun ke `content` SYSTEM (field ini hanya
  forwarding publik, tidak pernah dibaca server); `SystemMessagePayload` di
  `@nyx/shared` ikut dibersihkan.
- **Tes:** fixture `groupMailbox`/`keychainDbPersistence`/`realtimeHandlers`/
  `senderIdentity` tidak lagi memuat field tersebut. Mock `@utils/crypto` di
  `groupMailbox.test.ts` melengkapi `getMyPqIdentityKeyB64` (sebelumnya tidak
  ada sehingga filter hint perangkat membuang semua envelope — dua tes merah
  yang tidak terkait perubahan ini).
- Dokumen `docs/04`, `docs/16`, `docs/26`, `docs/28` diperbarui: sumber
  verifikasi grup adalah `signingKeyV2` dari envelope v4, bukan field Ed25519.

Verifikasi: `pnpm --filter @nyx/shared run build` (0), web `tsc -b` (0),
`oxlint src` (0 error / 177 warning), server `tsc --noEmit` (0);
`vitest run groupMailbox + keychainDbPersistence + groupV4Signature` (29/29);
server `tsx --test realtimeHandlers + senderIdentity` (45/45). Tidak
dijalankan: suite penuh, e2e, uji browser.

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

## Tindak lanjut pasca-review (2026-12-04)

Dua raw SQL konsumsi OTPK di `server/src/routes/keys.ts` masih memakai
`RETURNING id, "keyId", "publicKey", "pqPublicKey"` padahal kolom
`OneTimePreKey.publicKey` sudah dihapus di Bagian C. Karena tsc tidak membaca raw
SQL dan error-nya ditelan `catch`, kedua jalur akan selalu mengirim bundle tanpa
`oneTimePreKey`. Diperbaiki menjadi `RETURNING id, "keyId", "pqPublicKey"`;
guard regresi di `tests/keyBundle.test.ts` memastikan hanya dua RETURNING yang
sah dan tidak ada sisa `"publicKey"`. Konsekuensi perilaku belum diuji terhadap
Postgres nyata (unit test hanya memeriksa sumber).

Dokumen kontrak API yang masih menyebut field klasik ikut diselaraskan:
`docs/12` (register/login/link-claim, bundle/OTPK/public-keys/initial-session),
`docs/14` (keygen + model identitas), `docs/16` (routing `targetDeviceKey`),
`docs/34` (nilai KT v2), `docs/40` (payload linking + transkrip tag), dan
`docs/04` (vault + penyimpanan OTPK).
