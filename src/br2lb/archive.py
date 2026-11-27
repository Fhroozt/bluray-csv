"""Move a converted blu-ray.com export into data/archive."""

from __future__ import annotations

import re
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import yaml

from br2lb.models import ConfigError

STOCKHOLM = ZoneInfo("Europe/Stockholm")
DEFAULT_KEEP = 5
_STAMP_FORMAT = "%Y-%m-%d_%H%M%S"
# export-YYYY-MM-DD.csv, export-YYYY-MM-DD-2.csv,
# export-YYYY-MM-DD_HHMMSS.csv, export-YYYY-MM-DD_HHMMSS-2.csv.
_ARCHIVE_NAME = re.compile(
    r"^export-(\d{4}-\d{2}-\d{2})(?:_(\d{6}))?(?:-(\d+))?\.csv$"
)


def archive_export(
    export_path: Path,
    archive_dir: Path,
    moment: datetime,
    *,
    keep: int = DEFAULT_KEEP,
) -> Path | None:
    """Move ``export_path`` to ``archive_dir/export-YYYY-MM-DD_HHMMSS.csv``.

    ``moment`` is converted to Europe/Stockholm. A naive datetime is already
    that local time. If that name is taken, use ``export-YYYY-MM-DD_HHMMSS-2.csv``,
    then ``-3``, and so on. Never overwrites an existing archive file. Afterwards
    only the newest ``keep`` archive exports remain. Returns the new path, or
    None when there is no export to move. A missing export does not prune.
    """
    if not export_path.is_file():
        return None
    archive_dir.mkdir(parents=True, exist_ok=True)
    destination = _available_path(archive_dir, _stamp(moment))
    export_path.replace(destination)
    prune_archive(archive_dir, keep)
    return destination


def prune_archive(archive_dir: Path, keep: int = DEFAULT_KEEP) -> list[Path]:
    """Delete archive exports beyond the newest ``keep`` files.

    Order is the timestamp in the filename. A date-only name
    (``export-YYYY-MM-DD.csv``) is midnight on that day. A collision suffix
    (``-2``, ``-3``) is newer than the unsuffixed file with the same stamp.
    Files that are not archive exports are left in place. Returns the removed
    paths, oldest first.
    """
    if keep < 0:
        raise ConfigError(f"Archive keep must be zero or greater, got {keep}.")
    if not archive_dir.is_dir():
        return []
    ranked = sorted(
        (path for path in archive_dir.iterdir() if _is_archive_export(path)),
        key=_archive_sort_key,
        reverse=True,
    )
    removed: list[Path] = []
    for path in reversed(ranked[keep:]):
        path.unlink()
        removed.append(path)
    return removed


def load_archive_keep(path: Path, default: int = DEFAULT_KEEP) -> int:
    """Read ``keep`` from the archive config. Missing file uses ``default``."""
    if not path.exists():
        return default
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        raise ConfigError(f"Could not parse {path}: {exc}") from exc
    if data is None:
        return default
    if not isinstance(data, dict):
        raise ConfigError(f"{path} must be a YAML mapping.")
    keep = data.get("keep", default)
    if isinstance(keep, bool) or not isinstance(keep, int) or keep < 0:
        raise ConfigError(f"{path}: keep must be a non-negative integer, got {keep!r}.")
    return keep


def parse_archive_moment(value: str) -> datetime:
    """Parse ``YYYY-MM-DD_HHMMSS`` as Europe/Stockholm local time."""
    try:
        parsed = datetime.strptime(value, _STAMP_FORMAT)
    except ValueError as exc:
        raise ValueError(
            f"Archive timestamp must be YYYY-MM-DD_HHMMSS, got {value!r}."
        ) from exc
    return parsed.replace(tzinfo=STOCKHOLM)


def _stamp(moment: datetime) -> str:
    return _as_stockholm(moment).strftime(_STAMP_FORMAT)


def _as_stockholm(moment: datetime) -> datetime:
    if moment.tzinfo is None:
        return moment.replace(tzinfo=STOCKHOLM)
    return moment.astimezone(STOCKHOLM)


def _is_archive_export(path: Path) -> bool:
    return path.is_file() and _ARCHIVE_NAME.match(path.name) is not None


def _archive_sort_key(path: Path) -> tuple[datetime, int, str]:
    match = _ARCHIVE_NAME.match(path.name)
    if match is None:
        return (datetime.min, 0, path.name)
    day, clock, suffix = match.groups()
    moment = datetime.strptime(f"{day}_{clock or '000000'}", _STAMP_FORMAT)
    number = int(suffix) if suffix else 1
    return (moment, number, path.name)


def _available_path(archive_dir: Path, stamp: str) -> Path:
    plain = archive_dir / f"export-{stamp}.csv"
    if not plain.exists():
        return plain
    number = 2
    while True:
        candidate = archive_dir / f"export-{stamp}-{number}.csv"
        if not candidate.exists():
            return candidate
        number += 1
