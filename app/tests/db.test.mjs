// Server DB module against local PGlite: migration auto-applies, rows are
// per-owner isolated, and the upsert replaces a viewer's document atomically.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BLURAY_PGLITE_DIR = mkdtempSync(join(tmpdir(), "bluray-pglite-"));
delete process.env.DATABASE_URL;
delete process.env.CURSOR_APP_ID;

const { sql } = await import("../server/db.js");

const UPSERT = `insert into viewer_state (owner_sub, state_json, schema_version, updated_at)
  values ($1, $2::jsonb, $3, now())
  on conflict (owner_sub) do update
    set state_json = excluded.state_json, schema_version = excluded.schema_version, updated_at = now()
  returning updated_at`;

test("migration creates viewer_state and documents stay per-viewer isolated", async () => {
  await sql(UPSERT, ["user:alice", JSON.stringify({ collection: [{ id: "a1" }] }), 1]);
  await sql(UPSERT, ["user:bob", JSON.stringify({ collection: [{ id: "b1" }, { id: "b2" }] }), 1]);
  const alice = await sql("select state_json from viewer_state where owner_sub = $1", ["user:alice"]);
  const bob = await sql("select state_json from viewer_state where owner_sub = $1", ["user:bob"]);
  assert.equal(alice.length, 1);
  assert.equal(bob.length, 1);
  assert.deepEqual(alice[0].state_json.collection.map((e) => e.id), ["a1"]);
  assert.deepEqual(bob[0].state_json.collection.map((e) => e.id), ["b1", "b2"]);
});

test("upsert replaces only that viewer's document", async () => {
  await sql(UPSERT, ["user:alice", JSON.stringify({ collection: [], favourites: ["a1"] }), 1]);
  const alice = await sql("select state_json from viewer_state where owner_sub = $1", ["user:alice"]);
  const bob = await sql("select state_json from viewer_state where owner_sub = $1", ["user:bob"]);
  assert.deepEqual(alice[0].state_json.favourites, ["a1"]);
  assert.equal(bob[0].state_json.collection.length, 2);
});
