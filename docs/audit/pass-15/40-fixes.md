# Pass 15 — perbaikan

| ID | Masalah (file:baris) | Skenario kegagalan | Perbaikan | Bukti |
|---|---|---|---|---|
| P15-01 | `web/src/lib/historyArchiveSignature.ts`, `web/src/lib/deviceLinking.ts`, `web/src/components/LinkDeviceModal.tsx` | Server jahat menyajikan `signerSigningKeyV2` miliknya sendiri + tanda tangan yang cocok; perangkat baru tidak punya kunci pembanding. | Perangkat lama menaruh `k = BLAKE2b-256(signingKeyV2)` di fragmen QR (`#s=…&k=…`). Fragmen tidak pernah ke server, jadi kunci yang disajikan harus ber-hash sama dengan pin. | `historyArchiveSignature.test.ts` (pin cocok → terima; kunci server + tanda tangan cocok tapi pin beda → tolak); `deviceLinking.test.ts` (URL `#k=`, parsing pin, bentuk rusak → null). |
| P15-02 | `web/src/lib/linkHistoryImport.ts`, `web/src/lib/historySignerPinStore.ts` (baru), `web/src/lib/linkHistoryRetry.ts`, `web/src/pages/LinkDevicePage.tsx` | Percobaan ulang impor setelah app restart tidak lagi punya pin dari fragmen; tanpa pin, server bisa menyajikan kunci apa pun pada retry. | Pin (hash publik, bukan rahasia) disimpan di `kvStore` SEBELUM impor, dibaca saat retry, dan dihapus setelah sukses/kedaluwarsa. Tanpa pin, arsip bertanda tangan DITOLAK (fail-closed). | `linkHistoryRetry.test.ts` (7 tes tetap lulus); `tsc` web exit 0. |
| P15-03 | `docs/40` §40.10.1 | Dokumen menyebut residual "server bisa menukar kunci penanda tangan" dan rencana anker KT. | Ditulis ulang: pin QR menutup swap; dijelaskan mengapa KT tidak dipakai (identitas sudah dirotasi saat approve, API hanya menyajikan nilai terbaru). | Review dokumen. |

## Catatan keputusan

Rekomendasi sebelumnya (bandingkan dengan KT bila tersedia) **tidak** dipakai:
pada saat impor, entri KT akun sudah berisi kunci perangkat baru hasil approve,
jadi perbandingan itu tidak bisa membuktikan kunci perangkat lama. Pin QR adalah
saluran luar-jalur yang sudah ada, tidak bergantung pada KT, dan menutup kelas
serangan ini sepenuhnya. Tidak ada keputusan produk yang tertinggal.

## Keputusan akhir (2026-12-03): tetap pin QR, tanpa API histori KT

Referensi Signal (`~/signal/key-transparency-server`,
`tree/transparency/transparency.go`) memeriksa: `Tree.Search` selalu memakai
`t.prefixTree.Search(t.latest.TreeSize, …)` dan `latestUpdatePosition`;
`Consistency.last` hanya memengaruhi proof konsistensi menuju head terbaru,
bukan nilai yang dikembalikan. Jadi API `/search` yang ada hanya membuktikan
nilai TERBARU — memang tidak ada endpoint histori di upstream.

Menambah API histori di salinan kita (`server/kt-query/v2/transparency`) mungkin
secara teknis (prefix tree menerima `treeSize`), tetapi butuh endpoint baru,
dukungan verifier WASM untuk head historis, penentuan tree size pra-approve,
dan jalur baca KT kedua — sementara nilai keamanannya untuk ancaman ini nol di
atas pin QR: penyerang yang bisa membuat QR dengan kunci palsu adalah perangkat
lama yang sudah dikuasai (dan sudah memegang seluruh riwayat), sedangkan server
tetap tidak bisa memalsukan pin maupun bukti KT.

Pemilik memilih **mempertahankan pin QR**. Tidak ada perubahan kode lanjutan.

## Masih terbuka

- E2E `deviceLinking.spec.ts` belum dijalankan (butuh stack + R2).
- Bila perangkat lama tidak punya kunci ML-DSA V2, QR tidak memuat `k` dan
  arsip bertanda tangan ditolak (perilaku sengaja: tanpa kunci V2 arsip memang
  tidak bisa dikirim).
