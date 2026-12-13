#!/usr/bin/env python3
"""Generate Retina (@2x 1320x800 and @1x 660x400) macOS DMG background images for Knowns."""

import math
import os
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SCRIPT_DIR = Path(__file__).resolve().parent
OUT_DIR = SCRIPT_DIR / "dmg-assets"

# 2x Retina canvas (660x400 logical -> 1320x800 @2x)
W, H = 1320, 800


def sf_font(size: int, weight: int = 400) -> ImageFont.FreeTypeFont:
    font_path = "/System/Library/Fonts/SFNS.ttf"
    if os.path.exists(font_path):
        font = ImageFont.truetype(font_path, size)
        try:
            font.set_variation_by_axes([100, max(17, min(96, size)), 400, weight])
        except Exception:
            pass
        return font
    return ImageFont.load_default()


def make_dither_bg(w: int, h: int, cell: int = 2) -> Image.Image:
    gw, gh = w // cell, h // cell
    bayer8 = [
        [v / 64.0 for v in row]
        for row in [
            [0, 32, 8, 40, 2, 34, 10, 42],
            [48, 16, 56, 24, 50, 18, 58, 26],
            [12, 44, 4, 36, 14, 46, 6, 38],
            [60, 28, 52, 20, 62, 30, 54, 22],
            [3, 35, 11, 43, 1, 33, 9, 41],
            [51, 19, 59, 27, 49, 17, 57, 25],
            [15, 47, 7, 39, 13, 45, 5, 37],
            [63, 31, 55, 23, 61, 29, 53, 21],
        ]
    ]
    # Knowns brand Prussian Navy (#003160) -> cool alabaster editorial ramp
    palette = [
        (246, 247, 250),  # crisp cool alabaster
        (226, 235, 245),  # ice slate mist
        (168, 196, 225),  # pale maritime blue
        (86, 134, 182),   # steel slate blue
        (22, 81, 138),    # deep Knowns blue
        (0, 49, 96),      # exact Knowns icon navy #003160
    ]
    n_stops = len(palette) - 1
    buf = bytearray(gw * gh * 3)
    pos = 0
    for y in range(gh):
        ny = y / (gh - 1)
        dy2 = ((ny - 0.14) * 1.1) ** 2
        brow = bayer8[y & 7]
        for x in range(gw):
            nx = x / (gw - 1)
            rad = math.sqrt(((nx - 0.14) * 1.05) ** 2 + dy2)
            t = 0.56 * rad + 0.44 * (0.62 * nx + 0.46 * ny) - 0.14
            if t <= 0.0:
                r, g, b = palette[0]
            elif t >= 1.0:
                r, g, b = palette[n_stops]
            else:
                scaled = (t ** 1.12) * n_stops
                idx = min(n_stops - 1, int(scaled))
                if (scaled - idx) > brow[x & 7]:
                    idx += 1
                r, g, b = palette[idx]
            buf[pos] = r
            buf[pos + 1] = g
            buf[pos + 2] = b
            pos += 3
    return Image.frombytes("RGB", (gw, gh), bytes(buf)).resize((w, h), Image.Resampling.NEAREST)


