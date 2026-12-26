// Pure model helpers: header mapping, value parsing, entry normalization.
// Kept DOM-free so they can be unit-tested in Node.

export const FORMATS = ["Blu-ray", "4K UHD", "DVD", "Other"];

const ALIASES = {
  title: ["title", "film", "name", "movie", "movietitle", "filmtitle"],
  studio: ["studio", "publisher", "label", "company", "distributor", "studiopublisher"],
  country: ["country", "countrycode", "region", "countryregion", "editioncountry", "discountry", "cc"],
  year: ["year", "filmyear", "filmreleaseyear", "productionyear", "releaseyear", "releasedfilm", "filmyearreleased"],
  releaseDate: ["releasedate", "disc releasedate", "blurayreleasedate", "released", "release"],
  genre: ["genre", "genres", "category", "categories"],
  director: ["director", "directors", "filmmaker", "filmmakers", "directedby"],
  runtime: ["runtime", "runningtime", "duration", "length", "lengthminutes", "runtimeminutes"],
  format: ["format", "discformat", "mediatype", "editionformat"],
  cover: ["cover", "coverurl", "coverimage", "poster", "posterurl", "image", "imageurl", "artwork", "pictureurl"],
  price: ["price", "purchaseprice", "cost", "paidprice", "paid", "buyprice", "pricepaid", "amountpaid", "pris", "inkopspris", "purchase", "totalprice"],
  rating: ["rating", "imdb rating", "imdbrating", "myrating", "userrating", "score"],
  ean: ["ean", "eancode", "barcode"],
  upc: ["upc", "upccode"],
  asin: ["asin"],
  casing: ["casing", "case", "packaging", "editioncasing"],
  slipcover: ["slipcover", "slipcoverincluded"],
  blurayDiscs: ["bluraydiscs", "bddiscs", "numberofbluraydiscs", "bluraycount"],
  dvdDiscs: ["dvd discs".replace(" ", ""), "dvdcount", "numberofdvd discs".replace(" ", "")],
  digitalCopy: ["digitalcopy", "digitalcopies", "digital"],
  dateAdded: ["dateadded", "addeddate", "added"],
  watched: ["watched", "seen", "viewed"],
  comment: ["comment", "comments", "notes", "note", "memo", "review"],
  retailer: ["retailer", "store", "vendor", "shop", "purchasedfrom"],
  // Personal note is distinct from blu-ray.com's own Comment column (kept as `comment`).
  personalNote: ["mynote", "personalnote", "privatenote", "description", "whyiboughtit", "whyi boughtit".replace(" ", ""), "whyilikeit", "personaldescription"],
  priceComment: ["pricecomment", "pricecomments", "pricenote"],
  tmdbId: ["tmdbid", "tmdb"],
  imdbId: ["imdbid", "imdb"],
};

// Normalized alias lookup: key = header lowercased with punctuation removed.
const ALIAS_INDEX = new Map();
for (const [field, names] of Object.entries(ALIASES)) {
  for (const name of names) {
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!ALIAS_INDEX.has(key)) ALIAS_INDEX.set(key, field);
  }
}

