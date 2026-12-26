// Pure redirect logic for the Google OAuth bridge (no DOM, no secrets).
// The bridge exists because Google's OAuth client validator will not
// register the app's own host (bluray.apps.grok.bot) as a redirect URI:
// *.apps.grok.bot entered the Public Suffix List only on 2026-11-06 and
// Google's bundled snapshot predates it. Google therefore redirects the
// browser to this bridge (on a suffix-list-recognised host), and the
// bridge bounces code+state back to the app's real callback. The app's
// PKCE verifier + state cookies (httpOnly, on the app host) still bind
// the flow to the user's browser — the bridge only forwards the query
// string and never sees or stores tokens. See README.md in this folder.
export const BRIDGE_TARGET_ORIGIN = "https://bluray.apps.grok.bot";
export const BRIDGE_CALLBACK_PATH = "/api/auth/google/callback";

// The bridge is a single-purpose forwarder: the only legal destination
// is our own callback origin. Anything else is refused outright.
const ALLOWED_TARGETS = new Set([BRIDGE_TARGET_ORIGIN]);

/**
 * Build the bounce URL for a bridge request.
 * - Preserves the incoming query string byte-for-byte (code, state, and
 *   anything else Google adds) and drops any fragment.
 * - Invents nothing: with no query, the result has no query either.
 * - Returns null for an unparseable URL or a non-allowlisted target.
 */
export function buildBridgeRedirect(currentUrl, targetOrigin = BRIDGE_TARGET_ORIGIN) {
  if (!ALLOWED_TARGETS.has(targetOrigin)) return null;
  let url;
  try {
    url = new URL(String(currentUrl));
  } catch {
    return null;
  }
  return `${targetOrigin}${BRIDGE_CALLBACK_PATH}${url.search}`;
}
