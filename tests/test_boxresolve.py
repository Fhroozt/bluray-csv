import gzip
import io
import json
import urllib.error
from pathlib import Path

from br2lb.bluray_web import (
    BROWSER_UA,
    BlurayComClient,
    parse_bundle_page,
)
from br2lb.boxresolve import (
    LlmClient,
    Proposal,
    ProposedFilm,
    append_resolutions,
    auto_resolve_sets,
    director_name,
    expected_film_count,
    person_phrases,
)
from br2lb.boxsets import load_box_sets
from br2lb.letterboxd import read_letterboxd
from br2lb.models import MovieDetails
from br2lb.pipeline import generate
from tests.export_factory import write_export
from tests.fake_tmdb import FakeTMDb

ROOT = Path(__file__).resolve().parents[1]

BUNDLE_OK = """
<html><body>
<p>2001-2007 | 3 Movies | 350 min</p>
<p>This Blu-ray bundle includes the following titles, see individual titles for specs and details:</p>
<a href="https://www.blu-ray.com/movies/Oceans-Eleven-Blu-ray/100/"><img src="a"></a>
<a href="https://www.blu-ray.com/movies/Oceans-Eleven-Blu-ray/100/">Ocean's Eleven</a>
<a href="/movies/Oceans-Twelve-Blu-ray/101/">Ocean's Twelve (2004)</a>
<a href="https://www.blu-ray.com/movies/Oceans-Thirteen-Blu-ray/102/">Ocean's Thirteen</a>
<h2>Reviews</h2>
<a href="https://www.blu-ray.com/movies/Unrelated-Blu-ray/999/">Unrelated</a>
</body></html>
"""

BUNDLE_MISMATCH = """
<html><body>
<p>4 Movies</p>
<p>This Blu-ray bundle includes the following titles:</p>
<a href="/movies/One-Blu-ray/1/">One</a>
<a href="/movies/Two-Blu-ray/2/">Two</a>
<a href="/movies/Three-Blu-ray/3/">Three</a>
</body></html>
"""

SEARCH_HIT = """
<html><body>
<a href="https://www.blu-ray.com/movies/collections/">Collections</a>
<a href="https://www.blu-ray.com/movies/Ocean-Trilogy-4K-Blu-ray/55/">Ocean's Trilogy 4K</a>
</body></html>
"""


class Response:
    def __init__(self, body: bytes, status: int = 200, headers: dict | None = None):
        self._body = body
        self.status = status
        self.headers = headers or {}

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class Opener:
    def __init__(self, responses):
        self.responses = list(responses)
        self.urls: list[str] = []
        self.headers: list[dict] = []

    def __call__(self, request, timeout=30):
        self.urls.append(request.full_url)
        self.headers.append({key.casefold(): value for key, value in request.header_items()})
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


def test_bundle_parser_keeps_the_listed_films_and_stops_before_reviews():
    page = parse_bundle_page(BUNDLE_OK)
    assert page is not None
    assert page.declared_count == 3
    assert [(film.title, film.year) for film in page.films] == [
        ("Ocean's Eleven", None),
        ("Ocean's Twelve", 2004),
        ("Ocean's Thirteen", None),
    ]


def test_bundle_count_mismatch_is_rejected():
    opener = Opener(
        [
            Response(SEARCH_HIT.encode()),
            Response(BUNDLE_MISMATCH.encode()),
        ]
    )
    client = BlurayComClient(pause=0, opener=opener, sleeper=lambda _seconds: None)
    bundle, reason = client.lookup_bundle(_disc("Ocean's Trilogy 4K", ean="5051892235419"))
    assert bundle is None
    assert "declared 4" in reason
    assert "parsed 3" in reason
    assert "5051892235419" in opener.urls[0]
    assert opener.urls[1].endswith("/movies/Ocean-Trilogy-4K-Blu-ray/55/")
    assert opener.headers[0]["user-agent"] == BROWSER_UA
    assert opener.headers[0]["accept-encoding"] == "gzip"


