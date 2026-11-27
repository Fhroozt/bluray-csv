from pathlib import Path

from br2lb.boxsets import expand_discs, load_box_sets
from br2lb.parser import parse_export
from br2lb.titles import tv_reason
from tests.export_factory import parse_rows

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = Path(__file__).parent / "fixtures" / "export_sample.csv"

BOX_YAML = """
not_box_sets:
  - "Two Disc Special"
sets:
  "Ocean's Trilogy 4K":
    uncertain: false
    notes: "Soderbergh"
    films:
      - title: "Ocean's Eleven"
        year: 2001
      - title: "Ocean's Twelve"
        year: 2004
        format: bluray
  "A TV Season Box":
    skip: true
    reason: "TV-säsong"
    films: []
"""


def test_real_sample_expands_the_craig_set_and_ignores_the_disc_date():
    discs = parse_export(FIXTURE)
    expansion = expand_discs(discs, load_box_sets(ROOT / "config" / "box_sets.yaml"), {})
    craig = [
        film
        for film in expansion.films
        if film.source_title.startswith("007: The Daniel Craig")
    ]
    assert [film.query_title for film in craig] == [
        "Casino Royale",
        "Quantum of Solace",
        "Skyfall",
        "Spectre",
        "No Time to Die",
    ]
    assert {film.format for film in craig} == {"4k"}
    assert {film.year for film in craig} == {2006, 2008, 2012, 2015, 2021}

    film_1917 = next(film for film in expansion.films if film.query_title == "1917")
    assert film_1917.year is None
    assert film_1917.format == "4k"
    assert film_1917.from_box_set is False
    assert not any(item.title.startswith("007") for item in expansion.suspected)
    assert "007: The Daniel Craig 5-Film Collection 4K" not in expansion.unused_sets(
        load_box_sets(ROOT / "config" / "box_sets.yaml")
    )


def test_curly_apostrophe_matches_the_map_and_format_can_be_overridden(tmp_path: Path):
    path = tmp_path / "box.yaml"
    path.write_text(BOX_YAML, encoding="utf-8")
    config = load_box_sets(path)
    discs = parse_rows(
        [
            {
                "Title": "Ocean\u2019s Trilogy 4K",
                "Blu-ray discs": "3",
                "Release date": "June 1 2024",
            },
            {
                "Title": "Mystery Collection",
                "Blu-ray discs": "4",
                "Release date": "June 1 2020",
            },
            {
                "Title": "Two Disc Special",
                "Blu-ray discs": "2",
            },
            {
                "Title": "Fight Club 4K",
                "Blu-ray discs": "2",
            },
            {
                "Title": "Some Show Season 1",
                "Blu-ray discs": "3",
            },
            {
                "Title": "A TV Season Box",
                "Blu-ray discs": "4",
            },
            {
                "Title": "Unknown Discs",
                "Blu-ray discs": "-1",
                "Release date": "December 31 1969",
            },
        ]
    )
    expansion = expand_discs(discs, config, {})
    oceans = [film for film in expansion.films if film.source_title.startswith("Ocean")]
    assert [film.query_title for film in oceans] == ["Ocean's Eleven", "Ocean's Twelve"]
    assert oceans[0].format == "4k"
    assert oceans[1].format == "bluray"
    assert oceans[0].year == 2001
    assert all(film.year is None or film.from_box_set for film in expansion.films)

    suspected = {item.title: item.reasons for item in expansion.suspected}
    assert "Mystery Collection" in suspected
    assert "collection" in suspected["Mystery Collection"]
    assert "multiple discs" in suspected["Mystery Collection"]
    assert suspected["Fight Club 4K"] == ["multiple discs"]
    assert "Two Disc Special" not in suspected
    assert "Unknown Discs" not in suspected
    assert "Some Show Season 1" not in suspected
    assert "A TV Season Box" not in suspected
    assert {item.title for item in expansion.skipped} == {"Some Show Season 1", "A TV Season Box"}
    assert tv_reason("Some Show Season 1") == "season"


def test_unused_map_key_is_reported(tmp_path: Path):
    path = tmp_path / "box.yaml"
    path.write_text(
        """
sets:
  "Not In The Export":
    films:
      - title: "Missing"
        year: 1999
""",
        encoding="utf-8",
    )
    discs = parse_rows([{"Title": "Fight Club", "Blu-ray discs": "1"}])
    expansion = expand_discs(discs, load_box_sets(path), {})
    assert expansion.unused_sets(load_box_sets(path)) == ["Not In The Export"]
    assert expansion.films[0].query_title == "Fight Club"
    assert expansion.films[0].year is None


def test_uncertain_short_stays_when_the_disc_count_is_lower(tmp_path: Path):
    path = tmp_path / "box.yaml"
    path.write_text(
        """
sets:
  "Director Collection":
    notes: "Kortfilmen är inte bekräftad på skivan."
    films:
      - title: "Feature"
        year: 1990
      - title: "Maybe Short"
        year: 1991
        tmdb_id: 12
        uncertain: true
""",
        encoding="utf-8",
    )
    config = load_box_sets(path)
    short = config.find("Director Collection")
    assert short is not None
    assert short.films[1].uncertain is True
    discs = parse_rows([{"Title": "Director Collection", "Blu-ray discs": "1"}])
    expansion = expand_discs(discs, config, {})
    assert [film.query_title for film in expansion.films] == ["Feature", "Maybe Short"]
    assert expansion.films[1].tmdb_id == 12

    from br2lb.boxresolve import render_box_review

    report = render_box_review(config, [])
    assert "Maybe Short" in report
    assert "Filmer markerade som osäkra" in report


def test_user_skip_list_beats_a_mapped_set(tmp_path: Path):
    path = tmp_path / "box.yaml"
    path.write_text(BOX_YAML, encoding="utf-8")
    discs = parse_rows([{"Title": "Ocean's Trilogy 4K", "Blu-ray discs": "3"}])
    expansion = expand_discs(discs, load_box_sets(path), {"ocean's trilogy 4k": "skip"})
    assert expansion.films == []
    assert expansion.skipped[0].title == "Ocean's Trilogy 4K"
