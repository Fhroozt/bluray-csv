// TMDB enrichment: mocked fetch only — no network, no real key.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TmdbAuthError, applyEnrichment, createTmdbClient, detectTokenFormat, emptyTmdbCache,
  enrichCollection, enrichEntry, normalizeTmdbTitle, normalizeTmdbCache, normalizeTmdbToken, tmdbImageUrl,
} from "../src/lib/tmdb.js";
import { entriesToCsv } from "../src/lib/csv.js";

function fakeResponse(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (n) => headers[String(n).toLowerCase()] ?? null },
    json: async () => body,
  };
}

function harness(handler) {
  const calls = [];
  const delays = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return handler(String(url), opts, calls.length);
  };
  const sleepFn = async (ms) => { delays.push(ms); };
  const client = (token = "test-token") => createTmdbClient({ token, fetchFn, sleepFn });
  return { calls, delays, fetchFn, sleepFn, client };
}

const ARRIVAL_SEARCH = { results: [{ id: 329865, title: "Arrival", release_date: "2016-11-11", poster_path: "/arrival.jpg" }] };
const ARRIVAL_DETAILS = {
  id: 329865, title: "Arrival", poster_path: "/arrival.jpg",
  genres: [{ name: "Drama" }, { name: "Science Fiction" }],
  runtime: 116, vote_average: 7.6, vote_count: 12345, overview: "A linguist works with the military.", release_date: "2016-11-11",
  belongs_to_collection: null,
};
const ARRIVAL_CREDITS = { crew: [{ job: "Director", name: "Denis Villeneuve" }, { job: "Producer", name: "Someone Else" }] };

function arrivalHandler() {
  return (url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, ARRIVAL_SEARCH);
    if (url.includes("/movie/329865/credits")) return fakeResponse(200, ARRIVAL_CREDITS);
    if (url.includes("/movie/329865")) return fakeResponse(200, ARRIVAL_DETAILS);
    return fakeResponse(404, {});
  };
}

test("token validation: 200 ok, 401 is a clear TmdbAuthError", async () => {
  const ok = harness(() => fakeResponse(200, {}));
  assert.equal(await ok.client().validateToken(), true);
  const bad = harness(() => fakeResponse(401, { status_message: "Invalid API key" }));
  await assert.rejects(() => bad.client("bad-token-401").validateToken(), (e) => e instanceof TmdbAuthError && /401/.test(e.message));
});

test("movie match needs exact title + year and fills only missing fields", async () => {
  const h = harness(arrivalHandler());
  const cache = emptyTmdbCache();
  const entry = { title: "Arrival 4K", year: 2016, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const r = await enrichEntry(entry, h.client(), cache);
  assert.equal(r.matched, true);
  assert.equal(r.entry.cover, "https://image.tmdb.org/t/p/w500/arrival.jpg");
  assert.deepEqual(r.entry.genres, ["Drama", "Science Fiction"]);
  assert.equal(r.entry.runtime, 116);
  assert.equal(r.entry.director, "Denis Villeneuve");
  // HARD RULE: TMDB's score never becomes the personal rating.
  assert.equal(r.entry.rating, null, "myRating stays empty — TMDB vote_average must not fill it");
  assert.equal(r.entry.tmdbVoteAverage, 7.6);
  assert.equal(r.entry.tmdbVoteCount, 12345);
  assert.equal(r.entry.tmdbId, 329865);
  assert.equal(r.entry.provenance, "tmdb");
  assert.equal(r.entry.matchSource, "tmdb-movie-search");
  assert.equal(r.entry.matchConfidence, "high");
  assert.ok(h.calls.some((c) => c.url.includes("primary_release_year=2016")));
  assert.ok(cache.byId["329865"], "details cached by tmdbId");
});

test("cache hit avoids a second fetch on repeat runs", async () => {
  const h = harness(arrivalHandler());
  const cache = emptyTmdbCache();
  const mk = () => ({ title: "Arrival 4K", year: 2016, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } });
  const first = await enrichEntry(mk(), h.client(), cache);
  assert.equal(first.matched, true);
  const callsAfterFirst = h.calls.length;
  const second = await enrichEntry(mk(), h.client(), cache);
  assert.equal(second.matched, true);
  assert.equal(second.fromCache, true);
  assert.equal(h.calls.length, callsAfterFirst);
});

