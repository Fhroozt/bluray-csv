"""Move a converted blu-ray.com export into data/archive."""

from __future__ import annotations

from datetime import date
from pathlib import Path


def archive_export(export_path: Path, archive_dir: Path, day: date) -> Path | None:
    """Move ``export_path`` to ``archive_dir/export-YYYY-MM-DD.csv``.

    If that name is already taken, use ``export-YYYY-MM-DD-2.csv``, then ``-3``,
    and so on. Never overwrites an existing archive file. Returns the new path,
    or None when there is no export to move.
    """
    if not export_path.is_file():
        return None
    archive_dir.mkdir(parents=True, exist_ok=True)
    destination = _available_path(archive_dir, day)
    export_path.replace(destination)
    return destination


def _available_path(archive_dir: Path, day: date) -> Path:
    stamp = day.isoformat()
    plain = archive_dir / f"export-{stamp}.csv"
    if not plain.exists():
        return plain
    number = 2
    while True:
        candidate = archive_dir / f"export-{stamp}-{number}.csv"
        if not candidate.exists():
            return candidate
        number += 1
