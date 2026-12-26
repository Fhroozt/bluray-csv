// Import upsert-merge field-preservation matrix + 1947 handling.
// Regression suite for the repeated-import data-loss bug: Replace/Add must
// never let blank/absent CSV columns erase TMDB enrichment, notes, join
// dates, or the ids favourites are keyed by.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dedupeKey, detectFormat, findExistingEntry, mergeImportedInto, normalizeEntry, parseYear, stripFormatSuffix } from "../src/lib/model.js";
import { parseCsvText } from "../src/lib/csv.js";
import { decadeOf, suggestions } from "../src/lib/stats.js";
import { computeUnifiedLetterboxdStats } from "../src/lib/letterboxd.js";

function enrichedPrev() {
  return {
    ...normalizeEntry({ title: "Old Film", studio: "Studio", ean: "111", releaseDate: "January 1, 1947", year: "1947" }, { source: "import" }),
    cover: "https://image.tmdb.org/t/p/w500/old.jpg",
    genres: ["Drama", "Noir"],
    year: 1947,
    runtime: 96,
    director: "Enriched Director",
    rating: 4.5,
    tmdbId: 424242,
    matchSource: "tmdb-movie-search",
    matchConfidence: "high",
    provenance: "tmdb",
    personalNote: "why I bought it",
    addedAt: "2020-01-01T00:00:00.000Z",
    price: 123,
  };
}
const row = (csv) => parseCsvText(csv, { source: "import" }).entries[0];

test("matrix (a): enrichment columns ABSENT in file -> everything preserved, id stable", () => {
  const prev = enrichedPrev();
  const item = row("Title,Studio\nOld Film,Studio\n");
  const m = mergeImportedInto(prev, item);
  assert.equal(m.id, prev.id);
  assert.equal(m.cover, prev.cover);
  assert.deepEqual(m.genres, prev.genres);
  assert.equal(m.year, 1947);
  assert.equal(m.runtime, 96);
  assert.equal(m.director, "Enriched Director");
  assert.equal(m.rating, 4.5);
  assert.equal(m.tmdbId, 424242);
  assert.equal(m.provenance, "tmdb");
  assert.equal(m.personalNote, "why I bought it");
  assert.equal(m.addedAt, prev.addedAt);
  assert.equal(m.price, 123);
});

test("matrix (b): enrichment columns present but BLANK -> everything preserved", () => {
  const prev = enrichedPrev();
  const item = row("Title,Studio,EAN,Year,Genre,Runtime,Director,Rating,Cover URL,My note\nOld Film,Studio,111,,,,,,,\n");
  const m = mergeImportedInto(prev, item);
  assert.equal(m.id, prev.id);
  assert.equal(m.cover, prev.cover);
  assert.deepEqual(m.genres, prev.genres);
  assert.equal(m.year, 1947);
  assert.equal(m.runtime, 96);
  assert.equal(m.director, "Enriched Director");
  assert.equal(m.rating, 4.5);
  assert.equal(m.personalNote, "why I bought it");
});

test("matrix (c): values PRESENT in file -> file wins for core fields, enrichment ids kept", () => {
  const prev = enrichedPrev();
  const item = row("Title,Studio,EAN,Year,Genre,Runtime,Director,Cover URL,My note,Price\nOld Film,Studio,111,1948,Comedy,88,File Director,https://example.invalid/new.jpg,file note,456\n");
  const m = mergeImportedInto(prev, item);
  assert.equal(m.id, prev.id, "identity stable -> favourites survive");
  assert.equal(m.runtime, 88);
  assert.equal(m.cover, "https://example.invalid/new.jpg");
  assert.deepEqual(m.genres, ["Comedy"]);
  assert.equal(m.year, 1948);
  assert.equal(m.director, "File Director");
  assert.equal(m.personalNote, "file note");
  assert.equal(m.price, 456);
  assert.equal(m.tmdbId, 424242, "existing tmdbId never clobbered by a sparse row");
  assert.equal(m.addedAt, prev.addedAt, "merge itself never touches the join stamp");
});

test("matrix: runtime specifically survives absent/blank/present and repeated merges (x3 stable)", () => {
  const prev = enrichedPrev();
  let cur = prev;
  for (let i = 0; i < 3; i++) {
    cur = mergeImportedInto(cur, row("Title,Studio,Runtime\nOld Film,Studio,\n"));
    assert.equal(cur.runtime, 96, `blank-runtime re-import #${i + 1}`);
    cur = mergeImportedInto(cur, row("Title,Studio\nOld Film,Studio\n"));
    assert.equal(cur.runtime, 96, `no-runtime-column re-import #${i + 1}`);
  }
  const withRuntime = mergeImportedInto(prev, row("Title,Studio,Runtime\nOld Film,Studio,88\n"));
  assert.equal(withRuntime.runtime, 88);
});

test("findExistingEntry tolerates export drift (EAN lost, date format, casing, 4K suffix)", () => {
  const prev = enrichedPrev();
  const drifted = row("Title,Studio,Release date\nold film 4K,studio,1947-01-01\n");
  assert.notEqual(dedupeKey(drifted), dedupeKey(prev), "exact key drifted (the old bug)");
  assert.notEqual(drifted.id, prev.id, "stable id drifted too (the old bug)");
  const found = findExistingEntry(drifted, [prev], new Set());
  assert.equal(found?.id, prev.id, "loose match still finds the same disc");
  // ...and merging keeps the OLD id, so favourites keyed by id survive.
  assert.equal(mergeImportedInto(prev, drifted).id, prev.id);
});

