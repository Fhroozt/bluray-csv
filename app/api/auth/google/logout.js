// POST /api/auth/google/logout — clear the Google session cookie.
// Same-origin required (Origin / Sec-Fetch-Site) so other sites
// cannot log users out cross-origin.
import {
  OAUTH_COOKIE, SESSION_COOKIE, clearCookieHeader, isSameOriginRequest,
} from "../../../server/googleAuth.js";

export async function POST(request) {
  if (!isSameOriginRequest(request)) {
    return Response.json({ error: "bad_origin" }, {
      status: 403,
      headers: { "cache-control": "private, no-store" },
    });
  }
  const headers = new Headers({ "cache-control": "private, no-store" });
  headers.append("set-cookie", clearCookieHeader(SESSION_COOKIE, request));
  headers.append("set-cookie", clearCookieHeader(OAUTH_COOKIE, request));
  return Response.json({ ok: true }, { headers });
}
