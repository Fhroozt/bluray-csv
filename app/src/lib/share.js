// Share editions: a self-contained snapshot a friend can open (hosted
// share.json at build time, or a downloaded file in guest view). DOM-free
// and unit-tested.
//
// Privacy invariants enforced here, whatever the caller asks for:
//  - prices (amount, price comment, retailer) are stripped unless the owner
//    BOTH has "Show prices" on AND explicitly toggles "include prices";
//  - personal notes and blu-ray.com comments are stripped unless the notes
//    toggle is on;
//  - the TMDB token can never appear (the snapshot is built field-by-field
//    from allowlisted state, never by copying the whole state object);
//  - Letterboxd contributes only aggregate numbers when toggled on — the raw
//    watch log (per-watch dates/titles/ratings) is never copied.

import { emptyEntry, normalizeCurrency } from "./model.js";
import { sanitizeAvatar } from "./profile.js";

export const SHARE_KIND = "bluray-share";
export const SHARE_VERSION = 1;

/** Aggregate-only Letterboxd summary for a share (never raw watch records). */
export function summarizeLetterboxdStats(stats) {
  if (!stats || !stats.hasData) return null;
  return {
    totalWatches: stats.totalWatches ?? 0,
    ownedWatches: stats.ownedWatches ?? 0,
    uniqueOwnedWatched: stats.uniqueOwnedWatched ?? 0,
    collectionTotal: stats.collectionTotal ?? 0,
    pctCollectionWatched: stats.pctCollectionWatched ?? 0,
    avgRating: stats.avgRating ?? null,
    ratedCount: stats.ratedCount ?? 0,
    dateSpan: stats.dateSpan ? { min: stats.dateSpan.min, max: stats.dateSpan.max } : null,
    lastWatchedOwned: stats.lastWatchedOwned
      ? { title: stats.lastWatchedOwned.title, date: stats.lastWatchedOwned.date }
      : null,
    mostWatchedOwned: (stats.mostWatchedOwned || []).map((m) => ({
      title: m.title,
      year: m.year ?? null,
      watches: m.watches,
      rewatches: m.rewatches,
    })),
    // Aggregate counts for the other datasets only — never review text,
    // per-film ratings, watchlist titles, or raw records.
    datasetRows: stats.datasets && typeof stats.datasets === "object" ? { ...stats.datasets } : null,
    watchlistOwnedCount: Array.isArray(stats.watchlistOwned) ? stats.watchlistOwned.length : 0,
    watchlistNotOwnedCount: Array.isArray(stats.watchlistNotOwned) ? stats.watchlistNotOwned.length : 0,
    favouritesMatchedCount: Array.isArray(stats.favouritesMatchedIds) ? stats.favouritesMatchedIds.length : 0,
    reviewsUniqueOwned: stats.reviewsUniqueOwned ?? 0,
    ratingsMatchedRows: stats.ratingsMatchedRows ?? 0,
  };
}

function sanitizedEntry(e, { includePrices, includeNotes }) {
  const out = { ...e };
  if (!includePrices) {
    out.price = null;
    out.priceComment = "";
    out.retailer = "";
  }
  if (!includeNotes) {
    out.personalNote = "";
    out.comment = "";
  }
  return out;
}

/**
 * Build { kind: "bluray-share", version: 1, ... } from app state.
 * `state` = { entries, favouriteIds, categories, categoryMembers,
 *             homeSections, statVis, profile, currency, showPrices,
 *             letterboxdStats } — anything else on it (e.g. a TMDB token)
 * is deliberately not copied.
 */
export function buildShareSnapshot(state, { includePrices = false, includeNotes = true, includeLetterboxd = false } = {}) {
  const pricesAllowed = includePrices === true && state?.showPrices === true;
  const entries = Array.isArray(state?.entries) ? state.entries : [];
  const ids = new Set(entries.map((e) => e.id));
  return {
    kind: SHARE_KIND,
    version: SHARE_VERSION,
    exportedAt: new Date().toISOString(),
    profile: {
      name: state?.profile?.name || "My collection",
      tagline: state?.profile?.tagline || "",
      // The owner intends friends to see their picture: a resized data URL
      // travels with the snapshot (already small); absence means initials.
      avatarUrl: sanitizeAvatar(state?.profile?.avatarUrl),
    },
    currency: normalizeCurrency(state?.currency),
    entries: entries.map((e) => sanitizedEntry(e, { includePrices: pricesAllowed, includeNotes })),
    favouriteIds: (Array.isArray(state?.favouriteIds) ? state.favouriteIds : []).filter((id) => ids.has(id)),
    categories: (Array.isArray(state?.categories) ? state.categories : []).map((c) => ({ id: c.id, name: c.name })),
    categoryMembers: state?.categoryMembers && typeof state.categoryMembers === "object" ? state.categoryMembers : {},
    homeSections: state?.homeSections && typeof state.homeSections === "object" ? state.homeSections : {},
    statVis: state?.statVis && typeof state.statVis === "object" ? state.statVis : {},
    letterboxdSummary: includeLetterboxd ? summarizeLetterboxdStats(state?.letterboxdStats) : null,
  };
}

export function isShareSnapshot(raw) {
  try {
    const d = typeof raw === "string" ? JSON.parse(raw) : raw;
    return !!d && typeof d === "object" && d.kind === SHARE_KIND;
  } catch {
    return false;
  }
}

/** Validate + normalize a share file (object or JSON text). Throws with a friendly message. */
export function parseShareSnapshot(raw) {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!data || typeof data !== "object") throw new Error("That file is not a shared collection.");
  if (data.kind !== SHARE_KIND) {
    throw new Error("That file is not a shared collection — expected a “bluray-share” file exported from this app.");
  }
  if (Number(data.version || 0) > SHARE_VERSION) {
    throw new Error("This share file was made by a newer version of the app. Update the app to open it.");
  }
  if (!Array.isArray(data.entries)) throw new Error("This share file has no collection entries.");
  const entries = data.entries
    .filter((e) => e && typeof e === "object" && String(e.title || "").trim())
    .map((e) => ({ ...emptyEntry(), ...e }));
  const ids = new Set(entries.map((e) => e.id));
  return {
    profile: {
      name: String(data.profile?.name || "Shared collection").slice(0, 60),
      tagline: String(data.profile?.tagline || "").slice(0, 120),
      avatarUrl: sanitizeAvatar(data.profile?.avatarUrl),
    },
    currency: normalizeCurrency(data.currency),
    entries,
    favouriteIds: (Array.isArray(data.favouriteIds) ? data.favouriteIds : []).filter((id) => ids.has(id)),
    categories: (Array.isArray(data.categories) ? data.categories : [])
      .filter((c) => c && c.id && c.name)
      .map((c) => ({ id: String(c.id), name: String(c.name) })),
    categoryMembers: data.categoryMembers && typeof data.categoryMembers === "object" ? data.categoryMembers : {},
    homeSections: data.homeSections && typeof data.homeSections === "object" ? data.homeSections : {},
    statVis: data.statVis && typeof data.statVis === "object" ? data.statVis : {},
    letterboxdSummary:
      data.letterboxdSummary && typeof data.letterboxdSummary === "object" ? data.letterboxdSummary : null,
  };
}
