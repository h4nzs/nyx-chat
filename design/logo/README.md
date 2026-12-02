# NYX — logo kit

Mark: **Stencil N**. Satu huruf N geometris dengan satu potongan mesin di
diagonalnya. Hurufnya adalah namanya; potongannya adalah produknya — jalur yang
sengaja diputus di tengah, sehingga tidak ada satu titik pun yang melihat
keduanya sekaligus.

Semua berkas SVG di sini **self-contained**: tanpa font hidup, tanpa `<text>`,
tanpa filter, tanpa gradient. Satu warna, satu `fill` per berkas.

## Berkas

| Berkas | Ukuran (unit) | Pakai untuk |
|---|---|---|
| `nyx-mark.svg` | 152 × 160 | mark hitam, latar terang |
| `nyx-mark-reversed.svg` | 152 × 160 | mark putih, latar gelap (`#0a0a0a`) |
| `nyx-mark-small.svg` | 152 × 160 | **≤ 20 px**: potongan dihilangkan agar tidak jadi abu-abu |
| `nyx-wordmark.svg` | 423 × 140 | "NYX" Fraunces 800, sudah di-outline |
| `nyx-wordmark-reversed.svg` | 423 × 140 | versi putih |
| `nyx-lockup-horizontal.svg` | 447.89 × 160 | header, dokumen, kartu nama |
| `nyx-lockup-stacked.svg` | 265.89 × 292 | splash, cover, stiker |
| `icons/favicon.svg` | 32 × 32 | favicon vektor (potongan mati) |
| `icons/icon-rounded.svg` | 512 × 512 | ikon app/PWA (radius 22%) |
| `icons/icon-maskable.svg` | 512 × 512 | ikon maskable (tanpa radius, safe zone 22%) |
| `icons/*.png`, `icons/favicon.ico` | 16–512 | raster siap pakai |

Raster dibuat dengan `rsvg-convert`; regenerasi seluruh kit:

```bash
python3 build_kit3.py                      # semua SVG (butuh fontTools + woff2_decompress)
R=~/nyx-chat/.agents/skills/logo-design/scripts/render_png.py   # dari skill logo-design
python3 $R icons/favicon.svg --ico icons/favicon.ico --ico-sizes 16 32 48
python3 $R icons/favicon.svg -o icons/favicon-16.png --size 16
python3 $R icons/favicon.svg -o icons/favicon-32.png --size 32
python3 $R icons/icon-rounded.svg -o icons/pwa-192.png --size 192
python3 $R icons/icon-rounded.svg -o icons/pwa-512.png --size 512
python3 $R icons/icon-maskable.svg -o icons/pwa-maskable-512.png --size 512
python3 $R icons/icon-maskable.svg -o icons/apple-touch-180.png --size 180
```

## Konstruksi mark

Grid 256 × 256, bbox tinta 152 × 160.

- stem: 36 lebar, `x 52–88` dan `x 168–204`, `y 48–208`
- diagonal: pita 40 lebar horizontal (≈36 tegak lurus), dari `(84,48)/(124,48)` ke `(164,208)/(204,208)`
- potongan: **tegak lurus** diagonal, lebar 18, berpusat di 58% tinggi diagonal → `(150.4, 140.8)`, arah `(0.8, −0.6)`

Potongan hanya memotong diagonal; stem tidak pernah terpotong. Hasilnya dua
poligon — tanpa `mask`, tanpa `clip-path`, tanpa `fill-rule`:

```
M84.00 48.00L124.00 48.00L160.85 121.71L131.76 143.53Z
M169.04 138.07L204.00 208.00L164.00 208.00L139.95 159.89Z
```

Angka itu keluar dari klip Sutherland–Hodgman di `build_kit3.py`. Jangan
menggeser potongan secara manual: kalau sudutnya melenceng dari tegak lurus
(seperti versi lama, 10.6° dari arah diagonal) hasilnya menyisakan gerigi.

## Clear space & ukuran minimum

- **Clear space** = 1 × lebar stem = **36/256 dari tinggi mark** (≈ 14% tinggi
  mark) di keempat sisi. Tidak ada elemen lain di dalam area itu.
- **Mark**: minimum 24 px. Di bawah 20 px pakai `nyx-mark-small.svg` (tanpa
  potongan) — potongan 18 unit akan jadi garis rambut dan mengaburkan huruf.
- **Wordmark**: minimum 96 px lebar.
- **Lockup horizontal**: minimum 140 px lebar; **stacked**: minimum 72 px lebar.

## Warna

Mark dan wordmark hanya satu warna. Tidak ada gradient, outline, atau bayangan.

| Latar | Berkas |
|---|---|
| terang (`#ffffff`, `slate-100`) | `nyx-mark.svg`, `nyx-wordmark.svg` |
| gelap (`#0a0a0a`, `#1a1a1a`) | `nyx-mark-reversed.svg`, `nyx-wordmark-reversed.svg` |
| ikon | latar `#0a0a0a`, mark `#ffffff` |

Jangan memakai ungu accent atau gradient aurora di dalam mark: di 16 px
kontrasnya jatuh, dan mark ini hidup dari silhouette.

## Tipografi wordmark

- Fraunces, `wght 800`, `opsz 40`, `letter-spacing -0.02em`
- Lisensi SIL OFL 1.1 — boleh dipakai komersial dan di-outline
- Sudah di-outline di SVG, jadi **tidak perlu memasang font** untuk memakainya
- Di web, heading tetap memakai Fraunces hidup (`marketing/public/fonts/`)

Huruf X pada wordmark **tidak** dipotong. Memotong glyph serif pada ukuran teks
merusak keterbacaan; potongan hanya milik mark. Kalau kelak butuh wordmark
geometris dengan X terpotong, itu pekerjaan terpisah — jangan menambal glyph ini.

## Jangan

- memutar, memiringkan, atau memberi bayangan/glow pada mark
- mengubah lebar stem atau lebar potongan secara terpisah
- menaruh mark di atas foto ramai, gradient, atau pola
- memakai `nyx-mark-small.svg` di atas 20 px (potongannya hilang tanpa alasan)
- memasang mark di dalam bentuk lain (lingkaran, kotak) — ikon sudah punya bentuk sendiri

## Pemasangan di repo

| Berkas kit | Tujuan |
|---|---|
| `icons/favicon.ico` | `web/public/favicon.ico` |
| `icons/favicon-32.png` | `web/public/favicon.png` (dipakai untuk 32 & 16) |
| `icons/pwa-192.png` | `web/public/pwa-192x192.png` (+ `apple-touch-icon`) |
| `icons/pwa-512.png` | `web/public/pwa-512x512.png` |
| `icons/pwa-maskable-512.png` | maskable (`purpose: "maskable"` di manifest) |
| `icons/apple-touch-180.png` | opsional: `web/public/apple-touch-icon-180.png` |
| `icons/favicon.svg` | `web/public/favicon.svg` (opsional, favicon vektor) |

Catatan: `web/index.html` sekarang menunjuk `apple-touch-icon` ke
`pwa-192x192.png` yang punya sudut transparan — iOS akan menaruh latar hitam di
sudutnya. Pakai `apple-touch-180.png` (persegi, opaque) bila ingin bersih.
