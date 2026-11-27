from __future__ import annotations

from br2lb.models import Decision, SearchHit
from br2lb.titles import is_subtitle_extension, titles_match

# When several exact hits survive, only auto-pick a film that is clearly the
# well-known one. Obscure ties stay unmatched so they can be overridden.
_DOMINANCE_FLOOR = 50
_DOMINANCE_RATIO = 10


def choose(hits: list[SearchHit], query: str, year: int | None) -> Decision:
    """Pick a TMDb hit. Exact title first; never guess on a partial title."""
    exact = [hit for hit in hits if _exact(query, hit)]
    pool = exact
    if not pool:
        pool = [hit for hit in hits if _subtitle(query, hit)]
    if not pool:
        return Decision(None, "none", _top(hits))
    if year is None:
        return _unique_or_ambiguous(pool)
    same_year = [hit for hit in pool if hit.year == year]
    if same_year:
        return _unique_or_ambiguous(same_year)
    near = [
        hit
        for hit in pool
        if hit.year is not None and abs(hit.year - year) <= 1
    ]
    if near:
        return _unique_or_ambiguous(near)
    return Decision(None, "none", _top(pool))


def _exact(query: str, hit: SearchHit) -> bool:
    return titles_match(query, hit.title) or titles_match(query, hit.original_title)


def _subtitle(query: str, hit: SearchHit) -> bool:
    return is_subtitle_extension(query, hit.title) or is_subtitle_extension(
        query, hit.original_title
    )


def _unique_or_ambiguous(pool: list[SearchHit]) -> Decision:
    ranked = sorted(pool, key=lambda hit: (-hit.vote_count, hit.tmdb_id))
    if len(ranked) == 1:
        return Decision(ranked[0], "matched", [])
    top, second = ranked[0], ranked[1]
    if top.vote_count >= max(_DOMINANCE_FLOOR, second.vote_count * _DOMINANCE_RATIO):
        return Decision(top, "matched", [])
    return Decision(None, "ambiguous", ranked)


def _top(hits: list[SearchHit]) -> list[SearchHit]:
    return sorted(hits, key=lambda hit: (-hit.vote_count, hit.tmdb_id))[:8]
