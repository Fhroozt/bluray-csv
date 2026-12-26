// Collection statistics, filtering/sorting, and Home suggestions. Pure + tested.

import { addedTimeMs, parseDateMs } from "./model.js";

export { addedTimeMs };

/** Home sections shown by default (= the original layout). All configurable/toggleable. */
export const DEFAULT_HOME_SECTIONS = {
  statChips: true,
  favourites: true,
  letterboxd: true,
  boxSets: true,
  byRating: true,
  oldest: true,
  longest: true,
  lastAdded: true,
  recentReleases: true,
};

/** Stats shown on Home by default. Toggled per-stat from the Stats page. */
export const DEFAULT_STAT_VISIBILITY = {
  titles: true,
  formats: true,
  yearSpan: true,
  runtime: true,
  studios: true,
  countries: true,
  topGenre: true,
  favourites: true,
  lbWatches: true,
  lbOwned: true,
  lbLast: true,
  lbGap: true,
};

export function visOn(map, key) {
  return map?.[key] !== false;
}

export function decadeOf(year) {
  if (!year || year < 1900) return null;
  return Math.floor(year / 10) * 10;
}

export function decadeLabel(entry) {
  return decadeOf(entry.year) ?? decadeOf(entry.releaseYear);
}

function countBy(values) {
  const map = new Map();
  for (const v of values) {
    if (v == null || v === "") continue;
    map.set(v, (map.get(v) || 0) + 1);
  }
  return [...map.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || String(a.key).localeCompare(String(b.key)));
}

export function discTotal(entry) {
  const d = entry.discs || {};
  return (d.bluray || 0) + (d.dvd || 0) + (d.digital || 0);
}

/**
 * Stats for the whole collection. When showPrices is false the returned
 * object carries price: null and never reads the entries' prices, so no
 * price can leak into the UI through this path.
 */
