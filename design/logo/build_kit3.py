#!/usr/bin/env python3
"""Kit NYX final: wordmark di-outline (tanpa <text>/<style>), slot mark dibakar
(tanpa <mask>), lockup, dan ikon. Semua geometri dihitung, bukan ditebak."""
import math, os, re, shutil, subprocess, sys, tempfile
from PIL import Image
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.pens.svgPathPen import SVGPathPen

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
WORK = tempfile.mkdtemp(prefix="nyx-logo-")
KIT = os.path.dirname(os.path.abspath(__file__))
RENDER = f"{ROOT}/.agents/skills/logo-design/scripts/render_png.py"
os.makedirs(f"{KIT}/icons", exist_ok=True)

WEIGHT, OPSZ, LS_EM, FS = 800, 40, -0.02, 200
WORD = "NYX"

# --- 1. woff2 -> ttf, instansiasi wght/opsz --------------------------------
src = f"{ROOT}/marketing/public/fonts/fraunces-latin.woff2"
shutil.copyfile(src, f"{WORK}/fraunces.woff2")
subprocess.run(["woff2_decompress", "fraunces.woff2"], cwd=WORK, check=True)
ttf = f"{WORK}/fraunces.ttf"
font = TTFont(ttf)
axes = {a.axisTag: (a.minValue, a.defaultValue, a.maxValue) for a in font["fvar"].axes}
print("axes", axes)
loc = {"wght": WEIGHT}
if "opsz" in axes:
    loc["opsz"] = OPSZ
inst = instantiateVariableFont(font, loc, inplace=False, updateFontNames=False)
upem = inst["head"].unitsPerEm
gs = inst.getGlyphSet()
cmap = inst.getBestCmap()
hmtx = inst["hmtx"]

# --- 2. susun path wordmark (font units, y-up) ------------------------------
pen_paths, x = [], 0
track = LS_EM * upem
for i, ch in enumerate(WORD):
    gname = cmap[ord(ch)]
    pen = SVGPathPen(gs)
    gs[gname].draw(pen)
    d = pen.getCommands()
    pen_paths.append((x, d))
    x += hmtx[gname][0] + (track if i < len(WORD) - 1 else 0)
word_d = " ".join(
    f'<path transform="translate({px:.2f} 0)" d="{d}"/>' for px, d in pen_paths)
print("advance total", x, "upem", upem)

S = FS / upem   # skala font -> unit SVG


def wordmark_group(fill):
    """Teks y-up: baseline di y=0, jadi flip dengan scale(s,-s)."""
    return (f'<g fill="{fill}" transform="scale({S:.8f} {-S:.8f})">{word_d}</g>')


def render_svg(svg_text, out, w, h):
    p = f"{WORK}/_tmp.svg"
    open(p, "w").write(svg_text)
    open(f"{WORK}/_tmp.html", "w").write(
        '<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff}'
        f"svg{{display:block}}</style>{svg_text}")
    subprocess.run([sys.executable, RENDER, f"{WORK}/_tmp.html", "-o", out,
                    "--width", str(w), "--height", str(h)], check=True, capture_output=True)
    return Image.open(out).convert("L").point(lambda v: 255 if v < 128 else 0).getbbox()


# --- 3. ukur ink wordmark --------------------------------------------------
CANVAS = (1200, 500)
probe = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {CANVAS[0]} {CANVAS[1]}" '
         f'width="{CANVAS[0]}" height="{CANVAS[1]}">{wordmark_group("#000")}</svg>')
# baseline diletakkan di y=0 -> seluruh ink di atas kanvas; geser dulu
probe = probe.replace('transform="scale(', 'transform="translate(0 400) scale(')
bb = render_svg(probe, f"{WORK}/_probe.png", *CANVAS)
print("ink bbox", bb)
l, t, r, b = bb
WM_W, WM_H = r - l, b - t
DX, DY = -l, -t + 400      # supaya ink mulai (0,0): geser x, dan y sudah termasuk 400
DY = 400 - t               # translate(0 400) lalu geser -t
print(f"wordmark {WM_W}x{WM_H}")


def wordmark_svg(fill, w, h, dx, dy):
    body = (f'<g fill="{fill}" transform="translate({dx:.3f} {dy:.3f}) '
            f'scale({S:.8f} {-S:.8f})">{word_d}</g>')
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:.2f} {h:.2f}" '
            f'width="{w:.2f}" height="{h:.2f}" role="img" aria-label="NYX">\n'
            f"  <title>NYX</title>\n  {body}\n</svg>\n")


open(f"{KIT}/nyx-wordmark.svg", "w").write(wordmark_svg("#000", WM_W, WM_H, DX, DY))
open(f"{KIT}/nyx-wordmark-reversed.svg", "w").write(wordmark_svg("#fff", WM_W, WM_H, DX, DY))

# --- 4. mark dengan slot dibakar (boolean, tanpa mask / evenodd) -----------
# Subpath stadium dengan evenodd menghasilkan sliver (busur kedua melengkung ke
# dalam), jadi band dipotong betulan: dua poligon hasil klip Sutherland-Hodgman
# terhadap dua half-plane slot.
CX, CY, GAP = 150.4, 140.8, 18.0
# Potongan harus TEGAK LURUS band: u = arah band (120,160), sehingga f(p) mengukur
# jarak sepanjang band dan |f| < GAP/2 memotong melintang. (Versi lama memakai
# -26.565°, yaitu 10,6° dari arah band → potongannya nyaris sejajar, menyisakan
# dua strip tipis di tepi band.)
ux, uy = 120 / 200.0, 160 / 200.0          # (0.6, 0.8)
rr = GAP / 2

