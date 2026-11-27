from __future__ import annotations

from br2lb.boxsets import BoxConfig, Expansion
from br2lb.letterboxd import exceeds_letterboxd_limit
from br2lb.models import LibraryFilm, ListBuild, ManualRef, Unmatched

_REASON_SV = {
    "collection": "collection",
    "trilogy": "trilogy",
    "anthology": "anthology",
    "films by": "films by",
    "n-film": "N-Film",
    "chapters": "chapters",
    "saga": "saga",
    "box set": "box set",
    "boxset": "boxset",
    "coffret": "coffret",
    "double feature": "double feature",
    "triple feature": "triple feature",
    "complete N": "complete N",
    "multiple discs": "flera skivor",
}


def render_suspected(config: BoxConfig, expansion: Expansion) -> str:
    lines = [
        "# Boxar",
        "",
        "Titlar som ser ut som samlingsboxar men saknar en post i `config/box_sets.yaml` "
        "tas med som en enda rad (och matchas sällan). Lägg in dem under `sets` med en "
        "film per rad. En vanlig film på flera skivor tystas med `not_box_sets`.",
        "",
    ]
    uncertain = [item for item in config.sets if item.uncertain]
    lines.append("## Osäkra poster i kartan")
    lines.append("")
    if not uncertain:
        lines.append("Inga.")
    else:
        lines.append("De här är ifyllda men markerade `uncertain: true`. Kontrollera filmerna.")
        lines.append("")
        for item in uncertain:
            lines.append(f"- **{item.key}**")
            if item.notes:
                lines.append(f"  - {item.notes}")
    lines.append("")
    patterned = [item for item in expansion.suspected if _has_pattern(item.reasons)]
    disc_only = [item for item in expansion.suspected if not _has_pattern(item.reasons)]
    lines.append("## Ser ut som en box men saknas i kartan")
    lines.append("")
    lines.extend(_suspected_lines(patterned) or ["Inga."])
    lines.append("")
    lines.append("## Flera skivor, ingen kartpost")
    lines.append("")
    lines.append(
        "Ofta en vanlig film med bonusdisc. Lägg titeln under `not_box_sets` om den inte ska splittas."
    )
    lines.append("")
    lines.extend(_suspected_lines(disc_only) or ["Inga."])
    lines.append("")
    lines.append("## TV som hoppades över")
    lines.append("")
    lines.append("TV-säsonger läggs inte på filmlistorna.")
    lines.append("")
    if not expansion.skipped:
        lines.append("Inga.")
    else:
        for item in expansion.skipped:
            lines.append(f"- **{item.title}** — {item.reason}")
    unused = expansion.unused_sets(config)
    lines.append("")
    lines.append("## Kartnycklar som inte fanns i exporten")
    lines.append("")
    if not unused:
        lines.append("Inga.")
    else:
        lines.append("Stavningen måste matcha kolumnen Title (4K-suffixet ingår).")
        lines.append("")
        for key in unused:
            lines.append(f"- {key}")
    lines.append("")
    return "\n".join(lines)


def render_unmatched(items: list[Unmatched]) -> str:
    lines = [
        "# Omatchade titlar",
        "",
        "De här filmerna finns inte med i CSV-filerna. Koppla titeln till ett TMDb-id i "
        "`config/overrides.yaml`, eller sätt `tmdb_id` på raden i `config/box_sets.yaml`, "
        "och kör om.",
        "",
        "En titel räknas som matchad bara vid exakt titelträff (årsintervall ±1 när ett "
        "årtal finns). Verktyget gissar inte på en delträff.",
        "",
    ]
    if not items:
        lines.append("Inga omatchade titlar.")
        lines.append("")
        return "\n".join(lines)
    for item in items:
        year = "—" if item.year is None else str(item.year)
        lines.append(f"## {item.query_title}")
        lines.append("")
        lines.append(f"- Källa: {item.source_title}")
        lines.append(f"- Årtal: {year}")
        lines.append(f"- Status: {_status_sv(item.status)}")
        if item.note:
            lines.append(f"- Anteckning: {item.note}")
        if item.candidates:
            lines.append("- Kandidater:")
            for hit in item.candidates:
                hit_year = "—" if hit.year is None else str(hit.year)
                lines.append(
                    f"  - {hit.title} ({hit_year}) — tmdb {hit.tmdb_id}, "
                    f"{hit.vote_count} röster"
                )
        lines.append("")
    return "\n".join(lines)


def render_diff(
    name: str,
    filename: str,
    previous: list[dict[str, str]] | None,
    current: list[dict[str, str]],
) -> str:
    old_counts, old_rows = _tally(previous)
    new_counts, new_rows = _tally(current)
    added = []
    for key, count in new_counts.items():
        added.extend([new_rows[key]] * max(0, count - old_counts.get(key, 0)))
    removed = []
    for key, count in old_counts.items():
        removed.extend([old_rows[key]] * max(0, count - new_counts.get(key, 0)))
    lines = [f"# {name}", ""]
    if previous is None:
        lines.append(f"Ingen tidigare `{filename}`. Alla rader räknas som nya.")
    else:
        lines.append(f"Jämfört med föregående `{filename}`.")
    lines.append("")
    lines.append(f"- Tidigare: {0 if previous is None else len(previous)}")
    lines.append(f"- Nu: {len(current)}")
    lines.append(f"- Tillagda: {len(added)}")
    lines.append(f"- Borttagna: {len(removed)}")
    lines.append("")
    lines.append("## Tillagda")
    lines.append("")
    lines.extend(_diff_rows(added) or ["Inga."])
    lines.append("")
    lines.append("## Borttagna")
    lines.append("")
    lines.extend(_diff_rows(removed) or ["Inga."])
    lines.append("")
    return "\n".join(lines)


