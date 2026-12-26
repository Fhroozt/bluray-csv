// Smarter auto-matching + review-queue data layer: learned aliases,
// Letterboxd year/title hints, director-mismatch penalty, queue building,
// threshold counts, reject persistence. Stubbed TMDB only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GUESSED_SOURCE, buildReviewQueue, createTmdbClient, emptyTmdbCache, enrichEntry,
  learnTitleAlias, lookupTitleAlias, movieSearchKey, rejectReviewMatch, reviewItemsAtOrAbove,
} from "../src/lib/tmdb.js";
import { mergeImportedInto } from "../src/lib/model.js";

function fakeResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => body };
}
function harness(handler) {
  const calls = [];
  const fetchFn = async (url) => { calls.push(String(url)); return handler(String(url)); };
  const client = () => createTmdbClient({ token: "test-token", fetchFn, sleepFn: async () => {} });
  return { calls, client };
}
const searchLog = (calls) => calls
  .filter((u) => u.includes("/search/movie"))
  .map((u) => { const p = new URL(u).searchParams; return `${p.get("query")}|${p.get("primary_release_year") || ""}`; });

const baseEntry = (over = {}) => ({
  title: "F1", filmTitle: "F1", year: 2025, cover: "", genres: [], runtime: null,
  director: "", rating: null, discs: { bluray: 1, dvd: 0, digital: 0 }, ...over,
});
const F1_DATA = {
  title: "F1: The Movie", originalTitle: "F1: The Movie", posterUrl: "https://image.tmdb.org/t/p/w500/f1.jpg",
  genres: ["Drama"], runtime: 155, directors: ["Example Director"], voteAverage: 7.8, voteCount: 900,
  overview: "", releaseYear: 2025, collectionName: "", collectionPosterUrl: "",
};

test("alias learning: confirmed F1 match auto-applies to the subtitle variant with 0 requests", async () => {
  const cache = emptyTmdbCache();
  cache.byId["555"] = { fetchedAt: "t", data: F1_DATA };
  learnTitleAlias(cache, baseEntry(), 555, "F1: The Movie");
  assert.equal(cache.patterns.subtitleAddition, true);
  assert.equal(lookupTitleAlias(cache, baseEntry({ title: "F1: The Movie" }))?.tmdbId, 555);
  const h = harness(() => fakeResponse(404, {}));
  // Different copy (4K edition title variant), same normalized equivalence.
  const r = await enrichEntry(baseEntry({ title: "F1: The Movie", format: "4K UHD" }), h.client(), cache);
  assert.equal(r.matched, true);
  assert.equal(r.matchedVia, "alias");
  assert.equal(r.entry.tmdbId, 555);
  assert.equal(r.entry.matchSource, "learned-alias");
  assert.deepEqual(r.entry.matchSignals, ["title", "year"]);
  assert.equal(h.calls.length, 0, "alias hit with cached record makes no TMDB requests");
});

test("alias guard: >5y conflict with cached release year falls through to search", async () => {
  const cache = emptyTmdbCache();
  cache.byId["555"] = { fetchedAt: "t", data: F1_DATA };
  learnTitleAlias(cache, baseEntry(), 555, "F1: The Movie");
  const h = harness((url) => (url.includes("/search/movie") ? fakeResponse(200, { results: [] }) : fakeResponse(404, {})));
  const r = await enrichEntry(baseEntry({ title: "F1", year: 1990 }), h.client(), cache);
  assert.equal(r.matched, false, "1990 copy is a different film; alias not blindly applied");
  assert.ok(searchLog(h.calls).length > 0, "normal search path ran instead");
});

