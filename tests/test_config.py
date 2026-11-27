from pathlib import Path

from br2lb.boxsets import load_box_sets
from br2lb.lists import load_lists, load_overrides
from br2lb.titles import normalize_key

ROOT = Path(__file__).resolve().parents[1]

EXPECTED_COUNTS = {
    "007: The Daniel Craig 5-Film Collection 4K": 5,
    "007: The Sean Connery James Bond 6-Film Collection 4K": 6,
    "The Atom Egoyan Collection": 10,
    "A Better Tomorrow Trilogy 4K": 3,
    "Bong Joon Ho Collection": 6,
    "Godard: The Essential Collection": 5,
    "Harry Potter: The Complete 8-Film Collection": 8,
    "István Szabó: Collected Works": 7,
    "The Japanese Godfather Trilogy": 3,
    "Jean Vigo: A Curzon Collection 4K": 4,
    "John Singleton's Hood Trilogy 4K": 3,
    "John Wick - The 4 Chapters 4K": 4,
    "Lars Von Trier: A Curzon Collection": 17,
    "The Lukas Moodysson Collection": 8,
    "Mad Max: Fury Road Anthology": 4,
    "The Matrix Ultimate Collection 4K": 5,
    "Ocean's Trilogy 4K": 3,
    "The Oslo Trilogy: Three Films by Joachim Trier": 3,
    "Pusher Collection 4K": 7,
    "Ruben Östlund: A Curzon Collection": 9,
    "Sean Baker - Les Oubliés de l'Amérique": 4,
    "Time to Play: Films by Jacques Rozier": 9,
    "Underworld Chronicles: Three Yakuza Fables by Takashi Miike": 3,
    "The Werner Herzog Collection": 20,
    "Wim Wenders: A Curzon Collection": 29,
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
    pusher = config.find("Pusher Collection 4K")
    assert pusher is not None
    assert "byNWR" in pusher.notes
    assert "Gambler" in pusher.notes
    by_title = {film.title: film for film in pusher.films}
    assert by_title["Gambler"].year == 2006
    assert by_title["Gambler"].tmdb_id == 158605
    assert by_title["Mellem venner"].year == 1963
    assert by_title["Mellem venner"].tmdb_id == 280166
    assert by_title["Villa Vennely"].year == 1964
    assert by_title["Villa Vennely"].tmdb_id == 308896
    assert "Copenhagen Callgirls" in (by_title["Villa Vennely"].note or "")
    assert "Call Girl Central" in (by_title["Villa Vennely"].note or "")
    assert by_title["Stenbroens helte"].year == 1965
    assert by_title["Stenbroens helte"].tmdb_id == 368277
    assert "City Street Heroes" in (by_title["Stenbroens helte"].note or "")

    shorts = {
        "The Atom Egoyan Collection": {
            "Howard in Particular": (1979, 330538),
            "Peep Show": (1981, 330539),
            "Open House": (1982, 330540),
        },
        "István Szabó: Collected Works": {
            "A Theme with Variations": (1962, 570159),
            "Te": (1963, 331219),
            "Koncert": (1962, 243239),
            "Várostérkép": (1977, 1179197),
        },
        "Lars Von Trier: A Curzon Collection": {
            "The Orchid Gardener": (1977, 108799),
        },
        "The Lukas Moodysson Collection": {
            "Bara prata lite": (1997, 47476),
        },
        "Ruben Östlund: A Curzon Collection": {
            "Family Again": (2002, 478506),
            "Autobiographical Scene Number 6882": (2005, 183786),
            "Incident by a Bank": (2010, 183784),
        },
        "Time to Play: Films by Jacques Rozier": {
            "Blue Jeans": (1958, 282750),
            "Paparazzi": (1964, 254018),
            "Le Parti des choses : Bardot et Godard": (1964, 254019),
            "Lettre de la Sierra Morena": (1983, 558221),
        },
        "The Werner Herzog Collection": {
            "Werner Herzog Eats His Shoe": (1980, 99189),
            "Burden of Dreams": (1982, 42124),
        },
        "Wim Wenders: A Curzon Collection": {
            "Same Player Shoots Again": (1968, 288065),
            "Silver City Revisited": (1969, 377454),
            "From the Family of Reptiles": (1974, 405106),
            "The Island": (1974, 405107),
            "Room 666": (1982, 118257),
            "Reverse Angle: New York, March 1982": (1982, 345186),
            "Arisha, the Bear, and the Stone Ring": (1993, 160294),
        },
    }
    for key, expected in shorts.items():
        box = config.find(key)
        assert box is not None
        found = {film.title: film for film in box.films}
        for title, (year, tmdb_id) in expected.items():
            assert title in found, key
            assert found[title].year == year
            assert found[title].tmdb_id == tmdb_id
            assert found[title].uncertain is False
    herzog = config.find("The Werner Herzog Collection")
    assert herzog is not None
    assert "Les Blank" in herzog.notes
    assert "ingår inte" not in herzog.notes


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
