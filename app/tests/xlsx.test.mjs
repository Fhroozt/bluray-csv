import { test } from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { parseXlsxBuffer } from "../src/lib/xlsx.js";

test(".xlsx import parses headers, numbers and renamed columns", () => {
  const ws = XLSX.utils.aoa_to_sheet([
    ["Title", "Studio", "Country", "Year", "Genre", "Runtime", "Price", "Format"],
    ["Sheet Film 4K", "Radiance", "UK", 1972, "Crime", 120, 45, "4K UHD"],
    ["Second Film", "Arrow", "SE", 1999, "Comedy", 95, 12, "Blu-ray"],
    ["", "No title row", "SE", 2000, "", "", "", ""],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Collection");
  const buffer = XLSX.write(wb, { type: "array", bookType: "xlsx" });

  const { entries, skipped } = parseXlsxBuffer(buffer, { source: "import" });
  assert.equal(entries.length, 2);
  assert.equal(skipped, 1);
  assert.equal(entries[0].title, "Sheet Film 4K");
  assert.equal(entries[0].format, "4K UHD");
  assert.equal(entries[0].year, 1972);
  assert.deepEqual(entries[0].genres, ["Crime"]);
  assert.equal(entries[0].runtime, 120);
  assert.equal(entries[0].price, 45);
  assert.equal(entries[1].studio, "Arrow");
});
