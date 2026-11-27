"""One polite blu-ray.com product lookup for a box set.

Only a search page and a single product URL are fetched. Collection indexes
are never followed. A non-200 response or a body containing ``error42`` disables
this resolver for the rest of the run.
"""

from __future__ import annotations

import gzip
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass

from br2lb.models import Disc

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
SEARCH = "https://www.blu-ray.com/search/?quicksearch=1&keyword={query}"
PRODUCT_LINK = re.compile(
    r'href="(?:https://www\.blu-ray\.com)?(/movies/([^/"#?]+)/(\d+)/?)',
    re.IGNORECASE,
)
ANCHOR = re.compile(
    r'<a\b[^>]*href="(?:https://www\.blu-ray\.com)?(/movies/[^/"#?]+/\d+/?)[^"]*"[^>]*>(.*?)</a>',
    re.IGNORECASE | re.DOTALL,
)
TAG = re.compile(r"<[^>]+>")
MOVIE_COUNT = re.compile(r"\b(\d+)\s+Movies\b", re.IGNORECASE)
BUNDLE_HEADING = re.compile(
    r"this blu-ray bundle includes the following titles",
    re.IGNORECASE,
)
REGION_STOP = re.compile(
    r"<h[12]\b|Similar Movies|User reviews|Discussions",
    re.IGNORECASE,
)
YEAR = re.compile(r"\((\d{4})\)")


@dataclass
class PageFilm:
    title: str
    year: int | None


@dataclass
class BundlePage:
    films: list[PageFilm]
    declared_count: int | None


class BlurayBlocked(Exception):
    """blu-ray.com asked us to stop. The client will not send another request."""


class BlurayComClient:
    def __init__(self, *, pause: float = 3.0, opener=None, sleeper=None):
        self.pause = pause
        self.opener = opener or urllib.request.urlopen
        self.sleeper = sleeper or time.sleep
        self.blocked = False
        self._requests = 0

    def lookup_bundle(self, disc: Disc) -> tuple[BundlePage | None, str]:
        """Return ``(bundle, reason)``. ``bundle`` is None when this set should fall through."""
        if self.blocked:
            return None, "blu-ray.com: skipped after a block"
        query = _search_query(disc)
        try:
            search_html = self._get(SEARCH.format(query=urllib.parse.quote_plus(query)))
        except BlurayBlocked:
            return None, "blu-ray.com: blocked"
        product_path = first_product_path(search_html)
        if not product_path:
            return None, "blu-ray.com: no product page"
        try:
            page = self._get("https://www.blu-ray.com" + product_path)
        except BlurayBlocked:
            return None, "blu-ray.com: blocked"
        bundle = parse_bundle_page(page)
        if bundle is None:
            return None, "blu-ray.com: page has no bundle list"
        if bundle.declared_count is not None and bundle.declared_count != len(bundle.films):
            return (
                None,
                f"blu-ray.com: declared {bundle.declared_count} movies "
                f"but parsed {len(bundle.films)}",
            )
        if len(bundle.films) < 2:
            return None, "blu-ray.com: bundle list has fewer than 2 films"
        return bundle, ""

    def _get(self, url: str) -> str:
        if self._requests and self.pause:
            self.sleeper(self.pause)
        self._requests += 1
        request = urllib.request.Request(
            url,
            headers={
                "User-Agent": BROWSER_UA,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "en-US,en;q=0.9",
                "Accept-Encoding": "gzip",
            },
        )
        try:
            with self.opener(request, timeout=30) as response:
                status = getattr(response, "status", 200) or 200
                raw = response.read()
                headers = getattr(response, "headers", {}) or {}
                encoding = ""
                if hasattr(headers, "get"):
                    encoding = headers.get("Content-Encoding") or ""
                body = _decode_body(raw, encoding)
        except urllib.error.HTTPError as exc:
            self.blocked = True
            raise BlurayBlocked(f"HTTP {exc.code}") from None
        except urllib.error.URLError as exc:
            self.blocked = True
            raise BlurayBlocked(str(exc.reason)) from None
        if status != 200 or "error42" in body.casefold():
            self.blocked = True
            raise BlurayBlocked("error42" if "error42" in body.casefold() else f"HTTP {status}")
        return body


def first_product_path(html: str) -> str | None:
    """First movie product URL. Search pages and collection indexes are ignored."""
    for match in PRODUCT_LINK.finditer(html):
        path = match.group(1)
        if not path.endswith("/"):
            path += "/"
        slug = match.group(2)
        if slug.casefold() in {"search", "collections", "collection"}:
            continue
        return path
    return None


def parse_bundle_page(html: str) -> BundlePage | None:
    heading = BUNDLE_HEADING.search(html)
    if not heading:
        return None
    region = html[heading.end() :]
    stop = REGION_STOP.search(region)
    if stop:
        region = region[: stop.start()]
    region = region[:20000]
    films: list[PageFilm] = []
    seen: set[str] = set()
    for match in ANCHOR.finditer(region):
        path = match.group(1).rstrip("/")
        title = _anchor_text(match.group(2))
        if not title or path in seen:
            continue
        seen.add(path)
        year_match = YEAR.search(title)
        year = int(year_match.group(1)) if year_match else None
        if year_match:
            title = YEAR.sub("", title).strip()
        films.append(PageFilm(title=title, year=year))
    declared = _declared_count(html)
    return BundlePage(films=films, declared_count=declared)


def _declared_count(html: str) -> int | None:
    match = MOVIE_COUNT.search(TAG.sub(" ", html))
    if not match:
        return None
    return int(match.group(1))


def _anchor_text(inner: str) -> str:
    text = TAG.sub(" ", inner)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _search_query(disc: Disc) -> str:
    for code in (disc.ean, disc.upc):
        digits = re.sub(r"\D", "", code or "")
        if len(digits) >= 8:
            return digits
    return disc.title


def _decode_body(raw: bytes, encoding: str) -> str:
    if "gzip" in encoding.casefold() or raw[:2] == b"\x1f\x8b":
        try:
            raw = gzip.decompress(raw)
        except gzip.BadGzipFile:
            pass
    return raw.decode("utf-8", "replace")
