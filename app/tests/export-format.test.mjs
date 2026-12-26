// tmdbID/imdbID export files (bluray.csv / 4k.csv shape) — synthetic fixtures
// mirroring the real headers, no personal values.
import test from "node:test";
import assert from "node:assert/strict";
import { parseCsvText, detectTmdbExportHeaders } from "../src/lib/csv.js";
import {
  emptyEntry,
  findExistingEntry,
  formatHintFromFileName,
  mergeImportedInto,
  normalizeEntry,
} from "../src/lib/model.js";

const HEADER = "tmdbID,imdbID,Title,Year,Directors,Review";
const BD_CSV = [
  HEADER,
  "101,tt0000001,Synthetic Film One,2001,Director Alpha,",
  "102,tt0000002,Synthetic Film Two,2002,\"Director Beta, Director Gamma\",A short owned review",
].join("\n");
const UHD_CSV = [
  HEADER,
  "101,tt0000001,Synthetic Film One,2001,Director Alpha,",
  "103,tt0000003,Synthetic Film Three,2003,Director Delta,",
].join("\n");

test("formatHintFromFileName: 4k/uhd tokens win, bluray second, else none", () => {
  assert.equal(formatHintFromFileName("bluray(1).csv"), "Blu-ray");
  assert.equal(formatHintFromFileName("4k(2).csv"), "4K UHD");
  assert.equal(formatHintFromFileName("output/4k.csv"), "4K UHD");
  assert.equal(formatHintFromFileName("output/under-100-minutes.csv"), "");
  assert.equal(formatHintFromFileName("my UHD picks.csv"), "4K UHD");
  assert.equal(formatHintFromFileName("collection.csv"), "");
});

test("detectTmdbExportHeaders matches the exact export signature only", () => {
  assert.equal(detectTmdbExportHeaders(["tmdbID", "imdbID", "Title", "Year", "Directors", "Review"]), true);
  assert.equal(detectTmdbExportHeaders(["Title", "Studio", "UPC", "Release date"]), false);
  assert.equal(detectTmdbExportHeaders(["tmdbID", "Title", "Year"]), false);
});

test("tmdb-export CSV maps every column (ids, year, directors, review->comment)", () => {
  const { entries, sourceKind, unknownColumns } = parseCsvText(BD_CSV, { source: "import", formatHint: "Blu-ray" });
  assert.equal(sourceKind, "tmdb-export");
  assert.deepEqual(unknownColumns, []);
  assert.equal(entries.length, 2);
  const [one, two] = entries;
  assert.equal(one.title, "Synthetic Film One");
  assert.equal(one.year, 2001);
  assert.equal(one.tmdbId, 101);
  assert.equal(one.imdbId, "tt0000001");
  assert.equal(one.director, "Director Alpha");
  assert.equal(one.format, "Blu-ray");
  assert.equal(one.formatSource, "filename");
  assert.equal(two.director, "Director Beta, Director Gamma");
  assert.equal(two.comment, "A short owned review");
  assert.equal(one.comment, "");
  // No price/date/studio columns exist in this format:
  assert.equal(one.price, null);
  assert.equal(one.studio, "");
  assert.equal(one.addedAt, null);
});

test("format derivation: 4k filename hint, title suffix beats hint, default Blu-ray", () => {
  const uhd = parseCsvText(UHD_CSV, { formatHint: formatHintFromFileName("4k(2).csv") });
  assert.ok(uhd.entries.every((e) => e.format === "4K UHD" && e.formatSource === "filename"));
  const suffixed = parseCsvText(`${HEADER}\n104,tt0000004,Movie Five 4K,2005,Director Epsilon,`, { formatHint: "Blu-ray" });
  assert.equal(suffixed.entries[0].format, "4K UHD");
  assert.equal(suffixed.entries[0].formatSource, "title");
  const plain = parseCsvText(BD_CSV, {});
  assert.equal(plain.entries[0].format, "Blu-ray");
  assert.equal(plain.entries[0].formatSource, "default");
});

const entry = (over) => ({ ...emptyEntry(), title: "Synthetic Film One", year: 2001, ...over });

test("BD vs 4K editions of one film do not merge when both formats are strong", () => {
  const bd = entry({ id: "bd1", format: "Blu-ray", formatSource: "filename" });
  const uhdItem = entry({ format: "4K UHD", formatSource: "filename" });
  assert.equal(findExistingEntry(uhdItem, [bd], new Set()), null);
  const bdItem = entry({ format: "Blu-ray", formatSource: "filename" });
  const uhd = entry({ id: "uhd1", format: "4K UHD", formatSource: "filename" });
  assert.equal(findExistingEntry(bdItem, [uhd], new Set()), null);
  // Same-format strong still matches:
  assert.equal(findExistingEntry(entry({ format: "4K UHD", formatSource: "filename" }), [uhd], new Set())?.id, "uhd1");
});

test("weak/default stored format still matches and upgrades on merge", () => {
  const prev = entry({ id: "p1", format: "Blu-ray", formatSource: "default" });
  const item = entry({ format: "4K UHD", formatSource: "filename", imdbId: "tt0000001" });
  assert.equal(findExistingEntry(item, [prev], new Set())?.id, "p1");
  const merged = mergeImportedInto(prev, item);
  assert.equal(merged.format, "4K UHD");
  assert.equal(merged.formatSource, "filename");
  assert.equal(merged.imdbId, "tt0000001");
});

test("merge-preserve on re-import: enrichment, notes, review-blank never erases", () => {
  const prev = entry({
    id: "p2", runtime: 121, cover: "https://img.example/p.jpg", genres: ["Drama"],
    personalNote: "keep me", comment: "original comment", director: "Director Alpha",
    tmdbId: 999, addedAt: "2024-01-05T00:00:00.000Z", favouriteIds: undefined,
  });
  const item = entry({
    format: "Blu-ray", formatSource: "filename", director: "Director Alpha",
    tmdbId: 101, imdbId: "tt0000001", comment: "", // Review blank in file
  });
  const merged = mergeImportedInto(prev, item);
  assert.equal(merged.runtime, 121);
  assert.equal(merged.cover, "https://img.example/p.jpg");
  assert.deepEqual(merged.genres, ["Drama"]);
  assert.equal(merged.personalNote, "keep me");
  assert.equal(merged.comment, "original comment");
  assert.equal(merged.addedAt, "2024-01-05T00:00:00.000Z");
  assert.equal(merged.tmdbId, 999, "stored TMDB id is never overwritten by an import");
  assert.equal(merged.imdbId, "tt0000001", "missing IMDb id is adopted from the file");
  // And a filled Review lands on a comment-less entry via the same merge:
  const filled = mergeImportedInto(entry({ id: "p3" }), entry({ comment: "from review" }));
  assert.equal(filled.comment, "from review");
});

test("normalizeEntry: explicit Format column beats filename hint", () => {
  const e = normalizeEntry(
    { title: "Synthetic", format: "DVD", tmdbId: "7" },
    { source: "import", formatHint: "4K UHD" },
  );
  assert.equal(e.format, "DVD");
  assert.equal(e.formatSource, "column");
  assert.equal(e.tmdbId, 7);
});
