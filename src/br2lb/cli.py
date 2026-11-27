from __future__ import annotations

import argparse
import os
import sys
from datetime import datetime
from pathlib import Path

from br2lb.archive import STOCKHOLM, archive_export, load_archive_keep, parse_archive_moment
from br2lb.bluray_web import BlurayComClient
from br2lb.boxresolve import LlmClient
from br2lb.models import ConfigError
from br2lb.parser import ParseError
from br2lb.pipeline import generate, inspect_export
from br2lb.tmdb import MISSING_KEY_MESSAGE, TMDbAuthError, TMDbClient, TMDbError


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="br2lb",
        description="Build Letterboxd list CSVs from a blu-ray.com collection export.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    generate_parser = sub.add_parser(
        "generate",
        help="Resolve films with TMDb and write one CSV per list.",
    )
    _add_common(generate_parser)
    generate_parser.add_argument(
        "--cache",
        type=Path,
        default=None,
        help="TMDb JSON cache (default: cache/tmdb.json).",
    )
    generate_parser.add_argument(
        "--refresh-unmatched",
        action="store_true",
        help="Ask TMDb again for titles that did not match last time.",
    )
    generate_parser.add_argument(
        "--pause",
        type=float,
        default=0.25,
        help="Seconds to wait between TMDb requests (default: 0.25).",
    )

    inspect_parser = sub.add_parser(
        "inspect",
        help="Parse the export and report suspected box sets. Does not call TMDb.",
    )
    _add_common(inspect_parser)

    archive_parser = sub.add_parser(
        "archive-export",
        help="Move a converted export into data/archive. Does nothing if the file is missing.",
    )
    archive_parser.add_argument("--export", type=Path, default=None)
    archive_parser.add_argument("--archive-dir", type=Path, default=None)
    archive_parser.add_argument(
        "--date",
        default=None,
        help="Archive timestamp as YYYY-MM-DD_HHMMSS in Europe/Stockholm. Defaults to now.",
    )
    archive_parser.add_argument(
        "--keep",
        type=int,
        default=None,
        help="How many archive files to keep. Defaults to keep in config/archive.yaml.",
    )

    args = parser.parse_args(argv)
    root = _repo_root()
    if args.command == "archive-export":
        return _archive_export(args, root)

    export_path = args.export or root / "data" / "export.csv"
    lists_path = args.lists or root / "config" / "lists.yaml"
    box_sets_path = args.box_sets or root / "config" / "box_sets.yaml"
    overrides_path = args.overrides or root / "config" / "overrides.yaml"
    output_dir = args.output or root / "output"

    try:
        if args.command == "inspect":
            inspect_export(
                export_path=export_path,
                box_sets_path=box_sets_path,
                overrides_path=overrides_path,
                output_dir=output_dir,
            )
            return 0
        api_key = os.environ.get("TMDB_API_KEY", "").strip()
        if not api_key:
            print(MISSING_KEY_MESSAGE, file=sys.stderr)
            return 2
        generate(
            export_path=export_path,
            lists_path=lists_path,
            box_sets_path=box_sets_path,
            overrides_path=overrides_path,
            cache_path=args.cache or root / "cache" / "tmdb.json",
            output_dir=output_dir,
            runtimes_path=root / "config" / "runtimes.yaml",
            gemini_runtime_cache=root / "cache" / "gemini_runtimes.json",
            client=TMDbClient(api_key, pause=args.pause),
            refresh_unmatched=args.refresh_unmatched,
            bluray_client=BlurayComClient(pause=3.0),
            llm_client=LlmClient.from_env(),
        )
        return 0
    except (ConfigError, ParseError, TMDbAuthError) as exc:
        print(str(exc), file=sys.stderr)
        return 2 if isinstance(exc, TMDbAuthError) else 1
    except TMDbError as exc:
        print(str(exc), file=sys.stderr)
        return 1


def _archive_export(args, root: Path) -> int:
    export_path = args.export or root / "data" / "export.csv"
    archive_dir = args.archive_dir or root / "data" / "archive"
    try:
        moment = parse_archive_moment(args.date) if args.date else datetime.now(STOCKHOLM)
        keep = (
            args.keep
            if args.keep is not None
            else load_archive_keep(root / "config" / "archive.yaml")
        )
    except (ValueError, ConfigError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    destination = archive_export(export_path, archive_dir, moment, keep=keep)
    if destination is None:
        print("Nothing new to convert: data/export.csv is not present.", file=sys.stderr)
        return 0
    print(f"Archived export to {destination}", file=sys.stderr)
    return 0


def _add_common(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--export", type=Path, default=None, help="blu-ray.com CSV export.")
    parser.add_argument("--lists", type=Path, default=None, help="List rules YAML.")
    parser.add_argument("--box-sets", type=Path, default=None, help="Box set map YAML.")
    parser.add_argument("--overrides", type=Path, default=None, help="Manual TMDb id overrides.")
    parser.add_argument("--output", type=Path, default=None, help="Directory for CSVs and reports.")


def _repo_root() -> Path:
    here = Path.cwd()
    for candidate in (here, *here.parents):
        if (candidate / "pyproject.toml").exists() and (candidate / "config" / "lists.yaml").exists():
            return candidate
    return here