def test_error42_stops_the_resolver_for_the_rest_of_the_run():
    opener = Opener(
        [
            Response(b"<html>error42</html>"),
            Response(SEARCH_HIT.encode()),
        ]
    )
    client = BlurayComClient(pause=0, opener=opener, sleeper=lambda _seconds: None)
    first, first_reason = client.lookup_bundle(_disc("A Trilogy"))
    second, second_reason = client.lookup_bundle(_disc("Another Trilogy"))
    assert first is None and second is None
    assert "blocked" in first_reason
    assert "skipped after a block" in second_reason
    assert len(opener.urls) == 1


def test_non_200_is_treated_as_a_block():
    opener = Opener(
        [
            urllib.error.HTTPError(
                "https://www.blu-ray.com/search/",
                403,
                "no",
                None,
                io.BytesIO(b"error42"),
            )
        ]
    )
    client = BlurayComClient(pause=0, opener=opener, sleeper=lambda _seconds: None)
    bundle, reason = client.lookup_bundle(_disc("A Trilogy"))
    assert bundle is None
    assert reason == "blu-ray.com: blocked"
    assert client.blocked is True
    again, again_reason = client.lookup_bundle(_disc("B Trilogy"))
    assert again is None
    assert "skipped" in again_reason
    assert len(opener.urls) == 1


def test_gzip_body_is_decoded():
    opener = Opener(
        [
            Response(gzip.compress(SEARCH_HIT.encode()), headers={"Content-Encoding": "gzip"}),
            Response(BUNDLE_OK.encode()),
        ]
    )
    client = BlurayComClient(pause=0, opener=opener, sleeper=lambda _seconds: None)
    bundle, reason = client.lookup_bundle(_disc("Ocean's Trilogy 4K", discs=3))
    assert reason == ""
    assert bundle is not None
    assert [film.title for film in bundle.films] == [
        "Ocean's Eleven",
        "Ocean's Twelve",
        "Ocean's Thirteen",
    ]


def test_tmdb_collection_rejects_a_count_mismatch_instead_of_truncating():
    client = _Collections()
    client.searches["007: The Daniel Craig 5-Film Collection"] = [{"id": 1, "name": "James Bond Collection"}]
    client.parts[1] = ("James Bond Collection", [_part(index, f"Film {index}") for index in range(1, 26)])
    proposal, reason = _collection(_disc("007: The Daniel Craig 5-Film Collection 4K", discs=10), client)
    assert proposal is None
    assert "no collection" in reason
    assert client.parts[1][1].__len__() == 25


def test_tmdb_collection_accepts_an_exact_count_and_named_person():
    client = _Collections()
    query = "John Singleton's Hood Trilogy"
    client.searches[query] = [{"id": 7, "name": "Hood Trilogy"}]
    client.parts[7] = (
        "Hood Trilogy",
        [
            _part(10, "Boyz n the Hood", 1991),
            _part(11, "Poetic Justice", 1993),
            _part(12, "Baby Boy", 2001),
        ],
    )
    client.people["John Singleton"] = [
        {"id": 99, "name": "John Singleton", "known_for_department": "Directing", "popularity": 10}
    ]
    client.credits = {10: {99}, 11: {99}, 12: {99}}
    proposal, reason = _collection(_disc(query, discs=3), client)
    assert reason == ""
    assert proposal is not None
    assert proposal.uncertain is False
    assert proposal.source == "tmdb-collection"
    assert [film.tmdb_id for film in proposal.films] == [10, 11, 12]
    assert len(proposal.films) == 3


