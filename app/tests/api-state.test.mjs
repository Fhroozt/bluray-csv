// /api/state route behaviour with NO verified identity (published-host
// conditions: CURSOR_APP_ID set, no signed gate header on the request).
// Anonymous GET adapts (empty read, never 500); anonymous PUT is 401.
// Neither path touches the database.
import test from "node:test";
import assert from "node:assert/strict";

process.env.CURSOR_APP_ID = "test-app";
delete process.env.DATABASE_URL;

const { GET, PUT } = await import("../api/state.js");

const req = (method, body) => new Request("http://localhost/api/state", {
  method,
  headers: body ? { "content-type": "application/json" } : undefined,
  body: body ? JSON.stringify(body) : undefined,
});

test("anonymous GET returns an empty adapt (200, no state)", async () => {
  const res = await GET(req("GET"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.anonymous, true);
  assert.equal(body.state, null);
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
});

test("anonymous PUT is refused with 401", async () => {
  const res = await PUT(req("PUT", { state: { collection: [] } }));
  assert.equal(res.status, 401);
});
