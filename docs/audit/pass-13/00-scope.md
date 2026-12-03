# Pass 13 — cakupan, metode, batasan

Tanggal: 2026-12-03. Basis: `ed5bba8a` (brand wordmark) — pass 12 terakhir
2026-11-03 (`docs/audit/pass-12`), jadi ada ~1 bulan commit yang belum diaudit.

Prioritas putaran ini ditentukan prompt audit: **P-SAS lebih dulu** — perangkat
baru pada link-history tidak terautentikasi. Verifikasi awal menemukan desain
SAS 6 digit (`web/src/lib/deviceLinkSas.ts`) memang masih rentan: server bisa
membuat pasangan kunci X-Wing acak sampai kode 20-bit kebetulan cocok
(±10^6 percobaan, offline) lalu mengirim kunci itu; tidak ada komitmen sebelum
kode ditampilkan. Karena itu putaran ini fokus menutup P-SAS, bukan menyapu
direktori lain.

## Area dan berkas yang dibaca

- Alur tautan ujung ke ujung: `web/src/pages/LinkDevicePage.tsx`,
  `web/src/components/LinkDeviceModal.tsx`, `web/src/lib/deviceLinking.ts`,
  `web/src/lib/deviceLinkSas.ts`, `web/src/lib/linkHistoryExport.ts`,
  `web/src/lib/__tests__/{deviceLinking,deviceLinkSas,linkHistory}.test.ts`,
  `web/e2e/deviceLinking.spec.ts`.
- Server: `server/src/routes/auth.ts` (blok `/link/*`),
  `server/src/utils/deviceLinking.ts`, `server/src/network/realtimeHandlers.ts`
  (`auth:request_linking_qr`), `server/tests/deviceLinking.test.ts`.
- Docs: `docs/40-link-history-archive.md` §40.4, §40.7, §40.10.1–§40.10.2,
  `docs/12-api-reference.md`, `docs/14-auth-identity.md` (bagian device linking).
- i18n: `web/public/locales/{en,es,id,pt-BR}/{auth,settings}.json`.

## Metode / sudut pandang

Sudut **penyerang server jujur-tapi-penasaran / server jahat**: apa yang bisa
dipalsukan pada jalur klien → relay → server → perangkat lama. Fokus pada
keaslian kunci penerima arsip (`pqPublicKey`), karena itu satu-satunya jalur
yang membawa kunci arsip `K` keluar dari perangkat lama.

## Yang dijalankan

| Cek | Hasil |
|---|---|
| `npx tsc --noEmit` (web) | exit 0 |
| `npx tsc --noEmit` (server) | exit 0 |
| `npx oxlint` berkas yang berubah | 0 error (2 warning lama di server, bukan dari perubahan ini) |
| `vitest run` seluruh web (162 berkas) | **1205/1205 lulus** |
| `tsx --test tests/deviceLinking.test.ts tests/linkHistory.test.ts` | **28/28 lulus** |
| `pnpm --filter nyx-server run test` | **866 lulus, 0 gagal, 4 skip** (2m12s) |
| paritas kunci i18n 4 bahasa | tidak ada kunci hilang/ekstra |

## Yang TIDAK dijalankan (batasan)

- `web/e2e/deviceLinking.spec.ts` **belum dijalankan**: butuh Postgres, Redis,
  server dev, Vite dev, dan dua konteks browser. Spec sudah diperbarui
  (menunggu badge `link-tag-status` + `#s=` di URL), tetapi belum dibuktikan di
  mesin ini — dicatat sebagai "belum dibuktikan", bukan lulus.
- Drill restore klien, KT v2, alert, dan suite Go/Rust: tidak tersentuh putaran
  ini.
