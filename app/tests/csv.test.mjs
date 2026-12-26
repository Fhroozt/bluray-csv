import { test } from "node:test";
import assert from "node:assert/strict";
import { entriesToCsv, parseCsvText, parseCsvRows } from "../src/lib/csv.js";
import { addedTimeMs, DEFAULT_CURRENCY, formatPrice, normalizeCurrency, parseDateMs, parsePrice } from "../src/lib/model.js";

// Synthetic sample in the real blu-ray.com column layout (quotes, commas in titles).
const BLURAY_CSV = `Title,Studio,Country code,UPC,EAN,ASIN,Release date,Slipcover,Casing,Memorabilia,Blu-ray discs,DVD discs,Digital copy,Date added,Watched,Comment,Retailer,Price,Price comment
"Arrival 4K","Universal Sony",SE,,7330031000582,,April 17 2017,0,Standard Blu-ray case,0,2,0,0,November 27 2026,0,,,SEK199,
"Amelie","Curzon Film World",UK,,5021866058429,B0H1N18DF2,September 28 2026,1,Custom,1,1,0,0,November 25 2026,0,,,£599,
"Some, Comma Title","Studio; With Semicolon",US,085391161035,0085391161035,B000Q6GX5Y,July 31 2007,0,Standard,0,1,0,0,June 6 2026,1,Hello,,"€1,759",note
`;

// Legacy blu-ray.com bug: header omits ASIN, rows carry it between EAN and Release date.
const LEGACY_CSV = `Title,Studio,Country code,UPC,EAN,Release date,Slipcover,Casing,Memorabilia,Blu-ray discs,DVD discs,Digital copy,Date added,Watched,Comment,Retailer,Price,Price comment
"1917 4K","Universal Studios",FR,,5053083252212,B0B4B4LG4J,June 24 2020,0,Standard Blu-ray case,0,1,0,0,July 2 2026,0,,,€150,
`;

test("parses a blu-ray.com-shaped CSV to the expected count and fields", () => {
  const { entries, skipped } = parseCsvText(BLURAY_CSV);
  assert.equal(skipped, 0);
  assert.equal(entries.length, 3);
  const arrival = entries[0];
  assert.equal(arrival.title, "Arrival 4K");
  assert.equal(arrival.filmTitle, "Arrival");
  assert.equal(arrival.format, "4K UHD");
  assert.equal(arrival.studio, "Universal Sony");
  assert.equal(arrival.country, "SE");
  assert.equal(arrival.releaseDate, "April 17 2017");
  assert.equal(arrival.releaseYear, 2017);
  assert.equal(arrival.price, 199);
  assert.equal(entries[1].asin, "B0H1N18DF2");
  assert.equal(entries[1].slipcover, true);
  assert.equal(entries[2].title, "Some, Comma Title");
  assert.equal(entries[2].watched, true);
  assert.equal(entries[2].price, 1759);
});

test("aligns the ASIN-bug rows when the header is missing ASIN", () => {
  const { entries } = parseCsvText(LEGACY_CSV);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].asin, "B0B4B4LG4J");
  assert.equal(entries[0].releaseDate, "June 24 2020");
  assert.equal(entries[0].format, "4K UHD");
  assert.equal(entries[0].price, 150);
});

test("tolerates leading-space headers, unknown and missing columns, ragged rows", () => {
  const text = `Title, Studio, Mystery Column, Year, Genre\n"Only Film",Some Studio,zzz,1999,Drama; Comedy\nShort Row,Studio X\n,No title here,,,`;
  const { entries, skipped, unknownColumns } = parseCsvText(text);
  assert.equal(entries.length, 2);
  assert.equal(skipped, 1);
  assert.deepEqual(unknownColumns, ["Mystery Column"]);
  assert.equal(entries[0].year, 1999);
  assert.deepEqual(entries[0].genres, ["Drama", "Comedy"]);
  assert.equal(entries[0].studio, "Some Studio");
  assert.equal(entries[1].title, "Short Row");
  assert.equal(entries[1].year, null);
});

test("sniffs semicolon-delimited European Excel CSVs", () => {
  const rows = parseCsvRows("Title;Studio;Year\nTitel;Studio B;2001");
  assert.deepEqual(rows[0], ["Title", "Studio", "Year"]);
  const { entries } = parseCsvText("Title;Studio;Year\nTitel;Studio B;2001");
  assert.equal(entries[0].studio, "Studio B");
  assert.equal(entries[0].year, 2001);
});

test("flexible header renames map onto canonical fields", () => {
  const text = `Film,Publisher,Region,Released (film),Poster URL,Purchase price,Running time\n"My Film","My Publisher",UK,2016,https://example.com/p.jpg,42,116`;
  const { entries } = parseCsvText(text);
  assert.equal(entries[0].title, "My Film");
  assert.equal(entries[0].studio, "My Publisher");
  assert.equal(entries[0].country, "UK");
  assert.equal(entries[0].year, 2016);
  assert.equal(entries[0].cover, "https://example.com/p.jpg");
  assert.equal(entries[0].price, 42);
  assert.equal(entries[0].runtime, 116);
});

test("rejects dangerous cover schemes but keeps http(s)", () => {
  const { entries } = parseCsvText(`Title,Cover\nEvil,javascript:alert(1)\nGood,https://example.com/a.jpg`);
  assert.equal(entries[0].cover, "");
  assert.equal(entries[1].cover, "https://example.com/a.jpg");
});

