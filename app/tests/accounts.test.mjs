// Per-viewer account boot resolution: a verified new viewer starts
// empty (never seed/hosted), anonymous never gets a collection, and
// the legacy local-only paths are unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveInitialMode } from "../src/lib/accounts.js";

test("verified viewer with no saved document starts EMPTY (not seed, not hosted)", () => {
  assert.equal(resolveInitialMode({ dbMode: true, hasStored: false, hasHosted: true }), "empty");
  assert.equal(resolveInitialMode({ dbMode: true, hasStored: false, hasHosted: false }), "empty");
});

test("verified viewer with a saved document boots stored, whatever the mode", () => {
  assert.equal(resolveInitialMode({ dbMode: true, hasStored: true }), "stored");
  assert.equal(resolveInitialMode({ dbMode: false, hasStored: true }), "stored");
});

test("anonymous visitors never resolve to a collection boot", () => {
  assert.equal(resolveInitialMode({ anonymous: true, hasStored: false, hasHosted: true }), "anonymous");
  assert.equal(resolveInitialMode({ anonymous: true, dbMode: true, hasStored: false }), "anonymous");
});

test("local-only legacy first runs are unchanged (hosted, else seed)", () => {
  assert.equal(resolveInitialMode({ dbMode: false, hasHosted: true }), "hosted");
  assert.equal(resolveInitialMode({ dbMode: false, hasHosted: false }), "seed");
  assert.equal(resolveInitialMode({}), "seed");
});
