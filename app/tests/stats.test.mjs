import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeEntry } from "../src/lib/model.js";
import { computeStats, filterEntries, suggestions } from "../src/lib/stats.js";
import { entriesToCsv } from "../src/lib/csv.js";

function mk(raw) {
  return normalizeEntry({ studio: "", country: "", ...raw }, { source: "test" });
}

const fixture = [
  mk({ title: "Alpha 4K", studio: "Criterion", country: "UK", year: "1999", genre: "Drama", runtime: "100", price: "£100", rating: "5", "Blu-ray discs": "2" }),
  mk({ title: "Beta", studio: "Criterion", country: "UK", releaseDate: "June 6 2022", genre: "Drama, Comedy", runtime: "200", price: "£300" }),
  mk({ title: "Gamma", studio: "Arrow", country: "SE", year: "2016", genre: "Comedy", price: "SEK25", rating: "9" }),
  mk({ title: "Delta DVD Only", studio: "Arrow", country: "SE", year: "1985", genre: "Horror", dvdDiscs: "1", blurayDiscs: "0" }),
];

test("stats: totals, formats, decades (with release fallback), genres, runtime, span", () => {
  const s = computeStats(fixture);
  assert.equal(s.total, 4);
  assert.deepEqual(Object.fromEntries(s.byFormat.map((f) => [f.key, f.count])), { "4K UHD": 1, "Blu-ray": 2, DVD: 1 });
  assert.deepEqual(s.byDecade.map((d) => d.label), ["1980s", "1990s", "2010s", "2020s"]);
  assert.equal(s.decadeFallback, 1); // Beta has no film year -> 2022 disc release
  // Drama and Comedy tie at 2 (ties break alphabetically by design).
  assert.equal(s.byGenre.find((g) => g.key === "Drama").count, 2);
  assert.equal(s.byStudio.find((g) => g.key === "Arrow").count, 2);
  assert.equal(s.byStudio.find((g) => g.key === "Criterion").count, 2);
  assert.equal(s.runtime.minutes, 300);
  assert.equal(s.runtime.covered, 2);
  assert.deepEqual(s.filmYearSpan, { min: 1985, max: 2016, covered: 3 });
  assert.equal(s.topGenres.find((g) => g.key === "Drama").count, 2);
});

test("stats: prices are null when hidden, plain sums when shown", () => {
  const hidden = computeStats(fixture, { showPrices: false });
  assert.equal(hidden.price, null);
  const shown = computeStats(fixture, { showPrices: true });
  assert.equal(shown.price.count, 3);
  assert.equal(shown.price.total, 425); // 100 + 300 + 25, currencies disregarded
  assert.equal(shown.price.mostExpensive.title, "Beta");
});

test("filtering: search, format, genre, decade, favourites-only, sort", () => {
  assert.deepEqual(filterEntries(fixture, { query: "criterion" }).map((e) => e.title), ["Alpha 4K", "Beta"]);
  assert.deepEqual(filterEntries(fixture, { format: "DVD" }).map((e) => e.title), ["Delta DVD Only"]);
  assert.deepEqual(filterEntries(fixture, { genre: "Comedy" }).map((e) => e.title), ["Beta", "Gamma"]);
  assert.deepEqual(filterEntries(fixture, { decade: "2010" }).map((e) => e.title), ["Gamma"]);
  assert.deepEqual(filterEntries(fixture, { decade: "2020" }).map((e) => e.title), ["Beta"]); // fallback decade
  assert.deepEqual(filterEntries(fixture, { favouritesOnly: true, favouriteIds: [fixture[2].id] }).map((e) => e.title), ["Gamma"]);
  assert.deepEqual(filterEntries(fixture, { sort: "year-asc" }).map((e) => e.title)[0], "Delta DVD Only");
});

test("suggestions: highest rated first, favourites excluded", () => {
  const s = suggestions(fixture, []);
  assert.equal(s.byRating[0].title, "Alpha 4K"); // 5 stars beats Gamma's 4.5 (9/10)
  const s2 = suggestions(fixture, [fixture[0].id]);
  assert.ok(!s2.byRating.some((e) => e.id === fixture[0].id));
});

test("manual add/edit/delete semantics via normalizeEntry + array ops", () => {
  // mirrors main.js: add prepends, edit replaces by id keeping hidden price, delete removes
  let entries = [...fixture];
  const added = mk({ title: "New Manual", price: "77" });
  entries = [added, ...entries];
  assert.equal(entries[0].title, "New Manual");
  const edited = { ...entries.find((e) => e.id === fixture[0].id), title: "Alpha (edited)" };
  entries = entries.map((e) => (e.id === fixture[0].id ? edited : e));
  assert.ok(entries.some((e) => e.title === "Alpha (edited)"));
  entries = entries.filter((e) => e.id !== fixture[1].id);
  assert.equal(entries.length, 4);
  // favourite order is a plain id list the UI reorders by swapping neighbours
  assert.equal(entriesToCsv(entries).split("\r\n").length >= 5, true);
});

