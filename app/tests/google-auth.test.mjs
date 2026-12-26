// Google OAuth (server-side, all endpoints stubbed — no network):
// login redirect + PKCE/state cookie, callback code exchange ->
// signed session -> /api/state round-trip on a google:<sub> document,
// state tamper/expiry failing closed to the Grok fallback, two-user
// isolation on one DB, logout CSRF + clearing, unconfigured mode,
// and a scan proving no secret names reach the shipped client files.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BLURAY_PGLITE_DIR = mkdtempSync(join(tmpdir(), "bluray-google-"));
delete process.env.DATABASE_URL;
delete process.env.CURSOR_APP_ID;
delete process.env.VERCEL;
process.env.GOOGLE_CLIENT_ID = "test-client-id";
process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
process.env.SESSION_SECRET = "test-session-secret";

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes("/token")) {
    const params = new URLSearchParams(String(init.body || ""));
    assert.equal(params.get("grant_type"), "authorization_code");
    assert.ok(params.get("code_verifier"), "PKCE verifier sent server-side");
    assert.equal(params.get("client_secret"), "test-client-secret");
    if (process.env.GOOGLE_REDIRECT_URI) {
      assert.equal(params.get("redirect_uri"), "https://bridge.example.com/api/auth/google/callback");
    }
    return new Response(JSON.stringify({ access_token: `tok:${params.get("code")}`, token_type: "Bearer" }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }
  if (u.includes("/userinfo")) {
    const auth = init.headers?.authorization || "";
    const code = auth.replace("Bearer tok:", "");
    const profiles = {
      "good-alice": { sub: "alice-sub", name: "Alice G", email: "alice@example.com" },
      "good-bob": { sub: "bob-sub", name: "Bob G", email: "bob@example.com" },
    };
    const p = profiles[code];
    return p
      ? new Response(JSON.stringify(p), { status: 200, headers: { "content-type": "application/json" } })
      : new Response("nope", { status: 401 });
  }
  throw new Error(`unexpected fetch ${u}`);
};

const { GET: loginGET } = await import("../api/auth/google/login.js");
const { GET: callbackGET } = await import("../api/auth/google/callback.js");
const { POST: logoutPOST } = await import("../api/auth/google/logout.js");
const { GET: stateGET, PUT: statePUT } = await import("../api/state.js");
const { signPayload, OAUTH_COOKIE, SESSION_COOKIE } = await import("../server/googleAuth.js");

const setCookies = (res) => res.headers.getSetCookie?.() || [res.headers.get("set-cookie") || ""];
const cookieValue = (res, name) => {
  for (const c of setCookies(res)) {
    const m = c.match(new RegExp(`^${name}=([^;]*)`));
    if (m) return m[1];
  }
  return null;
};
const req = (path, headers = {}, method = "GET", body) => new Request(`http://localhost${path}`, {
  method,
  headers,
  body: body ? JSON.stringify(body) : undefined,
});

async function loginAs(code) {
  const loginRes = await loginGET(req("/api/auth/google/login"));
  assert.equal(loginRes.status, 302);
  const stateCookie = cookieValue(loginRes, OAUTH_COOKIE);
  const authorize = new URL(loginRes.headers.get("location"));
  const state = authorize.searchParams.get("state");
  const cb = await callbackGET(req(`/api/auth/google/callback?code=${code}&state=${state}`, {
    cookie: `${OAUTH_COOKIE}=${stateCookie}`,
  }));
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get("location"), "/");
  return cookieValue(cb, SESSION_COOKIE);
}

test("login: 302 to Google with PKCE + state cookie; unconfigured env is a clean 503", async () => {
  const savedId = process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_ID;
  const off = await loginGET(req("/api/auth/google/login"));
  assert.equal(off.status, 503);
  assert.equal((await off.json()).error, "google_not_configured");
  process.env.GOOGLE_CLIENT_ID = savedId;

  const res = await loginGET(req("/api/auth/google/login"));
  assert.equal(res.status, 302);
  const url = new URL(res.headers.get("location"));
  assert.match(url.origin + url.pathname, /accounts\.google\.com/);
  assert.equal(url.searchParams.get("client_id"), "test-client-id");
  assert.equal(url.searchParams.get("redirect_uri"), "http://localhost/api/auth/google/callback");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.ok(url.searchParams.get("code_challenge"));
  assert.ok(url.searchParams.get("state"));
  const c = setCookies(res)[0];
  assert.match(c, /^brc_oauth_state=/);
  assert.match(c, /HttpOnly/);
  assert.match(c, /SameSite=Lax/);
});