def test_tmdb_collection_rejects_when_the_named_person_is_missing():
    client = _Collections()
    title = "The Sean Connery James Bond 6-Film Collection"
    client.searches[title] = [{"id": 3, "name": "James Bond Collection"}]
    client.parts[3] = ("James Bond Collection", [_part(index, f"Bond {index}", 1960 + index) for index in range(1, 7)])
    client.people["Sean Connery"] = [
        {"id": 5, "name": "Sean Connery", "known_for_department": "Acting", "popularity": 20}
    ]
    client.credits = {index: {5} for index in range(1, 6)}
    client.credits[6] = {8}
    proposal, reason = _collection(_disc(title, discs=6), client)
    assert proposal is None
    assert "no collection" in reason


def test_tmdb_collection_rejects_an_implausible_disc_count_without_searching():
    client = _Collections()
    proposal, reason = _collection(_disc("Some 5-Film Collection", discs=1), client)
    assert proposal is None
    assert "not plausible" in reason
    assert client.searches_called == []


def test_director_proposal_is_capped_and_uncertain():
    client = _Collections()
    client.people["Jacques Rozier"] = [
        {"id": 4, "name": "Jacques Rozier", "known_for_department": "Directing", "popularity": 3}
    ]
    client.director[4] = [
        {"id": index, "title": f"Film {index}", "year": 1960 + index, "popularity": 100 - index}
        for index in range(1, 9)
    ]
    from br2lb.boxresolve import _from_director

    proposal, reason = _from_director(client, _disc("Time to Play: Films by Jacques Rozier", discs=5))
    assert reason == ""
    assert proposal is not None
    assert proposal.uncertain is True
    assert proposal.source == "director-filmography"
    assert len(proposal.films) == 5
    assert [film.tmdb_id for film in proposal.films] == [1, 2, 3, 4, 5]


def _gemini_payload(films: list[dict]) -> dict:
    return {
        "candidates": [
            {"content": {"parts": [{"text": json.dumps({"films": films})}]}}
        ]
    }


def test_llm_is_skipped_without_a_key_and_marks_suggestions_uncertain(monkeypatch):
    for name in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "LLM_API_KEY", "GEMINI_MODEL"):
        monkeypatch.delenv(name, raising=False)
    assert LlmClient.from_env() is None

    monkeypatch.setenv("LLM_API_KEY", "legacy-key")
    monkeypatch.setenv("GOOGLE_API_KEY", "google-key")
    picked = LlmClient.from_env()
    assert picked is not None
    assert picked.api_key == "google-key"
    assert picked.model == "gemini-3.8-flash"
    monkeypatch.setenv("GEMINI_API_KEY", "gemini-key")
    monkeypatch.setenv("GEMINI_MODEL", "gemini-3.8-flash")
    picked = LlmClient.from_env()
    assert picked is not None
    assert picked.api_key == "gemini-key"
    assert picked.model == "gemini-3.8-flash"

    payload = _gemini_payload(
        [
            {"title": "Adieu Philippine", "year": 1962},
            {"title": "Maine-Océan", "year": 1986},
        ]
    )
    opener = Opener([Response(json.dumps(payload).encode())])
    client = LlmClient("secret-key", model="test-model", opener=opener)
    proposal, reason = client.suggest(_disc("Films by Jacques Rozier", discs=2))
    assert reason == ""
    assert proposal is not None
    assert proposal.uncertain is True
    assert proposal.source == "llm"
    assert [film.title for film in proposal.films] == ["Adieu Philippine", "Maine-Océan"]
    assert opener.urls[0] == (
        "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent"
    )
    assert "secret-key" not in opener.urls[0]
    assert opener.headers[0]["x-goog-api-key"] == "secret-key"
    assert "authorization" not in opener.headers[0]

    too_many = _gemini_payload([{"title": f"F{i}", "year": 2000} for i in range(4)])
    client.opener = Opener([Response(json.dumps(too_many).encode())])
    proposal, reason = client.suggest(_disc("A Trilogy", discs=3))
    assert proposal is None
    assert "more than the cap" in reason

    client.opener = Opener(
        [
            urllib.error.HTTPError(
                opener.urls[0],
                401,
                "no",
                None,
                io.BytesIO(b'{"error":"bad secret-key"}'),
            )
        ]
    )
    proposal, reason = client.suggest(_disc("A Trilogy"))
    assert proposal is None
    assert "secret-key" not in reason