export function normalizeHeaderKey(header) {
  return String(header ?? "")
    .replace(/^\ufeff/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Map a header row to canonical fields. Unknown columns are reported, not fatal. */
export function mapHeaders(headers) {
  const fields = new Map(); // index -> field
  const used = new Map(); // field -> index
  const unknown = [];
  headers.forEach((raw, i) => {
    const field = ALIAS_INDEX.get(normalizeHeaderKey(raw));
    if (!field) {
      if (String(raw ?? "").trim()) unknown.push(String(raw).trim());
      return;
    }
    if (used.has(field)) return; // first column for a field wins
    used.set(field, i);
    fields.set(i, field);
  });
  return { fields, fieldIndex: used, unknown };
}

/**
 * Strip TRAILING format tokens (" 4K", " 4K Ultra HD", " Ultra HD", " UHD",
 * " (4K)", " [4K]", standalone " Blu-ray"), repeatedly, for FILM-LEVEL
 * matching only (TMDB search/scoring, Letterboxd matching, filmTitle).
 * Trailing-only: leading years ("2001: ...") and mid-title tokens are
 * never touched, and the display title on collection records is unchanged.
 * Boundary: collection identity (dedupeKey/stableId) deliberately does NOT
 * use this — a Blu-ray and a 4K edition of the same film are separate
 * collection entries when their discs/identifiers differ.
 */
const TRAILING_FORMAT_RE = /\s*(?:\(\s*4k\s*\)|\[\s*4k\s*\]|4k(?:\s+ultra\s+hd)?|ultra\s+hd|uhd|blu-?ray)\s*$/i;
export function stripFormatSuffix(title) {
  let t = String(title ?? "").trim();
  for (;;) {
    const n = t.replace(TRAILING_FORMAT_RE, "").trim().replace(/[-–—:]+$/, "").trim();
    if (n === t || n === "") return t;
    t = n;
  }
}

/** The trailing format tokens stripFormatSuffix would remove ("" if none). */
export function trailingFormatTokens(title) {
  const s = String(title ?? "").trim();
  const stripped = stripFormatSuffix(s);
  return stripped === s ? "" : s.slice(stripped.length);
}

/** Format detection mirrors the Python pipeline (src/br2lb/titles.py). */
/**
 * Filename format hint for exports that carry the edition in the file name
 * rather than a column (e.g. "bluray(1).csv" vs "4k(2).csv", or a repo's
 * output/bluray.csv + output/4k.csv). Token-based so "4k-rip.csv" counts.
 */
export function formatHintFromFileName(name) {
  const base = String(name || "").split(/[\\/]/).pop().toLowerCase();
  if (/(^|[^a-z0-9])uhd([^a-z0-9]|$)|(^|[^a-z0-9])4k([^a-z0-9]|$)/.test(base)) return "4K UHD";
  if (/bluray|blu-ray/.test(base)) return "Blu-ray";
  return "";
}

const STRONG_FORMAT_SOURCES = new Set(["column", "title", "filename"]);
export function isStrongFormatSource(source) {
  return STRONG_FORMAT_SOURCES.has(source || "");
}

/**
 * Format detection with provenance. Priority: explicit Format column >
 * title suffix ("Movie (4K)") > filename hint (tmdbID/imdbID exports) >
 * disc-count inference > Blu-ray default. The source matters for matching:
 * two strong-but-different formats are different editions and must not
 * merge (see findExistingEntry), while a weak default yields to any
 * stronger signal on re-import (see mergeImportedInto).
 */
export function detectFormatWithSource({ title = "", formatValue = "", blurayDiscs = 0, dvdDiscs = 0, formatHint = "" } = {}) {
  const explicit = String(formatValue ?? "").trim().toLowerCase();
  if (/\b4k\b|uhd/.test(explicit)) return { format: "4K UHD", source: "column" };
  if (/dvd/.test(explicit)) return { format: "DVD", source: "column" };
  if (/blu\s?-?ray|\bbd\b/.test(explicit)) return { format: "Blu-ray", source: "column" };
  if (explicit) return { format: "Other", source: "column" };
  // Same shared trailing-token stripping as film-level matching (above):
  // "Movie X (4K)" / "Movie X 4K Ultra HD" are 4K UHD editions too.
  if (/\b4k\b|\buhd\b|ultra\s+hd/i.test(trailingFormatTokens(title))) return { format: "4K UHD", source: "title" };
  const hint = String(formatHint || "");
  if (hint === "4K UHD" || hint === "Blu-ray" || hint === "DVD" || hint === "Other") return { format: hint, source: "filename" };
  if ((blurayDiscs || 0) === 0 && (dvdDiscs || 0) > 0) return { format: "DVD", source: "discs" };
  return { format: "Blu-ray", source: "default" };
}

export function detectFormat(opts = {}) {
  return detectFormatWithSource(opts).format;
}

export function parseCount(value) {
  if (value == null || value === "") return 0;
  const n = parseInt(String(value).replace(/[^0-9-]/g, ""), 10);
  if (Number.isNaN(n) || n < 0) return 0; // -1 means "unknown" in blu-ray.com exports
  return n;
}

export function parseYear(value) {
  if (value == null) return null;
  if (typeof value === "number" && value >= 1900 && value <= 2100) return Math.trunc(value);
  const m = String(value).match(/\b(19\d\d|20\d\d)\b/);
  return m ? Number(m[1]) : null;
}

const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8,
  september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function utcMs(year, month, day) {
  const ms = Date.UTC(year, month, day);
  const d = new Date(ms);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month && d.getUTCDate() === day ? ms : null;
}

/**
 * Parse a collection/disc date to epoch ms, or null. Handles the blu-ray.com
 * "June 6 2022" format, "6 June 2022", ISO dates, yyyy/mm/dd and European
 * dd.mm.yyyy. Deliberately NOT Date.parse on arbitrary strings: month names
 * are matched explicitly so "October" never sorts after "November" by luck.
 */
export function parseDateMs(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? null : t;
  }
  const s = String(value).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return utcMs(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if (m) return utcMs(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (m) return utcMs(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m && MONTHS[m[1].toLowerCase()] != null) return utcMs(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]));
  m = s.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()] != null) return utcMs(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]));
  const t = Date.parse(s); // ISO timestamps (addedAt) and other unambiguous forms
  return Number.isNaN(t) ? null : t;
}