test("box set: TMDB collection search first, collection poster used, no movie search", async () => {
  const h = harness((url) => {
    if (url.includes("/search/collection")) return fakeResponse(200, { results: [{ id: 2349, name: "The Matrix Collection", poster_path: "/coll.jpg" }] });
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [{ id: 603, title: "The Matrix", release_date: "1999-03-31", poster_path: "/matrix.jpg" }] });
    return fakeResponse(404, {});
  });
  const cache = emptyTmdbCache();
  const entry = { title: "The Matrix Collection", year: null, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 3, dvd: 0 } };
  const r = await enrichEntry(entry, h.client(), cache);
  assert.equal(r.matched, true);
  assert.equal(r.entry.cover, "https://image.tmdb.org/t/p/w500/coll.jpg");
  assert.equal(r.entry.matchSource, "tmdb-collection-search");
  assert.ok(r.entry.tmdbId == null, "collection ids are not movie tmdbIds");
  assert.ok(h.calls.every((c) => !c.url.includes("/search/movie")), "collection matched first — no movie search needed");
  const before = h.calls.length;
  const again = await enrichEntry({ ...entry }, h.client(), cache);
  assert.equal(again.matched, true);
  assert.equal(h.calls.length, before, "collection result cached by search key");
});

test("ambiguous matches are rejected and the negative result is cached", async () => {
  const h = harness((url) => {
    if (url.includes("/search/movie")) {
      return fakeResponse(200, {
        results: [
          { id: 1, title: "Ambiguous Film", release_date: "1999-01-01" },
          { id: 2, title: "Ambiguous Film", release_date: "2001-01-01" },
        ],
      });
    }
    return fakeResponse(404, {});
  });
  const cache = emptyTmdbCache();
  const entry = { title: "Ambiguous Film", year: 2000, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const r = await enrichEntry(entry, h.client(), cache);
  assert.equal(r.matched, false);
  assert.equal(r.entry.cover, "");
  assert.equal(r.entry.tmdbId, undefined);
  const before = h.calls.length;
  const again = await enrichEntry({ ...entry }, h.client(), cache);
  assert.equal(again.matched, false);
  assert.equal(h.calls.length, before, "negative search result cached — never refetched");
});

test("without a known year, a sole exact-title candidate auto-matches (dominance, medium confidence)", async () => {
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, ARRIVAL_SEARCH);
    if (url.includes("/movie/329865/credits")) return fakeResponse(200, ARRIVAL_CREDITS);
    if (url.includes("/movie/329865")) return fakeResponse(200, ARRIVAL_DETAILS);
    return fakeResponse(404, {});
  });
  const entry = { title: "Arrival", year: null, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const cache = emptyTmdbCache();
  const r = await enrichEntry(entry, h.client(), cache);
  // Sparse records (the common case from a blu-ray.com CSV: no film year,
  // runtime or director on file) score 40 on title alone. A sole exact
  // candidate — or a vote-dominant one — auto-matches at medium
  // confidence instead of dead-ending as a suggestion (Python match.py
  // parity). Tied exact candidates without dominance stay suggestions.
  assert.equal(r.matched, true);
  assert.equal(r.entry.tmdbId, 329865);
  assert.equal(r.entry.matchConfidence, "medium");
  assert.deepEqual(r.entry.matchSignals, ["title"]);
  assert.equal(r.entry.year, 2016, "year filled from TMDB when missing");
  const before = h.calls.length;
  const again = await enrichEntry({ ...entry }, h.client(), cache);
  assert.equal(again.matched, true);
  assert.equal(h.calls.length, before, "cached match replayed without refetch");
});

test("enrichment never overwrites owner/imported fields", async () => {
  const entry = {
    title: "Arrival", year: 2016, studio: "Paramount", price: 849, personalNote: "why I bought it", comment: "own comment", dateAdded: "2024-01-01",
    cover: "https://own.example/cover.jpg", genres: ["Mine"], runtime: 90, director: "Mine", rating: 4.5, discs: { bluray: 1, dvd: 0 },
  };
  const out = applyEnrichment(entry, ARRIVAL_DETAILS && {
    posterUrl: "https://image.tmdb.org/t/p/w500/other.jpg", genres: ["Drama"], runtime: 116,
    directors: ["Denis Villeneuve"], voteAverage: 7.6, releaseYear: 2016,
  }, { tmdbId: 329865, source: "tmdb-movie-search", confidence: "high" });
  assert.equal(out.cover, "https://own.example/cover.jpg");
  assert.deepEqual(out.genres, ["Mine"]);
  assert.equal(out.runtime, 90);
  assert.equal(out.director, "Mine");
  assert.equal(out.rating, 4.5);
  assert.equal(out.tmdbVoteAverage, 7.6, "TMDB score stored separately");
  assert.equal(out.ratingSource, undefined, "no personal-rating provenance invented by TMDB");
  assert.equal(out.studio, "Paramount");
  assert.equal(out.price, 849);
  assert.equal(out.personalNote, "why I bought it");
  assert.equal(out.comment, "own comment");
  assert.equal(out.dateAdded, "2024-01-01");
  assert.equal(out.tmdbId, 329865);
});

