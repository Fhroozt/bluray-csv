from datetime import date
from pathlib import Path

from br2lb.archive import archive_export
from br2lb.cli import main

ROOT = Path(__file__).resolve().parents[1]
DAY = date(2026, 11, 27)


def test_archive_moves_export_and_keeps_contents(tmp_path: Path):
    export = tmp_path / "export.csv"
    export.write_text("Title\nFilm\n", encoding="utf-8")
    archived = archive_export(export, tmp_path / "archive", DAY)
    assert archived == tmp_path / "archive" / "export-2026-11-27.csv"
    assert archived is not None
    assert archived.read_text(encoding="utf-8") == "Title\nFilm\n"
    assert not export.exists()


def test_archive_adds_a_suffix_instead_of_overwriting(tmp_path: Path):
    archive = tmp_path / "archive"
    archive.mkdir()
    first = archive / "export-2026-11-27.csv"
    second = archive / "export-2026-11-27-2.csv"
    first.write_text("keep-first", encoding="utf-8")
    second.write_text("keep-second", encoding="utf-8")
    export = tmp_path / "export.csv"
    export.write_text("new", encoding="utf-8")
    archived = archive_export(export, archive, DAY)
    assert archived == archive / "export-2026-11-27-3.csv"
    assert archived is not None
    assert archived.read_text(encoding="utf-8") == "new"
    assert first.read_text(encoding="utf-8") == "keep-first"
    assert second.read_text(encoding="utf-8") == "keep-second"


def test_archive_missing_export_is_a_no_op(tmp_path: Path):
    assert archive_export(tmp_path / "export.csv", tmp_path / "archive", DAY) is None
    assert not (tmp_path / "archive").exists()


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
            "2026-11-27",
        ]
    )
    assert code == 0
    assert "Nothing new to convert" in capsys.readouterr().err


def test_workflow_does_not_call_hashfiles_at_job_level():
    text = (ROOT / ".github" / "workflows" / "letterboxd-lists.yml").read_text(encoding="utf-8")
    assert "hashFiles" not in text
    assert "Nothing new to convert: data/export.csv is not present." in text
    assert "br2lb archive-export" in text
    assert "git add -A output cache/tmdb.json config/box_sets.yaml data" in text
