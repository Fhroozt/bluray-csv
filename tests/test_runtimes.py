import json
from pathlib import Path

from br2lb.boxresolve import LlmClient
from br2lb.models import MovieDetails
from br2lb.pipeline import generate
from tests.export_factory import write_export
from tests.fake_tmdb import FakeTMDb


class Response:
    def __init__(self, body: bytes):
        self._body = body

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class Opener:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def __call__(self, request, timeout=30):
        self.requests.append(request)
        return self.responses.pop(0)


def _movie(tmdb_id, title, year, runtime, directors):
    return MovieDetails(tmdb_id, f"tt{tmdb_id}", title, title, year, runtime, ["Drama"], directors)


def _configs(tmp_path: Path) -> dict[str, Path]:
    export = tmp_path / "export.csv"
    write_export(
        export,
        [
            {"Title": "Known Length", "Blu-ray discs": "1"},
            {"Title": "No Length", "Blu-ray discs": "1"},
        ],
    )
    lists = tmp_path / "lists.yaml"
    lists.write_text(
        """
lists:
  - name: Under
    filename: under.csv
    rules:
      max_runtime: 99
""",
        encoding="utf-8",
    )
    boxes = tmp_path / "box.yaml"
    boxes.write_text("sets: {}\nnot_box_sets: []\n", encoding="utf-8")
    overrides = tmp_path / "overrides.yaml"
    overrides.write_text("overrides: {}\nskip: []\n", encoding="utf-8")
    return {
        "export": export,
        "lists": lists,
        "boxes": boxes,
        "overrides": overrides,
        "cache": tmp_path / "tmdb.json",
        "output": tmp_path / "output",
        "runtimes": tmp_path / "runtimes.yaml",
        "gemini": tmp_path / "gemini_runtimes.json",
    }


def _client() -> FakeTMDb:
    fake = FakeTMDb()
    fake.add(_movie(1, "Known Length", 2000, 80, ["Ada Known"]), [("Known Length", None)])
    fake.add(_movie(2, "No Length", 2001, None, ["Bo Missing"]), [("No Length", None)])
    return fake


def _generate(paths, client, llm):
    generate(
        export_path=paths["export"],
        lists_path=paths["lists"],
        box_sets_path=paths["boxes"],
        overrides_path=paths["overrides"],
        cache_path=paths["cache"],
        output_dir=paths["output"],
        client=client,
        llm_client=llm,
        runtimes_path=paths["runtimes"],
        gemini_runtime_cache=paths["gemini"],
    )


def _answer(minutes, confidence="high", source="festival catalogue"):
    payload = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {
                            "text": json.dumps(
                                {
                                    "runtime_minutes": minutes,
                                    "confidence": confidence,
                                    "source": source,
                                }
                            )
                        }
                    ]
                }
            }
        ]
    }
    return Response(json.dumps(payload).encode())


def test_missing_runtime_asks_gemini_once_and_uses_the_answer(tmp_path: Path):
    paths = _configs(tmp_path)
    opener = Opener([_answer(88)])
    llm = LlmClient("secret-key", model="test-model", opener=opener)
    _generate(paths, _client(), llm)

    asked = json.loads(opener.requests[0].data.decode())
    user = asked["contents"][0]["parts"][0]["text"]
    assert "No Length" in user
    assert "2001" in user
    assert "Bo Missing" in user
    assert "2" in user
    assert "secret-key" not in opener.requests[0].full_url
    assert "Known Length" not in user

    under = (paths["output"] / "under.csv").read_text(encoding="utf-8")
    assert "No Length" in under
    assert "Known Length" in under
    report = (paths["output"] / "reports" / "runtimes.md").read_text(encoding="utf-8")
    assert "No Length" in report
    assert "88 min" in report
    assert "festival catalogue" in report
    summary = (paths["output"] / "reports" / "summary.md").read_text(encoding="utf-8")
    assert "No Length" not in summary.split("Utan känd speltid")[-1]

    cached = json.loads(paths["gemini"].read_text(encoding="utf-8"))
    assert cached["2"]["runtime_minutes"] == 88

    class Boom:
        def ask_runtime(self, _movie):
            raise AssertionError("a cached runtime was asked again")

    _generate(paths, _client(), Boom())
    assert "No Length" in (paths["output"] / "under.csv").read_text(encoding="utf-8")


def test_gemini_null_or_no_key_leaves_the_film_without_a_runtime(tmp_path: Path):
    paths = _configs(tmp_path)
    opener = Opener([_answer(None, None, None)])
    llm = LlmClient("secret-key", model="test-model", opener=opener)
    _generate(paths, _client(), llm)
    under = (paths["output"] / "under.csv").read_text(encoding="utf-8")
    assert "No Length" not in under
    report = (paths["output"] / "reports" / "runtimes.md").read_text(encoding="utf-8")
    assert "okänd" in report
    summary = (paths["output"] / "reports" / "summary.md").read_text(encoding="utf-8")
    assert "No Length" in summary
    assert json.loads(paths["gemini"].read_text(encoding="utf-8"))["2"]["runtime_minutes"] is None

    class Boom:
        def ask_runtime(self, _movie):
            raise AssertionError("a null answer was asked again")

    _generate(paths, _client(), Boom())
    assert "No Length" not in (paths["output"] / "under.csv").read_text(encoding="utf-8")

    (tmp_path / "bare").mkdir()
    bare = _configs(tmp_path / "bare")
    _generate(bare, _client(), None)
    assert "No Length" not in (bare["output"] / "under.csv").read_text(encoding="utf-8")
    assert not bare["gemini"].exists()
    assert "Ingen nyckel" in (bare["output"] / "reports" / "runtimes.md").read_text(encoding="utf-8")


def test_manual_runtime_wins_over_tmdb_and_gemini(tmp_path: Path):
    paths = _configs(tmp_path)
    paths["runtimes"].write_text("overrides:\n  1: 120\n  2: 70\n", encoding="utf-8")

    class Boom:
        def ask_runtime(self, _movie):
            raise AssertionError("a manual runtime was sent to Gemini")

    _generate(paths, _client(), Boom())
    under = (paths["output"] / "under.csv").read_text(encoding="utf-8")
    assert "No Length" in under
    assert "Known Length" not in under
    report = (paths["output"] / "reports" / "runtimes.md").read_text(encoding="utf-8")
    assert "70 min" in report
    assert "120 min" in report
