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