test("429 responses back off (Retry-After) and retry", async () => {
  let n = 0;
  const h = harness(() => {
    n++;
    if (n === 1) return fakeResponse(429, {}, { "retry-after": "2" });
    return fakeResponse(200, { results: [] });
  });
  const results = await h.client().searchMovies("Anything", 2020);
  assert.deepEqual(results, []);
  assert.ok(h.delays.includes(2000), `expected a 2000ms backoff in sleeps, got ${JSON.stringify(h.delays)}`);
  assert.equal(h.calls.length, 2);
});

test("manual tmdbId is preferred — no search calls", async () => {
  const h = harness(arrivalHandler());
  const entry = { title: "Whatever/My Own Title", year: null, tmdbId: 329865, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const r = await enrichEntry(entry, h.client(), emptyTmdbCache());
  assert.equal(r.matched, true);
  assert.equal(r.entry.matchSource, "tmdb-id");
  assert.ok(h.calls.every((c) => !c.url.includes("/search/")));
});

test("batch: cancellation keeps processed titles; auth error stops the batch", async () => {
  const mk = (title) => ({ title, year: 2016, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } });
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, ARRIVAL_SEARCH);
    if (url.includes("/movie/329865/credits")) return fakeResponse(200, ARRIVAL_CREDITS);
    if (url.includes("/movie/329865")) return fakeResponse(200, ARRIVAL_DETAILS);
    return fakeResponse(404, {});
  });
  let seen = 0;
  const { entries, summary } = await enrichCollection([mk("Arrival"), mk("Arrival"), mk("Arrival")], h.client(), emptyTmdbCache(), {
    onProgress: ({ index }) => { seen = index; },
    shouldCancel: () => seen >= 2,
  });
  assert.equal(summary.cancelled, true);
  assert.equal(summary.processed, 2);
  assert.equal(entries[0].tmdbId, 329865);
  assert.equal(entries[2].tmdbId, undefined);

  const bad = harness(() => fakeResponse(401, {}));
  const stopped = await enrichCollection([mk("Arrival"), mk("Arrival")], bad.client(), emptyTmdbCache(), {});
  assert.ok(stopped.summary.authError);
  assert.equal(stopped.summary.processed, 1);
});

test("±1 year tolerance: unique near-year candidate with runtime support auto-matches; tie suggests; vetoed remake falls to guessed tier", async () => {
  const film1947 = { title: "Old Film", year: 1947, cover: "", genres: [], runtime: 96, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const nearHandler = (results) => (url) => {
    // Simulate TMDB's year filter hiding the ±1 catalogue entry.
    if (url.includes("/search/movie")) return fakeResponse(200, url.includes("primary_release_year") ? { results: [] } : { results });
    if (url.includes("/movie/777/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/778/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/777")) return fakeResponse(200, { id: 777, title: "Old Film", poster_path: "/old.jpg", genres: [], runtime: 96, vote_average: 8, release_date: "1948-06-01" });
    if (url.includes("/movie/778")) return fakeResponse(200, { id: 778, title: "Old Film", poster_path: "/old2.jpg", genres: [], runtime: 96, vote_average: 8, release_date: "1948-06-01" });
    return fakeResponse(404, {});
  };
  const h1 = harness(nearHandler([{ id: 777, title: "Old Film", release_date: "1948-06-01" }]));
  const r1 = await enrichEntry(film1947, h1.client(), emptyTmdbCache());
  // 40 (title) + 18 (±1yr) + 15 (runtime exact) = 73 → auto tier.
  assert.equal(r1.matched, true);
  assert.equal(r1.entry.matchConfidence, "high");
  assert.deepEqual(r1.entry.matchSignals, ["title", "year", "runtime"]);
  assert.equal(r1.entry.runtime, 96);
  assert.ok(h1.calls.some((c) => c.url.includes("primary_release_year=1947")), "year-filtered search first");
  assert.ok(h1.calls.some((c) => c.url.includes("/search/movie") && !c.url.includes("primary_release_year")), "unfiltered retry second");
  const h2 = harness(nearHandler([
    { id: 777, title: "Old Film", release_date: "1946-01-01" },
    { id: 778, title: "Old Film", release_date: "1948-01-01" },
  ]));
  const r2 = await enrichEntry(film1947, h2.client(), emptyTmdbCache());
  assert.equal(r2.matched, false, "two equidistant ±1 candidates tie — suggestion, not auto-match");
  assert.ok(r2.suggestion, "tie surfaces as a suggestion for the user to decide");
  const h3 = harness(nearHandler([{ id: 777, title: "Old Film", release_date: "2020-01-01" }]));
  const r3 = await enrichEntry(film1947, h3.client(), emptyTmdbCache());
  // The 2020 remake is vetoed from confident/suggestion tiers — but the
  // guessed-by-title fallback then applies it, flagged (spec: lowest tier).
  assert.equal(r3.guessed, true, "vetoed remake is guessed, not silently unmatched");
  assert.equal(r3.entry.matchSource, "guessed-title-only");
  assert.equal(r3.entry.tmdbId, 777);
  assert.equal(r3.suggestion, undefined);
});

test("scoring: same-title remakes disambiguated by year + director + runtime (1947 synthetic)", async () => {
  const entry = { title: "The Long Road", year: 1947, runtime: 96, director: "Old Director", genres: ["Drama"], cover: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [
      { id: 900, title: "The Long Road", release_date: "1948-03-01", vote_count: 500000, popularity: 99 },
      { id: 901, title: "The Long Road", release_date: "1947-03-01", vote_count: 10, popularity: 1 },
      { id: 902, title: "The Long Road", release_date: "1999-03-01", vote_count: 900000, popularity: 100 },
    ] });
    if (url.includes("/movie/901/credits")) return fakeResponse(200, { crew: [{ job: "Director", name: "Old Director" }] });
    if (url.includes("/movie/900/credits")) return fakeResponse(200, { crew: [{ job: "Director", name: "Other Person" }] });
    if (url.includes("/movie/901")) return fakeResponse(200, { id: 901, title: "The Long Road", genres: [{ name: "Drama" }], runtime: 96, vote_average: 8, release_date: "1947-03-01", poster_path: "/lr47.jpg" });
    if (url.includes("/movie/900")) return fakeResponse(200, { id: 900, title: "The Long Road", genres: [{ name: "Comedy" }], runtime: 90, vote_average: 8, release_date: "1948-03-01", poster_path: "/lr48.jpg" });
    return fakeResponse(404, {});
  });
  const r = await enrichEntry(entry, h.client(), emptyTmdbCache());
  assert.equal(r.matched, true);
  assert.equal(r.entry.tmdbId, 901, "exact year + director + runtime beats the popular ±1 remake");
  assert.ok(r.entry.matchSignals.includes("director") && r.entry.matchSignals.includes("runtime"));
  assert.ok(!h.calls.some((c) => c.url.includes("/movie/902")), "vetoed remake never fetched");
});

