from __future__ import annotations

from pathlib import Path

import yaml

from br2lb.models import (
    BoxFilm,
    BoxSet,
    ConfigError,
    Disc,
    FilmCopy,
    ResolverSettings,
    SkippedTitle,
    SuspectedSet,
)
from br2lb.titles import (
    normalize_format,
    normalize_key,
    search_title,
    set_reasons,
    tv_reason,
)


class BoxConfig:
    def __init__(
        self,
        sets: list[BoxSet],
        not_box_sets: list[str],
        settings: ResolverSettings | None = None,
    ):
        self.sets = sets
        self.not_box_sets = not_box_sets
        self.settings = settings or ResolverSettings()
        self._by_norm: dict[str, BoxSet] = {}
        for item in sets:
            key = normalize_key(item.key)
            if key in self._by_norm:
                other = self._by_norm[key].key
                raise ConfigError(
                    f"Box set titles collide after normalisation: {item.key!r} and {other!r}."
                )
            self._by_norm[key] = item
        self._silent = {normalize_key(title) for title in not_box_sets}

    def find(self, title: str) -> BoxSet | None:
        return self._by_norm.get(normalize_key(title))

    def is_silenced(self, title: str) -> bool:
        return normalize_key(title) in self._silent


def load_yaml(path: Path) -> dict:
    if not path.exists():
        raise ConfigError(f"Config file not found: {path}")
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        raise ConfigError(f"Could not parse {path}: {exc}") from exc
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise ConfigError(f"{path} must be a YAML mapping.")
    return data


def load_box_sets(path: Path) -> BoxConfig:
    data = load_yaml(path)
    raw_sets = data.get("sets") or {}
    if not isinstance(raw_sets, dict):
        raise ConfigError(f"{path}: 'sets' must be a mapping of export title → films.")
    sets: list[BoxSet] = []
    for key, body in raw_sets.items():
        sets.append(_parse_set(str(key), body, path))
    silent_raw = data.get("not_box_sets") or []
    if not isinstance(silent_raw, list):
        raise ConfigError(f"{path}: 'not_box_sets' must be a list of titles.")
    silent = [str(item) for item in silent_raw]
    return BoxConfig(sets, silent, _resolver_settings(data.get("resolvers"), path))


def _parse_set(key: str, body: object, path: Path) -> BoxSet:
    if not isinstance(body, dict):
        raise ConfigError(f"{path}: box set {key!r} must be a mapping.")
    skip = bool(body.get("skip", False))
    reason = str(body.get("reason") or "")
    notes = str(body.get("notes") or "").strip()
    uncertain = bool(body.get("uncertain", False))
    films: list[BoxFilm] = []
    if not skip:
        raw_films = body.get("films")
        if not isinstance(raw_films, list) or not raw_films:
            raise ConfigError(f"{path}: box set {key!r} needs a non-empty 'films' list.")
        for index, raw in enumerate(raw_films, start=1):
            films.append(_parse_film(key, index, raw, path))
    return BoxSet(
        key=key,
        films=films,
        uncertain=uncertain,
        notes=notes,
        skip=skip,
        reason=reason,
        source=str(body.get("source") or "").strip(),
    )


def _resolver_settings(raw: object, path: Path) -> ResolverSettings:
    if raw is None:
        return ResolverSettings()
    if not isinstance(raw, dict):
        raise ConfigError(f"{path}: 'resolvers' must be a mapping.")
    return ResolverSettings(
        bluray_com=_flag(raw, "bluray_com", path),
        tmdb_collection=_flag(raw, "tmdb_collection", path),
        director=_flag(raw, "director", path),
        llm=_flag(raw, "llm", path),
    )


def _flag(raw: dict, name: str, path: Path) -> bool:
    if name not in raw:
        return True
    value = raw[name]
    if not isinstance(value, bool):
        raise ConfigError(f"{path}: resolvers.{name} must be true or false.")
    return value


def physical_disc_count(disc: Disc) -> int | None:
    counts = [count for count in (disc.bluray_discs, disc.dvd_discs) if count is not None]
    if not counts:
        return None
    return sum(counts)


