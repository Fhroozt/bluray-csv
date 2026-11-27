from __future__ import annotations

from dataclasses import dataclass, field


class ConfigError(Exception):
    """Invalid config, a missing export, or a CSV we cannot align."""


@dataclass
class Disc:
    """One row from the blu-ray.com export, before box sets are split."""

    title: str
    studio: str
    country: str
    release_date: str
    date_added: str
    bluray_discs: int | None
    dvd_discs: int | None
    format: str
    asin: str
    line_number: int
    ean: str = ""
    upc: str = ""


@dataclass
class BoxFilm:
    title: str | None
    year: int | None
    tmdb_id: int | None
    format: str | None
    note: str
    uncertain: bool = False


@dataclass
class BoxSet:
    key: str
    films: list[BoxFilm]
    uncertain: bool
    notes: str
    skip: bool
    reason: str
    source: str = ""


@dataclass
class ResolverSettings:
    """Which automatic box-set resolvers may run. Missing keys stay on."""

    bluray_com: bool = True
    tmdb_collection: bool = True
    director: bool = True
    llm: bool = True


@dataclass
class FilmCopy:
    """One film to resolve. A box set produces several of these."""

    query_title: str
    year: int | None
    tmdb_id: int | None
    format: str
    source_title: str
    from_box_set: bool
    note: str
    line_number: int


@dataclass
class SuspectedSet:
    title: str
    reasons: list[str]
    bluray_discs: int | None
    dvd_discs: int | None
    line_number: int


@dataclass
class SkippedTitle:
    title: str
    reason: str
    line_number: int


@dataclass
class DuplicateFilm:
    """A later copy of a film already matched to the same TMDb id."""

    query_title: str
    source_title: str
    tmdb_id: int
    title: str
    kept_source: str


@dataclass(frozen=True)
class SearchHit:
    tmdb_id: int
    title: str
    original_title: str
    year: int | None
    vote_count: int


@dataclass
class MovieDetails:
    tmdb_id: int
    imdb_id: str | None
    title: str
    original_title: str
    year: int | None
    runtime: int | None
    genres: list[str]
    directors: list[str]


@dataclass
class LibraryFilm:
    """One resolved film, with every owned format folded together."""

    movie: MovieDetails
    formats: set[str] = field(default_factory=set)
    sources: list[str] = field(default_factory=list)
    queries: list[str] = field(default_factory=list)


@dataclass
class ManualRef:
    tmdb_id: int | None = None
    title: str | None = None
    year: int | None = None


@dataclass
class ListSpec:
    name: str
    filename: str
    description: str
    formats: set[str] | None
    min_runtime: int | None
    max_runtime: int | None
    genres_include: list[str]
    genres_exclude: list[str]
    include: list[ManualRef]
    exclude: list[ManualRef]

    @property
    def has_runtime_rule(self) -> bool:
        return self.min_runtime is not None or self.max_runtime is not None


@dataclass
class ListBuild:
    spec: ListSpec
    films: list[LibraryFilm]
    missing_runtime: list[LibraryFilm]
    unmatched_includes: list[ManualRef]


@dataclass
class Unmatched:
    query_title: str
    year: int | None
    source_title: str
    status: str
    candidates: list[SearchHit]
    note: str
    line_number: int


@dataclass
class Decision:
    hit: SearchHit | None
    status: str
    candidates: list[SearchHit]
