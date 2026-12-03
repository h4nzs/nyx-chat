# NYX — Void Cross

Identitas tipografis NYX. Wordmark "NYX" dalam Fraunces bold, dengan satu lubang
kecil tepat di titik temu huruf X: **server melihat nol, tapi namanya tetap
terbaca penuh.**

Lubang itu bukan ornamen. Ia satu-satunya detail yang boleh dipakai, dan hanya
boleh muncul di titik temu X — kalau dipakai di tempat lain, idenya hilang.

## Berkas

| Berkas | Isi | Pakai untuk |
|---|---|---|
| `nyx-wordmark.svg` | "NYX" hitam, tanpa lubang | teks besar, cetak, dokumen |
| `nyx-wordmark-void.svg` | "NYX" hitam + lubang di X | **wordmark utama** |
| `nyx-wordmark-void-reversed.svg` | versi putih di atas gelap | header gelap, iklan |
| `nyx-mark.svg` | glyph X hitam + lubang (bbox ketat) | simbol saja |
| `nyx-mark-reversed.svg` | versi putih | di atas gelap |
| `nyx-mark-small.svg` | glyph X **tanpa lubang** | ≤ 20 px, favicon, bordir |
| `nyx-lockup-horizontal.svg` | X + NYX sejajar baseline | header web, kop surat |
| `nyx-lockup-stacked.svg` | X di atas NYX | ikon persegi, sampul |
| `icons/favicon.svg` | 32×32, tile gelap, X tanpa lubang | `favicon.ico` / tab browser |
| `icons/icon-rounded.svg` | 512×512, tile radius 22%, X + lubang | PWA `any` |
| `icons/icon-maskable.svg` | 512×512, tanpa radius, ink ≤ 80% | PWA `maskable` |
| `icons/icon-rounded-reversed.svg` | tile transparan, X hitam | latar terang |
| `icons/*.png`, `icons/favicon.ico` | raster siap pakai | web, PWA, iOS |
| `build_kit.py` | generator semua SVG di atas | regenerasi |

## Konstruksi

- Font: **Fraunces** (SIL OFL 1.1), instans variabel `wght 800`, `opsz 40`,
  `letter-spacing -0.02em`. Semua glyph sudah **di-outline** — tidak ada
  `<text>` maupun dependensi font di berkas akhir.
- Skala wordmark: `upem 2000`, `cap-height 1400`, digambar pada `font-size 200`
  → tinggi huruf kapital **140 px**, lebar tinta **422,22 px**.
- Lubang: lingkaran berpusat di titik tengah bbox tinta glyph X.
  - wordmark: `r = 0,059 × lebar X` (≈ 8,45 px)
  - ikon: `r = 0,09 × lebar X` (≈ 12,9 px)
  Rasio ikon lebih besar karena dibaca pada ukuran jauh lebih kecil; ini
  koreksi optik, bukan inkonsistensi.

Lubang dibentuk lewat `<mask>`, bukan boolean, karena glyph serif Fraunces
punya kontur yang saling menumpuk di persilangan — `fill-rule="evenodd"` akan
melubangi sambungan itu.

## Ukuran minimum

| Bentuk | Minimum | Di bawah itu |
|---|---|---|
| wordmark + lubang | 96 px lebar | pakai `nyx-wordmark.svg` (tanpa lubang) |
| mark | 24 px | pakai `nyx-mark-small.svg` |
| lockup horizontal | 140 px lebar | pakai mark saja |
| favicon | 16 px | gunakan `icons/favicon.ico` |

Di bawah 32 px lubang menyusut jadi titik dan akhirnya hilang — itu degradasi
yang benar. Huruf tidak pernah rusak.

## Clear space

Ruang kosong minimum di sekeliling logo = **0,4 × tinggi huruf kapital**
(≈ 56 px pada skala wordmark 140). Tidak ada elemen lain di dalam area itu.

## Warna

| Peran | Nilai | Catatan |
|---|---|---|
| Tinta utama | `#000000` | hitam murni, satu warna |
| Reversed | `#ffffff` | di atas latar ≤ 20% luminance |
| Tile ikon | `#0a0a0a` | hampir hitam, bukan hitam murni (menghindari tepi keras) |
| Aksen (opsional) | `hsl(263 85% 48%)` | ungu brand; hanya untuk aksen, bukan isi wordmark |

Logo harus tetap bekerja tanpa warna. Versi satu warna dan greyscale adalah
bentuk utamanya, bukan pengecualian.

## Jangan

- Menambah lubang kedua, atau memindahkan lubang keluar dari titik temu X.
- Memakai lubang pada ukuran di bawah 32 px.
- Meregangkan, memiringkan, atau memberi bayangan/glow pada wordmark.
- Mengganti Fraunces dengan font lain — keseluruhan identitas bertumpu pada
  kontras serif ini terhadap ikon sans-serif di kategori yang sama.
- Menaruh wordmark di atas foto atau gradien tanpa bidang penopang.

## Regenerasi

```bash
# SVG (butuh fontTools + woff2_decompress)
python3 design/logo/build_kit.py

# raster dari SVG
R=.agents/skills/logo-design/scripts/render_png.py
python3 $R design/logo/icons/favicon.svg --ico design/logo/icons/favicon.ico --ico-sizes 16 32 48
python3 $R design/logo/icons/favicon.svg -o design/logo/icons/favicon-16.png --size 16
python3 $R design/logo/icons/favicon.svg -o design/logo/icons/favicon-32.png --size 32
python3 $R design/logo/icons/icon-rounded.svg -o design/logo/icons/pwa-192.png --size 192
python3 $R design/logo/icons/icon-rounded.svg -o design/logo/icons/pwa-512.png --size 512
python3 $R design/logo/icons/icon-maskable.svg -o design/logo/icons/pwa-maskable-512.png --size 512
python3 $R design/logo/icons/icon-maskable.svg -o design/logo/icons/apple-touch-180.png --size 180
```

Font sumber: `marketing/public/fonts/fraunces-latin.woff2`.

## Catatan

- Fraunces dilisensikan SIL OFL 1.1; nama font tidak boleh dipakai sebagai nama
  produk. Glyph di sini sudah di-outline, jadi tidak ada berkas font yang ikut
  didistribusikan.
- Kebaruan merek tidak dijamin oleh berkas ini. Sebelum dipakai komersial,
  lakukan pencarian merek dagang dan reverse image search secara profesional.
