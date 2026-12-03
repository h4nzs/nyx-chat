# Pass 13 — perbaikan

| ID | Masalah (file:baris) | Skenario kegagalan | Perbaikan | Bukti |
|---|---|---|---|---|
| P13-01 | `web/src/lib/deviceLinkSas.ts` (dihapus) | Server jahat membuat pasangan X-Wing acak sampai SAS 6 digit cocok (±10^6, offline), mengirim kunci itu di `auth:linking_request`; perangkat lama menyegel `K` ke kunci server, arsip terbaca, kedua layar menampilkan kode sama. | Rahasia `s` 256-bit per QR ditaruh di **fragmen** URL (`#s=`), perangkat baru mengirim `tag = BLAKE2b-keyed(s, transkrip kunci publik)` di `claim`; perangkat lama memverifikasi tag SEBELUM approve dan `sendHistoryArchive` mengulang verifikasi sebelum `presign`/`ready`. File baru: `web/src/lib/deviceLinkTag.ts`. Approve tanpa tag = terkunci. | `web/src/lib/__tests__/deviceLinkTag.test.ts` (7 tes: transkrip kanonik, tag berubah bila kunci/token/rahasia berubah, tag asing/kosong/cacat ditolak); `linkHistory.test.ts` (kunci ditukar → `LinkTagError`, tanpa presign); `deviceLinking.test.ts` (URL + parsing fragmen). |
| P13-02 | `server/src/routes/auth.ts` (`/link/claim`), `server/src/utils/deviceLinking.ts` | Sebelumnya claim tidak membawa bukti apa pun; server bisa meneruskan kunci apa saja ke perangkat lama. | `linkTag` wajib (regex 43 base64url), disimpan di pending ter-seal, diteruskan bersama `linkToken` ke perangkat lama. Pending tanpa `linkTag` dianggap tidak ada (fail-closed). | `server/tests/deviceLinking.test.ts`: "pending tanpa linkTag ditolak"; 28/28 lulus. |
| P13-03 | `web/src/components/LinkDeviceModal.tsx`, `web/src/pages/LinkDevicePage.tsx`, i18n 4 bahasa | UI lama mewajibkan manusia membandingkan 6 digit; mencentang tanpa membandingkan mematikan proteksi. | UI menampilkan status verifikasi otomatis (hijau/merah), tombol approve terkunci bila tag gagal; perangkat baru menolak tautan tanpa fragmen `s` ("tautan tidak lengkap"). Kunci i18n SAS dihapus, diganti `link_tag_verified`/`link_tag_failed` + `error_incomplete_link`. | Paritas kunci i18n 4 bahasa; `npx tsc --noEmit` web exit 0. |
| P13-04 | `docs/40-link-history-archive.md` §40.10.1, §40.10.2, `docs/12` | Dokumen masih mengklaim SAS 6 digit sebagai pertahanan dan menyebut QR tidak bisa membawa komitmen. | Ditulis ulang: model rahasia fragmen + tag, residual jujur (fragmen di riwayat browser, password tetap ke server, tidak ada tanda tangan pembuat), tabel relay diperbarui (`linkToken`/`linkTag`). | Review dokumen; `git diff`. |

## Masih terbuka

- **Bukti E2E**: `deviceLinking.spec.ts` diperbarui tetapi belum dijalankan
  (butuh stack Postgres/Redis/server/Vite). Jalankan sebelum release.
- **Tanda tangan pembuat arsip** (ML-DSA atas `digest`, diverifikasi terhadap
  `Device.signingKeyV2` perangkat lama) tetap tidak ada. Bukan celah yang
  diklaim tertutup; butuh keputusan pemilik apakah arsip harus terbukti dibuat
  perangkat lama, bukan hanya ditujukan ke perangkat baru.
- **Sweep repo-wide**: pass ini hanya area device-linking (P-SAS). Area yang
  belum diaudit sejak pass 12 (brand/UI, marketing dikecualikan, Go KT, sidecar
  Rust) harus jadi putaran berikutnya.