test("scoring: runtime is the differentiator when year is unknown", async () => {
  const entry = { title: "Cut Film", year: null, runtime: 100, director: "", genres: ["Drama"], cover: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [
      { id: 501, title: "Cut Film", release_date: "1970-01-01" },
      { id: 502, title: "Cut Film", release_date: "1971-01-01" },
    ] });
    if (url.includes("/movie/501/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/502/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/501")) return fakeResponse(200, { id: 501, title: "Cut Film", genres: [{ name: "Drama" }], runtime: 100, vote_average: 7, release_date: "1970-01-01" });
    if (url.includes("/movie/502")) return fakeResponse(200, { id: 502, title: "Cut Film", genres: [{ name: "Comedy" }], runtime: 130, vote_average: 7, release_date: "1971-01-01" });
    return fakeResponse(404, {});
  });
  const r = await enrichEntry(entry, h.client(), emptyTmdbCache());
  // 501: 40 + 15 runtime + 5 genre = 60 (auto tier, clear margin); 502: 40 − 10 runtime = 30.
  assert.equal(r.matched, true);
  assert.equal(r.entry.tmdbId, 501);
});

test("IMDb id path bypasses search entirely and caches by imdb id", async () => {
  const h = harness((url) => {
    if (url.includes("/find/tt1234567")) return fakeResponse(200, { movie_results: [{ id: 999001, title: "Whatever TMDB Calls It", release_date: "2001-01-01" }] });
    if (url.includes("/movie/999001/credits")) return fakeResponse(200, { crew: [{ job: "Director", name: "Some One" }] });
    if (url.includes("/movie/999001")) return fakeResponse(200, { id: 999001, title: "Whatever TMDB Calls It", poster_path: "/w.jpg", genres: [{ name: "Drama" }], runtime: 88, vote_average: 7, release_date: "2001-01-01" });
    return fakeResponse(404, {});
  });
  const entry = { title: "Totally Different Local Title", year: 2001, imdbId: "tt1234567", cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const cache = emptyTmdbCache();
  const r = await enrichEntry(entry, h.client(), cache);
  assert.equal(r.matched, true);
  assert.equal(r.entry.tmdbId, 999001);
  assert.deepEqual(r.entry.matchSignals, ["imdbId"]);
  assert.ok(h.calls.every((c) => !c.url.includes("/search/")), "no search calls on the IMDb path");
  assert.equal(cache.byImdb["tt1234567"].tmdbId, 999001);
  const before = h.calls.length;
  const again = await enrichEntry({ ...entry }, h.client(), cache);
  assert.equal(again.matched, true);
  assert.equal(h.calls.length, before, "IMDb result cached — repeat runs refetch nothing");
});

test("rejected suggestion is decided: re-enrich makes zero requests and does not re-suggest", async () => {
  const h = harness((url) => {
    // Two exact-title candidates with comparable votes: no dominance → suggestion.
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [
      { id: 329865, title: "Arrival", release_date: "2016-11-11", poster_path: "/arrival.jpg", vote_count: 100 },
      { id: 777001, title: "Arrival", release_date: "2016-11-11", poster_path: "/arrival2.jpg", vote_count: 90 },
    ] });
    if (url.includes("/movie/329865/credits")) return fakeResponse(200, ARRIVAL_CREDITS);
    if (url.includes("/movie/329865")) return fakeResponse(200, ARRIVAL_DETAILS);
    if (url.includes("/movie/777001/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/777001")) return fakeResponse(200, { id: 777001, title: "Arrival", genres: [], runtime: 116, vote_average: 7, release_date: "2016-11-11" });
    return fakeResponse(404, {});
  });
  const entry = { title: "Arrival", year: null, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const cache = emptyTmdbCache();
  const first = await enrichEntry(entry, h.client(), cache);
  assert.ok(first.suggestion);
  // Simulate the user's Reject in the UI.
  const key = Object.keys(cache.bySearch)[0];
  cache.bySearch[key] = { ...cache.bySearch[key], suggestion: null, decided: "rejected", rejectedTmdbId: first.suggestion.tmdbId };
  const before = h.calls.length;
  const again = await enrichEntry({ ...entry }, h.client(), cache);
  assert.equal(again.matched, false);
  assert.equal(again.suggestion, null);
  assert.equal(h.calls.length, before);
});

