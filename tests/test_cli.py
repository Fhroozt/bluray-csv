from pathlib import Path

from br2lb.cli import main
from br2lb.tmdb import MISSING_KEY_MESSAGE
from tests.export_factory import write_export

ROOT = Path(__file__).resolve().parents[1]


def test_generate_refuses_to_start_without_a_key(monkeypatch, capsys):
    monkeypatch.delenv("TMDB_API_KEY", raising=False)
    code = main(["generate"])
    assert code == 2
    assert MISSING_KEY_MESSAGE in capsys.readouterr().err


def test_inspect_does_not_need_a_key(tmp_path: Path, monkeypatch, capsys):
    monkeypatch.delenv("TMDB_API_KEY", raising=False)
    export = tmp_path / "export.csv"
    write_export(
        export,
        [
            {
                "Title": "007: The Daniel Craig 5-Film Collection 4K",
                "Blu-ray discs": "10",
                "ASIN": "B09WGBLWXL",
                "Release date": "June 6 2022",
            }
        ],
    )
    output = tmp_path / "output"
    code = main(
        [
            "inspect",
            "--export",
            str(export),
            "--box-sets",
            str(ROOT / "config" / "box_sets.yaml"),
            "--overrides",
            str(ROOT / "config" / "overrides.yaml"),
            "--output",
            str(output),
        ]
    )
    assert code == 0
    text = (output / "reports" / "suspected-box-sets.md").read_text(encoding="utf-8")
    suspected = text.split("## Ser ut som en box")[1].split("## Flera skivor")[0]
    unused = text.split("## Kartnycklar")[1]
    assert "Daniel Craig" not in suspected
    assert "Daniel Craig" not in unused
    assert "Sean Connery" in unused
    assert "TMDB_API_KEY" not in capsys.readouterr().err
