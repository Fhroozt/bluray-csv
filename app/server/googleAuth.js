// Server-only Google OAuth 2.0 (Authorization Code + PKCE) helpers.
// Flow: /api/auth/google/login redirects to Google with a signed
// short-lived state/PKCE cookie; the callback exchanges the code
// server-side, fetches the basic profile from Google's userinfo
// endpoint (simpler than id_token verification: one HTTPS call, the
// access token never leaves the server), DISCARDS all Google tokens,
// and mints our own signed session cookie. Identity therefore never
// depends on keeping Google tokens around — no refresh handling.
// Session signing key: SESSION_SECRET env when set, otherwise a
// random key generated once and persisted in instance_keys (DB).
// Never imported from browser code; secrets are never logged.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sql } from "./db.js";

export const SESSION_COOKIE = "brc_session";
export const OAUTH_COOKIE = "brc_oauth_state";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const STATE_TTL_SECONDS = 600;

export function googleConfig() {
  return {
    clientId: process.env.GOOGLE_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() ?? "",
    authorizeEndpoint: process.env.GOOGLE_AUTHORIZE_ENDPOINT?.trim() || "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: process.env.GOOGLE_TOKEN_ENDPOINT?.trim() || "https://oauth2.googleapis.com/token",
    userinfoEndpoint: process.env.GOOGLE_USERINFO_ENDPOINT?.trim() || "https://openidconnect.googleapis.com/v1/userinfo",
  };
}

/**
 * The OAuth redirect_uri sent to Google (authorize + token exchange
 * must use the identical value). Default: derived from the request
 * host (`<origin>/api/auth/google/callback`). GOOGLE_REDIRECT_URI
 * env overrides it — needed when Google will not register this
 * app's own host (e.g. a platform subdomain its validator snapshot
 * does not yet recognise as registrable): register a bridge URL
 * there instead, and the bridge 302s code+state back to our
 * callback on this host. The PKCE verifier cookie still binds the
 * flow to the user's browser on this host.
 */
export function redirectUriFor(request) {
  const override = process.env.GOOGLE_REDIRECT_URI?.trim().replace(/\/+$/, "");
  if (override) return override;
  return `${new URL(request.url).origin}/api/auth/google/callback`;
}

export function googleConfigured() {
  const c = googleConfig();
  return Boolean(c.clientId && c.clientSecret);
}

async function sessionKey() {
  const fromEnv = process.env.SESSION_SECRET?.trim();
  if (fromEnv) return fromEnv;
  const rows = await sql("select key_material from instance_keys where name = 'session-signing'");
  if (rows[0]?.key_material) return rows[0].key_material;
  const generated = randomBytes(32).toString("hex");
  await sql(
    "insert into instance_keys (name, key_material) values ('session-signing', $1) on conflict (name) do nothing",
    [generated],
  );
  const again = await sql("select key_material from instance_keys where name = 'session-signing'");
  return again[0]?.key_material || generated;
}

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export async function signPayload(payload) {
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(createHmac("sha256", await sessionKey()).update(body).digest());
  return `${body}.${sig}`;
}

export async function verifyPayload(value) {
  try {
    if (!value || typeof value !== "string") return null;
    const dot = value.lastIndexOf(".");
    if (dot <= 0) return null;
    const body = value.slice(0, dot);
    const sig = Buffer.from(value.slice(dot + 1));
    const expected = Buffer.from(b64url(createHmac("sha256", await sessionKey()).update(body).digest()));
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload || typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function parseCookies(request) {
  const out = new Map();
  const raw = request?.headers?.get?.("cookie") || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    out.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  return out;
}

export function isSecureRequest(request) {
  try {
    if (new URL(request.url).protocol === "https:") return true;
  } catch { /* fall through */ }
  return request?.headers?.get?.("x-forwarded-proto") === "https";
}

export function cookieHeader(name, value, request, maxAgeSeconds) {
  const parts = [`${name}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSeconds}`];
  if (isSecureRequest(request)) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookieHeader(name, request) {
  return cookieHeader(name, "", request, 0);
}

export function newOAuthState() {
  return {
    state: randomBytes(16).toString("base64url"),
    verifier: randomBytes(32).toString("base64url"),
  };
}

export function createStateCookieValue(state, verifier) {
  return signPayload({ state, verifier, exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS });
}

export function createSessionCookieValue({ sub, name = "", email = "" }) {
  return signPayload({
    sub: `google:${sub}`,
    name: String(name || "").slice(0, 80),
    email: String(email || "").slice(0, 120),
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  });
}

/** Verified Google session identity, or null. Never throws. */
export async function resolveGoogleSession(request) {
  try {
    const raw = parseCookies(request).get(SESSION_COOKIE);
    const payload = await verifyPayload(raw);
    if (!payload?.sub || typeof payload.sub !== "string" || !payload.sub.startsWith("google:")) return null;
    return {
      verified: true,
      sub: payload.sub,
      name: String(payload.name || ""),
      email: String(payload.email || ""),
      kind: "person",
      provider: "google",
      via: "google",
    };
  } catch {
    return null;
  }
}

/** Same-origin check for POST logout (Origin header, else Sec-Fetch-Site). */
export function isSameOriginRequest(request) {
  try {
    const origin = request?.headers?.get?.("origin");
    if (origin) return origin === new URL(request.url).origin;
    const sfs = request?.headers?.get?.("sec-fetch-site");
    return sfs === "same-origin" || sfs === "none";
  } catch {
    return false;
  }
}

export function buildGoogleAuthorizeUrl({ clientId, redirectUri, state, verifier }) {
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const url = new URL(googleConfig().authorizeEndpoint);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "online");
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

export async function exchangeGoogleCode({ code, verifier, redirectUri }) {
  const { clientId, clientSecret, tokenEndpoint } = googleConfig();
  const res = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }).toString(),
  });
  if (!res.ok) throw new Error("google token exchange failed");
  const body = await res.json();
  if (!body?.access_token) throw new Error("google token exchange failed");
  return body.access_token;
}

export async function fetchGoogleProfile(accessToken) {
  const { userinfoEndpoint } = googleConfig();
  const res = await fetch(userinfoEndpoint, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error("google profile fetch failed");
  const body = await res.json();
  const sub = String(body?.sub || "");
  if (!sub) throw new Error("google profile missing sub");
  return {
    sub,
    name: String(body?.name || ""),
    email: String(body?.email || ""),
  };
}
