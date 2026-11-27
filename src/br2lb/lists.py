from __future__ import annotations

from pathlib import Path

from br2lb.boxsets import load_yaml
from br2lb.models import ConfigError, LibraryFilm, ListBuild, ListSpec, ManualRef, TitleOverride
from br2lb.titles import normalize_format, normalize_for_match, normalize_key


def load_lists(path: Path) -> list[ListSpec]:
    data = load_yaml(path)
    raw = data.get("lists")
    if not isinstance(raw, list) or not raw:
        raise ConfigError(f"{path} needs a non-empty 'lists' array.")
    specs: list[ListSpec] = []
    seen_files: set[str] = set()
    for index, body in enumerate(raw, start=1):
        spec = _parse_list(path, index, body)
        if spec.filename in seen_files:
            raise ConfigError(f"{path}: filename {spec.filename!r} is used by more than one list.")
        seen_files.add(spec.filename)
        specs.append(spec)
    return specs


def _parse_list(path: Path, index: int, body: object) -> ListSpec:
    if not isinstance(body, dict):
        raise ConfigError(f"{path}: list {index} must be a mapping.")
    name = str(body.get("name") or "").strip()
    filename = str(body.get("filename") or "").strip()
    if not name:
        raise ConfigError(f"{path}: list {index} needs a name.")
    if "/" in filename or "\\" in filename or not filename.endswith(".csv") or filename.startswith("."):
        raise ConfigError(
            f"{path}: list {name!r} filename must be a plain .csv name, got {filename!r}."
        )
    rules = body.get("rules") or {}
    if not isinstance(rules, dict):
        raise ConfigError(f"{path}: list {name!r} rules must be a mapping.")
    formats = _formats(path, name, rules.get("formats"))
    return ListSpec(
        name=name,
        filename=filename,
        description=str(body.get("description") or "").strip(),
        formats=formats,
        min_runtime=_runtime(path, name, rules.get("min_runtime"), "min_runtime"),
        max_runtime=_runtime(path, name, rules.get("max_runtime"), "max_runtime"),
        genres_include=_genres(rules, "include"),
        genres_exclude=_genres(rules, "exclude"),
        include=_refs(path, name, body.get("include")),
        exclude=_refs(path, name, body.get("exclude")),
    )


def _formats(path: Path, name: str, raw: object) -> set[str] | None:
    if raw is None or raw == []:
        return None
    if not isinstance(raw, list):
        raise ConfigError(f"{path}: list {name!r} formats must be a list.")
    try:
        return {normalize_format(str(item)) for item in raw}
    except ValueError as exc:
        raise ConfigError(f"{path}: list {name!r}: {exc}") from exc


def _runtime(path: Path, name: str, raw: object, label: str) -> int | None:
    if raw is None:
        return None
    if not isinstance(raw, int) or isinstance(raw, bool):
        raise ConfigError(f"{path}: list {name!r} {label} must be an integer number of minutes.")
    return raw


def _genres(rules: dict, key: str) -> list[str]:
    genres = rules.get("genres") or {}
    if not isinstance(genres, dict):
        return []
    raw = genres.get(key) or []
    if not isinstance(raw, list):
        return []
    return [str(item) for item in raw if str(item).strip()]


def _refs(path: Path, name: str, raw: object) -> list[ManualRef]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ConfigError(f"{path}: list {name!r} include/exclude must be a list.")
    refs: list[ManualRef] = []
    for item in raw:
        if isinstance(item, int):
            refs.append(ManualRef(tmdb_id=item))
            continue
        if not isinstance(item, dict):
            raise ConfigError(f"{path}: list {name!r} include/exclude entries must be mappings.")
        tmdb_id = item.get("tmdb_id", item.get("tmdbID"))
        title = item.get("title")
        year = item.get("year")
        if tmdb_id is None and not title:
            raise ConfigError(f"{path}: list {name!r} include/exclude entry needs tmdb_id or title.")
        if tmdb_id is not None and not isinstance(tmdb_id, int):
            raise ConfigError(f"{path}: list {name!r} tmdb_id must be an integer.")
        if year is not None and not isinstance(year, int):
            raise ConfigError(f"{path}: list {name!r} include/exclude year must be an integer.")
        refs.append(
            ManualRef(
                tmdb_id=tmdb_id,
                title=str(title).strip() if title else None,
                year=year,
            )
        )
    return refs


def load_overrides(path: Path) -> tuple[dict[str, TitleOverride], dict[str, str]]:
    """Return (normalised title → override, normalised title → skip reason)."""
    if not path.exists():
        return {}, {}
    data = load_yaml(path)
    overrides: dict[str, TitleOverride] = {}
    raw = data.get("overrides") or {}
    if not isinstance(raw, dict):
        raise ConfigError(f"{path}: 'overrides' must be a mapping of title → tmdb id.")
    for key, value in raw.items():
        entry = _parse_title_override(path, key, value)
        overrides[normalize_key(str(key))] = entry
    skips: dict[str, str] = {}
    raw_skip = data.get("skip") or []
    if not isinstance(raw_skip, list):
        raise ConfigError(f"{path}: 'skip' must be a list.")
    for item in raw_skip:
        if isinstance(item, str):
            skips[normalize_key(item)] = "skip"
            continue
        if not isinstance(item, dict) or not item.get("title"):
            raise ConfigError(f"{path}: skip entries must be a title or {{title, reason}}.")
        skips[normalize_key(str(item["title"]))] = str(item.get("reason") or "skip")
    return overrides, skips