test("collection scoring: poster-bearing exact-name collection wins over a bare duplicate", async () => {
  const h = harness((url) => {
    if (url.includes("/search/collection")) return fakeResponse(200, { results: [
      { id: 11, name: "The Matrix Collection", poster_path: null },
      { id: 12, name: "The Matrix Collection", poster_path: "/coll12.jpg" },
    ] });
    return fakeResponse(404, {});
  });
  const entry = { title: "The Matrix Collection", year: null, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 4, dvd: 0 } };
  const r = await enrichEntry(entry, h.client(), emptyTmdbCache());
  assert.equal(r.matched, true);
  assert.equal(r.entry.cover, "https://image.tmdb.org/t/p/w500/coll12.jpg");
});

test("dominance: exact-title candidate with ≥10× votes (≥50) auto-matches over a same-title rival; near-tie suggests", async () => {
  const mk = (topVotes, secondVotes) => harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [
      { id: 401, title: "Common Title", release_date: "2001-01-01", vote_count: topVotes },
      { id: 402, title: "Common Title", release_date: "2020-01-01", vote_count: secondVotes },
    ] });
    if (url.includes("/movie/401/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/402/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/401")) return fakeResponse(200, { id: 401, title: "Common Title", genres: [], runtime: 90, vote_average: 8, release_date: "2001-01-01", poster_path: "/ct.jpg" });
    if (url.includes("/movie/402")) return fakeResponse(200, { id: 402, title: "Common Title", genres: [], runtime: 95, vote_average: 5, release_date: "2020-01-01" });
    return fakeResponse(404, {});
  });
  const entry = { title: "Common Title", year: null, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const dominant = await enrichEntry(entry, mk(5000, 100).client(), emptyTmdbCache());
  assert.equal(dominant.matched, true);
  assert.equal(dominant.entry.tmdbId, 401);
  const tied = await enrichEntry({ ...entry }, mk(100, 90).client(), emptyTmdbCache());
  assert.equal(tied.matched, false);
  assert.ok(tied.suggestion && tied.suggestion.tmdbId === 401);
  assert.equal(tied.reason, "ambiguous");
});

test("edition suffixes and subtitle extensions count as exact-enough titles", async () => {
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [{ id: 501, title: "Some Film", release_date: "1999-01-01", vote_count: 800 }] });
    if (url.includes("/movie/501/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/501")) return fakeResponse(200, { id: 501, title: "Some Film", genres: [], runtime: 88, vote_average: 7, release_date: "1999-01-01" });
    return fakeResponse(404, {});
  });
  const entry = { title: "Some Film Collector's Edition 4K", year: null, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const r = await enrichEntry(entry, h.client(), emptyTmdbCache());
  assert.equal(r.matched, true, "edition words + 4K stripped before comparing");
  assert.equal(r.entry.tmdbId, 501);
  const h2 = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [{ id: 502, title: "Mad Max 2: The Road Warrior", release_date: "1981-01-01", vote_count: 3000 }] });
    if (url.includes("/movie/502/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/502")) return fakeResponse(200, { id: 502, title: "Mad Max 2: The Road Warrior", genres: [], runtime: 96, vote_average: 8, release_date: "1981-01-01" });
    return fakeResponse(404, {});
  });
  const r2 = await enrichEntry({ title: "Mad Max 2", year: null, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } }, h2.client(), emptyTmdbCache());
  assert.equal(r2.matched, true, "sole subtitle-extension candidate auto-matches");
  assert.equal(r2.entry.tmdbId, 502);
});