def test_workflow_passes_gemini_key_names_and_not_openai():
    text = (ROOT / ".github" / "workflows" / "letterboxd-lists.yml").read_text(encoding="utf-8")
    assert "GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}" in text
    assert "GOOGLE_API_KEY: ${{ secrets.GOOGLE_API_KEY }}" in text
    assert "LLM_API_KEY: ${{ secrets.LLM_API_KEY }}" in text
    assert "openai" not in text.casefold()
    assert "gpt-4o" not in text


def test_resolvers_stop_at_the_first_confident_hit_and_append_yaml(tmp_path: Path):
    path = _map(tmp_path)
    bluray = _FakeBluray(
        (
            parse_bundle_page(BUNDLE_OK),
            "",
        )
    )
    tmdb = _Collections()
    tmdb.searches["Ocean's Trilogy"] = [{"id": 1, "name": "should not be read"}]
    report, written = auto_resolve_sets(
        [
            _disc("Already Mapped", discs=3),
            _disc("Two Disc Special", discs=2),
            _disc("Ocean's Trilogy 4K", discs=3, ean="1234567890123"),
        ],
        load_box_sets(path),
        path,
        tmdb=tmdb,
        bluray=bluray,
    )
    assert written == 1
    assert bluray.titles == ["Ocean's Trilogy 4K"]
    assert tmdb.searches_called == []
    loaded = load_box_sets(path)
    saved = loaded.find("Ocean's Trilogy 4K")
    assert saved is not None
    assert saved.source == "bluray-com"
    assert saved.uncertain is False
    assert [film.title for film in saved.films] == [
        "Ocean's Eleven",
        "Ocean's Twelve",
        "Ocean's Thirteen",
    ]
    assert loaded.find("Already Mapped") is not None
    assert "Nya den här körningen" in report
    assert "Ocean's Trilogy 4K" in report

    # A second run sees the map entry and does not look the product up again.
    bluray.titles.clear()
    _report, again = auto_resolve_sets(
        [_disc("Ocean's Trilogy 4K", discs=3)],
        load_box_sets(path),
        path,
        tmdb=tmdb,
        bluray=bluray,
    )
    assert again == 0
    assert bluray.titles == []


def test_bluray_can_be_switched_off(tmp_path: Path):
    path = tmp_path / "box.yaml"
    path.write_text(
        "resolvers:\n  bluray_com: false\nsets:\n  Kept:\n    films:\n      - title: Kept\n        year: 1\n",
        encoding="utf-8",
    )
    bluray = _FakeBluray((parse_bundle_page(BUNDLE_OK), ""))
    _report, written = auto_resolve_sets(
        [_disc("Ocean's Trilogy 4K", discs=3)],
        load_box_sets(path),
        path,
        tmdb=_Collections(),
        bluray=bluray,
    )
    assert written == 0
    assert bluray.titles == []


def test_generate_expands_a_resolved_set_in_the_same_run(tmp_path: Path):
    export = tmp_path / "export.csv"
    write_export(export, [{"Title": "Ocean's Trilogy 4K", "Blu-ray discs": "3", "EAN": "1234567890123"}])
    lists = tmp_path / "lists.yaml"
    lists.write_text("lists:\n  - name: All\n    filename: all.csv\n    rules: {}\n", encoding="utf-8")
    boxes = _map(tmp_path)
    overrides = tmp_path / "overrides.yaml"
    overrides.write_text("overrides: {}\nskip: []\n", encoding="utf-8")
    fake = FakeTMDb()
    for tmdb_id, title, year in (
        (161, "Ocean's Eleven", 2001),
        (163, "Ocean's Twelve", 2004),
        (298, "Ocean's Thirteen", 2007),
    ):
        fake.add(
            MovieDetails(tmdb_id, f"tt{tmdb_id}", title, title, year, 120, ["Crime"], ["Steven Soderbergh"]),
            [(title, year), (title, None)],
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
        bluray_client=_FakeBluray((parse_bundle_page(BUNDLE_OK), "")),
    )
    titles = [row["Title"] for row in read_letterboxd(output / "all.csv") or []]
    assert titles == ["Ocean's Eleven", "Ocean's Thirteen", "Ocean's Twelve"]
    review = (output / "reports" / "box_sets_review.md").read_text(encoding="utf-8")
    assert "bluray-com" in review


