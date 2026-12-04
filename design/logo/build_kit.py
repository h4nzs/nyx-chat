#!/usr/bin/env python3
"""Bangun kit logo NYX (wordmark Void Cross) dari font Fraunces.

Jalankan dari mana saja:
    python3 build_kit.py [--out DIR]

Butuh: fontTools, dan binary `woff2_decompress` (paket woff2).
Sumber font: marketing/public/fonts/fraunces-latin.woff2 di repo ini.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

HERE = Path(__file__).resolve().parent
REPO = Path(os.environ.get("NYX_REPO") or HERE.parent.parent)
FONT_WOFF2 = REPO / "marketing" / "public" / "fonts" / "fraunces-latin.woff2"

TEXT = "NYX"
FS = 200.0          # font-size pada kanvas SVG
LS_EM = -0.02       # letter-spacing
INK_HEX = "#000000"
TILE = "#0a0a0a"
WHITE = "#ffffff"

# Rasio lubang terhadap lebar X. Ambang putus keempat lengan X ada di 0.17
# (diuji lewat pelabelan komponen pada render 600 px — 0.16 masih menyisakan
# 3 bagian). 0.24 dipakai supaya lubang menutup persilangan secara tegas:
# sisa lengan horizontal (37.3) hampir sama dengan vertikal (35.6), jadi
# void-nya terbaca simetris. Di atas 0.26 lengan menyusut jadi potongan
# pendek dan serif terminal X kehilangan porsi visualnya.
HOLE_WORDMARK = 0.24
HOLE_ICON = 0.24


def load_font(tmp: Path) -> tuple[TTFont, float]:
    src = tmp / "fraunces.woff2"
    shutil.copyfile(FONT_WOFF2, src)
    subprocess.run(["woff2_decompress", src.name], cwd=tmp, check=True)
    font = TTFont(tmp / "fraunces.ttf")
    inst = instantiateVariableFont(font, {"wght": 800, "opsz": 40}, inplace=False)
    return inst, inst["head"].unitsPerEm


def glyph_path(font: TTFont, ch: str) -> tuple[str, tuple[float, float, float, float], float]:
    """Kembalikan (path d, bbox tinta dalam unit font, advance) untuk satu glyph."""
    gs = font.getGlyphSet()
    name = font.getBestCmap()[ord(ch)]
    glyph = gs[name]
    pen = SVGPathPen(gs)
    glyph.draw(pen)
    bp = BoundsPen(gs)
    glyph.draw(bp)
    if bp.bounds is None:
        raise SystemExit(f"glyph {ch!r} tidak punya tinta")
    return pen.getCommands(), bp.bounds, glyph.width


class Composer:
    """Susun teks jadi path gabungan pada ruang SVG (y ke bawah)."""

    def __init__(self, font: TTFont, upem: float):
        self.font = font
        self.upem = upem
        self.scale = FS / upem
        self.ls = LS_EM * upem

    def text(self, text: str) -> tuple[str, float, float, float]:
        """Kembalikan (isi <g>, lebar ink, xmin, -ymax) untuk string penuh."""
        gs = self.font.getGlyphSet()
        cmap = self.font.getBestCmap()
        parts: list[str] = []
        x = 0.0
        xmin = float("inf")
        xmax = float("-inf")
        ymin = float("inf")
        ymax = float("-inf")
        for ch in text:
            glyph = gs[cmap[ord(ch)]]
            pen = SVGPathPen(gs)
            glyph.draw(pen)
            bp = BoundsPen(gs)
            glyph.draw(bp)
            if bp.bounds:
                xmin = min(xmin, bp.bounds[0] + x)
                xmax = max(xmax, bp.bounds[2] + x)
                ymin = min(ymin, bp.bounds[1])
                ymax = max(ymax, bp.bounds[3])
            parts.append(f'<path transform="translate({x:.2f} 0)" d="{pen.getCommands()}"/>')
            x += glyph.width + self.ls
        body = "".join(parts)
        return body, xmax - xmin, xmin, ymax

    def emit(self, text: str, fill: str, hole: float | None = None) -> tuple[str, float, float]:
        """SVG wordmark; `hole` = rasio lubang terhadap lebar teks (None = tanpa lubang)."""
        body, width, xmin, ymax = self.text(text)
        s = self.scale
        ink_w = width * s
        ink_h = ymax * s
        # transform: geser agar xmin -> 0, baseline (y=0 font) -> ink_h
        tx = -xmin * s
        ty = ink_h
        inner = f'<g transform="translate({tx:.2f} {ty:.2f}) scale({s:.8f} -{s:.8f})" fill="{fill}">{body}</g>'
        if hole is None:
            return (
                f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {ink_w:.2f} {ink_h:.2f}" '
                f'width="{ink_w:.2f}" height="{ink_h:.2f}" role="img" aria-label="{text}">'
                f"<title>{text}</title>{inner}</svg>",
                ink_w,
                ink_h,
            )
        # lubang di titik temu huruf terakhir (X)
        _, _, hx_font = 0, 0, 0
        gs = self.font.getGlyphSet()
        cmap = self.font.getBestCmap()
        glyph = gs[cmap[ord(text[-1])]]
        bp = BoundsPen(gs)
        glyph.draw(bp)
        # posisi X pada ruang font
        xoff = 0.0
        for ch in text[:-1]:
            xoff += gs[cmap[ord(ch)]].width + self.ls
        cx = (bp.bounds[0] + bp.bounds[2]) / 2 + xoff
        cy = (bp.bounds[1] + bp.bounds[3]) / 2
        cx_s = cx * s + tx
        cy_s = ty - cy * s
        # rasio diukur terhadap lebar glyph X, bukan lebar seluruh kata
        r = hole * (bp.bounds[2] - bp.bounds[0]) * s
        mask_id = "h"
        svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {ink_w:.2f} {ink_h:.2f}" '
            f'width="{ink_w:.2f}" height="{ink_h:.2f}" role="img" aria-label="{text}">'
            f"<title>{text}</title>"
            f'<defs><mask id="{mask_id}" maskUnits="userSpaceOnUse" x="-2" y="-2" '
            f'width="{ink_w + 4:.2f}" height="{ink_h + 4:.2f}">'
            f'<rect x="-2" y="-2" width="{ink_w + 4:.2f}" height="{ink_h + 4:.2f}" fill="#fff"/>'
            f'<circle cx="{cx_s:.2f}" cy="{cy_s:.2f}" r="{r:.2f}" fill="#000"/>'
            f"</mask></defs>"
            f'<g mask="url(#{mask_id})">{inner}</g></svg>'
        )
        return svg, ink_w, ink_h


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def icon_svg(size: int, radius_ratio: float, pad: float, hole_ratio: float | None,
             bg: str | None = TILE, fg: str = WHITE, label: str = "NYX",
             mark_svg: str = "", mark_w: float = 0, mark_h: float = 0) -> str:
    """Tile + mark. `mark_svg` = isi <g> mark (sudah di ruang 0..mark_w/h)."""
    inner_w = size * (1 - 2 * pad)
    k = inner_w / mark_w
    tx = (size - mark_w * k) / 2
    ty = (size - mark_h * k) / 2
    rx = size * radius_ratio
    hole = ""
    if hole_ratio is not None:
        # mask dipasang pada pembungkus TANPA transform; koordinat dalam ruang kanvas
        hole = (
            f'<defs><mask id="h" maskUnits="userSpaceOnUse" x="0" y="0" width="{size}" height="{size}">'
            f'<rect width="{size}" height="{size}" fill="#fff"/>'
            f'<circle cx="{size / 2:.2f}" cy="{size / 2:.2f}" r="{hole_ratio * mark_w * k:.2f}" fill="#000"/>'
            f"</mask></defs>"
        )
        mask_wrap = ' mask="url(#h)"'
    else:
        mask_wrap = ""
    body = mark_svg.replace("__FG__", fg)
    rect = (
        f'<rect width="{size}" height="{size}" rx="{rx:.2f}" fill="{bg}"/>' if bg else ""
    )
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" '
        f'width="{size}" height="{size}" role="img" aria-label="{label}">'
        f"<title>{label}</title>{hole}{rect}"
        f'<g{mask_wrap}><g transform="translate({tx:.2f} {ty:.2f}) scale({k:.6f})">{body}</g></g>'
        f"</svg>"
    )


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(HERE / "kit"))
    args = ap.parse_args()
    out = Path(args.out)

    with tempfile.TemporaryDirectory(prefix="nyx-font-") as td:
        font, upem = load_font(Path(td))
        comp = Composer(font, upem)

        # --- wordmark -------------------------------------------------------
        wm, wm_w, wm_h = comp.emit(TEXT, INK_HEX, hole=None)
        wm_hole, _, _ = comp.emit(TEXT, INK_HEX, hole=HOLE_WORDMARK)
        wm_rev, _, _ = comp.emit(TEXT, WHITE, hole=HOLE_WORDMARK)
        write(out / "nyx-wordmark.svg", wm)
        write(out / "nyx-wordmark-void.svg", wm_hole)
        write(out / "nyx-wordmark-void-reversed.svg", wm_rev)

        # --- mark (X sendirian) ---------------------------------------------
        gs = font.getGlyphSet()
        cmap = font.getBestCmap()
        glyph = gs[cmap[ord("X")]]
        pen = SVGPathPen(gs)
        glyph.draw(pen)
        bp = BoundsPen(gs)
        glyph.draw(bp)
        bx0, by0, bx1, by1 = bp.bounds
        s = comp.scale
        mark_w = (bx1 - bx0) * s
        mark_h = (by1 - by0) * s
        mark_path = f'<path transform="translate({-bx0 * s:.2f} {by1 * s:.2f}) scale({s:.8f} -{s:.8f})" d="{pen.getCommands()}" fill="__FG__"/>'
        cx = mark_w / 2
        cy = mark_h / 2
        r_mark = HOLE_ICON * mark_w
        for suffix, fill in (("", INK_HEX), ("-reversed", WHITE)):
            svg = (
                f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {mark_w:.2f} {mark_h:.2f}" '
                f'width="{mark_w:.2f}" height="{mark_h:.2f}" role="img" aria-label="NYX">'
                f"<title>NYX</title>"
                f'<defs><mask id="h" maskUnits="userSpaceOnUse" x="0" y="0" '
                f'width="{mark_w:.2f}" height="{mark_h:.2f}">'
                f'<rect width="{mark_w:.2f}" height="{mark_h:.2f}" fill="#fff"/>'
                f'<circle cx="{cx:.2f}" cy="{cy:.2f}" r="{r_mark:.2f}" fill="#000"/>'
                f"</mask></defs>"
                f'<g mask="url(#h)">{mark_path.replace("__FG__", fill)}</g></svg>'
            )
            write(out / f"nyx-mark{suffix}.svg", svg)
        # versi kecil: tanpa lubang (lubang tidak akan bertahan di <=20 px)
        write(
            out / "nyx-mark-small.svg",
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {mark_w:.2f} {mark_h:.2f}" '
            f'width="{mark_w:.2f}" height="{mark_h:.2f}" role="img" aria-label="NYX">'
            f"<title>NYX</title>{mark_path.replace('__FG__', INK_HEX)}</svg>",
        )

        # --- lockups --------------------------------------------------------
        GAP = 40.0
        lock_w = mark_w + GAP + wm_w
        body_mark = mark_path.replace("__FG__", INK_HEX)
        hole_mark = (
            f'<defs><mask id="h" maskUnits="userSpaceOnUse" x="0" y="0" width="{mark_w:.2f}" '
            f'height="{mark_h:.2f}"><rect width="{mark_w:.2f}" height="{mark_h:.2f}" fill="#fff"/>'
            f'<circle cx="{cx:.2f}" cy="{cy:.2f}" r="{r_mark:.2f}" fill="#000"/></mask></defs>'
        )
        wm_inner = wm.split("<title>NYX</title>", 1)[1].rsplit("</svg>", 1)[0]
        lock_h = (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {lock_w:.2f} {wm_h:.2f}" '
            f'width="{lock_w:.2f}" height="{wm_h:.2f}" role="img" aria-label="NYX">'
            f"<title>NYX</title>{hole_mark}"
            f'<g transform="translate({(wm_h - mark_h) / 2:.2f} 0)" mask="url(#h)">{body_mark}</g>'
            f'<g transform="translate({mark_w + GAP:.2f} 0)">{wm_inner}</g></svg>'
        )
        write(out / "nyx-lockup-horizontal.svg", lock_h)

        stack_w = wm_w
        stack_h = mark_h + 44 + wm_h
        stack = (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {stack_w:.2f} {stack_h:.2f}" '
            f'width="{stack_w:.2f}" height="{stack_h:.2f}" role="img" aria-label="NYX">'
            f"<title>NYX</title>{hole_mark}"
            f'<g transform="translate({(stack_w - mark_w) / 2:.2f} 0)" mask="url(#h)">{body_mark}</g>'
            f'<g transform="translate(0 {mark_h + 44:.2f})">{wm_inner}</g></svg>'
        )
        write(out / "nyx-lockup-stacked.svg", stack)

        # --- ikon -----------------------------------------------------------
        write(out / "icons" / "favicon.svg",
              icon_svg(32, 0.22, 0.06, None, mark_svg=mark_path, mark_w=mark_w, mark_h=mark_h))
        write(out / "icons" / "icon-rounded.svg",
              icon_svg(512, 0.22, 0.17, HOLE_ICON, mark_svg=mark_path, mark_w=mark_w, mark_h=mark_h))
        write(out / "icons" / "icon-maskable.svg",
              icon_svg(512, 0.0, 0.22, HOLE_ICON, mark_svg=mark_path, mark_w=mark_w, mark_h=mark_h))
        write(out / "icons" / "icon-rounded-reversed.svg",
              icon_svg(512, 0.22, 0.17, HOLE_ICON, bg=None, fg=INK_HEX,
                       mark_svg=mark_path, mark_w=mark_w, mark_h=mark_h))

        print(f"mark  : {mark_w:.2f} x {mark_h:.2f}")
        print(f"word  : {wm_w:.2f} x {wm_h:.2f}")
        print(f"lockup: {lock_w:.2f} x {wm_h:.2f} / stacked {stack_w:.2f} x {stack_h:.2f}")
        print(f"tulis : {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