BAND = [(84.0, 48.0), (124.0, 48.0), (204.0, 208.0), (164.0, 208.0)]


def _clip(poly, g):
    """Sutherland-Hodgman: pertahankan titik dengan g(p) >= 0."""
    out = []
    for i in range(len(poly)):
        p, q = poly[i], poly[(i + 1) % len(poly)]
        gp, gq = g(p), g(q)
        if gp >= 0:
            out.append(p)
        if (gp >= 0) != (gq >= 0):
            t = gp / (gp - gq)
            out.append((p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t))
    return out


def _f(p):
    return (p[0] - CX) * ux + (p[1] - CY) * uy


def _poly(points):
    d = f"M{points[0][0]:.2f} {points[0][1]:.2f}"
    d += "".join(f"L{x:.2f} {y:.2f}" for x, y in points[1:])
    return d + "Z"


CUT_A = _poly(_clip(BAND, lambda p: -rr - _f(p)))   # sisi bawah slot
CUT_B = _poly(_clip(BAND, lambda p: _f(p) - rr))    # sisi atas slot

STEMS = '<path d="M52 48H88V208H52Z"/><path d="M168 48H204V208H168Z"/>'
DIAG = f'<path d="{CUT_A}"/><path d="{CUT_B}"/>'
MX0, MY0, MARK_W, MARK_H = 52, 48, 152, 160


def mark_group(fill, slot=True, tx=0.0, ty=0.0, scale=1.0):
    diag = DIAG if slot else '<path d="M84 48H124L204 208H164Z"/>'
    return (f'<g fill="{fill}" transform="translate({tx:.3f} {ty:.3f}) scale({scale:.6f}) '
            f'translate({-MX0} {-MY0})">{STEMS}{diag}</g>')


def svg(w, h, body):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:.2f} {h:.2f}" '
            f'width="{w:.2f}" height="{h:.2f}" role="img" aria-label="NYX">\n'
            f"  <title>NYX</title>\n  {body}\n</svg>\n")


open(f"{KIT}/nyx-mark.svg", "w").write(svg(MARK_W, MARK_H, mark_group("#000")))
open(f"{KIT}/nyx-mark-reversed.svg", "w").write(svg(MARK_W, MARK_H, mark_group("#fff")))
open(f"{KIT}/nyx-mark-small.svg", "w").write(svg(MARK_W, MARK_H, mark_group("#000", slot=False)))

# --- 5. lockup -------------------------------------------------------------
# Datar (tanpa nested <svg>): translate -> scale -> transform wordmark, supaya
# bbox-nya bisa diaudit dan aman di renderer yang tidak suka nested <svg>.
CAP = 88.0
WMW, WMH = WM_W * CAP / WM_H, CAP
K = CAP / WM_H


def mark_placed(fill, x, y):
    return mark_group(fill, tx=x, ty=y)


def wm_placed(fill, x, y):
    """Ink wordmark (0,0 = kiri-atas ink) diletakkan di (x,y)."""
    return (f'<g fill="{fill}" transform="translate({x:.2f} {y:.2f}) scale({K:.6f}) '
            f'translate({DX:.3f} {DY:.3f}) scale({S:.8f} {-S:.8f})">{word_d}</g>')


GAP_H = 30.0
LW = MARK_W + GAP_H + WMW
body = mark_placed("#000", 0, 0) + wm_placed("#000", MARK_W + GAP_H, MARK_H - CAP)
open(f"{KIT}/nyx-lockup-horizontal.svg", "w").write(svg(LW, MARK_H, body))

GAP_V = 44.0
SW = max(MARK_W, WMW)
SH = MARK_H + GAP_V + CAP
body = (mark_placed("#000", (SW - MARK_W) / 2, 0)
        + wm_placed("#000", (SW - WMW) / 2, MARK_H + GAP_V))
open(f"{KIT}/nyx-lockup-stacked.svg", "w").write(svg(SW, SH, body))

# --- 6. ikon ---------------------------------------------------------------
def icon(size, pad, slot=True, bg="#0a0a0a", fg="#fff", radius=0.22):
    inner = size * (1 - 2 * pad)
    sc = inner / MARK_H
    tx, ty = (size - MARK_W * sc) / 2, (size - inner) / 2
    rx = size * radius
    clip = (f'<clipPath id="r"><rect width="{size}" height="{size}" rx="{rx:.2f}"/></clipPath>'
            if rx > 0 else "")
    clip_attr = ' clip-path="url(#r)"' if rx > 0 else ""
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" '
            f'width="{size}" height="{size}" role="img" aria-label="NYX">\n  <title>NYX</title>\n'
            f"  <defs>{clip}</defs>\n"
            f'  <g{clip_attr}><rect width="{size}" height="{size}" fill="{bg}"/>'
            f'{mark_group(fg, slot=slot, tx=tx, ty=ty, scale=sc)}</g>\n</svg>\n')


open(f"{KIT}/icons/favicon.svg", "w").write(icon(32, 0.06, slot=False))
open(f"{KIT}/icons/icon-rounded.svg", "w").write(icon(512, 0.17))
open(f"{KIT}/icons/icon-maskable.svg", "w").write(icon(512, 0.22, radius=0.0))
print("wordmark", WM_W, WM_H, "lockup", LW, MARK_H, SW, SH)
