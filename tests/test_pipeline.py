from pathlib import Path

from br2lb.letterboxd import read_letterboxd

ROOT = Path(__file__).resolve().parents[1]
from br2lb.models import MovieDetails
from br2lb.pipeline import generate
from tests.export_factory import write_export
from tests.fake_tmdb import FakeTMDb

LISTS = """
lists:
  - name: "Filmer under 100 minuter"
    filename: under-100-minutes.csv
    rules:
      max_runtime: 99
    exclude:
      - tmdb_id: 100
  - name: "Filmer på Blu-ray"
    filename: bluray.csv
    rules:
      formats: [bluray]
  - name: "Filmer på 4K UHD"
    filename: 4k.csv
    rules:
      formats: [4k]
  - name: "Drama"
    filename: drama.csv
    rules:
      genres:
        include: [Drama]
  - name: "Tvingad"
    filename: forced.csv
    rules:
      max_runtime: 99
    include:
      - tmdb_id: 550
      - tmdb_id: 100
    exclude:
      - tmdb_id: 100
"""

BOXES = """
not_box_sets:
  - "Two Disc Special"
sets:
  "007: The Daniel Craig 5-Film Collection 4K":
    notes: "Craig"
    films:
      - title: "Casino Royale"
        year: 2006
      - title: "Quantum of Solace"
        year: 2008
"""

ROWS = [
    {"Title": "007: The Daniel Craig 5-Film Collection 4K", "Blu-ray discs": "10", "Release date": "June 6 2022"},
    {"Title": "1917 4K", "Blu-ray discs": "1", "Release date": "June 24 2020"},
    {"Title": "42", "Blu-ray discs": "1", "Release date": "August 14 2013"},
    {"Title": "Blackhat 4K", "Blu-ray discs": "1"},
    {"Title": "The Hireling", "Blu-ray discs": "1", "Date added": ""},
    {"Title": "Fight Club", "Blu-ray discs": "1", "Release date": "October 1 1999"},
    {"Title": "Fight Club 4K", "Blu-ray discs": "2", "Release date": "January 1 2020"},
    {"Title": "A Real Short", "Blu-ray discs": "1"},
    {"Title": "Two Disc Special", "Blu-ray discs": "2"},
    {"Title": "Mystery Collection", "Blu-ray discs": "4"},
    {"Title": "Some Show Season 1", "Blu-ray discs": "3"},
    {"Title": "Unknown Discs", "Blu-ray discs": "-1", "Release date": "December 31 1969"},
    {"Title": "DVD Only", "Blu-ray discs": "0", "DVD discs": "1"},
    {"Title": "No Runtime Known", "Blu-ray discs": "1"},
]


def _movie(tmdb_id, title, year, runtime, genres, directors):
    return MovieDetails(tmdb_id, f"tt{tmdb_id}", title, title, year, runtime, genres, directors)


def _client() -> FakeTMDb:
    fake = FakeTMDb()
    fake.add(_movie(36557, "Casino Royale", 2006, 144, ["Action"], ["Martin Campbell"]), [("Casino Royale", 2006)])
    fake.add(_movie(10764, "Quantum of Solace", 2008, 106, ["Action"], ["Marc Forster"]), [("Quantum of Solace", 2008)])
    fake.add(_movie(530915, "1917", 2019, 119, ["War", "Drama"], ["Sam Mendes"]), [("1917", None)])
    fake.add(_movie(14077, "42", 2013, 128, ["Drama"], ["Brian Helgeland"]), [("42", None)])
    fake.add(_movie(201, "Blackhat", 2015, 133, ["Crime"], ["Michael Mann"]), [("Blackhat", None)])
    fake.add(_movie(44000, "The Hireling", 1973, 95, ["Drama"], ["Alan Bridges"]), [("The Hireling", None)])
    fake.add(_movie(550, "Fight Club", 1999, 139, ["Drama"], ["David Fincher"]), [("Fight Club", None)])
    fake.add(_movie(100, "A Real Short", 2010, 80, ["Comedy"], ["Ada Short"]), [("A Real Short", None)])
    fake.add(_movie(101, "Two Disc Special", 2010, 90, ["Thriller"], ["Bo Disc"]), [("Two Disc Special", None)])
    fake.add(_movie(102, "Unknown Discs", 2001, 70, ["Drama"], ["Cee Unknown"]), [("Unknown Discs", None)])
    fake.add(_movie(103, "DVD Only", 2002, 70, ["Comedy"], ["Dee Vee"]), [("DVD Only", None)])
    fake.add(_movie(104, "No Runtime Known", 2003, None, ["Drama"], ["Evan None"]), [("No Runtime Known", None)])
    return fake