/**
 * When a disc joined the collection: the imported/typed Date added wins;
 * otherwise the internal addedAt stamp (set at import/manual-add time).
 * This is never the disc release date.
 */
export function addedTimeMs(entry) {
  if (!entry) return null;
  return parseDateMs(entry.dateAdded) ?? parseDateMs(entry.addedAt);
}

/** Plain number disregarding currency: "£849" -> 849, "SEK25" -> 25, "€1,759" -> 1759. */
export function parsePrice(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  // Currency is ignored entirely — symbols (£ € $ kr) and codes (SEK USD)
  // alike are stripped; only the amount survives. Mixed currencies in one
  // file are fine: numbers are stored/summed as-is, never converted, and the
  // CSV currency never has to match the Settings display currency.
  let s = String(value).trim().replace(/\s+/g, "");
  const negative = s.startsWith("-");
  s = s.replace(/[^0-9.,]/g, "");
  if (!s || !/\d/.test(s)) return null;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s)) {
    // European thousands dots: "1.099" / "1.099,00" -> 1099 / 1099.00
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (/^\d{1,3}(,\d{3})+(,\d{1,2})$/.test(s)) {
    // "1,099,00" -> 1099.00 (only the last comma is the decimal separator)
    const parts = s.split(",");
    s = parts.slice(0, -1).join("") + "." + parts[parts.length - 1];
  } else if (/^\d+,\d{1,2}$/.test(s)) {
    s = s.replace(",", "."); // decimal comma: "849,00" / "12,5"
  } else {
    s = s.replace(/,/g, ""); // thousands commas: "1,099" / "1,099.00"
  }
  const n = Number(s);
  if (Number.isNaN(n) || !Number.isFinite(n)) return null;
  return negative ? -n : n;
}

export function parseBool(value) {
  if (typeof value === "boolean") return value;
  return /^(1|true|yes|y|t|x)$/i.test(String(value ?? "").trim());
}

export function parseGenres(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (!value) return [];
  return String(value)
    .split(/[;,/|]/)
    .map((v) => v.trim())
    .filter(Boolean);
}

export function parseRating(value) {
  if (value == null || value === "") return null;
  let n = Number(String(value).replace(/[^0-9.]/g, ""));
  if (Number.isNaN(n) || n <= 0) return null;
  if (n > 5 && n <= 10) n = n / 2; // 0-10 scale -> 0-5 stars
  if (n > 5) n = 100 >= n && n > 10 ? n / 20 : 5; // percent-ish, clamp
  return Math.min(5, Math.round(n * 2) / 2);
}

/** FNV-1a over UTF-8 — identical to tools/build_seed.py. */
export function fnv1a(text) {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(String(text))) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function stableId({ title, studio, ean, upc, asin, releaseDate }) {
  const key = ean || upc || asin || `${title}|${studio}|${releaseDate}`;
  return "d-" + fnv1a(key);
}

export function dedupeKey(entry) {
  const ident = entry.ean || entry.upc || entry.asin;
  if (ident) return `id:${ident}`;
  const title = String(entry.title || "").trim().toLowerCase();
  return `t:${title}|${String(entry.studio || "").trim().toLowerCase()}|${entry.releaseDate || entry.year || ""}`;
}

/**
 * Build a collection entry from a raw mapped object (field -> string value).
 * `suffix` disambiguates manual entries that would otherwise collide.
 */
