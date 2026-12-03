# Pass 15 — cakupan, metode, batasan

Tanggal: 2026-12-03. Basis: `f0818e71` (pass 14, tanda tangan ML-DSA arsip).
Pass ini menutup residual pass 14: kunci verifikasi penanda tangan dikirim
server bersama arsip.

## Sudut pandang

Penyerang **server jahat**: menyajikan arsip dengan kunci publik buatannya
sendiri + tanda tangan yang cocok. Pertanyaan: bagaimana perangkat baru tahu
kunci mana yang milik perangkat lama tanpa mempercayai server?

## Keputusan desain (dan mengapa bukan KT)

Sempat dipertimbangkan membandingkan dengan entri Key Transparency. Tidak
dipakai karena **urutan**: `approve`/login merotasi identitas ke kunci perangkat
baru, jadi pada saat impor entri KT akun sudah berisi kunci baru, bukan kunci
perangkat lama. API KT hanya menyajikan nilai terbaru (tidak ada pencarian historis
yang dipakai klien), sehingga perbandingan itu tidak bisa membuktikan kunci
lama.

Yang dipakai: pin di **fragmen QR** (`#k=`), saluran luar-jalur yang sudah
membawa rahasia `s` pada pass 13. Fragmen tidak pernah dikirim ke server.
`k = BLAKE2b-256(signingKeyV2)` (43 char) cukup kecil untuk QR dan tidak bisa
dibalik.

## Area dan berkas yang dibaca

- `web/src/lib/historyArchiveSignature.ts`, `web/src/lib/deviceLinking.ts`,
  `web/src/components/LinkDeviceModal.tsx`, `web/src/pages/LinkDevicePage.tsx`,
  `web/src/lib/linkHistoryImport.ts`, `web/src/lib/linkHistoryRetry.ts`,
  `web/src/lib/storage/appKv.ts` (pola penyimpanan penanda retry).
- `web/src/lib/ktBundleProof.ts` (pencarian KT berbasis `usernameHash`),
  `web/src/store/auth.ts` (urutan login/rotasi), `server/src/routes/auth.ts`
  (approve menulis KT + device baru).
- docs/40 §40.10.1.

## Yang dijalankan

| Cek | Hasil |
|---|---|
| `npx tsc --noEmit` web | exit 0 |
| `vitest` deviceLinking + historyArchiveSignature + linkHistory + linkHistoryRetry | **37/37 lulus** |
| `oxlint` berkas berubah | lihat laporan akhir |

## Tidak dijalankan

- E2E `deviceLinking.spec.ts` (butuh Postgres/Redis/server/Vite/R2): alur QR
  sekarang membawa `#s=…&k=…` dan impor memerlukan pin; belum dibuktikan di
  browser nyata.
