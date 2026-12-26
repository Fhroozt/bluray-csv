// Per-viewer state document routes (web signature, published-host compatible).
// GET reads the caller's saved state (or an anonymous empty read — the public
// share/seed path never needs the DB). PUT replaces it wholesale and requires
// a verified viewer. All data is keyed by the verified identity's sub (never
// parsed, never displayed, never logged beyond distinguishing rows in the DB).
// The TMDB token is localStorage-only by design and is stripped here even if
// a client ever sent it.
import { getIdentity, requireIdentity } from "../cursor/identity.js";
import { googleConfigured, resolveGoogleSession } from "../server/googleAuth.js";
import { sql } from "../server/db.js";

const MAX_STATE_BYTES = 10 * 1024 * 1024;
const FORBIDDEN_KEYS = ["tmdbToken", "brc.v1.tmdbToken"];

function ownerKey(identity) {
  // Keep preview deployments out of production rows (identity.stage).
  return identity.stage === "preview" ? `preview:${identity.sub}` : identity.sub;
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
}

/** Identity resolution order: verified Google session first (the only
 *  person identity available on a public app), then the platform's
 *  Grok Build header (private/team apps, API keys), else anonymous.
 *  A tampered/expired Google cookie simply falls through. */
async function resolveAnyIdentity(request) {
  const google = await resolveGoogleSession(request);
  if (google) return google;
  return getIdentity(request);
}

function authFlags() {
  // Boolean only — never values — so the client can show/hide login UI.
  return { google: googleConfigured() };
}

export async function GET(request) {
  const identity = await resolveAnyIdentity(request);
  if (!identity.verified) {
    // Anonymous/public: sign-in landing; nothing to read.
    return json({ state: null, anonymous: true, auth: authFlags() });
  }
  try {
    const rows = await sql(
      "select state_json, schema_version, updated_at from viewer_state where owner_sub = $1",
      [ownerKey(identity)],
    );
    const row = rows[0];
    return json({
      state: row?.state_json ?? null,
      schemaVersion: row?.schema_version ?? null,
      updatedAt: row?.updated_at ?? null,
      // Display fields the server chose to share. Never sub or the token:
      // the browser learns only who to greet, data stays keyed server-side.
      viewer: {
        name: identity.name || "",
        email: identity.email || "",
        kind: identity.kind || "person",
        provider: identity.provider || "grok",
      },
      auth: authFlags(),
    });
  } catch {
    return json({ error: "database unavailable", auth: authFlags() }, 500);
  }
}

export async function PUT(request) {
  const google = await resolveGoogleSession(request);
  const identity = google || (await requireIdentity(request));
  if (identity instanceof Response) return identity;
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "expected a JSON body { state: {...} }" }, 400);
  }
  const state = body?.state;
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    return json({ error: "expected { state: {...} }" }, 400);
  }
  for (const k of FORBIDDEN_KEYS) delete state[k];
  const serialized = JSON.stringify(state);
  if (serialized.length > MAX_STATE_BYTES) {
    return json({ error: "state document too large" }, 413);
  }
  const schemaVersion = Number.isInteger(body.schemaVersion) ? body.schemaVersion : 1;
  try {
    const rows = await sql(
      `insert into viewer_state (owner_sub, state_json, schema_version, updated_at)
       values ($1, $2::jsonb, $3, now())
       on conflict (owner_sub) do update
         set state_json = excluded.state_json,
             schema_version = excluded.schema_version,
             updated_at = now()
       returning updated_at`,
      [ownerKey(identity), serialized, schemaVersion],
    );
    return json({ ok: true, updatedAt: rows[0]?.updated_at ?? null });
  } catch {
    return json({ error: "database unavailable" }, 500);
  }
}
