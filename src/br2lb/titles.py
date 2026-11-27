from __future__ import annotations

import re
import unicodedata

# Suffixes that show up on disc titles but are not part of the film title.
_4K_RE = re.compile(r"\s+4K\s*$", re.IGNORECASE)
_EDITION_RE = re.compile(
    r"""
    (?:\s*[-–—:]\s*|\s+)
    (?:
        collectors?\s+edition |
        collector's\s+edition |
        limited\s+edition |
        special\s+edition |
        deluxe\s+edition |
        ultimate\s+edition |
        steelbook |
        digibook |
        digipak |
        blu-?ray |
        uhd
    )
    \s*$
    """,
    re.IGNORECASE | re.VERBOSE,
)

_SET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bcollections?\b", re.I), "collection"),
    (re.compile(r"\btrilog(?:y|ies)\b", re.I), "trilogy"),
    (re.compile(r"\bantholog(?:y|ies)\b", re.I), "anthology"),
    (re.compile(r"\bfilms?\s+by\b", re.I), "films by"),
    (re.compile(r"\b\d+\s*-\s*films?\b", re.I), "n-film"),
    (re.compile(r"\bchapters\b", re.I), "chapters"),
    (re.compile(r"\bsagas?\b", re.I), "saga"),
    (re.compile(r"\bbox\s*sets?\b", re.I), "box set"),
    (re.compile(r"\bboxsets?\b", re.I), "boxset"),
    (re.compile(r"\bcoffrets?\b", re.I), "coffret"),
    (re.compile(r"\bdouble\s+features?\b", re.I), "double feature"),
    (re.compile(r"\btriple\s+features?\b", re.I), "triple feature"),
    (re.compile(r"\bcomplete\s+\d+\b", re.I), "complete N"),
]

_TV_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bseasons?\s*\d", re.I), "season"),
    (re.compile(r"\bsäsong(?:er)?\s*\d", re.I), "säsong"),
    (re.compile(r"\bthe\s+complete\s+series\b", re.I), "complete series"),
    (re.compile(r"\bcomplete\s+series\b", re.I), "complete series"),
    (re.compile(r"\btv[\s-]*series\b", re.I), "tv series"),
    (re.compile(r"\btv[\s-]*serie\b", re.I), "tv-serie"),
]

_FORMAT_ALIASES = {
    "4k": "4k",
    "uhd": "4k",
    "bluray": "bluray",
    "blu-ray": "bluray",
    "blu ray": "bluray",
    "bd": "bluray",
    "dvd": "dvd",
}


def strip_4k(title: str) -> str:
    return _4K_RE.sub("", title).strip()


def strip_edition(title: str) -> str:
    current = title.strip()
    while True:
        nxt = _EDITION_RE.sub("", current).strip(" -–—:")
        if nxt == current:
            return current
        current = nxt


def search_title(title: str) -> str:
    """Title to send to TMDb: no format suffix and no edition words."""
    return strip_edition(strip_4k(title)).strip()


def detect_format(title: str, bluray_discs: int | None, dvd_discs: int | None) -> str:
    """4K is marked with a trailing `` 4K``. DVD-only rows have no Blu-ray discs."""
    if _4K_RE.search(title):
        return "4k"
    if (bluray_discs or 0) == 0 and (dvd_discs or 0) > 0:
        return "dvd"
    return "bluray"


def normalize_format(value: str) -> str:
    key = value.strip().casefold()
    if key not in _FORMAT_ALIASES:
        allowed = ", ".join(sorted(set(_FORMAT_ALIASES.values())))
        raise ValueError(f"Unknown format {value!r}. Use one of: {allowed}.")
    return _FORMAT_ALIASES[key]


def normalize_key(title: str) -> str:
    """Loose identity for config keys. Keeps the 4K suffix and accents."""
    text = unicodedata.normalize("NFC", title)
    text = (
        text.replace("\u2019", "'")
        .replace("\u2018", "'")
        .replace("`", "'")
        .replace("\u2013", "-")
        .replace("\u2014", "-")
    )
    text = re.sub(r"\s+", " ", text).strip().casefold()
    return text


def normalize_for_match(title: str) -> str:
    """Compare TMDb titles. Accents, articles, and punctuation should not matter."""
    text = strip_edition(strip_4k(title))
    text = unicodedata.normalize("NFKD", text)
    text = "".join(char for char in text if not unicodedata.combining(char))
    text = text.casefold()
    text = (
        text.replace("\u2019", "'")
        .replace("\u2018", "'")
        .replace("`", "'")
    )
    text = text.replace("'", "")
    text = text.replace("&", " and ")
    text = re.sub(r"[^a-z0-9]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    for article in ("the ", "a ", "an "):
        if text.startswith(article):
            text = text[len(article) :]
            break
    return text


def set_reasons(title: str) -> list[str]:
    return [label for pattern, label in _SET_PATTERNS if pattern.search(title)]


def tv_reason(title: str) -> str | None:
    for pattern, label in _TV_PATTERNS:
        if pattern.search(title):
            return label
    return None


def titles_match(left: str, right: str) -> bool:
    return normalize_for_match(left) == normalize_for_match(right) and bool(
        normalize_for_match(left)
    )


def is_subtitle_extension(query: str, candidate: str) -> bool:
    """True when one title is the other plus a subtitle (``Mad Max 2`` / ``Mad Max 2: The Road Warrior``)."""
    left = normalize_for_match(query)
    right = normalize_for_match(candidate)
    if not left or not right or left == right:
        return False
    if len(left.split()) >= 2 and right.startswith(left + " "):
        return True
    if len(right.split()) >= 2 and left.startswith(right + " "):
        return True
    return False
