#!/usr/bin/env python3
"""Build the web app's sanitized demo seed from a blu-ray.com CSV export.

Usage:
    python3 tools/build_seed.py <export.csv> [--cache cache/tmdb.json] [--out app/src/seed.json]

Privacy rule: purchase prices (and price comments / retailer) are dropped
entirely. The written seed contains ``"price": null`` for every entry so the
stripping is auditable, never a number.

Enrichment: when the repo's TMDb cache (``cache/tmdb.json``, written by the
br2lb pipeline) is available, a disc whose stripped title matches exactly one
cached film inherits that film's year, genres, runtime and directors. Box
sets and ambiguous titles are left unenriched rather than guessing. The
disc's own release date is kept separate as ``releaseDate`` -- it is not the
film year.

Covers: a cover URL is baked in only from an honest source, in priority
order -- (1) a cover/poster/image URL column on the export row itself,
(2) ``poster_path`` on the matched cached movie, (3) ``poster_path`` on a
cached TMDB collection whose normalized name matches the set title. The
repo cache currently stores no poster paths, so seeded covers stay empty
until the cache records them; nothing is guessed or hotlinked from
blu-ray.com. Image URL = https://image.tmdb.org/t/p/w500<poster_path>.

Entry ids use FNV-1a over UTF-8 (replicated in app/src/lib/model.js) so an
import of the same file in the browser lands on the same ids.
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import re
import unicodedata
from pathlib import Path
from urllib.parse import urlparse

_4K_RE = re.compile(r"\s+4K\s*$", re.IGNORECASE)
_SET_RE = re.compile(
    r"\b(collections?|trilog(?:y|ies)|antholog(?:y|ies)|films?\s+by|"
    r"\d+\s*-\s*films?|chapters|sagas?|box\s*sets?|boxsets?|coffrets?|"
    r"double\s+features?|triple\s+features?|complete\s+\d+|ultimate\s+collection)\b",
    re.IGNORECASE,
)


def fnv1a(text: str) -> str:
    h = 0x811C9DC5
    for b in text.encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return format(h, "08x")


def stable_id(title: str, studio: str, ean: str, upc: str, asin: str, release_date: str) -> str:
    key = ean or upc or asin or f"{title}|{studio}|{release_date}"
    return "d-" + fnv1a(key)


def strip_4k(title: str) -> str:
    return _4K_RE.sub("", title).strip()


def detect_format(title: str, bluray_discs: int, dvd_discs: int) -> str:
    if _4K_RE.search(title):
        return "4K UHD"
    if bluray_discs == 0 and dvd_discs > 0:
        return "DVD"
    return "Blu-ray"


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKD", strip_4k(text))
    text = "".join(c for c in text if not unicodedata.combining(c)).casefold()
    text = text.replace("\u2019", "'").replace("`", "'").replace("'", "")
    text = text.replace("&", " and ")
    text = re.sub(r"[^a-z0-9]+", " ", text).strip()
    text = re.sub(r"\s+", " ", text)
    for article in ("the ", "a ", "an "):
        if text.startswith(article):
            return text[len(article):]
    return text


TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p/w500"
_COVER_KEYS = {"cover", "coverurl", "coverimage", "poster", "posterurl", "image", "imageurl", "artwork", "pictureurl"}


def _norm_key(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFKD", text or "").lower())


def valid_cover_url(value: str) -> str:
    url = (value or "").strip()
    if not url:
        return ""
    try:
        parsed = urlparse(url)
    except ValueError:
        return ""
    return url if parsed.scheme in ("http", "https") and parsed.netloc else ""


def tmdb_image_url(poster_path: str) -> str:
    path = (poster_path or "").strip()
    if not path:
        return ""
    if path.startswith(("http://", "https://")):
        return valid_cover_url(path)
    return TMDB_IMAGE_BASE + (path if path.startswith("/") else "/" + path)


def cover_from_row(row: dict[str, str]) -> str:
    """Priority 1: a cover URL carried on the exported/imported row itself."""
    for key, value in row.items():
        if _norm_key(key) in _COVER_KEYS:
            url = valid_cover_url(value)
            if url:
                return url
    return ""


def build_collection_index(cache: dict) -> dict[str, dict]:
    """Normalized collection name -> cached TMDB collection entry (poster_path).

    Supports the shapes a future cache may use: ``collections`` as a dict of
    id -> {name|title, poster_path} or as a list of such entries. The current
    cache has no collections (and no poster paths at all).
    """
    index: dict[str, dict] = {}
    raw = cache.get("collections") if isinstance(cache, dict) else None
    entries = raw.values() if isinstance(raw, dict) else raw if isinstance(raw, list) else []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        for name in (entry.get("name", ""), entry.get("title", "")):
            key = normalize(name)
            if key:
                index.setdefault(key, entry)
    return index


def parse_count(value: str) -> int:
    try:
        n = int(value.strip())
    except (ValueError, AttributeError):
        return 0
    return n if n >= 0 else 0


def read_export(path: Path) -> list[dict[str, str]]:
    text = path.read_text(encoding="utf-8-sig")
    reader = csv.reader(io.StringIO(text, newline=""))
    rows = [r for r in reader if any(c.strip() for c in r)]
    header = [c.strip() for c in rows[0]]
    out = []
    for row in rows[1:]:
        cells = [c.strip() for c in row]
        names = list(header)
        # blu-ray.com bug: header omits ASIN, data rows include it after EAN.
        if "ASIN" not in names and len(cells) == len(names) + 1 and "EAN" in names:
            at = names.index("EAN") + 1
            names = names[:at] + ["ASIN"] + names[at:]
        cells = (cells + [""] * len(names))[: len(names)]
        out.append(dict(zip(names, cells)))
    return out


def build_index(cache_path: Path) -> dict[str, list[dict]]:
    index: dict[str, list[dict]] = {}
    if not cache_path.exists():
        return index
    movies = json.loads(cache_path.read_text(encoding="utf-8")).get("movies", {})
    for movie in movies.values():
        for key in {normalize(movie.get("title", "")), normalize(movie.get("original_title", ""))}:
            if key:
                index.setdefault(key, []).append(movie)
    return index


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("export_csv", type=Path)
    ap.add_argument("--cache", type=Path, default=Path("cache/tmdb.json"))
    ap.add_argument("--out", type=Path, default=Path("app/src/seed.json"))
    args = ap.parse_args()

    raw_rows = read_export(args.export_csv)
    index = build_index(args.cache)
    collections: dict[str, dict] = {}
    if args.cache.exists():
        collections = build_collection_index(json.loads(args.cache.read_text(encoding="utf-8")))
    items, enriched, ambiguous = [], 0, []
    cover_sources = {"csv": 0, "movie-cache": 0, "collection-cache": 0}
    for row in raw_rows:
        title = row.get("Title", "").strip()
        if not title:
            continue
        bluray = parse_count(row.get("Blu-ray discs", ""))
        dvd = parse_count(row.get("DVD discs", ""))
        entry: dict = {
            "id": stable_id(title, row.get("Studio", ""), row.get("EAN", ""), row.get("UPC", ""), row.get("ASIN", ""), row.get("Release date", "")),
            "title": title,
            "filmTitle": strip_4k(title),
            "format": detect_format(title, bluray, dvd),
            "studio": row.get("Studio", "").strip(),
            "country": row.get("Country code", "").strip().upper(),
            "year": None,
            "releaseDate": row.get("Release date", "").strip(),
            "releaseYear": None,
            "genres": [],
            "director": "",
            "runtime": None,
            "rating": None,
            "cover": cover_from_row(row),
            "price": None,  # purchase prices are stripped from published seed data
            "casing": row.get("Casing", "").strip(),
            "slipcover": (row.get("Slipcover", "") or "").strip() in ("1", "true", "True"),
            "discs": {"bluray": bluray, "dvd": dvd, "digital": parse_count(row.get("Digital copy", ""))},
            "watched": (row.get("Watched", "") or "").strip() in ("1", "true", "True"),
            "comment": row.get("Comment", "").strip(),
            "dateAdded": row.get("Date added", "").strip(),
            "ean": row.get("EAN", "").strip(),
            "upc": row.get("UPC", "").strip(),
            "asin": row.get("ASIN", "").strip(),
            "tmdbId": None,
            "imdbId": "",
            "source": "seed",
        }
        m = re.search(r"(19|20)\d\d", entry["releaseDate"])
        if m:
            entry["releaseYear"] = int(m.group(0))
        if entry["cover"]:
            cover_sources["csv"] += 1

        is_set = bool(_SET_RE.search(title)) or bluray + dvd >= 6
        if is_set and not entry["cover"]:
            # Priority 3: a cached TMDB collection with this exact normalized
            # name carries the set's own poster. Never borrow a member film's.
            coll = collections.get(normalize(entry["filmTitle"]))
            url = tmdb_image_url(coll.get("poster_path", "")) if coll else ""
            if url:
                entry["cover"] = url
                cover_sources["collection-cache"] += 1
        if not is_set:
            candidates = index.get(normalize(title), [])
            unique = {(c.get("tmdb_id"), c.get("year")) for c in candidates}
            if len(unique) == 1 and candidates:
                movie = candidates[0]
                entry["year"] = movie.get("year")
                entry["genres"] = movie.get("genres") or []
                entry["runtime"] = movie.get("runtime")
                entry["director"] = ", ".join(movie.get("directors") or [])
                entry["tmdbId"] = movie.get("tmdb_id")
                entry["imdbId"] = movie.get("imdb_id") or ""
                if not entry["cover"]:
                    # Priority 2: the matched cached movie's own poster.
                    url = tmdb_image_url(movie.get("poster_path", ""))
                    if url:
                        entry["cover"] = url
                        cover_sources["movie-cache"] += 1
                enriched += 1
            elif len(unique) > 1:
                ambiguous.append(title)
        items.append(entry)

    # Favourites are the owner's own picks only — never seeded/auto-populated.
    favourites: list[str] = []
    seed = {
        "demo": True,
        "generatedFrom": args.export_csv.name,
        "note": "Sanitized demo seed: purchase prices stripped. Replace it in the app with Import (your own blu-ray.com .csv or .xlsx), or use Add title to start from empty.",
        "count": len(items),
        "items": items,
        "favouriteIds": favourites,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(seed, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {args.out}: {len(items)} items, {enriched} enriched, {len(favourites)} default favourites")
    print(f"covers: {sum(cover_sources.values())} (csv {cover_sources['csv']}, cache movie {cover_sources['movie-cache']}, cache collection {cover_sources['collection-cache']})")
    if ambiguous:
        print("ambiguous (left unenriched):", "; ".join(ambiguous))
    unenriched = [it["title"] for it in items if it["year"] is None]
    print(f"without film year: {len(unenriched)}")
    for t in unenriched:
        print("  -", t)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
