// Letterboxd diary/ratings import: parsing, matching to the collection, stats.
// Pure + DOM-free (JSZip works in browser and Node). Nothing leaves the browser.

import JSZip from "jszip";
import { parseCsvRows } from "./csv.js";
import { normalizeHeaderKey, parseDateMs, parseRating } from "./model.js";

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
};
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
  let text = String(title ?? "").replace(/\s+4K\s*$/i, "").trim();
  text = text.replace(/\s*[-–—:]\s*(collector'?s edition|limited edition|special edition|deluxe edition|ultimate edition|steelbook|digibook)\s*$/i, "").trim();
  text = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  text = text.replace(/['’‘`]/g, "").replace(/&/g, " and ");
  text = text.replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  for (const article of ["the ", "a ", "an "]) {
    if (text.startsWith(article)) return text.slice(article.length);
  }
  return text;
}

export function slugifyTitle(title) {
  return normalizeLbTitle(title).split(" ").filter(Boolean).join("-");
}

export function slugFromUri(uri) {
  const m = String(uri ?? "").match(/letterboxd\.com\/film\/([^/]+)/i);
  return m ? m[1].toLowerCase() : null;
}

function parseRowsToRecords(rows) {
  const warnings = [];
  if (!rows?.length) return { records: [], skipped: 0, warnings: ["The file is empty."], format: "unknown", mappedColumns: [] };
  const header = rows[0].map((c) => String(c ?? "").trim());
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
  if (!fieldIndex.has("title")) {
    return {
      records: [], skipped: Math.max(0, rows.length - 1),
      warnings: [`No recognizable Letterboxd Name/Title column (columns seen: ${header.join(", ")}). Nothing was imported.`],
      format: "unknown", mappedColumns: [...fieldIndex.keys()],
    };
  }
  let format = "diary";
  if (!fieldIndex.has("date") && fieldIndex.has("rating")) format = "ratings";
  if (!fieldIndex.has("date") && fieldIndex.has("rewatch")) format = "diary";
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
  if (!fieldIndex.has("rating")) warnings.push("No Rating column — average Letterboxd rating unavailable from this file.");
  return { records, skipped, warnings, format, mappedColumns: [...fieldIndex.keys()] };
}

export function parseLetterboxdText(text) {
  return parseRowsToRecords(parseCsvRows(text));
}

export function parseLetterboxdRows(rows) {
  return parseRowsToRecords(rows);
}

/** Letterboxd export .zip: diary.csv preferred, then ratings.csv / watched.csv. */
export async function parseLetterboxdZip(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  const pick = (pred) => entries.find((f) => pred(f.name.split("/").pop().toLowerCase()));
  const file =
    pick((n) => n === "diary.csv") ||
    pick((n) => n === "ratings.csv") ||
    pick((n) => n === "watched.csv") ||
    pick((n) => n.includes("diary") && n.endsWith(".csv")) ||
    pick((n) => n.endsWith(".csv"));
  if (!file) throw new Error("No CSV found inside that zip. Export your Letterboxd data again (it includes diary.csv) and try again.");
  const text = await file.async("string");
  return { ...parseLetterboxdText(text), zipEntry: file.name.split("/").pop() };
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
