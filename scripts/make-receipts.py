#!/usr/bin/env python3
"""Generate the made-up receipts in datasets/starter.

Every image and its expected.json come from the same RECEIPTS entry, so the
answer key cannot drift from what is printed. Output is deterministic: the same
Pillow version and the same fonts give byte-identical files.

Usage: python3 scripts/make-receipts.py [--out DIR] [--only TASK_ID ...]
Needs Python 3.10+ and Pillow. No other packages, no network.
"""

import argparse
import io
import json
import math
import random
import sys
from pathlib import Path

try:
    from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont
except ImportError:
    sys.exit('make-receipts: Pillow is required (python3 -m pip install Pillow).')

MAX_EDGE = 2048
MAX_BYTES = 400_000
JPEG_QUALITY = 90

# --------------------------------------------------------------------- fonts

FONT_DIRS = [
    '/usr/share/fonts/truetype/liberation', '/usr/share/fonts/truetype/dejavu',
    '/usr/share/fonts/truetype/freefont', '/usr/share/fonts/truetype/crosextra',
    '/usr/share/fonts/liberation-mono', '/usr/share/fonts/liberation-sans',
    '/usr/share/fonts/dejavu-sans-mono-fonts', '/usr/share/fonts/dejavu-sans-fonts',
    '/usr/share/fonts/TTF', '/usr/share/fonts/liberation', '/usr/share/fonts/gnu-free',
    '/Library/Fonts', '/System/Library/Fonts', '/System/Library/Fonts/Supplemental',
    'C:/Windows/Fonts',
]
# First hit wins. The committed images were made with the first name of each role.
FONT_FILES = {
    'mono': ['LiberationMono-Regular.ttf', 'DejaVuSansMono.ttf', 'Courier New.ttf', 'cour.ttf'],
    'mono-bold': ['LiberationMono-Bold.ttf', 'DejaVuSansMono-Bold.ttf', 'Courier New Bold.ttf', 'courbd.ttf'],
    'dejavu': ['DejaVuSansMono.ttf', 'LiberationMono-Regular.ttf', 'Courier New.ttf', 'cour.ttf'],
    'dejavu-bold': ['DejaVuSansMono-Bold.ttf', 'LiberationMono-Bold.ttf', 'Courier New Bold.ttf', 'courbd.ttf'],
    'typewriter': ['FreeMonoBold.ttf', 'LiberationMono-Bold.ttf', 'DejaVuSansMono-Bold.ttf', 'Courier New Bold.ttf', 'courbd.ttf'],
    'sans': ['LiberationSans-Regular.ttf', 'DejaVuSans.ttf', 'Arial.ttf', 'arial.ttf'],
    'sans-bold': ['LiberationSans-Bold.ttf', 'DejaVuSans-Bold.ttf', 'Arial Bold.ttf', 'arialbd.ttf'],
    'humanist': ['Carlito-Regular.ttf', 'LiberationSans-Regular.ttf', 'DejaVuSans.ttf', 'Arial.ttf', 'arial.ttf'],
    'humanist-bold': ['Carlito-Bold.ttf', 'LiberationSans-Bold.ttf', 'DejaVuSans-Bold.ttf', 'Arial Bold.ttf', 'arialbd.ttf'],
    'serif-bold': ['LiberationSerif-Bold.ttf', 'DejaVuSerif-Bold.ttf', 'Times New Roman Bold.ttf', 'timesbd.ttf'],
    'serif-italic': ['LiberationSerif-Italic.ttf', 'LiberationSerif-Regular.ttf', 'DejaVuSerif.ttf', 'Times New Roman Italic.ttf', 'timesi.ttf'],
}
_fonts = {}


def font(role, size):
    if (role, size) not in _fonts:
        for name in FONT_FILES[role]:
            path = next((Path(d) / name for d in FONT_DIRS if (Path(d) / name).is_file()), None)
            if path:
                # BASIC layout keeps glyph positions independent of an installed libraqm.
                _fonts[role, size] = ImageFont.truetype(str(path), size, layout_engine=ImageFont.Layout.BASIC)
                break
        else:
            sys.exit(f'make-receipts: no font found for "{role}". Install one of '
                     f'{", ".join(FONT_FILES[role])} (Debian: fonts-liberation, fonts-dejavu-core) '
                     f'or add its folder to FONT_DIRS.')
    return _fonts[role, size]


# --------------------------------------------------------------------- money

def usd(cents):
    return f'{"-" if cents < 0 else ""}{abs(cents) // 100:,}.{abs(cents) % 100:02d}'


def eur(cents):
    return f'{cents // 100},{cents % 100:02d}'


def pct(cents, percent):
    """Percentage of an amount in cents, rounded half up."""
    return int(math.floor(cents * percent / 100 + 0.5))


def included_vat(gross, percent):
    return int(math.floor(gross * percent / (100 + percent) + 0.5))


# --------------------------------------------------------------------- paper

class Paper:
    """A strip of receipt paper with a print cursor. Refuses to print outside the
    margins or over another column, so no answer can be hidden by the layout."""

    def __init__(self, width, margin, body, size, ink=(28, 28, 32), color=(253, 253, 251), leading=1.32):
        self.w, self.m, self.ink, self.leading = width, margin, ink, leading
        self.body, self.size = body, size
        self.y = margin
        self.img = Image.new('RGB', (width, 5000), color)
        self.d = ImageDraw.Draw(self.img)

    def _font(self, role, size):
        return font(role or self.body, size or self.size)

    def line(self, cells, role=None, size=None, ink=None, lead=None):
        """cells: [(x, anchor 'l'|'m'|'r', text)]. Returns the top y of the line."""
        f = self._font(role, size)
        spans = []
        for x, anchor, text in cells:
            width = f.getlength(text)
            left = {'l': x, 'm': x - width / 2, 'r': x - width}[anchor]
            spans.append((left, left + width, text))
        spans.sort()
        if spans[0][0] < self.m - 1 or spans[-1][1] > self.w - self.m + 1:
            sys.exit(f'make-receipts: text runs off the paper: {[s[2] for s in spans]}')
        for a, b in zip(spans, spans[1:]):
            if b[0] - a[1] < f.size * 0.45:
                sys.exit(f'make-receipts: columns touch: {a[2]!r} / {b[2]!r}')
        for left, _, text in spans:
            self.d.text((round(left), self.y), text, font=f, fill=ink or self.ink)
        top = self.y
        self.y += round(f.size * (lead or self.leading))
        return top

    def center(self, text, role=None, size=None, **kw):
        return self.line([(self.w / 2, 'm', text)], role, size, **kw)

    def left(self, text, role=None, size=None, indent=0, **kw):
        return self.line([(self.m + indent, 'l', text)], role, size, **kw)

    def pair(self, a, b, role=None, size=None, indent=0, **kw):
        return self.line([(self.m + indent, 'l', a), (self.w - self.m, 'r', b)], role, size, **kw)

    def gap(self, px):
        self.y += px

    def rule(self, style='solid', thick=2):
        y, x0, x1 = self.y + 8, self.m, self.w - self.m
        if style == 'double':
            self.d.line([(x0, y), (x1, y)], fill=self.ink, width=thick)
            self.d.line([(x0, y + 7), (x1, y + 7)], fill=self.ink, width=thick)
        elif style == 'dash':
            for x in range(x0, x1 - 8, 22):
                self.d.line([(x, y), (x + 12, y)], fill=self.ink, width=thick)
        else:
            self.d.line([(x0, y), (x1, y)], fill=self.ink, width=thick)
        self.y += 26

    def blank_line(self, label, x0, role=None, size=None):
        """A label followed by an empty fill-in line. Returns the baseline y."""
        f = self._font(role, size)
        top = self.left(label, role, size)
        base = top + round(f.size * 1.02)
        self.d.line([(x0, base), (self.w - self.m, base)], fill=self.ink, width=2)
        return base

    def barcode(self, rng, height=80):
        x, x1 = self.m + 120, self.w - self.m - 120
        while x < x1:
            bar = rng.choice([3, 3, 5, 8])
            self.d.rectangle([x, self.y, min(x + bar, x1), self.y + height], fill=self.ink)
            x += bar + rng.choice([4, 4, 6, 9])
        self.y += height + 14

    def finish(self, stretch=1.0, soften=0.4):
        img = self.img.crop((0, 0, self.w, self.y + self.m))
        if stretch != 1.0:
            img = img.resize((img.width, round(img.height * stretch)), Image.Resampling.BICUBIC)
        return img.filter(ImageFilter.GaussianBlur(soften)) if soften else img


