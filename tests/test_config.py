from pathlib import Path

from br2lb.archive import load_archive_keep
from br2lb.boxsets import BoxConfig, load_box_sets
from br2lb.lists import ListSpec, load_lists, load_overrides

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "config"

ALLOWED_FORMATS = {"bluray", "4k", "dvd"}


def test_config_lists_yaml_loads_and_is_well_formed():
    specs = load_lists(CONFIG / "lists.yaml")
    assert specs, "lists.yaml needs at least one list."
    filenames: set[str] = set()
    for spec in specs:
        _assert_list_spec(spec)
        assert spec.filename not in filenames, f"duplicate filename {spec.filename!r}"
        filenames.add(spec.filename)


def test_config_overrides_yaml_loads_and_is_well_formed():
    overrides, skips = load_overrides(CONFIG / "overrides.yaml")
    for key, entry in overrides.items():
        assert key.strip()
        assert isinstance(entry.tmdb_id, int) and entry.tmdb_id > 0
        if entry.runtime is not None:
            assert isinstance(entry.runtime, int) and entry.runtime > 0
    for reason in skips.values():
        assert isinstance(reason, str) and reason.strip()


def test_config_archive_yaml_loads_and_is_well_formed():
    keep = load_archive_keep(CONFIG / "archive.yaml")
    assert isinstance(keep, int) and not isinstance(keep, bool)
    assert keep >= 0


def test_config_box_sets_yaml_loads_and_is_well_formed():
    config = load_box_sets(CONFIG / "box_sets.yaml")
    _assert_box_config(config)


def _assert_list_spec(spec: ListSpec) -> None:
    assert spec.name.strip()
    assert spec.filename.endswith(".csv")
    assert "/" not in spec.filename and "\\" not in spec.filename
    if spec.min_runtime is not None:
        assert spec.min_runtime > 0
    if spec.max_runtime is not None:
        assert spec.max_runtime > 0
    if spec.min_runtime is not None and spec.max_runtime is not None:
        assert spec.min_runtime <= spec.max_runtime
    if spec.formats is not None:
        assert spec.formats
        assert spec.formats <= ALLOWED_FORMATS


def _assert_box_config(config: BoxConfig) -> None:
    assert config.sets, "box_sets.yaml needs at least one set entry."
    for item in config.sets:
        assert item.key.strip()
        if not item.skip:
            assert item.films, f"{item.key!r} must list films or set skip: true"
        for film in item.films:
            if film.title is not None:
                assert film.title.strip()
            if film.tmdb_id is not None:
                assert film.tmdb_id > 0
            if film.year is not None:
                assert 1888 <= film.year <= 2100
            if film.format is not None:
                assert film.format in ALLOWED_FORMATS
    for title in config.not_box_sets:
        assert str(title).strip()
    for flag in (
        config.settings.bluray_com,
        config.settings.tmdb_collection,
        config.settings.director,
        config.settings.llm,
    ):
        assert isinstance(flag, bool)