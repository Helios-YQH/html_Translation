"""Generate the Bilingual Lens icons and store tile.

Usage:
    python scripts/make_icons.py

Requires Pillow. Fonts are taken from the default Windows font directory;
fallback fonts are used on other platforms.
"""

from __future__ import annotations

import os
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont


ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
ICON_DIR = EXT / "icons"
DOCS = ROOT / "docs"

FONT_CANDIDATES_BOLD = [
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\msyh.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
]
FONT_CANDIDATES_REGULAR = [
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\segoeui.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
]


def font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont:
    candidates = FONT_CANDIDATES_BOLD if bold else FONT_CANDIDATES_REGULAR
    for candidate in candidates:
        if os.path.exists(candidate):
            return ImageFont.truetype(candidate, size)
    return ImageFont.load_default()


def gradient(size: int, top_left: tuple[int, int, int], bottom_right: tuple[int, int, int]) -> Image.Image:
    """Diagonal linear gradient."""
    image = Image.new("RGB", (size, size))
    px = image.load()
    for y in range(size):
        for x in range(size):
            t = (x / max(1, size - 1) + y / max(1, size - 1)) / 2
            px[x, y] = tuple(
                round(top_left[i] * (1 - t) + bottom_right[i] * t) for i in range(3)
            )
    return image


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def make_icon(size: int) -> Image.Image:
    """Render at 4x then downsample for a crisp small icon."""
    scale = 4
    n = size * scale
    base = gradient(n, (37, 99, 235), (13, 148, 136)).convert("RGBA")

    # Soft light from the top-left.
    glow = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse((-n * 0.28, -n * 0.35, n * 0.62, n * 0.55), fill=(255, 255, 255, 42))
    glow = glow.filter(ImageFilter.GaussianBlur(n * 0.07))
    base.alpha_composite(glow)

    draw = ImageDraw.Draw(base)
    # Main glyph 译 (to translate).
    glyph = "译"
    gf = font(int(n * 0.66), bold=True)
    bbox = draw.textbbox((0, 0), glyph, font=gf)
    gw, gh = bbox[2] - bbox[0], bbox[3] - bbox[1]
    gx = (n - gw) / 2 - bbox[0] - n * 0.025
    gy = (n - gh) / 2 - bbox[1] - n * 0.015
    # Soft drop shadow behind the glyph.
    shadow = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.text((gx, gy + n * 0.025), glyph, font=gf, fill=(4, 30, 80, 110))
    shadow = shadow.filter(ImageFilter.GaussianBlur(n * 0.025))
    base.alpha_composite(shadow)
    ImageDraw.Draw(base).text((gx, gy), glyph, font=gf, fill=(255, 255, 255, 250))

    # Small amber spark: a nod to "translation is a bright moment".
    r = n * 0.075
    cx, cy = n * 0.79, n * 0.20
    draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 199, 89, 255))
    draw.ellipse((cx - r * 0.42, cy - r * 0.42, cx + r * 0.42, cy + r * 0.42), fill=(255, 244, 214, 255))

    # Rounded corners.
    mask = rounded_mask(n, int(n * 0.25))
    out = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    out.paste(base, (0, 0), mask)
    return out.resize((size, size), Image.Resampling.LANCZOS)


def make_store_tile() -> Image.Image:
    w, h = 440, 280
    scale = 2
    W, H = w * scale, h * scale
    img = gradient(max(W, H), (10, 34, 74), (13, 112, 120)).crop((0, 0, W, H)).convert("RGBA")
    # Decorative translucent circles.
    deco = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(deco)
    d.ellipse((W * 0.62, -H * 0.5, W * 1.2, H * 0.6), fill=(255, 255, 255, 16))
    d.ellipse((W * 0.72, H * 0.3, W * 1.25, H * 1.25), fill=(129, 230, 217, 20))
    img.alpha_composite(deco)

    icon = make_icon(112 * scale)
    img.alpha_composite(icon, (int(W * 0.065), int(H * 0.12)))
    draw = ImageDraw.Draw(img)
    title_font = font(int(34 * scale), True)
    sub_font = font(int(13.5 * scale), False)
    draw.text((int(W * 0.065), int(H * 0.54)), "双语镜", font=title_font, fill=(255, 255, 255, 255))
    draw.text((int(W * 0.065), int(H * 0.775)), "边读原文，边看译文", font=sub_font, fill=(207, 250, 254, 235))

    # Right-side lines: original + translation.
    lines = [
        ("ORIGINAL", "The future is already here.", (226, 242, 255, 235), (125, 211, 252, 255)),
        ("中文译文", "未来已来，只是尚未流行。", (255, 255, 255, 252), (94, 234, 212, 255)),
    ]
    x = int(W * 0.44)
    right = int(W - W * 0.055)
    card_h = int(H * 0.30)
    gap = int(H * 0.05)
    y = int((H - (card_h * 2 + gap)) / 2)
    label_font = font(int(9.5 * scale), True)
    line_font = font(int(12.5 * scale), True)
    for label, text, col, accent in lines:
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ld = ImageDraw.Draw(layer)
        ld.rounded_rectangle((x, y, right, y + card_h), radius=int(14 * scale), fill=(255, 255, 255, 24))
        ld.rounded_rectangle((x, y, right, y + card_h), radius=int(14 * scale), outline=(148, 197, 255, 80), width=2)
        # Accent bar.
        ld.rounded_rectangle((x + int(14 * scale), y + int(16 * scale), x + int(18 * scale), y + card_h - int(16 * scale)), radius=4, fill=accent)
        ld.text((x + int(30 * scale), y + int(14 * scale)), label, font=label_font, fill=accent)
        ld.text((x + int(30 * scale), y + int(40 * scale)), text, font=line_font, fill=col)
        img.alpha_composite(layer)
        y += card_h + gap
    return img.resize((w, h), Image.Resampling.LANCZOS)


def main() -> None:
    ICON_DIR.mkdir(parents=True, exist_ok=True)
    DOCS.mkdir(parents=True, exist_ok=True)
    for size in (16, 32, 48, 128):
        make_icon(size).save(ICON_DIR / f"icon{size}.png", optimize=True)
    make_icon(300).save(DOCS / "store-logo-300.png", optimize=True)
    make_store_tile().save(DOCS / "store-tile-440x280.png", optimize=True)
    print("Generated icons in", ICON_DIR)


if __name__ == "__main__":
    main()
