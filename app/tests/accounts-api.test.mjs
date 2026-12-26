// /api/state verified-viewer behaviour against local PGlite with the
// SIMULATED dev viewer (no CURSOR_APP_ID): PUT/GET round-trips this
// viewer's document only, the response carries display fields chosen
// by the server (never sub/token), and a TMDB token smuggled in the
// body is stripped before storage.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BLURAY_PGLITE_DIR = mkdtempSync(join(tmpdir(), "bluray-accounts-"));
delete process.env.DATABASE_URL;
delete process.env.CURSOR_APP_ID;
delete process.env.VERCEL;

const { GET, PUT } = await import("../api/state.js");

const req = (method, body) => new Request("http://localhost/api/state", {
  method,
  headers: body ? { "content-type": "application/json" } : undefined,
  body: body ? JSON.stringify(body) : undefined,
});

test("verified GET before any save: empty document + sanitized viewer fields", async () => {
  const res = await GET(req("GET"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.state, null);
  assert.equal(body.anonymous, undefined);
  assert.equal(body.viewer.name, "Dev Viewer");
  assert.equal(body.viewer.kind, "person");
  assert.deepEqual(Object.keys(body.viewer).sort(), ["email", "kind", "name", "provider"]);
  assert.equal(body.viewer.provider, "grok");
  assert.equal(body.auth.google, false, "no Google credentials bound in tests");
  assert.equal(JSON.stringify(body).includes("user:dev"), false, "sub is never sent to the browser");
});

test("PUT then GET round-trips only this viewer's document; TMDB token stripped", async () => {
  const put = await PUT(req("PUT", {
    state: { collection: [{ id: "mine-1", title: "My Film" }], tmdbToken: "should-not-stick", favourites: [] },
    schemaVersion: 1,
  }));
  assert.equal(put.status, 200);
  const res = await GET(req("GET"));
  const body = await res.json();
  assert.deepEqual(body.state.collection.map((e) => e.id), ["mine-1"]);
  assert.equal("tmdbToken" in body.state, false);
  assert.equal(JSON.stringify(body).includes("should-not-stick"), false);
});
