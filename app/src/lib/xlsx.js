// .xlsx import via SheetJS. The first worksheet is read as rows of raw
// cell values, then fed through the same tolerant recordsFromRows() path
// as CSV, so header mapping / ragged rows behave identically.

import * as XLSX from "xlsx";
import { recordsFromRows } from "./csv.js";

export function cellToString(value) {
  if (value == null) return "";
  if (value instanceof Date) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  return String(value);
}

export function workbookRows(workbook) {
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new Error("The workbook has no sheets.");
  const sheet = workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: true });
  return rows.map((row) => (Array.isArray(row) ? row.map(cellToString) : []));
}

export function parseXlsxBuffer(buffer, opts) {
  const workbook = XLSX.read(buffer, { type: "array", cellDates: true });
  return recordsFromRows(workbookRows(workbook), opts);
}