def _parse_title_override(path: Path, key: object, value: object) -> TitleOverride:
    if isinstance(value, int) and not isinstance(value, bool):
        return TitleOverride(tmdb_id=value)
    if isinstance(value, list):
        if not value or len(value) > 2:
            raise ConfigError(
                f"{path}: override {key!r} as a list must be [tmdb_id] or [tmdb_id, runtime]."
            )
        tmdb_id = value[0]
        if not isinstance(tmdb_id, int) or isinstance(tmdb_id, bool):
            raise ConfigError(f"{path}: override {key!r} tmdb id must be an integer.")
        runtime = None
        if len(value) == 2:
            runtime = value[1]
            if not isinstance(runtime, int) or isinstance(runtime, bool) or runtime <= 0:
                raise ConfigError(
                    f"{path}: override {key!r} runtime must be a positive number of minutes."
                )
        return TitleOverride(tmdb_id=tmdb_id, runtime=runtime)
    if isinstance(value, dict):
        tmdb_id = value.get("tmdb_id")
        if not isinstance(tmdb_id, int) or isinstance(tmdb_id, bool):
            raise ConfigError(f"{path}: override {key!r} must include an integer tmdb_id.")
        runtime = value.get("runtime")
        if runtime is not None and (
            isinstance(runtime, bool) or not isinstance(runtime, int) or runtime <= 0
        ):
            raise ConfigError(
                f"{path}: override {key!r} runtime must be a positive number of minutes."
            )
        return TitleOverride(tmdb_id=tmdb_id, runtime=runtime)
    raise ConfigError(
        f"{path}: override {key!r} must be a tmdb id, [tmdb_id, runtime], or {{tmdb_id, runtime?}}."
    )


def lookup_override(overrides: dict[str, TitleOverride], *titles: str) -> int | None:
    for title in titles:
        if not title:
            continue
        found = overrides.get(normalize_key(title))
        if found is not None:
            return found.tmdb_id
    return None


def lookup_override_runtime(overrides: dict[str, TitleOverride], *titles: str) -> int | None:
    for title in titles:
        if not title:
            continue
        found = overrides.get(normalize_key(title))
        if found is not None and found.runtime is not None:
            return found.runtime
    return None


def apply_list(spec: ListSpec, library: list[LibraryFilm]) -> ListBuild:
    """Exclude wins over include. Include wins over the filter rules."""
    excluded = [film for film in library if _matches_any(spec.exclude, film)]
    excluded_ids = {film.movie.tmdb_id for film in excluded}
    selected: list[LibraryFilm] = []
    missing_runtime: list[LibraryFilm] = []
    for film in library:
        if film.movie.tmdb_id in excluded_ids:
            continue
        if _matches_any(spec.include, film):
            selected.append(film)
            continue
        if not _passes_filters(spec, film):
            continue
        if spec.has_runtime_rule and film.movie.runtime is None:
            missing_runtime.append(film)
            continue
        if not _passes_runtime(spec, film):
            continue
        selected.append(film)
    selected.sort(key=lambda film: (
        film.movie.title.casefold(),
        film.movie.year or 0,
        film.movie.tmdb_id,
    ))
    selected = _one_per_film(selected)
    missing_runtime = _one_per_film(missing_runtime)
    selected_ids = {film.movie.tmdb_id for film in selected}
    missing_runtime = [film for film in missing_runtime if film.movie.tmdb_id not in selected_ids]
    unmatched_includes = [
        ref for ref in spec.include if not any(_matches_ref(ref, film) for film in library)
    ]
    return ListBuild(
        spec=spec,
        films=selected,
        missing_runtime=missing_runtime,
        unmatched_includes=unmatched_includes,
    )


def _one_per_film(films: list[LibraryFilm]) -> list[LibraryFilm]:
    seen: set[int] = set()
    kept: list[LibraryFilm] = []
    for film in films:
        if film.movie.tmdb_id in seen:
            continue
        seen.add(film.movie.tmdb_id)
        kept.append(film)
    return kept


def _passes_filters(spec: ListSpec, film: LibraryFilm) -> bool:
    if spec.formats is not None and film.formats.isdisjoint(spec.formats):
        return False
    names = {genre.casefold() for genre in film.movie.genres}
    if spec.genres_include and not any(genre.casefold() in names for genre in spec.genres_include):
        return False
    if spec.genres_exclude and any(genre.casefold() in names for genre in spec.genres_exclude):
        return False
    return True


def _passes_runtime(spec: ListSpec, film: LibraryFilm) -> bool:
    runtime = film.movie.runtime
    if runtime is None:
        return not spec.has_runtime_rule
    if spec.min_runtime is not None and runtime < spec.min_runtime:
        return False
    if spec.max_runtime is not None and runtime > spec.max_runtime:
        return False
    return True


def _matches_any(refs: list[ManualRef], film: LibraryFilm) -> bool:
    return any(_matches_ref(ref, film) for ref in refs)


def _matches_ref(ref: ManualRef, film: LibraryFilm) -> bool:
    if ref.tmdb_id is not None:
        return film.movie.tmdb_id == ref.tmdb_id
    if not ref.title:
        return False
    wanted = normalize_for_match(ref.title)
    names = [film.movie.title, film.movie.original_title, *film.sources, *film.queries]
    if wanted not in {normalize_for_match(name) for name in names if name}:
        return False
    if ref.year is not None and film.movie.year != ref.year:
        return False
    return True
