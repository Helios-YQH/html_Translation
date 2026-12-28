"""Generate the Sea Salt Translate icons and store tile with Pillow."""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
ICON_DIR = ROOT / "extension" / "icons"
DOCS = ROOT / "docs"
OCEAN = "#154f50"
FOAM = "#eff8ee"
MINT = "#98dac3"


def chinese_font(size: int) -> ImageFont.FreeTypeFont:
    candidates = [
        (Path("C:/Windows/Fonts/msyhbd.ttc"), 0),
        (Path("/System/Library/Fonts/PingFang.ttc"), 0),
        (Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"), 2),
    ]
    for file, index in candidates:
        if file.is_file():
            return ImageFont.truetype(str(file), size, index=index)
    raise RuntimeError("Install Noto Sans CJK or another supported Chinese font to generate the store tile.")


def make_icon(size: int) -> Image.Image:
    image = Image.new("RGBA", (400, 400))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((4, 4, 396, 396), radius=96, fill=OCEAN)

    # A salt crystal over a short wave, sized to stay legible in the toolbar.
    draw.polygon([(200, 62), (300, 155), (200, 248), (100, 155)], fill=FOAM)
    draw.polygon([(200, 62), (300, 155), (200, 188)], fill=MINT)
    draw.polygon([(200, 188), (300, 155), (200, 248)], fill="#c1e8cc")
    draw.line([(88, 288), (135, 272), (187, 290), (240, 306), (312, 282)],
              fill=MINT, width=23, joint="curve")
    return image.resize((size, size), Image.Resampling.LANCZOS)


def make_store_tile() -> Image.Image:
    scale = 2
    image = Image.new("RGBA", (440 * scale, 280 * scale), "#e9f5ee")
    draw = ImageDraw.Draw(image)
    draw.ellipse((552, -254, 1134, 326), fill="#cce9db")
    draw.ellipse((632, 226, 1110, 680), fill="#d8eddf")
    image.alpha_composite(make_icon(100 * scale), (36 * scale, 33 * scale))
    draw.text((35 * scale, 151 * scale), "海盐翻译", font=chinese_font(43 * scale), fill="#143e3c")
    draw.text((38 * scale, 218 * scale), "网页、划词与字幕翻译", font=chinese_font(16 * scale), fill=OCEAN)
    return image.convert("RGB").resize((440, 280), Image.Resampling.LANCZOS)


def main() -> None:
    ICON_DIR.mkdir(parents=True, exist_ok=True)
    for size in (16, 32, 48, 128):
        make_icon(size).save(ICON_DIR / f"icon{size}.png", optimize=True)
    make_icon(300).save(DOCS / "store-logo-300.png", optimize=True)
    make_store_tile().save(DOCS / "store-tile-440x280.png", optimize=True)


if __name__ == "__main__":
    main()