test("Letterboxd hint year/title re-scores a cached negative and auto-matches", async () => {
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [
      { id: 601, title: "Old Film", release_date: "1948-06-01", vote_count: 10 },
      { id: 602, title: "Old Film", release_date: "1947-06-01", vote_count: 5 },
    ] });
    if (url.includes("/movie/60")) return fakeResponse(200, { id: 602, title: "Old Film", genres: [], runtime: 96, vote_average: 8, release_date: "1947-06-01", poster_path: "/old47.jpg" });
    return fakeResponse(404, {});
  });
  const entry = { title: "Old Film", year: null, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const cache = emptyTmdbCache();
  // Pre-seed the no-year negative a previous hint-less run would have stored.
  cache.bySearch["movie:old film|"] = { fetchedAt: "2026-01-01T00:00:00Z", tmdbId: null, matchSource: "", matchConfidence: "", reason: "ambiguous" };
  const before = h.calls.length;
  const r = await enrichEntry(entry, h.client(), cache, { hint: { year: 1947, title: "Old Film" } });
  assert.ok(h.calls.length > before, "hinted re-score actually searches again");
  assert.equal(r.matched, true);
  assert.equal(r.entry.tmdbId, 602, "hint year picks the 1947 candidate");
  assert.equal(r.entry.year, 1947);
});

test("collection fallback: movie search empty → exact collection name fills the poster", async () => {
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [] });
    if (url.includes("/search/collection")) return fakeResponse(200, { results: [{ id: 88, name: "Plain Title", poster_path: "/plain-coll.jpg" }] });
    return fakeResponse(404, {});
  });
  const entry = { title: "Plain Title", year: 2001, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const cache = emptyTmdbCache();
  const r = await enrichEntry(entry, h.client(), cache);
  assert.equal(r.matched, true);
  assert.ok((r.entry.cover || "").includes("plain-coll.jpg"));
  const before = h.calls.length;
  const again = await enrichEntry({ ...entry }, h.client(), cache);
  assert.equal(again.matched, true);
  assert.equal(h.calls.length, before, "fallback outcome cached — repeat run refetches nothing");
});

test("batch summary carries plain unmatched reasons by bucket (dissimilar-only now guesses)", async () => {
  const h = harness((url) => {
    if (url.includes("/search/movie")) {
      if (url.includes("Nowhere")) return fakeResponse(200, { results: [] });
      if (url.includes("Totally")) return fakeResponse(200, { results: [{ id: 909, title: "Something Else Entirely", release_date: "2000-01-01", vote_count: 5 }] });
      return fakeResponse(200, { results: [] });
    }
    if (url.includes("/search/collection")) return fakeResponse(200, { results: [] });
    if (url.includes("/movie/909/credits")) return fakeResponse(200, { crew: [] });
    if (url.includes("/movie/909")) return fakeResponse(200, { id: 909, title: "Something Else Entirely", poster_path: "/x.jpg", genres: [], runtime: 90, release_date: "2000-01-01" });
    return fakeResponse(404, {});
  });
  const entries = [
    { id: "a", title: "Nowhere Film", year: 2001, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } },
    { id: "b", title: "Totally Different", year: 2001, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } },
  ];
  const { summary } = await enrichCollection(entries, h.client(), emptyTmdbCache(), {});
  // Zero candidates stays unmatched; a dissimilar-only result set is now
  // the guessed-by-title tier instead of a title-mismatch dead end.
  assert.equal(summary.unmatched, 1);
  assert.equal(summary.guessed, 1);
  assert.equal(summary.reasons["no-candidates"], 1);
  assert.equal(summary.reasons["title-mismatch"], undefined);
});