def _parse_film(set_key: str, index: int, raw: object, path: Path) -> BoxFilm:
    if not isinstance(raw, dict):
        raise ConfigError(
            f"{path}: film {index} in {set_key!r} must be a mapping with title/year or tmdb_id."
        )
    title = raw.get("title")
    title_text = str(title).strip() if title else None
    tmdb_id = raw.get("tmdb_id", raw.get("tmdbID"))
    if tmdb_id is not None and not isinstance(tmdb_id, int):
        raise ConfigError(f"{path}: tmdb_id in {set_key!r} film {index} must be an integer.")
    if not title_text and tmdb_id is None:
        raise ConfigError(f"{path}: film {index} in {set_key!r} needs a title or tmdb_id.")
    year = raw.get("year")
    if year is not None and not isinstance(year, int):
        raise ConfigError(f"{path}: year in {set_key!r} film {index} must be an integer.")
    format_value = raw.get("format")
    parsed_format = None
    if format_value:
        try:
            parsed_format = normalize_format(str(format_value))
        except ValueError as exc:
            raise ConfigError(f"{path}: {set_key!r} film {index}: {exc}") from exc
    note = str(raw.get("note") or "").strip()
    uncertain = raw.get("uncertain", False)
    if not isinstance(uncertain, bool):
        raise ConfigError(
            f"{path}: uncertain on {set_key!r} film {index} must be true or false."
        )
    return BoxFilm(
        title=title_text,
        year=year,
        tmdb_id=tmdb_id,
        format=parsed_format,
        note=note,
        uncertain=uncertain,
    )


class Expansion:
    def __init__(self) -> None:
        self.films: list[FilmCopy] = []
        self.suspected: list[SuspectedSet] = []
        self.skipped: list[SkippedTitle] = []
        self.used_keys: set[str] = set()

    def unused_sets(self, config: BoxConfig) -> list[str]:
        return [item.key for item in config.sets if normalize_key(item.key) not in self.used_keys]


def expand_discs(
    discs: list[Disc],
    config: BoxConfig,
    skip_titles: dict[str, str],
) -> Expansion:
    """Split mapped box sets. Disc release dates are never used as film years.

    ``skip_titles`` maps a normalised export title to a reason (TV seasons and
    anything listed under ``skip`` in the overrides file).
    """
    result = Expansion()
    for disc in discs:
        norm = normalize_key(disc.title)
        # Explicit skip and a mapped set win over the TV-title heuristic.
        if norm in skip_titles:
            result.skipped.append(
                SkippedTitle(disc.title, skip_titles[norm], disc.line_number)
            )
            continue
        box = config.find(disc.title)
        if box is not None:
            result.used_keys.add(normalize_key(box.key))
            if box.skip:
                result.skipped.append(
                    SkippedTitle(disc.title, box.reason or "skip", disc.line_number)
                )
                continue
            for film in box.films:
                result.films.append(_copy_from_box(disc, film))
            continue
        tv = tv_reason(disc.title)
        if tv:
            result.skipped.append(
                SkippedTitle(disc.title, f"TV ({tv})", disc.line_number)
            )
            continue
        result.films.append(
            FilmCopy(
                query_title=search_title(disc.title),
                year=None,
                tmdb_id=None,
                format=disc.format,
                source_title=disc.title,
                from_box_set=False,
                note="",
                line_number=disc.line_number,
            )
        )
        if config.is_silenced(disc.title):
            continue
        reasons = set_reasons(disc.title)
        multi = _multi_disc(disc)
        if multi:
            reasons.append("multiple discs")
        if reasons:
            result.suspected.append(
                SuspectedSet(
                    title=disc.title,
                    reasons=reasons,
                    bluray_discs=disc.bluray_discs,
                    dvd_discs=disc.dvd_discs,
                    line_number=disc.line_number,
                )
            )
    return result


def _copy_from_box(disc: Disc, film: BoxFilm) -> FilmCopy:
    query = film.title or f"tmdb:{film.tmdb_id}"
    return FilmCopy(
        query_title=query,
        year=film.year,
        tmdb_id=film.tmdb_id,
        format=film.format or disc.format,
        source_title=disc.title,
        from_box_set=True,
        note=film.note,
        line_number=disc.line_number,
    )


def _multi_disc(disc: Disc) -> bool:
    total = physical_disc_count(disc)
    return total is not None and total >= 2
