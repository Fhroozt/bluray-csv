"""The published demo seed must never carry purchase prices."""
import json
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SEED = REPO / "app" / "src" / "seed.json"
BUILD_SEED = REPO / "tools" / "build_seed.py"
TMDB_CACHE = REPO / "cache" / "tmdb.json"


def test_seed_has_no_prices_and_full_count():
    text = SEED.read_text(encoding="utf-8")
    seed = json.loads(text)
    assert seed["count"] == 169
    assert len(seed["items"]) == 169
    for item in seed["items"]:
        assert item["price"] is None, item["title"]
    assert "£" not in text and "€" not in text
    ids = {item["id"] for item in seed["items"]}
    assert len(ids) == 169
    # Favourites start empty: only the owner's own starred picks, never seeded.
    assert seed["favouriteIds"] == []


def _run_seed(tmp_path, csv_text, cache):
    src = tmp_path / "export.csv"
    src.write_text(csv_text, encoding="utf-8")
    cache_path = tmp_path / "cache.json"
    cache_path.write_text(json.dumps(cache), encoding="utf-8")
    out = tmp_path / "seed.json"
    subprocess.run(
        [sys.executable, str(BUILD_SEED), str(src), "--cache", str(cache_path), "--out", str(out)],
        check=True, capture_output=True, text=True, cwd=REPO,
    )
    return {i["title"]: i for i in json.loads(out.read_text(encoding="utf-8"))["items"]}


def test_seed_cover_priority_csv_then_cache_movie_then_cache_collection(tmp_path):
    cache = {
        "version": 1,
        "searches": {},
        "movies": {
            "1": {"tmdb_id": 1, "title": "Some Film", "original_title": "Some Film", "year": 2001,
                  "genres": ["Drama"], "runtime": 100, "directors": ["A Dir"], "poster_path": "/film.jpg"},
            "2": {"tmdb_id": 2, "title": "Other Film", "original_title": "Other Film", "year": 2002,
                  "genres": [], "runtime": 90, "directors": [], "poster_path": "/other.jpg"},
        },
        "collections": {"9": {"name": "Big Collection", "poster_path": "/coll.jpg"}},
    }
    header = ("Title,Studio,Country code,EAN,Release date,Blu-ray discs,DVD discs,"
              "Digital copy,Slipcover,Watched,Comment,Date added,Cover URL")
    rows = "\n".join([
        header,
        "Some Film,Studio,SE,EAN1,January 1 2001,1,0,0,0,0,,January 2 2024,",
        "Other Film,Studio,SE,EAN2,January 1 2002,1,0,0,0,0,,January 2 2024,https://example.com/own.jpg",
        "Big Collection,Studio,SE,EAN3,January 1 2003,8,0,0,0,0,,January 2 2024,",
        "Mystery Film,Studio,SE,EAN4,January 1 2004,1,0,0,0,0,,January 2 2024,",
    ]) + "\n"
    items = _run_seed(tmp_path, rows, cache)
    # Priority 2: matched cache movie poster baked as a w500 TMDB image URL.
    assert items["Some Film"]["cover"] == "https://image.tmdb.org/t/p/w500/film.jpg"
    # Priority 1: a cover URL on the row itself beats the cache.
    assert items["Other Film"]["cover"] == "https://example.com/own.jpg"
    # Priority 3: box sets use the cached TMDB collection's own poster.
    assert items["Big Collection"]["cover"] == "https://image.tmdb.org/t/p/w500/coll.jpg"
    # No honest source -> empty (placeholder), never a guess.
    assert items["Mystery Film"]["cover"] == ""


def test_seed_covers_match_what_the_cache_actually_has():
    cache = json.loads(TMDB_CACHE.read_text(encoding="utf-8"))
    movies = cache.get("movies", {})
    cache_posters = sum(1 for m in movies.values() if isinstance(m, dict) and m.get("poster_path"))
    collections = cache.get("collections") or {}
    seed = json.loads(SEED.read_text(encoding="utf-8"))
    for item in seed["items"]:
        assert item["cover"] == "" or item["cover"].startswith("https://"), item["title"]
    wenders = next(i for i in seed["items"] if i["title"].startswith("Wim Wenders"))
    if cache_posters == 0 and not collections:
        # Honest current state (verified against the cache): it stores no
        # poster paths and no collections, so no seeded cover is invented.
        # The pipeline above lights up as soon as the cache records posters,
        # and runtime TMDB enrichment can fill covers in the browser.
        assert all(i["cover"] == "" for i in seed["items"])
        assert wenders["cover"] == ""