export function normalizeEntry(raw, { source = "import", suffix = "" , formatHint = "" } = {}) {
  const str = (k) => String(raw[k] ?? "").trim();
  const title = str("title");
  const studio = str("studio");
  const releaseDate = str("releaseDate");
  const blurayDiscs = parseCount(raw.blurayDiscs);
  const dvdDiscs = parseCount(raw.dvdDiscs);
  const ean = str("ean");
  const upc = str("upc");
  const asin = str("asin");
  let id = stableId({ title, studio, ean, upc, asin, releaseDate });
  if (suffix) id = `${id}-${suffix}`;
  return {
    id,
    title,
    filmTitle: stripFormatSuffix(title),
    format: detectFormatWithSource({ title, formatValue: str("format"), blurayDiscs, dvdDiscs, formatHint }).format,
    formatSource: detectFormatWithSource({ title, formatValue: str("format"), blurayDiscs, dvdDiscs, formatHint }).source,
    studio,
    country: str("country").toUpperCase(),
    year: parseYear(raw.year),
    releaseDate,
    releaseYear: parseYear(releaseDate),
    genres: parseGenres(raw.genre),
    director: str("director"),
    runtime: raw.runtime !== "" && raw.runtime != null ? parsePositiveInt(raw.runtime) : null,
    rating: parseRating(raw.rating),
    // TMDB's own score — NEVER a personal rating source (see tmdb.js).
    tmdbVoteAverage: raw.tmdbVoteAverage != null && raw.tmdbVoteAverage !== "" && Number.isFinite(Number(raw.tmdbVoteAverage)) ? Number(raw.tmdbVoteAverage) : null,
    tmdbVoteCount: raw.tmdbVoteCount != null && raw.tmdbVoteCount !== "" && Number.isFinite(Number(raw.tmdbVoteCount)) ? Number(raw.tmdbVoteCount) : null,
    // Personal-rating provenance: "letterboxd" | "manual" | "csv-import" | "".
    ratingSource: ["letterboxd", "manual", "csv-import"].includes(str("ratingSource")) ? str("ratingSource") : "",
    ratingSourceDate: str("ratingSourceDate"),
    cover: sanitizeCoverUrl(str("cover")),
    price: parsePrice(raw.price),
    casing: str("casing"),
    slipcover: parseBool(raw.slipcover),
    discs: { bluray: blurayDiscs, dvd: dvdDiscs, digital: parseCount(raw.digitalCopy) },
    watched: parseBool(raw.watched),
    comment: str("comment"),
    dateAdded: str("dateAdded"),
    // Internal collection-join stamp. Derived from Date added when the
    // source provides one; import/manual-add code sets it to "now" or
    // preserves the previous value for known titles (see main.js).
    addedAt: (() => {
      const own = parseDateMs(raw.addedAt);
      if (own != null) return new Date(own).toISOString();
      const fromDateAdded = parseDateMs(str("dateAdded"));
      return fromDateAdded != null ? new Date(fromDateAdded).toISOString() : null;
    })(),
    retailer: str("retailer"),
    personalNote: str("personalNote"),
    priceComment: str("priceComment"),
    ean,
    upc,
    asin,
    tmdbId: str("tmdbId") ? parseCount(raw.tmdbId) || null : null,
    // TMDB enrichment provenance (runtime cache; see lib/tmdb.js). Empty for
    // plain imports. Filled by enrichment or a manual TMDB ID in the editor.
    matchSource: str("matchSource"),
    matchConfidence: str("matchConfidence"),
    matchSignals: Array.isArray(raw.matchSignals) ? raw.matchSignals.map((s) => String(s)).filter(Boolean) : [],
    guessedFields: Array.isArray(raw.guessedFields) ? raw.guessedFields.map((s) => String(s)).filter(Boolean) : [],
    provenance: str("provenance"),
    imdbId: str("imdbId"),
    source,
  };
}

export function parsePositiveInt(value) {
  const n = parseInt(String(value).replace(/[^0-9-]/g, ""), 10);
  return Number.isNaN(n) || n <= 0 ? null : n;
}

export function sanitizeCoverUrl(url) {
  const s = String(url ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? s : "";
  } catch {
    return "";
  }
}