test("callback + state round-trip: Alice lands on her google:<sub> document", async () => {
  const session = await loginAs("good-alice");
  assert.ok(session);
  const after = await stateGET(req("/api/state", { cookie: `${SESSION_COOKIE}=${session}` }));
  const body = await after.json();
  assert.equal(body.viewer.provider, "google");
  assert.equal(body.viewer.name, "Alice G");
  assert.equal(body.auth.google, true);
  assert.equal(body.state, null);

  const put = await statePUT(req("/api/state", { cookie: `${SESSION_COOKIE}=${session}`, "content-type": "application/json" }, "PUT", {
    state: { collection: [{ id: "a1", title: "Alice Film" }] },
    schemaVersion: 1,
  }));
  assert.equal(put.status, 200);
  const reread = await (await stateGET(req("/api/state", { cookie: `${SESSION_COOKIE}=${session}` }))).json();
  assert.deepEqual(reread.state.collection.map((e) => e.title), ["Alice Film"]);
});

test("two Google users are isolated on one database", async () => {
  const bob = await loginAs("good-bob");
  const bobPut = await statePUT(req("/api/state", { cookie: `${SESSION_COOKIE}=${bob}`, "content-type": "application/json" }, "PUT", {
    state: { collection: [{ id: "b1", title: "Bob Film" }] },
    schemaVersion: 1,
  }));
  assert.equal(bobPut.status, 200);
  const bobGet = await (await stateGET(req("/api/state", { cookie: `${SESSION_COOKIE}=${bob}` }))).json();
  assert.deepEqual(bobGet.state.collection.map((e) => e.title), ["Bob Film"]);
  const alice = await loginAs("good-alice");
  const aliceGet = await (await stateGET(req("/api/state", { cookie: `${SESSION_COOKIE}=${alice}` }))).json();
  assert.deepEqual(aliceGet.state.collection.map((e) => e.title), ["Alice Film"]);
});

test("state mismatch fails closed (no session issued)", async () => {
  const loginRes = await loginGET(req("/api/auth/google/login"));
  const stateCookie = cookieValue(loginRes, OAUTH_COOKIE);
  const cb = await callbackGET(req("/api/auth/google/callback?code=good-alice&state=wrong-state", {
    cookie: `${OAUTH_COOKIE}=${stateCookie}`,
  }));
  assert.equal(cb.headers.get("location"), "/?auth=failed");
  assert.equal(cookieValue(cb, SESSION_COOKIE), null);
});

test("tampered and expired session cookies fall back to Grok identity, never 500", async () => {
  const session = await loginAs("good-alice");
  const tampered = session.slice(0, -2) + (session.endsWith("aa") ? "bb" : "aa");
  const t = await stateGET(req("/api/state", { cookie: `${SESSION_COOKIE}=${tampered}` }));
  assert.equal(t.status, 200);
  assert.equal((await t.json()).viewer.provider, "grok");

  const expired = await signPayload({ sub: "google:alice-sub", name: "Alice G", email: "", exp: Math.floor(Date.now() / 1000) - 10 });
  const e = await stateGET(req("/api/state", { cookie: `${SESSION_COOKIE}=${expired}` }));
  assert.equal(e.status, 200);
  assert.equal((await e.json()).viewer.provider, "grok");
});

test("logout: cross-origin POST refused, same-origin POST clears the session", async () => {
  const bad = await logoutPOST(req("/api/auth/google/logout", {}, "POST"));
  assert.equal(bad.status, 403);
  const session = await loginAs("good-alice");
  const ok = await logoutPOST(req("/api/auth/google/logout", { origin: "http://localhost", cookie: `${SESSION_COOKIE}=${session}` }, "POST"));
  assert.equal(ok.status, 200);
  assert.match(setCookies(ok).join(" "), new RegExp(`${SESSION_COOKIE}=;`));
  const after = await (await stateGET(req("/api/state"))).json();
  assert.equal(after.viewer.provider, "grok", "no cookie → Grok simulated fallback in local dev");
});

test("GOOGLE_REDIRECT_URI override is used identically for authorize and exchange", async () => {
  process.env.GOOGLE_REDIRECT_URI = "https://bridge.example.com/api/auth/google/callback/";
  try {
    const loginRes = await loginGET(req("/api/auth/google/login"));
    const authorize = new URL(loginRes.headers.get("location"));
    assert.equal(authorize.searchParams.get("redirect_uri"), "https://bridge.example.com/api/auth/google/callback",
      "trailing slash normalised, override wins over request host");
    const session = await loginAs("good-alice"); // stub asserts exchange redirect_uri == override
    assert.ok(session);
  } finally {
    delete process.env.GOOGLE_REDIRECT_URI;
  }
});

test("no secret names or values appear in shipped client files", () => {
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const index = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  for (const [label, text] of [["src/main.js", main], ["index.html", index]]) {
    assert.equal(text.includes("GOOGLE_CLIENT_SECRET"), false, label);
    assert.equal(text.includes("SESSION_SECRET"), false, label);
    assert.equal(text.includes("test-client-secret"), false, label);
    assert.equal(text.includes("test-session-secret"), false, label);
  }
  globalThis.fetch = realFetch;
});
