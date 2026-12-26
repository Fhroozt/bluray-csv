// Letterboxd diary/ratings import: parsing, matching to the collection, stats.
// Pure + DOM-free (JSZip works in browser and Node). Nothing leaves the browser.

import JSZip from "jszip";
import { parseCsvRows } from "./csv.js";
import { normalizeHeaderKey, parseDateMs, parseRating, stripFormatSuffix } from "./model.js";
import { isGenericSubtitle, splitTitleSubtitle } from "./tmdb.js";

const LB_ALIASES = {
  date: ["date", "datewatched", "watcheddate", "watchedon", "vieweddate", "diarydate"],
  title: ["name", "title", "film", "movietitle"],
  year: ["year", "filmyear"],
  uri: ["letterboxduri", "uri", "url", "link", "letterboxdurl", "letterboxdlink"],
  rating: ["rating", "stars", "mystars", "bigrating"],
  rewatch: ["rewatch", "rewatched"],
  tags: ["tags", "tag"],
  review: ["review", "reviews"],
  tmdbId: ["tmdbid", "tmdb"],
  imdbId: ["imdbid", "imdb"],
  favoriteFilms: ["favoritefilms", "favouritefilms", "favoritefilm", "favouritefilm"],
};

export const LB_DATASETS = ["diary", "watched", "watchlist", "ratings", "reviews", "profile"];

/**
 * Which Letterboxd dataset is this? Decided by HEADERS first (so a misnamed
 * file still routes correctly); the filename only breaks the one tie that
 * headers cannot: watched.csv and watchlist.csv have identical columns
 * (Date, Name, Year, Letterboxd URI), so without a filename hint the
 * all-films `watched` list is the default.
 */
export function detectLbDataset(headerNames, fileName = "") {
  const keys = new Set((headerNames || []).map((h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, "")));
  const has = (...names) => names.some((n) => keys.has(n.toLowerCase().replace(/[^a-z0-9]/g, "")));
  if (has("Favorite Films", "Favourite Films", "Favorite Film", "Favourite Film")) return "profile";
  const fileHint = String(fileName || "").toLowerCase();
  // diary.csv and reviews.csv can share identical headers (both dated
  // watches; reviews adds a Review column some diary exports also carry) —
  // the filename is the only reliable distinguisher for that pair.
  if (/review/.test(fileHint)) return "reviews";
  if (has("Rewatch", "Watched Date")) return "diary";
  if (has("Review", "Reviews")) return "reviews";
  if (has("Rating")) return "ratings";
  const name = String(fileName || "").toLowerCase();
  if (/watchlist/.test(name)) return "watchlist";
  if (/watched/.test(name)) return "watched";
  if (/profile/.test(name)) return "profile";
  if (/diary/.test(name)) return "diary";
  if (/review/.test(name)) return "reviews";
  if (/rating/.test(name)) return "ratings";
  return "watched";
}
const LB_INDEX = new Map();
for (const [field, names] of Object.entries(LB_ALIASES)) {
  for (const name of names) {
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!LB_INDEX.has(key)) LB_INDEX.set(key, field);
  }
}

export function parseLbRating(value) {
  if (value == null || value === "") return null;
  const s = String(value);
  if (s.includes("★") || s.includes("½")) {
    const full = (s.match(/★/g) || []).length;
    const half = s.includes("½") ? 0.5 : 0;
    const n = full + half;
    return n > 0 ? Math.min(5, n) : null;
  }
  return parseRating(s);
}

