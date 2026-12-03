# Pass 18 — Perbaikan

Tindak lanjut tiga item terbuka pass 17. Tidak ada perubahan kompatibilitas
legacy: klien & server diubah bersama (greenfield).

## P18-01 — Rotasi refresh atomik (P17-O2)

`POST /api/auth/refresh` dulu melakukan `update` (revoke token lama) lalu
`create` (tip baru) sebagai dua operasi terpisah. Crash di antaranya
meninggalkan family tanpa token hidup → pengguna dipaksa login ulang.

**Perbaikan (`df0ad36e`):** kedua operasi dibungkus satu
`prisma.$transaction([update, create])` di `server/src/routes/auth.ts`.
Deteksi reuse/replay tidak berubah: tip hidup dimuat lewat
`loadLiveRefreshTip`, dan token yang sudah dirotasi tetap dinilai benign bila
merupakan pendahulu langsung di dalam jendela toleransi.

**Bukti:** `tests/refreshReplay.test.ts` 9/9 lulus (termasuk replay setelah
respons hilang dan clock skew); suite server penuh hijau.

**Sisa risiko:** transaksi tidak menghapus seluruh family saat reuse
terdeteksi (itu keputusan pass-16), dan belum ada crash-injection nyata
terhadap Postgres — hanya invarian kode + tes unit.

## P18-02 — Baris pesan bertahan saat hapus R2 gagal (P17-O3)

Urutan hapus sudah dibalik di pass 17 (objek R2 dulu, baris kemudian). Bila R2
gagal, baris ciphertext tetap ada sampai `expiresAt` (≤14 hari).

**Keputusan (`2a2db5c2`):** **tidak** menghapus baris saat R2 gagal. Server
buta `r2Key` (hanya klien yang tahu), jadi sweeper tidak bisa memetakan baris
ke objek; objek yatim diserahkan ke lifecycle rule bucket (`docs/09`), dan
baris menunggu TTL query/cleanup yang sudah ada. Menghapus baris lebih dulu
akan menghasilkan objek yatim tanpa referensi sama sekali.

**Bukti:** komentar urutan + alasan di `server/src/routes/messages.ts`;
`tests/messageDeletion*.test.ts` dan suite penuh hijau.

**Belum dibuktikan:** kegagalan R2 nyata (MinIO/S3) — tes memakai stub.

## P18-03 — Bukti peserta pada jalur baca (P17-O1)

Sebelumnya `GET /api/messages/:conversationId` dan `GET /api/conversations/:id`
hanya butuh sesi; pemegang UUID bisa membaca ciphertext/status dan memastikan
keberadaan percakapan. Opsi "UUID sebagai capability" ditolak.

**Perbaikan:**

- `canReadConversation()` (`utils/conversationParticipants.ts`) menjadi gate
  tunggal. **Grup:** hanya baris `UserHiddenConversation` (userId ter-seal)
  yang dihitung — kick/leave menghapus baris itu, sedangkan `SessionKey` dan
  receipt lama tetap ada, sehingga menerima fallback akan membuka lagi akses
  anggota yang sudah dikeluarkan. **1:1:** tiga bukti (baris keanggotaan,
  `SessionKey` perangkat, receipt ber-tag) karena 1:1 tidak punya roster.
- `GET /api/messages/:conversationId` dan `GET /api/conversations/:id` menjawab
  **404** untuk non-peserta *dan* id tak dikenal (bukan 403) agar tidak menjadi
  oracle keberadaan. Anggota yang belum punya bukti juga 404 sampai bukti
  pertama ada.
- `GET /api/conversations/sync?ids=` menyaring lewat
  `filterReadableConversations()`: satu query daftar percakapan
  (`id`,`isGroup`), satu query keanggotaan, lalu fallback perangkat/receipt
  hanya untuk id 1:1 — jumlah query tetap, bukan 3 per id.
- **Bootstrap kreator:** `createGroup` tidak mengirim `initialSession`, dan
  server melewati baris keanggotaan untuk kreator, sehingga enforcement akan
  mengunci kreator dari grupnya sendiri. Klien kini mengirim delivery token
  untuk dirinya sendiri (dan peer pada 1:1) di `startConversation`/
  `createGroup`; server menulis baris untuk semua `allUserIds` (termasuk
  kreator) dan **menunggu** penulisan sebelum merespons.
- Relay pesan dan `POST /:id/participants` kini menulis baris keanggotaan
  penerima/anggota baru **sebelum** event dikirim, menutup balapan 404 pada
  fetch pertama setelah `conversation:new`/`chat:message`.

**Bukti:** `tests/conversationParticipants.test.ts` 14/14 (tiga bukti, gate
grup vs di-kick, gate 1:1, filter batch, anti N+1); `tests/deliveryTokens.test.ts`
diperbarui untuk bentuk guard baru; suite server 891 tes (887 lulus, 4 skip,
0 gagal); tsc server & web 0 error; oxlint 0 error (4 warning lama
`next` tak terpakai di `conversations.ts`); suite web 163 file / 1217 tes lulus;
`node scripts/check-status.mjs` cocok.

**Sisa risiko / belum dibuktikan:**

- Bukti = **keanggotaan**, bukan "pesan ini dialamatkan kepadamu"
  (per-recipient targeting tetap deklarasi klien).
- Percakapan yang dibuat tanpa token dan tanpa `initialSession` tetap tidak
  punya bukti sampai receipt pertama; klien baru selalu mengirim token diri,
  tetapi data lokal lama bisa terkena.
- E2E Playwright (dua akun, kick lalu baca ulang, fetch tepat setelah event)
  belum dijalankan — butuh Postgres/Redis/server/sidecar.
- `/sync` tetap mengembalikan metadata percakapan yang lolos gate; isi pesan
  tetap E2EE dan dipad 8 KB.