/** Currencies offered in Settings. SEK first: the owner is in Europe/Stockholm. */
export const CURRENCIES = [
  { code: "SEK", locale: "sv-SE", label: "SEK · Swedish krona" },
  { code: "EUR", locale: "de-DE", label: "EUR · Euro" },
  { code: "USD", locale: "en-US", label: "USD · US dollar" },
  { code: "GBP", locale: "en-GB", label: "GBP · Pound sterling" },
  { code: "DKK", locale: "da-DK", label: "DKK · Danish krone" },
  { code: "NOK", locale: "nb-NO", label: "NOK · Norwegian krone" },
  { code: "CHF", locale: "de-CH", label: "CHF · Swiss franc" },
  { code: "JPY", locale: "ja-JP", label: "JPY · Japanese yen" },
  { code: "AUD", locale: "en-AU", label: "AUD · Australian dollar" },
  { code: "CAD", locale: "en-CA", label: "CAD · Canadian dollar" },
];

export const DEFAULT_CURRENCY = "SEK";

export function normalizeCurrency(code) {
  const c = String(code ?? "").trim().toUpperCase();
  return CURRENCIES.some((x) => x.code === c) ? c : DEFAULT_CURRENCY;
}

/**
 * Display formatting ONLY. Amounts are stored and summed as plain numbers
 * with their original currency stripped and never converted — this just
 * renders a plain number in the owner's selected currency.
 */
export function formatPrice(amount, currencyCode) {
  if (amount == null || !Number.isFinite(Number(amount))) return "";
  const code = normalizeCurrency(currencyCode);
  const locale = CURRENCIES.find((x) => x.code === code)?.locale || "sv-SE";
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: code,
    minimumFractionDigits: Number.isInteger(Number(amount)) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(Number(amount));
}

export function emptyEntry() {
  return {
    id: "",
    title: "",
    filmTitle: "",
    format: "Blu-ray",
    formatSource: "default",
    studio: "",
    country: "",
    year: null,
    releaseDate: "",
    releaseYear: null,
    genres: [],
    director: "",
    runtime: null,
    rating: null,
    tmdbVoteAverage: null,
    tmdbVoteCount: null,
    ratingSource: "",
    ratingSourceDate: "",
    cover: "",
    price: null,
    casing: "",
    slipcover: false,
    discs: { bluray: 1, dvd: 0, digital: 0 },
    watched: false,
    comment: "",
    dateAdded: "",
    addedAt: null,
    retailer: "",
    personalNote: "",
    priceComment: "",
    ean: "",
    upc: "",
    asin: "",
    tmdbId: null,
    matchSource: "",
    guessedFields: [],
    matchConfidence: "",
    matchSignals: [],
    provenance: "",
    imdbId: "",
    source: "manual",
  };
}

/**
 * Upsert-merge an imported row into the existing entry for the same disc.
 * The file wins where it ACTUALLY has a value (prices included — currency
 * already stripped to a plain number by parsePrice); incoming blanks,
 * nulls and absent columns NEVER erase what is already known. That keeps
 * TMDB enrichment (cover poster, genres, film year, runtime, directors,
 * rating, tmdbId/provenance), personal notes and every other stored field
 * alive across re-imports of sparser files. Identity (id/title/filmTitle/
 * format) stays with the existing entry, so favourites (keyed by id) and
 * category memberships survive any import mode; the join date is handled
 * by the caller's stampAddedAt.
 */
