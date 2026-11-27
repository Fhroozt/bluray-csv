from __future__ import annotations

import sys
from pathlib import Path

from br2lb.boxresolve import auto_resolve_sets
from br2lb.boxsets import expand_discs, load_box_sets
from br2lb.letterboxd import read_letterboxd, rows_from_films, write_letterboxd
from br2lb.lists import apply_list, load_lists, load_overrides, lookup_override
from br2lb.match import choose
from br2lb.models import DuplicateFilm, FilmCopy, LibraryFilm, SearchHit, Unmatched
from br2lb.parser import parse_export
from br2lb.reports import render_diff, render_summary, render_suspected, render_unmatched
from br2lb.tmdb import Cache, CachingClient, TMDbNotFound


def generate(
    *,
    export_path: Path,
    lists_path: Path,
    box_sets_path: Path,
    overrides_path: Path,
    cache_path: Path,
    output_dir: Path,
    client,
    refresh_unmatched: bool = False,
    bluray_client=None,
    llm_client=None,
) -> None:
    discs = parse_export(export_path)
    box_config = load_box_sets(box_sets_path)
    specs = load_lists(lists_path)
    overrides, skip_titles = load_overrides(overrides_path)
    review, written = auto_resolve_sets(
        discs,
        box_config,
        box_sets_path,
        tmdb=client,
        bluray=bluray_client,
        llm=llm_client,
        skip_titles=skip_titles,
    )
    if written:
        box_config = load_box_sets(box_sets_path)
    expansion = expand_discs(discs, box_config, skip_titles)
    cache = Cache(cache_path)
    resolver = Resolver(CachingClient(client, cache), cache, overrides, refresh_unmatched)
    library, unmatched, duplicates = resolver.resolve(expansion.films)
    output_dir.mkdir(parents=True, exist_ok=True)
    reports = output_dir / "reports"
    reports.mkdir(parents=True, exist_ok=True)

    summary_builds = []
    for spec in specs:
        build = apply_list(spec, library)
        csv_path = output_dir / spec.filename
        previous = read_letterboxd(csv_path)
        rows = rows_from_films(build.films)
        size = write_letterboxd(csv_path, rows)
        diff_name = f"reports/{Path(spec.filename).stem}.diff.md"
        (output_dir / diff_name).write_text(
            render_diff(spec.name, spec.filename, previous, rows),
            encoding="utf-8",
        )
        summary_builds.append((build, size, diff_name))
        print(
            f"Wrote {csv_path} ({len(rows)} films)",
            file=sys.stderr,
        )

    (reports / "suspected-box-sets.md").write_text(
        render_suspected(box_config, expansion),
        encoding="utf-8",
    )
    (reports / "box_sets_review.md").write_text(review, encoding="utf-8")
    (reports / "unmatched.md").write_text(render_unmatched(unmatched), encoding="utf-8")
    (reports / "summary.md").write_text(
        render_summary(
            disc_count=len(discs),
            film_count=len(expansion.films),
            matched=len(library),
            unmatched=len(unmatched),
            skipped=len(expansion.skipped),
            duplicates=duplicates,
            builds=summary_builds,
        ),
        encoding="utf-8",
    )
    cache.save()
    print(
        f"Parsed {len(discs)} discs, {len(expansion.films)} films after box sets, "
        f"matched {len(library)}, duplicates {len(duplicates)}, "
        f"unmatched {len(unmatched)}, skipped {len(expansion.skipped)}, "
        f"auto-resolved {written} box sets.",
        file=sys.stderr,
    )


def inspect_export(
    *,
    export_path: Path,
    box_sets_path: Path,
    overrides_path: Path,
    output_dir: Path,
) -> None:
    discs = parse_export(export_path)
    box_config = load_box_sets(box_sets_path)
    _overrides, skip_titles = load_overrides(overrides_path)
    expansion = expand_discs(discs, box_config, skip_titles)
    output_dir.mkdir(parents=True, exist_ok=True)
    reports = output_dir / "reports"
    reports.mkdir(parents=True, exist_ok=True)
    text = render_suspected(box_config, expansion)
    (reports / "suspected-box-sets.md").write_text(text, encoding="utf-8")
    print(
        f"Parsed {len(discs)} discs, {len(expansion.films)} films after box sets, "
        f"{len(expansion.suspected)} suspected sets, {len(expansion.skipped)} skipped.",
        file=sys.stderr,
    )
    print(f"Wrote {reports / 'suspected-box-sets.md'}", file=sys.stderr)


