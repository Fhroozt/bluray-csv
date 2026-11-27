from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from br2lb.archive import archive_export, load_archive_keep, prune_archive
from br2lb.cli import main
from br2lb.models import ConfigError

ROOT = Path(__file__).resolve().parents[1]
MOMENT = datetime(2026, 11, 27, 11, 55, 0)
STAMP = "export-2026-11-27_115500.csv"


def test_archive_moves_export_and_keeps_contents(tmp_path: Path):
    export = tmp_path / "export.csv"
    export.write_text("Title\nFilm\n", encoding="utf-8")
    archived = archive_export(export, tmp_path / "archive", MOMENT)
    assert archived == tmp_path / "archive" / STAMP
    assert archived is not None
    assert archived.read_text(encoding="utf-8") == "Title\nFilm\n"
    assert not export.exists()


def test_archive_uses_stockholm_local_time(tmp_path: Path):
    export = tmp_path / "export.csv"
    export.write_text("late", encoding="utf-8")
    utc = datetime(2026, 11, 27, 23, 55, 0, tzinfo=ZoneInfo("UTC"))
    archived = archive_export(export, tmp_path / "archive", utc)
    assert archived == tmp_path / "archive" / "export-2026-11-28_005500.csv"

    export.write_text("summer", encoding="utf-8")
    summer = datetime(2026, 7, 1, 22, 30, 0, tzinfo=ZoneInfo("UTC"))
    archived = archive_export(export, tmp_path / "archive", summer)
    assert archived == tmp_path / "archive" / "export-2026-07-02_003000.csv"


def test_archive_adds_a_suffix_instead_of_overwriting(tmp_path: Path):
    archive = tmp_path / "archive"
    archive.mkdir()
    first = archive / STAMP
    second = archive / "export-2026-11-27_115500-2.csv"
    first.write_text("keep-first", encoding="utf-8")
    second.write_text("keep-second", encoding="utf-8")
    export = tmp_path / "export.csv"
    export.write_text("new", encoding="utf-8")
    archived = archive_export(export, archive, MOMENT)
    assert archived == archive / "export-2026-11-27_115500-3.csv"
    assert archived is not None
    assert archived.read_text(encoding="utf-8") == "new"
    assert first.read_text(encoding="utf-8") == "keep-first"
    assert second.read_text(encoding="utf-8") == "keep-second"


def test_archive_missing_export_is_a_no_op(tmp_path: Path):
    assert archive_export(tmp_path / "export.csv", tmp_path / "archive", MOMENT) is None
    assert not (tmp_path / "archive").exists()