export function mergeImportedInto(prev, item) {
  const out = { ...prev };
  const take = (field) => {
    const v = item[field];
    if (v === "" || v == null) return;
    if (Array.isArray(v)) {
      if (v.length) out[field] = [...v];
      return;
    }
    out[field] = v;
  };
  for (const f of ["studio", "country", "releaseDate", "casing", "comment", "dateAdded", "retailer", "priceComment", "ean", "upc", "asin", "director", "personalNote", "imdbId"]) take(f);
  // A stronger format signal upgrades a weak/default stored format (e.g. a
  // tmdbID-export re-import whose filename says 4K). Strong-vs-strong
  // disagreements never reach here: findExistingEntry refuses the match.
  if (isStrongFormatSource(item.formatSource) && !isStrongFormatSource(prev.formatSource) && item.format) {
    out.format = item.format;
    out.formatSource = item.formatSource;
  }
  if (item.price != null) out.price = item.price;
  if (item.year != null) out.year = item.year;
  // My rating precedence on collection re-imports: a Letterboxd- or
  // manually-set rating on the stored title is NEVER clobbered by a later
  // collection CSV. The file's rating only lands on titles whose rating
  // is unset or merely csv-import-sourced (then it becomes csv-import).
  if (item.rating != null && prev.ratingSource !== "letterboxd" && prev.ratingSource !== "manual") {
    out.rating = item.rating;
    out.ratingSource = item.ratingSource || "csv-import";
    out.ratingSourceDate = item.ratingSourceDate || prev.ratingSourceDate || "";
  }
  if (item.runtime != null) out.runtime = item.runtime;
  if (item.cover) out.cover = item.cover;
  if (item.genres?.length) out.genres = [...item.genres];
  if (item.slipcover) out.slipcover = true;
  out.watched = Boolean(prev.watched || item.watched);
  out.discs = {
    bluray: item.discs?.bluray > 0 ? item.discs.bluray : prev.discs?.bluray ?? 0,
    dvd: item.discs?.dvd > 0 ? item.discs.dvd : prev.discs?.dvd ?? 0,
    digital: item.discs?.digital > 0 ? item.discs.digital : prev.discs?.digital ?? 0,
  };
  // TMDB's own score fields travel with enrichment adoption (fill-missing
  // only); they never merge into the personal rating above.
  if (out.tmdbVoteAverage == null && item.tmdbVoteAverage != null) out.tmdbVoteAverage = item.tmdbVoteAverage;
  if (out.tmdbVoteCount == null && item.tmdbVoteCount != null) out.tmdbVoteCount = item.tmdbVoteCount;
  if (out.tmdbId == null && item.tmdbId != null) {
    out.tmdbId = item.tmdbId;
    out.matchSource = item.matchSource || "";
    out.matchConfidence = item.matchConfidence || "";
    if (Array.isArray(item.matchSignals) && item.matchSignals.length) out.matchSignals = [...item.matchSignals];
    out.provenance = item.provenance || "";
  }
  out.releaseYear = parseYear(out.releaseDate);
  return out;
}

function looseTitleKey(entry) {
  return String(entry.filmTitle || entry.title || "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/\s+4k\s*$/, "")
    .replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Find the existing entry an imported row belongs to, tolerating the drift
 * between different exports of the same collection: an EAN present in one
 * file but not another, "June 6 2022" vs "2022-06-06" release dates, title
 * casing, or a " 4K" suffix difference. Order: exact dedupeKey → exact id →
 * loose title+studio+year → loose title+year (only when unique on the
 * existing side). `claimedIds` stops two imported rows claiming one entry.
 */
export function findExistingEntry(item, entries, claimedIds = new Set()) {
  const free = (e) => e && !claimedIds.has(e.id);
  // Edition guard: a Blu-ray and a 4K UHD of the same film are different
  // physical editions (they may share title/year and have no EANs, e.g. in
  // tmdbID/imdbID exports). When both sides carry a STRONG format signal
  // (column, title suffix, or filename) and the formats differ, this is
  // not the same entry. Weak/default formats match exactly as before.
  const fmtOk = (e) =>
    !(isStrongFormatSource(item.formatSource) && isStrongFormatSource(e.formatSource) &&
      item.format && e.format && item.format !== e.format);
  const byKey = entries.find((e) => free(e) && fmtOk(e) && dedupeKey(e) === dedupeKey(item));
  if (byKey) return byKey;
  const byId = entries.find((e) => free(e) && fmtOk(e) && item.id && e.id === item.id);
  if (byId) return byId;
  const itemTitle = looseTitleKey(item);
  if (!itemTitle) return null;
  const itemYear = item.year ?? item.releaseYear ?? null;
  const looseStudio = `${itemTitle}|${String(item.studio || "").trim().toLowerCase()}|${itemYear ?? ""}`;
  const byLoose = entries.find((e) => free(e) && fmtOk(e) && `${looseTitleKey(e)}|${String(e.studio || "").trim().toLowerCase()}|${(e.year ?? e.releaseYear ?? "")}` === looseStudio);
  if (byLoose) return byLoose;
  if (itemYear != null) {
    const cands = entries.filter((e) => free(e) && fmtOk(e) && looseTitleKey(e) === itemTitle && (e.year ?? e.releaseYear ?? null) === itemYear);
    if (cands.length === 1) return cands[0];
  }
  return null;
}
