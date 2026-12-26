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
  price: ["price", "purchaseprice", "cost", "paidprice", "paid", "buyprice", "pricepaid", "amountpaid"],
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
  comment: ["comment", "comments", "notes", "note", "memo"],
  retailer: ["retailer", "store", "vendor", "shop", "purchasedfrom"],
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

export function stripFormatSuffix(title) {
  return String(title ?? "").replace(/\s+4K\s*$/i, "").trim();
}

/** Format detection mirrors the Python pipeline (src/br2lb/titles.py). */
export function detectFormat({ title = "", formatValue = "", blurayDiscs = 0, dvdDiscs = 0 } = {}) {
  const explicit = String(formatValue ?? "").trim().toLowerCase();
  if (/\b4k\b|uhd/.test(explicit)) return "4K UHD";
  if (/dvd/.test(explicit)) return "DVD";
  if (/blu\s?-?ray|\bbd\b/.test(explicit)) return "Blu-ray";
  if (explicit) return "Other";
  if (/\s+4K\s*$/i.test(title)) return "4K UHD";
  if ((blurayDiscs || 0) === 0 && (dvdDiscs || 0) > 0) return "DVD";
  return "Blu-ray";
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
  let s = String(value).trim().replace(/\s+/g, "");
  const negative = s.startsWith("-");
  s = s.replace(/[^0-9.,]/g, "");
  if (!s || !/\d/.test(s)) return null;
  // European decimal comma: "849,00" / "12,5" with no thousands dot.
  if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(",", ".");
  else s = s.replace(/,/g, "");
  const n = Number(s);
  if (Number.isNaN(n)) return null;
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
export function normalizeEntry(raw, { source = "import", suffix = "" } = {}) {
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
    format: detectFormat({ title, formatValue: str("format"), blurayDiscs, dvdDiscs }),
    studio,
    country: str("country").toUpperCase(),
    year: parseYear(raw.year),
    releaseDate,
    releaseYear: parseYear(releaseDate),
    genres: parseGenres(raw.genre),
    director: str("director"),
    runtime: raw.runtime !== "" && raw.runtime != null ? parsePositiveInt(raw.runtime) : null,
    rating: parseRating(raw.rating),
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
    priceComment: str("priceComment"),
    ean,
    upc,
    asin,
    tmdbId: str("tmdbId") ? parseCount(raw.tmdbId) || null : null,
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
    studio: "",
    country: "",
    year: null,
    releaseDate: "",
    releaseYear: null,
    genres: [],
    director: "",
    runtime: null,
    rating: null,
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
    priceComment: "",
    ean: "",
    upc: "",
    asin: "",
    tmdbId: null,
    imdbId: "",
    source: "manual",
  };
}
