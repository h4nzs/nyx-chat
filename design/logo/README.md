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
| `nyx-mark-small.svg` | glyph X **tanpa lubang** | ≤ 40 px, favicon, bordir |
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
- Lubang: lingkaran berpusat di titik tengah bbox tinta glyph X (diukur ulang
  terhadap pusat persilangan sebenarnya: selisih hanya 0,18 × 1,45 px, jadi
  bbox sudah cukup akurat).
  - wordmark dan ikon sama-sama `r = 0,24 × lebar X` (≈ 34,4 px)
  - angka ini bukan pilihan estetis: pelabelan komponen pada render 600 px
    menunjukkan ambang putus keempat lengan X ada di rasio 0,17 (0,16 masih
    menyisakan tiga bagian). 0,24 menjaga jarak dari ambang itu sekaligus
    menutup persilangan secara simetris — sisa lengan horizontal (37,3 px)
    hampir sama dengan vertikal (35,6 px), jadi void terbaca sebagai satu
    bentuk, bukan detail kecil yang tanggung. Di atas 0,26 lengan menyusut
    jadi potongan pendek dan serif terminal X kehilangan porsi visualnya.

Lubang dibentuk lewat `<mask>`, bukan boolean, karena glyph serif Fraunces
punya kontur yang saling menumpuk di persilangan — `fill-rule="evenodd"` akan
melubangi sambungan itu.

## Ukuran minimum

| Bentuk | Minimum | Di bawah itu |
|---|---|---|
| wordmark + lubang | 120 px lebar | pakai `nyx-wordmark.svg` (tanpa lubang) |
| mark | 40 px | pakai `nyx-mark-small.svg` |
| lockup horizontal | 160 px lebar | pakai mark saja |
| favicon | 16 px | gunakan `icons/favicon.ico` |

Di bawah 40 px lubang menyusut dan keempat lengan X menyatu kembali jadi huruf
padat — itu degradasi yang benar (hurufnya tetap utuh, detailnya yang hilang),
dan karena itu versi kecil memakai `nyx-mark-small.svg` yang memang solid.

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
- Memakai lubang pada ukuran di bawah 40 px (lengan menyatu, jadi pakai versi solid).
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