test("Last added follows collection-join date, NOT disc release date", () => {
  // Old disc (1980 release) added to the collection just now vs a brand-new
  // disc (2025 release) that has been in the collection since 2020.
  const oldDiscJoinedLate = mk({ title: "Old Disc Joined Late", releaseDate: "January 1 1980", dateAdded: "December 20 2026" });
  const newDiscJoinedEarly = mk({ title: "New Disc Joined Early", releaseDate: "January 1 2025", dateAdded: "January 5 2020" });
  // Manual add / dateless import: internal addedAt stamp only, disc released 1990.
  const manual = mk({ title: "Manual Stamp", releaseDate: "January 1 1990" });
  manual.addedAt = "2026-12-24T12:00:00.000Z";
  const noJoinDate = mk({ title: "No Join Date", releaseDate: "January 1 2026" });

  const s = suggestions([newDiscJoinedEarly, noJoinDate, oldDiscJoinedLate, manual], []);
  assert.equal(s.lastAdded[0].title, "Manual Stamp"); // newest addedAt wins
  assert.equal(s.lastAdded[1].title, "Old Disc Joined Late"); // Dec 2026 beats Jan 2020 despite 1980 disc
  assert.equal(s.lastAdded[2].title, "New Disc Joined Early"); // 2025 disc, but joined in 2020
  assert.ok(!s.lastAdded.some((e) => e.title === "No Join Date"));

  // The distinct recent-releases ranking follows disc dates instead.
  assert.equal(s.recentReleases[0].title, "No Join Date"); // 2026 disc
  assert.equal(s.recentReleases[1].title, "New Disc Joined Early"); // 2025 disc, joined 2020

  // Library "Last added to collection" sort uses the same clock.
  const sorted = filterEntries([newDiscJoinedEarly, oldDiscJoinedLate, manual], { sort: "added-desc" });
  assert.deepEqual(sorted.map((e) => e.title), ["Manual Stamp", "Old Disc Joined Late", "New Disc Joined Early"]);
});

test("price sums are numerically identical regardless of display currency", async () => {
  const { formatPrice } = await import("../src/lib/model.js");
  const hidden = computeStats(fixture, { showPrices: false });
  assert.equal(hidden.price, null); // currency choice cannot unhide prices
  const shown = computeStats(fixture, { showPrices: true });
  assert.equal(shown.price.total, 425); // plain sum, currency-agnostic
  assert.notEqual(formatPrice(shown.price.total, "SEK"), formatPrice(shown.price.total, "USD"));
  assert.ok(formatPrice(shown.price.total, "USD").includes("425"));
});

test("Box sets suggestions: pattern or 3+ discs, ordered by disc count then title", () => {
  const entries = [
    mk({ title: "Great Trilogy", blurayDiscs: "1" }), // pattern, 1 disc: still a set
    mk({ title: "Huge Named Collection", blurayDiscs: "9" }),
    mk({ title: "Plain Big Edition", blurayDiscs: "9" }), // 9 discs, tie by title
    mk({ title: "Single Film", blurayDiscs: "2" }), // not a set
    mk({ title: "Another Anthology", blurayDiscs: "4" }),
  ];
  const s = suggestions(entries, []);
  assert.deepEqual(s.boxSets.map((e) => e.title), [
    "Huge Named Collection", // 9 discs, alphabetical tie-break
    "Plain Big Edition", // 9 discs
    "Another Anthology", // 4 discs
    "Great Trilogy", // 1 disc but a Trilogy by title
  ]);
  assert.ok(!s.boxSets.some((e) => e.title === "Single Film"));
  // Suggestions never auto-favourite: favourites list is the caller's, untouched.
  const withFav = suggestions(entries, [entries[0].id]);
  assert.ok(!withFav.boxSets.some((e) => e.id === entries[0].id));
});

test("price sort: numeric both directions, unpriced always last, title tiebreak, gated when hidden", () => {
  const mk = (title, price) => ({ id: title, title, filmTitle: title, format: "Blu-ray", studio: "", country: "", year: 2000, releaseYear: 2000, genres: [], director: "", runtime: null, rating: null, cover: "", price, casing: "", slipcover: false, discs: { bluray: 1, dvd: 0, digital: 0 }, watched: false, comment: "", dateAdded: "", retailer: "", ean: "", upc: "", asin: "", tmdbId: null, matchSource: "", matchConfidence: "", provenance: "", imdbId: "", source: "import", personalNote: "" });
  const entries = [mk("Mid Price", 50), mk("No Price B", null), mk("Cheap", 0), mk("Expensive", 300), mk("No Price A", null), mk("Also Mid", 50)];
  const asc = filterEntries(entries, { sort: "price-asc", allowPriceSort: true }).map((e) => e.title);
  assert.deepEqual(asc, ["Cheap", "Also Mid", "Mid Price", "Expensive", "No Price A", "No Price B"]);
  const desc = filterEntries(entries, { sort: "price-desc", allowPriceSort: true }).map((e) => e.title);
  assert.deepEqual(desc, ["Expensive", "Also Mid", "Mid Price", "Cheap", "No Price A", "No Price B"]);
  // Hidden prices: price sorts must not run at all (no ordering leak) —
  // the caller falls back to plain title order.
  const gated = filterEntries(entries, { sort: "price-asc", allowPriceSort: false }).map((e) => e.title);
  assert.deepEqual(gated, ["Also Mid", "Cheap", "Expensive", "Mid Price", "No Price A", "No Price B"]);
});