def test_cli_archive_export_uses_the_given_stockholm_stamp(tmp_path: Path, monkeypatch, capsys):
    export = tmp_path / "export.csv"
    export.write_text("row", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    code = main(
        [
            "archive-export",
            "--export",
            str(export),
            "--archive-dir",
            str(tmp_path / "archive"),
            "--date",
            "2026-11-27_115500",
        ]
    )
    assert code == 0
    assert (tmp_path / "archive" / STAMP).read_text(encoding="utf-8") == "row"
    assert "export-2026-11-27_115500.csv" in capsys.readouterr().err


def test_cli_archive_export_missing_file_exits_cleanly(tmp_path: Path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    code = main(
        [
            "archive-export",
            "--export",
            str(tmp_path / "missing.csv"),
            "--archive-dir",
            str(tmp_path / "archive"),
            "--date",
            "2026-11-27_115500",
        ]
    )
    assert code == 0
    assert "Nothing new to convert" in capsys.readouterr().err


def test_prune_keeps_the_newest_names_including_date_only_files(tmp_path: Path):
    archive = tmp_path / "archive"
    archive.mkdir()
    for name in (
        "export-2026-11-01.csv",
        "export-2026-11-01-2.csv",
        "export-2026-11-20_090000.csv",
        "export-2026-11-27.csv",
        "export-2026-11-27_115500.csv",
        "export-2026-11-27_115500-2.csv",
        "notes.txt",
    ):
        (archive / name).write_text(name, encoding="utf-8")
    removed = prune_archive(archive, 5)
    assert [path.name for path in removed] == ["export-2026-11-01.csv"]
    assert sorted(path.name for path in archive.iterdir()) == [
        "export-2026-11-01-2.csv",
        "export-2026-11-20_090000.csv",
        "export-2026-11-27.csv",
        "export-2026-11-27_115500-2.csv",
        "export-2026-11-27_115500.csv",
        "notes.txt",
    ]


def test_date_only_name_is_older_than_a_clock_time_and_an_unsuffixed_file(tmp_path: Path):
    archive = tmp_path / "archive"
    archive.mkdir()
    for name in (
        "export-2026-11-27.csv",
        "export-2026-11-27_115500.csv",
        "export-2026-11-27_115500-2.csv",
    ):
        (archive / name).write_text("x", encoding="utf-8")
    removed = prune_archive(archive, 1)
    assert [path.name for path in removed] == [
        "export-2026-11-27.csv",
        "export-2026-11-27_115500.csv",
    ]
    assert (archive / "export-2026-11-27_115500-2.csv").is_file()


def test_archive_prunes_after_the_move_and_skips_pruning_when_missing(tmp_path: Path):
    archive = tmp_path / "archive"
    archive.mkdir()
    for name in ("export-2026-11-01.csv", "export-2026-11-02.csv", "export-2026-11-03.csv"):
        (archive / name).write_text("old", encoding="utf-8")
    assert archive_export(tmp_path / "missing.csv", archive, MOMENT, keep=1) is None
    assert sorted(path.name for path in archive.iterdir()) == [
        "export-2026-11-01.csv",
        "export-2026-11-02.csv",
        "export-2026-11-03.csv",
    ]
    export = tmp_path / "export.csv"
    export.write_text("new", encoding="utf-8")
    archived = archive_export(export, archive, MOMENT, keep=2)
    assert archived is not None
    assert archived.name == STAMP
    assert archived.read_text(encoding="utf-8") == "new"
    assert sorted(path.name for path in archive.iterdir()) == [
        "export-2026-11-03.csv",
        STAMP,
    ]


def test_shipped_archive_keep_is_five_and_a_bad_value_is_rejected(tmp_path: Path):
    assert load_archive_keep(ROOT / "config" / "archive.yaml") == 5
    path = tmp_path / "archive.yaml"
    path.write_text("keep: no\n", encoding="utf-8")
    with pytest.raises(ConfigError):
        load_archive_keep(path)


def test_cli_archive_prunes_to_the_requested_count(tmp_path: Path, monkeypatch, capsys):
    archive = tmp_path / "archive"
    archive.mkdir()
    (archive / "export-2026-11-01.csv").write_text("old", encoding="utf-8")
    export = tmp_path / "export.csv"
    export.write_text("new", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    code = main(
        [
            "archive-export",
            "--export",
            str(export),
            "--archive-dir",
            str(archive),
            "--date",
            "2026-11-27_115500",
            "--keep",
            "1",
        ]
    )
    assert code == 0
    assert [path.name for path in archive.iterdir()] == [STAMP]
    assert not export.exists()
    assert "export-2026-11-27_115500.csv" in capsys.readouterr().err


def test_workflow_does_not_call_hashfiles_at_job_level():
    text = (ROOT / ".github" / "workflows" / "letterboxd-lists.yml").read_text(encoding="utf-8")
    assert "hashFiles" not in text
    assert "Nothing new to convert: data/export.csv is not present." in text
    assert "br2lb archive-export" in text
    assert "git add -A output cache/tmdb.json cache/gemini_runtimes.json config/box_sets.yaml config/runtimes.yaml data" in text
    assert "older archive files deleted by pruning" in text
