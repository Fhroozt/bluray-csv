// Bridge redirect logic (../../bridge/bridge.js): the static page the
// browser lands on after Google auth when the app's own host cannot be
// registered as a redirect URI. Pure-function tests: query preserved
// byte-for-byte, nothing invented, non-allowlisted targets refused.
import test from "node:test";
import assert from "node:assert/strict";
import { buildBridgeRedirect, BRIDGE_TARGET_ORIGIN } from "../../bridge/bridge.js";

test("preserves code/state and every extra param Google adds, verbatim", () => {
  const out = buildBridgeRedirect(
    "https://bluray-bridge.vercel.app/api/auth/google/callback?code=4%2F0AfJoh0abc&state=xyz-123&scope=openid+email+profile&authuser=0&prompt=select_account",
  );
  assert.equal(
    out,
    `${BRIDGE_TARGET_ORIGIN}/api/auth/google/callback?code=4%2F0AfJoh0abc&state=xyz-123&scope=openid+email+profile&authuser=0&prompt=select_account`,
  );
});

test("missing code: still redirects, invents no params", () => {
  assert.equal(
    buildBridgeRedirect("https://bridge.example.com/api/auth/google/callback"),
    `${BRIDGE_TARGET_ORIGIN}/api/auth/google/callback`,
  );
  assert.equal(
    buildBridgeRedirect("https://bridge.example.com/api/auth/google/callback?error=access_denied"),
    `${BRIDGE_TARGET_ORIGIN}/api/auth/google/callback?error=access_denied`,
  );
});

test("default target is our app callback origin; fragments are dropped", () => {
  const out = buildBridgeRedirect("https://b.netlify.app/api/auth/google/callback?code=c#frag");
  assert.equal(out, "https://bluray.apps.grok.bot/api/auth/google/callback?code=c");
});

test("refuses non-allowlisted targets and unparseable input", () => {
  assert.equal(buildBridgeRedirect("https://b.vercel.app/api/auth/google/callback?code=c", "https://evil.example.com"), null);
  assert.equal(buildBridgeRedirect("https://b.vercel.app/api/auth/google/callback?code=c", "https://bluray.apps.grok.bot.evil.com"), null);
  assert.equal(buildBridgeRedirect("not a url"), null);
  assert.equal(buildBridgeRedirect(""), null);
});

test("input path is irrelevant: always our fixed callback path", () => {
  assert.equal(
    buildBridgeRedirect("https://bridge.workers.dev/anything/else?state=s"),
    `${BRIDGE_TARGET_ORIGIN}/api/auth/google/callback?state=s`,
  );
});