def test_title_counts_and_names():
    assert expected_film_count("007: The Daniel Craig 5-Film Collection 4K") == 5
    assert expected_film_count("Ocean's Trilogy 4K") == 3
    assert expected_film_count("John Wick - The 4 Chapters 4K") == 4
    assert expected_film_count("Three Films by Joachim Trier") == 3
    assert expected_film_count("Mystery Collection") is None
    assert director_name("Time to Play: Films by Jacques Rozier") == "Jacques Rozier"
    assert director_name("Ruben Östlund: A Curzon Collection") == "Ruben Östlund"
    assert director_name("The Werner Herzog Collection") == "Werner Herzog"
    assert director_name("Mystery Collection") is None
    assert "Daniel Craig" in person_phrases("007: The Daniel Craig 5-Film Collection 4K")
    assert "Sean Connery" in person_phrases("007: The Sean Connery James Bond 6-Film Collection 4K")


def test_mapped_pusher_box_keeps_films_that_are_not_by_refn(tmp_path: Path):
    """A hand-written box is not replaced by a shorter Refn-only guess."""
    import shutil

    from br2lb.boxsets import expand_discs
    from br2lb.models import Disc

    path = tmp_path / "box.yaml"
    shutil.copy(ROOT / "config" / "box_sets.yaml", path)
    config = load_box_sets(path)
    disc = Disc(
        title="Pusher Collection 4K",
        studio="",
        country="",
        release_date="",
        date_added="",
        bluray_discs=3,
        dvd_discs=None,
        format="4k",
        asin="",
        line_number=2,
        ean="5708758726740",
    )
    expansion = expand_discs([disc], config, {})
    assert [film.query_title for film in expansion.films] == [
        "Pusher",
        "Pusher II",
        "Pusher III",
        "Gambler",
        "Mellem venner",
        "Villa Vennely",
        "Stenbroens helte",
    ]
    assert {film.tmdb_id for film in expansion.films} >= {158605, 280166, 308896, 368277}

    class RefnOnly:
        def lookup_bundle(self, _disc):
            raise AssertionError("a mapped box must not be looked up again")

        blocked = False

        def search_collections(self, _query):
            raise AssertionError("a mapped box must not be replaced by a TMDb collection")

        def director_credits(self, _person_id):
            raise AssertionError("a mapped box must not be replaced by a director filmography")

    _report, written = auto_resolve_sets(
        [disc],
        config,
        path,
        tmdb=RefnOnly(),
        bluray=RefnOnly(),
    )
    assert written == 0
    kept = load_box_sets(path).find("Pusher Collection 4K")
    assert kept is not None
    assert len(kept.films) == 7


