"""Build the store-ready extension zip from ../extension.

Usage: python scripts/package.py
Output: dist/sea-salt-translate-v<version>.zip (+ .sha256)
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
DIST = ROOT / "dist"
BAD_NAMES = {".env", ".env.local", ".DS_Store", "Thumbs.db"}
KEY_PATTERN = re.compile(r"sk-[A-Za-z0-9_-]{20,}")


def main() -> int:
    manifest = json.loads((EXT / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    DIST.mkdir(exist_ok=True)
    out = DIST / f"sea-salt-translate-v{version}.zip"
    files = sorted(p for p in EXT.rglob("*") if p.is_file())
    included = []
    for path in files:
        rel = path.relative_to(EXT).as_posix()
        if path.name in BAD_NAMES or any(part in {"node_modules", "__pycache__", ".git"} for part in path.parts):
            continue
        # Catch accidental secret files before they get into a store package.
        if path.suffix.lower() in {".js", ".json", ".html", ".css", ".md", ".txt", ".env"}:
            data = path.read_bytes()
            if KEY_PATTERN.search(data.decode("utf-8", errors="ignore")):
                raise SystemExit(f"Refusing to package: a real-looking key was found in {rel}")
        included.append((path, rel))
    if not any(rel == "manifest.json" for _, rel in included):
        raise SystemExit("manifest.json missing from extension directory")
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path, rel in included:
            archive.write(path, rel)
    digest = hashlib.sha256(out.read_bytes()).hexdigest()
    (out.with_suffix(".zip.sha256")).write_text(f"{digest}  {out.name}\n", encoding="utf-8")
    print(f"built {out}")
    print(f"files: {len(included)}  size: {out.stat().st_size} bytes")
    print(f"sha256: {digest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