def _write_configs(tmp_path: Path) -> dict[str, Path]:
    export = tmp_path / "export.csv"
    write_export(export, ROWS)
    lists = tmp_path / "lists.yaml"
    boxes = tmp_path / "box.yaml"
    overrides = tmp_path / "overrides.yaml"
    lists.write_text(LISTS, encoding="utf-8")
    boxes.write_text(BOXES, encoding="utf-8")
    overrides.write_text("overrides: {}\nskip: []\n", encoding="utf-8")
    return {
        "export": export,
        "lists": lists,
        "boxes": boxes,
        "overrides": overrides,
        "cache": tmp_path / "cache.json",
        "output": tmp_path / "output",
    }


def _titles(path: Path) -> list[str]:
    rows = read_letterboxd(path)
    assert rows is not None
    return [row["Title"] for row in rows]


def test_generate_keeps_every_disc_copy(tmp_path: Path):
    paths = _write_configs(tmp_path)
    # A previous Blu-ray list, so the diff has something to remove.
    bluray = paths["output"] / "bluray.csv"
    bluray.parent.mkdir(parents=True)
    bluray.write_text(
        "tmdbID,imdbID,Title,Year,Directors\n"
        "14077,tt14077,42,2013,Brian Helgeland\n"
        "999,tt999,Ghost Film,1990,A Director\n",
        encoding="utf-8",
    )
    fake = _client()
    generate(client=fake, refresh_unmatched=False, **_kwargs(paths))

    under = _titles(paths["output"] / "under-100-minutes.csv")
    assert under == ["DVD Only", "The Hireling", "Two Disc Special", "Unknown Discs"]
    assert "A Real Short" not in under
    assert "Fight Club" not in under

    bluray_titles = _titles(paths["output"] / "bluray.csv")
    assert bluray_titles.count("Fight Club") == 1
    assert "42" in bluray_titles
    assert "1917" not in bluray_titles
    assert "Casino Royale" not in bluray_titles
    assert "DVD Only" not in bluray_titles
    assert "Mystery Collection" not in bluray_titles

    uhd = _titles(paths["output"] / "4k.csv")
    assert uhd.count("Fight Club") == 1
    assert "Casino Royale" in uhd
    assert "Quantum of Solace" in uhd
    assert "1917" in uhd
    assert "Blackhat" in uhd
    assert "The Hireling" not in uhd

    drama = _titles(paths["output"] / "drama.csv")
    assert drama.count("Fight Club") == 1
    assert "1917" in drama
    assert "No Runtime Known" in drama
    assert "A Real Short" not in drama
    assert "Quantum of Solace" not in drama

    forced = _titles(paths["output"] / "forced.csv")
    # include adds both Fight Club copies despite the runtime rule.
    assert forced == [
        "DVD Only",
        "Fight Club",
        "The Hireling",
        "Two Disc Special",
        "Unknown Discs",
    ]
    assert "A Real Short" not in forced

    fight = next(row for row in read_letterboxd(paths["output"] / "bluray.csv") or [] if row["Title"] == "Fight Club")
    assert fight["Review"] == "1x Blu-ray, 1x 4K"
    fight_4k = next(row for row in read_letterboxd(paths["output"] / "4k.csv") or [] if row["Title"] == "Fight Club")
    assert fight_4k["Review"] == "1x Blu-ray, 1x 4K"
    single = next(row for row in read_letterboxd(paths["output"] / "bluray.csv") or [] if row["Title"] == "42")
    assert single["Review"] == ""
    assert fight["tmdbID"] == "550"
    assert fight["imdbID"] == "tt550"
    assert fight["Year"] == "1999"
    assert fight["Directors"] == "David Fincher"

    diff = (paths["output"] / "reports" / "bluray.diff.md").read_text(encoding="utf-8")
    assert "Ghost Film" in diff.split("## Borttagna")[1]
    assert "Fight Club" in diff.split("## Borttagna")[0]

    summary = (paths["output"] / "reports" / "summary.md").read_text(encoding="utf-8")
    assert "No Runtime Known" in summary
    assert "Letterboxd slår ihop" not in summary
    counts = {}
    for line in summary.splitlines():
        if line.startswith("- ") and ": " in line:
            label, value = line[2:].split(": ", 1)
            if value.isdigit():
                counts[label] = int(value)
    assert counts["Matchade filmer"] + counts["Omatchade"] == counts["Filmer efter box-split"]
    suspected = (paths["output"] / "reports" / "suspected-box-sets.md").read_text(encoding="utf-8")
    pattern = suspected.split("## Ser ut som en box")[1].split("## Flera skivor")[0]
    discs_only = suspected.split("## Flera skivor")[1].split("## TV")[0]
    assert "Mystery Collection" in pattern
    assert "007" not in pattern
    assert "Fight Club 4K" in discs_only
    assert "Two Disc Special" not in discs_only
    assert "Some Show Season 1" in suspected.split("## TV")[1]
    unmatched = (paths["output"] / "reports" / "unmatched.md").read_text(encoding="utf-8")
    assert "Mystery Collection" in unmatched

    # Fight Club is owned twice but searched once. The disc date is not a year hint.
    assert fake.search_calls.count(("Fight Club", None)) == 1
    assert ("1917", 2020) not in fake.search_calls
    assert ("1917", None) in fake.search_calls

    fake.search_calls.clear()
    fake.movie_calls.clear()
    generate(client=fake, refresh_unmatched=False, **_kwargs(paths))
    assert fake.search_calls == []
    assert fake.movie_calls == []
    second_diff = (paths["output"] / "reports" / "bluray.diff.md").read_text(encoding="utf-8")
    assert "- Tillagda: 0" in second_diff
    assert "- Borttagna: 0" in second_diff

    fake.search_calls.clear()
    generate(client=fake, refresh_unmatched=True, **_kwargs(paths))
    assert fake.search_calls == [("Mystery Collection", None)]


