// GET /api/auth/google/login — start Google OAuth (PKCE).
// Unconfigured (no GOOGLE_CLIENT_ID/SECRET bound) → clean 503 JSON;
// the UI hides the button in that state, so this is only hit manually.
import {
  OAUTH_COOKIE, buildGoogleAuthorizeUrl, cookieHeader, createStateCookieValue,
  googleConfig, googleConfigured, newOAuthState,
} from "../../../server/googleAuth.js";

export async function GET(request) {
  if (!googleConfigured()) {
    return Response.json({ error: "google_not_configured" }, {
      status: 503,
      headers: { "cache-control": "private, no-store" },
    });
  }
  const { state, verifier } = newOAuthState();
  const redirectUri = `${new URL(request.url).origin}/api/auth/google/callback`;
  const url = buildGoogleAuthorizeUrl({ clientId: googleConfig().clientId, redirectUri, state, verifier });
  const cookieValue = await createStateCookieValue(state, verifier);
  return new Response(null, {
    status: 302,
    headers: {
      location: url,
      "set-cookie": cookieHeader(OAUTH_COOKIE, cookieValue, request, 600),
      "cache-control": "private, no-store",
    },
  });
}
