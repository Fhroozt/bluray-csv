"""The published demo seed must never carry purchase prices."""
import json
from pathlib import Path

SEED = Path(__file__).resolve().parent.parent / "app" / "src" / "seed.json"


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