export function normalizeLbTitle(title) {
  // Film-level matching only: trailing format tokens (4K/Ultra HD/UHD/[4K]/Blu-ray)
  // stripped via the shared helper; collection identity is unaffected.
  let text = stripFormatSuffix(String(title ?? ""));
  text = text.replace(/\s*[-–—:]\s*(collector'?s edition|limited edition|special edition|deluxe edition|ultimate edition|steelbook|digibook)\s*$/i, "").trim();
  text = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  text = text.replace(/['’‘`]/g, "").replace(/&/g, " and ");
  text = text.replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  for (const article of ["the ", "a ", "an "]) {
    if (text.startsWith(article)) return text.slice(article.length);
  }
  return text;
}

/**
 * Translation-equivalence key (shared with TMDB matching): normalized
 * pre-colon main title plus any MEANINGFUL subtitle. Generic subtitles
 * (": The Movie" / ": The Film") collapse away; chapter/numbered
 * subtitles stay, so sequels never equivalence-match each other.
 */
export function lbEquivalenceKey(title) {
  const { main, subtitle } = splitTitleSubtitle(title);
  const mainKey = normalizeLbTitle(main);
  if (!mainKey) return "";
  const subKey = subtitle && !isGenericSubtitle(subtitle) ? normalizeLbTitle(subtitle) : "";
  return subKey ? `${mainKey}:${subKey}` : mainKey;
}

export function slugifyTitle(title) {
  return normalizeLbTitle(title).split(" ").filter(Boolean).join("-");
}

export function slugFromUri(uri) {
  const m = String(uri ?? "").match(/letterboxd\.com\/film\/([^/]+)/i);
  return m ? m[1].toLowerCase() : null;
}

function parseProfileRows(rows, fieldIndex, header) {
  // Real profile.csv: ONE data row; the "Favorite Films" cell holds a
  // comma-separated list of film links (https://boxd.it/… short links carry
  // no title/year — they are resolved later via the same URI in the other
  // datasets). ONLY the Favorite Films column is read: username, name,
  // email, bio etc. are personal fields and are never stored.
  const favourites = [];
  const favIdx = fieldIndex.has("favoriteFilms") ? fieldIndex.get("favoriteFilms") : header.findIndex((h) => /favo/i.test(h));
  for (let r = 1; r < rows.length; r++) {
    const cell = favIdx >= 0 ? String(rows[r]?.[favIdx] ?? "").trim() : "";
    if (!cell) continue;
    // Real exports quote the comma-separated links into one cell; joining
    // any trailing cells too makes an unquoted variant parse the same way.
    const joined = favIdx >= 0 ? (rows[r] || []).slice(favIdx).map((c) => String(c ?? "")).join(",") : cell;
    const urls = joined.match(/https?:\/\/[^\s,;|"]+/g);
    const parts = urls?.length ? urls : cell.split(/[;|\n•]+|,\s*(?=[^,]+(?:,|$))/).map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      const isUrl = /^https?:\/\//i.test(part);
      const yearMatch = isUrl ? null : part.match(/\((\d{4})\)\s*$/);
      const title = isUrl ? null : (yearMatch ? part.slice(0, yearMatch.index).trim() : part);
      if (!isUrl && !title) continue;
      favourites.push({ uri: isUrl ? part : "", slug: slugFromUri(part), title, year: yearMatch ? Number(yearMatch[1]) : null });
    }
  }
  return {
    dataset: "profile", format: "profile", records: [], favourites,
    skipped: 0,
    warnings: favourites.length ? [] : ["No favourite films found in the “Favorite Films” column of profile.csv."],
    mappedColumns: [...fieldIndex.keys()],
  };
}

function parseRowsToRecords(rows, { fileName = "" } = {}) {
  const warnings = [];
  if (!rows?.length) return { records: [], skipped: 0, warnings: ["The file is empty."], format: "unknown", dataset: "unknown", mappedColumns: [] };
  const header = rows[0].map((c) => String(c ?? "").trim());
  const dataset = detectLbDataset(header, fileName);
  const fieldIndex = new Map();
  const unknown = [];
  header.forEach((raw, i) => {
    const field = LB_INDEX.get(normalizeHeaderKey(raw));
    if (!field) {
      if (raw) unknown.push(raw);
      return;
    }
    if (!fieldIndex.has(field)) fieldIndex.set(field, i);
  });
  if (dataset === "profile") return parseProfileRows(rows, fieldIndex, header);
  if (!fieldIndex.has("title")) {
    return {
      records: [], skipped: Math.max(0, rows.length - 1),
      warnings: [`No recognizable Letterboxd Name/Title column (columns seen: ${header.join(", ")}). Nothing was imported.`],
      format: "unknown", dataset, mappedColumns: [...fieldIndex.keys()],
    };
  }
  let skipped = 0;
  const records = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r].map((c) => (c == null ? "" : String(c)));
    const get = (f) => (fieldIndex.has(f) ? String(cells[fieldIndex.get(f)] ?? "").trim() : "");
    const title = get("title");
    if (!title) { skipped++; continue; }
    const dateRaw = get("date");
    records.push({
      date: dateRaw,
      dateMs: parseDateMs(dateRaw),
      title,
      year: (() => { const m = get("year").match(/\b(19\d\d|20\d\d)\b/); return m ? Number(m[1]) : null; })(),
      uri: get("uri"),
      slug: slugFromUri(get("uri")),
      rating: parseLbRating(get("rating")),
      rewatch: /^(yes|true|1|y|x)$/i.test(get("rewatch")),
      tags: get("tags") ? get("tags").split(/[;,]/).map((t) => t.trim()).filter(Boolean) : [],
      review: get("review"),
      tmdbId: get("tmdbId") || null,
      imdbId: get("imdbId") || null,
    });
  }
  if (unknown.length) warnings.push(`Ignored unrecognized columns: ${unknown.join(", ")}.`);
  if (!fieldIndex.has("date")) warnings.push("No Date column — date span and last-watched cannot be computed from this file.");
  if ((dataset === "diary" || dataset === "ratings" || dataset === "reviews") && !fieldIndex.has("rating")) {
    warnings.push("No Rating column — average Letterboxd rating unavailable from this file.");
  }
  return { records, skipped, warnings, format: dataset, dataset, mappedColumns: [...fieldIndex.keys()] };
}

export function parseLetterboxdText(text, { fileName = "" } = {}) {
  return parseRowsToRecords(parseCsvRows(text), { fileName });
}

export function parseLetterboxdRows(rows) {
  return parseRowsToRecords(rows);
}

/**
 * Letterboxd export .zip: parse EVERY csv in the archive into its dataset
 * (diary / watched / watchlist / ratings / reviews / profile), so one zip
 * can stage several datasets at once. Canonical filenames win when a
 * dataset appears twice. The top-level fields keep the historic shape
 * (primary dataset = diary, else ratings, else watched, …) for callers
 * that only read `.records` / `.zipEntry`.
 */
export async function parseLetterboxdZip(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const canonical = ["diary.csv", "ratings.csv", "watched.csv", "watchlist.csv", "reviews.csv", "profile.csv"];
  const rank = (name) => { const i = canonical.indexOf(name.toLowerCase()); return i === -1 ? canonical.length : i; };
  const entries = Object.values(zip.files)
    .filter((f) => !f.dir && f.name.toLowerCase().endsWith(".csv"))
    .sort((a, b) => rank(a.name.split("/").pop()) - rank(b.name.split("/").pop()));
  if (!entries.length) throw new Error("No CSV found inside that zip. Export your Letterboxd data again (it includes diary.csv) and try again.");
  const datasets = {};
  const zipEntries = [];
  for (const f of entries) {
    const base = f.name.split("/").pop();
    const parsed = parseLetterboxdText(await f.async("string"), { fileName: base });
    zipEntries.push(base);
    if (parsed.dataset && parsed.dataset !== "unknown" && !datasets[parsed.dataset]) {
      datasets[parsed.dataset] = { ...parsed, zipEntry: base };
    }
  }
  const primary = datasets.diary || datasets.ratings || datasets.watched || datasets.watchlist || datasets.reviews || datasets.profile || null;
  if (!primary) throw new Error("No recognizable Letterboxd CSV found inside that zip. Export your Letterboxd data again and try again.");
  return {
    ...primary, datasets, zipEntries,
    zipEntry: primary.zipEntry,
    records: primary.records || [],
    favourites: datasets.profile?.favourites || [],
  };
}

const FORMAT_RANK = { "Blu-ray": 0, "4K UHD": 1, DVD: 2, Other: 3 };

/**
 * Match each watch record to at most one collection entry.
 * Priority: TMDB id → normalized title + film year → normalized title only
 * (when years don't conflict) → Letterboxd URI slug fallback.
 * Collection entries are only read, never modified.
 */
export function matchWatches(records, entries) {
  const byTmdb = new Map();
  const byNormTitle = new Map();
  const byEquiv = new Map();
  const bySlug = new Map();
  for (const e of entries) {
    if (e.tmdbId) {
      const k = String(e.tmdbId);
      if (!byTmdb.has(k)) byTmdb.set(k, []);
      byTmdb.get(k).push(e);
    }
    const norm = normalizeLbTitle(e.filmTitle || e.title);
    if (norm) {
      if (!byNormTitle.has(norm)) byNormTitle.set(norm, []);
      byNormTitle.get(norm).push(e);
    }
    const equiv = lbEquivalenceKey(e.filmTitle || e.title);
    if (equiv) {
      if (!byEquiv.has(equiv)) byEquiv.set(equiv, []);
      byEquiv.get(equiv).push(e);
    }
    const slug = slugifyTitle(e.filmTitle || e.title);
    if (slug && !bySlug.has(slug)) bySlug.set(slug, []);
    if (slug) bySlug.get(slug).push(e);
  }
  const prefer = (cands) =>
    [...cands].sort((a, b) => (FORMAT_RANK[a.format] ?? 9) - (FORMAT_RANK[b.format] ?? 9) || String(a.id).localeCompare(String(b.id)))[0];

  return records.map((rec) => {
    if (rec.tmdbId) {
      const cands = byTmdb.get(String(rec.tmdbId));
      if (cands?.length) return { entryId: prefer(cands).id, confidence: "tmdb", source: "tmdb-id" };
    }
    const cands = byNormTitle.get(normalizeLbTitle(rec.title)) || [];
    if (cands.length) {
      if (rec.year) {
        const exactYear = cands.filter((e) => e.year === rec.year);
        if (exactYear.length) return { entryId: prefer(exactYear).id, confidence: "title+year", source: "title+year" };
        const noYearConflict = cands.filter((e) => e.year == null);
        if (noYearConflict.length) return { entryId: prefer(noYearConflict).id, confidence: "title", source: "title+year" };
        // Known different years: likely a remake/other film — do not match on title alone.
      } else {
        return { entryId: prefer(cands).id, confidence: "title", source: "title" };
      }
    }
    // Translation-equivalence stage: titles differing only by a
    // generic subtitle ("F1" vs "F1: The Movie") match here, under the
    // same year rules as exact titles; chaptered sequels never do.
    const equivCands = byEquiv.get(lbEquivalenceKey(rec.title)) || [];
    if (equivCands.length) {
      if (rec.year) {
        const exactYear = equivCands.filter((e) => e.year === rec.year);
        if (exactYear.length) return { entryId: prefer(exactYear).id, confidence: "title+year", source: "title-translation" };
        const noYearConflict = equivCands.filter((e) => e.year == null);
        if (noYearConflict.length) return { entryId: prefer(noYearConflict).id, confidence: "title", source: "title-translation" };
      } else {
        return { entryId: prefer(equivCands).id, confidence: "title", source: "title-translation" };
      }
    }
    if (rec.slug) {
      const slugCands = bySlug.get(rec.slug);
      if (slugCands?.length) return { entryId: prefer(slugCands).id, confidence: "slug", source: "uri-slug" };
    }
    return { entryId: null, confidence: null, source: null };
  });
}

function isoDate(ms) {
  return ms == null ? null : new Date(ms).toISOString().slice(0, 10);
}

export function computeLetterboxdStats(records, matches, entries) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const dated = records.filter((r) => r.dateMs != null).map((r) => r.dateMs);
  const rated = records.filter((r) => r.rating != null);
  const avgRating = rated.length ? Math.round((rated.reduce((s, r) => s + r.rating, 0) / rated.length) * 100) / 100 : null;

  const ownedByEntry = new Map();
  let ownedWatches = 0;
  let lastWatchedOwned = null;
  records.forEach((rec, i) => {
    const match = matches[i];
    if (!match?.entryId) return;
    ownedWatches++;
    const cur = ownedByEntry.get(match.entryId) || { watches: 0, rewatches: 0, lastMs: null };
    cur.watches++;
    if (rec.rewatch) cur.rewatches++;
    if (rec.dateMs != null && (cur.lastMs == null || rec.dateMs > cur.lastMs)) cur.lastMs = rec.dateMs;
    ownedByEntry.set(match.entryId, cur);
    if (rec.dateMs != null && (!lastWatchedOwned || rec.dateMs > lastWatchedOwned.dateMs)) {
      const entry = byId.get(match.entryId);
      lastWatchedOwned = { entryId: match.entryId, title: entry?.title || rec.title, date: rec.date, dateMs: rec.dateMs, confidence: match.confidence };
    }
  });

  const mostWatchedOwned = [...ownedByEntry.entries()]
    .map(([entryId, v]) => {
      const e = byId.get(entryId);
      return { entryId, title: e?.title || entryId, year: e?.year ?? null, watches: v.watches, rewatches: v.rewatches, lastWatched: isoDate(v.lastMs) };
    })
    .sort((a, b) => b.watches - a.watches || b.rewatches - a.rewatches || a.title.localeCompare(b.title))
    .slice(0, 5);

  const gapMap = new Map();
  records.forEach((rec, i) => {
    if (matches[i]?.entryId) return;
    const key = `${normalizeLbTitle(rec.title)}|${rec.year ?? ""}`;
    const cur = gapMap.get(key) || { title: rec.title, year: rec.year, watches: 0, rewatches: 0, lastMs: null, ratingSum: 0, ratingCount: 0 };
    cur.watches++;
    if (rec.rewatch) cur.rewatches++;
    if (rec.dateMs != null && (cur.lastMs == null || rec.dateMs > cur.lastMs)) { cur.lastMs = rec.dateMs; cur.title = rec.title; }
    if (rec.year != null && cur.year == null) cur.year = rec.year;
    if (rec.rating != null) { cur.ratingSum += rec.rating; cur.ratingCount++; }
    gapMap.set(key, cur);
  });
  const gaps = [...gapMap.values()]
    .map((g) => ({
      title: g.title,
      year: g.year,
      watches: g.watches,
      rewatches: g.rewatches,
      lastWatched: isoDate(g.lastMs),
      lastWatchedMs: g.lastMs,
      avgRating: g.ratingCount ? Math.round((g.ratingSum / g.ratingCount) * 100) / 100 : null,
    }))
    .sort((a, b) => b.watches - a.watches || b.rewatches - a.rewatches || (b.lastWatchedMs ?? -1) - (a.lastWatchedMs ?? -1) || a.title.localeCompare(b.title));

  const uniqueOwned = ownedByEntry.size;
  return {
    hasData: records.length > 0,
    totalWatches: records.length,
    dateSpan: dated.length ? { minMs: Math.min(...dated), maxMs: Math.max(...dated), min: isoDate(Math.min(...dated)), max: isoDate(Math.max(...dated)) } : null,
    ownedWatches,
    unmatchedWatches: records.length - ownedWatches,
    uniqueOwnedWatched: uniqueOwned,
    collectionTotal: entries.length,
    pctCollectionWatched: entries.length ? Math.round((uniqueOwned / entries.length) * 1000) / 10 : 0,
    mostWatchedOwned,
    avgRating,
    ratedCount: rated.length,
    lastWatchedOwned,
    gaps,
  };
}

/* ---------------- unified multi-dataset stats ----------------
 * datasets = { diary, watched, watchlist, ratings, reviews, favourites }
 * (record arrays; `favourites` = profile.csv favourite links).
 * Reconciliation rules (also stated in the UI):
 *  - Watched set = diary-matched ∪ watched-matched owned titles. Diary
 *    dates/rewatches drive watch counts; a title only in watched.csv
 *    counts as watched-once with no date.
 *  - If no diary is imported, reviews.csv rows (dated, with rewatches)
 *    act as the watch log; with a diary present they are NOT double-counted.
 *  - Your rating per owned title = latest dated rating across
 *    ratings.csv / reviews.csv / diary.csv; ties go to ratings.csv
 *    (then reviews, then diary). It never touches the collection's Rating.
 *  - Profile favourites carry only boxd.it short links, so a favourite is
 *    resolved to a title/year through the identical URI in the other
 *    datasets; unresolved links stay listed as not-in-collection.
 */
export function resolveProfileFavourites(favourites, datasets = {}) {
  const byUri = new Map();
  for (const ds of ["watched", "ratings", "reviews", "diary"]) {
    for (const rec of datasets[ds] || []) {
      if (rec?.uri && !byUri.has(rec.uri)) byUri.set(rec.uri, rec);
    }
  }
  return (favourites || []).map((fav) => {
    const hit = fav.uri ? byUri.get(fav.uri) : null;
    const title = fav.title || hit?.title || null;
    return {
      uri: fav.uri || "",
      slug: fav.slug || hit?.slug || null,
      title,
      year: fav.year ?? hit?.year ?? null,
      resolved: Boolean(title),
    };
  });
}

/**
 * Per-title Letterboxd star rating that updates the personal "My rating".
 * Precedence (newest spec, superseding the older separate-rating rule):
 * the LATEST dated diary rating wins; else the latest ratings.csv rating;
 * else the latest reviews.csv rating. Unrated entries never count, so a
 * blank diary Rating can never clear a rating from another dataset.
 * Ratings are Letterboxd stars (0.5–5) — the app's canonical rating scale
 * is already 0–5 in 0.5 steps, so no conversion is needed.
 * Returns Map entryId -> { rating, date, source: "diary"|"ratings"|"reviews" }.
 */
export function computeLetterboxdRatingByEntry(datasets = {}, entries = []) {
  const byEntry = new Map();
  const sources = [["diary", datasets.diary || []], ["ratings", datasets.ratings || []], ["reviews", datasets.reviews || []]];
  for (const [source, recs] of sources) {
    const matches = matchWatches(recs, entries);
    const best = new Map();
    recs.forEach((rec, i) => {
      const entryId = matches[i]?.entryId;
      if (!entryId || rec.rating == null) return;
      const ms = rec.dateMs ?? -1;
      const cur = best.get(entryId);
      if (!cur || ms > cur.dateMs || (ms === cur.dateMs && i > cur.idx)) {
        best.set(entryId, { rating: rec.rating, date: rec.date || null, dateMs: rec.dateMs ?? null, idx: i });
      }
    });
    for (const [entryId, v] of best) {
      if (!byEntry.has(entryId)) byEntry.set(entryId, { rating: v.rating, date: v.date, source });
    }
  }
  return byEntry;
}

export function computeUnifiedLetterboxdStats(datasets = {}, entries = []) {
  const diary = datasets.diary || [];
  const watched = datasets.watched || [];
  const watchlist = datasets.watchlist || [];
  const ratings = datasets.ratings || [];
  const reviews = datasets.reviews || [];
  const favourites = datasets.favourites || datasets.profile || [];
  const byId = new Map(entries.map((e) => [e.id, e]));

  // Watch log: diary, falling back to reviews when no diary is imported.
  const watchRecs = diary.length ? diary : reviews;
  const watchMatches = matchWatches(watchRecs, entries);
  const watchStats = computeLetterboxdStats(watchRecs, watchMatches, entries);
  const watchedMatches = matchWatches(watched, entries);
  const ratingsMatches = matchWatches(ratings, entries);
  const reviewsMatches = matchWatches(reviews, entries);
  const watchlistMatches = matchWatches(watchlist, entries);

  const diaryIds = new Set(watchMatches.filter((m) => m.entryId).map((m) => m.entryId));
  const watchedIds = new Set(watchedMatches.filter((m) => m.entryId).map((m) => m.entryId));
  const unionIds = new Set([...diaryIds, ...watchedIds]);
  const watchedOnlyIds = [...watchedIds].filter((id) => !diaryIds.has(id));
  const uniqueOwnedWatched = unionIds.size;
  const ownedWatches = watchStats.ownedWatches + watchedOnlyIds.length;
  const totalWatches = watchRecs.length ? watchRecs.length + watchedOnlyIds.length : watched.length;

  // Gaps: diary ordering when a watch log exists; otherwise the unowned
  // watched.csv titles (one watch each).
  let gaps = watchStats.gaps;
  if (!watchRecs.length && watched.length) {
    const seen = new Set();
    gaps = [];
    watched.forEach((rec, i) => {
      if (watchedMatches[i]?.entryId) return;
      const k = `${normalizeLbTitle(rec.title)}|${rec.year ?? ""}`;
      if (seen.has(k)) return;
      seen.add(k);
      gaps.push({ title: rec.title, year: rec.year, watches: 1, rewatches: 0, lastWatched: rec.date || null, lastWatchedMs: rec.dateMs, avgRating: rec.rating ?? null });
    });
  }

  // Your Letterboxd rating per owned title (latest wins; see rules above).
  const ratingsByEntry = new Map();
  const sourceRank = { diary: 0, reviews: 1, ratings: 2 };
  const considerRating = (rec, entryId, source) => {
    if (!entryId || rec.rating == null) return;
    const cur = ratingsByEntry.get(entryId);
    const ms = rec.dateMs ?? -1;
    const curMs = cur?.dateMs ?? -1;
    if (!cur || ms > curMs || (ms === curMs && sourceRank[source] > sourceRank[cur.source])) {
      ratingsByEntry.set(entryId, { rating: rec.rating, date: rec.date || null, dateMs: rec.dateMs ?? null, source });
    }
  };
  const diaryMatches = matchWatches(diary, entries);
  diary.forEach((r, i) => considerRating(r, diaryMatches[i]?.entryId, "diary"));
  reviews.forEach((r, i) => considerRating(r, reviewsMatches[i]?.entryId, "reviews"));
  ratings.forEach((r, i) => considerRating(r, ratingsMatches[i]?.entryId, "ratings"));
  const ratingSourceRecs = ratings.length ? ratings : diary;
  const ratedRecs = ratingSourceRecs.filter((r) => r.rating != null);
  const avgRating = ratedRecs.length ? Math.round((ratedRecs.reduce((s, r) => s + r.rating, 0) / ratedRecs.length) * 100) / 100 : null;
  const ratingDistribution = {};
  for (const r of ratedRecs) ratingDistribution[String(r.rating)] = (ratingDistribution[String(r.rating)] || 0) + 1;

  // Reviews per owned title (stored locally; only aggregates ever leave).
  const reviewsByEntry = new Map();
  let latestReviewMs = null;
  let latestReviewDate = null;
  reviews.forEach((rec, i) => {
    const entryId = reviewsMatches[i]?.entryId;
    if (!entryId) return;
    const cur = reviewsByEntry.get(entryId) || { count: 0, latestMs: null, latestDate: null, latestReview: "", rating: null };
    cur.count++;
    if (rec.dateMs != null && (cur.latestMs == null || rec.dateMs >= cur.latestMs)) {
      cur.latestMs = rec.dateMs; cur.latestDate = rec.date; cur.latestReview = rec.review || ""; cur.rating = rec.rating ?? null;
    }
    reviewsByEntry.set(entryId, cur);
    if (rec.dateMs != null && (latestReviewMs == null || rec.dateMs > latestReviewMs)) { latestReviewMs = rec.dateMs; latestReviewDate = rec.date; }
  });

  // Watchlist split, recomputed against the CURRENT collection every call.
  const wlSeen = new Set();
  const watchlistOwned = [];
  const watchlistNotOwned = [];
  watchlist.forEach((rec, i) => {
    const k = `${normalizeLbTitle(rec.title)}|${rec.year ?? ""}`;
    if (wlSeen.has(k)) return;
    wlSeen.add(k);
    const entryId = watchlistMatches[i]?.entryId;
    if (entryId) watchlistOwned.push({ entryId, title: byId.get(entryId)?.title || rec.title, year: byId.get(entryId)?.year ?? rec.year, recTitle: rec.title, recYear: rec.year });
    else watchlistNotOwned.push({ title: rec.title, year: rec.year });
  });

  // Profile favourites: resolve links, then match in profile order.
  const resolvedFavourites = resolveProfileFavourites(favourites, { diary, watched, watchlist, ratings, reviews });
  const favPseudo = resolvedFavourites.map((f) => ({ title: f.title || "", year: f.year, uri: f.uri, slug: f.slug, tmdbId: null }));
  const favMatches = matchWatches(favPseudo, entries);
  const favMatchedIds = [];
  const favNotOwned = [];
  resolvedFavourites.forEach((f, i) => {
    const entryId = favMatches[i]?.entryId;
    if (entryId && !favMatchedIds.includes(entryId)) favMatchedIds.push(entryId);
    else if (!entryId) favNotOwned.push(f);
  });

  const hasData = Boolean(diary.length || watched.length || watchlist.length || ratings.length || reviews.length || favourites.length);
  return {
    ...watchStats,
    hasData,
    // Override diary-only fields with the reconciled union.
    totalWatches,
    ownedWatches,
    unmatchedWatches: watchStats.unmatchedWatches,
    uniqueOwnedWatched,
    pctCollectionWatched: entries.length ? Math.round((uniqueOwnedWatched / entries.length) * 1000) / 10 : 0,
    avgRating,
    ratedCount: ratedRecs.length,
    ratingDistribution,
    gaps,
    datasets: { diary: diary.length, watched: watched.length, watchlist: watchlist.length, ratings: ratings.length, reviews: reviews.length, favourites: favourites.length },
    watchedOnlyIds,
    ratingsByEntry,
    ratingsMatchedRows: ratingsMatches.filter((m) => m.entryId).length,
    reviewsByEntry,
    reviewsMatchedRows: reviewsMatches.filter((m) => m.entryId).length,
    reviewsUniqueOwned: reviewsByEntry.size,
    latestReviewDate,
    watchlistOwned,
    watchlistNotOwned,
    resolvedFavourites,
    favouritesMatchedIds: favMatchedIds,
    favouritesNotOwned: favNotOwned,
  };
}
