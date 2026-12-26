"""Turn the full-size docs screenshots into 1280x800 Edge store-listing images."""
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "docs" / "screenshots"
OUT = ROOT / "docs" / "store-screenshots"
OUT.mkdir(parents=True, exist_ok=True)


def fit_16_10(source: Path, target: Path) -> None:
    img = Image.open(source).convert("RGB")
    w, h = img.size
    wanted_ratio = 1280 / 800
    if w / h > wanted_ratio:
        new_w = int(h * wanted_ratio)
        left = (w - new_w) // 2
        img = img.crop((left, 0, left + new_w, h))
    else:
        new_h = int(w / wanted_ratio)
        top = max(0, (h - new_h) // 2)
        img = img.crop((0, top, w, top + new_h))
    img = img.resize((1280, 800), Image.Resampling.LANCZOS)
    img.save(target, optimize=True)
    print(target)


def main() -> None:
    fit_16_10(SRC / "bilingual-dark-page.png", OUT / "01-bilingual-webpage-1280x800.png")
    fit_16_10(SRC / "video-bilingual-subtitles.png", OUT / "02-bilingual-subtitles-1280x800.png")
    fit_16_10(SRC / "minimal-options.png", OUT / "03-setup-1280x800.png")


if __name__ == "__main__":
    main()