def test_mapped_herzog_box_keeps_les_blank_films(tmp_path: Path):
    """A Herzog-only director check must not drop Les Blank's films."""
    import shutil

    from br2lb.boxsets import expand_discs
    from br2lb.models import Disc

    path = tmp_path / "box.yaml"
    shutil.copy(ROOT / "config" / "box_sets.yaml", path)
    config = load_box_sets(path)
    assert director_name("The Werner Herzog Collection") == "Werner Herzog"
    disc = Disc(
        title="The Werner Herzog Collection",
        studio="",
        country="",
        release_date="",
        date_added="",
        bluray_discs=18,
        dvd_discs=None,
        format="bluray",
        asin="",
        line_number=2,
    )
    expansion = expand_discs([disc], config, {})
    by_title = {film.query_title: film for film in expansion.films}
    assert by_title["Werner Herzog Eats His Shoe"].year == 1980
    assert by_title["Werner Herzog Eats His Shoe"].tmdb_id == 99189
    assert by_title["Burden of Dreams"].year == 1982
    assert by_title["Burden of Dreams"].tmdb_id == 42124
    assert len(expansion.films) == 20

    class HerzogOnly:
        def lookup_bundle(self, _disc):
            raise AssertionError("a mapped box must not be looked up again")

        blocked = False

        def search_collections(self, _query):
            raise AssertionError("a mapped box must not be replaced by a TMDb collection")

        def director_credits(self, _person_id):
            raise AssertionError("a director check must not drop Les Blank's films")

        def search_people(self, _name):
            raise AssertionError("a director check must not drop Les Blank's films")

    _report, written = auto_resolve_sets(
        [disc],
        config,
        path,
        tmdb=HerzogOnly(),
        bluray=HerzogOnly(),
    )
    assert written == 0
    kept = load_box_sets(path).find("The Werner Herzog Collection")
    assert kept is not None
    titles = [film.title for film in kept.films]
    assert "Burden of Dreams" in titles
    assert "Werner Herzog Eats His Shoe" in titles
    assert "Les Blank" in kept.notes


def test_append_roundtrip_keeps_hand_written_sets(tmp_path: Path):
    path = _map(tmp_path)
    append_resolutions(
        path,
        [
            (
                "New: Set",
                Proposal(
                    films=[ProposedFilm("One", 1999, 1), ProposedFilm("Two", 2000)],
                    source="llm",
                    uncertain=True,
                    notes="Kontrollera.",
                ),
            )
        ],
    )
    loaded = load_box_sets(path)
    assert loaded.find("Already Mapped") is not None
    added = loaded.find("New: Set")
    assert added is not None
    assert added.source == "llm"
    assert added.uncertain is True
    assert [film.tmdb_id for film in added.films] == [1, None]


class _FakeBluray:
    def __init__(self, result):
        self.result = result
        self.titles: list[str] = []
        self.blocked = False

    def lookup_bundle(self, disc):
        self.titles.append(disc.title)
        return self.result


class _Collections:
    def __init__(self):
        self.searches: dict[str, list[dict]] = {}
        self.parts: dict[int, tuple[str, list[dict]]] = {}
        self.people: dict[str, list[dict]] = {}
        self.credits: dict[int, set[int]] = {}
        self.director: dict[int, list[dict]] = {}
        self.searches_called: list[str] = []

    def search_collections(self, query):
        self.searches_called.append(query)
        return list(self.searches.get(query, []))

    def collection_parts(self, collection_id):
        return self.parts[collection_id]

    def search_people(self, query):
        return list(self.people.get(query, []))

    def credit_person_ids(self, tmdb_id):
        return set(self.credits.get(tmdb_id, set()))

    def director_credits(self, person_id):
        return list(self.director.get(person_id, []))


def _collection(disc, client):
    from br2lb.boxresolve import _from_tmdb_collection

    return _from_tmdb_collection(client, disc)


def _part(tmdb_id, title, year=2000):
    return {"id": tmdb_id, "title": title, "year": year}


def _disc(title, *, discs=None, ean=""):
    from br2lb.models import Disc

    return Disc(
        title=title,
        studio="",
        country="",
        release_date="",
        date_added="",
        bluray_discs=discs,
        dvd_discs=None,
        format="bluray",
        asin="",
        line_number=2,
        ean=ean,
    )


def _map(tmp_path: Path) -> Path:
    path = tmp_path / "box.yaml"
    path.write_text(
        """
not_box_sets:
  - "Two Disc Special"
sets:
  "Already Mapped":
    uncertain: false
    notes: "hand"
    films:
      - title: "Kept"
        year: 1999
""",
        encoding="utf-8",
    )
    return path