test("parsePrice disregards currency symbols and separators", () => {
  assert.equal(parsePrice("£849"), 849);
  assert.equal(parsePrice("SEK6"), 6);
  assert.equal(parsePrice("€1,759"), 1759);
  assert.equal(parsePrice("849,00"), 849);
  assert.equal(parsePrice(""), null);
  assert.equal(parsePrice(null), null);
});

test("parsePrice strips ANY currency and handles real-world formats (synthetic values)", () => {
  // Patterns seen in a real blu-ray.com export: £/SEK/€/$ prefixes, mixed in one file.
  assert.equal(parsePrice("£123"), 123);
  assert.equal(parsePrice("SEK45"), 45);
  assert.equal(parsePrice("€678"), 678);
  assert.equal(parsePrice("$90"), 90);
  assert.equal(parsePrice("USD 1,299.00"), 1299);
  assert.equal(parsePrice("SEK 1 099"), 1099); // space thousands
  assert.equal(parsePrice("1 099,00 kr"), 1099); // space thousands + decimal comma + suffix
  assert.equal(parsePrice("249,50 kr"), 249.5);
  assert.equal(parsePrice("109:-"), 109); // Swedish cash notation
  assert.equal(parsePrice("1.099,00"), 1099); // European dot thousands
  assert.equal(parsePrice("1.099"), 1099);
  assert.equal(parsePrice("1,099,00"), 1099);
  assert.equal(parsePrice("49,99 €"), 49.99);
  assert.equal(parsePrice("kr 75"), 75);
  assert.equal(parsePrice("SEK"), null);
  assert.equal(parsePrice("£"), null);
});

test("mixed-currency Price column imports every row's amount as a plain number", () => {
  const text = `Title,Price\nA,"£123"\nB,"SEK 1 099"\nC,"249,50 kr"\nD,"€75"\nE,"$1,299.00"\nF,`;
  const { entries } = parseCsvText(text);
  assert.deepEqual(entries.map((e) => e.price), [123, 1099, 249.5, 75, 1299, null]);
});

test("export omits prices unless explicitly opted in", () => {
  const { entries } = parseCsvText(BLURAY_CSV);
  const without = entriesToCsv(entries);
  assert.ok(!without.includes("Price"));
  assert.ok(!without.includes("849") && !without.includes("1759"));
  const withPrices = entriesToCsv(entries, { includePrices: true });
  assert.ok(withPrices.includes("Price"));
  assert.ok(withPrices.includes("1759"));
  // round-trip: exported CSV imports back to the same count
  assert.equal(parseCsvText(without).entries.length, 3);
});

test("parseDateMs parses collection dates chronologically, not alphabetically", () => {
  const oct = parseDateMs("October 9 2023");
  const nov = parseDateMs("November 10 2025");
  assert.ok(oct < nov);
  assert.equal(parseDateMs("6 June 2022"), parseDateMs("June 6 2022"));
  assert.equal(parseDateMs("2022-06-06"), parseDateMs("June 6 2022"));
  assert.equal(parseDateMs("06.06.2022"), parseDateMs("June 6 2022"));
  assert.equal(parseDateMs("not a date"), null);
  assert.equal(parseDateMs(""), null);
});

test("addedTimeMs prefers Date added, falls back to internal addedAt", () => {
  assert.equal(
    addedTimeMs({ dateAdded: "June 6 2022", addedAt: "2026-01-01T00:00:00.000Z" }),
    parseDateMs("June 6 2022"),
  );
  assert.equal(
    addedTimeMs({ dateAdded: "", addedAt: "2026-01-01T00:00:00.000Z" }),
    parseDateMs("2026-01-01T00:00:00.000Z"),
  );
  assert.equal(addedTimeMs({ dateAdded: "", addedAt: null }), null);
});

test("currency setting: SEK default, unknown codes normalised, formatting follows selection", () => {
  assert.equal(DEFAULT_CURRENCY, "SEK");
  assert.equal(normalizeCurrency(undefined), "SEK");
  assert.equal(normalizeCurrency("usd"), "USD");
  assert.equal(normalizeCurrency("XXX"), "SEK");
  const sek = formatPrice(1759, "SEK");
  const usd = formatPrice(1759, "USD");
  const eur = formatPrice(1759, "EUR");
  const gbp = formatPrice(1759, "GBP");
  assert.ok(sek.includes("759") && /kr|SEK/.test(sek), sek);
  assert.ok(usd.includes("$") && usd.includes("1,759"), usd);
  assert.ok(eur.includes("€"), eur);
  assert.ok(gbp.includes("£"), gbp);
  assert.notEqual(sek, usd);
  // No conversion: the same plain number formats in every currency.
  assert.equal(formatPrice(425, "SEK").replace(/[^0-9]/g, ""), "425");
  assert.equal(formatPrice(425, "USD").replace(/[^0-9]/g, ""), "425");
});

test("personal note is distinct from blu-ray.com Comment and round-trips via CSV", () => {
  const text = `Title,Studio,Comment,My note\n"Note Film","Studio","Official comment text","Bought in Stockholm — love it"`;
  const { entries } = parseCsvText(text);
  assert.equal(entries[0].comment, "Official comment text");
  assert.equal(entries[0].personalNote, "Bought in Stockholm — love it");
  const exported = entriesToCsv(entries);
  assert.ok(exported.includes("My note"));
  const round = parseCsvText(exported).entries[0];
  assert.equal(round.comment, "Official comment text");
  assert.equal(round.personalNote, "Bought in Stockholm — love it");
  // Header aliases: Description / Personal note map to personalNote, never to comment.
  const alias = parseCsvText(`Title,Description\n"Alias Film","Why I like it"`).entries[0];
  assert.equal(alias.personalNote, "Why I like it");
  assert.equal(alias.comment, "");
});
