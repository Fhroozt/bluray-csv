import { test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { normalizeEntry } from "../src/lib/model.js";
import { computeLetterboxdRatingByEntry, computeLetterboxdStats, computeUnifiedLetterboxdStats, detectLbDataset, matchWatches, parseLetterboxdText, parseLetterboxdZip, resolveProfileFavourites } from "../src/lib/letterboxd.js";
import { buildShareSnapshot } from "../src/lib/share.js";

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

/* Synthetic fixtures mirroring the REAL Letterboxd export headers
 * (boxd.it short links, per-file columns) — no real user data. */
const WATCHED = `Date,Name,Year,Letterboxd URI
2020-05-17,Arrival,2016,https://boxd.it/aaa1
2020-05-17,Fight Club,1999,https://boxd.it/bbb2
2020-05-17,Ghostwatch,1992,https://boxd.it/ccc3
`;
const WATCHLIST = `Date,Name,Year,Letterboxd URI
2020-05-17,Amelie,2001,https://boxd.it/ddd4
2020-05-17,Not Owned Film,2030,https://boxd.it/eee5
`;
const RATINGS = `Date,Name,Year,Letterboxd URI,Rating
2025-06-01,Arrival,2016,https://boxd.it/aaa1,4.5
2024-01-01,Fight Club,1999,https://boxd.it/bbb2,3
`;
const DIARY_REAL = `Date,Name,Year,Letterboxd URI,Rating,Rewatch,Tags,Watched Date
2024-03-02,Arrival,2016,https://boxd.it/zzz9,2,,,2024-03-01
2024-04-04,Amelie,2001,https://boxd.it/yyy8,4,,,2024-04-03
`;
const REVIEWS = `Date,Name,Year,Letterboxd URI,Rating,Rewatch,Review,Tags,Watched Date
2024-05-05,Arrival,2016,https://boxd.it/aaa1,5,,a synthetic review text,,2024-05-04
2024-06-06,Ghostwatch,1992,https://boxd.it/ccc3,2,,another synthetic review,,2024-06-05
`;
const PROFILE = `Date Joined,Username,Given Name,Family Name,Email Address,Location,Website,Bio,Pronoun,Favorite Films
2020-05-17,synthetic-user,Synthetic,User,synthetic@example.com,Sweden,,synthetic bio,,"https://boxd.it/bbb2, https://boxd.it/aaa1, https://boxd.it/nope9"
`;

test("detection: headers win over a misleading filename; filename breaks watched/watchlist + diary/reviews ties", () => {
  assert.equal(detectLbDataset(["Date", "Name", "Year", "Letterboxd URI", "Rating"], "diary.csv"), "ratings");
  assert.equal(detectLbDataset(["Date", "Name", "Year", "Letterboxd URI"], "watchlist.csv"), "watchlist");
  assert.equal(detectLbDataset(["Date", "Name", "Year", "Letterboxd URI"], "watched.csv"), "watched");
  assert.equal(detectLbDataset(["Date", "Name", "Year", "Letterboxd URI"], "export.csv"), "watched");
  assert.equal(detectLbDataset(["Date", "Name", "Year", "Letterboxd URI", "Rating", "Rewatch", "Review", "Tags", "Watched Date"], "reviews.csv"), "reviews");
  assert.equal(detectLbDataset(["Date", "Name", "Year", "Letterboxd URI", "Rating", "Rewatch", "Review", "Tags", "Watched Date"], "diary.csv"), "diary");
  assert.equal(detectLbDataset(["Date Joined", "Username", "Favorite Films"], "whatever.csv"), "profile");
});

test("each real file shape parses into its dataset", () => {
  assert.equal(parseLetterboxdText(WATCHED, { fileName: "watched.csv" }).dataset, "watched");
  assert.equal(parseLetterboxdText(WATCHLIST, { fileName: "watchlist.csv" }).dataset, "watchlist");
  const ratings = parseLetterboxdText(RATINGS, { fileName: "ratings.csv" });
  assert.equal(ratings.dataset, "ratings");
  assert.equal(ratings.records[0].rating, 4.5);
  assert.equal(parseLetterboxdText(DIARY_REAL, { fileName: "diary.csv" }).dataset, "diary");
  const reviews = parseLetterboxdText(REVIEWS, { fileName: "reviews.csv" });
  assert.equal(reviews.dataset, "reviews");
  assert.equal(reviews.records[0].review, "a synthetic review text");
  assert.equal(parseLetterboxdText(WATCHED, { fileName: "watched.csv" }).records.length, 3);
});

test("profile.csv: only Favorite Films links are extracted — no personal fields survive parsing", () => {
  const parsed = parseLetterboxdText(PROFILE, { fileName: "profile.csv" });
  assert.equal(parsed.dataset, "profile");
  assert.deepEqual(parsed.favourites.map((f) => f.uri), ["https://boxd.it/bbb2", "https://boxd.it/aaa1", "https://boxd.it/nope9"]);
  assert.ok(parsed.favourites.every((f) => f.title === null), "boxd.it links carry no title");
  const blob = JSON.stringify(parsed);
  assert.ok(!blob.includes("synthetic-user") && !blob.includes("synthetic@example.com") && !blob.includes("synthetic bio"), "username/email/bio never retained");
});

test("profile favourites resolve via shared URIs in watched.csv and match in PROFILE order", () => {
  const watched = parseLetterboxdText(WATCHED, { fileName: "watched.csv" }).records;
  const favourites = parseLetterboxdText(PROFILE, { fileName: "profile.csv" }).favourites;
  const resolved = resolveProfileFavourites(favourites, { watched });
  assert.equal(resolved[0].title, "Fight Club");
  assert.equal(resolved[2].resolved, false);
  const u = computeUnifiedLetterboxdStats({ watched, favourites }, collection);
  // Profile order is Fight Club first, then Arrival — matched ids keep that order.
  // (Fight Club matches the Blu-ray edition: format rank prefers Blu-ray over 4K.)
  assert.deepEqual(u.favouritesMatchedIds, [collection[2].id, collection[0].id]);
  assert.equal(u.favouritesNotOwned.length, 1);
  assert.equal(u.favouritesNotOwned[0].resolved, false);
});

test("watched-only titles count as watched-once (union with diary)", () => {
  const watched = parseLetterboxdText(WATCHED, { fileName: "watched.csv" }).records;
  const only = computeUnifiedLetterboxdStats({ watched }, collection);
  assert.equal(only.uniqueOwnedWatched, 2); // Arrival + Fight Club (Ghostwatch unowned)
  assert.equal(only.ownedWatches, 2);
  const diary = parseLetterboxdText(DIARY_REAL, { fileName: "diary.csv" }).records;
  const uni = computeUnifiedLetterboxdStats({ diary, watched }, collection);
  assert.equal(uni.uniqueOwnedWatched, 3); // + Amelie from diary; Fight Club only in watched
  assert.equal(uni.ownedWatches, 3); // 2 diary watches + 1 watched-only
  assert.ok(uni.watchedOnlyIds.includes(collection[2].id)); // Fight Club Blu-ray (preferred edition)
});

test("watchlist splits owned/not-owned and flips automatically when the title is bought", () => {
  const watchlist = parseLetterboxdText(WATCHLIST, { fileName: "watchlist.csv" }).records;
  const before = computeUnifiedLetterboxdStats({ watchlist }, collection);
  assert.equal(before.watchlistOwned.length, 1);
  assert.equal(before.watchlistNotOwned[0].title, "Not Owned Film");
  const bought = [...collection, mk({ title: "Not Owned Film", year: "2030", ean: "999" })];
  const after = computeUnifiedLetterboxdStats({ watchlist }, bought);
  assert.equal(after.watchlistOwned.length, 2);
  assert.equal(after.watchlistNotOwned.length, 0);
});

test("ratings attach latest-wins (tie → ratings.csv) without clobbering the collection rating", () => {
  const diary = parseLetterboxdText(DIARY_REAL, { fileName: "diary.csv" }).records; // Arrival ★2 in 2024
  const ratings = parseLetterboxdText(RATINGS, { fileName: "ratings.csv" }).records; // Arrival ★4.5 in 2025
  const entry = { ...collection[0], rating: 1.5 };
  const u = computeUnifiedLetterboxdStats({ diary, ratings }, [entry, ...collection.slice(1)]);
  const attached = u.ratingsByEntry.get(entry.id);
  assert.equal(attached.rating, 4.5);
  assert.equal(attached.source, "ratings");
  assert.equal(entry.rating, 1.5, "collection's own Rating field untouched");
  const tieDiary = [{ title: "Arrival", year: 2016, uri: "", slug: null, rating: 2, date: "2025-06-01", dateMs: Date.parse("2025-06-01"), tmdbId: null }];
  const tie = computeUnifiedLetterboxdStats({ diary: tieDiary, ratings }, collection);
  assert.equal(tie.ratingsByEntry.get(collection[0].id).rating, 4.5);
  assert.equal(tie.ratingsByEntry.get(collection[0].id).source, "ratings");
});

test("reviews aggregate per owned title (count + latest), unmatched excluded", () => {
  const reviews = parseLetterboxdText(REVIEWS, { fileName: "reviews.csv" }).records;
  const u = computeUnifiedLetterboxdStats({ reviews }, collection);
  assert.equal(u.reviewsUniqueOwned, 1); // only Arrival owned
  assert.equal(u.reviewsMatchedRows, 1);
  const rev = u.reviewsByEntry.get(collection[0].id);
  assert.equal(rev.count, 1);
  assert.equal(rev.latestDate, "2024-05-05");
});

test("zip with several CSVs imports every present dataset", async () => {
  const zip = new JSZip();
  zip.file("diary.csv", DIARY_REAL);
  zip.file("watched.csv", WATCHED);
  zip.file("watchlist.csv", WATCHLIST);
  zip.file("ratings.csv", RATINGS);
  zip.file("reviews.csv", REVIEWS);
  zip.file("profile.csv", PROFILE);
  const parsed = await parseLetterboxdZip(await zip.generateAsync({ type: "arraybuffer" }));
  assert.deepEqual(Object.keys(parsed.datasets).sort(), ["diary", "profile", "ratings", "reviews", "watched", "watchlist"]);
  assert.equal(parsed.datasets.watched.records.length, 3);
  assert.equal(parsed.datasets.profile.favourites.length, 3);
  assert.equal(parsed.records.length, 2); // historic primary = diary
});

test("share snapshot carries Letterboxd aggregates only — no review text, no username, no raw records", () => {
  const datasets = {
    watched: parseLetterboxdText(WATCHED, { fileName: "watched.csv" }).records,
    ratings: parseLetterboxdText(RATINGS, { fileName: "ratings.csv" }).records,
    reviews: parseLetterboxdText(REVIEWS, { fileName: "reviews.csv" }).records,
    favourites: parseLetterboxdText(PROFILE, { fileName: "profile.csv" }).favourites,
    watchlist: parseLetterboxdText(WATCHLIST, { fileName: "watchlist.csv" }).records,
  };
  const unified = computeUnifiedLetterboxdStats(datasets, collection);
  const snap = buildShareSnapshot(
    { entries: collection, favouriteIds: [], categories: [], categoryMembers: {}, homeSections: {}, statVis: {}, profile: { name: "Synthetic", tagline: "" }, currency: "SEK", showPrices: false, letterboxdStats: unified },
    { includeLetterboxd: true },
  );
  const blob = JSON.stringify(snap);
  assert.ok(!blob.includes("synthetic review text") && !blob.includes("another synthetic review"), "review text never shared");
  assert.ok(!blob.includes("synthetic-user"), "username never shared");
  assert.ok(snap.letterboxdSummary, "aggregates present when toggled on");
  assert.equal(snap.letterboxdSummary.favouritesMatchedCount, 2);
  assert.equal(snap.letterboxdSummary.watchlistNotOwnedCount, 1);
  assert.equal(snap.letterboxdSummary.reviewsUniqueOwned, 1);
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

test("My rating precedence: latest diary rating wins, then ratings.csv, then reviews.csv; blanks never clear", () => {
  const diary = parseLetterboxdText(`Date,Name,Year,Letterboxd URI,Rating,Rewatch,Tags,Watched Date
2024-01-01,Arrival,2016,https://boxd.it/a1,4,,,2024-01-01
2025-06-01,Arrival,2016,https://boxd.it/a1,5,,,2025-06-01
2025-07-01,Arrival,2016,https://boxd.it/a1,,,,2025-07-01
2024-02-01,Ghostwatch,1992,https://boxd.it/g1,,,,2024-02-01
`).records;
  const ratings = parseLetterboxdText(`Date,Name,Year,Letterboxd URI,Rating
2026-01-01,Arrival,2016,https://boxd.it/a1,1
2026-01-01,Amelie,2001,https://boxd.it/b1,3.5
2026-01-01,Ghostwatch,1992,https://boxd.it/g1,4.5
`).records;
  const reviews = parseLetterboxdText(`Date,Name,Year,Letterboxd URI,Rating,Rewatch,Review,Tags,Watched Date
2026-02-01,Amelie,2001,https://boxd.it/b1,2,,text,,2026-02-01
2026-02-01,Fight Club,1999,https://boxd.it/c1,4.5,,text,,2026-02-01
`).records;
  const byEntry = computeLetterboxdRatingByEntry({ diary, ratings, reviews }, collection);
  const arrival = collection.find((e) => e.title === "Arrival 4K");
  const amelie = collection.find((e) => e.title === "Amelie");
  const fight = collection.find((e) => e.title === "Fight Club");
  // Diary latest RATED entry (2025-06-01, 5) wins over the newer blank
  // diary row and over the newer ratings.csv row (1).
  assert.deepEqual({ rating: byEntry.get(arrival.id).rating, source: byEntry.get(arrival.id).source }, { rating: 5, source: "diary" });
  // No diary rating for Amelie → ratings.csv wins over reviews.csv.
  assert.deepEqual({ rating: byEntry.get(amelie.id).rating, source: byEntry.get(amelie.id).source }, { rating: 3.5, source: "ratings" });
  // Reviews-only title falls through to reviews.csv.
  assert.deepEqual({ rating: byEntry.get(fight.id).rating, source: byEntry.get(fight.id).source }, { rating: 4.5, source: "reviews" });
  // Ghostwatch is not in the collection: unmatched ratings are ignored.
  assert.equal(byEntry.size, 3);
});