def test_override_skips_search(tmp_path: Path):
    export = tmp_path / "export.csv"
    write_export(export, [{"Title": "Calendar", "Blu-ray discs": "1"}])
    lists = tmp_path / "lists.yaml"
    lists.write_text(
        """
lists:
  - name: All
    filename: all.csv
    rules: {}
""",
        encoding="utf-8",
    )
    boxes = tmp_path / "box.yaml"
    boxes.write_text("sets: {}\nnot_box_sets: []\n", encoding="utf-8")
    overrides = tmp_path / "overrides.yaml"
    overrides.write_text("overrides:\n  Calendar: 10573\nskip: []\n", encoding="utf-8")
    fake = FakeTMDb()
    fake.add(
        _movie(10573, "Calendar", 1993, 74, ["Drama"], ["Atom Egoyan"]),
        [],
    )
    output = tmp_path / "output"
    generate(
        export_path=export,
        lists_path=lists,
        box_sets_path=boxes,
        overrides_path=overrides,
        cache_path=tmp_path / "cache.json",
        output_dir=output,
        client=fake,
    )
    assert fake.search_calls == []
    assert _titles(output / "all.csv") == ["Calendar"]
    assert read_letterboxd(output / "all.csv")[0]["tmdbID"] == "10573"


def test_override_runtime_replaces_missing_tmdb_runtime(tmp_path: Path):
    export = tmp_path / "export.csv"
    write_export(export, [{"Title": "Villa Vennely", "Blu-ray discs": "1"}])
    lists = tmp_path / "lists.yaml"
    lists.write_text(
        """
lists:
  - name: Short
    filename: short.csv
    rules:
      max_runtime: 99
""",
        encoding="utf-8",
    )
    boxes = tmp_path / "box.yaml"
    boxes.write_text("sets: {}\nnot_box_sets: []\n", encoding="utf-8")
    overrides = tmp_path / "overrides.yaml"
    overrides.write_text(
        'overrides:\n  "Villa Vennely": [308896, 92]\nskip: []\n',
        encoding="utf-8",
    )
    fake = FakeTMDb()
    fake.add(
        _movie(308896, "Villa Vennely", 1964, None, ["Comedy"], ["Poul Nyrup"]),
        [],
    )
    output = tmp_path / "output"
    generate(
        export_path=export,
        lists_path=lists,
        box_sets_path=boxes,
        overrides_path=overrides,
        cache_path=tmp_path / "cache.json",
        output_dir=output,
        client=fake,
    )
    assert _titles(output / "short.csv") == ["Villa Vennely"]


