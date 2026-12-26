// Share editions: privacy invariants + round-trip. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildShareSnapshot, isShareSnapshot, parseShareSnapshot } from "../src/lib/share.js";

const entry = {
  id: "d-1", title: "Arrival 4K", studio: "Paramount", cover: "https://image.tmdb.org/t/p/w500/x.jpg",
  price: 849, priceComment: "sale", retailer: "Discoteket", personalNote: "why I bought it", comment: "blu-ray comment",
  genres: ["Drama"], year: 2016, ean: "EAN1",
};

function state(over = {}) {
  return {
    entries: [entry],
    favouriteIds: ["d-1", "ghost-id"],
    categories: [{ id: "c1", name: "Saturday night" }],
    categoryMembers: { c1: ["id:EAN1"] },
    homeSections: { boxSets: false },
    statVis: { titles: false },
    profile: { name: "Fhroozt", tagline: "hi" },
    currency: "EUR",
    showPrices: false,
    tmdbToken: "SECRET-TOKEN-123",
    letterboxdStats: {
      hasData: true, totalWatches: 10, ownedWatches: 4, uniqueOwnedWatched: 3, collectionTotal: 1,
      pctCollectionWatched: 100, avgRating: 4.2, ratedCount: 5,
      dateSpan: { min: "2020-01-01", max: "2024-01-01" },
      lastWatchedOwned: { title: "Arrival 4K", date: "2024-05-05" },
      mostWatchedOwned: [{ title: "Arrival 4K", year: 2016, watches: 3, rewatches: 1 }],
    },
    lbRecords: [{ title: "Secret Unowned Film", date: "2024-01-01", rating: 5 }],
    ...over,
  };
}

test("default snapshot: versioned, prices stripped, token and raw Letterboxd absent", () => {
  const snap = buildShareSnapshot(state());
  assert.equal(snap.kind, "bluray-share");
  assert.equal(snap.version, 1);
  assert.equal(snap.entries[0].price, null);
  assert.equal(snap.entries[0].priceComment, "");
  assert.equal(snap.entries[0].retailer, "");
  assert.equal(snap.entries[0].personalNote, "why I bought it", "notes default ON");
  assert.equal(snap.letterboxdSummary, null, "Letterboxd default OFF");
  const text = JSON.stringify(snap);
  assert.ok(!text.includes("SECRET-TOKEN-123"), "token never in a share");
  assert.ok(!text.includes("Secret Unowned Film"), "raw watch log never in a share");
  assert.ok(!text.includes("849"), "no price amount anywhere");
  assert.deepEqual(snap.favouriteIds, ["d-1"], "favourite ids filtered to existing entries");
});

test("prices only included when toggled AND Show prices is on", () => {
  const locked = buildShareSnapshot(state(), { includePrices: true });
  assert.equal(locked.entries[0].price, null, "showPrices off => toggle cannot include prices");
  const allowed = buildShareSnapshot(state({ showPrices: true }), { includePrices: true });
  assert.equal(allowed.entries[0].price, 849);
  assert.equal(allowed.entries[0].retailer, "Discoteket");
});

test("notes toggle strips personal notes and comments", () => {
  const snap = buildShareSnapshot(state(), { includeNotes: false });
  assert.equal(snap.entries[0].personalNote, "");
  assert.equal(snap.entries[0].comment, "");
});

test("Letterboxd toggle includes aggregates only", () => {
  const snap = buildShareSnapshot(state(), { includeLetterboxd: true });
  assert.ok(snap.letterboxdSummary);
  assert.equal(snap.letterboxdSummary.totalWatches, 10);
  assert.equal(snap.letterboxdSummary.mostWatchedOwned[0].title, "Arrival 4K");
  const text = JSON.stringify(snap);
  assert.ok(!text.includes("Secret Unowned Film"), "only aggregates travel, never the raw log");
  assert.ok(!("lbRecords" in snap));
});

test("snapshot carries enrichment, favourites order, categories and display settings", () => {
  const snap = buildShareSnapshot(state());
  assert.equal(snap.entries[0].cover, "https://image.tmdb.org/t/p/w500/x.jpg");
  assert.deepEqual(snap.categories, [{ id: "c1", name: "Saturday night" }]);
  assert.deepEqual(snap.categoryMembers, { c1: ["id:EAN1"] });
  assert.equal(snap.homeSections.boxSets, false);
  assert.equal(snap.statVis.titles, false);
  assert.equal(snap.currency, "EUR");
  assert.equal(snap.profile.name, "Fhroozt");
});

test("parseShareSnapshot round-trips and validates", () => {
  const snap = buildShareSnapshot(state(), { includeLetterboxd: true });
  const parsed = parseShareSnapshot(JSON.stringify(snap));
  assert.equal(parsed.entries[0].title, "Arrival 4K");
  assert.deepEqual(parsed.favouriteIds, ["d-1"]);
  assert.equal(parsed.categories[0].name, "Saturday night");
  assert.equal(parsed.letterboxdSummary.totalWatches, 10);
  assert.equal(isShareSnapshot(snap), true);
  assert.equal(isShareSnapshot({ kind: "nope" }), false);
  assert.throws(() => parseShareSnapshot({ kind: "nope", entries: [] }), /not a shared collection/);
  assert.throws(() => parseShareSnapshot({ kind: "bluray-share", version: 99, entries: [] }), /newer version/);
});

test("My rating + provenance travel in share snapshots (personal taste, not price/raw log)", () => {
  const snap = buildShareSnapshot(state({ entries: [{ ...entry, rating: 4.5, ratingSource: "letterboxd", ratingSourceDate: "2025-06-01" }] }));
  assert.equal(snap.entries[0].rating, 4.5);
  assert.equal(snap.entries[0].ratingSource, "letterboxd");
  assert.equal(snap.entries[0].ratingSourceDate, "2025-06-01");
  assert.equal(snap.entries[0].price, null, "prices still stripped by default");
  const parsed = parseShareSnapshot(snap);
  assert.equal(parsed.entries[0].rating, 4.5);
  assert.equal(parsed.entries[0].ratingSource, "letterboxd");
});
