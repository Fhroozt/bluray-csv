// Guessed-by-title fallback tier (mocked fetch only).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  clearGuessedEnrichment, createTmdbClient, emptyTmdbCache,
  enrichCollection, enrichEntry, pickGuessedCandidate,
} from "../src/lib/tmdb.js";

function fakeResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => body };
}
function harness(handler) {
  const calls = [];
  const fetchFn = async (url) => { calls.push(String(url)); return handler(String(url)); };
  const client = () => createTmdbClient({ token: "test-token", fetchFn, sleepFn: async () => {} });
  return { calls, client };
}

const POPULAR = { id: 902, title: "Blockbuster Synthetic", release_date: "2020-05-01", poster_path: "/pop.jpg", vote_count: 9000, vote_average: 8.0, popularity: 95.5 };
const OBSCURE = { id: 901, title: "Tiny Synthetic", release_date: "2020-06-01", poster_path: "/tiny.jpg", vote_count: 3, vote_average: 5.0, popularity: 0.4 };

function noSignalHandler() {
  return (url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [OBSCURE, POPULAR] });
    if (url.includes("/search/collection")) return fakeResponse(200, { results: [] });
    if (url.includes("/movie/902/credits")) return fakeResponse(200, { crew: [{ name: "Guess Director", job: "Director" }] });
    if (url.includes("/movie/902")) return fakeResponse(200, { id: 902, title: "Blockbuster Synthetic", poster_path: "/pop.jpg", genres: [{ name: "Action" }], runtime: 140, vote_average: 8.0, vote_count: 9000, release_date: "2020-05-01" });
    return fakeResponse(404, {});
  };
}

const noSignalEntry = () => ({
  title: "Obscure Synthetic Film", year: 1950, cover: "", genres: [], runtime: null,
  director: "", rating: null, discs: { bluray: 1, dvd: 0 },
});

test("pickGuessedCandidate: popularity, then votes, then relevance order", () => {
  assert.equal(pickGuessedCandidate([OBSCURE, POPULAR]).id, 902);
  assert.equal(pickGuessedCandidate([
    { id: 1, popularity: 5, vote_count: 50 },
    { id: 2, popularity: 5, vote_count: 80 },
  ]).id, 2);
  assert.equal(pickGuessedCandidate([{ id: 7, popularity: 1 }, { id: 3, popularity: 1 }]).id, 7);
  assert.equal(pickGuessedCandidate([]), null);
  assert.equal(pickGuessedCandidate(null), null);
});

test("no-signal title: most popular candidate applied as guessed, flagged honestly", async () => {
  const h = harness(noSignalHandler());
  const cache = emptyTmdbCache();
  const r = await enrichEntry(noSignalEntry(), h.client(), cache);
  assert.equal(r.guessed, true);
  assert.equal(r.matched, true);
  assert.equal(r.entry.tmdbId, 902, "popularity pick, not list order");
  assert.equal(r.entry.matchSource, "guessed-title-only");
  assert.equal(r.entry.matchConfidence, "guessed");
  assert.equal(r.entry.cover, "https://image.tmdb.org/t/p/w500/pop.jpg");
  assert.equal(r.entry.runtime, 140);
  assert.equal(r.entry.director, "Guess Director");
  assert.equal(r.entry.year, 1950, "known film year never overwritten by a guess");
  assert.ok(r.entry.guessedFields.includes("cover") && r.entry.guessedFields.includes("runtime"));
  assert.ok(!r.entry.guessedFields.includes("year"));
  // Cached like other matches: rerun makes zero requests and replays the guess.
  const before = h.calls.length;
  const again = await enrichEntry(noSignalEntry(), h.client(), cache);
  assert.equal(h.calls.length, before, "0 refetch requests on rerun");
  assert.equal(again.entry.matchSource, "guessed-title-only");
  assert.equal(again.entry.tmdbId, 902);
});

test("zero candidates stays honestly unmatched (no fake guess)", async () => {
  const h = harness((url) => url.includes("/search/collection")
    ? fakeResponse(200, { results: [] })
    : fakeResponse(200, { results: [] }));
  const r = await enrichEntry(noSignalEntry(), h.client(), emptyTmdbCache());
  assert.equal(r.matched, false);
  assert.equal(r.guessed, undefined);
  assert.equal(r.reason, "no-candidates");
  assert.equal(r.entry.tmdbId, undefined);
});

