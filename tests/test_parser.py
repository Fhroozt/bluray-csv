import csv
import io
from pathlib import Path

import pytest

from br2lb.parser import HEADER_WITHOUT_ASIN, ParseError, _align_row, parse_export, parse_export_text
from tests.export_factory import parse_rows

FIXTURE = Path(__file__).parent / "fixtures" / "export_sample.csv"
SAMPLE_LINES = FIXTURE.read_text(encoding="utf-8").splitlines()[1:]


def test_sample_rows_keep_asin_out_of_the_release_date():
    discs = parse_export(FIXTURE)
    by_title = {disc.title: disc for disc in discs}
    craig = by_title["007: The Daniel Craig 5-Film Collection 4K"]
    assert craig.asin == "B09WGBLWXL"
    assert craig.release_date == "June 6 2022"
    assert craig.bluray_discs == 10
    assert craig.format == "4k"
    assert craig.country == "UK"

    film_1917 = by_title["1917 4K"]
    assert film_1917.asin == "B0B4B4LG4J"
    assert film_1917.release_date == "June 24 2020"
    assert film_1917.bluray_discs == 1
    assert film_1917.format == "4k"

    film_42 = by_title["42"]
    assert film_42.asin == ""
    assert film_42.release_date == "August 14 2013"
    assert film_42.format == "bluray"
    assert film_42.date_added == "August 22 2026"

    hireling = by_title["The Hireling"]
    assert hireling.asin == "B0F67B8VSN"
    assert hireling.release_date == "July 21 2025"
    assert hireling.date_added == ""
    assert hireling.format == "bluray"
    assert hireling.bluray_discs == 1


def test_sample_price_stays_in_the_price_column():
    header = HEADER_WITHOUT_ASIN
    expected = {
        0: ("B09WGBLWXL", "June 6 2022", "£849", "test", "10"),
        2: ("", "August 14 2013", "SEK6", "", "1"),
        4: ("B0F67B8VSN", "July 21 2025", "£177", "", "1"),
    }
    for index, (asin, release, price, comment, discs) in expected.items():
        row = next(csv.reader([SAMPLE_LINES[index]]))
        aligned = _align_row(header, row, "sample", index + 2)
        assert aligned["ASIN"] == asin
        assert aligned["Release date"] == release
        assert aligned["Price"] == price
        assert aligned["Price comment"] == comment
        assert aligned["Blu-ray discs"] == discs


def test_comma_inside_title_and_price_does_not_shift_asin():
    full = HEADER_WITHOUT_ASIN[:5] + ["ASIN"] + HEADER_WITHOUT_ASIN[5:]
    values = {name: "" for name in full}
    values.update(
        {
            "Title": "Hello, World",
            "EAN": "111",
            "ASIN": "B00HELLO123",
            "Release date": "June 1 2020",
            "Price": "£1,849",
            "Blu-ray discs": "1",
        }
    )
    buffer = io.StringIO()
    csv.writer(buffer, lineterminator="\n").writerow([values[name] for name in full])
    row = next(csv.reader(io.StringIO(buffer.getvalue())))
    aligned = _align_row(HEADER_WITHOUT_ASIN, row, "sample", 2)
    assert aligned["Title"] == "Hello, World"
    assert aligned["ASIN"] == "B00HELLO123"
    assert aligned["Release date"] == "June 1 2020"
    assert aligned["Price"] == "£1,849"


def test_header_that_already_contains_asin():
    text = (
        "Title,Studio,Country code,UPC,EAN,ASIN,Release date,Slipcover,Casing,"
        "Memorabilia,Blu-ray discs,DVD discs,Digital copy,Date added,Watched,"
        "Comment,Retailer,Price,Price comment\n"
        "Fight Club,Fox,SE,,123,B001234567,October 1 1999,0,Standard,0,1,0,0,"
        "January 1 2020,1,,,SEK99,\n"
    )
    discs = parse_export_text(text)
    assert discs[0].title == "Fight Club"
    assert discs[0].asin == "B001234567"
    assert discs[0].release_date == "October 1 1999"
    assert discs[0].format == "bluray"


def test_row_without_extra_field_still_parses():
    text = (
        "Title,Studio,Country code,UPC,EAN,Release date,Slipcover,Casing,"
        "Memorabilia,Blu-ray discs,DVD discs,Digital copy,Date added,Watched,"
        "Comment,Retailer,Price,Price comment\n"
        "Fight Club,Fox,SE,,123,October 1 1999,0,Standard,0,1,0,0,"
        "January 1 2020,1,,,SEK99,\n"
    )
    discs = parse_export_text(text)
    assert discs[0].asin == ""
    assert discs[0].release_date == "October 1 1999"


def test_negative_counts_are_unknown_and_dvd_only_is_detected():
    discs = parse_rows(
        [
            {
                "Title": "Unknown",
                "Release date": "December 31 1969",
                "Blu-ray discs": "-1",
                "DVD discs": "-1",
                "Digital copy": "0",
            },
            {
                "Title": "DVD Only",
                "Release date": "January 1 2010",
                "Blu-ray discs": "0",
                "DVD discs": "2",
            },
        ]
    )
    assert discs[0].bluray_discs is None
    assert discs[0].dvd_discs is None
    assert discs[0].release_date == "December 31 1969"
    assert discs[0].format == "bluray"
    assert discs[1].format == "dvd"
    assert discs[1].dvd_discs == 2


def test_bad_width_names_the_line():
    text = (
        "Title,Studio,Country code,UPC,EAN,Release date,Slipcover,Casing,"
        "Memorabilia,Blu-ray discs,DVD discs,Digital copy,Date added,Watched,"
        "Comment,Retailer,Price,Price comment\n"
        "Only,Three,Fields\n"
    )
    with pytest.raises(ParseError, match="line 2"):
        parse_export_text(text)


def test_missing_file(tmp_path: Path):
    with pytest.raises(ParseError, match="Export file not found"):
        parse_export(tmp_path / "missing.csv")

