import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const header = html.slice(0, html.indexOf("</header>"));
const settingsStart = html.indexOf('id="view-settings"');
const settingsSection = html.slice(settingsStart, html.indexOf("</section>", settingsStart));

test("Settings is its own tab/page; no settings controls remain in the header", () => {
  assert.ok(html.includes('id="tab-settings"'), "Settings tab exists in main nav");
  assert.ok(html.includes('data-tab="settings"'));
  assert.ok(html.includes('id="view-settings"'), "Settings page section exists");
  assert.ok(!header.includes("show-prices"), "show-prices must not be in the header");
  assert.ok(!header.includes("price-toggle"));
  assert.ok(!header.includes("settings-btn"), "no gear-popup button in header");
  assert.ok(!header.includes("settings-panel"), "no settings panel in header");
  assert.ok(!html.includes('id="settings-btn"'), "gear button fully removed");
  assert.ok(!html.includes('id="settings-panel"'), "old popup panel id removed");
});

test("Show prices lives only on the Settings page, next to the currency selector", () => {
  const occurrences = html.split('id="show-prices"').length - 1;
  assert.equal(occurrences, 1);
  assert.ok(settingsSection.includes('id="show-prices"'));
  assert.ok(settingsSection.indexOf('id="show-prices"') < settingsSection.indexOf('id="currency-select"'), "toggle sits next to (before) the currency selector");
});

test("Settings page hosts TMDB enrichment and Share controls", () => {
  for (const id of ["tmdb-token-input", "tmdb-save-btn", "tmdb-enrich-btn", "tmdb-clear-cache-btn", "share-download-btn", "share-include-prices", "share-include-notes"]) {
    assert.ok(settingsSection.includes(`id="${id}"`), `${id} on Settings page`);
  }
});

test("All imports live on the Settings page; Library/Stats keep only Import… navigation", () => {
  const librarySection = html.slice(html.indexOf('id="view-library"'), html.indexOf('id="view-stats"'));
  assert.ok(!librarySection.includes('type="file"'), "no file picker in Library");
  assert.ok(!librarySection.includes('id="import-panel"'), "old Library import panel removed");
  assert.ok(!librarySection.includes('id="dropzone"'), "no dropzone in Library");
  assert.ok(librarySection.includes('data-action="goto-imports"'), "Library has Import… navigation button");
  for (const id of ["imports-settings", "collection-import-settings", "lb-import-settings", "share-import-settings", "file-input", "lb-file-input", "share-file-input", "import-preview", "lb-preview"]) {
    assert.ok(settingsSection.includes(`id="${id}"`), `${id} on Settings page (Imports)`);
  }
  const fileInputs = [...html.matchAll(/<input type="file" id="([^"]+)"/g)].map((m) => m[1]);
  // The three Settings import pickers are the only DATA-import inputs. The
  // one other file input is the profile-picture picker in the Home
  // edit-profile form — a photo, never routed into any import pipeline.
  assert.deepEqual(
    fileInputs.filter((id) => id !== "avatar-file").sort(),
    ["file-input", "lb-file-input", "share-file-input"],
    "exactly the three Settings import pickers exist",
  );
  assert.ok(fileInputs.includes("avatar-file"), "profile-picture picker exists (not an import)");
  for (const m of html.matchAll(/<input type="file" id="([^"]+)"/g)) {
    if (m[1] === "avatar-file") continue;
    assert.ok(m.index > settingsStart, `${m[1]} is inside the Settings page`);
  }
  assert.ok(!html.includes('id="import-panel"'), "no import panel anywhere outside Settings");
  assert.ok(html.includes("never scrapes blu-ray.com"), "no-scraping guidance kept with Settings imports");
  assert.ok(html.includes("Export as CSV instead"), "own-account export guidance kept with Settings imports");
});

test("Stats-rendered Letterboxd section contains no import picker, only navigation", () => {
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const start = main.indexOf("function letterboxdSectionHTML()");
  const end = main.indexOf("function renderStats()", start);
  const sectionFn = main.slice(start, end);
  assert.ok(!sectionFn.includes('type="file"'), "no file input rendered into Stats");
  assert.ok(!sectionFn.includes("lb-dropzone"), "no dropzone rendered into Stats");
  assert.ok(!sectionFn.includes("lb-file-input"), "no LB picker rendered into Stats");
  assert.ok(sectionFn.includes('data-action="goto-imports"'), "Stats Letterboxd section links to Settings imports");
  assert.ok(main.includes('case "goto-imports"'), "goto-imports navigation handled");
  assert.ok(!main.includes("import-panel"), "no code targets the removed Library import panel");
});

test("Settings page keeps the no-conversion help text", () => {
  assert.ok(html.includes("no conversion is ever applied"));
});

test("import guidance present; no network scraping of blu-ray.com in shipped code", async () => {
  assert.ok(html.includes("never scrapes blu-ray.com"));
  assert.ok(html.includes("Export as CSV instead"));
  const code = [
    "../src/main.js", "../src/lib/model.js", "../src/lib/csv.js",
    "../src/lib/stats.js", "../src/lib/letterboxd.js", "../src/lib/categories.js",
    "../src/lib/tmdb.js", "../src/lib/share.js",
  ].map((p) => readFileSync(new URL(p, import.meta.url), "utf8")).join("\n");
  assert.ok(!/fetch\([^)]*blu-ray/i.test(code), "app must not fetch blu-ray.com");
  assert.ok(!/scrape/i.test(code.replace("never scrapes", "")), "no scraping code paths");
});
