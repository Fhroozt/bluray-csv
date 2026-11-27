"""Fill missing box-set entries and remember them in ``box_sets.yaml``.

Resolvers run in order. A confident hit stops the chain. Director filmography
and the optional language model only propose a list, always marked uncertain,
and the model is asked only when nothing earlier produced a list.
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from br2lb.bluray_web import BlurayBlocked, BlurayComClient
from br2lb.boxsets import BoxConfig, physical_disc_count
from br2lb.models import Disc
from br2lb.titles import normalize_key, set_reasons, strip_4k, tv_reason
from br2lb.tmdb import TMDbAuthError, TMDbError, redact

_WORD_COUNTS = {
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
}
_COUNT_RE = re.compile(
    r"\b(\d+)\s*-\s*films?\b|\b(\d+)\s+chapters?\b|\b(\d+)\s+movies?\b",
    re.IGNORECASE,
)
_WORD_COUNT_RE = re.compile(
    r"\b(two|three|four|five|six|seven|eight|nine)\s+(?:films?|movies?|chapters?)\b",
    re.IGNORECASE,
)
_NOISE_RE = re.compile(
    r"\b(\d+\s*-\s*films?|trilogy|anthology|collection|complete|ultimate|uhd|blu-?ray|chapters?)\b",
    re.IGNORECASE,
)
_DIRECTOR_PATTERNS = (
    re.compile(r"\bfilms?\s+by\s+(.+)$", re.IGNORECASE),
    re.compile(r"\bfables?\s+by\s+(.+)$", re.IGNORECASE),
    re.compile(r"^(.+?):\s+a\s+curzon\s+collection\b", re.IGNORECASE),
    re.compile(r"^(.+?):\s+collected\s+works\b", re.IGNORECASE),
    re.compile(r"^(.+?)'s\s+\S", re.IGNORECASE),
    re.compile(r"^(?:the\s+)?(.+?)\s+collection$", re.IGNORECASE),
)
_NAME_STOP = {
    "the",
    "and",
    "collection",
    "trilogy",
    "anthology",
    "saga",
    "film",
    "films",
    "movie",
    "movies",
    "chapter",
    "chapters",
    "complete",
    "ultimate",
    "blu",
    "ray",
    "box",
    "set",
    "edition",
    "curzon",
    "works",
    "collected",
    "volume",
    "part",
    "parts",
    "uhd",
    "bundle",
}


@dataclass
class ProposedFilm:
    title: str
    year: int | None = None
    tmdb_id: int | None = None


@dataclass
class Proposal:
    films: list[ProposedFilm]
    source: str
    uncertain: bool
    notes: str


@dataclass
class SetAttempt:
    title: str
    proposal: Proposal | None = None
    failures: list[str] = field(default_factory=list)


def expected_film_count(title: str) -> int | None:
    """How many films the title itself promises, if it says so."""
    match = _COUNT_RE.search(title)
    if match:
        return int(next(group for group in match.groups() if group))
    match = _WORD_COUNT_RE.search(title)
    if match:
        return _WORD_COUNTS[match.group(1).casefold()]
    if re.search(r"\btrilog", title, re.IGNORECASE):
        return 3
    if re.search(r"\bdouble\s+features?\b", title, re.IGNORECASE):
        return 2
    if re.search(r"\btriple\s+features?\b", title, re.IGNORECASE):
        return 3
    return None


def director_name(title: str) -> str | None:
    text = strip_4k(title).strip()
    for pattern in _DIRECTOR_PATTERNS:
        match = pattern.search(text)
        if not match:
            continue
        name = _tidy_name(match.group(1))
        if name and len(name.split()) >= 2:
            return name
    return None


def person_phrases(title: str) -> list[str]:
    """Capitalised names a TMDb collection should be filtered by."""
    text = strip_4k(title)
    phrases: list[str] = []
    before_count = re.search(
        r"((?:[A-Z][a-zA-Z.'’\-]+\s+){1,4})(?=\d+\s*-\s*films?\b)",
        text,
    )
    if before_count:
        phrases.extend(_windows(_tidy_name(before_count.group(1))))
    named = director_name(text)
    if named:
        phrases.extend(_windows(named))
    by_name = re.search(
        r"\bby\s+([A-ZÀ-ÖØ-Þ][\w.'’\-]+(?:\s+[A-ZÀ-ÖØ-Þ][\w.'’\-]+){0,3})",
        text,
    )
    if by_name:
        phrases.extend(_windows(by_name.group(1)))
    unique: list[str] = []
    seen: set[str] = set()
    for phrase in phrases:
        key = phrase.casefold()
        if key in seen or len(phrase.split()) < 2:
            continue
        seen.add(key)
        unique.append(phrase)
    return unique[:4]


def plausible_disc_count(expected: int, discs: int | None) -> bool:
    if discs is None:
        return True
    if expected < 2:
        return False
    if discs <= 1 and expected > 2:
        return False
    return expected <= max(discs, 1) * 3


def auto_resolve_sets(
    discs: list[Disc],
    config: BoxConfig,
    box_sets_path: Path,
    *,
    tmdb=None,
    bluray: BlurayComClient | None = None,
    llm=None,
    skip_titles: dict[str, str] | None = None,
) -> tuple[str, int]:
    """Resolve sets that are not in the map yet. Returns ``(report, written)``."""
    attempts: list[SetAttempt] = []
    proposals: list[tuple[str, Proposal]] = []
    seen: set[str] = set()
    for disc in _candidates(discs, config, skip_titles or {}):
        key = normalize_key(disc.title)
        if key in seen:
            continue
        seen.add(key)
        attempt = _resolve_one(disc, config, tmdb=tmdb, bluray=bluray, llm=llm)
        attempts.append(attempt)
        if attempt.proposal is not None:
            proposals.append((disc.title, attempt.proposal))
    if proposals:
        append_resolutions(box_sets_path, proposals)
    report = render_box_review(config, attempts)
    return report, len(proposals)


def append_resolutions(path: Path, proposals: list[tuple[str, Proposal]]) -> None:
    text = path.read_text(encoding="utf-8")
    if text and not text.endswith("\n"):
        text += "\n"
    block = ["\n# auto-resolved sets\n"]
    for title, proposal in proposals:
        block.append(_dump_set(title, proposal))
    insertion = _sets_end(text)
    updated = text[:insertion] + "".join(block) + text[insertion:]
    path.write_text(updated, encoding="utf-8")


def render_box_review(config: BoxConfig, attempts: list[SetAttempt]) -> str:
    lines = [
        "# Boxar att granska",
        "",
        "Nya träffar skrivs in i `config/box_sets.yaml` och löses inte om. "
        "Poster med `uncertain: true` är förslag och ska läsas innan du litar på listan.",
        "",
        "## Nya den här körningen",
        "",
    ]
    fresh = [attempt for attempt in attempts if attempt.proposal is not None]
    if not fresh:
        lines.append("Inga.")
    for attempt in fresh:
        proposal = attempt.proposal
        assert proposal is not None
        flag = "ja" if proposal.uncertain else "nej"
        lines.append(f"- **{attempt.title}** — källa: `{proposal.source}`, osäker: {flag}")
        if proposal.notes:
            lines.append(f"  - {proposal.notes}")
        for film in proposal.films:
            year = "—" if film.year is None else str(film.year)
            ident = f", tmdb {film.tmdb_id}" if film.tmdb_id else ""
            lines.append(f"  - {film.title} ({year}){ident}")
    lines.append("")
    lines.append("## Kunde inte lösas")
    lines.append("")
    missed = [attempt for attempt in attempts if attempt.proposal is None]
    if not missed:
        lines.append("Inga.")
    for attempt in missed:
        lines.append(f"- **{attempt.title}**")
        for failure in attempt.failures:
            lines.append(f"  - {failure}")
    lines.append("")
    lines.append("## Osäkra poster som redan ligger i kartan")
    lines.append("")
    uncertain = [item for item in config.sets if item.uncertain]
    if not uncertain:
        lines.append("Inga.")
    for item in uncertain:
        source = f", källa: `{item.source}`" if item.source else ""
        lines.append(f"- **{item.key}**{source}")
        if item.notes:
            lines.append(f"  - {item.notes}")
    lines.append("")
    lines.append("## Filmer markerade som osäkra")
    lines.append("")
    flagged = [
        (item.key, film)
        for item in config.sets
        for film in item.films
        if film.uncertain
    ]
    if not flagged:
        lines.append("Inga.")
    for key, film in flagged:
        year = "—" if film.year is None else str(film.year)
        ident = f", tmdb {film.tmdb_id}" if film.tmdb_id else ""
        lines.append(f"- **{key}**: {film.title} ({year}){ident}")
    lines.append("")
    return "\n".join(lines)


def _resolve_one(disc: Disc, config: BoxConfig, *, tmdb, bluray, llm) -> SetAttempt:
    attempt = SetAttempt(title=disc.title)
    settings = config.settings
    if settings.bluray_com and bluray is not None:
        proposal, reason = _from_bluray(bluray, disc)
        if proposal is not None:
            attempt.proposal = proposal
            return attempt
        if reason:
            attempt.failures.append(reason)
    if settings.tmdb_collection and tmdb is not None:
        proposal, reason = _from_tmdb_collection(tmdb, disc)
        if proposal is not None:
            attempt.proposal = proposal
            return attempt
        if reason:
            attempt.failures.append(reason)
    if settings.director and tmdb is not None:
        proposal, reason = _from_director(tmdb, disc)
        if proposal is not None:
            attempt.proposal = proposal
            return attempt
        if reason:
            attempt.failures.append(reason)
    if settings.llm and llm is not None:
        proposal, reason = llm.suggest(disc)
        if proposal is not None:
            attempt.proposal = proposal
            return attempt
        if reason:
            attempt.failures.append(reason)
    return attempt


def _from_bluray(client: BlurayComClient, disc: Disc) -> tuple[Proposal | None, str]:
    try:
        bundle, reason = client.lookup_bundle(disc)
    except BlurayBlocked:
        return None, "blu-ray.com: blocked"
    if bundle is None:
        return None, reason
    expected = expected_film_count(disc.title)
    if expected is not None and len(bundle.films) != expected:
        return None, (
            f"blu-ray.com: parsed {len(bundle.films)} films "
            f"but the title says {expected}"
        )
    if expected is not None and len(bundle.films) > expected:
        return None, "blu-ray.com: refused to add more films than the title allows"
    uncertain = bundle.declared_count is None
    note = "Hämtad från blu-ray.com:s produktsida."
    if uncertain:
        note += " Sidan angav inget filmantal, så listan är osäker."
    return (
        Proposal(
            films=[ProposedFilm(title=film.title, year=film.year) for film in bundle.films],
            source="bluray-com",
            uncertain=uncertain,
            notes=note,
        ),
        "",
    )


def _from_tmdb_collection(client, disc: Disc) -> tuple[Proposal | None, str]:
    expected = expected_film_count(disc.title)
    if expected is None:
        return None, "tmdb-collection: title has no film count"
    discs = physical_disc_count(disc)
    if not plausible_disc_count(expected, discs):
        return None, f"tmdb-collection: {expected} films is not plausible for {discs} discs"
    search = getattr(client, "search_collections", None)
    parts_of = getattr(client, "collection_parts", None)
    if not callable(search) or not callable(parts_of):
        return None, ""
    try:
        person_id, person_name = _named_person(client, disc.title)
        for query in _collection_queries(disc.title):
            for hit in search(query)[:3]:
                name, parts = parts_of(int(hit["id"]))
                if len(parts) != expected or len(parts) > expected:
                    continue
                if person_id is not None and not _collection_has_person(
                    client, name, parts, person_id, person_name
                ):
                    continue
                films = [
                    ProposedFilm(title=part["title"], year=part["year"], tmdb_id=part["id"])
                    for part in parts
                ]
                return (
                    Proposal(
                        films=films,
                        source="tmdb-collection",
                        uncertain=False,
                        notes=(
                            f"TMDb-samling {name!r} med {expected} filmer, "
                            "samma antal som titeln anger."
                        ),
                    ),
                    "",
                )
    except TMDbAuthError:
        raise
    except TMDbError as exc:
        return None, f"tmdb-collection: {exc}"
    return None, "tmdb-collection: no collection with that film count"


def _from_director(client, disc: Disc) -> tuple[Proposal | None, str]:
    name = director_name(disc.title)
    if not name:
        return None, ""
    credits_for = getattr(client, "director_credits", None)
    people = getattr(client, "search_people", None)
    if not callable(credits_for) or not callable(people):
        return None, ""
    cap = expected_film_count(disc.title)
    if cap is None:
        cap = physical_disc_count(disc)
    if cap is None or cap < 2:
        return None, "director-filmography: no count to size the proposal"
    try:
        person = _exact_person(people(name), name)
        if person is None:
            return None, f"director-filmography: no TMDb person named {name}"
        credits = credits_for(int(person["id"]))
    except TMDbAuthError:
        raise
    except TMDbError as exc:
        return None, f"director-filmography: {exc}"
    if len(credits) < 2:
        return None, "director-filmography: fewer than 2 directing credits"
    chosen = credits[:cap]
    if len(chosen) > cap:
        return None, "director-filmography: refused to add more films than the cap"
    return (
        Proposal(
            films=[
                ProposedFilm(title=film["title"], year=film["year"], tmdb_id=film["id"])
                for film in chosen
            ],
            source="director-filmography",
            uncertain=True,
            notes=(
                f"Förslag från {name}s regi-krediter hos TMDb, "
                f"begränsat till {cap} filmer. Kontrollera urvalet."
            ),
        ),
        "",
    )


def _named_person(client, title: str) -> tuple[int | None, str]:
    people = getattr(client, "search_people", None)
    if not callable(people):
        return None, ""
    found = []
    for phrase in person_phrases(title):
        try:
            match = _exact_person(people(phrase), phrase)
        except TMDbError:
            continue
        if match is not None:
            found.append(match)
    if not found:
        return None, ""
    # Prefer the longest exact name so "Sean Connery" beats a shorter fragment.
    found.sort(key=lambda person: (-len(person["name"].split()), -float(person.get("popularity") or 0)))
    best = found[0]
    return int(best["id"]), best["name"]


def _exact_person(results: list[dict], query: str) -> dict | None:
    wanted = query.casefold()
    matches = [
        person
        for person in results
        if (person.get("name") or "").casefold() == wanted
        and (person.get("known_for_department") or "Acting") in {"Acting", "Directing"}
    ]
    if not matches:
        return None
    matches.sort(key=lambda person: -float(person.get("popularity") or 0))
    return matches[0]


def _collection_has_person(client, collection_name: str, parts: list[dict], person_id: int, person_name: str) -> bool:
    if person_name and person_name.casefold() in collection_name.casefold():
        return True
    credits = getattr(client, "credit_person_ids", None)
    if not callable(credits):
        return False
    for part in parts:
        try:
            ids = credits(int(part["id"]))
        except TMDbError:
            return False
        if person_id not in ids:
            return False
    return True


def _collection_queries(title: str) -> list[str]:
    base = strip_4k(title).strip()
    short = _NOISE_RE.sub(" ", base)
    short = re.sub(r"\s+", " ", short).strip(" :-")
    queries = [base]
    if short and short.casefold() != base.casefold():
        queries.append(short)
    return queries[:2]


def _candidates(discs: list[Disc], config: BoxConfig, skip_titles: dict[str, str]) -> list[Disc]:
    found = []
    for disc in discs:
        if normalize_key(disc.title) in skip_titles:
            continue
        if tv_reason(disc.title):
            continue
        if config.find(disc.title) is not None or config.is_silenced(disc.title):
            continue
        multi = physical_disc_count(disc)
        if set_reasons(disc.title) or (multi is not None and multi >= 2):
            found.append(disc)
    return found


def _tidy_name(value: str) -> str:
    text = value.strip(" :-")
    words = [word for word in re.split(r"\s+", text) if word]
    while words and words[0].casefold() in _NAME_STOP:
        words.pop(0)
    while words and words[-1].casefold().strip(":-") in _NAME_STOP:
        words.pop()
    return " ".join(words).strip()


def _windows(name: str) -> list[str]:
    words = [
        word
        for word in name.split()
        if word.casefold() not in _NAME_STOP and not any(char.isdigit() for char in word)
    ]
    found = []
    # Two-word names are the usual actor/director form, so they come first.
    for length in (2, 3):
        if length > len(words):
            continue
        for start in range(len(words) - length + 1):
            found.append(" ".join(words[start : start + length]))
    return found


def _dump_set(title: str, proposal: Proposal) -> str:
    films = []
    for film in proposal.films:
        item: dict = {"title": film.title}
        if film.year is not None:
            item["year"] = film.year
        if film.tmdb_id is not None:
            item["tmdb_id"] = film.tmdb_id
        films.append(item)
    payload = {
        title: {
            "uncertain": proposal.uncertain,
            "source": proposal.source,
            "notes": proposal.notes,
            "films": films,
        }
    }
    dumped = yaml.safe_dump(payload, allow_unicode=True, sort_keys=False, width=88)
    indented = "\n".join(("  " + line if line.strip() else line) for line in dumped.splitlines())
    return indented + "\n"


def _sets_end(text: str) -> int:
    lines = text.splitlines(keepends=True)
    sets_at = None
    for index, line in enumerate(lines):
        if re.match(r"^sets:\s*$", line):
            sets_at = index
            break
    if sets_at is None:
        raise ValueError("box_sets.yaml has no top-level sets: key")
    for index in range(sets_at + 1, len(lines)):
        if re.match(r"^[A-Za-z_][^:]*:\s*", lines[index]):
            return sum(len(lines[pos]) for pos in range(index))
    return len(text)


GEMINI_API_ROOT = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_GEMINI_MODEL = "gemini-3.8-flash"
# First match wins. LLM_API_KEY is the name the workflow used to read before
# this step called Gemini, so an existing secret under that name still works.
_GEMINI_KEY_ENVS = ("GEMINI_API_KEY", "GOOGLE_API_KEY", "LLM_API_KEY")


class LlmClient:
    """Gemini generateContent client. Missing when no API key is set."""

    def __init__(self, api_key: str, *, model: str, opener=None):
        self.api_key = api_key
        self.model = model
        self.opener = opener or urllib.request.urlopen

    @classmethod
    def from_env(cls, opener=None) -> LlmClient | None:
        key = ""
        for name in _GEMINI_KEY_ENVS:
            key = os.environ.get(name, "").strip()
            if key:
                break
        if not key:
            return None
        model = os.environ.get("GEMINI_MODEL", DEFAULT_GEMINI_MODEL).strip() or DEFAULT_GEMINI_MODEL
        return cls(key, model=model, opener=opener)

    def suggest(self, disc: Disc) -> tuple[Proposal | None, str]:
        expected = expected_film_count(disc.title)
        cap = expected if expected is not None else physical_disc_count(disc)
        prompt = {
            "title": disc.title,
            "discs": physical_disc_count(disc),
            "expected_films": expected,
            "ean": disc.ean,
        }
        system = (
            "You list the individual feature films in a physical Blu-ray box set. "
            "Reply with JSON only, shaped as "
            '{"films": [{"title": "Title", "year": 1999}]}. '
            "If the product is one film, return {\"films\": []}. "
            "Do not include more films than expected_films when that number is present."
        )
        text, error = self._complete(system, json.dumps(prompt, ensure_ascii=False))
        if text is None:
            return None, error
        films = _films_from_llm(text)
        if films is None:
            return None, "llm: response was not a film list"
        if len(films) < 2:
            return None, "llm: fewer than 2 films"
        if cap is not None and len(films) > cap:
            return None, f"llm: returned {len(films)} films, more than the cap of {cap}"
        return (
            Proposal(
                films=films,
                source="llm",
                uncertain=True,
                notes=(
                    f"Förslag från språkmodellen {self.model}. "
                    "Kontrollera varje film innan listan används."
                ),
            ),
            "",
        )

    def ask_runtime(self, movie) -> tuple[dict | None, str]:
        """Ask for a runtime. A parsed answer may have runtime_minutes null."""
        prompt = {
            "title": movie.title,
            "original_title": movie.original_title,
            "year": movie.year,
            "directors": list(movie.directors),
            "tmdb_id": movie.tmdb_id,
        }
        system = (
            "You look up one film's runtime in minutes. Reply with JSON only, "
            '{"runtime_minutes": 91, "confidence": "high", "source": "where the number comes from"}. '
            "Use null for runtime_minutes, confidence, and source when you do not know. "
            "Do not invent a number."
        )
        text, error = self._complete(system, json.dumps(prompt, ensure_ascii=False))
        if text is None:
            return None, error
        parsed = _runtime_from_llm(text)
        if parsed is None:
            return None, "llm: runtime response was not usable"
        return parsed, ""

    def _complete(self, system: str, user: str) -> tuple[str | None, str]:
        body = json.dumps(
            {
                "systemInstruction": {"parts": [{"text": system}]},
                "contents": [{"role": "user", "parts": [{"text": user}]}],
                "generationConfig": {
                    "temperature": 0,
                    "responseMimeType": "application/json",
                },
            }
        ).encode("utf-8")
        request = urllib.request.Request(
            f"{GEMINI_API_ROOT}/{self.model}:generateContent",
            data=body,
            headers={
                "x-goog-api-key": self.api_key,
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with self.opener(request, timeout=60) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = redact(_read_error(exc), self.api_key)
            return None, f"llm: HTTP {exc.code} {detail[:160]}".rstrip()
        except (urllib.error.URLError, json.JSONDecodeError, TimeoutError) as exc:
            return None, f"llm: {redact(str(exc), self.api_key)}"
        return _gemini_text(payload), ""


def _gemini_text(payload: dict) -> str:
    candidates = payload.get("candidates") or []
    if not candidates:
        return ""
    content = (candidates[0] or {}).get("content") or {}
    parts = content.get("parts") or []
    return "".join(part.get("text", "") for part in parts if isinstance(part, dict))


def _films_from_llm(content: str) -> list[ProposedFilm] | None:
    text = content.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return None
    raw = data.get("films") if isinstance(data, dict) else None
    if not isinstance(raw, list):
        return None
    films = []
    for item in raw:
        if not isinstance(item, dict) or not item.get("title"):
            continue
        year = item.get("year")
        films.append(
            ProposedFilm(
                title=str(item["title"]).strip(),
                year=year if isinstance(year, int) else None,
            )
        )
    return films


def _runtime_from_llm(content: str) -> dict | None:
    text = content.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict) or "runtime_minutes" not in data:
        return None
    minutes = _minutes(data.get("runtime_minutes"))
    if data.get("runtime_minutes") is not None and minutes is None:
        return None
    return {
        "runtime_minutes": minutes,
        "confidence": _optional_text(data.get("confidence")),
        "source": _optional_text(data.get("source")),
    }


def _minutes(value: object) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, float) and value.is_integer():
        return int(value) if value > 0 else None
    if isinstance(value, str) and value.strip().isdigit():
        number = int(value.strip())
        return number if number > 0 else None
    return None


def _optional_text(value: object) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text[:300] if text else None


def _read_error(exc: urllib.error.HTTPError) -> str:
    try:
        raw = exc.read()
    except Exception:
        return ""
    if isinstance(raw, bytes):
        return raw.decode("utf-8", "replace")
    return str(raw or "")
