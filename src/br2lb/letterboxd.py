from __future__ import annotations

import csv
import io
from pathlib import Path

from br2lb.models import LibraryFilm

COLUMNS = ["tmdbID", "imdbID", "Title", "Year", "Directors", "Review"]
# Letterboxd writes a list entry's Notes from the Review column.
_FORMAT_ORDER = ("bluray", "4k")
_FORMAT_LABELS = {"bluray": "Blu-ray", "4k": "4K", "dvd": "DVD"}
# Letterboxd's importer asks for backslash-escaped quotes inside quoted fields,
# and rejects a space after the delimiting comma.
LETTERBOXD_LIMIT_BYTES = 1_000_000


def ownership_note(counts: dict[str, int]) -> str:
    """Copy counts across the collection, or empty when there is only one copy."""
    total = sum(counts.values())
    if total <= 1:
        return ""
    parts: list[str] = []
    seen: set[str] = set()
    for fmt in _FORMAT_ORDER:
        count = counts.get(fmt, 0)
        if count:
            parts.append(f"{count}x {_FORMAT_LABELS[fmt]}")
            seen.add(fmt)
    for fmt in sorted(counts):
        if fmt in seen or not counts[fmt]:
            continue
        parts.append(f"{counts[fmt]}x {_FORMAT_LABELS.get(fmt, fmt)}")
    return ", ".join(parts)


def ownership_notes(films: list[LibraryFilm]) -> dict[int, str]:
    counts: dict[int, dict[str, int]] = {}
    for film in films:
        bucket = counts.setdefault(film.movie.tmdb_id, {})
        for fmt in film.formats:
            bucket[fmt] = bucket.get(fmt, 0) + 1
    return {tmdb_id: ownership_note(bucket) for tmdb_id, bucket in counts.items() if ownership_note(bucket)}


def rows_from_films(
    films: list[LibraryFilm],
    notes: dict[int, str] | None = None,
) -> list[dict[str, str]]:
    owned = notes or {}
    rows: list[dict[str, str]] = []
    for film in films:
        movie = film.movie
        rows.append(
            {
                "tmdbID": str(movie.tmdb_id),
                "imdbID": movie.imdb_id or "",
                "Title": movie.title,
                "Year": "" if movie.year is None else str(movie.year),
                "Directors": ", ".join(movie.directors),
                "Review": _join_notes(film.review, owned.get(movie.tmdb_id, "")),
            }
        )
    return rows


def _join_notes(existing: str, extra: str) -> str:
    existing = existing.strip()
    extra = extra.strip()
    if existing and extra:
        return f"{existing} | {extra}"
    return existing or extra


def write_letterboxd(path: Path, rows: list[dict[str, str]]) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    buffer = io.StringIO(newline="")
    _write(buffer, rows)
    text = buffer.getvalue()
    path.write_text(text, encoding="utf-8", newline="")
    return len(text.encode("utf-8"))


def read_letterboxd(path: Path) -> list[dict[str, str]] | None:
    if not path.exists():
        return None
    with path.open(encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle, **_reader_kwargs())
        return [dict(row) for row in reader]


def render_csv(rows: list[dict[str, str]]) -> str:
    lines = [",".join(COLUMNS)]
    for row in rows:
        lines.append(",".join(_encode_field(row.get(column, "")) for column in COLUMNS))
    return "\n".join(lines) + "\n"


def exceeds_letterboxd_limit(size_bytes: int) -> bool:
    return size_bytes >= LETTERBOXD_LIMIT_BYTES


def _write(handle, rows: list[dict[str, str]]) -> None:
    handle.write(render_csv(rows))


def _encode_field(value: str) -> str:
    """Quote fields that contain commas or quotes, and escape quotes with a backslash.

    Letterboxd rejects a space after the delimiting comma and asks for backslash
    escapes inside quoted text.
    """
    if any(char in value for char in ",\"\r\n"):
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return value


def _reader_kwargs() -> dict:
    return {
        "delimiter": ",",
        "quotechar": '"',
        "doublequote": False,
        "escapechar": "\\",
    }