# --------------------------------------------------------------- handwriting

# Pen strokes in a box 1 high (y down); each stroke is a smooth curve through its points.
STROKES = {
    '0': (.58, [[(.34, .02), (.10, .22), (.03, .58), (.18, .95), (.40, .93), (.56, .55), (.50, .15), (.32, .01), (.24, .06)]]),
    '1': (.30, [[(.17, .00), (.15, .35), (.13, .70), (.10, 1.0)]]),
    '2': (.62, [[(.06, .24), (.16, .05), (.38, .01), (.52, .17), (.44, .45), (.22, .74), (.02, .98)], [(.02, .98), (.30, .95), (.62, .97)]]),
    '3': (.56, [[(.06, .10), (.26, .00), (.47, .11), (.42, .34), (.20, .45)], [(.20, .45), (.44, .52), (.53, .74), (.36, .97), (.14, .99), (.00, .87)]]),
    '4': (.62, [[(.20, .02), (.12, .32), (.02, .62)], [(.02, .62), (.30, .60), (.62, .57)], [(.46, .22), (.43, .60), (.38, 1.02)]]),
    '5': (.56, [[(.12, .03), (.09, .22), (.06, .43)], [(.06, .43), (.28, .36), (.50, .52), (.49, .80), (.28, .99), (.02, .90)], [(.12, .03), (.32, .03), (.56, .00)]]),
    '6': (.56, [[(.42, .00), (.18, .22), (.04, .60), (.12, .93), (.35, .99), (.51, .78), (.40, .55), (.18, .58), (.06, .76)]]),
    '7': (.58, [[(.02, .06), (.28, .06), (.56, .02)], [(.56, .02), (.38, .42), (.22, 1.0)]]),
    '8': (.54, [[(.47, .13), (.28, .00), (.10, .14), (.18, .38), (.42, .58), (.49, .82), (.28, 1.0), (.06, .84), (.14, .60), (.38, .38), (.47, .13)]]),
    '9': (.54, [[(.48, .22), (.28, .02), (.07, .18), (.10, .43), (.32, .47), (.48, .22)], [(.48, .22), (.46, .60), (.38, 1.02)]]),
    '.': (.24, [[(.08, .95), (.12, .97), (.10, 1.0)]]),
}


def curve(points, steps=16):
    """Catmull-Rom spline through the points."""
    pts = [points[0], *points, points[-1]]
    out = []
    for p0, p1, p2, p3 in zip(pts, pts[1:], pts[2:], pts[3:]):
        for i in range(steps):
            t = i / steps
            out.append(tuple(
                0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t ** 3)
                for a, b, c, d in zip(p0, p1, p2, p3)))
    return out + [points[-1]]


def pen(img, paths, ink, width, rng):
    """Draw pixel paths with a slightly uneven ballpoint line, antialiased."""
    s = 3
    layer = Image.new('L', (img.width * s, img.height * s), 0)
    d = ImageDraw.Draw(layer)
    for path in paths:
        phase = rng.uniform(0, 6)
        for i, ((x0, y0), (x1, y1)) in enumerate(zip(path, path[1:])):
            r = width * s / 2 * (1 + 0.16 * math.sin(phase + i / 9))
            n = max(1, int(math.hypot(x1 - x0, y1 - y0) * s / 2))
            for k in range(n + 1):
                x, y = (x0 + (x1 - x0) * k / n) * s, (y0 + (y1 - y0) * k / n) * s
                d.ellipse([x - r, y - r, x + r, y + r], fill=235)
    mask = layer.resize(img.size, Image.Resampling.LANCZOS)
    img.paste(Image.new('RGB', img.size, ink), (0, 0), mask)


def write_digits(text, x, baseline, height, rng, slant=0.16):
    paths = []
    for ch in text:
        width, strokes = STROKES[ch]
        h = height * rng.uniform(.95, 1.05)
        dy = rng.uniform(-.03, .03) * height
        for stroke in strokes:
            pts = [(px + (0 if ch == '.' else rng.uniform(-.012, .012)), py) for px, py in stroke]
            paths.append([(x + (px + slant * (1 - py)) * h, baseline + dy - (1 - py) * h) for px, py in curve(pts)])
        x += (width + .13) * height
    return paths


def signature(x, baseline, width, height, rng):
    pts, n = [], 15
    for i in range(n):
        t = i / (n - 1)
        amp = height * (1.0 if i in (1, 8) else rng.uniform(.18, .45))
        pts.append((x + width * t + (-12 if i % 2 else 12), baseline - (amp if i % 2 else rng.uniform(-.10, .05) * height)))
    return [curve(pts), curve([(x + width * .1, baseline + 14), (x + width * .6, baseline + 4), (x + width * 1.05, baseline + 10)])]


# ------------------------------------------------------------- photo effects

def noise(size, rng, amount, blur=0.9):
    """Grey grain centred on 128. Image.effect_noise cannot be seeded, so build it."""
    grain = Image.frombytes('L', size, rng.randbytes(size[0] * size[1])).filter(ImageFilter.GaussianBlur(blur))
    return grain.point([max(0, min(255, round(128 + (v - 128) * amount))) for v in range(256)])


def add_grain(img, rng, amount, blur=0.9):
    g = noise(img.size, rng, amount, blur)
    return ImageChops.add(img, Image.merge('RGB', (g, g, g)), scale=1, offset=-128)


