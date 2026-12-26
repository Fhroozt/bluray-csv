// Title translation / equivalence for matching: "F1" ≡ "F1: The Movie"
// (generic subtitles), chapter/numbered subtitles stay meaningful,
// miss-only search expansion with bounded, cached requests. Display
// titles are never changed by any of this. Stubbed TMDB only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GUESSED_SOURCE, createTmdbClient, emptyTmdbCache, enrichEntry,
  isGenericSubtitle, scoreMovieCandidate, splitTitleSubtitle, titleSearchVariants,
  titlesEquivalentByTranslation,
} from "../src/lib/tmdb.js";
import { matchWatches } from "../src/lib/letterboxd.js";

function fakeResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => body };
}
function harness(handler) {
  const calls = [];
  const fetchFn = async (url) => { calls.push(String(url)); return handler(String(url)); };
  const client = () => createTmdbClient({ token: "test-token", fetchFn, sleepFn: async () => {} });
  return { calls, client };
}
const searchParams = (url) => new URL(url).searchParams;
const searchLog = (calls) => calls
  .filter((u) => u.includes("/search/movie"))
  .map((u) => `${searchParams(u).get("query")}|${searchParams(u).get("primary_release_year") || ""}`);

const F1_DETAILS = {
  id: 555, title: "F1: The Movie", poster_path: "/f1.jpg",
  genres: [{ name: "Drama" }], runtime: 155, vote_average: 7.8, vote_count: 900,
  release_date: "2025-06-27", belongs_to_collection: null,
};
const F1_CREDITS = { crew: [{ job: "Director", name: "Example Director" }] };

test("split + generic-subtitle detection", () => {
  assert.deepEqual(splitTitleSubtitle("F1: The Movie"), { main: "F1", subtitle: "The Movie" });
  assert.deepEqual(splitTitleSubtitle("Arrival"), { main: "Arrival", subtitle: "" });
  assert.equal(isGenericSubtitle("The Movie"), true);
  assert.equal(isGenericSubtitle("the film"), true);
  assert.equal(isGenericSubtitle("Chapter One"), false);
  assert.equal(isGenericSubtitle(""), false);
});

test("equivalence: generic subtitles collapse on either side; chapters do not", () => {
  assert.equal(titlesEquivalentByTranslation("F1", "F1: The Movie"), true);
  assert.equal(titlesEquivalentByTranslation("F1: The Movie", "F1"), true);
  assert.equal(titlesEquivalentByTranslation("F1: The Film", "F1: The Movie"), true);
  assert.equal(titlesEquivalentByTranslation("Arrival", "Arrival"), true);
  assert.equal(titlesEquivalentByTranslation("Dune: Chapter One", "Dune: Chapter Two"), false);
  assert.equal(titlesEquivalentByTranslation("Dune", "Dune: Chapter Two"), false);
  assert.equal(titlesEquivalentByTranslation("Dune: Chapter One", "Dune"), false);
  // Composes with articles/punctuation normalization.
  assert.equal(titlesEquivalentByTranslation("The F1: The Movie!", "F1"), true);
});

test("search variants: expansions for bare titles, short form for subtitled ones", () => {
  assert.deepEqual(titleSearchVariants("F1"), ["F1: The Movie", "F1: The Film"]);
  assert.deepEqual(titleSearchVariants("F1: The Movie"), ["F1"]);
  assert.deepEqual(titleSearchVariants("Dune: Chapter Two"), ["Dune"]);
  assert.deepEqual(titleSearchVariants("F1 4K"), ["F1: The Movie", "F1: The Film"]);
  assert.deepEqual(titleSearchVariants(""), []);
});

test("scoring: F1 (2025) vs F1: The Movie (2025) is a strong title+year match", () => {
  const s = scoreMovieCandidate({ title: "F1", year: 2025 }, { title: "F1: The Movie", release_date: "2025-06-27" }, {});
  assert.equal(s.translatedTitle, true);
  assert.equal(s.titleScore, 40);
  assert.equal(s.score, 65);
  assert.deepEqual(s.signalsUsed, ["title", "year"]);
  const rev = scoreMovieCandidate({ title: "F1: The Movie", year: 2025 }, { title: "F1", release_date: "2025-06-27" }, {});
  assert.equal(rev.translatedTitle, true);
  assert.equal(rev.titleScore, 40);
});

test("scoring guardrails: year veto and chapter subtitles are not stripped", () => {
  const remake = scoreMovieCandidate({ title: "F1", year: 2025 }, { title: "F1: The Movie", release_date: "1990-01-01" }, {});
  assert.equal(remake.veto, true);
  const sequel = scoreMovieCandidate(
    { title: "Dune: Chapter One", year: 2021 },
    { title: "Dune: Chapter Two", release_date: "2021-03-01" }, {},
  );
  assert.equal(sequel.translatedTitle, false);
  assert.equal(sequel.titleScore, 10, "only partial token similarity, no equivalence boost");
  const bare = scoreMovieCandidate({ title: "Dune", year: 2024 }, { title: "Dune: Chapter Two", release_date: "2024-03-01" }, {});
  assert.equal(bare.translatedTitle, false);
  assert.ok(bare.titleScore < 40);
});