test("confident path is unchanged and never guessed", async () => {
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [{ id: 329865, title: "Arrival", release_date: "2016-11-11", poster_path: "/a.jpg", vote_count: 100, popularity: 10 }] });
    if (url.includes("/credits")) return fakeResponse(200, { crew: [{ job: "Director", name: "Denis Villeneuve" }] });
    if (url.includes("/movie/329865")) return fakeResponse(200, { id: 329865, title: "Arrival", poster_path: "/a.jpg", genres: [{ name: "Drama" }], runtime: 116, vote_average: 7.6, vote_count: 100, release_date: "2016-11-11" });
    return fakeResponse(404, {});
  });
  const r = await enrichEntry({ title: "Arrival", year: 2016, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } }, h.client(), emptyTmdbCache());
  assert.equal(r.matched, true);
  assert.equal(r.guessed, undefined);
  assert.equal(r.entry.matchSource, "tmdb-movie-search");
  assert.notEqual(r.entry.matchConfidence, "guessed");
});

test("medium tie stays a user-confirm suggestion, not a guess", async () => {
  const twin = (id) => ({ id, title: "Twin Synthetic", release_date: "2010-01-01", poster_path: "/t.jpg", vote_count: 500, popularity: 20 });
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [twin(201), twin(202)] });
    if (url.endsWith("/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/")) return fakeResponse(200, { id: 201, title: "Twin Synthetic", poster_path: "/t.jpg", genres: [], runtime: 100, release_date: "2010-01-01" });
    return fakeResponse(404, {});
  });
  const r = await enrichEntry({ title: "Twin Synthetic", year: 2010, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } }, h.client(), emptyTmdbCache());
  assert.ok(r.suggestion, "suggestion tier preserved");
  assert.equal(r.guessed, undefined);
  assert.equal(r.entry.tmdbId, undefined);
});

test("clearGuessedEnrichment removes only guess-filled fields", () => {
  const entry = {
    cover: "https://img.example/keep.jpg", // pre-existing: guess never filled it
    genres: ["Action"], runtime: 140, director: "Guess Director", year: 1950,
    tmdbId: 902, tmdbVoteAverage: 8.0, tmdbVoteCount: 9000,
    matchSource: "guessed-title-only", matchConfidence: "guessed", matchSignals: ["title"],
    provenance: "tmdb", guessedFields: ["genres", "runtime", "director"],
    personalNote: "mine", rating: 4,
  };
  const cleared = clearGuessedEnrichment(entry);
  assert.equal(cleared.cover, "https://img.example/keep.jpg");
  assert.deepEqual(cleared.genres, []);
  assert.equal(cleared.runtime, null);
  assert.equal(cleared.director, "");
  assert.equal(cleared.year, 1950);
  assert.equal(cleared.tmdbId, null);
  assert.equal(cleared.tmdbVoteAverage, null);
  assert.equal(cleared.matchSource, "");
  assert.equal(cleared.personalNote, "mine");
  assert.equal(cleared.rating, 4);
});

test("TMDB rating label is trimmed to just \u201cTMDB rating: X/10\u201d (user wording rule)", () => {
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.ok(main.includes("TMDB rating: ${e.tmdbVoteAverage}/10"), "simple label present");
  assert.ok(!main.includes("TMDB's score — not your My rating"), "verbose clarifier removed");
  assert.ok(!main.includes("(TMDB's score"), "no TMDB-score parenthetical remains");
  // Concise provenance label stays; raw source slugs and search-explanation
  // paragraphs do not (user copy rule).
  assert.ok(main.includes("TMDB match: ${esc(e.matchConfidence"), "concise card label kept");
  assert.ok(!main.includes("${esc(e.matchSource)}"), "raw matchSource slug no longer rendered");
  assert.ok(!main.includes("scored on title + film year"), "scoring explanation removed");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(!html.includes("bypasses search entirely"), "search explanation paragraph removed");
  assert.ok(!html.includes("Matches are scored on"), "matching explanation removed");
});

test("enrichCollection summary counts guessed separately from matched/unmatched", async () => {
  const h = harness(noSignalHandler());
  const { summary } = await enrichCollection([noSignalEntry()], h.client(), emptyTmdbCache());
  assert.equal(summary.guessed, 1);
  assert.equal(summary.matched, 0);
  assert.equal(summary.unmatched, 0);
});
