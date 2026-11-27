from __future__ import annotations

import csv
import io
from pathlib import Path

from br2lb.models import ConfigError, Disc
from br2lb.titles import detect_format

# Official blu-ray.com header. Data rows insert ASIN after EAN and do not
# mention it in the header.
HEADER_WITHOUT_ASIN = [
    "Title",
    "Studio",
    "Country code",
    "UPC",
    "EAN",
    "Release date",
    "Slipcover",
    "Casing",
    "Memorabilia",
    "Blu-ray discs",
    "DVD discs",
    "Digital copy",
    "Date added",
    "Watched",
    "Comment",
    "Retailer",
    "Price",
    "Price comment",
]

CANONICAL = {name.casefold(): name for name in [*HEADER_WITHOUT_ASIN, "ASIN"]}


class ParseError(ConfigError):
    pass


def parse_export(path: Path) -> list[Disc]:
    if not path.exists():
        raise ParseError(
            f"Export file not found: {path}\n"
            "Export the collection from blu-ray.com "
            "(Collection → Export → Export as CSV instead) "
            "and save it as data/export.csv."
        )
    try:
        text = path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ParseError(f"{path} is not valid UTF-8: {exc}") from exc
    return parse_export_text(text, source=str(path))


def parse_export_text(text: str, source: str = "export") -> list[Disc]:
    reader = csv.reader(io.StringIO(text, newline=""))
    try:
        header_row = next(reader)
    except StopIteration as exc:
        raise ParseError(f"{source} is empty.") from exc

    header = _canonical_header(header_row, source)
    if "Title" not in header:
        raise ParseError(f"{source} has no Title column.")

    discs: list[Disc] = []
    for offset, row in enumerate(reader, start=2):
        if not row or all(not cell.strip() for cell in row):
            continue
        aligned = _align_row(header, row, source, offset)
        title = aligned.get("Title", "").strip()
        if not title:
            continue
        bluray = _parse_count(aligned.get("Blu-ray discs", ""))
        dvd = _parse_count(aligned.get("DVD discs", ""))
        discs.append(
            Disc(
                title=title,
                studio=aligned.get("Studio", "").strip(),
                country=aligned.get("Country code", "").strip(),
                release_date=aligned.get("Release date", "").strip(),
                date_added=aligned.get("Date added", "").strip(),
                bluray_discs=bluray,
                dvd_discs=dvd,
                format=detect_format(title, bluray, dvd),
                asin=aligned.get("ASIN", "").strip(),
                line_number=offset,
                ean=aligned.get("EAN", "").strip(),
                upc=aligned.get("UPC", "").strip(),
            )
        )
    return discs


def _canonical_header(row: list[str], source: str) -> list[str]:
    names: list[str] = []
    for cell in row:
        label = cell.strip().lstrip("\ufeff")
        canonical = CANONICAL.get(label.casefold())
        if canonical is None:
            raise ParseError(f"{source} has an unknown column {label!r}.")
        names.append(canonical)
    return names


def _align_row(header: list[str], row: list[str], source: str, line_number: int) -> dict[str, str]:
    names = list(header)
    cells = [cell.strip() for cell in row]
    if "ASIN" not in names and len(cells) == len(names) + 1:
        try:
            ean_at = names.index("EAN")
        except ValueError as exc:
            raise ParseError(
                f"{source} line {line_number} has an extra field but no EAN column "
                "to place ASIN after."
            ) from exc
        names = names[: ean_at + 1] + ["ASIN"] + names[ean_at + 1 :]
    if len(cells) != len(names):
        raise ParseError(
            f"{source} line {line_number} has {len(cells)} fields; "
            f"expected {len(names)} ({', '.join(names)})."
        )
    return dict(zip(names, cells, strict=True))


def _parse_count(value: str) -> int | None:
    text = value.strip()
    if not text:
        return None
    try:
        number = int(text)
    except ValueError:
        return None
    # The export uses -1 as "unknown" on some numeric columns.
    if number < 0:
        return None
    return number
