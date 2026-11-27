from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from br2lb.models import MovieDetails, SearchHit

API_ROOT = "https://api.themoviedb.org/3"
MISSING_KEY_MESSAGE = (
    "TMDB_API_KEY is not set. Create a v3 API key at "
    "https://www.themoviedb.org/settings/api and export TMDB_API_KEY, "
    "or add it as a repository secret named TMDB_API_KEY for GitHub Actions."
)
THEATRICAL = 3
THEATRICAL_LIMITED = 2


class TMDbError(Exception):
    pass


class TMDbAuthError(TMDbError):
    pass


class TMDbNotFound(TMDbError):
    pass


def year_from_iso(value: str | None) -> int | None:
    if not value or len(value) < 4:
        return None
    head = value[:4]
    if not head.isdigit():
        return None
    return int(head)


def theatrical_year(primary: str | None, release_dates: dict | None) -> int | None:
    """Prefer the earliest theatrical date over the primary release date.

    TMDb types: 2 theatrical (limited), 3 theatrical. Premieres, digital, and
    physical dates are ignored so a disc release cannot become the film year.
    """
    theatrical: list[str] = []
    limited: list[str] = []
    for country in (release_dates or {}).get("results") or []:
        for item in country.get("release_dates") or []:
            date = item.get("release_date") or ""
            if len(date) < 4:
                continue
            if item.get("type") == THEATRICAL:
                theatrical.append(date)
            elif item.get("type") == THEATRICAL_LIMITED:
                limited.append(date)
    if theatrical:
        return year_from_iso(min(theatrical))
    if limited:
        return year_from_iso(min(limited))
    return year_from_iso(primary)


def movie_from_payload(payload: dict) -> MovieDetails:
    genres = [item.get("name") or "" for item in payload.get("genres") or []]
    genres = [name for name in genres if name]
    directors: list[str] = []
    for person in (payload.get("credits") or {}).get("crew") or []:
        if person.get("job") not in {"Director", "Co-Director"}:
            continue
        name = person.get("name")
        if name and name not in directors:
            directors.append(name)
    runtime = payload.get("runtime")
    if not isinstance(runtime, int) or runtime <= 0:
        runtime = None
    imdb_id = payload.get("imdb_id") or None
    title = payload.get("title") or payload.get("original_title") or ""
    original = payload.get("original_title") or title
    year = theatrical_year(payload.get("release_date"), payload.get("release_dates"))
    return MovieDetails(
        tmdb_id=int(payload["id"]),
        imdb_id=imdb_id,
        title=title,
        original_title=original,
        year=year,
        runtime=runtime,
        genres=genres,
        directors=directors,
    )


def search_hits_from_payload(payload: dict) -> list[SearchHit]:
    hits: list[SearchHit] = []
    for item in payload.get("results") or []:
        hits.append(
            SearchHit(
                tmdb_id=int(item["id"]),
                title=item.get("title") or "",
                original_title=item.get("original_title") or "",
                year=year_from_iso(item.get("release_date")),
                vote_count=int(item.get("vote_count") or 0),
            )
        )
    return hits


def redact(text: str, api_key: str | None) -> str:
    if api_key and api_key in text:
        return text.replace(api_key, "[redacted]")
    return text