class Resolver:
    def __init__(self, client, cache: Cache, overrides: dict[str, int], refresh_unmatched: bool):
        self.client = client
        self.cache = cache
        self.overrides = overrides
        self.refresh_unmatched = refresh_unmatched

    def resolve(
        self, copies: list[FilmCopy]
    ) -> tuple[list[LibraryFilm], list[Unmatched], list[DuplicateFilm]]:
        library: dict[int, LibraryFilm] = {}
        unmatched: list[Unmatched] = []
        duplicates: list[DuplicateFilm] = []
        for copy in copies:
            movie, problem = self._one(copy)
            if movie is None:
                if problem is None:
                    raise RuntimeError(f"No match result for {copy.query_title!r}.")
                print(
                    f"unmatched: {copy.query_title} ({problem.status})",
                    file=sys.stderr,
                )
                unmatched.append(problem)
                continue
            print(f"matched: {copy.query_title} -> {movie.title} [{movie.tmdb_id}]", file=sys.stderr)
            entry = library.get(movie.tmdb_id)
            if entry is None:
                entry = LibraryFilm(movie=movie)
                library[movie.tmdb_id] = entry
            else:
                duplicates.append(
                    DuplicateFilm(
                        query_title=copy.query_title,
                        source_title=copy.source_title,
                        tmdb_id=movie.tmdb_id,
                        title=movie.title,
                        kept_source=entry.sources[0] if entry.sources else copy.source_title,
                    )
                )
            entry.formats.add(copy.format)
            _append_unique(entry.sources, copy.source_title)
            _append_unique(entry.queries, copy.query_title)
        ordered = list(library.values())
        ordered.sort(key=lambda film: film.movie.tmdb_id)
        return ordered, unmatched, duplicates

    def _one(self, copy: FilmCopy):
        tmdb_id = copy.tmdb_id
        if tmdb_id is None:
            lookup_titles = [copy.query_title]
            if not copy.from_box_set:
                lookup_titles.append(copy.source_title)
            tmdb_id = lookup_override(self.overrides, *lookup_titles)
        if tmdb_id is not None:
            try:
                return self.client.get_movie(tmdb_id), None
            except TMDbNotFound:
                return None, Unmatched(
                    query_title=copy.query_title,
                    year=copy.year,
                    source_title=copy.source_title,
                    status="not-found",
                    candidates=[],
                    note=f"tmdb {tmdb_id}",
                    line_number=copy.line_number,
                )
        if not copy.query_title.strip():
            return None, Unmatched(
                query_title=copy.query_title,
                year=copy.year,
                source_title=copy.source_title,
                status="empty",
                candidates=[],
                note=copy.note,
                line_number=copy.line_number,
            )
        decision = self._search(copy.query_title, copy.year)
        if decision["status"] != "matched" or not decision.get("tmdb_id"):
            return None, Unmatched(
                query_title=copy.query_title,
                year=copy.year,
                source_title=copy.source_title,
                status=decision["status"],
                candidates=[_hit_from_dict(item) for item in decision.get("candidates") or []],
                note=copy.note,
                line_number=copy.line_number,
            )
        try:
            return self.client.get_movie(int(decision["tmdb_id"])), None
        except TMDbNotFound:
            return None, Unmatched(
                query_title=copy.query_title,
                year=copy.year,
                source_title=copy.source_title,
                status="not-found",
                candidates=[],
                note=f"tmdb {decision['tmdb_id']}",
                line_number=copy.line_number,
            )

    def _search(self, query: str, year: int | None) -> dict:
        key = f"{query.casefold()}|{'' if year is None else year}"
        cached = self.cache.get_search(key)
        if cached and not (self.refresh_unmatched and cached.get("status") != "matched"):
            return cached
        hits = self.client.search_movie(query, year)
        decision = choose(hits, query, year)
        if decision.status != "matched" and year is not None:
            broader = self.client.search_movie(query, None)
            decision2 = choose(broader, query, year)
            if decision2.status == "matched" or decision2.candidates:
                decision = decision2
        entry = {
            "query": query,
            "year": year,
            "status": decision.status,
            "tmdb_id": None if decision.hit is None else decision.hit.tmdb_id,
            "candidates": [_hit_to_dict(hit) for hit in decision.candidates],
        }
        self.cache.put_search(key, entry)
        self.cache.save()
        return entry


def _hit_to_dict(hit: SearchHit) -> dict:
    return {
        "tmdb_id": hit.tmdb_id,
        "title": hit.title,
        "original_title": hit.original_title,
        "year": hit.year,
        "vote_count": hit.vote_count,
    }


def _hit_from_dict(raw: dict) -> SearchHit:
    return SearchHit(
        tmdb_id=int(raw["tmdb_id"]),
        title=raw.get("title") or "",
        original_title=raw.get("original_title") or "",
        year=raw.get("year"),
        vote_count=int(raw.get("vote_count") or 0),
    )


def _append_unique(values: list[str], value: str) -> None:
    if value and value not in values:
        values.append(value)