def draw_crisp_arrow_badge(canvas: Image.Image, cx: int, cy: int, radius: int = 42) -> None:
    """Render an antialiased 4x-supersampled circular arrow badge in Knowns brand navy."""
    ss = 4
    pad = 8
    size = (radius + pad) * 2
    hi = Image.new("RGBA", (size * ss, size * ss), (0, 0, 0, 0))
    dh = ImageDraw.Draw(hi)
    mid = (size * ss) // 2
    r = radius * ss

    # Brand navy circle (#003160)
    dh.ellipse([mid - r, mid - r, mid + r, mid + r], fill=(0, 49, 96, 255))

    # Crisp vector right arrow with rounded ends
    sw = 6 * ss
    half_sw = sw // 2
    shaft_x0 = mid - 18 * ss
    shaft_x1 = mid + 14 * ss
    tip_x = mid + 18 * ss
    wing_x = mid + 4 * ss
    wing_dy = 14 * ss
    arrow_color = (250, 251, 253, 255)

    # Horizontal shaft
    dh.rounded_rectangle(
        [shaft_x0, mid - half_sw, shaft_x1, mid + half_sw],
        radius=half_sw,
        fill=arrow_color,
    )
    # Upper and lower arrowhead arms (drawn as clean rotated capsules via line + end circles)
    for sign in (-1, 1):
        p0 = (wing_x, mid + sign * wing_dy)
        p1 = (tip_x, mid)
        dh.line([p0, p1], fill=arrow_color, width=sw)
        dh.ellipse([p0[0] - half_sw, p0[1] - half_sw, p0[0] + half_sw, p0[1] + half_sw], fill=arrow_color)
    dh.ellipse([tip_x - half_sw, mid - half_sw, tip_x + half_sw, mid + half_sw], fill=arrow_color)

    badge = hi.resize((size, size), Image.Resampling.LANCZOS)
    canvas.alpha_composite(badge, dest=(cx - size // 2, cy - size // 2))


def build() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    canvas = make_dither_bg(W, H, cell=2).convert("RGBA")

    # Crisp floating alabaster installer card leaving Bayer 8x8 dither framing all around
    cx0, cy0, cx1, cy1 = 76, 68, W - 76, H - 68
    rad = 40

    sh = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(sh).rounded_rectangle(
        [cx0, cy0 + 18, cx1, cy1 + 18],
        radius=rad,
        fill=(0, 24, 52, 62),
    )
    sh = sh.filter(ImageFilter.GaussianBlur(30))
    canvas.alpha_composite(sh)

    card = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    dc = ImageDraw.Draw(card)
    dc.rounded_rectangle(
        [cx0, cy0, cx1, cy1],
        radius=rad,
        fill=(251, 252, 254, 248),
        outline=(0, 49, 96, 36),
        width=2,
    )
    canvas.alpha_composite(card)

    d = ImageDraw.Draw(canvas)

    # Top title & bottom hint
    f_title = sf_font(34, 650)
    f_hint = sf_font(25, 450)
    title_text = "Install Knowns"
    hint_text = "Drag Knowns into Applications"

    tb = d.textbbox((0, 0), title_text, font=f_title)
    d.text(
        ((W - (tb[2] - tb[0])) // 2 - tb[0], 118),
        title_text,
        font=f_title,
        fill=(14, 21, 32, 255),
    )

    hb = d.textbbox((0, 0), hint_text, font=f_hint)
    d.text(
        ((W - (hb[2] - hb[0])) // 2 - hb[0], 636),
        hint_text,
        font=f_hint,
        fill=(79, 91, 108, 255),
    )

    # Subtle target slot rings at icon centers:
    # Knowns.app = (175, 203) -> (350, 406) @2x
    # Applications = (485, 203) -> (970, 406) @2x
    cy = 406
    for sx in (350, 970):
        slot = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ds = ImageDraw.Draw(slot)
        ds.rounded_rectangle(
            [sx - 134, cy - 134, sx + 134, cy + 134],
            radius=48,
            fill=(238, 243, 249, 132),
            outline=(0, 49, 96, 38),
            width=2,
        )
        canvas.alpha_composite(slot)

    # Center dashed guide + Knowns navy arrow badge (x = 660, y = 406)
    dash_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    dd = ImageDraw.Draw(dash_layer)
    for dx in range(512, 608, 18):
        dd.rounded_rectangle([dx, cy - 2, dx + 10, cy + 2], radius=2, fill=(22, 81, 138, 118))
    for dx in range(712, 808, 18):
        dd.rounded_rectangle([dx, cy - 2, dx + 10, cy + 2], radius=2, fill=(22, 81, 138, 118))
    canvas.alpha_composite(dash_layer)

    draw_crisp_arrow_badge(canvas, 660, cy, radius=42)

    bg_2x = canvas.convert("RGB")
    out_2x = OUT_DIR / "background@2x.png"
    out_1x = OUT_DIR / "background.png"
    bg_2x.save(out_2x, optimize=True)
    bg_1x = bg_2x.resize((W // 2, H // 2), Image.Resampling.LANCZOS)
    bg_1x.save(out_1x, optimize=True)
    print(f"Generated {out_1x} ({bg_1x.size[0]}x{bg_1x.size[1]}) and {out_2x} ({bg_2x.size[0]}x{bg_2x.size[1]})")


if __name__ == "__main__":
    build()
