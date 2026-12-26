# Google sign-in bridge (why this folder exists)

Google will not let us register the app's own address
(`https://bluray.apps.grok.bot/api/auth/google/callback`) as the OAuth
redirect URI: Google checks the host against its bundled Public Suffix
List snapshot, and `*.apps.grok.bot` only entered that list on
2026-11-06, so Google doesn't recognise the host yet. This tiny static
bridge works around it: Google redirects the browser here, and the
bridge immediately bounces the browser — with the `code` and `state`
query parameters preserved exactly — to the app's real callback.

## Why this is safe

- The bridge carries **no secrets** and does no signing-in itself. It
  only forwards the query string; there is no logging or storage of
  `code`/`state` (responses are `no-store`).
- The actual security binding happens on the app host: the login step
  start­ed a PKCE flow whose verifier and state live in httpOnly
  cookies in the user's browser. Without that same browser's cookies,
  the forwarded `code` is useless, and codes are single-use and
  short-lived anyway.
- The destination is hard-coded to our app's callback origin in
  `bridge.js` (allowlist of one) — the bridge cannot be used to bounce
  anyone anywhere else.
- It works identically as static files on Vercel or Netlify (drag the
  `bridge/` folder onto either), which is why this is a static page
  rather than platform serverless functions.

## Deploy steps (free, ~5 minutes)

1. Create a free account at **vercel.com** or **netlify.com** (no card
   needed for this).
2. Deploy this `bridge/` folder. Easiest: Vercel → **Add New → Project**
   → drag this folder in; or Netlify → **Sites → drag the folder**.
   (Importing the repo instead also works: set the project **Root
   Directory** to `bridge`.)
3. Note the resulting address, e.g. `https://bluray-login-bridge.vercel.app`
   (pick a name that's clearly ours when prompted; you can rename the
   project later, but see the warning below).
4. Sanity-check the wiring: open
   `https://<your-bridge-host>/api/auth/google/callback?code=test&state=test`
   in a browser. You should bounce straight to the Collect-a-tive app
   (landing page or `?auth=failed` — either proves the bridge works).

## Wire it into Google + the app

5. In Google Cloud Console → your OAuth client (Web application), add
   this **Authorized redirect URI** (exactly, no trailing slash):
   `https://<your-bridge-host>/api/auth/google/callback`
6. In our app's **Apps > App Secrets**, set:
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (from Google), and
   - `GOOGLE_REDIRECT_URI` = `https://<your-bridge-host>/api/auth/google/callback`
     (same bridge URL as step 5 — Google requires the authorize and
     token-exchange redirect URIs to match exactly, and our server uses
     this value for both).
   (If a custom domain is ever attached to the app instead, this bridge
   becomes unnecessary: clear `GOOGLE_REDIRECT_URI` and register the
   custom-domain callback in Google. Likewise, once Google's suffix
   snapshot catches up, registering the app's own callback URL and
   clearing the override also works.)
7. Merge PR #5 in the bluray-csv repo (the live app updates itself),
   then do a real sign-in smoke test in a private/incognito window.

## Changing the bridge host later

The bridge hostname is baked into two places: the Google client's
redirect URI and `GOOGLE_REDIRECT_URI`. To move hosts, update both —
and do it in that order quickly, since sign-in breaks between the two
changes. Never reuse a bridge subdomain for anything else.