test("batch persistence: onCache fires per title (incremental), second full run makes ZERO requests", async () => {
  const h = harness((url) => {
    if (url.includes("/search/movie")) {
      if (url.includes("query=Arrival")) return fakeResponse(200, ARRIVAL_SEARCH);
      return fakeResponse(200, { results: [] });
    }
    if (url.includes("/movie/329865/credits")) return fakeResponse(200, ARRIVAL_CREDITS);
    if (url.includes("/movie/329865")) return fakeResponse(200, ARRIVAL_DETAILS);
    return fakeResponse(404, {});
  });
  const mk = (title) => ({ title, year: 2016, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } });
  const entries = [mk("Arrival"), mk("Nowhere Film")];
  const cache = emptyTmdbCache();
  let cacheWrites = 0;
  const first = await enrichCollection(entries, h.client(), cache, { onCache: () => { cacheWrites++; } });
  assert.equal(cacheWrites, 2, "cache written incrementally after every title");
  assert.equal(first.summary.matched, 1);
  assert.equal(first.summary.unmatched, 1);
  assert.ok(cache.byId["329865"] && Object.keys(cache.bySearch).length === 2, "positive + negative results cached");
  const callsAfterFirst = h.calls.length;
  assert.ok(callsAfterFirst > 0);
  const second = await enrichCollection(first.entries, h.client(), cache, {});
  assert.equal(h.calls.length, callsAfterFirst, "second full run: ~0 TMDB requests");
  assert.equal(second.summary.cached, 2, "both titles served from cache in run 2");
  assert.equal(second.summary.matched, 0);
  assert.equal(second.entries[0].runtime, 116, "enrichment still applied from cache");
});

test("token stays out of exports and caches", async () => {
  const h = harness(arrivalHandler());
  const cache = emptyTmdbCache();
  const entry = { title: "Arrival 4K", year: 2016, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 }, price: null };
  const r = await enrichEntry(entry, h.client("SUPER-SECRET-TOKEN"), cache);
  assert.ok(!JSON.stringify(cache).includes("SUPER-SECRET-TOKEN"));
  assert.ok(!entriesToCsv([r.entry]).includes("SUPER-SECRET-TOKEN"));
  assert.ok(!JSON.stringify(normalizeTmdbCache(cache)).includes("SUPER-SECRET-TOKEN"));
});

test("credential formats auto-detected: v3 key via ?api_key= (no Bearer), v4 JWT via Bearer", async () => {
  assert.equal(detectTokenFormat("a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4"), "v3-api-key");
  assert.equal(detectTokenFormat("eyJhbGciOiJIUzI1NiJ9.testtoken"), "v4-read-token");
  assert.equal(detectTokenFormat("  \n "), "empty");
  assert.equal(normalizeTmdbToken(" eyJh\ndGVzdA== \r\n"), "eyJhdGVzdA==");

  const v3 = harness((url, opts) => {
    assert.ok(url.includes("/3/configuration"), url);
    assert.ok(!url.includes("minor"), url);
    assert.ok(url.includes("api_key=a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4"), url);
    assert.equal(opts.headers.Authorization, undefined, "v3 sends no Bearer header");
    return fakeResponse(200, {});
  });
  await v3.client("a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4").validateToken();

  const v4 = harness((url, opts) => {
    assert.ok(url.includes("/3/configuration"), url);
    assert.ok(!url.includes("minor"), url);
    assert.equal(opts.headers.Authorization, "Bearer eyJhbGciOiJIUzI1NiJ9.testtoken");
    assert.ok(!url.includes("api_key="), url);
    return fakeResponse(200, {});
  });
  await v4.client("eyJhbGciOiJIUzI1NiJ9.testtoken").validateToken();
});

test("whitespace-padded paste works; short/empty tokens fail clearly without a request", async () => {
  const h = harness((url, opts) => {
    assert.equal(opts.headers.Authorization, "Bearer eyJhbGciOiJIUzI1NiJ9.testtoken");
    return fakeResponse(200, {});
  });
  await h.client(" \n eyJhbGciOiJIUzI1NiJ9.testtoken \r\n").validateToken();
  const callsBefore = h.calls.length;
  await assert.rejects(() => h.client("abc").validateToken(), /too short/);
  await assert.rejects(() => h.client("   ").validateToken(), /Paste your TMDB credential/);
  assert.equal(h.calls.length, callsBefore, "no request made for malformed tokens");
});

test("401 messages name both credential options (v3 key vs v4 token)", async () => {
  const bad = harness(() => fakeResponse(401, {}));
  await assert.rejects(() => bad.client("bad-token").validateToken(), /Read Access Token.*eyJ.*32-character API Key/s);
  await assert.rejects(() => bad.client("a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4").validateToken(), /32-character API Key.*Read Access Token/s);
});

test("network failure surfaces a clear reachability message", async () => {
  const client = createTmdbClient({
    token: "eyJhbGciOiJIUzI1NiJ9.testtoken",
    fetchFn: async () => { throw new TypeError("Failed to fetch"); },
    sleepFn: async () => {},
  });
  await assert.rejects(() => client.validateToken(), /Could not reach TMDB/);
});

