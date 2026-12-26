// CSV parsing + export. DOM-free and unit-tested.
//
// Robust to the real blu-ray.com export quirks:
//  - header cells with leading spaces (" Studio")
//  - the known ASIN bug: header omits ASIN, data rows carry it after EAN
//  - column order changes and renamed/extra/missing columns (flexible mapping)
//  - comma / semicolon / tab / pipe delimiters (European Excel uses ";")

import { mapHeaders, normalizeEntry } from "./model.js";
import { normalizeHeaderKey } from "./model.js";

export function sniffDelimiter(firstLine) {
  let best = ",";
  let bestCount = -1;
  for (const delim of [",", ";", "\t", "|"]) {
    let count = 0;
    let inQuotes = false;
    for (let i = 0; i < firstLine.length; i++) {
      const c = firstLine[i];
      if (c === '"') inQuotes = !inQuotes;
      else if (c === delim && !inQuotes) count++;
    }
    if (count > bestCount) {
      bestCount = count;
      best = delim;
    }
  }
  return best;
}

/** RFC-4180-ish parser: quotes, doubled quotes, embedded newlines/CRLF. */
export function parseCsvRows(text) {
  const clean = String(text ?? "").replace(/^\ufeff/, "");
  const lines = clean.split(/\r\n|\n|\r/);
  const firstLine = lines.find((l) => l.trim()) || "";
  const delim = sniffDelimiter(firstLine);
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inQuotes) {
      if (c === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"' && field === "") {
      inQuotes = true;
    } else if (c === delim) {
      pushField();
    } else if (c === "\r") {
      if (clean[i + 1] === "\n") i++;
      pushRow();
    } else if (c === "\n") {
      pushRow();
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length) pushRow();
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

/**
 * The tmdbID/imdbID export shape (e.g. files named bluray.csv / 4k.csv from
 * TMDB-oriented collection tools): tmdbID, imdbID, Title, Year, Directors,
 * Review. Detected by header signature so previews can label the source
 * and the filename can supply the edition (Blu-ray vs 4K) — the file has
 * no format column and its titles carry no format suffixes.
 */
export function detectTmdbExportHeaders(header) {
  const keys = new Set((header || []).map(normalizeHeaderKey));
  return keys.has("tmdbid") && keys.has("imdbid") && keys.has("title") && keys.has("directors") && keys.has("year");
}

/**
 * Turn parsed rows (arrays of cells) into entries.
 * Never throws on ragged input: short rows are padded, long rows truncated,
 * title-less rows counted as skipped, unknown columns reported.
 */
export function recordsFromRows(rows, { source = "import", formatHint = "" } = {}) {
  const issues = [];
  if (!rows || rows.length < 1) {
    return { entries: [], skipped: 0, warnings: ["The file is empty."], unknownColumns: [], mappedColumns: [], missingCore: ["title"] };
  }
  const header = rows[0].map((c) => String(c ?? "").trim());
  const { fieldIndex, unknown } = mapHeaders(header);
  if (!fieldIndex.has("title")) {
    return {
      entries: [],
      skipped: Math.max(0, rows.length - 1),
      warnings: [`No recognizable Title column was found (columns seen: ${header.join(", ")}). Nothing was imported.`],
      unknownColumns: unknown,
      mappedColumns: [...fieldIndex.keys()],
      missingCore: ["title"],
    };
  }
  const hasEan = fieldIndex.has("ean");
  const hasAsin = fieldIndex.has("asin");
  const entries = [];
  let skipped = 0;
  let ragged = 0;

  for (let r = 1; r < rows.length; r++) {
    let cells = rows[r].map((c) => (c == null ? "" : String(c)));
    // blu-ray.com ASIN bug: header lacks ASIN but rows have one extra cell after EAN.
    if (!hasAsin && hasEan && cells.length === header.length + 1) {
      const at = fieldIndex.get("ean") + 1;
      cells = [...cells.slice(0, at), ...cells.slice(at)];
      // handled below by index shift map
      const raw = {};
      for (const [field, idx] of fieldIndex) {
        raw[field] = (idx < at ? cells[idx] : cells[idx + 1]) ?? "";
      }
      raw.asin = cells[at] ?? "";
      if (!String(raw.title || "").trim()) {
        skipped++;
        continue;
      }
      entries.push(normalizeEntry(raw, { source, formatHint }));
      continue;
    }
    if (cells.length !== header.length) ragged++;
    const raw = {};
    for (const [field, idx] of fieldIndex) {
      raw[field] = cells[idx] ?? "";
    }
    if (!String(raw.title || "").trim()) {
      skipped++;
      continue;
    }
    entries.push(normalizeEntry(raw, { source, formatHint }));
  }

  if (unknown.length) issues.push(`Ignored unrecognized columns: ${unknown.join(", ")}.`);
  if (ragged) issues.push(`${ragged} row(s) had a different number of fields than the header; missing fields were left blank and extra fields ignored.`);
  const present = new Set(fieldIndex.keys());
  const missingCore = ["title", "studio", "country", "year", "genre", "runtime", "format", "cover", "price"].filter((f) => !present.has(f));
  if (missingCore.includes("genre")) issues.push("No Genre column — genre filters and charts will stay empty until you import one or edit titles.");
  if (missingCore.includes("year")) issues.push("No film Year column — decade charts fall back to the disc release date where available.");
  if (missingCore.includes("runtime")) issues.push("No Runtime column — total runtime cannot include these titles yet.");
  return {
    entries,
    skipped,
    warnings: issues,
    unknownColumns: unknown,
    mappedColumns: [...present],
    missingCore,
    sourceKind: detectTmdbExportHeaders(header) ? "tmdb-export" : "collection",
    formatHint,
  };
}

export function parseCsvText(text, opts) {
  return recordsFromRows(parseCsvRows(text), opts);
}

function escapeCsvCell(value) {
  const s = value == null ? "" : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Export. Prices are omitted entirely unless includePrices is explicitly true. */
export function entriesToCsv(entries, { includePrices = false } = {}) {
  const columns = [
    "Title", "Studio", "Country code", "Format", "Year", "Release date",
    "Genre", "Director", "Runtime", "Rating", "Cover URL", "Casing", "Slipcover",
    "Blu-ray discs", "DVD discs", "Digital copy", "Date added", "Watched",
    "Comment", "My note", "EAN", "UPC", "ASIN",
  ];
  if (includePrices) columns.push("Price", "Price comment", "Retailer");
  const lines = [columns.join(",")];
  for (const e of entries) {
    const row = [
      escapeCsvCell(e.title),
      escapeCsvCell(e.studio),
      escapeCsvCell(e.country),
      escapeCsvCell(e.format),
      escapeCsvCell(e.year ?? ""),
      escapeCsvCell(e.releaseDate),
      escapeCsvCell((e.genres || []).join("; ")),
      escapeCsvCell(e.director),
      escapeCsvCell(e.runtime ?? ""),
      escapeCsvCell(e.rating ?? ""),
      escapeCsvCell(e.cover),
      escapeCsvCell(e.casing),
      escapeCsvCell(e.slipcover ? 1 : 0),
      escapeCsvCell(e.discs?.bluray ?? 0),
      escapeCsvCell(e.discs?.dvd ?? 0),
      escapeCsvCell(e.discs?.digital ?? 0),
      escapeCsvCell(e.dateAdded),
      escapeCsvCell(e.watched ? 1 : 0),
      escapeCsvCell(e.comment),
      escapeCsvCell(e.personalNote),
      escapeCsvCell(e.ean),
      escapeCsvCell(e.upc),
      escapeCsvCell(e.asin),
    ];
    if (includePrices) {
      row.push(
        escapeCsvCell(e.price == null ? "" : String(e.price)),
        escapeCsvCell(e.priceComment),
        escapeCsvCell(e.retailer),
      );
    }
    lines.push(row.join(","));
  }
  return lines.join("\r\n") + "\r\n";
}
