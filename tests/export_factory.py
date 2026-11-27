import csv
import io
from pathlib import Path

from br2lb.parser import HEADER_WITHOUT_ASIN, parse_export_text


def export_text(rows: list[dict[str, str]]) -> str:
    """Header without ASIN, data rows with ASIN, matching the blu-ray.com quirk."""
    full = HEADER_WITHOUT_ASIN[:5] + ["ASIN"] + HEADER_WITHOUT_ASIN[5:]
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(HEADER_WITHOUT_ASIN)
    for row in rows:
        values = {name: "" for name in full}
        values.update(row)
        writer.writerow([values[name] for name in full])
    return buffer.getvalue()


def parse_rows(rows: list[dict[str, str]]):
    return parse_export_text(export_text(rows))


def write_export(path: Path, rows: list[dict[str, str]]) -> None:
    path.write_text(export_text(rows), encoding="utf-8")
