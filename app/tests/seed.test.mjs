import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeStats } from "../src/lib/stats.js";

const seedText = readFileSync(new URL("../src/seed.json", import.meta.url), "utf8");
const seed = JSON.parse(seedText);

test("seed holds the full example collection (169 titles)", () => {
  assert.equal(seed.count, 169);
  assert.equal(seed.items.length, 169);
});

test("seed has every purchase price stripped (hard privacy rule)", () => {
  for (const item of seed.items) {
    assert.equal(item.price, null, `${item.title} carries a price in the published seed`);
  }
  // No currency amounts anywhere in the shipped file.
  assert.ok(!/[£€]/.test(seedText), "seed contains currency symbols");
  assert.ok(!/"price":\s*[0-9]/.test(seedText), "seed contains a numeric price");
});

test("seed favourites all exist; ids are unique; formats are sane", () => {
  const ids = new Set(seed.items.map((i) => i.id));
  assert.equal(ids.size, seed.items.length);
  for (const id of seed.favouriteIds) assert.ok(ids.has(id), `favourite ${id} missing from items`);
  assert.ok(seed.favouriteIds.length >= 1);
  for (const item of seed.items) assert.ok(["Blu-ray", "4K UHD", "DVD", "Other"].includes(item.format));
});

test("stats on the seed are internally consistent and price-free", () => {
  const stats = computeStats(seed.items, { showPrices: false });
  assert.equal(stats.total, 169);
  assert.equal(stats.price, null);
  assert.equal(stats.byFormat.reduce((s, f) => s + f.count, 0), 169);
  assert.ok(stats.filmYearSpan && stats.filmYearSpan.min < stats.filmYearSpan.max);
  assert.ok(stats.runtime.covered > 100);
});

test("seed carries Date added for 168 of 169 titles; last added is La La Land 4K", async () => {
  const { addedTimeMs } = await import("../src/lib/model.js");
  const { suggestions } = await import("../src/lib/stats.js");
  const covered = seed.items.filter((i) => addedTimeMs(i) != null);
  assert.equal(covered.length, 168); // honest coverage: one export row has no Date added
  const s = suggestions(seed.items, []);
  assert.equal(s.lastAdded[0].title, "La La Land 4K"); // Date added Dec 18 2026 — latest join date in the export
  assert.ok(s.lastAdded.every((e) => addedTimeMs(e) != null));
});
