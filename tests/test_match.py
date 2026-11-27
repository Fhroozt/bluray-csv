from br2lb.match import choose
from br2lb.models import SearchHit
from br2lb.titles import normalize_for_match, search_title, titles_match


def hit(tmdb_id, title, year, votes, original=None):
    return SearchHit(tmdb_id, title, original or title, year, votes)


def test_search_title_strips_4k_and_edition_words_only_at_the_end():
    assert search_title("Fight Club 4K") == "Fight Club"
    assert search_title("Blade Runner Collector's Edition") == "Blade Runner"
    assert search_title("John Wick - The 4 Chapters 4K") == "John Wick - The 4 Chapters"
    assert search_title("1917 4K") == "1917"
    assert "4" in search_title("John Wick: Chapter 4")


def test_normalisation_ignores_accents_articles_and_apostrophes():
    assert titles_match("Ocean's Eleven", "Ocean’s Eleven")
    assert titles_match("À bout de souffle", "A bout de souffle")
    assert normalize_for_match("The Matrix") == normalize_for_match("Matrix")
    assert titles_match("Fucking Åmål", "Fucking Amal")


def test_exact_title_beats_a_longer_more_popular_title():
    decision = choose(
        [
            hit(1, "Mad Max", 1979, 5000),
            hit(2, "Mad Max 2: The Road Warrior", 1981, 8000),
            hit(3, "Mad Max: Fury Road", 2015, 20000),
        ],
        "Mad Max",
        None,
    )
    assert decision.status == "matched"
    assert decision.hit is not None
    assert decision.hit.tmdb_id == 1


def test_year_picks_the_right_homonym():
    decision = choose(
        [
            hit(1, "Casino Royale", 1967, 4000),
            hit(2, "Casino Royale", 2006, 15000),
        ],
        "Casino Royale",
        2006,
    )
    assert decision.hit is not None
    assert decision.hit.tmdb_id == 2


def test_wrong_decade_is_not_a_match():
    decision = choose([hit(1, "Casino Royale", 1967, 9000)], "Casino Royale", 2006)
    assert decision.hit is None
    assert decision.status == "none"


def test_year_within_one_year_still_matches():
    decision = choose(
        [hit(1, "Du côté d'Orouët", 1973, 20, original="Du côté d'Orouët")],
        "Du cote d'Orouet",
        1972,
    )
    assert decision.hit is not None
    assert decision.hit.tmdb_id == 1


def test_ambiguous_homonyms_stay_unmatched():
    decision = choose(
        [hit(1, "Play", 2011, 100), hit(2, "Play", 2011, 80)],
        "Play",
        2011,
    )
    assert decision.hit is None
    assert decision.status == "ambiguous"
    assert {item.tmdb_id for item in decision.candidates} == {1, 2}


def test_partial_title_is_not_enough():
    decision = choose([hit(1, "Playtime", 1967, 5000)], "Play", None)
    assert decision.status == "none"


def test_subtitle_extension_matches_a_unique_longer_title():
    decision = choose(
        [hit(9, "Mad Max 2: The Road Warrior", 1981, 4000)],
        "Mad Max 2",
        1981,
    )
    assert decision.hit is not None
    assert decision.hit.tmdb_id == 9


def test_clear_vote_lead_breaks_a_tie():
    decision = choose(
        [hit(1, "Mother", 2009, 2000), hit(2, "Mother", 2009, 20)],
        "Mother",
        2009,
    )
    assert decision.hit is not None
    assert decision.hit.tmdb_id == 1


def test_original_title_counts_as_exact():
    decision = choose(
        [hit(7, "Mother", 2009, 500, original="Madeo")],
        "Madeo",
        2009,
    )
    assert decision.hit is not None
    assert decision.hit.tmdb_id == 7