def test_shipped_overrides_ignore_year_window_and_ambiguous_hits(tmp_path: Path):
    """A chosen id is fetched directly, so a year or candidate count cannot reject it."""
    from br2lb.match import choose
    from br2lb.models import SearchHit

    year_rejected = choose(
        [SearchHit(113255, "Huie's Sermon", "Huie's Sermon", 1983, 19)],
        "Huie's Sermon",
        1980,
    )
    assert year_rejected.hit is None
    ambiguous = choose(
        [
            SearchHit(21407, "The Collector", "The Collector", 2009, 1778),
            SearchHit(42740, "The Collector", "The Collector", 1965, 236),
        ],
        "The Collector",
        None,
    )
    assert ambiguous.status == "ambiguous"

    export = tmp_path / "export.csv"
    write_export(
        export,
        [
            {"Title": "Ben-Hur 4K", "Blu-ray discs": "1"},
            {"Title": "The Collector", "Blu-ray discs": "1"},
            {"Title": "The Werner Herzog Collection", "Blu-ray discs": "18"},
        ],
    )
    lists = tmp_path / "lists.yaml"
    lists.write_text(
        """
lists:
  - name: All
    filename: all.csv
    rules: {}
""",
        encoding="utf-8",
    )
    boxes = tmp_path / "box.yaml"
    boxes.write_text(
        """
sets:
  "The Werner Herzog Collection":
    films:
      - title: "Huie's Sermon"
        year: 1980
""",
        encoding="utf-8",
    )
    fake = FakeTMDb()
    fake.add(
        _movie(665, "Ben-Hur", 1959, 212, ["Adventure"], ["William Wyler"]),
        [("Ben-Hur", None)],
    )
    fake.add(
        _movie(271969, "Ben-Hur", 2016, 125, ["Adventure"], ["Timur Bekmambetov"]),
        [("Ben-Hur", None)],
    )
    fake.add(
        _movie(42740, "The Collector", 1965, 119, ["Drama"], ["William Wyler"]),
        [("The Collector", None)],
    )
    fake.add(
        _movie(21407, "The Collector", 2009, 90, ["Horror"], ["Marcus Dunstan"]),
        [("The Collector", None)],
    )
    fake.add(
        _movie(113255, "Huie's Sermon", 1983, 40, ["Documentary"], ["Werner Herzog"]),
        [("Huie's Sermon", 1980), ("Huie's Sermon", None)],
    )
    output = tmp_path / "output"
    generate(
        export_path=export,
        lists_path=lists,
        box_sets_path=boxes,
        overrides_path=ROOT / "config" / "overrides.yaml",
        cache_path=tmp_path / "cache.json",
        output_dir=output,
        client=fake,
    )
    assert fake.search_calls == []
    rows = {row["Title"]: row["tmdbID"] for row in read_letterboxd(output / "all.csv")}
    assert rows == {
        "Ben-Hur": "665",
        "Huie's Sermon": "113255",
        "The Collector": "42740",
    }


def _kwargs(paths: dict[str, Path]) -> dict:
    return {
        "export_path": paths["export"],
        "lists_path": paths["lists"],
        "box_sets_path": paths["boxes"],
        "overrides_path": paths["overrides"],
        "cache_path": paths["cache"],
        "output_dir": paths["output"],
    }
