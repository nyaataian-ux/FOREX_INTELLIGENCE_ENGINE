"""Package FOREX_INTELLIGENCE_ENGINE into a clean distributable ZIP archive."""

from __future__ import annotations

import zipfile
from pathlib import Path

EXCLUDE_DIRS = {"__pycache__", ".pytest_cache", ".venv", "venv", ".git", "dist"}
EXCLUDE_EXTS = {".pyc", ".pyo", ".db", ".db-wal", ".db-shm", ".log", ".zip"}
EXCLUDE_NAMES = {".env"}


def create_release_zip(project_root: Path, output_zip: Path) -> Path:
    output_zip.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(project_root.rglob("*")):
            if path.is_dir():
                continue
            rel = path.relative_to(project_root)
            if any(part in EXCLUDE_DIRS for part in rel.parts):
                continue
            if path.name in EXCLUDE_NAMES or path.suffix in EXCLUDE_EXTS:
                continue
            zf.write(path, arcname=str(Path("FOREX_INTELLIGENCE_ENGINE") / rel))
    return output_zip


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent
    out = root.parent / "FOREX_INTELLIGENCE_ENGINE_release.zip"
    created = create_release_zip(root, out)
    print(f"Created release ZIP: {created} ({created.stat().st_size} bytes)")