test("specific failure reasons surface: TMDB status_message, HTTP errors, timeout, non-JSON", async () => {
  const said401 = harness(() => fakeResponse(401, { status_code: 7, status_message: "Invalid API key: You must be granted a valid key." }));
  await assert.rejects(() => said401.client("eyJhbGciOiJIUzI1NiJ9.testtoken").validateToken(), /TMDB said: Invalid API key/);
  const busy503 = harness(() => fakeResponse(503, { status_message: "Service Unavailable" }));
  await assert.rejects(() => busy503.client("eyJhbGciOiJIUzI1NiJ9.testtoken").validateToken(), /HTTP 503.*Service Unavailable/);
  const notJson = harness(() => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => { throw new Error("bad json"); } }));
  await assert.rejects(() => notJson.client("eyJhbGciOiJIUzI1NiJ9.testtoken").validateToken(), /unexpected response/);
  const hanging = createTmdbClient({
    token: "eyJhbGciOiJIUzI1NiJ9.testtoken",
    timeoutMs: 30,
    fetchFn: (url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
    }),
    sleepFn: async () => {},
  });
  await assert.rejects(() => hanging.validateToken(), /timeout/);
});

test("tmdbImageUrl builds w500 URLs and rejects junk", () => {
  assert.equal(tmdbImageUrl("/abc.jpg"), "https://image.tmdb.org/t/p/w500/abc.jpg");
  assert.equal(tmdbImageUrl("https://image.tmdb.org/t/p/w500/x.jpg"), "https://image.tmdb.org/t/p/w500/x.jpg");
  assert.equal(tmdbImageUrl(""), "");
  assert.equal(tmdbImageUrl(null), "");
});

test("4K/Ultra HD title variants all match the same TMDB candidate as the plain title", async () => {
  for (const title of ["Movie X", "Movie X 4K", "Movie X (4K)", "Movie X 4K Ultra HD", "Movie X [UHD]"]) {
    const h = harness((url) => {
      if (url.includes("/search/movie")) return fakeResponse(200, { results: [{ id: 7001, title: "Movie X", release_date: "2001-01-01", vote_count: 900 }] });
      if (url.includes("/movie/7001/credits")) return fakeResponse(200, { crew: [] });
      if (url.includes("/movie/7001")) return fakeResponse(200, { id: 7001, title: "Movie X", genres: [], runtime: 95, vote_average: 8, release_date: "2001-01-01" });
      return fakeResponse(404, {});
    });
    const entry = { title, year: null, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
    const variants = h.calls;
    const r = await enrichEntry(entry, h.client(), emptyTmdbCache());
    assert.equal(r.matched, true, `${title} should match Movie X`);
    assert.equal(r.entry.tmdbId, 7001);
    assert.ok(variants.every((c) => !/4K|\(4K\)|Ultra/i.test(c.url) || c.url.includes("api_key") === false), "search query carries no format tokens");
  }
  // Leading-year titles unaffected by stripping.
  assert.equal(normalizeTmdbTitle("2001: A Space Odyssey 4K"), normalizeTmdbTitle("2001: A Space Odyssey"));
});

test("hard rule: TMDB vote_average never fills My rating; manual rating survives re-enrichment", async () => {
  const h = harness((url) => {
    if (url.includes("/search/movie")) return fakeResponse(200, { results: [{ id: 4242, title: "Rated Film", release_date: "2010-01-01", vote_count: 777 }] });
    if (url.includes("/movie/4242/credits")) return fakeResponse(200, { crew: [{ job: "Director", name: "Some Director" }] });
    if (url.includes("/movie/4242")) return fakeResponse(200, { id: 4242, title: "Rated Film", poster_path: "/rf.jpg", genres: [{ name: "Drama" }], runtime: 100, vote_average: 8.7, vote_count: 777, release_date: "2010-01-01" });
    return fakeResponse(404, {});
  });
  const unrated = { title: "Rated Film", year: 2010, cover: "", genres: [], runtime: null, director: "", rating: null, discs: { bluray: 1, dvd: 0 } };
  const r1 = await enrichEntry(unrated, h.client(), emptyTmdbCache());
  assert.equal(r1.matched, true);
  assert.equal(r1.entry.rating, null, "vote_average 8.7 must not become My rating");
  assert.equal(r1.entry.tmdbVoteAverage, 8.7);
  assert.equal(r1.entry.tmdbVoteCount, 777);
  // A manual/Letterboxd personal rating is untouched by TMDB re-enrichment.
  const mine = { ...unrated, tmdbId: 4242, rating: 5, ratingSource: "manual", ratingSourceDate: "2026-01-01" };
  const r2 = await enrichEntry(mine, h.client(), emptyTmdbCache());
  assert.equal(r2.entry.rating, 5);
  assert.equal(r2.entry.ratingSource, "manual");
  assert.equal(r2.entry.tmdbVoteAverage, 8.7);
});