class TMDbClient:
    def __init__(
        self,
        api_key: str | None,
        *,
        pause: float = 0.25,
        opener=None,
        sleeper=None,
    ):
        self.api_key = (api_key or "").strip() or None
        self.pause = pause
        self.opener = opener or urllib.request.urlopen
        self.sleeper = sleeper or time.sleep
        self._started = False

    def search_movie(self, query: str, year: int | None) -> list[SearchHit]:
        self._require_key()
        hits: list[SearchHit] = []
        for page in (1, 2):
            params: dict[str, str] = {
                "query": query,
                "page": str(page),
                "include_adult": "true",
                "language": "en-US",
            }
            if year is not None:
                params["year"] = str(year)
            payload = self._get("/search/movie", params)
            hits.extend(search_hits_from_payload(payload))
            total_pages = int(payload.get("total_pages") or 1)
            if page >= total_pages:
                break
        return hits

    def get_movie(self, tmdb_id: int) -> MovieDetails:
        self._require_key()
        payload = self._get(
            f"/movie/{tmdb_id}",
            {"append_to_response": "credits,release_dates", "language": "en-US"},
        )
        return movie_from_payload(payload)

    def search_collections(self, query: str) -> list[dict]:
        self._require_key()
        payload = self._get("/search/collection", {"query": query, "language": "en-US"})
        found = []
        for item in payload.get("results") or []:
            found.append({"id": int(item["id"]), "name": item.get("name") or ""})
        return found

    def collection_parts(self, collection_id: int) -> tuple[str, list[dict]]:
        self._require_key()
        payload = self._get(f"/collection/{collection_id}", {"language": "en-US"})
        parts = []
        for item in payload.get("parts") or []:
            parts.append(
                {
                    "id": int(item["id"]),
                    "title": item.get("title") or item.get("original_title") or "",
                    "year": year_from_iso(item.get("release_date")),
                }
            )
        parts.sort(key=lambda part: (part["year"] or 9999, part["title"].casefold()))
        return payload.get("name") or "", parts

    def search_people(self, query: str) -> list[dict]:
        self._require_key()
        payload = self._get("/search/person", {"query": query, "language": "en-US"})
        people = []
        for item in payload.get("results") or []:
            people.append(
                {
                    "id": int(item["id"]),
                    "name": item.get("name") or "",
                    "known_for_department": item.get("known_for_department") or "",
                    "popularity": float(item.get("popularity") or 0),
                }
            )
        return people

    def credit_person_ids(self, tmdb_id: int) -> set[int]:
        self._require_key()
        payload = self._get(f"/movie/{tmdb_id}/credits", {})
        ids: set[int] = set()
        for group in ("cast", "crew"):
            for person in payload.get(group) or []:
                if person.get("id") is not None:
                    ids.add(int(person["id"]))
        return ids

    def director_credits(self, person_id: int) -> list[dict]:
        self._require_key()
        payload = self._get(
            f"/person/{person_id}/movie_credits",
            {"language": "en-US"},
        )
        films = []
        seen: set[int] = set()
        for item in payload.get("crew") or []:
            if item.get("job") != "Director" or item.get("id") is None:
                continue
            movie_id = int(item["id"])
            if movie_id in seen:
                continue
            seen.add(movie_id)
            films.append(
                {
                    "id": movie_id,
                    "title": item.get("title") or item.get("original_title") or "",
                    "year": year_from_iso(item.get("release_date")),
                    "popularity": float(item.get("popularity") or 0),
                }
            )
        films.sort(key=lambda film: (-film["popularity"], film["year"] or 9999, film["id"]))
        return films

    def _require_key(self) -> None:
        if not self.api_key:
            raise TMDbAuthError(MISSING_KEY_MESSAGE)

    def _get(self, path: str, params: dict[str, str]) -> dict:
        query = dict(params)
        query["api_key"] = self.api_key or ""
        url = f"{API_ROOT}{path}?{urllib.parse.urlencode(query)}"
        request = urllib.request.Request(
            url,
            headers={"Accept": "application/json", "User-Agent": "br2lb/1.0"},
        )
        last_error: Exception | None = None
        for attempt in range(4):
            if self._started and self.pause:
                self.sleeper(self.pause)
            self._started = True
            try:
                with self.opener(request, timeout=30) as response:
                    raw = response.read()
                return json.loads(raw.decode("utf-8"))
            except TMDbError:
                raise
            except urllib.error.HTTPError as exc:
                if exc.code == 401:
                    raise TMDbAuthError(
                        "TMDb rejected TMDB_API_KEY (HTTP 401). "
                        "Check that the value is a v3 API key from "
                        "https://www.themoviedb.org/settings/api."
                    ) from None
                if exc.code == 404:
                    raise TMDbNotFound(f"TMDb returned HTTP 404 for {path}.") from None
                body = redact(_error_body(exc), self.api_key)
                last_error = TMDbError(
                    f"TMDb HTTP {exc.code} for {path}. {body[:300]}".rstrip()
                )
                if exc.code not in {429, 500, 502, 503} or attempt == 3:
                    raise last_error from None
            except urllib.error.URLError as exc:
                last_error = TMDbError(f"Could not reach TMDb ({path}): {exc.reason}")
                if attempt == 3:
                    raise last_error from None
            except json.JSONDecodeError as exc:
                raise TMDbError(f"TMDb returned invalid JSON for {path}.") from exc
        raise TMDbError(f"TMDb request failed for {path}.") from last_error


def _error_body(exc: urllib.error.HTTPError) -> str:
    try:
        raw = exc.read()
    except Exception:
        return ""
    if isinstance(raw, bytes):
        return raw.decode("utf-8", "replace")
    return str(raw or "")


class Cache:
    def __init__(self, path: Path):
        self.path = path
        self.data: dict = {"version": 1, "movies": {}, "searches": {}}
        if path.exists():
            try:
                loaded = json.loads(path.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                raise TMDbError(f"Cache {path} is not valid JSON: {exc}") from exc
            if not isinstance(loaded, dict):
                raise TMDbError(f"Cache {path} must be a JSON object.")
            self.data["movies"] = loaded.get("movies") or {}
            self.data["searches"] = loaded.get("searches") or {}

    def get_movie(self, tmdb_id: int) -> MovieDetails | None:
        raw = self.data["movies"].get(str(tmdb_id))
        if not raw:
            return None
        return MovieDetails(
            tmdb_id=int(raw["tmdb_id"]),
            imdb_id=raw.get("imdb_id") or None,
            title=raw.get("title") or "",
            original_title=raw.get("original_title") or raw.get("title") or "",
            year=raw.get("year"),
            runtime=raw.get("runtime"),
            genres=list(raw.get("genres") or []),
            directors=list(raw.get("directors") or []),
        )

    def put_movie(self, movie: MovieDetails) -> None:
        self.data["movies"][str(movie.tmdb_id)] = {
            "tmdb_id": movie.tmdb_id,
            "imdb_id": movie.imdb_id,
            "title": movie.title,
            "original_title": movie.original_title,
            "year": movie.year,
            "runtime": movie.runtime,
            "genres": list(movie.genres),
            "directors": list(movie.directors),
        }

    def get_search(self, key: str) -> dict | None:
        raw = self.data["searches"].get(key)
        if isinstance(raw, dict):
            return raw
        return None

    def put_search(self, key: str, entry: dict) -> None:
        self.data["searches"][key] = entry

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        text = json.dumps(self.data, indent=2, ensure_ascii=False, sort_keys=True) + "\n"
        self.path.write_text(text, encoding="utf-8")


class CachingClient:
    """Movie-detail cache in front of a TMDb client. Search caching lives in the resolver."""

    def __init__(self, inner, cache: Cache):
        self.inner = inner
        self.cache = cache

    def search_movie(self, query: str, year: int | None) -> list[SearchHit]:
        return self.inner.search_movie(query, year)

    def get_movie(self, tmdb_id: int) -> MovieDetails:
        cached = self.cache.get_movie(tmdb_id)
        if cached is not None:
            return cached
        movie = self.inner.get_movie(tmdb_id)
        self.cache.put_movie(movie)
        self.cache.save()
        return movie
