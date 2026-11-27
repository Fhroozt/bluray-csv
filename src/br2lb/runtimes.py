"""Fill missing TMDb runtimes from a manual config, then from a Gemini cache."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import yaml

from br2lb.models import ConfigError, LibraryFilm


@dataclass
class RuntimeFill:
    tmdb_id: int
    title: str
    year: int | None
    directors: str
    runtime_minutes: int | None
    confidence: str | None
    source: str | None
    origin: str
    note: str


def fill_runtimes(
    library: list[LibraryFilm],
    runtimes_path: Path | None,
    gemini_cache_path: Path | None,
    llm,
) -> list[RuntimeFill]:
    """Apply manual runtimes, then cached or fresh Gemini answers.

    A manual value replaces both TMDb and Gemini. Gemini is asked only when
    TMDb has no runtime and there is no manual value. A parsed answer, including
    an explicit null, is cached. A failed request is not cached.
    """
    overrides = _load_overrides(runtimes_path)
    cached = _load_gemini_cache(gemini_cache_path)
    changed = False
    fills: list[RuntimeFill] = []
    for film in sorted(library, key=lambda item: item.movie.tmdb_id):
        movie = film.movie
        if movie.tmdb_id in overrides:
            movie.runtime = overrides[movie.tmdb_id]
            fills.append(_fill(movie, movie.runtime, None, None, "manual", ""))
            continue
        if movie.runtime is not None:
            continue
        cached_answer = cached.get(movie.tmdb_id)
        if cached_answer is not None:
            movie.runtime = cached_answer["runtime_minutes"]
            fills.append(
                _fill(
                    movie,
                    cached_answer["runtime_minutes"],
                    cached_answer.get("confidence"),
                    cached_answer.get("source"),
                    "gemini",
                    "",
                )
            )
            continue
        if llm is None:
            fills.append(_fill(movie, None, None, None, "missing", "Ingen nyckel, inte frågad."))
            continue
        answer, error = llm.ask_runtime(movie)
        if answer is None:
            fills.append(_fill(movie, None, None, None, "missing", error or "Frågan misslyckades."))
            continue
        cached[movie.tmdb_id] = {
            "title": movie.title,
            "year": movie.year,
            "directors": list(movie.directors),
            "runtime_minutes": answer["runtime_minutes"],
            "confidence": answer.get("confidence"),
            "source": answer.get("source"),
        }
        changed = True
        movie.runtime = answer["runtime_minutes"]
        fills.append(
            _fill(
                movie,
                answer["runtime_minutes"],
                answer.get("confidence"),
                answer.get("source"),
                "gemini",
                "",
            )
        )
    if changed and gemini_cache_path is not None:
        _save_gemini_cache(gemini_cache_path, cached)
    return fills


def _fill(movie, minutes, confidence, source, origin, note) -> RuntimeFill:
    return RuntimeFill(
        tmdb_id=movie.tmdb_id,
        title=movie.title,
        year=movie.year,
        directors=", ".join(movie.directors),
        runtime_minutes=minutes,
        confidence=confidence,
        source=source,
        origin=origin,
        note=note,
    )


def _load_overrides(path: Path | None) -> dict[int, int]:
    if path is None or not path.exists():
        return {}
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        raise ConfigError(f"Could not parse {path}: {exc}") from exc
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise ConfigError(f"{path} must be a YAML mapping.")
    raw = data.get("overrides") or {}
    if not isinstance(raw, dict):
        raise ConfigError(f"{path}: overrides must be a mapping of tmdb id to minutes.")
    overrides: dict[int, int] = {}
    for key, value in raw.items():
        try:
            tmdb_id = int(key)
        except (TypeError, ValueError) as exc:
            raise ConfigError(f"{path}: override key {key!r} is not a TMDb id.") from exc
        minutes = value.get("runtime") if isinstance(value, dict) else value
        if isinstance(minutes, bool) or not isinstance(minutes, int) or minutes <= 0:
            raise ConfigError(f"{path}: runtime for tmdb {tmdb_id} must be a positive number of minutes.")
        overrides[tmdb_id] = minutes
    return overrides


def _load_gemini_cache(path: Path | None) -> dict[int, dict]:
    if path is None or not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ConfigError(f"Could not parse {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ConfigError(f"{path} must be a JSON object.")
    loaded: dict[int, dict] = {}
    for key, value in data.items():
        if not isinstance(value, dict):
            continue
        try:
            tmdb_id = int(key)
        except (TypeError, ValueError):
            continue
        minutes = value.get("runtime_minutes")
        if minutes is not None and (isinstance(minutes, bool) or not isinstance(minutes, int) or minutes <= 0):
            continue
        loaded[tmdb_id] = value
    return loaded


def _save_gemini_cache(path: Path, cached: dict[int, dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {str(tmdb_id): cached[tmdb_id] for tmdb_id in sorted(cached)}
    path.write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
