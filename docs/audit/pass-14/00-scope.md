# Pass 14 — cakupan, metode, batasan

Tanggal: 2026-12-03. Basis: `b8c3c541` (pass 13, tag rahasia QR). Pass ini
menutup item terbuka pass 13: **bukti kriptografis pembuat arsip riwayat**
(ML-DSA atas manifest arsip), yang sebelumnya dicatat "tidak dikerjakan".

## Sudut pandang

Penyerang **server jahat + penyerang penyimpanan (R2/Redis)**: apa yang bisa
disubstitusi pada pointer arsip setelah `ready`. Pass 13 membuktikan kunci
perangkat BARU ke perangkat lama; pass ini membuktikan arah sebaliknya — byte
arsip benar-benar dibuat oleh perangkat lama.

## Area dan berkas yang dibaca

- `web/src/lib/linkHistoryExport.ts` (alur ekspor → presign → ready),
  `web/src/lib/linkHistoryClient.ts` (kontrak transport),
  `web/src/lib/linkHistoryImport.ts` (urutan verifikasi → buka kunci → impor),
  `web/src/store/auth.ts` (`getSigningV2KeyPair`), `web/src/lib/mlDsa`-related
  test (`web/src/lib/__tests__/mlDsa.test.ts`).
- `server/src/routes/linkHistory.ts` (presign/ready/download/consume),
  `server/src/utils/linkHistory.ts` (state + validasi), `server/tests/linkHistory.test.ts`.
- `packages/shared/src/cryptoSuite.ts` (domain ML-DSA).
- `docs/40-link-history-archive.md` §40.6–§40.10, `docs/12-api-reference.md`.

## Metode

Manifest kecil (`domain‖versi‖deviceId penerima‖size‖records‖digest`)
ditandatangani kunci identitas ML-DSA-65 perangkat lama dan dikirim bersama
`ready`. Perangkat baru memverifikasi tanda tangan **sebelum** membuka
`sealedKey` dan sebelum menulis baris. Server tidak memverifikasi tanda tangan
(tidak punya ML-DSA di Node) tetapi mengikat `signingKeyV2` ke
`Device.signingKeyV2` milik sesi pengunggah, sehingga atribusi di server
konsisten.

## Yang dijalankan

| Cek | Hasil |
|---|---|
| `pnpm --filter @nyx/shared run build` | exit 0 |
| `npx tsc --noEmit` web | exit 0 |
| `npx tsc --noEmit` server | exit 0 |
| `vitest run historyArchiveSignature.test.ts linkHistory.test.ts` | **19/19 lulus** |
| `tsx --test tests/linkHistory.test.ts tests/deviceLinking.test.ts` | **28/28 lulus** |
| `oxlint` berkas yang berubah | lihat laporan akhir |

## Yang TIDAK dijalankan (batasan)

- E2E `deviceLinking.spec.ts` (termasuk impor riwayat bertanda tangan) belum
  dijalankan: butuh Postgres, Redis, server dev, Vite dev, R2. Dicatat sebagai
  "belum dibuktikan".
- Verifikasi silang dengan KT (mengikat kunci penanda tangan ke log) belum
  dikerjakan; butuh keputusan urutan login/KT — dicatat terbuka di `40-fixes.md`.
