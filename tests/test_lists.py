from br2lb.letterboxd import (
    exceeds_letterboxd_limit,
    ownership_note,
    read_letterboxd,
    render_csv,
    rows_from_films,
    write_letterboxd,
)
from br2lb.lists import apply_list
from br2lb.models import LibraryFilm, ListSpec, ManualRef, MovieDetails
from br2lb.reports import render_diff


def movie(tmdb_id, title, year, runtime, genres, directors=("Director",)):
    return MovieDetails(
        tmdb_id=tmdb_id,
        imdb_id=f"tt{tmdb_id}",
        title=title,
        original_title=title,
        year=year,
        runtime=runtime,
        genres=list(genres),
        directors=list(directors),
    )


def film(movie, *formats):
    return LibraryFilm(movie=movie, formats=set(formats), sources=[movie.title], queries=[movie.title])


def spec(**kwargs):
    base = dict(
        name="Test",
        filename="test.csv",
        description="",
        formats=None,
        min_runtime=None,
        max_runtime=None,
        genres_include=[],
        genres_exclude=[],
        include=[],
        exclude=[],
    )
    base.update(kwargs)
    return ListSpec(**base)


SHORT = film(movie(1, "Short", 2010, 80, ["Comedy"]), "bluray")
LONG = film(movie(2, "Long Drama", 2011, 130, ["Drama"]), "bluray", "4k")
UHD = film(movie(3, "Only 4K", 2012, 90, ["Action"]), "4k")
UNKNOWN = film(movie(4, "No Runtime", 2013, None, ["Drama"]), "bluray")
TINY = film(movie(5, "Tiny Short", 2005, 9, ["Drama"]), "bluray")


def test_runtime_format_and_genre_filters():
    under = apply_list(spec(max_runtime=99), [SHORT, LONG, UHD, UNKNOWN, TINY])
    assert [item.movie.title for item in under.films] == ["Only 4K", "Short", "Tiny Short"]
    assert [item.movie.title for item in under.missing_runtime] == ["No Runtime"]

    bluray = apply_list(spec(formats={"bluray"}), [SHORT, LONG, UHD, UNKNOWN])
    assert {item.movie.title for item in bluray.films} == {"Short", "Long Drama", "No Runtime"}

    only_4k = apply_list(spec(formats={"4k"}), [SHORT, LONG, UHD])
    assert {item.movie.title for item in only_4k.films} == {"Long Drama", "Only 4K"}

    drama = apply_list(spec(genres_include=["drama"], genres_exclude=["Comedy"]), [SHORT, LONG, UNKNOWN])
    assert [item.movie.title for item in drama.films] == ["Long Drama", "No Runtime"]


def test_include_beats_rules_and_exclude_beats_include():
    result = apply_list(
        spec(
            max_runtime=99,
            include=[ManualRef(tmdb_id=2), ManualRef(tmdb_id=1)],
            exclude=[ManualRef(title="Short")],
        ),
        [SHORT, LONG],
    )
    assert [item.movie.title for item in result.films] == ["Long Drama"]


def test_letterboxd_csv_quotes_the_way_the_importer_asks(tmp_path):
    text = render_csv(
        [
            {
                "tmdbID": "550",
                "imdbID": "tt0137523",
                "Title": 'Say "Hello"',
                "Year": "1999",
                "Directors": "Lana Wachowski, Lilly Wachowski",
            }
        ]
    )
    assert text == (
        "tmdbID,imdbID,Title,Year,Directors,Review\n"
        '550,tt0137523,"Say \\"Hello\\"",1999,"Lana Wachowski, Lilly Wachowski",\n'
    )
    assert ", " not in text.split("\n")[0]
    path = tmp_path / "list.csv"
    write_letterboxd(
        path,
        [
            {
                "tmdbID": "550",
                "imdbID": "tt0137523",
                "Title": 'Say "Hello"',
                "Year": "1999",
                "Directors": "Lana Wachowski, Lilly Wachowski",
            }
        ],
    )
    rows = read_letterboxd(path)
    assert rows is not None
    assert rows[0]["Title"] == 'Say "Hello"'
    assert rows[0]["Directors"] == "Lana Wachowski, Lilly Wachowski"
    assert not exceeds_letterboxd_limit(len(text.encode("utf-8")))
    assert exceeds_letterboxd_limit(1_000_000)


def test_ownership_note_orders_formats_and_appends_to_an_existing_review():
    assert ownership_note({"bluray": 1}) == ""
    assert ownership_note({"bluray": 8}) == "8x Blu-ray"
    assert ownership_note({"dvd": 2, "4k": 1, "bluray": 1}) == "1x Blu-ray, 1x 4K, 2x DVD"
    film = movie(550, "Fight Club", 1999, 139, ["Drama"])
    owned = LibraryFilm(movie=film, formats={"bluray"}, sources=["Fight Club"], review="Already noted")
    row = rows_from_films([owned], {550: "1x Blu-ray, 1x 4K"})[0]
    assert row["Review"] == "Already noted | 1x Blu-ray, 1x 4K"


def test_diff_lists_added_and_removed_titles():
    previous = [
        {"tmdbID": "1", "imdbID": "tt1", "Title": "Kept", "Year": "2000", "Directors": ""},
        {"tmdbID": "2", "imdbID": "tt2", "Title": "Gone", "Year": "2001", "Directors": ""},
    ]
    current = [
        {"tmdbID": "1", "imdbID": "tt1", "Title": "Kept", "Year": "2000", "Directors": ""},
        {"tmdbID": "3", "imdbID": "tt3", "Title": "New", "Year": "2002", "Directors": ""},
    ]
    text = render_diff("Filmer", "filmer.csv", previous, current)
    assert "New" in text.split("## Borttagna")[0]
    assert "Gone" in text.split("## Borttagna")[1]
    assert "Kept" not in text.split("## Tillagda")[1]
    first = render_diff("Filmer", "filmer.csv", None, current)
    assert "Ingen tidigare" in first
