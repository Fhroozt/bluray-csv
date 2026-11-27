from pathlib import Path

from br2lb.boxsets import load_box_sets
from br2lb.lists import load_lists, load_overrides
from br2lb.titles import normalize_key

ROOT = Path(__file__).resolve().parents[1]

EXPECTED_COUNTS = {
    "007: The Daniel Craig 5-Film Collection 4K": 5,
    "007: The Sean Connery James Bond 6-Film Collection 4K": 6,
    "The Atom Egoyan Collection": 7,
    "A Better Tomorrow Trilogy 4K": 3,
    "Bong Joon Ho Collection": 6,
    "Godard: The Essential Collection": 5,
    "Harry Potter: The Complete 8-Film Collection": 8,
    "István Szabó: Collected Works": 3,
    "The Japanese Godfather Trilogy": 3,
    "Jean Vigo: A Curzon Collection 4K": 4,
    "John Singleton's Hood Trilogy 4K": 3,
    "John Wick - The 4 Chapters 4K": 4,
    "Lars Von Trier: A Curzon Collection": 16,
    "The Lukas Moodysson Collection": 7,
    "Mad Max: Fury Road Anthology": 4,
    "The Matrix Ultimate Collection 4K": 5,
    "Ocean's Trilogy 4K": 3,
    "The Oslo Trilogy: Three Films by Joachim Trier": 3,
    "Pusher Collection 4K": 3,
    "Ruben Östlund: A Curzon Collection": 6,
    "Sean Baker - Les Oubliés de l'Amérique": 4,
    "Time to Play: Films by Jacques Rozier": 5,
    "Underworld Chronicles: Three Yakuza Fables by Takashi Miike": 3,
    "The Werner Herzog Collection": 18,
    "Wim Wenders: A Curzon Collection": 22,
    "The Dollars Trilogy 4K": 4,
}

UNCERTAIN = {
    "The Werner Herzog Collection",
    "Wim Wenders: A Curzon Collection",
    "The Japanese Godfather Trilogy",
    "Lars Von Trier: A Curzon Collection",
    "Time to Play: Films by Jacques Rozier",
    "Underworld Chronicles: Three Yakuza Fables by Takashi Miike",
}


def test_shipped_box_map_covers_the_collection():
    config = load_box_sets(ROOT / "config" / "box_sets.yaml")
    found = {item.key: len(item.films) for item in config.sets}
    assert found == EXPECTED_COUNTS
    uncertain = {item.key for item in config.sets if item.uncertain}
    assert uncertain == UNCERTAIN
    matrix = config.find("The Matrix Ultimate Collection 4K")
    assert matrix is not None
    animatrix = next(film for film in matrix.films if film.title == "The Animatrix")
    assert animatrix.format == "bluray"
    miike = config.find("Underworld Chronicles: Three Yakuza Fables by Takashi Miike")
    assert miike is not None
    assert miike.films[0].title == "Fudoh: The New Generation"
    assert miike.films[0].format == "4k"
    assert miike.films[1].format is None
    dollars = config.find("The Dollars Trilogy 4K")
    assert dollars is not None
    assert [film.title for film in dollars.films][-1] == "Sad Hill Unearthed"
    vigo = config.find("Jean Vigo: A Curzon Collection 4K")
    assert vigo is not None
    assert [film.title for film in vigo.films] == [
        "À propos de Nice",
        "Taris, roi de l'eau",
        "Zéro de conduite",
        "L'Atalante",
    ]


def test_shipped_lists_are_the_three_starter_lists():
    specs = load_lists(ROOT / "config" / "lists.yaml")
    assert [spec.filename for spec in specs] == [
        "under-100-minutes.csv",
        "bluray.csv",
        "4k.csv",
    ]
    under, bluray, uhd = specs
    assert under.max_runtime == 99
    assert under.min_runtime is None
    assert under.formats is None
    assert bluray.formats == {"bluray"}
    assert bluray.max_runtime is None
    assert uhd.formats == {"4k"}
    overrides, skips = load_overrides(ROOT / "config" / "overrides.yaml")
    assert overrides == {
        normalize_key(title): tmdb_id
        for title, tmdb_id in {
            "Ben-Hur": 665,
            "Madeo": 30018,
            "Bonjour Tristesse": 1937,
            "Cold War": 440298,
            "The Collector": 42740,
            "Days of Grace": 68556,
            "Frozen": 109445,
            "Hardcore": 42172,
            "Hitch-Hike": 54523,
            "The Japanese Godfather: Ambition": 255087,
            "Nouvelle Vague": 1254808,
            "Pusher III": 11330,
            "The Red Shoes": 19542,
            "Prince of Broadway": 87081,
            "Huie's Sermon": 113255,
            "God's Angry Man": 45555,
            "The Goalkeeper's Fear of the Penalty": 42481,
        }.items()
    }
    assert skips == {}
    box = load_box_sets(ROOT / "config" / "box_sets.yaml")
    assert box.settings.bluray_com is True
    assert box.settings.tmdb_collection is True
    assert box.settings.director is True
    assert box.settings.llm is True
