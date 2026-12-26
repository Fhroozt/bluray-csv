// Hard rule: Letterboxd is a logging platform — it must never overwrite
// collection data. Its only allowed entry writes (in main.js, not here)
// are myRating/ratingSource(+date) on matched titles and Favourites
// membership via profile.csv. Everything in the pure library must treat
// entries as read-only match signals: proven here by deep-freezing the
// entries (any mutation would throw in ESM strict mode) and diffing.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeLetterboxdRatingByEntry,
  computeUnifiedLetterboxdStats,
  matchWatches,
  parseLetterboxdText,
  resolveProfileFavourites,
} from "../src/lib/letterboxd.js";
import { emptyEntry } from "../src/lib/model.js";

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

const baseEntries = () => [
  { ...emptyEntry(), id: "e1", title: "Arrival", filmTitle: "Arrival", year: 2016, studio: "Paramount", format: "Blu-ray", runtime: 116, director: "Denis Villeneuve", genres: ["Drama"], cover: "https://img.example/arrival.jpg", price: 42, personalNote: "owner note", comment: "owner comment", tmdbId: 329865, matchSource: "tmdb-find-imdb", matchConfidence: "high", dateAdded: "2024-01-01", addedAt: "2024-01-01T00:00:00.000Z", rating: null, ratingSource: "", ean: "EAN1" },
  { ...emptyEntry(), id: "e2", title: "Whiplash 4K", filmTitle: "Whiplash", year: 2014, studio: "Sony", format: "4K UHD", runtime: 107, director: "Damien Chazelle", tmdbId: null, matchSource: "guessed-title-only", matchConfidence: "guessed", price: null },
];

// Conflicting variants on purpose: year off by 2, title suffix/case drift,
// formats implied differently, review text, watchlist-only title.
const diary = parseLetterboxdText(`Date,Name,Year,Letterboxd URI,Rating,Rewatch,Tags,Review
2024-03-01,ARRIVAL,2018,https://letterboxd.com/film/arrival/,4.5,,,"Diary review text that must stay in the Letterboxd store"
2024-03-02,Whiplash 4K,2014,https://letterboxd.com/film/whiplash/,,,`).records;
const ratings = parseLetterboxdText(`Date,Name,Year,Letterboxd URI,Rating
2024-01-15,Arrival,2016,https://boxd.it/arr1,3.5
2023-01-15,WHIPLASH,2014,https://boxd.it/whi1,5`).records;
const reviews = parseLetterboxdText(`Date,Name,Year,Letterboxd URI,Rating,Review
2024-02-01,Arrival,2016,https://boxd.it/arr2,2,Another review text`).records;
const watched = parseLetterboxdText(`Date,Name,Year,Letterboxd URI
2020-01-01,Arrival,2016,https://boxd.it/arr1
2020-01-02,Not Owned Film,1999,https://boxd.it/no1`).records;
const watchlist = parseLetterboxdText(`Date,Name,Year,Letterboxd URI
2020-01-03,Whiplash,2014,https://boxd.it/whi1
2020-01-04,Not Owned Film,1999,https://boxd.it/no1`).records;
const datasets = { diary, watched, watchlist, ratings, reviews, favourites: [{ uri: "https://boxd.it/arr1", slug: null, title: null, year: null }] };

test("library match/rating/stats functions never mutate frozen entries (conflicting variants)", () => {
  const entries = deepFreeze(baseEntries());
  const snapshot = JSON.stringify(entries);
  const frozenDatasets = deepFreeze(structuredClone(datasets));

  const matches = matchWatches(diary, entries);
  const ratingsByEntry = computeLetterboxdRatingByEntry(frozenDatasets, entries);
  const unified = computeUnifiedLetterboxdStats(frozenDatasets, entries);
  const resolved = resolveProfileFavourites(frozenDatasets.favourites, frozenDatasets);

  assert.equal(JSON.stringify(entries), snapshot, "entries byte-identical after every LB computation");
  // Matching still works on signals (case/year drift tolerated), and the
  // rating map is the ONLY output that may later become myRating.
  assert.ok(matches.some((m) => m.entryId === "e1"));
  assert.equal(ratingsByEntry.get("e1").rating, 4.5, "latest diary rating wins (4.5 over ratings 3.5 / reviews 2)");
  assert.equal(ratingsByEntry.get("e2").rating, 5);
  assert.deepEqual([...unified.favouritesMatchedIds], ["e1"]);
  assert.ok(resolved.every((r) => r.resolved), "profile link resolves via identical URI");
});

test("review text lives only in the Letterboxd store records, never copied to entries", () => {
  const entries = deepFreeze(baseEntries());
  const snapshot = JSON.stringify(entries);
  computeUnifiedLetterboxdStats(deepFreeze(structuredClone(datasets)), entries);
  assert.equal(JSON.stringify(entries), snapshot);
  const allText = JSON.stringify(entries);
  assert.ok(!allText.includes("Diary review text") && !allText.includes("Another review text"));
  assert.ok(datasets.diary[0].review.includes("Diary review text"), "text preserved in lb store record");
});

test("unmatched/conflicting LB variants land in gap lists only", () => {
  const entries = deepFreeze(baseEntries());
  const unified = computeUnifiedLetterboxdStats(deepFreeze(structuredClone(datasets)), entries);
  assert.ok(Array.isArray(unified.watchedOnlyIds));
  const notOwnedTitles = (unified.watchlistNotOwned || []).map((r) => r.title || r.name || "");
  assert.ok(notOwnedTitles.some((t) => /Not Owned/.test(t)), "not-owned watchlist variant listed, not merged into collection");
  assert.equal(entries.length, 2, "no entries created by Letterboxd data");
});