def render_summary(
    disc_count: int,
    film_count: int,
    matched: int,
    unmatched: int,
    skipped: int,
    builds: list[tuple[ListBuild, int, str]],
) -> str:
    """``builds`` is (result, file size in bytes, relative diff path)."""
    lines = [
        "# Sammanfattning",
        "",
        f"- Skivor i exporten: {disc_count}",
        f"- Filmer efter box-split: {film_count}",
        f"- Matchade filmer: {matched}",
        f"- Omatchade: {unmatched}",
        f"- TV/övrigt överhoppat: {skipped}",
        "",
        "Matchade + omatchade = filmer efter box-split. Varje skiva är en egen rad. "
        "Överhoppade titlar blir inga filmrader.",
        "",
        "Letterboxd-listor kan inte innehålla samma film två gånger. "
        "Finns samma TMDb-id flera gånger i en CSV behåller importen en rad. "
        "De raderna står kvar här och nämns under respektive lista.",
        "",
    ]
    for build, size, diff_path in builds:
        lines.append(f"## {build.spec.name}")
        lines.append("")
        if build.spec.description:
            lines.append(build.spec.description)
            lines.append("")
        lines.append(f"- Fil: `output/{build.spec.filename}`")
        lines.append(f"- Filmer: {len(build.films)}")
        lines.append(f"- Diff: `{diff_path}`")
        lines.append(f"- Storlek: {size} byte")
        collapsed = _letterboxd_collapse_lines(build.films)
        if collapsed:
            lines.append(
                "- Letterboxd slår ihop dessa till en rad vid import:"
            )
            lines.extend(collapsed)
        if exceeds_letterboxd_limit(size):
            lines.append(
                "- **Filen är minst 1 MB.** Letterboxd tar inte emot importfiler på 1 MB eller mer. "
                "Dela listan."
            )
        if build.missing_runtime:
            lines.append(
                f"- Utan känd speltid (utelämnade eftersom listan har en speltidsregel): "
                f"{len(build.missing_runtime)}"
            )
            for film in build.missing_runtime:
                lines.append(f"  - {film.movie.title} (tmdb {film.movie.tmdb_id})")
        if build.unmatched_includes:
            lines.append("- include träffade inte någon matchad film:")
            for ref in build.unmatched_includes:
                lines.append(f"  - {_ref_label(ref)}")
        lines.append("")
    return "\n".join(lines)


def _suspected_lines(items) -> list[str]:
    lines: list[str] = []
    for item in items:
        reasons = ", ".join(_REASON_SV.get(reason, reason) for reason in item.reasons)
        discs = []
        if item.bluray_discs is not None:
            discs.append(f"Blu-ray-skivor: {item.bluray_discs}")
        if item.dvd_discs is not None:
            discs.append(f"DVD-skivor: {item.dvd_discs}")
        extra = f" ({'; '.join(discs)})" if discs else ""
        lines.append(f"- **{item.title}** — {reasons}{extra}")
    return lines


def _has_pattern(reasons: list[str]) -> bool:
    return any(reason != "multiple discs" for reason in reasons)


def _status_sv(status: str) -> str:
    return {
        "none": "ingen exakt träff",
        "ambiguous": "tvetydig",
        "not-found": "TMDb-id finns inte",
        "empty": "tom titel",
    }.get(status, status)


def _tally(
    rows: list[dict[str, str]] | None,
) -> tuple[dict[str, int], dict[str, dict[str, str]]]:
    counts: dict[str, int] = {}
    exemplars: dict[str, dict[str, str]] = {}
    for row in rows or []:
        key = _row_key(row)
        counts[key] = counts.get(key, 0) + 1
        exemplars.setdefault(key, row)
    return counts, exemplars


def _letterboxd_collapse_lines(films: list[LibraryFilm]) -> list[str]:
    grouped: dict[int, list[LibraryFilm]] = {}
    order: list[int] = []
    for film in films:
        tmdb_id = film.movie.tmdb_id
        if tmdb_id not in grouped:
            grouped[tmdb_id] = []
            order.append(tmdb_id)
        grouped[tmdb_id].append(film)
    lines = []
    for tmdb_id in order:
        group = grouped[tmdb_id]
        if len(group) < 2:
            continue
        sources = ", ".join(film.sources[0] if film.sources else film.movie.title for film in group)
        lines.append(
            f"  - {group[0].movie.title} (tmdb {tmdb_id}), {len(group)} rader från {sources}"
        )
    return lines


def _row_key(row: dict[str, str]) -> str:
    if row.get("tmdbID"):
        return f"tmdb:{row['tmdbID']}"
    if row.get("imdbID"):
        return f"imdb:{row['imdbID']}"
    return f"title:{row.get('Title', '')}|{row.get('Year', '')}"


def _diff_rows(rows: list[dict[str, str]]) -> list[str]:
    lines = []
    for row in rows:
        year = row.get("Year") or "—"
        ident = row.get("tmdbID") or row.get("imdbID") or ""
        suffix = f" — tmdb {ident}" if row.get("tmdbID") else ""
        lines.append(f"- {row.get('Title', '')} ({year}){suffix}")
    return lines


def _ref_label(ref: ManualRef) -> str:
    if ref.tmdb_id is not None:
        return f"tmdb {ref.tmdb_id}"
    year = f" ({ref.year})" if ref.year is not None else ""
    return f"{ref.title}{year}"
