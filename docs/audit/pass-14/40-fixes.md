# Pass 14 — perbaikan

| ID | Masalah (file:baris) | Skenario kegagalan | Perbaikan | Bukti |
|---|---|---|---|---|
| P14-01 | `web/src/lib/linkHistoryExport.ts` (sebelum `presign`), `web/src/lib/historyArchiveSignature.ts` (baru) | `ready` hanya membawa `size`/`digest`/`sealedKey`; tidak ada bukti siapa pembuat arsip. Server/penyimpanan bisa mengarahkan perangkat baru ke blob lain yang ukuran+digest-nya cocok dengan pointer yang dipalsukan. | Perangkat lama menandatangani manifest `domain‖versi‖deviceId penerima‖size‖records‖digest` dengan ML-DSA-65 (`PQ_V2_DOMAINS.HISTORY`). Tanpa kunci identitas V2, arsip tidak dikirim (fail-closed). | `historyArchiveSignature.test.ts` (6 tes: manifest kanonik, tanda tangan sah, tamper digest/size/records/deviceId, kunci lain, domain lain, bentuk rusak). |
| P14-02 | `web/src/lib/linkHistoryImport.ts` | Impor membuka kunci dan menulis baris tanpa memeriksa pembuat arsip. | Tanda tangan diverifikasi SEBELUM `openArchiveKey`; jumlah catatan hasil impor harus sama dengan `records` yang ditandatangani. | `linkHistory.test.ts` (13 tes lulus, termasuk "mengirim tanda tangan ML-DSA manifest bersama ready"). |
| P14-03 | `server/src/routes/linkHistory.ts`, `server/src/utils/linkHistory.ts` | `ready` menerima pointer tanpa bukti; sesi mana pun bisa mengaku memakai kunci device lain. | `ready` wajib `records` + `signature` (4412 char) + `signingKeyV2` (2603 char), dan `signingKeyV2` harus byte-identik dengan `Device.signingKeyV2` milik device pengunggah. State ter-seal menyimpan semuanya; `download` mengembalikan `deviceId`, `records`, `signature`, `signerSigningKeyV2`. State lama tanpa tanda tangan dianggap tidak ada. | `server/tests/linkHistory.test.ts` (validasi panjang, field state baru). |
| P14-04 | `docs/40` §40.6/§40.10.1, `docs/12` | Dokumen menyatakan tanda tangan pembuat "tidak dikerjakan". | Ditulis ulang: manifest + domain `NYX-PQ-HISTORY-V1`, urutan verifikasi, dan residual jujur (server masih bisa menyajikan kunci buatannya sendiri). | Review dokumen. |

## Masih terbuka

- **Ditutup di pass 15**: kunci penanda tangan diikat ke fragmen QR (`#k=`), jadi server tidak bisa menyajikan kunci buatannya sendiri. Lihat `docs/audit/pass-15/40-fixes.md`. Catatan lama di bawah dipertahankan sebagai riwayat.
- **Anker KT untuk kunci penanda tangan** (tidak dipakai; lihat pass 15): kunci verifikasi masih datang dari
  server bersama arsip, jadi server jahat bisa menyajikan kunci buatannya
  sendiri + tanda tangan yang cocok. Opsi: setelah `complete`, perangkat baru
  membandingkan `signerSigningKeyV2` dengan entri KT akun. Butuh keputusan
  urutan (login merotasi kunci identitas dan menulis KT baru) dan penanganan
  saat KT `unavailable`. Rekomendasi: jadikan perbandingan "wajib bila KT
  tersedia, tandai belum terverifikasi bila tidak", jangan blokir impor.
- **E2E**: `deviceLinking.spec.ts` belum dijalankan (butuh stack + R2).