def shade_map(size, fn, step=5):
    """Multiply map from fn(u, v) -> brightness 0..1, computed coarse and scaled up."""
    w, h = max(2, size[0] // step), max(2, size[1] // step)
    data = bytes(max(0, min(255, round(255 * fn(x / (w - 1), y / (h - 1))))) for y in range(h) for x in range(w))
    return Image.frombytes('L', (w, h), data).resize(size, Image.Resampling.BICUBIC)


def multiply(img, grey):
    return ImageChops.multiply(img, Image.merge('RGB', (grey, grey, grey)))


def warp(img, dx, dy, cells=24, fill=(0, 0, 0)):
    """Push pixels by dx(u, v), dy(u, v)."""
    w, h = img.size
    mesh = []
    for j in range(cells):
        for i in range(cells):
            box = (w * i // cells, h * j // cells, w * (i + 1) // cells, h * (j + 1) // cells)
            quad = []
            for x, y in ((box[0], box[1]), (box[0], box[3]), (box[2], box[3]), (box[2], box[1])):
                quad += [x + dx(x / w, y / h), y + dy(x / w, y / h)]
            mesh.append((box, quad))
    return img.transform(img.size, Image.Transform.MESH, mesh, Image.Resampling.BICUBIC, fillcolor=fill)


def perspective_coeffs(dst, src):
    """Coefficients that map output points dst to input points src."""
    rows = []
    for (x, y), (u, v) in zip(dst, src):
        rows.append([x, y, 1, 0, 0, 0, -u * x, -u * y, u])
        rows.append([0, 0, 0, x, y, 1, -v * x, -v * y, v])
    for i in range(8):
        p = max(range(i, 8), key=lambda r: abs(rows[r][i]))
        rows[i], rows[p] = rows[p], rows[i]
        rows[i] = [a / rows[i][i] for a in rows[i]]
        for r in range(8):
            if r != i:
                rows[r] = [a - rows[r][i] * b for a, b in zip(rows[r], rows[i])]
    return [r[8] for r in rows]


def lay_on(table, paper, quad, shadow=(18, 26), shadow_blur=22, shadow_strength=0.55, mask=None):
    """Lay the paper on the table with its corners (tl, tr, br, bl) at quad."""
    w, h = paper.size
    coeffs = perspective_coeffs(quad, [(0, 0), (w, 0), (w, h), (0, h)])
    how = (table.size, Image.Transform.PERSPECTIVE, coeffs, Image.Resampling.BICUBIC)
    mask = (mask or Image.new('L', paper.size, 255)).transform(*how)
    dark = Image.new('L', table.size, 255)
    dark.paste(round(255 * (1 - shadow_strength)), shadow, mask)
    out = multiply(table, dark.filter(ImageFilter.GaussianBlur(shadow_blur)))
    out.paste(paper.transform(*how), (0, 0), mask)
    return out


def wood(size, rng, base=(134, 92, 58)):
    w, h = size
    grain = Image.frombytes('L', (max(2, w // 260), h // 3), rng.randbytes(max(2, w // 260) * (h // 3)))
    grain = grain.resize(size, Image.Resampling.BICUBIC).filter(ImageFilter.GaussianBlur(1.5))
    grain = grain.point([round(150 + v * 0.38) for v in range(256)])
    img = multiply(Image.new('RGB', size, tuple(min(255, round(c * 1.2)) for c in base)), grain)
    d = ImageDraw.Draw(img)
    for y in range(h // 5, h, h // 4):
        d.line([(0, y), (w, y + 6)], fill=tuple(c // 3 for c in base), width=5)
    return img.filter(ImageFilter.GaussianBlur(1.2))


def slate(size, rng, base=(92, 96, 101)):
    return add_grain(Image.new('RGB', size, base), rng, 0.5, blur=1.6)


def fit(img, edge=MAX_EDGE):
    scale = min(1, edge / max(img.size))
    return img if scale == 1 else img.resize((round(img.width * scale), round(img.height * scale)), Image.Resampling.LANCZOS)


def flat(paper, rng, pad=46, bg=(226, 226, 224), tilt=0.0, grain=0.05):
    """A flatbed-scan look: small border, optional slight tilt."""
    img = Image.new('RGB', (paper.width + 2 * pad, paper.height + 2 * pad), bg)
    img.paste(paper, (pad, pad))
    if tilt:
        img = img.rotate(tilt, Image.Resampling.BICUBIC, fillcolor=bg)
    return add_grain(fit(img), rng, grain)


# ------------------------------------------------------------------- layouts
# Each layout prints one receipt from its data `r` and returns the finished image.

def layout_cafe(r, rng):
    p = Paper(900, 60, 'mono', 34)
    p.center(r['merchant'], 'sans-bold', 58)
    p.gap(6)
    p.center(r['street'])
    p.center(r['cityline'])
    p.center('(720) 555-0114')
    p.gap(14)
    p.pair('Order 118', 'Mar 14, 2026 9:42 AM')
    p.pair('Cashier: Wren', 'For Here')
    p.rule('dash')
    for it in r['items']:
        p.pair(it['name'], usd(it['price']))
    p.rule('dash')
    p.pair('Subtotal', usd(r['subtotal']))
    p.pair('Sales Tax 8.1%', usd(r['tax']))
    p.gap(4)
    p.pair('Total', '$' + usd(r['total']), 'mono-bold', 46)
    p.gap(10)
    p.pair('Visa ****4417', usd(r['total']))
    p.rule('dash')
    p.center('Suggested tip', 'mono-bold')
    for rate in (15, 18, 20):
        p.center(f'{rate}% = ${usd(pct(r["subtotal"], rate))}')
    p.gap(14)
    p.center('Thanks! See you tomorrow.')
    return flat(p.finish(), rng, grain=0.02)


def layout_counts(r, rng):
    p = Paper(960, 64, 'typewriter', 37, ink=(38, 36, 44), color=(250, 248, 242))
    p.center('THE GILDED', 'serif-bold', 60, lead=1.05)
    p.center('TURNIP', 'serif-bold', 60)
    p.center(r['street'])
    p.center(r['cityline'])
    p.center('412-555-0168')
    p.gap(16)
    p.pair('Server: Odette', 'Table 14')
    p.pair('Check #30522', 'Guests 4')
    p.left('11/22/25  8:17 PM')
    p.rule()
    for it in r['items']:
        p.line([(p.m + 24, 'm', str(it['qty'])), (p.m + 66, 'l', it['name']), (p.w - p.m, 'r', usd(it['price']))])
    p.rule()
    x = p.m + 300
    for label, value in (('Subtotal', r['subtotal']), ('Tax', r['tax'])):
        p.pair(label, usd(value), indent=x - p.m)
    p.gap(6)
    p.pair('Amount Due', usd(r['total']), size=46, indent=130)
    p.gap(22)
    p.center('Gratuity not included.')
    p.center('For your convenience:')
    for rate in (18, 20, 22):
        amount = pct(r['subtotal'], rate)
        p.center(f'{rate}%  Tip {usd(amount)}  Total {usd(r["total"] + amount)}', size=32)
    return flat(p.finish(), rng, bg=(196, 192, 184), tilt=-1.1, grain=0.08)


def layout_party(r, rng):
    p = Paper(1080, 60, 'humanist', 40, ink=(20, 24, 40))
    p.center(r['merchant'], 'serif-italic', 70)
    p.center(f'{r["street"]}  |  {r["cityline"]}', size=34)
    p.center('508-555-0131', size=34)
    p.gap(12)
    p.pair('Date: 08/16/2025  7:55 PM', 'Check: 7741')
    p.pair('Table: Deck 3   Party: 9', 'Server: Bram')
    p.gap(8)
    cols = lambda q, n, e, a: [(p.m, 'l', q), (p.m + 90, 'l', n), (p.w - p.m - 190, 'r', e), (p.w - p.m, 'r', a)]
    p.line(cols('Qty', 'Item', 'Each', 'Amount'), 'humanist-bold')
    p.rule()
    for it in r['items']:
        p.line(cols(str(it['qty']), it['name'], usd(it['price'] // it['qty']), usd(it['price'])))
    p.rule()
    p.pair('Subtotal', '$' + usd(r['subtotal']), indent=480)
    p.pair('Meals Tax 7%', '$' + usd(r['tax']), indent=480)
    p.pair('20% Gratuity', '$' + usd(r['gratuity']), indent=480)
    p.rule('double')
    p.pair('TOTAL DUE', '$' + usd(r['total']), 'humanist-bold', 54, indent=400)
    p.gap(18)
    p.center('A 20% gratuity has been added to parties of 8 or more.', size=34)
    p.gap(10)
    p.blank_line('Additional tip (optional)', p.m + 480)
    return flat(p.finish(soften=0.3), rng, bg=(210, 214, 220), tilt=0.6, grain=0.05)


def layout_handwritten(r, rng):
    p = Paper(940, 62, 'dejavu', 32, ink=(44, 44, 48), color=(251, 250, 246))
    p.center('TUMBLEWICK GRILL', 'dejavu-bold', 50)
    p.center(r['street'])
    p.center(r['cityline'])
    p.center('Tel 615-555-0176')
    p.gap(14)
    p.pair('23-Jan-2026', '6:31 PM')
    p.pair('Chk 2208', 'Tbl 6 / Svr Ines')
    p.rule('dash')
    for it in r['items']:
        label = it['name'] if it['qty'] == 1 else f'{it["qty"]} x {it["name"]}'
        p.pair(label, usd(it['price']))
    p.rule('dash')
    p.pair('Subtotal', usd(r['subtotal']))
    p.pair('Tax', usd(r['tax']))
    p.pair('TOTAL', '$' + usd(r['total']), 'dejavu-bold', 40)
    p.rule('double')
    p.left('MASTERCARD ****1234')
    p.left('AUTH 00817C   APPROVED')
    p.gap(56)
    tip = p.blank_line('TIP', p.m + 330, 'dejavu-bold', 40)
    p.gap(54)
    total = p.blank_line('TOTAL', p.m + 330, 'dejavu-bold', 40)
    p.gap(74)
    sign = p.blank_line('X', p.m + 60, 'dejavu', 40)
    p.center('Customer signature', size=26)
    p.gap(10)
    p.center('Merchant copy')
    img = p.finish()
    x = p.m + 440
    paths = write_digits(usd(r['gratuity']), x, tip - 6, 74, rng)
    paths += write_digits(usd(r['total'] + r['gratuity']), x - 34, total - 6, 74, rng)
    paths += signature(p.m + 130, sign - 8, 480, 92, rng)
    pen(img, paths, (24, 44, 132), 6.0, rng)
    table = slate((img.width + 190, img.height + 180), rng, (74, 66, 62))
    w, h = img.size
    img = lay_on(table, img, [(88, 84), (88 + w, 70), (100 + w, 78 + h), (96, 92 + h)])
    return add_grain(fit(img), rng, 0.12)


def layout_grocery(r, rng):
    p = Paper(940, 54, 'mono', 32, leading=1.2)
    p.center('BRINDLEWOOD MARKET', 'mono-bold', 54)
    p.center(f'{r["street"]}, {r["cityline"]}', size=28)
    p.center('Store 012   (614) 555-0109', size=28)
    p.center('04/19/2026  17:26   Reg 5   Trans 8831', size=28)
    p.rule('dash')
    amount = lambda it: usd(it['price']) + (' T' if it.get('taxed') else ' F')
    for it in r['items']:
        p.pair(it['name'].upper(), amount(it))
        if it.get('detail'):
            p.left(it['detail'], indent=60)
    p.rule('dash')
    p.pair('SUBTOTAL', usd(r['subtotal']) + '  ')
    p.pair('TAX 7.500%', usd(r['tax']) + '  ')
    p.pair('BALANCE DUE', usd(r['total']) + '  ', 'mono-bold', 40)
    p.pair('DEBIT ****9052', usd(r['total']) + '  ')
    p.pair('CHANGE', '0.00  ')
    p.gap(8)
    p.center(f'ITEMS SOLD {r["sold"]}')
    p.barcode(rng, 60)
    return flat(p.finish(soften=0), rng, pad=30, bg=(235, 235, 232), grain=0.03)


def layout_bar(r, rng):
    p = Paper(860, 56, 'mono-bold', 36, ink=(30, 30, 34))
    p.center('COPPER NEWT', 'sans-bold', 62, lead=1.08)
    p.center('TAPROOM', 'sans-bold', 62)
    p.center(r['street'], 'mono')
    p.center(r['cityline'], 'mono')
    p.gap(12)
    p.left('TAB: JUNO P.', size=44)
    p.left('Opened 10/24/2025 6:48 PM', 'mono')
    p.left('Closed 10/24/2025 11:05 PM', 'mono')
    p.rule()
    for it in r['items']:
        p.pair(it['name'], usd(it['price']), 'mono')
    p.rule()
    p.pair('SUBTOTAL', usd(r['subtotal']), 'mono')
    for label, value in r['taxes']:
        p.pair(label, usd(value), 'mono')
    p.gap(6)
    p.pair('TOTAL', '$' + usd(r['total']), size=52)
    p.gap(6)
    p.left('AMEX ****3008', 'mono')
    p.rule('dash')
    p.center('Tip guide', 'mono')
    p.line([(p.m + 60, 'l', '18%'), (p.w / 2, 'm', '20%'), (p.w - p.m - 60, 'r', '25%')], 'mono')
    guide = [usd(pct(r['subtotal'], n)) for n in (18, 20, 25)]
    p.line([(p.m + 60, 'l', guide[0]), (p.w / 2, 'm', guide[1]), (p.w - p.m - 60, 'r', guide[2])], 'mono')
    img = p.finish(soften=0.5)
    # Dim warm bar light, brighter at the top left.
    table = wood((img.width + 200, img.height + 160), rng, (84, 52, 36))
    w, h = img.size
    img = lay_on(table, img, [(110, 74), (96 + w, 88), (84 + w, 84 + h), (98, 70 + h)])
    img = fit(multiply(img, shade_map(img.size, lambda u, v: 0.94 - 0.26 * u - 0.16 * v)))
    img = ImageChops.multiply(img, Image.new('RGB', img.size, (255, 232, 196)))
    return add_grain(img, rng, 0.11)


def layout_modifiers(r, rng):
    p = Paper(920, 60, 'sans', 36, ink=(34, 32, 34), color=(252, 246, 226), leading=1.28)
    p.center('Pepperjack Lantern', 'serif-bold', 62, lead=1.05)
    p.center('Diner', 'serif-bold', 62)
    p.center(r['street'])
    p.center(r['cityline'])
    p.gap(10)
    p.pair('Ticket 96', 'Booth 2')
    p.pair('Sunday, May 17, 2026', '10:20 AM')
    p.rule('double')
    for it in r['items']:
        if it.get('modifier'):
            p.pair('+ ' + it['name'], usd(it['price']), indent=50, size=33)
        else:
            p.pair(it['name'] if it['qty'] == 1 else f'{it["qty"]} {it["name"]}', usd(it['price']), 'sans-bold')
        for note in it.get('notes', []):
            p.left(note, indent=50, size=33)
    p.rule('double')
    p.pair('Sub-total', usd(r['subtotal']))
    p.pair('Tax (6.35%)', usd(r['tax']))
    p.pair('Total', usd(r['total']), 'sans-bold', 48)
    p.gap(24)
    p.blank_line('Tip', p.m + 200)
    p.gap(12)
    p.center('Please pay at the counter')
    return flat(p.finish(), rng, bg=(168, 176, 178), tilt=1.6, grain=0.08)


def layout_discount(r, rng):
    p = Paper(980, 64, 'dejavu', 34, ink=(30, 30, 30))
    p.left('Cantina Luna Torcida', 'sans-bold', 56)
    p.left(r['street'])
    p.left(r['cityline'])
    p.left('520.555.0152')
    p.gap(12)
    p.left('2026-06-18 17:12  Patio 7  Svr: Teo')
    p.rule('solid', 3)
    for it in r['items']:
        name = it['name'] + (f' x{it["qty"]}' if it['qty'] > 1 else '')
        dots = '.' * int((p.w - 2 * p.m - p._font(None, None).getlength(name + usd(it['price']))) / p._font(None, None).getlength('.') - 2)
        p.pair(f'{name} {dots}', usd(it['price']), lead=1.4) if len(dots) > 2 else p.pair(name, usd(it['price']))
    p.rule('solid', 3)
    p.pair('Subtotal', usd(r['subtotal']))
    p.pair('Happy Hour Discount', usd(-r['discount']))
    p.pair('Tax 8.7%', usd(r['tax']))
    p.pair('Total', '$' + usd(r['total']), 'dejavu-bold', 48)
    p.gap(12)
    p.center('Happy hour Mon-Thu 3 to 6')
    img = p.finish()
    table = slate((img.width + 160, img.height + 150), rng, (176, 158, 132))
    w, h = img.size
    img = lay_on(table, img, [(70, 80), (74 + w, 66), (86 + w, 70 + h), (78, 84 + h)], shadow=(10, 14), shadow_blur=14)
    img = multiply(img, shade_map(img.size, lambda u, v: 1 - 0.20 * u * v))
    return add_grain(fit(img), rng, 0.10)


def layout_faded(r, rng):
    p = Paper(860, 58, 'mono', 36, ink=(150, 148, 156), color=(236, 233, 226), leading=1.3)
    p.center('NOODLE OBSERVATORY', 'mono-bold', 50)
    p.center(r['street'])
    p.center(r['cityline'])
    p.center('808-555-0187')
    p.gap(10)
    p.pair('Table 11', '09/27/2025')
    p.pair('Dine In', '19:38')
    p.rule('dash')
    for it in r['items']:
        p.line([(p.m, 'l', str(it['qty'])), (p.m + 60, 'l', it['name']), (p.w - p.m, 'r', usd(it['price']))])
    p.rule('dash')
    p.pair('Subtotal', usd(r['subtotal']))
    p.pair('GET 4.712%', usd(r['tax']))
    p.pair('Total', usd(r['total']), 'mono-bold', 46)
    p.gap(12)
    p.pair('VISA ****6620', usd(r['total']))
    p.center('Mahalo!')
    img = p.finish(stretch=1.12, soften=0.7)
    # Worn print: vertical streaks and a lighter patch where the paper was handled.
    streaks = Image.frombytes('L', (54, 1), rng.randbytes(54)).resize(img.size, Image.Resampling.BICUBIC)
    patch = shade_map(img.size, lambda u, v: 0.42 * math.exp(-((u - .72) ** 2 / .05 + (v - .42) ** 2 / .03)))
    fade = ImageChops.add(streaks.point([round(v * 0.32) for v in range(256)]), patch)
    img = Image.composite(Image.new('RGB', img.size, (236, 233, 226)), img, fade)
    img = multiply(img, shade_map(img.size, lambda u, v: 0.98 - 0.10 * abs(v - .4) - 0.05 * u))
    return flat(img, rng, bg=(188, 184, 178), tilt=0.8, grain=0.10)


def layout_photo(r, rng):
    p = Paper(900, 58, 'humanist', 42, ink=(26, 26, 30))
    p.center('The Velvet Magpie', 'serif-italic', 76)
    p.center(r['street'])
    p.center(r['cityline'])
    p.gap(12)
    p.pair('Check 1187', 'Table 21')
    p.pair('February 13, 2026', '8:44 PM')
    p.rule()
    for it in r['items']:
        p.line([(p.m, 'l', str(it['qty'])), (p.m + 60, 'l', it['name']), (p.w - p.m, 'r', usd(it['price']))])
    p.rule()
    p.pair('Subtotal', usd(r['subtotal']), indent=60)
    p.pair('Tax', usd(r['tax']), indent=60)
    p.pair('Total', '$' + usd(r['total']), 'humanist-bold', 56, indent=60)
    p.gap(16)
    p.center('Thank you for dining with us')
    img = p.finish()
    img = warp(img, lambda u, v: 9 * math.sin(3 * v + 1) * v, lambda u, v: 20 * math.sin(math.pi * u) * (1 - v), fill=(253, 253, 251))
    img = multiply(img, shade_map(img.size, lambda u, v: 0.99 - 0.12 * abs(math.sin(2.4 * v + 0.5 * u))))
    table = wood((1640, 2048), rng)
    img = lay_on(table, img, [(452, 214), (1226, 98), (1452, 1702), (298, 1838)], shadow=(34, 42), shadow_blur=30)

    def light(u, v):
        # The shadow of the hand and phone falls across the lower right corner.
        edge = 1 / (1 + math.exp(-((u * .9 + v) - 1.28) * 14))
        return 1.0 - 0.40 * edge - 0.12 * v

    img = multiply(img, shade_map(img.size, light))
    img = ImageChops.multiply(img, Image.new('RGB', img.size, (255, 241, 218)))
    blurred = img.filter(ImageFilter.GaussianBlur(2.6))
    focus = shade_map(img.size, lambda u, v: max(0, min(1, (abs(v - .5) - .22) * 2.2)))
    img = Image.composite(blurred, img.filter(ImageFilter.GaussianBlur(1.0)), focus)
    return add_grain(fit(img, 1600), rng, 0.12)


def layout_crumpled(r, rng):
    p = Paper(900, 62, 'mono', 38, ink=(34, 34, 38), color=(247, 245, 238))
    p.center('CROOKED KETTLE', 'mono-bold', 56, lead=1.1)
    p.center('BARBECUE', 'mono-bold', 56)
    p.center(r['street'])
    p.center(r['cityline'])
    p.center('(512) 555-0193')
    p.gap(12)
    p.pair('07/25/2025', '1:06 PM')
    p.left('Order #0457  Counter')
    p.rule('dash')
    for it in r['items']:
        p.pair(f'{it["qty"]}x {it["name"]}', usd(it['price']))
    p.rule('dash')
    p.pair('Subtotal', usd(r['subtotal']))
    p.pair('Tax 8.25%', usd(r['tax']))
    p.pair('Tip', usd(r['gratuity']))
    p.pair('TOTAL', '$' + usd(r['total']), 'mono-bold', 50)
    p.gap(12)
    p.left('DISCOVER ****7731')
    p.left('Paid in full')
    img = p.finish(soften=0.6)
    creases = []
    for _ in range(13):
        a = rng.uniform(0, math.pi)
        creases.append((math.cos(a), math.sin(a), rng.uniform(.15, .85), rng.uniform(.2, 1.2), rng.uniform(.05, .12) * rng.choice([-1, 1])))
    aspect = img.height / img.width

    def folds(u, v):
        light = 0.93 - 0.20 * v + 0.05 * u
        for c, s, cx, cy, amp in creases:
            d = (u - cx) * c + (v * aspect - cy) * s
            light += amp * math.exp(-abs(d) / .10) * (1 if d > 0 else -0.8)
        for fold in (.34, .67):
            d = v - fold
            light += (0.10 if d < 0 else -0.16) * math.exp(-abs(d) / .035)
        return light

    wave = [(rng.uniform(5, 13), rng.uniform(5, 13), rng.uniform(0, 6)) for _ in range(3)]
    push = lambda k: lambda u, v: sum(k * math.sin(a * u + b * v + c) for a, b, c in wave)
    img = multiply(img, shade_map(img.size, folds, step=3))
    mask = warp(Image.new('L', img.size, 255), push(4.2), push(4.6), cells=40, fill=0)
    img = warp(img, push(4.2), push(4.6), cells=40, fill=(247, 245, 238))
    table = slate((img.width + 260, img.height + 220), rng, (58, 72, 78))
    w, h = img.size
    img = lay_on(table, img, [(150, 100), (138 + w, 124), (116 + w, 118 + h), (112, 96 + h)], mask=mask)
    img = multiply(img, shade_map(img.size, lambda u, v: 0.66 + 0.34 * math.exp(-((u - .3) ** 2 + (v - .35) ** 2) / .5)))
    img = add_grain(fit(img, 1560), rng, 0.42)
    # A messenger-style recompression leaves blocky artefacts before the final save.
    small = io.BytesIO()
    img.save(small, 'JPEG', quality=32)
    return Image.open(io.BytesIO(small.getvalue())).convert('RGB')


def layout_european(r, rng):
    p = Paper(940, 62, 'dejavu', 32, ink=(32, 32, 36), color=(252, 252, 248))
    p.center('Gasthaus Silberdachs', 'serif-bold', 62)
    p.center(r['street'])
    p.center(r['cityline'])
    p.center('Tel. 555-0147')
    p.gap(12)
    p.pair('Rechnung Nr. 20417', 'Tisch 5')
    p.pair('Datum: 07.03.2026', '20:52 Uhr')
    p.rule()
    p.line([(p.w - p.m - 190, 'r', 'Einzel'), (p.w - p.m, 'r', 'EUR')])
    for it in r['items']:
        p.line([(p.m, 'l', f'{it["qty"]}x'), (p.m + 66, 'l', it['name']),
                (p.w - p.m - 190, 'r', eur(it['price'] // it['qty'])), (p.w - p.m, 'r', f'{eur(it["price"])} {it["code"]}')])
    p.rule()
    p.pair('Zwischensumme', eur(r['subtotal']) + '  ')
    p.pair('Gesamt EUR', eur(r['total']) + ' ', 'dejavu-bold', 46)
    p.gap(10)
    p.left('Im Gesamtbetrag enthaltene MwSt.:')
    cols = lambda a, b, c, d: [(p.m, 'l', a), (p.m + 380, 'r', b), (p.m + 590, 'r', c), (p.w - p.m, 'r', d)]
    p.line(cols('Satz', 'Netto', 'MwSt.', 'Brutto'))
    for code, rate, gross, vat in r['vat']:
        p.line(cols(f'{code} {rate}%', eur(gross - vat), eur(vat), eur(gross)))
    p.rule('dash')
    p.pair('Bar', eur(r['total']) + '  ')
    p.gap(8)
    p.center('Es bediente Sie: Lene')
    p.center('Vielen Dank für Ihren Besuch!')
    return flat(p.finish(), rng, bg=(204, 208, 200), tilt=-0.7, grain=0.07)


# --------------------------------------------------------------------- data

def item(name, price, qty=1, **extra):
    """price is the whole line, in cents."""
    return {'name': name, 'price': price, 'qty': qty, **extra}


def us_place(street, city, state, zip_code):
    cityline = f'{city}, {state} {zip_code}' if zip_code else f'{city}, {state}'
    return {'street': street, 'city': city, 'state': state, 'zip': zip_code, 'cityline': cityline}


def bill(spec, tax=0, gratuity=0, discount=0, tax_included=False):
    """Fill in the sums. gratuity here is one that the printed total contains."""
    spec['subtotal'] = sum(it['price'] for it in spec['items'])
    spec['tax'] = tax
    spec['total'] = spec['subtotal'] - discount + (0 if tax_included else tax) + gratuity
    if gratuity:
        spec['gratuity'] = gratuity
    if discount:
        spec['discount'] = discount
    return spec


def items_total(items):
    return sum(it['price'] for it in items)


def build_receipts():
    out = []

    def add(task_id, seed, layout, description, tags, spec, sum_note=None):
        out.append({'id': task_id, 'seed': seed, 'layout': layout, 'description': description,
                    'tags': tags, 'sumNote': sum_note, **spec})

    items = [item('Oat Milk Latte', 575), item('Drip Coffee', 325), item('Almond Croissant', 495),
             item('Avocado Toast', 1150), item('Blood Orange Soda', 425)]
    add('01-cafe-clean', 101, layout_cafe,
        'Clean cafe receipt. Suggested tip amounts are printed but no tip was given.',
        ['cafe', 'clean', 'suggested-tip'],
        bill({'merchant': 'Quillfeather Coffee', 'date': '2026-03-14', 'items': items,
              **us_place('214 Lantern Row', 'Alder Falls', 'CO', '80999')}, tax=pct(items_total(items), 8.1)))

    items = [item('Draft Beer', 1500, 2), item('Crispy Calamari', 1450), item('Side Caesar', 2250, 3),
             item('Hanger Steak', 3100), item('Roast Chicken', 4600, 2), item('Market Fish', 2900),
             item('Espresso', 700, 2), item('Olive Oil Cake', 1050)]
    add('02-restaurant-counts', 102, layout_counts,
        'Restaurant check with leading counts such as "2 Draft Beer"; the price column is the line total. Suggested tips only.',
        ['restaurant', 'quantities', 'suggested-tip'],
        bill({'merchant': 'The Gilded Turnip', 'date': '2025-11-22', 'items': items,
              **us_place('77 Cooper Street', 'Maple Hollow', 'PA', '15999')}, tax=pct(items_total(items), 7)))

    items = [item('Half Shell Oysters (Dozen)', 10800, 3), item('Clam Chowder', 3800, 4), item('Lobster Roll', 9600, 3),
             item('Fish & Chips', 4300, 2), item('Grilled Swordfish', 6800, 2), item('Caesar Salad', 2600, 2),
             item('Kids Pasta', 1100), item('House White, Bottle', 8400, 2), item('Iced Tea', 1875, 5), item('Key Lime Pie', 3600, 4)]
    add('03-large-party-gratuity', 103, layout_party,
        'Party of nine with unit and line price columns and a printed automatic 20% gratuity inside the total. The additional tip line is blank.',
        ['restaurant', 'quantities', 'gratuity'],
        bill({'merchant': 'Saltglass Oyster House', 'date': '2025-08-16', 'items': items,
              **us_place('9 Breakwater Lane', 'Lantern Bay', 'MA', '02599')},
             tax=pct(items_total(items), 7), gratuity=pct(items_total(items), 20)))

    items = [item('Smash Burger', 1595), item('BBQ Half Chicken', 2250), item('Skillet Cornbread', 725),
             item('Lemonade', 850, 2), item('Bourbon Pecan Tart', 975)]
    spec = bill({'merchant': 'Tumblewick Grill', 'date': '2026-01-23', 'items': items,
                 **us_place('1530 Old Ferry Pike', 'Quarry Bend', 'TN', '37999')}, tax=pct(items_total(items), 9.75))
    spec['gratuity'] = 1350
    add('04-handwritten-tip', 104, layout_handwritten,
        'Signed card slip with a handwritten tip and a handwritten final total. The expected total is the printed one, before the tip.',
        ['restaurant', 'handwriting', 'gratuity'], spec,
        'The tip was written by hand after the printed total, so subtotal + tax = total and the gratuity comes on top of it.')

    weighed = lambda name, lb, rate: item(name, pct(round(lb * 100) * rate, 1), detail=f'{lb:.2f} lb @ {usd(rate)} /lb')
    items = [weighed('Bananas', 2.31, 59), weighed('Gala Apples', 3.08, 179), item('Limes', 237, 3, detail='3 @ 0.79'),
             item('Baby Spinach 5oz', 349), weighed('Yellow Onions', 1.94, 129), item('Cilantro Bunch', 99),
             item('Whole Milk 1gal', 419), item('Greek Yogurt Plain', 129), item('Greek Yogurt Plain', 129),
             item('Greek Yogurt Peach', 129), item('Large Eggs 12ct', 389), item('Butter Unsalted', 529),
             weighed('Sharp Cheddar', 0.87, 799), weighed('Chicken Thighs', 2.65, 349), weighed('Ground Beef 85%', 1.52, 649),
             item('Sourdough Loaf', 499), item('Flour Tortillas', 329), item('Black Beans Can', 99),
             item('Black Beans Can', 99), item('Diced Tomatoes', 149), item('Jasmine Rice 2lb', 459),
             item('Olive Oil 500ml', 1199), item('Tortilla Chips', 399), item('Salsa Medium', 379),
             item('Sparkling Water 8pk', 499), item('Dish Soap', 369, taxed=True), item('Paper Towels 6ct', 1099, taxed=True),
             item('Hand Soap', 279, taxed=True), item('Hand Soap', 279, taxed=True)]
    add('05-long-grocery', 105, layout_grocery,
        'Long grocery receipt with weighed produce, repeated lines and tax on some items only. A weighed line has quantity 1 and its line price; "3 @ 0.79" is a count.',
        ['grocery', 'long', 'weights', 'duplicates'],
        bill({'merchant': 'Brindlewood Market', 'date': '2026-04-19', 'items': items, 'sold': sum(it['qty'] for it in items),
              **us_place('3400 Fennel Ave', 'Cinder Creek', 'OH', '43999')},
             tax=pct(items_total([it for it in items if it.get('taxed')]), 7.5)))

    ipa, pils, rye = ('Hazy IPA Pint', 750), ('Pilsner Pint', 650), ('Rye Old Fashioned', 1300)
    items = [item(*x) for x in (ipa, ipa, pils, ('Soft Pretzel', 900), rye, ipa, pils, pils, ('Loaded Fries', 1150),
                                rye, ipa, ('Well Whiskey', 800), ('Well Whiskey', 800), ('Club Soda', 300))]
    taxes = [('Sales Tax 8.8%', pct(items_total(items), 8.8)), ('Liquor Tax 3%', pct(items_total([
        it for it in items if it['name'] in ('Rye Old Fashioned', 'Well Whiskey')]), 3))]
    add('06-bar-tab-repeats', 106, layout_bar,
        'Bar tab where the same drink is rung up on several separate lines, with two tax lines to add up, a tip guide but no tip, and no ZIP code.',
        ['bar', 'duplicates', 'multiple-taxes', 'suggested-tip'],
        bill({'merchant': 'Copper Newt Taproom', 'date': '2025-10-24', 'items': items, 'taxes': taxes,
              **us_place('601 Tannery Alley', 'Port Linden', 'WA', None)}, tax=sum(t for _, t in taxes)))

    items = [item('Classic Burger', 1350, notes=['No onion', 'Medium well']), item('Add Bacon', 250, modifier=True),
             item('Sweet Potato Fries', 300, modifier=True),
             item('Garden Omelet', 1225, notes=['Egg whites', 'Fruit instead of toast']),
             item('Buttermilk Pancakes', 1050, notes=['Syrup on the side']), item('Add Blueberries', 200, modifier=True),
             item('Turkey Club', 1425, notes=['No mayo']), item('Extra Avocado', 225, modifier=True),
             item('Coffee', 750, 2, notes=['1 decaf']), item('Kids Grilled Cheese', 795)]
    add('07-item-modifiers', 107, layout_modifiers,
        'Diner ticket with modifiers. A modifier with its own price is an item of its own; one with no price (such as "No onion") is not listed.',
        ['restaurant', 'modifiers', 'quantities'],
        bill({'merchant': 'Pepperjack Lantern Diner', 'date': '2026-05-17', 'items': items,
              **us_place('45 Switchback Road', 'Elder Notch', 'CT', '06999')}, tax=pct(items_total(items), 6.35)))

    items = [item('House Margarita', 3600, 3), item('Guacamole & Chips', 1250), item('Street Taco Trio', 2900, 2),
             item('Carne Asada Plate', 2450), item('Elote', 750), item('Churros', 850)]
    add('08-happy-hour-discount', 108, layout_discount,
        'Happy hour discount printed among the totals, after the subtotal. It is not a purchased item, so it is not listed; the subtotal is as printed, before the discount.',
        ['restaurant', 'discount', 'quantities'],
        bill({'merchant': 'Cantina Luna Torcida', 'date': '2026-06-18', 'items': items,
              **us_place('820 Mesquite Way', 'Palo Rojo', 'AZ', '85999')},
             tax=pct(items_total(items) - 900, 8.7), discount=900),
        'A 9.00 happy hour discount is printed after the subtotal, so subtotal - 9.00 + tax = total.')

    items = [item('Pork Belly Ramen', 3300, 2), item('Spicy Miso Ramen', 1725), item('Gyoza', 850), item('Edamame', 600),
             item('Karaage', 1075), item('Draft Sapphire Lager', 1950, 3), item('Yuzu Soda', 475)]
    add('09-faded-thermal', 109, layout_faded,
        'Faded thermal print with low contrast, streaks and a worn patch.',
        ['restaurant', 'faded', 'low-contrast', 'quantities'],
        bill({'merchant': 'Noodle Observatory', 'date': '2025-09-27', 'items': items,
              **us_place('18 Plumeria Court', 'Hale Nui', 'HI', '96999')}, tax=pct(items_total(items), 4.712)))

    items = [item('Burrata & Peaches', 1650), item('Mussels Frites', 2400), item('Duck Confit', 3250),
             item('Mushroom Risotto', 2575), item('Pinot Noir, Glass', 4200, 3), item('Sparkling Water', 800),
             item('Creme Brulee', 2200, 2)]
    add('10-table-photo', 110, layout_photo,
        'Phone photo at an angle on a wooden table, with perspective, shadow and soft focus.',
        ['restaurant', 'photo', 'perspective', 'quantities'],
        bill({'merchant': 'The Velvet Magpie', 'date': '2026-02-13', 'items': items,
              **us_place('302 Orchard Terrace', 'Whitlock', 'NY', '12999')}, tax=pct(items_total(items), 8)))

    items = [item('Brisket Plate', 4400, 2), item('Pulled Pork Sandwich', 1375), item('Smoked Wings', 1450),
             item('Mac & Cheese', 1300, 2), item('Collard Greens', 575), item('Peach Cobbler', 825), item('Sweet Tea', 1050, 3)]
    add('11-crumpled', 111, layout_crumpled,
        'Crumpled and folded receipt in uneven light with noise and strong JPEG artefacts. The tip is printed and inside the total.',
        ['restaurant', 'crumpled', 'noise', 'gratuity', 'quantities'],
        bill({'merchant': 'Crooked Kettle Barbecue', 'date': '2025-07-25', 'items': items,
              **us_place('2716 Cedar Gulch Rd', 'Dry Fork', 'TX', '78999')},
             tax=pct(items_total(items), 8.25), gratuity=2000))

    items = [item('Helles 0,5 l', 1470, 3, code='A'), item('Apfelschorle 0,4 l', 420, code='A'),
             item('Käsespätzle', 1450, code='B'), item('Rahmschnitzel', 3780, 2, code='B'),
             item('Kartoffelsuppe', 690, code='B'), item('Gurkensalat', 960, 2, code='B'),
             item('Apfelstrudel', 780, code='B'), item('Espresso', 560, 2, code='A')]
    vat = []
    for code, rate in (('A', 19), ('B', 7)):
        gross = items_total([it for it in items if it['code'] == code])
        vat.append((code, rate, gross, included_vat(gross, rate)))
    add('12-european-vat', 112, layout_european,
        'German restaurant bill with decimal commas, a DD.MM.YYYY date, no state, and two VAT rates already included in the prices.',
        ['restaurant', 'european', 'decimal-comma', 'multiple-taxes', 'quantities'],
        bill({'merchant': 'Gasthaus Silberdachs', 'date': '2026-03-07', 'items': items, 'vat': vat, 'street': 'Lindengasse 14',
              'city': 'Neubruck', 'state': None, 'zip': '48999', 'cityline': '48999 Neubruck'},
             tax=sum(v[3] for v in vat), tax_included=True),
        'The printed VAT is already included in the prices, so subtotal = total and tax is not added on top.')
    return out


# ------------------------------------------------------------------- output

def expected_json(r):
    money = lambda cents: cents / 100
    out = {'merchant': r['merchant'], 'location': f'{r["street"]}, {r["cityline"]}'}
    out.update({key: r[key] for key in ('zip', 'city', 'state') if r[key]})
    out['date'] = r['date']
    out['items'] = [{'item': it['name'], 'price': money(it['price']), 'quantity': it['qty'],
                     'unit_price': money(it['price'] // it['qty'])} for it in r['items']]
    out['summary'] = {key: money(r[key]) for key in ('subtotal', 'tax', 'total')}
    if r.get('gratuity'):
        out['summary']['gratuity'] = money(r['gratuity'])
    return out


def check_sums(r):
    for it in r['items']:
        if it['price'] % it['qty']:
            sys.exit(f'make-receipts: {r["id"]}: {it["name"]} does not divide into whole cents')
    adds_up = r['subtotal'] + r['tax'] + r.get('gratuity', 0) == r['total']
    if adds_up == bool(r['sumNote']):
        sys.exit(f'make-receipts: {r["id"]}: needs a sumNote exactly when the sums do not add up')


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + '\n', encoding='utf-8', newline='\n')


def main():
    root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description='Generate the made-up receipts in datasets/starter.')
    parser.add_argument('--out', type=Path, default=root / 'datasets' / 'starter')
    parser.add_argument('--only', nargs='*', metavar='TASK_ID', help='write only these tasks')
    args = parser.parse_args()

    receipts = build_receipts()
    unknown = set(args.only or []) - {r['id'] for r in receipts}
    if unknown:
        parser.error(f'unknown task id: {", ".join(sorted(unknown))}')
    args.out.mkdir(parents=True, exist_ok=True)
    write_json(args.out / 'dataset.json', {
        'name': 'starter', 'version': '1.0.0',
        'description': 'Twelve synthetic receipts, mostly restaurant and bar bills. All receipts are synthetic: every business, '
                       'address, phone number and card number is made up. Generated by scripts/make-receipts.py.',
        'license': 'MIT',
    })
    for r in receipts:
        if args.only and r['id'] not in args.only:
            continue
        check_sums(r)
        folder = args.out / r['id']
        folder.mkdir(exist_ok=True)
        img = r['layout'](r, random.Random(r['seed']))
        if max(img.size) > MAX_EDGE:
            sys.exit(f'make-receipts: {r["id"]}: image is {img.size}, larger than {MAX_EDGE}')
        img.save(folder / 'receipt.jpg', 'JPEG', quality=JPEG_QUALITY, optimize=True)
        size = (folder / 'receipt.jpg').stat().st_size
        if size > MAX_BYTES:
            sys.exit(f'make-receipts: {r["id"]}: image is {size} bytes, more than {MAX_BYTES}')
        task = {'id': r['id'], 'description': r['description'], 'tags': r['tags'], 'image': 'receipt.jpg'}
        if r['sumNote']:
            task['sumNote'] = r['sumNote']
        write_json(folder / 'task.json', task)
        write_json(folder / 'expected.json', expected_json(r))
        print(f'{r["id"]:26} {img.width}x{img.height} {size // 1000} KB')


if __name__ == '__main__':
    main()