test("findExistingEntry: claimed entries are not double-claimed; remakes stay separate", () => {
  const prev = enrichedPrev();
  const a = row("Title,Studio,Release date\nOld Film,Studio,1947-01-01\n");
  const b = row("Title,Studio,Release date\nOld Film,Studio,1947-01-01\n");
  const claimed = new Set();
  const first = findExistingEntry(a, [prev], claimed);
  claimed.add(first.id);
  assert.equal(findExistingEntry(b, [prev], claimed), null);
  const remake = row("Title,Studio,Year\nOld Film,Other Studio,2020\n");
  assert.equal(findExistingEntry(remake, [prev], new Set()), null, "same title, different year+studio is a different film");
});

test("1947 end-to-end (parse): year, release year, decade bucket, oldest suggestion", () => {
  assert.equal(parseYear("1947"), 1947);
  assert.equal(parseYear("January 1, 1947"), 1947);
  assert.equal(parseYear("1947-01-01"), 1947);
  const e47 = normalizeEntry({ title: "Old Film", studio: "Studio", year: "1947", releaseDate: "January 1, 1947" }, { source: "import" });
  assert.equal(e47.year, 1947);
  assert.equal(e47.releaseYear, 1947);
  assert.equal(decadeOf(1947), 1940);
  const s = suggestions([e47, normalizeEntry({ title: "New Film", year: "2020" }, { source: "import" })], []);
  assert.equal(s.oldest[0].year, 1947);
});

test("Letterboxd rating survives a sparse re-import (year preserved -> live match intact)", () => {
  const prev = enrichedPrev();
  const merged = mergeImportedInto(prev, row("Title,Studio\nOld Film,Studio\n"));
  const ratings = [{ title: "Old Film", year: 1947, uri: "", slug: null, rating: 5, date: "2024-01-01", dateMs: Date.parse("2024-01-01"), tmdbId: null }];
  const u = computeUnifiedLetterboxdStats({ ratings }, [merged]);
  assert.equal(u.ratingsByEntry.get(merged.id)?.rating, 5);
});

test("My rating precedence on CSV re-import: letterboxd/manual ratings survive, csv rating only fills unset", () => {
  const base = normalizeEntry({ title: "Arrival", studio: "S", ean: "111", rating: "4" }, { source: "import" });
  const lbRated = { ...base, ratingSource: "letterboxd", ratingSourceDate: "2025-06-01" };
  const csvRated = normalizeEntry({ title: "Arrival", studio: "S", ean: "111", rating: "1" }, { source: "import" });
  const kept = mergeImportedInto(lbRated, csvRated);
  assert.equal(kept.rating, 4, "Letterboxd rating not clobbered by collection CSV");
  assert.equal(kept.ratingSource, "letterboxd");
  assert.equal(kept.ratingSourceDate, "2025-06-01");
  const manual = mergeImportedInto({ ...base, rating: 2.5, ratingSource: "manual", ratingSourceDate: "2025-01-01" }, csvRated);
  assert.equal(manual.rating, 2.5, "manual rating not clobbered by collection CSV");
  assert.equal(manual.ratingSource, "manual");
  const csvWins = mergeImportedInto({ ...base, ratingSource: "csv-import" }, csvRated);
  assert.equal(csvWins.rating, 1, "csv-import titles do take the new file rating");
  assert.equal(csvWins.ratingSource, "csv-import");
  const sparse = mergeImportedInto(lbRated, normalizeEntry({ title: "Arrival", studio: "S", ean: "111" }, { source: "import" }));
  assert.equal(sparse.rating, 4, "sparse re-import (no Rating column) preserves Letterboxd rating");
});

test("trailing format tokens stripped for matching only; editions stay separate collection rows", () => {
  // Film-level stripping (shared helper): trailing tokens, repeatedly.
  assert.equal(stripFormatSuffix("Movie X 4K"), "Movie X");
  assert.equal(stripFormatSuffix("Movie X (4K)"), "Movie X");
  assert.equal(stripFormatSuffix("Movie X [4K]"), "Movie X");
  assert.equal(stripFormatSuffix("Movie X 4K Ultra HD"), "Movie X");
  assert.equal(stripFormatSuffix("Movie X Ultra HD"), "Movie X");
  assert.equal(stripFormatSuffix("Movie X UHD"), "Movie X");
  assert.equal(stripFormatSuffix("Movie X Blu-ray"), "Movie X");
  assert.equal(stripFormatSuffix("Movie X (4K) UHD"), "Movie X");
  // Leading years and mid-title tokens are never mangled.
  assert.equal(stripFormatSuffix("2001: A Space Odyssey 4K"), "2001: A Space Odyssey");
  assert.equal(stripFormatSuffix("4K Movie X"), "4K Movie X");
  // Display title untouched on the collection record; filmTitle is stripped.
  const e = normalizeEntry({ title: "Movie X 4K Ultra HD", studio: "S", ean: "111" }, { source: "import" });
  assert.equal(e.title, "Movie X 4K Ultra HD");
  assert.equal(e.filmTitle, "Movie X");
  assert.equal(e.format, "4K UHD");
  assert.equal(detectFormat({ title: "Movie X (4K)" }), "4K UHD");
  // Dedupe boundary: Blu-ray vs 4K rows of the same film (different EANs)
  // remain TWO collection entries with distinct keys/ids.
  const rows = parseCsvText(`Title,Studio,EAN
Movie X,S,1111111111111
Movie X 4K,S,2222222222222
`, { source: "import" }).entries;
  assert.equal(rows.length, 2);
  assert.notEqual(dedupeKey(rows[0]), dedupeKey(rows[1]));
  assert.notEqual(rows[0].id, rows[1].id);
});
