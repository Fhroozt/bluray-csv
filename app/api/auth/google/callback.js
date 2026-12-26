// GET /api/auth/google/callback — finish Google OAuth.
// Verifies the signed state cookie (single-use: cleared on every
// attempt), exchanges the code server-side, fetches the profile,
// discards all Google tokens, and sets our own session cookie.
// Always lands on the app root — never an open redirect.
import {
  OAUTH_COOKIE, SESSION_COOKIE, clearCookieHeader, cookieHeader,
  createSessionCookieValue, exchangeGoogleCode, fetchGoogleProfile,
  parseCookies, verifyPayload,
} from "../../../server/googleAuth.js";

function fail(request) {
  const headers = new Headers({ location: "/?auth=failed", "cache-control": "private, no-store" });
  headers.append("set-cookie", clearCookieHeader(OAUTH_COOKIE, request));
  return new Response(null, { status: 302, headers });
}

export async function GET(request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const oauthPayload = await verifyPayload(parseCookies(request).get(OAUTH_COOKIE));
  if (!code || !state || !oauthPayload?.state || oauthPayload.state !== state || !oauthPayload.verifier) {
    return fail(request);
  }
  let profile;
  try {
    const redirectUri = `${url.origin}/api/auth/google/callback`;
    const accessToken = await exchangeGoogleCode({ code, verifier: oauthPayload.verifier, redirectUri });
    profile = await fetchGoogleProfile(accessToken);
  } catch {
    return fail(request);
  }
  const sessionValue = await createSessionCookieValue(profile);
  const headers = new Headers({ location: "/", "cache-control": "private, no-store" });
  headers.append("set-cookie", cookieHeader(SESSION_COOKIE, sessionValue, request, 30 * 24 * 60 * 60));
  headers.append("set-cookie", clearCookieHeader(OAUTH_COOKIE, request));
  return new Response(null, { status: 302, headers });
}
