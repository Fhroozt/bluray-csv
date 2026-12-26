import { test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { normalizeEntry } from "../src/lib/model.js";
import { computeLetterboxdStats, matchWatches, parseLetterboxdText, parseLetterboxdZip } from "../src/lib/letterboxd.js";

const DIARY = `Date,Name,Year,Letterboxd URI,Rating,Rewatch,Tags,Review
2024-03-02,Arrival,2016,https://letterboxd.com/film/arrival/,4.5,,"sci-fi, rewatches","Loved it, again"
2025-01-15,Arrival,2016,https://letterboxd.com/film/arrival/,5,Yes,,
2023-06-01,Amelie,2001,https://letterboxd.com/film/amelie/,4,No,,
2024-09-09,Ghostwatch,1992,https://letterboxd.com/film/ghostwatch/,3.5,,
2025-05-05,Ghostwatch,1992,https://letterboxd.com/film/ghostwatch/,4,Yes,,
2026-02-02,Ghostwatch,1992,https://letterboxd.com/film/ghostwatch/,4,Yes,,
2024-04-04,Some New Film,2024,https://letterboxd.com/film/some-new-film/,2.5,,
`;

function mk(raw) {
  return normalizeEntry({ studio: "", country: "", ...raw }, { source: "test" });
}
const collection = [
  mk({ title: "Arrival 4K", year: "2016", ean: "111" }),
  mk({ title: "Amelie", year: "2001", ean: "222" }),
  mk({ title: "Fight Club", year: "1999", ean: "333" }),
  mk({ title: "Fight Club 4K", year: "1999", ean: "444" }),
];

test("parses a Letterboxd diary.csv (quoted commas, rewatch, tags, URI slug)", () => {
  const { records, skipped, format } = parseLetterboxdText(DIARY);
  assert.equal(format, "diary");
  assert.equal(skipped, 0);
  assert.equal(records.length, 7);
  assert.equal(records[0].title, "Arrival");
  assert.equal(records[0].year, 2016);
  assert.equal(records[0].rating, 4.5);
  assert.equal(records[0].slug, "arrival");
  assert.deepEqual(records[0].tags, ["sci-fi", "rewatches"]);
  assert.equal(records[0].review, "Loved it, again");
  assert.equal(records[1].rewatch, true);
  assert.equal(records[2].rewatch, false);
});

test("parses ratings.csv shape without rewatch/tags", () => {
  const { records, format } = parseLetterboxdText(`Date,Name,Year,Letterboxd URI,Rating\n2024-01-01,Fight Club,1999,https://letterboxd.com/film/fight-club/,4.5\n`);
  assert.equal(records.length, 1);
  assert.equal(records[0].rewatch, false);
  assert.deepEqual(records[0].tags, []);
});

test("parses diary.csv inside a Letterboxd export zip", async () => {
  const zip = new JSZip();
  zip.file("diary.csv", DIARY);
  zip.file("watchlist.csv", "Date,Name,Year\n2020-01-01,Ignore Me,2020\n");
  const buffer = await zip.generateAsync({ type: "arraybuffer" });
  const parsed = await parseLetterboxdZip(buffer);
  assert.equal(parsed.zipEntry, "diary.csv");
  assert.equal(parsed.records.length, 7);
});

test("matching: title+year owned, remake year excluded, gaps unmatched", () => {
  const { records } = parseLetterboxdText(DIARY);
  const matches = matchWatches(records, collection);
  assert.equal(matches[0].confidence, "title+year");
  assert.equal(matches[0].entryId, collection[0].id); // Arrival 4K (filmTitle Arrival)
  assert.equal(matches[2].entryId, collection[1].id); // Amelie
  assert.ok(matches.slice(3).every((m) => m.entryId === null)); // Ghostwatch + Some New Film not owned
});

test("matching: TMDB id wins, slug fallback works, year conflict does not match", () => {
  const fc = collection[3]; // Fight Club 4K, tmdbId set manually below
  const withTmdb = collection.map((e) => (e.id === fc.id ? { ...e, tmdbId: 550 } : e));
  const recs = [
    { title: "Something Else Entirely", year: 1999, tmdbId: "550", slug: "something-else" },
    { title: "Unmatched Name", year: 1977, tmdbId: null, slug: "fight-club" },
    { title: "Fight Club", year: 2035, tmdbId: null, slug: "fight-club-2035" },
  ];
  const matches = matchWatches(recs, withTmdb);
  assert.equal(matches[0].confidence, "tmdb");
  assert.equal(matches[0].entryId, fc.id);
  assert.equal(matches[1].confidence, "slug");
  assert.equal(matches[2].entryId, null); // 2035 ≠ 1999 known year: not the owned film
});

test("stats: owned %, most-watched, average rating, gap ranking", () => {
  const { records } = parseLetterboxdText(DIARY);
  const matches = matchWatches(records, collection);
  const s = computeLetterboxdStats(records, matches, collection);
  assert.equal(s.totalWatches, 7);
  assert.equal(s.ownedWatches, 3);
  assert.equal(s.uniqueOwnedWatched, 2);
  assert.equal(s.pctCollectionWatched, 50); // 2 of 4 entries
  assert.equal(s.mostWatchedOwned[0].title, "Arrival 4K");
  assert.equal(s.mostWatchedOwned[0].watches, 2);
  assert.equal(s.mostWatchedOwned[0].rewatches, 1);
  assert.equal(s.avgRating, 3.93); // (4.5+5+4+3.5+4+4+2.5)/7 = 27.5/7
  assert.equal(s.dateSpan.min, "2023-06-01");
  assert.equal(s.dateSpan.max, "2026-02-02");
  assert.equal(s.lastWatchedOwned.title, "Arrival 4K");
  assert.equal(s.gaps[0].title, "Ghostwatch");
  assert.equal(s.gaps[0].watches, 3);
  assert.equal(s.gaps[0].rewatches, 2);
  assert.equal(s.gaps[0].lastWatched, "2026-02-02");
  assert.equal(s.gaps[1].title, "Some New Film");
});

test("empty/partial Letterboxd data yields honest zero stats", () => {
  const s = computeLetterboxdStats([], [], collection);
  assert.equal(s.hasData, false);
  assert.equal(s.totalWatches, 0);
  assert.equal(s.avgRating, null);
  assert.equal(s.dateSpan, null);
  assert.deepEqual(s.gaps, []);
  const partial = parseLetterboxdText(`Date,Name,Year,Letterboxd URI,Rating,Rewatch,Tags,Review\n`);
  assert.equal(partial.records.length, 0);
});
