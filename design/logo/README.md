# NYX — Void Cross

NYX typographic identity. Wordmark "NYX" in Fraunces bold, with one hole
small right at the intersection of the letters X: **server sees zero, but the name remains
read in full.**

The hole is not an ornament. It is the only detail that can be worn, and only
may appear at intersection point X — if used elsewhere, the idea is lost.

## File

| File | Contents | Use for |
|---|---|---|
| `nyx-wordmark.svg` | "NYX" black, no holes | large text, print, document |
| `nyx-wordmark-void.svg` | "NYX" black + hole in X | **main wordmark** |
| `nyx-wordmark-void-reversed.svg` | white on dark version | dark header, advertising |
| `nyx-mark.svg` | black X glyph + hole (tight bbox) | symbols only |
| `nyx-mark-reversed.svg` | white version | above dark |
| `nyx-mark-small.svg` | glyph X **no hole** | ≤ 40 px, favicon, embroidery |
| `nyx-lockup-horizontal.svg` | X + NYX sejajar baseline | header web, kop surat |
| `nyx-lockup-stacked.svg` | X above NYX | square icon, cover |
| `icons/favicon.svg` | 32×32, dark tile, X without holes | `favicon.ico` / browser tab |
| `icons/icon-rounded.svg` | 512×512, tile radius 22%, X + hole | PWA `any` |
| `icons/icon-maskable.svg` | 512×512, no radius, ink ≤ 80% | PWA `maskable` |
| `icons/icon-rounded-reversed.svg` | transparent tile, black X | bright background |
| `icons/*.png`, `icons/favicon.ico` | ready-to-use raster | web, PWA, iOS |
| `build_kit.py` | generator of all the above SVGs | regeneration |

## Konstruksi

- Font: **Fraunces** (SIL OFL 1.1), variable instance `wght 800`, `opsz 40`,
`letter-spacing -0.02em`. All glyphs are **outlined** — nothing
  `<text>` as well as font dependencies in the final file.
- Wordmark scale: `upem 2000`, `cap-height 1400`, drawn on `font-size 200`
→ capital letter height **140 px**, ink width **422.22 px**.
- Hole: circle centered at the midpoint of glyph X's ink bbox (remeasured
  to the actual intersection center: the difference is only 0.18 × 1.45 px, so
  bbox is quite accurate).
  - wordmark and icon are both `r = 0,24 × lebar X` (≈ 34.4 px)
  - this number is not an aesthetic choice: component labeling on 600 px render
    shows that the breaking threshold for the four arms of X is at a ratio of 0.17 (0.16 still
    leaving three parts). 0.24 keeps the distance from that threshold altogether
    closes crosses symmetrically — remaining horizontal arm (37.3 px)
    almost the same as vertical (35.6 px), so voids are read as one
    shape, not small details that are responsible. Above 0.26 the arm shrinks
    so the short cut and serif of the terminal X loses its visual portion.

The hole is formed via `<mask>`, not a boolean, because of Fraunces' serif glyph
have overlapping contours at the intersection — `fill-rule="evenodd"` will
punch a hole in the connection.

## Minimum size

| Shape | Minimum | Below that |
|---|---|---|
| wordmark + hole | 120 px wide | use `nyx-wordmark.svg` (without hole) |
| mark | 40 px | pakai `nyx-mark-small.svg` |
| horizontal lockup | 160 px wide | just use mark |
| favicon | 16px | use `icons/favicon.ico` |

Below 40 px the hole shrinks and the four arms of the X merge back into the letter
solid — that's correct degradation (the letters remain intact, the details are lost),
and because of that the small version uses `nyx-mark-small.svg` which is indeed solid.

## Clear space

Minimum white space around logo = **0.4 × capital letter height**
(≈ 56 px at wordmark scale 140). There are no other elements within that area.

## Warna

| Role | Value | Notes |
|---|---|---|
| Main ink | `#000000` | pure black, one color |
| Reversed | `#ffffff` | above background ≤ 20% luminance |
| Icon tiles | `#0a0a0a` | almost black, not pure black (avoid hard edges) |
| Accents (optional) | `hsl(263 85% 48%)` | purple brand; only for accents, not wordmark content |

The logo should still work without color. The single color and greyscale versions are
the main form, not the exception.

## Don't

- Add a second hole, or move the hole out of the X intersection.
- Uses holes at sizes below 40 px (arms are fused, so use the solid version).
- Stretch, tilt, or give a shadow/glow to the wordmark.
- Replacing Fraunces with another font — the whole identity rests on
  contrast this serif against the sans-serif icons in the same category.
- Place wordmarks on top of photos or gradients without support.

## Regeneration

```bash
# SVG (needs fontTools + woff2_decompress)
python3 design/logo/build_kit.py

# rasters from SVG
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

## Notes

- Fraunces licensed to SIL OFL 1.1; the font name may not be used as a name
  product. The glyphs here have been outlined, so there are no font files involved
  distributed.
- Brand newness is not guaranteed by this file. Before commercial use,
  carry out trademark searches and reverse image searches professionally.