test("enrich: 'F1' misses, expansion finds 'F1: The Movie' confidently; rerun = 0 requests", async () => {
  const h = harness((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/search/movie")) {
      const q = u.searchParams.get("query");
      return fakeResponse(200, q === "F1: The Movie"
        ? { results: [{ id: 555, title: "F1: The Movie", release_date: "2025-06-27", poster_path: "/f1.jpg", popularity: 50, vote_count: 900 }] }
        : { results: [] });
    }
    if (u.pathname.endsWith("/search/collection")) return fakeResponse(200, { results: [] });
    if (u.pathname === "/3/movie/555/credits") return fakeResponse(200, F1_CREDITS);
    if (u.pathname === "/3/movie/555") return fakeResponse(200, F1_DETAILS);
    return fakeResponse(404, {});
  });
  const cache = emptyTmdbCache();
  const entry = { title: "F1", year: 2025, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const r = await enrichEntry(entry, h.client(), cache);
  assert.equal(r.matched, true);
  assert.equal(r.guessed, undefined);
  assert.equal(r.entry.tmdbId, 555);
  assert.equal(r.entry.matchConfidence, "high");
  assert.deepEqual(r.entry.matchSignals, ["title", "year"], "terse UI signals");
  assert.equal(r.entry.title, "F1", "display title never changes");
  assert.equal(cache.bySearch["movie:f1|2025"]?.translatedTitle, true, "internal provenance recorded");
  assert.deepEqual(searchLog(h.calls), ["F1|2025", "F1|", "F1: The Movie|2025"]);
  const before = h.calls.length;
  const again = await enrichEntry(entry, h.client(), cache);
  assert.equal(again.matched, true);
  assert.equal(h.calls.length, before, "second run makes zero requests (cached)");
});

test("enrich: 'F1: The Movie' query reaches a bare 'F1' candidate via the short-form variant", async () => {
  const h = harness((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/search/movie")) {
      const q = u.searchParams.get("query");
      return fakeResponse(200, q === "F1"
        ? { results: [{ id: 556, title: "F1", release_date: "2025-06-27", poster_path: "/f1.jpg", popularity: 40, vote_count: 500 }] }
        : { results: [] });
    }
    if (u.pathname.endsWith("/search/collection")) return fakeResponse(200, { results: [] });
    if (u.pathname === "/3/movie/556/credits") return fakeResponse(200, F1_CREDITS);
    if (u.pathname === "/3/movie/556") return fakeResponse(200, { ...F1_DETAILS, id: 556, title: "F1" });
    return fakeResponse(404, {});
  });
  const r = await enrichEntry(
    { title: "F1: The Movie", year: 2025, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } },
    h.client(), emptyTmdbCache(),
  );
  assert.equal(r.matched, true);
  assert.equal(r.entry.tmdbId, 556);
  assert.equal(r.guessed, undefined, "translator-assisted match, not the guessed tier");
  assert.ok(searchLog(h.calls).includes("F1|2025"), "pre-colon short form was searched");
});

test("enrich: Chapter One never confident-matches Chapter Two (guessed at most)", async () => {
  const h = harness((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/search/movie")) {
      return fakeResponse(200, { results: [{ id: 999, title: "Dune: Chapter Two", release_date: "2021-03-01", poster_path: "/d2.jpg", popularity: 99, vote_count: 8000 }] });
    }
    if (u.pathname.endsWith("/search/collection")) return fakeResponse(200, { results: [] });
    if (u.pathname === "/3/movie/999/credits") return fakeResponse(200, F1_CREDITS);
    if (u.pathname === "/3/movie/999") return fakeResponse(200, { ...F1_DETAILS, id: 999, title: "Dune: Chapter Two", release_date: "2021-03-01" });
    return fakeResponse(404, {});
  });
  const r = await enrichEntry(
    { title: "Dune: Chapter One", year: 2021, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } },
    h.client(), emptyTmdbCache(),
  );
  assert.notEqual(r.entry.matchConfidence, "high");
  if (r.matched) {
    assert.equal(r.entry.matchSource, GUESSED_SOURCE, "cross-chapter hit can only land as flagged guess");
    assert.equal(r.guessed, true);
  }
});

test("Letterboxd matching shares the equivalence (generic subtitles only)", () => {
  const entry = (over) => Object.freeze({ id: "e1", format: "Blu-ray", discs: { bluray: 1, dvd: 0, digital: 0 }, ...over });
  const f1 = entry({ title: "F1", filmTitle: "F1", year: 2025 });
  assert.equal(matchWatches([{ title: "F1: The Movie", year: 2025 }], [f1])[0].entryId, "e1");
  assert.equal(matchWatches([{ title: "F1: The Movie", year: 2025 }], [f1])[0].source, "title-translation");
  const f1Long = entry({ title: "F1: The Movie", filmTitle: "F1: The Movie", year: 2025 });
  assert.equal(matchWatches([{ title: "F1", year: 2025 }], [f1Long])[0].entryId, "e1");
  // Conflicting years still block the match (remake guard).
  assert.equal(matchWatches([{ title: "F1: The Movie", year: 1990 }], [f1])[0].entryId, null);
  // Chaptered sequels never equivalence-match.
  const dune1 = entry({ title: "Dune: Chapter One", filmTitle: "Dune: Chapter One", year: 2021 });
  assert.equal(matchWatches([{ title: "Dune: Chapter Two", year: 2021 }], [dune1])[0].entryId, null);
  assert.equal(matchWatches([{ title: "Dune", year: 2021 }], [dune1])[0].entryId, null);
});
