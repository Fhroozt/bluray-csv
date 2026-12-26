// First-load collection resolution for per-viewer accounts.
//
// The database (api/state.js) already keys each viewer's document by
// their verified identity. This decides what the client boots into:
// - "anonymous": no verified viewer (public visit). Never an owner's
//   collection, never the demo seed presented as their own.
// - "stored": this viewer's saved/local collection exists.
// - "empty": a verified viewer with no saved document yet. Starts
//   EMPTY with onboarding offers; demo data only on explicit choice.
//   Crucially this never falls back to the seed or a hosted share
//   snapshot — those belonged to someone else's first run.
// - "hosted"/"seed": legacy local-only first runs (no database, e.g.
//   the static preview), unchanged from before accounts existed.
export function resolveInitialMode({ dbMode = false, anonymous = false, hasStored = false, hasHosted = false } = {}) {
  if (anonymous) return "anonymous";
  if (hasStored) return "stored";
  if (dbMode) return "empty";
  if (hasHosted) return "hosted";
  return "seed";
}
