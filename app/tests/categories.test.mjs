import { test } from "node:test";
import assert from "node:assert/strict";
import { dedupeKey } from "../src/lib/model.js";
import { DEFAULT_HOME_SECTIONS, DEFAULT_STAT_VISIBILITY } from "../src/lib/stats.js";
import { createCategory, deleteCategory, isMember, renameCategory, resolveCategoryEntries, toggleMembership } from "../src/lib/categories.js";

test("defaults preserve the original Home layout (everything shown)", () => {
  assert.deepEqual(DEFAULT_HOME_SECTIONS, {
    statChips: true, favourites: true, letterboxd: true, boxSets: true,
    byRating: true, oldest: true, longest: true, lastAdded: true, recentReleases: true,
  });
  for (const v of Object.values(DEFAULT_STAT_VISIBILITY)) assert.equal(v, true);
  assert.ok(DEFAULT_STAT_VISIBILITY.titles && DEFAULT_STAT_VISIBILITY.runtimes !== false);
});

test("category create/rename/delete with validation; deleting never deletes titles", () => {
  const entries = [{ id: "d-1", title: "Arrival 4K", ean: "111" }];
  const created = createCategory("  Saturday night  ", []);
  assert.equal(created.category.name, "Saturday night");
  assert.equal(created.category.id, "saturday-night");
  assert.equal(createCategory("saturday NIGHT", [created.category]).error.includes("already exists"), true);
  assert.ok(createCategory("   ", []).error);
  const renamed = renameCategory([created.category], created.category.id, "Weekend");
  assert.equal(renamed.categories[0].name, "Weekend");
  assert.ok(renameCategory([created.category], created.category.id, "").error);
  const members = toggleMembership({}, created.category.id, dedupeKey(entries[0]), true);
  const deleted = deleteCategory([created.category], members, created.category.id);
  assert.deepEqual(deleted.categories, []);
  assert.deepEqual(deleted.members, {});
  assert.equal(entries.length, 1); // titles untouched
  assert.equal(entries[0].title, "Arrival 4K");
});

test("membership is independent per category and keyed stably across re-import", () => {
  const before = { id: "d-old", title: "Arrival 4K", studio: "Paramount", ean: "111", releaseDate: "" };
  const afterReimport = { id: "d-new", title: "Arrival 4K", studio: "Paramount", ean: "111", releaseDate: "" };
  let members = toggleMembership({}, "fav-list", dedupeKey(before), true);
  members = toggleMembership(members, "other", dedupeKey(before), false);
  assert.equal(isMember(members, "fav-list", dedupeKey(afterReimport)), true); // same EAN key, new id
  assert.equal(isMember(members, "other", dedupeKey(afterReimport)), false);
  const resolved = resolveCategoryEntries([afterReimport], members["fav-list"], dedupeKey);
  assert.equal(resolved[0].id, "d-new");
  // Removing from one category leaves the other untouched.
  members = toggleMembership(members, "fav-list", dedupeKey(afterReimport), false);
  assert.equal(isMember(members, "fav-list", dedupeKey(afterReimport)), false);
});