test("learned subtitle pattern prioritizes expansion, but acceptance still needs corroboration", async () => {
  const cache = emptyTmdbCache();
  learnTitleAlias(cache, baseEntry(), 555, "F1: The Movie"); // teaches subtitleAddition pattern
  const mk = (candYear) => harness((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/search/movie")) {
      return fakeResponse(200, u.searchParams.get("query") === "Z9: The Movie"
        ? { results: [{ id: 777, title: "Z9: The Movie", release_date: `${candYear}-01-01`, poster_path: "/z9.jpg", popularity: 5, vote_count: 10 }] }
        : { results: [] });
    }
    if (u.pathname.endsWith("/search/collection")) return fakeResponse(200, { results: [] });
    if (u.pathname === "/3/movie/777/credits") return fakeResponse(200, { crew: [] });
    if (u.pathname === "/3/movie/777") return fakeResponse(200, { id: 777, title: "Z9: The Movie", poster_path: "/z9.jpg", genres: [], runtime: 100, vote_average: 5, vote_count: 10, release_date: `${candYear}-01-01`, belongs_to_collection: null });
    return fakeResponse(404, {});
  });
  // Year corroborates (2025): expanded variant is searched BEFORE the
  // unfiltered plain retry, and the match auto-applies via scoring.
  const okCache = structuredClone(cache);
  const h1 = mk(2025);
  const r1 = await enrichEntry(baseEntry({ title: "Z9" }), h1.client(), okCache);
  assert.equal(r1.matched, true);
  assert.equal(searchLog(h1.calls)[1], "Z9: The Movie|2025");
  // Year conflicts (2020 vs 2025): equivalence alone does not auto-accept —
  // the hit can only land as a flagged guess, never a confident match.
  const h2 = mk(2020);
  const r2 = await enrichEntry(baseEntry({ title: "Z9" }), h2.client(), structuredClone(cache));
  assert.notEqual(r2.entry.matchConfidence, "high");
  assert.equal(r2.guessed, true);
});

test("Letterboxd hint year+title reopens a title-only negative and resolves it", async () => {
  const cache = emptyTmdbCache();
  const entry = baseEntry({ year: null });
  cache.bySearch[movieSearchKey(entry)] = { fetchedAt: "t", tmdbId: null, matchSource: "", matchConfidence: "", reason: "title-mismatch" };
  const h = harness((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/search/movie")) {
      return fakeResponse(200, { results: [{ id: 555, title: "F1: The Movie", release_date: "2025-06-27", poster_path: "/f1.jpg", popularity: 50, vote_count: 900 }] });
    }
    if (u.pathname.endsWith("/search/collection")) return fakeResponse(200, { results: [] });
    if (u.pathname === "/3/movie/555/credits") return fakeResponse(200, { crew: [{ job: "Director", name: "Example Director" }] });
    if (u.pathname === "/3/movie/555") return fakeResponse(200, { id: 555, title: "F1: The Movie", poster_path: "/f1.jpg", genres: [{ name: "Drama" }], runtime: 155, vote_average: 7.8, vote_count: 900, release_date: "2025-06-27", belongs_to_collection: null });
    return fakeResponse(404, {});
  });
  const hint = { year: 2025, title: "F1: The Movie" }; // as lent by Letterboxd matching
  const r = await enrichEntry(entry, h.client(), cache, { hint });
  assert.equal(r.matched, true);
  assert.equal(r.entry.tmdbId, 555);
  assert.equal(r.entry.matchConfidence, "high");
  assert.equal(r.entry.year, 2025, "TMDB fills the year; the hint itself never writes the entry");
});

test("director mismatch penalizes the popular wrong candidate so the right one wins", async () => {
  const h = harness((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/search/movie")) {
      return fakeResponse(200, { results: [
        { id: 1, title: "Arrival", release_date: "2016-11-11", poster_path: "/wrong.jpg", popularity: 999, vote_count: 99999 },
        { id: 2, title: "Arrival", release_date: "2016-11-11", poster_path: "/right.jpg", popularity: 5, vote_count: 50 },
      ] });
    }
    if (u.pathname.endsWith("/search/collection")) return fakeResponse(200, { results: [] });
    if (u.pathname === "/3/movie/1/credits") return fakeResponse(200, { crew: [{ job: "Director", name: "Wrong Director" }] });
    if (u.pathname === "/3/movie/2/credits") return fakeResponse(200, { crew: [{ job: "Director", name: "Example Director" }] });
    if (u.pathname === "/3/movie/1" || u.pathname === "/3/movie/2") {
      const id = Number(u.pathname.split("/").pop());
      return fakeResponse(200, { id, title: "Arrival", poster_path: "/x.jpg", genres: [{ name: "Drama" }], runtime: 116, vote_average: 7, vote_count: id === 1 ? 99999 : 50, release_date: "2016-11-11", belongs_to_collection: null });
    }
    return fakeResponse(404, {});
  });
  const entry = baseEntry({ title: "Arrival", year: 2016, runtime: 116, director: "Example Director" });
  const r = await enrichEntry(entry, h.client(), emptyTmdbCache());
  assert.equal(r.matched, true);
  assert.equal(r.entry.tmdbId, 2, "director-checked candidate wins over the popular wrong one");
});

