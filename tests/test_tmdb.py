import io
import json
import urllib.error

import pytest

from br2lb.tmdb import (
    MISSING_KEY_MESSAGE,
    TMDbAuthError,
    TMDbClient,
    TMDbError,
    movie_from_payload,
    redact,
    theatrical_year,
)


def test_theatrical_year_ignores_disc_and_digital_dates():
    payload = {
        "results": [
            {
                "iso_3166_1": "US",
                "release_dates": [
                    {"type": 1, "release_date": "1998-09-01T00:00:00.000Z"},
                    {"type": 3, "release_date": "1999-03-31T00:00:00.000Z"},
                    {"type": 4, "release_date": "1999-09-01T00:00:00.000Z"},
                    {"type": 5, "release_date": "1999-12-01T00:00:00.000Z"},
                ],
            },
            {
                "iso_3166_1": "SE",
                "release_dates": [
                    {"type": 3, "release_date": "1999-06-01T00:00:00.000Z"},
                ],
            },
        ]
    }
    assert theatrical_year("2000-01-01", payload) == 1999
    assert theatrical_year("1979-01-01", None) == 1979
    limited_only = {
        "results": [
            {"release_dates": [{"type": 2, "release_date": "1974-11-01T00:00:00.000Z"}]}
        ]
    }
    assert theatrical_year("1975-01-01", limited_only) == 1974


def test_movie_payload_collects_directors_runtime_and_imdb():
    movie = movie_from_payload(
        {
            "id": 550,
            "imdb_id": "tt0137523",
            "title": "Fight Club",
            "original_title": "Fight Club",
            "release_date": "1999-10-15",
            "runtime": 139,
            "genres": [{"name": "Drama"}],
            "credits": {
                "crew": [
                    {"name": "David Fincher", "job": "Director"},
                    {"name": "Someone", "job": "Writer"},
                    {"name": "David Fincher", "job": "Director"},
                ]
            },
            "release_dates": {"results": []},
        }
    )
    assert movie.tmdb_id == 550
    assert movie.imdb_id == "tt0137523"
    assert movie.year == 1999
    assert movie.runtime == 139
    assert movie.directors == ["David Fincher"]
    assert movie_from_payload({"id": 1, "title": "X", "runtime": 0}).runtime is None


def test_missing_key_message_names_the_variable():
    client = TMDbClient(None, pause=0, sleeper=lambda _seconds: None)
    with pytest.raises(TMDbAuthError) as caught:
        client.search_movie("Fight Club", None)
    assert "TMDB_API_KEY" in str(caught.value)
    assert "themoviedb.org" in str(caught.value)
    assert str(caught.value) == MISSING_KEY_MESSAGE


def test_http_401_does_not_leak_the_key():
    def opener(request, timeout=30):
        body = b'{"status_message":"Invalid API key: SECRETKEY"}'
        raise urllib.error.HTTPError(
            request.full_url, 401, "Unauthorized", None, io.BytesIO(body)
        )

    client = TMDbClient("SECRETKEY", pause=0, opener=opener, sleeper=lambda _seconds: None)
    with pytest.raises(TMDbAuthError) as caught:
        client.get_movie(550)
    assert "SECRETKEY" not in str(caught.value)
    assert "401" in str(caught.value)


def test_server_error_redacts_the_key_and_retries():
    calls = {"n": 0}

    def opener(request, timeout=30):
        calls["n"] += 1
        assert "api_key=SECRETKEY" in request.full_url
        raise urllib.error.HTTPError(
            request.full_url,
            500,
            "err",
            None,
            io.BytesIO(b"upstream said SECRETKEY"),
        )

    client = TMDbClient("SECRETKEY", pause=0, opener=opener, sleeper=lambda _seconds: None)
    with pytest.raises(TMDbError) as caught:
        client.search_movie("Fight Club", 1999)
    assert calls["n"] == 4
    assert "SECRETKEY" not in str(caught.value)
    assert "[redacted]" in str(caught.value)
    assert redact("token SECRETKEY", "SECRETKEY") == "token [redacted]"


def test_successful_request_parses_search_results():
    payload = {
        "page": 1,
        "total_pages": 1,
        "results": [
            {
                "id": 550,
                "title": "Fight Club",
                "original_title": "Fight Club",
                "release_date": "1999-10-15",
                "vote_count": 25000,
            }
        ],
    }

    class Response:
        def read(self):
            return json.dumps(payload).encode()

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def opener(request, timeout=30):
        assert "/search/movie" in request.full_url
        assert "query=Fight+Club" in request.full_url or "query=Fight%20Club" in request.full_url
        return Response()

    client = TMDbClient("SECRETKEY", pause=0, opener=opener, sleeper=lambda _seconds: None)
    hits = client.search_movie("Fight Club", 1999)
    assert hits[0].tmdb_id == 550
    assert hits[0].year == 1999
    assert "SECRETKEY" not in hits[0].title