export function computeStats(entries, { showPrices = false } = {}) {
  const total = entries.length;
  const byFormat = countBy(entries.map((e) => e.format || "Other"));
  const byDecadeMap = new Map();
  let decadeFallback = 0;
  let decadeUnknown = 0;
  for (const e of entries) {
    let d = decadeOf(e.year);
    if (d == null) {
      d = decadeOf(e.releaseYear);
      if (d != null) decadeFallback++;
    }
    if (d == null) decadeUnknown++;
    else byDecadeMap.set(d, (byDecadeMap.get(d) || 0) + 1);
  }
  const byDecade = [...byDecadeMap.entries()]
    .map(([decade, count]) => ({ key: decade, label: `${decade}s`, count }))
    .sort((a, b) => a.key - b.key);

  const byGenre = countBy(entries.flatMap((e) => e.genres || []));
  const byStudio = countBy(entries.map((e) => e.studio || ""));
  const byCountry = countBy(entries.map((e) => e.country || ""));

  const withRuntime = entries.filter((e) => e.runtime);
  const runtimeMinutes = withRuntime.reduce((sum, e) => sum + e.runtime, 0);
  const filmYears = entries.map((e) => e.year).filter(Boolean);
  const releaseYears = entries.map((e) => e.releaseYear).filter(Boolean);
  const totalDiscs = entries.reduce((s, e) => s + discTotal(e), 0);
  const totalBluRay = entries.reduce((s, e) => s + (e.discs?.bluray || 0), 0);
  const totalDvd = entries.reduce((s, e) => s + (e.discs?.dvd || 0), 0);

  let price = null;
  if (showPrices) {
    const priced = entries.filter((e) => e.price != null);
    if (priced.length) {
      const sum = priced.reduce((s, e) => s + e.price, 0);
      const top = [...priced].sort((a, b) => b.price - a.price)[0];
      price = { count: priced.length, total: round2(sum), average: round2(sum / priced.length), mostExpensive: { title: top.title, price: top.price } };
    } else {
      price = { count: 0, total: 0, average: 0, mostExpensive: null };
    }
  }

  return {
    total,
    totalDiscs,
    totalBluRay,
    totalDvd,
    byFormat,
    byDecade,
    decadeFallback,
    decadeUnknown,
    byGenre,
    byStudio,
    byCountry,
    runtime: { minutes: runtimeMinutes, covered: withRuntime.length, total },
    filmYearSpan: filmYears.length ? { min: Math.min(...filmYears), max: Math.max(...filmYears), covered: filmYears.length } : null,
    releaseYearSpan: releaseYears.length ? { min: Math.min(...releaseYears), max: Math.max(...releaseYears), covered: releaseYears.length } : null,
    topGenres: byGenre.slice(0, 5),
    topStudios: byStudio.slice(0, 5),
    price,
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

export function formatRuntime(minutes) {
  if (!minutes) return "0 min";
  const days = Math.floor(minutes / (60 * 24));
  const hours = Math.floor((minutes % (60 * 24)) / 60);
  const mins = minutes % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins || !parts.length) parts.push(`${mins}m`);
  return parts.join(" ");
}

const SET_TITLE_RE =
  /\b(collections?|trilog(?:y|ies)|antholog(?:y|ies)|films?\s+by|\d+\s*-\s*films?|chapters|sagas?|box\s*sets?|boxsets?|complete\s+\d+|ultimate\s+collection)\b/i;

/** A box/multi-disc set by title wording or by having 3+ discs. Suggestions only — never auto-favourited. */
export function isBoxSet(entry) {
  return SET_TITLE_RE.test(entry.title || "") || discTotal(entry) >= 3;
}

/** Stats-suggested picks for Home. Favourites themselves are user-picked. */
export function suggestions(entries, favouriteIds = []) {
  const fav = new Set(favouriteIds);
  const available = entries.filter((e) => !fav.has(e.id));
  const byRating = available.filter((e) => e.rating != null).sort((a, b) => b.rating - a.rating || a.title.localeCompare(b.title)).slice(0, 6);
  // Box sets: biggest first by disc count, then title. Honest disc counts only.
  const boxSets = available
    .filter(isBoxSet)
    .sort((a, b) => discTotal(b) - discTotal(a) || a.title.localeCompare(b.title))
    .slice(0, 6);
  const byDiscs = boxSets;
  const oldest = available.filter((e) => e.year).sort((a, b) => a.year - b.year || a.title.localeCompare(b.title)).slice(0, 3);
  const longest = available.filter((e) => e.runtime).sort((a, b) => b.runtime - a.runtime).slice(0, 3);
  // Last added to the COLLECTION (Date added / addedAt), newest first.
  // Never the disc release date: an old disc bought yesterday belongs first.
  const byAddedDesc = (a, b) => (addedTimeMs(b) ?? -Infinity) - (addedTimeMs(a) ?? -Infinity) || a.title.localeCompare(b.title);
  const lastAdded = available.filter((e) => addedTimeMs(e) != null).sort(byAddedDesc).slice(0, 4);
  // Distinct concept, kept separate: newest disc RELEASES (by Release date).
  const releaseMs = (e) => parseDateMs(e.releaseDate) ?? (e.releaseYear ? Date.UTC(e.releaseYear, 0, 1) : null);
  const recentReleases = available
    .filter((e) => releaseMs(e) != null)
    .sort((a, b) => releaseMs(b) - releaseMs(a) || a.title.localeCompare(b.title))
    .slice(0, 4);
  return { byRating, boxSets, byDiscs, oldest, longest, lastAdded, recentReleases, newest: lastAdded };
}

export function filterOptions(entries) {
  const decades = new Set();
  for (const e of entries) {
    const d = decadeLabel(e);
    if (d != null) decades.add(d);
  }
  return {
    formats: countBy(entries.map((e) => e.format)).map((x) => x.key),
    genres: countBy(entries.flatMap((e) => e.genres || [])).map((x) => x.key),
    studios: countBy(entries.map((e) => e.studio)).map((x) => x.key),
    countries: countBy(entries.map((e) => e.country)).map((x) => x.key),
    decades: [...decades].sort((a, b) => a - b),
  };
}

export function filterEntries(entries, { query = "", format = "", genre = "", decade = "", studio = "", country = "", favouritesOnly = false, favouriteIds = [], sort = "title", allowPriceSort = false } = {}) {
  const fav = new Set(favouriteIds);
  const q = query.trim().toLowerCase();
  const result = entries.filter((e) => {
    if (favouritesOnly && !fav.has(e.id)) return false;
    if (format && e.format !== format) return false;
    if (genre && !(e.genres || []).includes(genre)) return false;
    if (studio && e.studio !== studio) return false;
    if (country && e.country !== country) return false;
    if (decade !== "" && decadeLabel(e) !== Number(decade)) return false;
    if (q) {
      const haystack = [e.title, e.filmTitle, e.studio, e.director, e.country, ...(e.genres || [])].join(" ").toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
  const byTitle = (a, b) => a.title.localeCompare(b.title, "en", { sensitivity: "base" });
  switch (sort) {
    case "year-asc": result.sort((a, b) => (a.year ?? a.releaseYear ?? 9999) - (b.year ?? b.releaseYear ?? 9999) || byTitle(a, b)); break;
    case "year-desc": result.sort((a, b) => (b.year ?? b.releaseYear ?? 0) - (a.year ?? a.releaseYear ?? 0) || byTitle(a, b)); break;
    case "added-desc": result.sort((a, b) => (addedTimeMs(b) ?? -Infinity) - (addedTimeMs(a) ?? -Infinity) || byTitle(a, b)); break;
    case "runtime-desc": result.sort((a, b) => (b.runtime || 0) - (a.runtime || 0) || byTitle(a, b)); break;
    case "discs-desc": result.sort((a, b) => discTotal(b) - discTotal(a) || byTitle(a, b)); break;
    case "rating-desc": result.sort((a, b) => (b.rating || 0) - (a.rating || 0) || byTitle(a, b)); break;
    // Price sorts are opt-in at the call site (Show prices on, owner view):
    // numeric order only, currencies disregarded, titles without a price
    // always last in BOTH directions, title as the tiebreak. Without
    // allowPriceSort they fall back to title order so ordering can never
    // leak relative prices while prices are hidden/shared.
    case "price-asc":
    case "price-desc": {
      if (!allowPriceSort) { result.sort(byTitle); break; }
      const dir = sort === "price-asc" ? 1 : -1;
      const byPrice = (a, b) => {
        const ha = a.price != null && Number.isFinite(a.price);
        const hb = b.price != null && Number.isFinite(b.price);
        if (!ha && !hb) return byTitle(a, b);
        if (!ha) return 1;
        if (!hb) return -1;
        return dir * (a.price - b.price) || byTitle(a, b);
      };
      result.sort(byPrice);
      break;
    }
    case "title-desc": result.sort((a, b) => byTitle(b, a)); break;
    default: result.sort(byTitle);
  }
  return result;
}
