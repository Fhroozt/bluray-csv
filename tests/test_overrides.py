from pathlib import Path

import pytest

from br2lb.lists import load_overrides, lookup_override, lookup_override_runtime
from br2lb.models import ConfigError, TitleOverride


def test_load_overrides_integer_form(tmp_path: Path):
    path = tmp_path / "overrides.yaml"
    path.write_text(
        'overrides:\n  "Ben-Hur": 665\nskip: []\n',
        encoding="utf-8",
    )
    overrides, skips = load_overrides(path)
    assert overrides == {"ben-hur": TitleOverride(tmdb_id=665)}
    assert skips == {}


def test_load_overrides_list_with_runtime(tmp_path: Path):
    path = tmp_path / "overrides.yaml"
    path.write_text(
        'overrides:\n  "Casino Royale": [36557, 144]\nskip: []\n',
        encoding="utf-8",
    )
    overrides, _ = load_overrides(path)
    assert overrides["casino royale"] == TitleOverride(tmdb_id=36557, runtime=144)
    assert lookup_override(overrides, "Casino Royale") == 36557
    assert lookup_override_runtime(overrides, "Casino Royale") == 144


def test_load_overrides_mapping_with_runtime(tmp_path: Path):
    path = tmp_path / "overrides.yaml"
    path.write_text(
        """
overrides:
  "Villa Vennely":
    tmdb_id: 308896
    runtime: 95
skip: []
""",
        encoding="utf-8",
    )
    overrides, _ = load_overrides(path)
    entry = overrides["villa vennely"]
    assert entry.tmdb_id == 308896
    assert entry.runtime == 95


def test_load_overrides_rejects_bad_runtime(tmp_path: Path):
    path = tmp_path / "overrides.yaml"
    path.write_text('overrides:\n  "X": [1, 0]\nskip: []\n', encoding="utf-8")
    with pytest.raises(ConfigError, match="runtime"):
        load_overrides(path)