test("buildReviewQueue: guessed + suggestion + unmatched-with-candidates; decided excluded", () => {
  const cache = emptyTmdbCache();
  cache.byId["901"] = { fetchedAt: "t", data: { ...F1_DATA, title: "Guessed Pick", releaseYear: 2020 } };
  const guessed = baseEntry({ id: "g1", title: "Guessed Film", year: 2020, tmdbId: 901, matchSource: GUESSED_SOURCE, matchConfidence: "guessed", matchSignals: ["title"] });
  const sugg = baseEntry({ id: "s1", title: "Suggested Film", year: null });
  const unm = baseEntry({ id: "u1", title: "Unmatched Film", year: 2001 });
  const decided = baseEntry({ id: "d1", title: "Decided Film", year: 2002 });
  const rejected = baseEntry({ id: "r1", title: "Rejected Film", year: 2003 });
  cache.bySearch[movieSearchKey(guessed)] = { tmdbId: 901, guessed: true, matchSource: GUESSED_SOURCE, candidates: [{ tmdbId: 901, title: "Guessed Pick", year: 2020, posterUrl: "", score: 12, signalsUsed: ["title"], confidence: "guessed", voteAverage: 6.5, voteCount: 10, runtime: 90, directors: [] }] };
  cache.bySearch[movieSearchKey(sugg)] = { suggestion: { tmdbId: 902, title: "Suggested Film", year: 2019, posterUrl: "", score: 52, signalsUsed: ["title", "year"], confidence: "medium" }, reason: "ambiguous" };
  cache.bySearch[movieSearchKey(unm)] = { reason: "title-mismatch", candidates: [{ tmdbId: 903, title: "Unmatched Film Returns", year: 2004, posterUrl: "", score: 18, signalsUsed: ["title"], confidence: "low", voteAverage: null, voteCount: 3, runtime: null, directors: [] }] };
  cache.bySearch[movieSearchKey(decided)] = { tmdbId: 904, decided: "confirmed" };
  cache.bySearch[movieSearchKey(rejected)] = { decided: "rejected" };
  const q = buildReviewQueue([guessed, sugg, unm, decided, rejected], cache);
  assert.deepEqual(q.map((i) => [i.entry.id, i.kind]), [["g1", "guessed"], ["s1", "suggestion"], ["u1", "unmatched"]]);
  assert.equal(q[0].candidates[0].tmdbId, 901);
  // Threshold counts: scores 12 / 52 / 18.
  assert.equal(reviewItemsAtOrAbove(q, 50).length, 1);
  assert.equal(reviewItemsAtOrAbove(q, 15).length, 2);
  assert.equal(reviewItemsAtOrAbove(q, 60).length, 0);
});

test("reject persists: clears only guessed fill, decided-unmatched survives re-import + re-enrich (0 requests)", async () => {
  const cache = emptyTmdbCache();
  const guessed = baseEntry({
    title: "Guessed Film", year: 2020, tmdbId: 901, cover: "https://img.example/g.jpg",
    runtime: 140, matchSource: GUESSED_SOURCE, matchConfidence: "guessed", matchSignals: ["title"],
    guessedFields: ["cover", "runtime"], personalNote: "keep me",
  });
  cache.bySearch[movieSearchKey(guessed)] = { tmdbId: 901, guessed: true, candidates: [] };
  const cleared = rejectReviewMatch(guessed, cache);
  assert.equal(cleared.cover, "", "guessed-filled cover cleared");
  assert.equal(cleared.runtime, null);
  assert.equal(cleared.personalNote, "keep me", "owner data untouched");
  assert.equal(cleared.tmdbId, null);
  assert.equal(cache.bySearch[movieSearchKey(guessed)]?.decided, "rejected");
  // Simulate a re-import of the same title with blanks: merge preserves the note.
  const merged = mergeImportedInto(cleared, baseEntry({ title: "Guessed Film", year: 2020, cover: "", runtime: null, tmdbId: null }));
  assert.equal(merged.personalNote, "keep me");
  assert.equal(merged.matchSource, "");
  const h = harness(() => fakeResponse(404, {}));
  const again = await enrichEntry(merged, h.client(), cache);
  assert.equal(again.matched, false);
  assert.equal(again.reason, "rejected");
  assert.equal(h.calls.length, 0, "rejected decision replays with zero requests");
});
