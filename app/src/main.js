import "./styles.css";
import seedData from "./seed.json";
import shareData from "./share.json";
import { addedTimeMs, dedupeKey, emptyEntry, findExistingEntry, fnv1a, formatHintFromFileName, formatPrice, isStrongFormatSource, mergeImportedInto, normalizeCurrency, normalizeEntry, parseDateMs, parseRating, parseYear, sanitizeCoverUrl } from "./lib/model.js";
import { entriesToCsv, parseCsvText } from "./lib/csv.js";
import { parseXlsxBuffer } from "./lib/xlsx.js";
import { computeLetterboxdRatingByEntry, computeUnifiedLetterboxdStats, matchWatches, parseLetterboxdText, parseLetterboxdZip, resolveProfileFavourites } from "./lib/letterboxd.js";
import {
  computeStats, DEFAULT_HOME_SECTIONS, DEFAULT_STAT_VISIBILITY, discTotal, filterEntries, filterOptions,
  formatRuntime, suggestions, visOn,
} from "./lib/stats.js";
import {
  createCategory, deleteCategory, isMember, renameCategory, resolveCategoryEntries, toggleMembership,
} from "./lib/categories.js";
import {
  applyEnrichment, buildReviewQueue, candidateSnapshot, clearGuessedEnrichment, collectionSearchKey, createTmdbClient, detectTokenFormat, emptyTmdbCache, enrichCollection, enrichEntry, GUESSED_SOURCE, learnTitleAlias, movieSearchKey, movieToCacheData, normalizeTmdbCache, normalizeTmdbToken, rankMovieCandidates, rejectReviewMatch, reviewBestCandidate, reviewItemsAtOrAbove, TmdbAuthError,
} from "./lib/tmdb.js";
import { buildShareSnapshot, parseShareSnapshot } from "./lib/share.js";
import { AVATAR_JPEG_QUALITY, AVATAR_MAX_DIMENSION, avatarInitials, normalizeHttpUrl, sanitizeAvatar, validateAvatarFile } from "./lib/profile.js";
import { generatedCoverModel, generatedCoverSVG, spineStyles } from "./lib/coverArt.js";
import { resolveInitialMode } from "./lib/accounts.js";

const STORAGE = {
  collection: "brc.v1.collection",
  favourites: "brc.v1.favourites",
  showPrices: "brc.v1.showPrices",
  profile: "brc.v1.profile",
  source: "brc.v1.source",
  viewMode: "brc.v1.viewMode",
  currency: "brc.v1.currency",
  letterboxd: "brc.v1.letterboxd",
  categories: "brc.v1.categories",
  categoryMembers: "brc.v1.categoryMembers",
  homeSections: "brc.v1.homeSections",
  statVis: "brc.v1.statVis",
  tmdbToken: "brc.v1.tmdbToken",
  tmdbCache: "brc.v1.tmdbCache",
  sort: "brc.v1.sort",
  // Local-only marker (never synced): set once this browser's data has been
  // confirmed saved to the database (PUT answered 200).
  dbMigrated: "brc.v1.dbMigrated",
};

const $ = (sel) => document.querySelector(sel);
const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

function loadJSON(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}
let storageWarningKey = null;
function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    if (storageWarningKey === key) storageWarningKey = null;
    scheduleDbSyncFor(key);
    return true;
  } catch (e) {
    // QuotaExceededError must never fail silently: a full localStorage
    // (collection + TMDB cache + Letterboxd datasets) otherwise looks
    // exactly like progressive data loss on the next reload.
    const quota = e && (e.name === "QuotaExceededError" || e.name === "NS_ERROR_DOM_QUOTA_REACHED" || e.code === 22 || e.code === 1014);
    if (quota) storageWarningKey = key;
    console.warn("[storage] save failed:", key, e?.name || e);
    return false;
  }
}

// --- Database sync (per-viewer state document, see api/state.js) ---
// Load order: server DB (when a signed-in viewer is available) wins; on the
// first signed-in load with an empty server document, the existing
// localStorage data is migrated up ONCE and the local copy is kept until the
// PUT is confirmed. Afterwards localStorage stays the working/offline copy
// and every synced save pushes the whole document back (debounced, retried,
// flushed when the tab hides). The TMDB token is NEVER part of the document:
// it stays in this browser's localStorage only. Guest (shared) view never
// syncs. When /api/state is unreachable (static preview / anonymous), the
// app runs localStorage-only exactly as before.
const DB_DOC_KEYS = [
  "collection", "favourites", "showPrices", "profile", "source", "viewMode",
  "currency", "letterboxd", "categories", "categoryMembers", "homeSections",
  "statVis", "tmdbCache", "sort",
];
const DB_SYNCED_STORAGE_KEYS = new Set(DB_DOC_KEYS.map((k) => STORAGE[k]));
let dbMode = false;
let accountAnonymous = false;
let googleAuthConfigured = false; // boolean flag from /api/state (never values)
let accountViewer = null; // server-chosen display fields only (name/email/kind)
let accountMode = "local"; // resolved in initState via resolveInitialMode
let dbSuppress = false;
let dbSyncTimer = null;
let dbSyncRetry = null;
let dbInFlight = false;
let dbQueued = false;
let dbFailed = false;

/** Anonymous landing / signed-in label / new-account welcome visibility. */
function applyAccountChrome() {
  const showAnon = accountAnonymous && !state.guest;
  const landing = $("#anon-landing");
  if (landing) landing.hidden = !showAnon;
  document.body?.classList.toggle("is-anonymous", showAnon);
  const label = $("#account-label");
  if (label) {
    const who = accountViewer?.name || accountViewer?.email || "";
    label.hidden = !(dbMode && who && !state.guest);
    label.textContent = who ? `Signed in as ${who}` : "";
  }
  const welcome = $("#welcome-panel");
  if (welcome) welcome.hidden = !(dbMode && !state.guest && state.entries.length === 0);
  const googleBtn = $("#google-signin-btn");
  if (googleBtn) googleBtn.hidden = !(showAnon && googleAuthConfigured);
  const signoutBtn = $("#signout-btn");
  if (signoutBtn) signoutBtn.hidden = !(dbMode && !state.guest && accountViewer?.provider === "google");
}

function setSaveStatus(text) {
  const el = document.getElementById("save-status");
  if (el) el.textContent = text;
}
function readLocalDocument() {
  const doc = {};
  for (const k of DB_DOC_KEYS) {
    try {
      const raw = localStorage.getItem(STORAGE[k]);
      if (raw != null) doc[k] = JSON.parse(raw);
    } catch { /* keep going: a corrupt key must not block the rest */ }
  }
  return doc;
}
async function putStateDocument(doc, { keepalive = false } = {}) {
  const res = await fetch("/api/state", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ state: doc, schemaVersion: 1 }),
    keepalive,
  });
  return res.ok;
}
function scheduleDbSyncFor(storageKey) {
  if (!dbMode || dbSuppress || !DB_SYNCED_STORAGE_KEYS.has(storageKey)) return;
  if (state.guest) return;
  setSaveStatus("Saving…");
  clearTimeout(dbSyncTimer);
  dbSyncTimer = setTimeout(() => { flushDbSync().catch(() => {}); }, 600);
}
async function flushDbSync() {
  if (!dbMode || state.guest) return;
  if (dbInFlight) { dbQueued = true; return; }
  dbInFlight = true;
  try {
    const doc = readLocalDocument();
    // Never overwrite the server document with an empty one: that only
    // happens when localStorage was wiped outside the app (browser
    // eviction/manual clear) while a sync was pending. Real empty states
    // (user deleted everything via the UI) still carry their keys.
    if (Object.keys(doc).length === 0) return;
    const ok = await putStateDocument(doc);
    if (!ok) throw new Error("state PUT failed");
    dbFailed = false;
    clearTimeout(dbSyncRetry);
    setSaveStatus("Saved");
  } catch {
    // The localStorage working copy keeps the data; retry shortly.
    dbFailed = true;
    setSaveStatus("Couldn't save to database — retrying… (kept in this browser meanwhile)");
    clearTimeout(dbSyncRetry);
    dbSyncRetry = setTimeout(() => { flushDbSync().catch(() => {}); }, 5000);
  } finally {
    dbInFlight = false;
    if (dbQueued) { dbQueued = false; scheduleDbSyncFor(STORAGE.collection); }
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && dbMode && !state.guest) {
    clearTimeout(dbSyncTimer);
    dbSyncTimer = null;
    flushDbSync().catch(() => {});
  }
});
window.addEventListener("pagehide", () => {
  if (dbMode && !state.guest && dbSyncTimer) {
    clearTimeout(dbSyncTimer);
    dbSyncTimer = null;
    const doc = readLocalDocument();
    if (Object.keys(doc).length) putStateDocument(doc, { keepalive: true }).catch(() => {});
  }
});

async function bootstrapStorage() {
  let body = null;
  try {
    const res = await fetch("/api/state", { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`state GET ${res.status}`);
    body = await res.json(); // throws on the static preview's HTML fallback
    if (!body || typeof body !== "object" || !("state" in body)) throw new Error("bad state response");
  } catch {
    dbMode = false;
    accountAnonymous = false;
    setSaveStatus("Saved in this browser only");
    return;
  }
  googleAuthConfigured = body?.auth?.google === true;
  if (body.anonymous) {
    // No verified viewer: sign-in landing, no seed/hosted collection as
    // their own, no database writes (PUT 401s server-side regardless).
    dbMode = false;
    accountAnonymous = true;
    accountViewer = null;
    setSaveStatus("Saved in this browser only");
    return;
  }
  dbMode = true;
  accountAnonymous = false;
  accountViewer = body.viewer && typeof body.viewer === "object"
    ? { name: String(body.viewer.name || "").slice(0, 80), email: String(body.viewer.email || "").slice(0, 120), kind: String(body.viewer.kind || "person"), provider: String(body.viewer.provider || "grok") }
    : null;
  const serverState = body.state && typeof body.state === "object" ? body.state : null;
  const serverEmpty = !serverState || Object.keys(serverState).length === 0;
  const localDoc = readLocalDocument();
  const hasLocal = Object.keys(localDoc).length > 0;
  dbSuppress = true;
  try {
    if (!serverEmpty) {
      for (const k of DB_DOC_KEYS) {
        if (serverState[k] !== undefined) saveJSON(STORAGE[k], serverState[k]);
      }
      try { localStorage.setItem(STORAGE.dbMigrated, "true"); } catch { /* marker only */ }
      setSaveStatus("Saved");
    } else if (hasLocal) {
      let migratedHere = false;
      try { migratedHere = localStorage.getItem(STORAGE.dbMigrated) === "true"; } catch { migratedHere = false; }
      if (migratedHere) {
        // This browser previously synced a DIFFERENT account's document
        // (marker set) but the signed-in viewer has none server-side:
        // the local copy is not theirs — drop it so it can never migrate
        // into (or be shown as) this viewer's collection.
        for (const k of DB_DOC_KEYS) {
          try { localStorage.removeItem(STORAGE[k]); } catch { /* ignore */ }
        }
        setSaveStatus("Saved");
        return;
      }
      // One-time migration up. The local copy is kept (and keeps working)
      // until the PUT is confirmed with 200; failures retry and never wipe.
      const ok = await putStateDocument(localDoc).catch(() => false);
      if (ok) {
        try { localStorage.setItem(STORAGE.dbMigrated, "true"); } catch { /* marker only */ }
        setSaveStatus("Saved");
      } else {
        dbFailed = true;
        setSaveStatus("Couldn't save to database — retrying… (kept in this browser meanwhile)");
        clearTimeout(dbSyncRetry);
        dbSyncRetry = setTimeout(() => { flushDbSync().catch(() => {}); }, 5000);
      }
    } else {
      setSaveStatus("Saved");
    }
  } finally {
    dbSuppress = false;
  }
}

function refreshStorageWarning() {
  const el = $("#storage-warning");
  if (!el) return;
  el.hidden = !storageWarningKey;
  if (storageWarningKey) {
    el.innerHTML = `<p><strong>Browser storage is full.</strong> Saving “${esc(storageWarningKey)}” failed (quota exceeded) — the last change may not survive a reload. Free space in Settings: clear the TMDB cache, or clear a Letterboxd dataset you no longer need. Library → Export is a safe backup of your collection.</p>`;
  }
}

const state = {
  entries: [],
  favouriteIds: [],
  showPrices: false,
  currency: "SEK",
  profile: { name: "Fhroozt", tagline: "Blu-ray & 4K, lovingly catalogued.", avatarUrl: "" },
  source: "seed",
  tab: "home",
  viewMode: "grid",
  lbRecords: [], // legacy alias of lb.diary (kept in sync)
  lbMatches: [],
  lbFileName: "",
  lbImportedAt: null,
  lbMessage: "",
  lb: { diary: [], watched: [], watchlist: [], ratings: [], reviews: [], favourites: [] },
  lbMeta: {}, // dataset -> { fileName, importedAt, skipped, warnings }
  _lbDerived: null,
  categories: [],
  categoryMembers: {},
  homeSections: { ...DEFAULT_HOME_SECTIONS },
  statVis: { ...DEFAULT_STAT_VISIBILITY },
  tmdbToken: "",
  tmdbCache: emptyTmdbCache(),
  guest: null,
  guestLetterboxd: null,
};

let tmdbCancelFlag = null;

const entryKey = (e) => dedupeKey(e);
function persistCategories() {
  if (state.guest) return;
  saveJSON(STORAGE.categories, state.categories);
  saveJSON(STORAGE.categoryMembers, state.categoryMembers);
}
function persistHomeSections() { if (!state.guest) saveJSON(STORAGE.homeSections, state.homeSections); }
function persistStatVis() { if (!state.guest) saveJSON(STORAGE.statVis, state.statVis); }

function initState() {
  const storedEntries = loadJSON(STORAGE.collection);
  const hasStored = Array.isArray(storedEntries);
  // Hosted share path (legacy local-only): a real app/src/share.json
  // (kind "bluray-share", dropped in by the owner before publishing)
  // boots the app straight into the shared collection. Verified and
  // anonymous boots never take it — it is someone else's edition.
  let hosted = null;
  if (!hasStored && !dbMode && !accountAnonymous) {
    try { hosted = parseShareSnapshot(shareData); } catch { hosted = null; }
  }
  accountMode = resolveInitialMode({ dbMode, anonymous: accountAnonymous, hasStored, hasHosted: !!hosted });
  if (accountMode === "stored") {
    state.entries = storedEntries.map((e) => ({ ...emptyEntry(), ...e }));
    state.favouriteIds = loadJSON(STORAGE.favourites) || [];
    state.source = loadJSON(STORAGE.source) || "saved";
  } else if (accountMode === "hosted") {
    {
      state.entries = hosted.entries;
      state.favouriteIds = hosted.favouriteIds;
      state.categories = hosted.categories;
      state.categoryMembers = hosted.categoryMembers;
      state.homeSections = { ...DEFAULT_HOME_SECTIONS, ...hosted.homeSections };
      state.statVis = { ...DEFAULT_STAT_VISIBILITY, ...hosted.statVis };
      state.currency = normalizeCurrency(hosted.currency);
      state.profile = { ...state.profile, ...hosted.profile };
      state.guestLetterboxd = hosted.letterboxdSummary;
      state.source = "share";
    }
  } else if (accountMode === "seed") {
    state.entries = seedData.items.map((e) => ({ ...emptyEntry(), ...e }));
    state.favouriteIds = [...seedData.favouriteIds];
    state.source = "seed";
  } else {
    // "empty": a brand-new signed-in account — starts EMPTY with the
    // welcome panel's offers; demo data only if explicitly loaded.
    // "anonymous": sign-in landing (see applyAccountChrome).
    state.entries = [];
    state.favouriteIds = [];
    state.source = accountMode;
    state.profile = { name: accountMode === "empty" ? accountViewer?.name || "" : "", tagline: "Blu-ray & 4K, lovingly catalogued.", avatarUrl: "" };
  }
  state.showPrices = loadJSON(STORAGE.showPrices) === true; // default OFF
  const storedCurrency = loadJSON(STORAGE.currency);
  if (storedCurrency) state.currency = normalizeCurrency(storedCurrency); // default SEK; hosted share may preset it
  const profile = loadJSON(STORAGE.profile);
  if (profile && typeof profile === "object") state.profile = { ...state.profile, ...profile };
  state.viewMode = loadJSON(STORAGE.viewMode) === "list" ? "list" : "grid";
  const lb = loadJSON(STORAGE.letterboxd);
  if (lb?.version === 2 && lb.datasets && typeof lb.datasets === "object") {
    for (const ds of ["diary", "watched", "watchlist", "ratings", "reviews"]) {
      if (Array.isArray(lb.datasets[ds]?.records)) state.lb[ds] = lb.datasets[ds].records;
    }
    if (Array.isArray(lb.datasets.profile?.favourites)) state.lb.favourites = lb.datasets.profile.favourites;
    for (const ds of ["diary", "watched", "watchlist", "ratings", "reviews", "profile"]) {
      const m = lb.datasets[ds];
      if (m && typeof m === "object") state.lbMeta[ds] = { fileName: m.fileName || "", importedAt: m.importedAt || null, skipped: m.skipped || 0, warnings: Array.isArray(m.warnings) ? m.warnings : [] };
    }
  } else if (lb && Array.isArray(lb.records)) {
    // Legacy single-diary store (pre-unified): the records are the diary.
    state.lb.diary = lb.records;
    state.lbMeta.diary = { fileName: lb.fileName || "", importedAt: lb.importedAt || null, skipped: 0, warnings: [] };
  }
  syncLbDiaryAlias();
  state.lbMatches = matchWatches(state.lb.diary, state.entries);
  if (Array.isArray(loadJSON(STORAGE.categories))) state.categories = loadJSON(STORAGE.categories);
  const storedMembers = loadJSON(STORAGE.categoryMembers);
  if (storedMembers && typeof storedMembers === "object") state.categoryMembers = storedMembers;
  const storedSections = loadJSON(STORAGE.homeSections);
  if (storedSections && typeof storedSections === "object") state.homeSections = { ...DEFAULT_HOME_SECTIONS, ...storedSections };
  const storedStatVis = loadJSON(STORAGE.statVis);
  if (storedStatVis && typeof storedStatVis === "object") state.statVis = { ...DEFAULT_STAT_VISIBILITY, ...storedStatVis };
  state.tmdbToken = loadJSON(STORAGE.tmdbToken) || "";
  state.tmdbCache = normalizeTmdbCache(loadJSON(STORAGE.tmdbCache));
  // favourites must point at existing entries
  const ids = new Set(state.entries.map((e) => e.id));
  state.favouriteIds = state.favouriteIds.filter((id) => ids.has(id));
}

function persistCollection() {
  if (state.guest) return;
  saveJSON(STORAGE.collection, state.entries);
  saveJSON(STORAGE.favourites, state.favouriteIds);
  saveJSON(STORAGE.source, state.source);
  persistLetterboxd();
}

const LB_DATASET_KEYS = ["diary", "watched", "watchlist", "ratings", "reviews", "profile"];

function syncLbDiaryAlias() {
  state.lbRecords = state.lb.diary;
  state.lbFileName = state.lbMeta.diary?.fileName || "";
  state.lbImportedAt = state.lbMeta.diary?.importedAt || null;
}

function lbAnyData() {
  return state.lb.diary.length || state.lb.watched.length || state.lb.watchlist.length ||
    state.lb.ratings.length || state.lb.reviews.length || state.lb.favourites.length;
}

/** Persist every Letterboxd dataset (versioned store, legacy fields kept).
 *  Profile personal columns (username/email/bio…) are never in state.lb —
 *  only the favourite-film links extracted from profile.csv. Matches are
 *  recomputed here and again on every render, so collection changes (add /
 *  delete / edit) re-split watchlist & favourites automatically. */
function persistLetterboxd() {
  if (state.guest) return;
  state._lbDerived = null;
  syncLbDiaryAlias();
  if (!lbAnyData()) {
    try { localStorage.removeItem(STORAGE.letterboxd); } catch { /* ignore */ }
    state.lbMatches = [];
    return;
  }
  state.lbMatches = matchWatches(state.lb.diary, state.entries);
  const ser = (ds) => ({
    records: state.lb[ds] || [],
    fileName: state.lbMeta[ds]?.fileName || "",
    importedAt: state.lbMeta[ds]?.importedAt || null,
    skipped: state.lbMeta[ds]?.skipped || 0,
    warnings: state.lbMeta[ds]?.warnings || [],
  });
  saveJSON(STORAGE.letterboxd, {
    version: 2,
    datasets: {
      diary: ser("diary"), watched: ser("watched"), watchlist: ser("watchlist"),
      ratings: ser("ratings"), reviews: ser("reviews"),
      profile: { favourites: state.lb.favourites, fileName: state.lbMeta.profile?.fileName || "", importedAt: state.lbMeta.profile?.importedAt || null },
    },
    records: state.lb.diary,
    matches: state.lbMatches,
    fileName: state.lbFileName,
    importedAt: state.lbImportedAt,
  });
}

function letterboxdStats() {
  const matches = matchWatches(state.lb.diary, state.entries);
  return { matches, stats: computeUnifiedLetterboxdStats(state.lb, state.entries) };
}

function lbDerived() {
  if (!state._lbDerived) state._lbDerived = computeUnifiedLetterboxdStats(state.lb, state.entries);
  return state._lbDerived;
}

/* ---------------- small helpers ---------------- */

/** Generative placeholder cover (no real poster / poster failed to load). */
function generatedCoverHTML(e) {
  const m = generatedCoverModel(e);
  const spines = m.box.isBoxSet
    ? `<span class="gen-cover-spines">${spineStyles(m)
        .map((s) => `<i style="--spine-h:${s.hue};height:${s.heightPct}%"></i>`)
        .join("")}${m.box.extraSpines ? `<b class="gen-spines-extra">+${m.box.extraSpines}</b>` : ""}</span>`
    : "";
  return `<span class="gen-cover" data-gen-cover aria-hidden="true">${generatedCoverSVG(m)}<span class="gen-cover-scrim"></span><span class="gen-cover-text">${
    m.yearLabel ? `<span class="gen-cover-year">${esc(m.yearLabel)}</span>` : ""
  }${m.genre ? `<span class="gen-cover-genre">${esc(m.genre)}</span>` : ""}<span class="gen-cover-title">${esc(m.title)}</span><span class="gen-cover-bottom">${spines}${
    m.box.isBoxSet ? `<span class="gen-cover-boxlabel">${esc(m.box.label)}${m.box.sublabel ? ` · ${esc(m.box.sublabel)}` : ""}</span>` : ""
  }${m.director ? `<span class="gen-cover-director">Dir. ${esc(m.director)}</span>` : ""}${
    m.studio ? `<span class="gen-cover-studio">${esc(m.studio)}</span>` : ""
  }</span></span></span>`;
}

const starIcon = (filled) =>
  `<svg viewBox="0 0 24 24" width="17" height="17" fill="${filled ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.6 9.7l5.8-.8z"/></svg>`;

function starsText(rating) {
  if (!rating) return "";
  const full = Math.floor(rating);
  const half = rating - full >= 0.5;
  return "★".repeat(full) + (half ? "½" : "") + "☆".repeat(Math.max(0, 5 - full - (half ? 1 : 0)));
}

function yearLabel(e) {
  if (e.year) return String(e.year);
  if (e.releaseYear) return `Disc ${e.releaseYear}`;
  return "";
}

function metaLine(e) {
  const parts = [];
  const year = yearLabel(e);
  if (year) parts.push(year);
  if (e.studio) parts.push(e.studio);
  if (e.country) parts.push(e.country);
  return parts.join(" · ");
}

function detailLine(e) {
  const parts = [];
  if (e.runtime) parts.push(`${e.runtime} min`);
  const discs = discTotal(e);
  if (discs) parts.push(`${discs} disc${discs === 1 ? "" : "s"}`);
  if (e.slipcover) parts.push("Slipcover");
  if (e.casing) parts.push(e.casing);
  if (e.watched) parts.push("Watched");
  return parts;
}

function priceLine(e) {
  // Hard privacy rule: values only ever rendered when the owner opted in.
  if (!state.showPrices || e.price == null) return "";
  return `<p class="price-line">Paid: ${esc(formatPrice(e.price, state.currency))}</p>`;
}

/* ---------------- card rendering ---------------- */

function cardHTML(e, { favControls = false, index = -1 } = {}) {
  const isFav = state.favouriteIds.includes(e.id);
  const gm = generatedCoverModel(e);
  const cover = sanitizeCoverUrl(e.cover);
  const details = detailLine(e);
  const stars = e.rating ? `<span class="stars" aria-label="Rated ${e.rating} of 5">${starsText(e.rating)}</span>${e.ratingSource === "letterboxd" ? ` <span class="field-hint">(from Letterboxd)</span>` : ""} ` : "";
  const genres = (e.genres || [])
    .slice(0, 3)
    .map((g) => `<span class="genre-chip">${esc(g)}</span>`)
    .join("");
  const moreGenres = (e.genres || []).length > 3 ? `<span class="genre-chip">+${e.genres.length - 3}</span>` : "";
  const key = entryKey(e);
  const catRows = state.categories.length
    ? state.categories
        .map(
          (c) => `<label class="check"><input type="checkbox" data-cat-toggle data-cat-id="${esc(c.id)}" data-entry-id="${esc(e.id)}" ${isMember(state.categoryMembers, c.id, key) ? "checked" : ""} /> ${esc(c.name)}</label>`,
        )
        .join("")
    : `<p class="field-hint" style="margin:4px 0">No custom categories yet.</p>`;
  const addToMenu = `<span class="addto-wrap">
      <button type="button" class="icon-btn" data-action="addto" data-id="${esc(e.id)}" aria-haspopup="true" aria-expanded="false">Add to</button>
      <span class="addto-menu" data-addto-menu-for="${esc(e.id)}" hidden role="menu" aria-label="Add ${esc(e.title)} to favourites or a category">
        <h4>Add “${esc(e.filmTitle || e.title)}” to</h4>
        <label class="check"><input type="checkbox" data-cat-toggle data-cat-id="__favourites__" data-entry-id="${esc(e.id)}" ${isFav ? "checked" : ""} /> Favourites (star)</label>
        ${catRows}
        <span class="addto-new">
          <input type="text" data-new-cat-input placeholder="New category name" aria-label="New category name" />
          <button type="button" class="btn btn-sm" data-action="cat-create" data-id="${esc(e.id)}">Create</button>
        </span>
      </span>
    </span>`;
  const controls = favControls
    ? `<div class="fav-controls">
         <button type="button" class="icon-btn" data-action="fav-up" data-id="${esc(e.id)}" aria-label="Move ${esc(e.title)} up">↑ Move up</button>
         <button type="button" class="icon-btn" data-action="fav-down" data-id="${esc(e.id)}" aria-label="Move ${esc(e.title)} down">↓ Move down</button>
         ${addToMenu}
         <button type="button" class="icon-btn" data-action="edit" data-id="${esc(e.id)}">Edit</button>
       </div>`
    : `<div class="card-actions">
         ${addToMenu}
         <button type="button" class="icon-btn" data-action="edit" data-id="${esc(e.id)}">Edit</button>
         <button type="button" class="icon-btn danger" data-action="delete" data-id="${esc(e.id)}">Delete</button>
       </div>`;
  const guessed = e.matchSource === GUESSED_SOURCE;
  return `<article class="card${guessed ? " card-guessed" : ""}" data-entry-id="${esc(e.id)}">
    ${guessed ? `<span class="guessed-banner" role="img" aria-label="Guessed by title — most popular TMDB title match, may be wrong">Guessed by Title</span>` : ""}
    <div class="poster" style="--h1:${gm.h1};--h2:${gm.h2};--s1:${gm.s1};--l1:${gm.l1};--s2:${gm.s2};--l2:${gm.l2}">
      ${generatedCoverHTML(e)}
      ${cover ? `<img class="cover" src="${esc(cover)}" alt="Cover of ${esc(e.filmTitle || e.title)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()" />` : ""}
      <span class="format-badge">${esc(e.format)}</span>
      <button type="button" class="star-btn" data-action="star" data-id="${esc(e.id)}" aria-pressed="${isFav}" aria-label="${isFav ? "Remove from Home favourites" : "Pin to Home favourites"}: ${esc(e.title)}" title="${isFav ? "Remove from Home favourites" : "Pin to Home favourites"}">${starIcon(isFav)}</button>
    </div>
    <div class="card-body">
      <h3 class="card-title"><button type="button" data-action="edit" data-id="${esc(e.id)}">${esc(e.title)}</button></h3>
      ${metaLine(e) ? `<p class="meta">${esc(metaLine(e))}</p>` : ""}
      ${e.director ? `<p class="submeta">${esc(e.director)}</p>` : ""}
      ${genres || moreGenres ? `<div class="genre-chips">${genres}${moreGenres}</div>` : ""}
      ${stars || details.length ? `<p class="detail-line">${stars}${esc(details.join(" · "))}</p>` : ""}
      ${e.tmdbId && e.matchSource ? `<p class="submeta">TMDB match: ${esc(e.matchConfidence || "")}${e.matchSignals?.length ? ` (${esc(e.matchSignals.join(" + "))})` : ""}</p>` : ""}
      ${e.tmdbVoteAverage != null ? `<p class="submeta">TMDB rating: ${e.tmdbVoteAverage}/10${e.tmdbVoteCount ? ` (${e.tmdbVoteCount} votes)` : ""}</p>` : ""}
      ${e.personalNote ? `<p class="personal-note">My note: ${esc(e.personalNote)}</p>` : ""}
      ${priceLine(e)}
      ${index >= 0 ? "" : controls}
      ${favControls ? controls : ""}
    </div>
  </article>`;
}

/* ---------------- Home ---------------- */

function renderProfile() {
  const name = state.profile.name || "My collection";
  $("#profile-name").textContent = name.endsWith("'s") || name.endsWith("’s") ? `${name} collection` : `${name}’s collection`;
  $("#profile-tagline").textContent = state.profile.tagline || "";
  const avatarBox = $("#profile-avatar");
  const avatarImg = $("#profile-avatar-img");
  const avatarInitialsEl = $("#profile-avatar-initials");
  const avatarUrl = sanitizeAvatar(state.profile.avatarUrl);
  if (avatarImg && avatarInitialsEl) {
    if (avatarUrl !== "") {
      if (avatarImg.getAttribute("src") !== avatarUrl) avatarImg.src = avatarUrl;
      avatarImg.hidden = false;
      avatarInitialsEl.hidden = true;
    } else {
      avatarImg.hidden = true;
      avatarImg.removeAttribute("src");
      avatarInitialsEl.hidden = false;
      avatarInitialsEl.textContent = avatarInitials(name);
    }
  }
  if (avatarBox) {
    avatarBox.classList.toggle("is-editable", !state.guest);
    avatarBox.title = state.guest ? "" : "Change profile picture";
  }
  const editBtn = document.querySelector('[data-action="edit-profile"]');
  if (editBtn) editBtn.hidden = !!state.guest;
  $("#demo-notice").hidden = state.source !== "seed";
}

async function fileToAvatarDataUrl(file) {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const probe = new Image();
      probe.onload = () => resolve(probe);
      probe.onerror = () => reject(new Error("unreadable image"));
      probe.src = objectUrl;
    });
    const longest = Math.max(img.naturalWidth || 1, img.naturalHeight || 1);
    const scale = Math.min(1, AVATAR_MAX_DIMENSION / longest);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    canvas.height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", AVATAR_JPEG_QUALITY);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function renderCustomizePanel() {
  const panel = $("#customize-panel");
  if (!panel) return;
  const sec = (key, label) =>
    `<label class="check"><input type="checkbox" data-home-section="${esc(key)}" ${visOn(state.homeSections, key) ? "checked" : ""} /> ${esc(label)}</label>`;
  const catToggles = state.categories.map((c) => sec(`cat:${c.id}`, c.name)).join("");
  const catManager = state.categories.length
    ? state.categories
        .map((c) => {
          const n = resolveCategoryEntries(state.entries, state.categoryMembers[c.id] || [], entryKey).length;
          return `<div class="cat-manager-row"><input type="text" value="${esc(c.name)}" data-cat-rename-input="${esc(c.id)}" aria-label="Rename category ${esc(c.name)}" /><button type="button" class="btn btn-ghost btn-sm" data-action="cat-rename" data-id="${esc(c.id)}">Rename</button><span class="submeta">${n} title(s)</span><button type="button" class="btn btn-danger-ghost btn-sm" data-action="cat-delete" data-id="${esc(c.id)}">Delete category</button></div>`;
        })
        .join("")
    : `<p class="hint">No custom categories yet — create one from any title’s “Add to” menu in Library or Home.</p>`;
  panel.innerHTML = `<h3>Show on Home</h3>
    <div class="customize-grid">
      ${sec("statChips", "Stat chips")}${sec("favourites", "Favourites")}${sec("letterboxd", "Letterboxd panel")}${sec("boxSets", "Box-set suggestions")}${sec("byRating", "Highest rated suggestions")}${sec("oldest", "Oldest films suggestions")}${sec("longest", "Longest films suggestions")}${sec("lastAdded", "Last added suggestions")}${sec("recentReleases", "Newest disc releases suggestions")}${catToggles}
    </div>
    <h3>Your categories</h3>
    ${catManager}
    <p class="hint">Deleting a category removes the list only — never its titles. Individual Home stat chips are toggled per-stat on the Stats page (each stat has a “Show on Home” button).</p>`;
}

function renderHome() {
  renderCustomizePanel();
  const stats = computeStats(state.entries);
  const favs = state.favouriteIds.map((id) => state.entries.find((e) => e.id === id)).filter(Boolean);
  const byFormatCount = Object.fromEntries(stats.byFormat.map((f) => [f.key, f.count]));
  const sv = (k) => visOn(state.statVis, k);
  const chips = [];
  if (sv("titles")) chips.push(`<strong>${stats.total}</strong>&nbsp;titles`);
  if (sv("formats")) {
    chips.push(`<strong>${byFormatCount["4K UHD"] || 0}</strong>&nbsp;on 4K UHD`);
    chips.push(`<strong>${byFormatCount["Blu-ray"] || 0}</strong>&nbsp;on Blu-ray`);
  }
  if (sv("studios")) chips.push(`<strong>${stats.byStudio.length}</strong>&nbsp;studios`);
  if (sv("countries")) chips.push(`<strong>${stats.byCountry.length}</strong>&nbsp;countries`);
  if (sv("favourites")) chips.push(`<strong>${favs.length}</strong>&nbsp;favourites`);
  if (sv("runtime") && stats.runtime.covered) chips.push(`<strong>${formatRuntime(stats.runtime.minutes)}</strong>&nbsp;of film (runtime known for ${stats.runtime.covered})`);
  if (sv("yearSpan")) {
    if (stats.filmYearSpan) chips.push(`<strong>${stats.filmYearSpan.min}–${stats.filmYearSpan.max}</strong>&nbsp;film years`);
    else if (stats.releaseYearSpan) chips.push(`<strong>${stats.releaseYearSpan.min}–${stats.releaseYearSpan.max}</strong>&nbsp;disc releases`);
  }
  const topGenre = stats.topGenres[0];
  if (sv("topGenre") && topGenre) chips.push(`Mostly&nbsp;<strong>${esc(topGenre.key)}</strong>`);
  const chipsEl = $("#home-chips");
  chipsEl.hidden = !visOn(state.homeSections, "statChips") || chips.length === 0;
  chipsEl.innerHTML = chips.map((c) => `<span class="chip"><span class="dot" aria-hidden="true">●</span>${c}</span>`).join("");

  $("#home-fav-section").hidden = !visOn(state.homeSections, "favourites");
  $("#home-favourites").innerHTML = favs.map((e, i) => cardHTML(e, { favControls: true, index: i })).join("");
  $("#home-fav-empty").hidden = favs.length > 0;

  // Custom category sections (user lists; membership survives re-import by key).
  $("#home-categories").innerHTML = state.categories
    .filter((c) => visOn(state.homeSections, `cat:${c.id}`))
    .map((c) => {
      const items = resolveCategoryEntries(state.entries, state.categoryMembers[c.id] || [], entryKey);
      if (!items.length) return "";
      return `<div class="suggest-group"><h3>${esc(c.name)}</h3><p class="hint">Your category · ${items.length} title(s). Manage it with Customize Home above.</p><div class="card-grid">${items.map((e) => cardHTML(e)).join("")}</div></div>`;
    })
    .join("");

  // Compact Letterboxd panel (full section lives in Stats).
  const lbHome = $("#home-letterboxd");
  if (!lbAnyData() && state.guestLetterboxd) {
    // Shared/hosted view: aggregates only (the raw watch log never travels).
    const lb = state.guestLetterboxd;
    lbHome.innerHTML = visOn(state.homeSections, "letterboxd")
      ? `<div class="notice" style="margin-top:18px"><p><strong>Letterboxd (shared summary):</strong> ${lb.totalWatches ?? 0} watches logged${lb.lastWatchedOwned ? ` · Last watched owned: <strong>${esc(lb.lastWatchedOwned.title)}</strong> (${esc(lb.lastWatchedOwned.date || "")})` : ""}${lb.avgRating != null ? ` · Average rating ${lb.avgRating}` : ""}</p></div>`
      : "";
  } else if (lbAnyData() && visOn(state.homeSections, "letterboxd")) {
    const { stats: lb } = letterboxdStats();
    const topGap = lb.gaps[0];
    const bits = [];
    if (sv("lbWatches")) bits.push(`${lb.totalWatches} watches logged`);
    if (sv("lbOwned")) bits.push(`${lb.uniqueOwnedWatched} owned title(s) watched (${lb.pctCollectionWatched}% of your collection)`);
    if (lb.favouritesMatchedIds.length) bits.push(`${lb.favouritesMatchedIds.length} of your Letterboxd favourites owned`);
    if (lb.watchlistNotOwned.length) bits.push(`${lb.watchlistNotOwned.length} watchlist title(s) not yet owned`);
    if (sv("lbLast") && lb.lastWatchedOwned) bits.push(`Last watched owned: <strong>${esc(lb.lastWatchedOwned.title)}</strong> (${esc(lb.lastWatchedOwned.date || "")})`);
    if (sv("lbGap") && topGap) bits.push(`Watched often but not owned: <strong>${esc(topGap.title)}</strong> (${topGap.watches}×)`);
    lbHome.innerHTML = bits.length
      ? `<div class="notice" style="margin-top:18px"><p><strong>Letterboxd:</strong> ${bits.join(" · ")}</p><button type="button" class="btn btn-ghost btn-sm" data-action="goto-stats">Letterboxd stats</button></div>`
      : "";
  } else {
    lbHome.innerHTML = "";
  }

  const s = suggestions(state.entries, state.favouriteIds);
  const hs = (k) => visOn(state.homeSections, k);
  const groups = [];
  const group = (title, items, visKey, hint = "") => {
    if (visKey && !hs(visKey)) return;
    if (!items.length) return;
    groups.push(`<div class="suggest-group"><h3>${esc(title)}</h3>${hint ? `<p class="hint">${esc(hint)}</p>` : ""}<div class="card-grid">${items.map((e) => cardHTML(e)).join("")}</div></div>`);
  };
  // Box sets first (prominent suggestions group, distinct from Favourites).
  if (s.boxSets.length) {
    group("Box sets", s.boxSets, "boxSets", "Biggest sets by disc count, then title. Star one to add it to favourites.");
  } else if (state.entries.length && hs("boxSets")) {
    groups.push(`<div class="suggest-group"><h3>Box sets</h3><p class="hint">Biggest sets by disc count, then title. Star one to add it to favourites.</p><p class="empty-note">No box sets or multi-disc sets detected in this collection yet (needs a Collection/Trilogy/Box set-style title or 3+ discs). Suggestions never fill your Favourites automatically.</p></div>`);
  }
  group("Highest rated by you", s.byRating, "byRating");
  group("Oldest films you own", s.oldest, "oldest");
  group("Longest films", s.longest, "longest");
  group("Last added to your collection", s.lastAdded, "lastAdded");
  group("Newest disc releases", s.recentReleases, "recentReleases");
  $("#home-suggestions").innerHTML = state.entries.length
    ? groups.join("") || `<p class="empty-note">Star titles in Library to build your Home shelf.</p>`
    : `<p class="empty-note">Your collection is empty. Import a blu-ray.com .csv or .xlsx file in Library, or add your first title yourself.</p>`;
}

/* ---------------- Library ---------------- */

function rebuildFilterOptions() {
  const opts = filterOptions(state.entries);
  const fill = (sel, values, allLabel, formatFn = (v) => v) => {
    const el = $(sel);
    const current = el.value;
    el.innerHTML = `<option value="">${allLabel}</option>` + values.map((v) => `<option value="${esc(v)}">${esc(formatFn(v))}</option>`).join("");
    if ([...el.options].some((o) => o.value === current)) el.value = current;
  };
  fill("#filter-format", opts.formats, "All formats");
  fill("#filter-genre", opts.genres, "All genres");
  fill("#filter-decade", opts.decades, "All decades", (v) => `${v}s`);
  fill("#filter-studio", opts.studios, "All studios");
  fill("#filter-country", opts.countries, "All countries");
}

/** Price sorting exists only in the owner's prices-visible view; in guest
 *  views or with prices hidden the options are disabled and a persisted
 *  price sort falls back to Title, so order never leaks relative prices. */
function priceSortAllowed() {
  return state.showPrices === true && !state.guest;
}

function refreshSortOptions() {
  const sel = $("#sort-select");
  if (!sel) return;
  const allowed = priceSortAllowed();
  sel.querySelectorAll("[data-price-sort]").forEach((o) => { o.disabled = !allowed; });
  const hint = $("#sort-price-hint");
  if (hint) hint.hidden = allowed;
  if (!allowed && (sel.value === "price-asc" || sel.value === "price-desc")) {
    sel.value = "title";
    saveJSON(STORAGE.sort, "title");
  }
}

function currentFilters() {
  return {
    query: $("#filter-query").value,
    format: $("#filter-format").value,
    genre: $("#filter-genre").value,
    decade: $("#filter-decade").value,
    studio: $("#filter-studio").value,
    country: $("#filter-country").value,
    favouritesOnly: $("#filter-favs").checked,
    reviewOnly: $("#filter-review")?.checked || false,
    favouriteIds: state.favouriteIds,
    sort: $("#sort-select").value,
    allowPriceSort: priceSortAllowed(),
  };
}

function renderLibrary() {
  refreshSortOptions();
  rebuildFilterOptions();
  const grid = $("#library-grid");
  grid.classList.toggle("list", state.viewMode === "list");
  $("#view-grid-btn").setAttribute("aria-pressed", String(state.viewMode === "grid"));
  $("#view-list-btn").setAttribute("aria-pressed", String(state.viewMode === "list"));
  let filtered = filterEntries(state.entries, currentFilters());
  const reviewQ = buildReviewQueue(state.entries, state.tmdbCache);
  const reviewCountEl = $("#review-count");
  if (reviewCountEl) reviewCountEl.textContent = reviewQ.length ? `(${reviewQ.length})` : "";
  if (currentFilters().reviewOnly) {
    const ids = new Set(reviewQ.map((i) => i.entry.id));
    filtered = filtered.filter((e) => ids.has(e.id));
  }
  grid.innerHTML = filtered.map((e) => cardHTML(e)).join("");
  $("#library-count").textContent =
    state.entries.length === 0
      ? "Your collection is empty."
      : `Showing ${filtered.length} of ${state.entries.length} titles`;
  const empty = $("#library-empty");
  if (state.entries.length === 0) {
    empty.hidden = false;
    empty.innerHTML = `Nothing here yet — press <strong>“Add a title yourself”</strong> to start your collection by hand, or import a .csv / .xlsx above.`;
  } else if (filtered.length === 0) {
    empty.hidden = false;
    empty.textContent = "No titles match those filters. Try clearing the search or choosing “All” filters.";
  } else {
    empty.hidden = true;
  }
}

/* ---------------- Stats ---------------- */

function statVisBtn(key) {
  const on = visOn(state.statVis, key);
  return `<button type="button" class="icon-btn stat-vis-btn" data-action="stat-vis" data-key="${esc(key)}" aria-pressed="${on}" title="Toggle whether this stat appears as a chip/panel on Home">Show on Home: ${on ? "On" : "Off"}</button>`;
}

function barChartHTML(title, hint, rows, { limit = 12, visKey = null } = {}) {
  const shown = rows.slice(0, limit);
  if (!shown.length) {
    return `<section class="chart-panel"><div class="chart-head"><div><h3>${esc(title)}</h3><p class="hint">${esc(hint)}</p></div>${visKey ? statVisBtn(visKey) : ""}</div><p class="empty-note">No data for this breakdown yet.</p></section>`;
  }
  const max = Math.max(...shown.map((r) => r.count));
  const totalForPct = rows.reduce((s, r) => s + r.count, 0) || 1;
  const bars = shown
    .map((r) => {
      const pct = Math.round((r.count / totalForPct) * 100);
      const width = Math.max(2, Math.round((r.count / max) * 100));
      return `<div class="bar-row"><span class="bar-label" title="${esc(r.label || r.key)}">${esc(r.label || r.key)}</span><span class="bar-track"><span class="bar-fill" style="display:block;width:${width}%"></span></span><span class="bar-value">${r.count} <span class="pct">${pct}%</span></span></div>`;
    })
    .join("");
  return `<section class="chart-panel"><div class="chart-head"><div><h3>${esc(title)}</h3><p class="hint">${esc(hint)}</p></div>${visKey ? statVisBtn(visKey) : ""}</div>${bars}</section>`;
}

let pendingLb = null;
let pendingBatch = null;

/* Letterboxd import controls live only in Settings → Imports (static markup
 * in index.html). Stats shows results plus an "Import…" navigation button. */
const LB_DS_LABELS = { diary: "Diary (dated watches)", watched: "Watched (all films ever watched)", watchlist: "Watchlist", ratings: "Ratings", reviews: "Reviews", profile: "Profile favourites" };

function renderLbImportPreview() {
  const box = $("#lb-preview");
  if (!box) return;
  if (!pendingLb) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  // Counts are computed against the WOULD-BE merged datasets (existing data
  // with the pending datasets replacing theirs), so a zip or a profile.csv
  // imported alongside watched.csv resolves favourites correctly in preview.
  const pend = pendingLb.datasets || {};
  const merged = { ...state.lb };
  for (const ds of ["diary", "watched", "watchlist", "ratings", "reviews"]) if (pend[ds]) merged[ds] = pend[ds].records;
  if (pend.profile) merged.favourites = pend.profile.favourites;
  const uni = computeUnifiedLetterboxdStats(merged, state.entries);
  const blocks = LB_DATASET_KEYS.filter((ds) => pend[ds]).map((ds) => {
    const p = pend[ds];
    const items = [];
    if (ds === "profile") {
      items.push(`<li>${p.favourites.length} favourite film link(s) in profile.csv — matched in your collection: ${uni.favouritesMatchedIds.length} · not in collection: ${uni.favouritesNotOwned.length} (resolved via the same links in watched/ratings/reviews)</li>`);
    } else {
      const m = matchWatches(p.records, state.entries);
      const matched = m.filter((x) => x.entryId).length;
      items.push(`<li>${p.records.length} row(s)${p.skipped ? `, ${p.skipped} skipped without a title` : ""} — matched to your collection: ${matched} · not in collection: ${p.records.length - matched}</li>`);
      if (ds === "diary") {
        const s = computeUnifiedLetterboxdStats({ diary: p.records }, state.entries);
        items.push(`<li>Date span: ${esc(s.dateSpan ? `${s.dateSpan.min} – ${s.dateSpan.max}` : "no parseable dates")}</li>`);
      }
      if (ds === "watchlist") items.push(`<li>Of those, already owned: ${uni.watchlistOwned.length} · not owned (buy/gap list): ${uni.watchlistNotOwned.length}</li>`);
    }
    for (const w of p.warnings || []) items.push(`<li>${esc(w)}</li>`);
    return `<li><strong>${esc(LB_DS_LABELS[ds])}</strong>${p.zipEntry ? ` (from ${esc(p.zipEntry)} in the zip)` : ""}
      <ul style="margin:4px 0;color:var(--muted);font-size:0.9rem">${items.join("")}</ul></li>`;
  });
  const dsCount = Object.keys(pend).length;
  box.hidden = false;
  box.innerHTML = `
    <div style="margin-top:14px;background:var(--bg2);border:1px solid var(--line);border-radius:12px;padding:14px 16px">
      <strong>Parsed “${esc(pendingLb.fileName)}”</strong> — ${dsCount} dataset(s) recognised${pendingLb.zipEntries ? ` in the zip (${esc(pendingLb.zipEntries.join(", "))})` : ""}.
      <ul style="margin:8px 0;color:var(--muted);font-size:0.9rem">${blocks.join("")}</ul>
      ${pend.profile ? `<label class="check"><input type="checkbox" id="lb-profile-replace-favs" /> Replace my Favourites with the matched profile favourites <span class="field-hint">(default off — matched favourites are appended to Favourites in profile order; existing favourites are kept)</span></label>` : ""}
      <p class="hint">Saving replaces only the dataset(s) above; anything already imported under other headings stays. Nothing is saved until you confirm.</p>
      <div class="card-actions" style="margin-top:0;padding-top:0">
        <button type="button" class="btn btn-sm" data-action="confirm-lb">Save Letterboxd data (${dsCount} dataset${dsCount === 1 ? "" : "s"})</button>
        <button type="button" class="btn btn-ghost btn-sm" data-action="cancel-lb">Cancel</button>
      </div>
    </div>`;
}

function renderLbImportState() {
  renderLbImportPreview();
  const msg = $("#lb-import-result");
  if (msg) msg.textContent = state.lbMessage || "";
}

function letterboxdSectionHTML() {
  const { stats: lb } = letterboxdStats();
  const lbMessageHTML = state.lbMessage ? `<p class="import-result" role="status" aria-live="polite">${esc(state.lbMessage)}</p>` : "";
  const importNav = `
    <div class="card-actions" style="margin-top:12px">
      <button type="button" class="btn btn-ghost btn-sm" data-action="goto-imports" data-target="lb-import-settings">Import…</button>
      <span class="field-hint">All Letterboxd imports and per-dataset clearing live in Settings → Imports. Results here recompute whenever your collection changes.</span>
    </div>`;
  const dsCount = (ds) => (ds === "profile" ? state.lb.favourites.length : state.lb[ds]?.length || 0);
  if (!lb.hasData) {
    const empties = LB_DATASET_KEYS.map((ds) => `<div class="lb-row"><span class="lb-row-title">${esc(LB_DS_LABELS[ds])}</span><span class="submeta">not imported yet</span></div>`).join("");
    return `<section class="chart-panel" style="margin-top:16px"><h3>Letterboxd</h3>
      <p class="empty-note">No Letterboxd data imported yet — watch behaviour vs your collection will appear here once you import diary.csv, watched.csv, watchlist.csv, ratings.csv, reviews.csv, profile.csv, or the full export .zip under Settings → Imports. No numbers are invented before then.</p>
      ${empties}
      ${lbMessageHTML}
      ${importNav}</section>`;
  }
  const mostWatched = lb.mostWatchedOwned.length
    ? lb.mostWatchedOwned.map((m) => `<div class="bar-row" style="grid-template-columns:1fr auto"><span class="bar-label" title="${esc(m.title)}">${esc(m.title)}${m.year ? ` (${m.year})` : ""}</span><span class="bar-value">${m.watches} watch${m.watches === 1 ? "" : "es"}${m.rewatches ? ` · ${m.rewatches} rewatch${m.rewatches === 1 ? "" : "es"}` : ""}${m.lastWatched ? ` · last ${esc(m.lastWatched)}` : ""}</span></div>`).join("")
    : `<p class="empty-note">None of the logged watches matched a title in your collection yet.</p>`;
  const gaps = lb.gaps.length
    ? lb.gaps.slice(0, 10).map((g) => `<div class="lb-row"><span class="lb-row-title">${esc(g.title)}${g.year ? ` <span class="submeta">(${g.year})</span>` : ""}</span><span class="submeta">${g.watches}× watched${g.rewatches ? ` · ${g.rewatches} rewatch` : ""}${g.lastWatched ? ` · last ${esc(g.lastWatched)}` : ""}${g.avgRating != null ? ` · avg ★${g.avgRating}` : ""}</span></div>`).join("")
    : `<p class="empty-note">Every logged watch matched your collection — no gaps.</p>`;
  const metaBits = LB_DATASET_KEYS.filter((ds) => state.lbMeta[ds]).map((ds) => `${esc(LB_DS_LABELS[ds])}: “${esc(state.lbMeta[ds].fileName || ds)}”${state.lbMeta[ds].importedAt ? ` · imported ${esc(String(state.lbMeta[ds].importedAt).slice(0, 10))}` : ""} · ${ds === "profile" ? state.lb.favourites.length : state.lb[ds]?.length || 0} row(s)`).join("<br />");
  const titleRows = (items, fmt) => items.length ? items.map(fmt).join("") : `<p class="empty-note">None yet.</p>`;
  const favMatchedRows = titleRows(lb.favouritesMatchedIds.map((id) => state.entries.find((e) => e.id === id)).filter(Boolean), (e) => `<div class="lb-row"><span class="lb-row-title">${esc(e.title)}${e.year ? ` <span class="submeta">(${e.year})</span>` : ""}</span><span class="submeta">in Favourites</span></div>`);
  const favNotOwnedResolved = lb.favouritesNotOwned.filter((f) => f.resolved);
  const favUnresolved = lb.favouritesNotOwned.filter((f) => !f.resolved).length;
  const favNotOwnedRows = titleRows(favNotOwnedResolved, (f) => `<div class="lb-row"><span class="lb-row-title">${esc(f.title)}${f.year ? ` <span class="submeta">(${f.year})</span>` : ""}</span><span class="submeta">favourite, not in collection</span></div>`)
    + (favUnresolved ? `<p class="hint">${favUnresolved} favourite link(s) could not be resolved to a title — import watched.csv or ratings.csv (same links) and they will resolve.</p>` : "");
  const wlOwnedRows = titleRows(lb.watchlistOwned.slice(0, 15), (w) => `<div class="lb-row"><span class="lb-row-title">${esc(w.title)}${w.year ? ` <span class="submeta">(${w.year})</span>` : ""}</span><span class="submeta">already owned</span></div>`);
  const wlNotOwnedRows = titleRows(lb.watchlistNotOwned.slice(0, 15), (w) => `<div class="lb-row"><span class="lb-row-title">${esc(w.title)}${w.year ? ` <span class="submeta">(${w.year})</span>` : ""}</span><span class="submeta">not in collection</span></div>`);
  const distText = Object.entries(lb.ratingDistribution).sort((a, b) => Number(b[0]) - Number(a[0])).map(([k, v]) => `★${k}: ${v}`).join(" · ");
  return `<section class="chart-panel" style="margin-top:16px"><h3>Letterboxd</h3>
    <p class="hint" data-lb-disclaimer>Your Letterboxd data stays in your private database: the raw watch log, ratings and reviews are parsed in this browser and saved only to your own database row — never published, and never included in share files (a share carries Letterboxd aggregates only, and only when you opt in).</p>
    <p class="hint">${metaBits}<br />Matched by title + film year (TMDB id / Letterboxd slug fallbacks); matching never changes collection titles, and TMDB scores never touch your personal rating. Clearing any dataset lives in Settings → Imports.</p>
    ${lb.datasets.watched ? `<p class="hint">Watched set = diary ∪ watched.csv (${lb.watchedOnlyIds.length} owned title(s) only in watched.csv count as watched-once, no date). Letterboxd stars update each matched title’s “My rating”: the latest diary rating wins, then ratings.csv, then reviews.csv.</p>` : ""}
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-value">${lb.totalWatches}</div><div class="kpi-label">Watches logged</div><div class="kpi-sub">${lb.dateSpan ? `${lb.dateSpan.min} – ${lb.dateSpan.max}` : "no parseable dates"}</div>${statVisBtn("lbWatches")}</div>
      <div class="kpi"><div class="kpi-value">${lb.ownedWatches}</div><div class="kpi-label">Watches of owned titles</div><div class="kpi-sub">${lb.uniqueOwnedWatched} unique owned title(s) matched</div></div>
      <div class="kpi"><div class="kpi-value">${lb.pctCollectionWatched}%</div><div class="kpi-label">Of your collection watched</div><div class="kpi-sub">${lb.uniqueOwnedWatched} of ${lb.collectionTotal} titles</div>${statVisBtn("lbOwned")}</div>
      <div class="kpi"><div class="kpi-value">${lb.avgRating != null ? `★${lb.avgRating}` : "—"}</div><div class="kpi-label">Average Letterboxd rating given</div><div class="kpi-sub">${lb.ratedCount} rated watch(es)</div></div>
      <div class="kpi"><div class="kpi-value" style="font-size:1.05rem;padding-top:6px">${lb.lastWatchedOwned ? esc(lb.lastWatchedOwned.title) : "—"}</div><div class="kpi-label">Last watched owned title</div><div class="kpi-sub">${lb.lastWatchedOwned ? esc(lb.lastWatchedOwned.date || "") : "none matched yet"}</div>${statVisBtn("lbLast")}</div>
    </div>
    <h3 style="margin-top:18px">Most-watched owned titles</h3>
    ${mostWatched}
    <h3 style="margin-top:18px">Watched often but not in your collection (gap / wishlist) ${statVisBtn("lbGap")}</h3>
    ${gaps}
    ${dsCount("profile") ? `<h3 style="margin-top:18px">Your Letterboxd favourites</h3>
    <p class="hint">${lb.favouritesMatchedIds.length} of ${state.lb.favourites.length} favourite(s) are in your collection (matched ones were added to Favourites when profile.csv was imported). The rest stay listed below — never force-added.</p>
    ${favMatchedRows}${favNotOwnedRows}` : ""}
    ${dsCount("watchlist") ? `<h3 style="margin-top:18px">Watchlist vs your collection (${lb.watchlistOwned.length} owned · ${lb.watchlistNotOwned.length} not owned)</h3>
    <p class="hint">Already owned:</p>${wlOwnedRows}
    <p class="hint">Not in your collection (buy / wishlist gaps, in your watchlist order):</p>${wlNotOwnedRows}` : ""}
    ${dsCount("ratings") ? `<h3 style="margin-top:18px">Your ratings</h3>
    <p class="hint">${lb.ratingsMatchedRows} rating row(s) matched owned titles — copied to each title’s “My rating” on import (latest diary rating wins, then ratings.csv, then reviews.csv; unrated entries never clear a rating). Distribution: ${esc(distText || "—")}</p>` : ""}
    ${dsCount("reviews") ? `<h3 style="margin-top:18px">Your reviews</h3>
    <p class="hint">${lb.reviewsUniqueOwned} owned title(s) reviewed · ${lb.reviewsMatchedRows} matched review(s)${lb.latestReviewDate ? ` · latest review ${esc(lb.latestReviewDate)}` : ""}. Your review text shows in that title’s Edit view.</p>` : ""}
    ${lbMessageHTML}
      ${importNav}
  </section>`;
}

function renderStats() {
  const root = $("#stats-root");
  const stats = computeStats(state.entries, { showPrices: state.showPrices });
  if (!state.entries.length) {
    root.innerHTML = `<h2>Stats</h2><p class="empty-note">No titles yet. Import a collection under Settings → Imports (or add titles in Library) and your stats will appear here.</p>${letterboxdSectionHTML()}`;
    return;
  }
  const span = stats.filmYearSpan;
  const spanLabel = span ? `${span.min} – ${span.max}` : stats.releaseYearSpan ? `${stats.releaseYearSpan.min} – ${stats.releaseYearSpan.max}` : "—";
  const spanSub = span ? `film years · known for ${span.covered} of ${stats.total}` : `disc release years · known for ${stats.releaseYearSpan?.covered ?? 0} of ${stats.total}`;
  const decadeRows = stats.byDecade.map((d) => ({ key: d.key, label: d.label, count: d.count }));
  const countryNames = { UK: "UK", US: "US", SE: "Sweden", DE: "Germany", FR: "France", FI: "Finland", NL: "Netherlands", DK: "Denmark", IT: "Italy", JP: "Japan", CA: "Canada", AU: "Australia" };
  const coverageNotes = [];
  if (stats.runtime.covered < stats.total) coverageNotes.push(`Runtime is missing for ${stats.total - stats.runtime.covered} title(s) — totals count only the ${stats.runtime.covered} with runtime data.`);
  if (stats.byGenre.length === 0) coverageNotes.push("No genre data in this collection yet: import a file with a Genre column, or fill genres in via Edit.");
  if (stats.filmYearSpan == null) coverageNotes.push("No film years in this collection: the decade chart falls back to disc release years.");
  else if (stats.filmYearSpan.covered < stats.total) coverageNotes.push(`Film year is known for ${stats.filmYearSpan.covered} of ${stats.total} titles; the decade chart uses the disc release year as fallback for ${stats.decadeFallback} title(s).`);

  const pricePanel = state.showPrices
    ? stats.price && stats.price.count
      ? `<section class="chart-panel"><h3>Purchase prices (visible only to you)</h3><p class="hint">Shown in ${esc(state.currency)} (Settings). Amounts are plain summed numbers from your file with currencies stripped and <strong>no conversion applied</strong> — the figure is the raw sum, merely formatted in ${esc(state.currency)}. ${stats.price.count} title(s) have a price.</p>
           <div class="kpi-grid">
             <div class="kpi"><div class="kpi-value">${esc(formatPrice(stats.price.total, state.currency))}</div><div class="kpi-label">Total paid (plain sum, no conversion)</div></div>
             <div class="kpi"><div class="kpi-value">${esc(formatPrice(stats.price.average, state.currency))}</div><div class="kpi-label">Average per priced title</div></div>
             <div class="kpi"><div class="kpi-value">${esc(formatPrice(stats.price.mostExpensive?.price, state.currency))}</div><div class="kpi-label">Most expensive: ${esc(stats.price.mostExpensive?.title)}</div></div>
           </div></section>`
      : `<section class="chart-panel"><h3>Purchase prices</h3><p class="hint">Show-prices is on, but no title in this collection has a price yet.</p></section>`
    : `<section class="chart-panel"><h3>Purchase prices</h3><p class="hint">Hidden. Prices never appear here while “Show prices” is off — open the Settings tab and turn it on there if you want to see totals. When shown they are plain sums with currencies disregarded, no conversion.</p></section>`;

  root.innerHTML = `
    <h2>Stats</h2>
    <p class="hint">Computed live from all ${stats.total} titles in your collection.</p>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-value">${stats.total}</div><div class="kpi-label">Titles</div><div class="kpi-sub">${stats.totalDiscs} discs total (${stats.totalBluRay} Blu-ray · ${stats.totalDvd} DVD)</div>${statVisBtn("titles")}</div>
      <div class="kpi"><div class="kpi-value">${esc(spanLabel)}</div><div class="kpi-label">Year span</div><div class="kpi-sub">${esc(spanSub)}</div>${statVisBtn("yearSpan")}</div>
      <div class="kpi"><div class="kpi-value">${formatRuntime(stats.runtime.minutes)}</div><div class="kpi-label">Total runtime</div><div class="kpi-sub">${stats.runtime.minutes.toLocaleString("en")} minutes · ${stats.runtime.covered} of ${stats.total} titles</div>${statVisBtn("runtime")}</div>
      <div class="kpi"><div class="kpi-value">${stats.byStudio.length}</div><div class="kpi-label">Studios / publishers</div><div class="kpi-sub">Top: ${esc(stats.topStudios[0]?.key || "—")}</div>${statVisBtn("studios")}</div>
      <div class="kpi"><div class="kpi-value">${stats.byCountry.length}</div><div class="kpi-label">Countries / regions</div><div class="kpi-sub">Top: ${esc(stats.topGenres[0] ? stats.byCountry[0]?.key || "—" : "—")}</div>${statVisBtn("countries")}</div>
      <div class="kpi"><div class="kpi-value">${state.favouriteIds.length}</div><div class="kpi-label">Favourites</div><div class="kpi-sub">pinned to Home by you</div>${statVisBtn("favourites")}</div>
      <div class="kpi"><div class="kpi-value">${stats.byGenre[0] ? esc(stats.byGenre[0].key) : "—"}</div><div class="kpi-label">Top genre</div><div class="kpi-sub">${stats.byGenre[0] ? `${stats.byGenre[0].count} titles carry it` : "no genre data yet"}</div>${statVisBtn("topGenre")}</div>
    </div>
    ${coverageNotes.length ? `<p class="hint">${coverageNotes.map(esc).join(" ")}</p>` : ""}
    ${(() => {
      const confident = state.entries.filter((e) => e.tmdbId && e.matchSource !== GUESSED_SOURCE).length;
      const guessedN = state.entries.filter((e) => e.matchSource === GUESSED_SOURCE).length;
      const suggestedN = Object.values(state.tmdbCache?.bySearch || {}).filter((r) => r.suggestion && r.decided !== "confirmed").length;
      const unmatchedN = state.entries.length - confident - guessedN;
      const reviewN = buildReviewQueue(state.entries, state.tmdbCache).length;
      return `<p class="hint">TMDB enrichment: ${confident} matched confidently · ${suggestedN} suggestion(s) awaiting review · ${guessedN} guessed by title (red banner) · ${unmatchedN} not matched yet. <button type="button" class="btn btn-ghost btn-sm" data-action="open-review">Review matches (${reviewN})</button></p>`;
    })()}
    <div class="chart-grid">
      ${barChartHTML("By format", "Editions in the collection.", stats.byFormat, { visKey: "formats" })}
      ${barChartHTML("By decade", `Film decade where known, disc-release decade as fallback${stats.decadeUnknown ? ` · ${stats.decadeUnknown} title(s) have neither year` : ""}.`, decadeRows)}
      ${barChartHTML("By genre", "A title with several genres counts once in each. Top genres highlighted in the KPIs above.", stats.byGenre)}
      ${barChartHTML("Top studios / publishers", "Most titles in your collection.", stats.byStudio, { limit: 10 })}
      ${barChartHTML("By country / region", "Edition country codes as imported (SE, UK, US…).", stats.byCountry.map((c) => ({ ...c, label: countryNames[c.key] ? `${c.key} · ${countryNames[c.key]}` : c.key })))}
      ${pricePanel}
    </div>
    ${letterboxdSectionHTML()}`;
}

/* ---------------- tabs & render all ---------------- */

function setTab(tab) {
  state.tab = tab;
  for (const name of ["home", "library", "stats", "settings"]) {
    $(`#view-${name}`).hidden = name !== tab;
    $(`#tab-${name}`).setAttribute("aria-selected", String(name === tab));
  }
  if (tab === "stats") renderStats();
  if (tab === "home") renderHome();
  if (tab === "library") renderLibrary();
  if (tab === "settings") {
    refreshTmdbSettings();
    refreshSharePreview();
    renderLbImportState();
  }
}

function renderAll() {
  state._lbDerived = null; // recomputed lazily (cards/stats) from current entries + datasets
  applyAccountChrome();
  refreshStorageWarning();
  renderProfile();
  renderHome();
  renderLibrary();
  renderStats();
  $("#show-prices").checked = state.showPrices;
  $("#currency-select").value = state.currency;
}

/* ---------------- favourites ---------------- */

function toggleFavourite(id) {
  if (state.favouriteIds.includes(id)) {
    state.favouriteIds = state.favouriteIds.filter((f) => f !== id);
  } else {
    state.favouriteIds = [...state.favouriteIds, id];
  }
  persistCollection();
  renderHome();
  renderLibrary();
}

function moveFavourite(id, dir) {
  const i = state.favouriteIds.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= state.favouriteIds.length) return;
  const next = [...state.favouriteIds];
  [next[i], next[j]] = [next[j], next[i]];
  state.favouriteIds = next;
  persistCollection();
  renderHome();
}

/* ---------------- entry dialog ---------------- */

const dialog = () => $("#entry-dialog");
const entryForm = () => $("#entry-form");

function fillForm(entry) {
  const form = entryForm();
  const set = (name, value) => {
    const el = form.elements.namedItem(name);
    if (el) el.value = value ?? "";
  };
  const setChecked = (name, value) => {
    const el = form.elements.namedItem(name);
    if (el) el.checked = Boolean(value);
  };
  set("id", entry?.id || "");
  set("title", entry?.title || "");
  if (entry) set("format", entry.format);
  set("year", entry?.year ?? "");
  set("releaseDate", entry?.releaseDate || "");
  set("studio", entry?.studio || "");
  set("country", entry?.country || "");
  set("genre", (entry?.genres || []).join(", "));
  set("director", entry?.director || "");
  set("runtime", entry?.runtime ?? "");
  set("rating", entry?.rating ?? "");
  set("cover", entry?.cover || "");
  set("tmdbId", entry?.tmdbId ?? "");
  set("casing", entry?.casing || "");
  set("blurayDiscs", entry?.discs?.bluray ?? 1);
  set("dvdDiscs", entry?.discs?.dvd ?? 0);
  set("digitalCopy", entry?.discs?.digital ?? 0);
  set("dateAdded", entry?.dateAdded || "");
  set("ean", entry?.ean || "");
  set("upc", entry?.upc || "");
  set("asin", entry?.asin || "");
  set("retailer", entry?.retailer || "");
  set("comment", entry?.comment || "");
  set("personalNote", entry?.personalNote || "");
  const catList = $("#entry-categories-list");
  if (catList) {
    catList.innerHTML = state.categories.length
      ? state.categories.map((c) => `<label class="check"><input type="checkbox" name="cat:${esc(c.id)}" ${entry && isMember(state.categoryMembers, c.id, entryKey(entry)) ? "checked" : ""} /> ${esc(c.name)}</label>`).join("")
      : `<span class="field-hint">No custom categories yet — create one from any title’s “Add to” menu or Home → Customize.</span>`;
  }
  setChecked("slipcover", entry?.slipcover);
  setChecked("watched", entry?.watched);
  setChecked("favourite", entry ? state.favouriteIds.includes(entry.id) : false);
  const priceInput = form.elements.namedItem("price");
  if (state.showPrices) {
    priceInput.disabled = false;
    priceInput.value = entry?.price ?? "";
    priceInput.placeholder = "e.g. 849";
  } else {
    // Hard rule: with prices hidden the form must not surface any price value.
    priceInput.disabled = true;
    priceInput.value = "";
    priceInput.placeholder = "Hidden — turn on “Show prices” in Settings to view or edit";
  }
  // Letterboxd extras for this title (local only, never shared raw):
  // your Letterboxd rating + your latest review text, if imported.
  const lbInfo = $("#entry-lb-info");
  if (lbInfo) {
    const d = entry ? lbDerived() : null;
    const lbR = d?.ratingsByEntry.get(entry.id);
    const lbRev = d?.reviewsByEntry.get(entry.id);
    if (!entry || (!lbR && !lbRev && entry.ratingSource !== "letterboxd")) {
      lbInfo.hidden = true;
      lbInfo.innerHTML = "";
    } else {
      lbInfo.hidden = false;
      lbInfo.innerHTML = `<strong>Your Letterboxd data</strong>
        ${entry?.ratingSource === "letterboxd" && entry.rating ? `<p class="submeta" style="margin:4px 0 0">My rating (from Letterboxd): ${starsText(entry.rating)} ${entry.rating}${entry.ratingSourceDate ? ` · ${esc(entry.ratingSourceDate)}` : ""}</p>` : lbR ? `<p class="submeta" style="margin:4px 0 0">Your Letterboxd rating: ${starsText(lbR.rating)} ${lbR.rating}${lbR.date ? ` · ${esc(lbR.date)}` : ""} <span class="field-hint">(from Letterboxd ${esc(lbR.source === "ratings" ? "ratings.csv" : lbR.source === "reviews" ? "reviews.csv" : "diary.csv")})</span></p>` : ""}
        ${lbRev ? `<p class="submeta" style="margin:4px 0 0">${lbRev.count} review(s) · latest ${esc(lbRev.latestDate || "")}${lbRev.latestReview ? `<br />“${esc(lbRev.latestReview)}”` : ""}</p>` : ""}`;
    }
  }
  const guessedBox = $("#tmdb-guessed-box");
  if (guessedBox) guessedBox.hidden = !(entry && entry.matchSource === GUESSED_SOURCE);
  const oneStatus = $("#tmdb-one-status");
  if (oneStatus) {
    oneStatus.textContent = entry?.tmdbId
      ? `TMDB match: ${entry.matchConfidence || "matched"}${entry.matchSignals?.length ? ` (${entry.matchSignals.join(" + ")})` : ""} · #${entry.tmdbId}. Changing the TMDB ID below overrides it.`
      : "";
  }
  $("#entry-dialog-title").textContent = entry ? "Edit title" : "Add a title — start your collection";
}

function openAdd() {
  fillForm(null);
  dialog().showModal();
}

function openEdit(id) {
  const entry = state.entries.find((e) => e.id === id);
  if (!entry) return;
  fillForm(entry);
  dialog().showModal();
}

function saveEntryFromForm(event) {
  event.preventDefault();
  const form = entryForm();
  const data = new FormData(form);
  const get = (name) => String(data.get(name) ?? "");
  const existingId = get("id");
  const isNew = !existingId || !state.entries.some((e) => e.id === existingId);
  const prevCatKey = isNew ? null : entryKey(state.entries.find((e) => e.id === existingId));
  const raw = {
    title: get("title").trim(),
    format: get("format"),
    year: get("year"),
    releaseDate: get("releaseDate"),
    studio: get("studio"),
    country: get("country"),
    genre: get("genre"),
    director: get("director"),
    runtime: get("runtime"),
    rating: get("rating"),
    cover: get("cover"),
    tmdbId: get("tmdbId"),
    price: state.showPrices ? get("price") : "",
    casing: get("casing"),
    slipcover: form.elements.namedItem("slipcover").checked ? "1" : "0",
    blurayDiscs: get("blurayDiscs"),
    dvdDiscs: get("dvdDiscs"),
    digitalCopy: get("digitalCopy"),
    dateAdded: get("dateAdded"),
    watched: form.elements.namedItem("watched").checked ? "1" : "0",
    comment: get("comment"),
    personalNote: get("personalNote"),
    ean: get("ean"),
    upc: get("upc"),
    asin: get("asin"),
    retailer: get("retailer"),
  };
  if (!raw.title) return;
  const suffix = isNew ? fnv1a(`${raw.title}|${Date.now()}|${Math.random()}`).slice(0, 6) : "";
  const entry = normalizeEntry(raw, { source: isNew ? "manual" : "manual", suffix });
  if (!isNew) {
    entry.id = existingId;
    const previous = state.entries.find((e) => e.id === existingId);
    if (!state.showPrices && previous) entry.price = previous.price ?? null; // never clear a hidden price by editing blind
    // My-rating provenance: a changed rating in the editor is a manual
    // rating (wins over collection CSVs; the next Letterboxd import may
    // refresh it). An unchanged rating keeps its existing provenance.
    if (entry.rating !== (previous?.rating ?? null)) {
      entry.ratingSource = entry.rating != null ? "manual" : "";
      entry.ratingSourceDate = entry.rating != null ? new Date().toISOString().slice(0, 10) : "";
    } else {
      entry.ratingSource = previous?.ratingSource || "";
      entry.ratingSourceDate = previous?.ratingSourceDate || "";
    }
    // TMDB provenance: keep it unless the owner changed the TMDB ID by hand.
    if (entry.tmdbId !== (previous?.tmdbId ?? null)) {
      entry.matchSource = entry.tmdbId ? "manual-id" : "";
      entry.matchConfidence = entry.tmdbId ? "manual" : "";
      entry.matchSignals = entry.tmdbId ? ["tmdbId"] : [];
      if (entry.tmdbId) entry.provenance = "tmdb";
      if (entry.tmdbId) learnTitleAlias(state.tmdbCache, entry, entry.tmdbId, "");
    } else {
      entry.matchSource = previous?.matchSource || "";
      entry.matchConfidence = previous?.matchConfidence || "";
      entry.matchSignals = previous?.matchSignals || [];
      entry.provenance = previous?.provenance || "";
    }
    // Keep the original collection-join date on edit, unless the owner
    // explicitly changed the Date added field in this form.
    const dateTouched = raw.dateAdded.trim() !== (previous?.dateAdded || "");
    if (!dateTouched) {
      const prevMs = previous ? addedTimeMs(previous) : null;
      entry.addedAt = previous?.addedAt || (prevMs != null ? new Date(prevMs).toISOString() : entry.addedAt);
    }
    // if touched: normalizeEntry already derived addedAt from the new dateAdded (or null if blanked)
    if (dateTouched && !entry.addedAt && previous?.addedAt) entry.addedAt = previous.addedAt;
  } else {
    if (entry.rating != null) {
      entry.ratingSource = "manual";
      entry.ratingSourceDate = new Date().toISOString().slice(0, 10);
    }
    // Manual add: stamped now unless the owner typed a Date added.
    if (entry.tmdbId) learnTitleAlias(state.tmdbCache, entry, entry.tmdbId, "");
    if (!entry.addedAt) entry.addedAt = new Date().toISOString();
    // avoid id collisions with imported rows
    const taken = new Set(state.entries.map((e) => e.id));
    if (taken.has(entry.id)) entry.id = `${entry.id}-${fnv1a(String(Date.now())).slice(0, 4)}`;
  }
  if (isNew) {
    state.entries = [entry, ...state.entries];
    state.source = "manual";
  } else {
    state.entries = state.entries.map((e) => (e.id === existingId ? entry : e));
  }
  // Custom category membership follows the entry (by stable key; old key removed on rename-ish edits).
  if (prevCatKey && prevCatKey !== entryKey(entry)) {
    for (const c of state.categories) state.categoryMembers = toggleMembership(state.categoryMembers, c.id, prevCatKey, false);
  }
  for (const c of state.categories) {
    const box = form.elements.namedItem(`cat:${c.id}`);
    if (box) state.categoryMembers = toggleMembership(state.categoryMembers, c.id, entryKey(entry), box.checked === true);
  }
  persistCategories();
  const wantFav = form.elements.namedItem("favourite").checked;
  if (wantFav && !state.favouriteIds.includes(entry.id)) state.favouriteIds = [...state.favouriteIds, entry.id];
  if (!wantFav) state.favouriteIds = state.favouriteIds.filter((f) => f !== entry.id);
  persistTmdbCache();
  persistCollection();
  dialog().close();
  renderAll();
  setTab("library");
}

function deleteEntry(id) {
  const entry = state.entries.find((e) => e.id === id);
  if (!entry) return;
  if (!confirm(`Delete “${entry.title}” from your collection? This only affects this browser.`)) return;
  state.entries = state.entries.filter((e) => e.id !== id);
  state.favouriteIds = state.favouriteIds.filter((f) => f !== id);
  for (const c of state.categories) state.categoryMembers = toggleMembership(state.categoryMembers, c.id, entryKey(entry), false);
  persistCategories();
  persistCollection();
  renderAll();
}

/* ---------------- import ---------------- */

let pendingImport = null;

async function parseImportFile(file) {
  const name = file.name || "import";
  // tmdbID/imdbID exports (bluray.csv / 4k.csv) carry the edition in the
  // file name, not a column — thread that hint through the parser.
  const formatHint = formatHintFromFileName(name);
  if (/\.xlsx?$/i.test(name) || /spreadsheet|excel/i.test(file.type)) {
    return { result: parseXlsxBuffer(await file.arrayBuffer(), { source: "import", formatHint }), fileName: name };
  }
  if (/\.csv$|\.tsv$|\.txt$/i.test(name) || /csv|text\/plain/i.test(file.type)) {
    return { result: parseCsvText(await file.text(), { source: "import", formatHint }), fileName: name };
  }
  throw new Error(`“${name}” is neither a .csv nor an .xlsx file. Export your collection from blu-ray.com as CSV, or save your spreadsheet as .xlsx, then try again.`);
}

function dedupeWithin(items) {
  const seen = new Set();
  const out = [];
  let dupes = 0;
  // Strong-format editions are distinct rows even when title/year collide
  // (a batch flattening bluray.csv + 4k.csv: same film, two editions).
  const dupKey = (e) => `${dedupeKey(e)}|${isStrongFormatSource(e.formatSource) ? e.format : ""}`;
  for (const e of items) {
    const key = dupKey(e);
    if (seen.has(key)) {
      dupes++;
      continue;
    }
    seen.add(key);
    out.push(e);
  }
  return { items: out, dupes };
}

async function handleImportFile(file) {
  const box = $("#import-result");
  box.textContent = "";
  try {
    const { result, fileName } = await parseImportFile(file);
    pendingImport = { fileName, result };
    renderImportPreview();
  } catch (err) {
    pendingImport = null;
    $("#import-preview").hidden = true;
    box.textContent = `Import failed: ${err?.message || err}`;
  }
}

function renderImportPreview() {
  const panel = $("#import-preview");
  if (!pendingImport) {
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }
  const { fileName, result } = pendingImport;
  const { items, dupes } = dedupeWithin(result.entries);
  const newInAdd = items.filter((e) => !findExistingEntry(e, state.entries, new Set())).length;
  panel.hidden = false;
  panel.innerHTML = `
    <strong>Parsed “${esc(fileName)}”</strong> — ${items.length} title(s) read${dupes ? `, ${dupes} duplicate row(s) inside the file` : ""}${result.skipped ? `, ${result.skipped} row(s) skipped without a title` : ""}.
    ${result.sourceKind === "tmdb-export" ? `<p class="hint">Detected source: <strong>TMDB/IMDb export</strong> (tmdbID/imdbID columns)${result.formatHint ? ` — editions taken from the file name (<strong>${esc(result.formatHint)}</strong>)` : " — no format hint in the file name, so titles default to Blu-ray unless they carry a 4K suffix"}. No prices, dates added or studios in this format; TMDB/IMDb ids and directors are imported.</p>` : ""}
    ${result.unknownColumns.length ? `<p class="hint">Unrecognized columns were ignored: ${esc(result.unknownColumns.join(", "))}.</p>` : ""}
    ${result.warnings.length ? `<ul>${result.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
    <div class="import-mode" role="radiogroup" aria-label="Import mode">
      <label class="check"><input type="radio" name="import-mode" value="replace" checked /> Replace my collection with this file <span class="field-hint">(titles already here keep their TMDB enrichment, notes, favourites and added date — blanks in the file never erase them; titles absent from the file are removed)</span></label>
      <label class="check"><input type="radio" name="import-mode" value="add" /> Add to my collection (${newInAdd} new; ${items.length - newInAdd} already present will be updated with this file's data — prices included — keeping their original added date unless the file has one)</label>
    </div>
    <div class="card-actions" style="margin-top:0;padding-top:0">
      <button type="button" class="btn btn-sm" data-action="confirm-import">Import ${items.length} titles</button>
      <button type="button" class="btn btn-ghost btn-sm" data-action="cancel-import">Cancel</button>
    </div>`;
}

// mergeImportedInto + findExistingEntry live in lib/model.js (pure, unit-tested).

function confirmImport() {
  if (!pendingImport) return;
  const { fileName, result } = pendingImport;
  const mode = document.querySelector('input[name="import-mode"]:checked')?.value || "replace";
  const { items, dupes } = dedupeWithin(result.entries);
  // Upsert matching: every imported row is first claimed against the
  // existing collection (exact dedupe key → exact id → loose title/studio/
  // year), tolerating drift between exports (EAN present in one file but
  // not another, "June 6 2022" vs "2022-06-06", casing, " 4K" suffixes).
  const claimed = new Set();
  const prevByIndex = new Map();
  items.forEach((item, idx) => {
    const prev = findExistingEntry(item, state.entries, claimed);
    if (prev) { prevByIndex.set(idx, prev); claimed.add(prev.id); }
  });
  // Added-to-collection rule for imports:
  //  1. A parseable Date added in the file is authoritative for that title.
  //  2. Otherwise a matched title keeps its original addedAt — re-importing
  //     never falsely bumps unchanged titles to "just added".
  //  3. Genuinely new titles without a Date added get the import moment.
  const nowISO = new Date().toISOString();
  const stampAddedAt = (item, prev) => {
    const fromFile = parseDateMs(item.dateAdded);
    if (fromFile != null) {
      item.addedAt = new Date(fromFile).toISOString();
    } else {
      const prevMs = prev ? addedTimeMs(prev) : null;
      item.addedAt = prev?.addedAt || (prevMs != null ? new Date(prevMs).toISOString() : nowISO);
    }
    return item;
  };
  // Both modes UPSERT matched titles through mergeImportedInto: incoming
  // non-empty core CSV fields update, incoming blanks/absent columns never
  // erase TMDB enrichment (poster, genres, film year, runtime, directors,
  // rating, tmdbId), personal notes, or the join date. Replace differs
  // only in membership: existing titles absent from the file are dropped.
  // (Previously Replace rebuilt entries from CSV rows alone — every
  // re-import silently wiped enrichment, e.g. runtime, and orphaned
  // favourites whenever the file's ids drifted from the stored ones.)
  const keyMigrations = [];
  const noteKeyMigration = (prev, merged) => {
    const ok = dedupeKey(prev), nk = dedupeKey(merged);
    if (ok !== nk) keyMigrations.push([ok, nk]);
  };
  let added = 0;
  let mergedExisting = 0;
  if (mode === "replace") {
    state.entries = items.map((item, idx) => {
      const prev = prevByIndex.get(idx);
      if (!prev) { added++; return stampAddedAt(item, null); }
      mergedExisting++;
      const merged = stampAddedAt(mergeImportedInto(prev, item), prev);
      noteKeyMigration(prev, merged);
      return merged;
    });
    const ids = new Set(state.entries.map((e) => e.id));
    state.favouriteIds = state.favouriteIds.filter((id) => ids.has(id));
    added = items.length;
  } else {
    const fresh = [];
    items.forEach((item, idx) => {
      const prev = prevByIndex.get(idx);
      if (!prev) { fresh.push(item); return; }
      const merged = stampAddedAt(mergeImportedInto(prev, item), prev);
      noteKeyMigration(prev, merged);
      state.entries[state.entries.indexOf(prev)] = merged;
      mergedExisting++;
    });
    state.entries = [...state.entries, ...fresh.map((item) => stampAddedAt(item, null))];
    added = fresh.length;
  }
  // Category memberships are keyed by dedupeKey: if merging changed a
  // title's key (e.g. the file supplied an EAN it previously lacked),
  // carry its memberships to the new key instead of orphaning them.
  if (keyMigrations.length) {
    for (const c of state.categories) {
      let members = state.categoryMembers[c.id] || [];
      for (const [ok, nk] of keyMigrations) {
        if (members.includes(ok) && !members.includes(nk)) members = [...members.filter((m) => m !== ok), nk];
      }
      state.categoryMembers[c.id] = members;
    }
    persistCategories();
  }
  state.source = "import";
  persistCollection();
  pendingImport = null;
  panelHidePreview();
  const priceNote = result.mappedColumns.includes("price")
    ? state.showPrices
      ? "Prices from the file were imported and are visible because Show prices is on."
      : "Prices from the file were imported but stay hidden — turn on “Show prices” in Settings to see them."
    : "";
  $("#import-result").textContent = `Imported ${added} title(s) from “${fileName}” (${mode === "replace" ? "replaced the previous collection" : `added to your collection`})${dupes ? ` · ${dupes} duplicate(s) in file skipped` : ""}${mergedExisting ? ` · ${mergedExisting} already-present title(s) updated from the file` : ""}${result.skipped ? ` · ${result.skipped} row(s) without a title skipped` : ""}. ${priceNote}`;
  rebuildFilterOptions();
  renderAll();
}

function panelHidePreview() {
  const panel = $("#import-preview");
  panel.hidden = true;
  panel.innerHTML = "";
}

/* ---------------- Letterboxd import ---------------- */

async function parseLetterboxdFile(file) {
  const name = file.name || "";
  if (/\.zip$/i.test(name) || /zip/i.test(file.type)) return parseLetterboxdZip(await file.arrayBuffer());
  if (/\.csv$/i.test(name) || /csv|text\/plain/i.test(file.type)) return parseLetterboxdText(await file.text(), { fileName: name });
  throw new Error(`“${name}” is not a Letterboxd CSV (diary / watched / watchlist / ratings / reviews / profile) or export .zip. Download your data from Letterboxd (Settings → Import/Export) and try again.`);
}

async function handleLetterboxdFile(file) {
  try {
    const parsed = await parseLetterboxdFile(file);
    const datasets = parsed.datasets && Object.keys(parsed.datasets).length ? parsed.datasets : { [parsed.dataset || "diary"]: parsed };
    pendingLb = {
      fileName: file.name || "letterboxd",
      datasets,
      zipEntries: parsed.zipEntries || null,
    };
    state.lbMessage = "";
  } catch (err) {
    pendingLb = null;
    state.lbMessage = `Letterboxd import failed: ${err?.message || err}`;
  }
  // The preview/status render in Settings → Imports; navigation there is
  // routeImportedFile's job (also when the file came from the LB picker).
  renderLbImportState();
}

/* Applies pendingLb's datasets and returns the summary message. Shared by
 * the single-file Letterboxd preview and the multi-file batch import. */
function applyPendingLb({ profileReplaceFavs = false } = {}) {
  if (!pendingLb) return "";
  const pend = pendingLb.datasets || {};
  const now = new Date().toISOString();
  const parts = [];
  for (const ds of ["diary", "watched", "watchlist", "ratings", "reviews"]) {
    if (!pend[ds]) continue;
    state.lb[ds] = pend[ds].records;
    state.lbMeta[ds] = { fileName: pend[ds].zipEntry || pend[ds].fileName || pendingLb.fileName, importedAt: now, skipped: pend[ds].skipped || 0, warnings: pend[ds].warnings || [] };
    const matched = matchWatches(pend[ds].records, state.entries).filter((m) => m.entryId).length;
    parts.push(`${LB_DS_LABELS[ds].split(" (")[0]}: saved ${pend[ds].records.length} row(s) (${matched} matched, ${pend[ds].records.length - matched} not in collection)`);
  }
  let favNote = "";
  if (pend.profile) {
    state.lb.favourites = pend.profile.favourites;
    state.lbMeta.profile = { fileName: pend.profile.zipEntry || pend.profile.fileName || pendingLb.fileName, importedAt: now, skipped: 0, warnings: pend.profile.warnings || [] };
    // Favourites policy: matched profile favourites are APPENDED to
    // Favourites in profile order (existing favourites untouched), unless
    // the preview's explicit "Replace my Favourites" box was ticked.
    const uni = computeUnifiedLetterboxdStats(state.lb, state.entries);
    const replaceFavs = profileReplaceFavs === true;
    if (replaceFavs) {
      state.favouriteIds = [...uni.favouritesMatchedIds];
    } else {
      for (const id of uni.favouritesMatchedIds) if (!state.favouriteIds.includes(id)) state.favouriteIds.push(id);
    }
    favNote = ` Profile favourites: ${uni.favouritesMatchedIds.length} of ${state.lb.favourites.length} in your collection ${replaceFavs ? "set as your Favourites" : "appended to your Favourites in profile order"}; ${uni.favouritesNotOwned.length} not in collection (listed in Stats, never force-added).`;
    parts.push(`Profile favourites: saved ${state.lb.favourites.length} link(s)`);
  }
  // My rating: Letterboxd stars update the personal rating of matched
  // owned titles (latest diary rating wins, then ratings.csv, then
  // reviews.csv; unrated entries never clear). This supersedes the older
  // "separate Letterboxd rating" display. Manual edits win until the
  // next Letterboxd import refreshes them again.
  const lbRatings = computeLetterboxdRatingByEntry(state.lb, state.entries);
  let ratingUpdated = 0;
  for (const entry of state.entries) {
    const r = lbRatings.get(entry.id);
    if (!r) continue;
    const stars = parseRating(r.rating);
    if (stars == null) continue;
    entry.rating = stars;
    entry.ratingSource = "letterboxd";
    entry.ratingSourceDate = r.date || now.slice(0, 10);
    ratingUpdated++;
  }
  if (ratingUpdated) parts.push(`My rating updated from Letterboxd stars for ${ratingUpdated} title(s) (latest diary rating wins, then ratings.csv, then reviews.csv)`);
  pendingLb = null;
  syncLbDiaryAlias();
  persistCollection(); // persists favourites (profile policy) + letterboxd store + updated ratings
  return `Saved — ${parts.join(" · ")}.${favNote} Results are under Stats → Letterboxd.`;
}

function confirmLetterboxdImport() {
  if (!pendingLb) return;
  const replaceFavs = $("#lb-profile-replace-favs")?.checked === true;
  state.lbMessage = applyPendingLb({ profileReplaceFavs: replaceFavs });
  renderAll();
  renderLbImportState();
  openSettingsPanelTo("lb-import-settings");
}

function clearLbDataset(ds) {
  const label = ds === "all" ? "all Letterboxd data" : LB_DS_LABELS[ds];
  if (!confirm(`Clear ${label} from this browser? Your collection is not affected.`)) return;
  if (ds === "all") {
    state.lb = { diary: [], watched: [], watchlist: [], ratings: [], reviews: [], favourites: [] };
    state.lbMeta = {};
  } else if (ds === "profile") {
    state.lb.favourites = [];
    delete state.lbMeta.profile;
  } else {
    state.lb[ds] = [];
    delete state.lbMeta[ds];
  }
  pendingLb = null;
  state.lbMessage = ds === "all" ? "All Letterboxd data cleared." : `${label} cleared.`;
  persistLetterboxd();
  renderAll();
  renderLbImportState();
  openSettingsPanelTo("lb-import-settings");
}

async function looksLikeLetterboxd(file) {
  const name = (file.name || "").toLowerCase();
  if (name.endsWith(".zip")) return true;
  if (/(letterboxd|diary|ratings|watched|watchlist|reviews|profile)/.test(name) && name.endsWith(".csv")) return true;
  if (name.endsWith(".csv")) {
    try {
      const head = (await file.text()).slice(0, 2000).toLowerCase();
      return head.includes("letterboxd uri") || head.includes("letterboxd.com/film") || head.includes("favorite films") || head.includes("favourite films") ||
        (head.includes(",rewatch,") || head.startsWith("rewatch")) || /^date,name,year/.test(head.trim()) || /^date joined,username/.test(head.trim());
    } catch {
      return false;
    }
  }
  return false;
}

/* Single entry point for every import file (pickers in Settings → Imports
 * and drag-and-drop anywhere). Chosen drag-and-drop policy: a drop anywhere
 * STAGES the file — it navigates to Settings → Imports with the preview
 * open and imports nothing until the user confirms that preview. Routing
 * stays content-based (looksLikeLetterboxd), so a diary/ratings file is
 * never silently treated as a collection and vice versa. */
async function routeImportedFile(file) {
  const name = (file.name || "").toLowerCase();
  if (name.endsWith(".json")) {
    openSettingsPanelTo("share-import-settings");
    setShareStatus(`“${file.name}” was dropped here — nothing was imported by the drop itself. Choose it once more with “Open a shared collection…” and it opens as a read-only guest view.`);
    return;
  }
  if (await looksLikeLetterboxd(file)) {
    openSettingsPanelTo("lb-import-settings");
    await handleLetterboxdFile(file);
    openSettingsPanelTo("lb-import-settings");
  } else {
    openSettingsPanelTo("collection-import-settings");
    await handleImportFile(file);
    openSettingsPanelTo("collection-import-settings");
  }
}

/* ---------------- multi-file batch import ----------------
 * Selecting or dropping several files at once (from any Settings picker or
 * anywhere on the page) stages ONE batch here at the top of Settings →
 * Imports. Each file is routed by content — collection CSV/XLSX, a
 * Letterboxd dataset CSV, a Letterboxd export .zip (expanded to its
 * datasets, exactly like selecting those CSVs together), or a shared .json
 * — and listed with its detected type, row counts, matched counts and
 * warnings. A malformed or unknown file is listed with its reason and
 * skipped without blocking the others; any file can be deselected. One
 * "Import selected" action applies everything selected and reports a
 * single combined summary. Single-file picks/drops keep the existing
 * per-type previews above. */

async function stageBatchFiles(files) {
  const items = [];
  for (const file of files) {
    const item = { file, fileName: file.name || "file", kind: "unknown", datasets: null, result: null, error: "", isZip: false };
    const name = (file.name || "").toLowerCase();
    try {
      if (name.endsWith(".json")) {
        item.kind = "share";
      } else if (name.endsWith(".zip") || /zip/i.test(file.type || "")) {
        item.kind = "letterboxd";
        item.isZip = true;
        const parsed = await parseLetterboxdZip(await file.arrayBuffer());
        item.datasets = parsed.datasets || {};
        if (!Object.keys(item.datasets).length) throw new Error("No recognised Letterboxd CSVs (diary / watched / watchlist / ratings / reviews / profile) inside this zip.");
      } else if (/\.(csv|tsv|txt|xlsx|xls)$/i.test(name) || /csv|spreadsheet|excel|text\/plain/i.test(file.type || "")) {
        if (await looksLikeLetterboxd(file)) {
          item.kind = "letterboxd";
          const parsed = await parseLetterboxdFile(file);
          parsed.fileName = file.name || parsed.fileName;
          item.datasets = { [parsed.dataset || "diary"]: parsed };
        } else {
          item.kind = "collection";
          item.result = (await parseImportFile(file)).result;
        }
      } else {
        item.error = "Unrecognised file type — expected a collection .csv/.xlsx, a Letterboxd .csv or export .zip, or a shared collection .json.";
      }
    } catch (e) {
      item.error = e?.message || String(e);
    }
    items.push(item);
  }
  pendingBatch = { items };
  openSettingsPanelTo("imports-settings");
  renderBatchPreview();
}

function batchDatasetDetail(ds, p, merged) {
  if (ds === "profile") {
    const favs = p.favourites || [];
    const resolved = resolveProfileFavourites(favs, merged).filter((f) => f.resolved).length;
    const matched = computeUnifiedLetterboxdStats(merged, state.entries).favouritesMatchedIds.length;
    return `${favs.length} favourite link(s) · ${resolved} also appear in watched/ratings/reviews/diary (this batch or already imported) · ${matched} matched to your collection`;
  }
  const records = p.records || [];
  const matched = matchWatches(records, state.entries).filter((m) => m.entryId).length;
  return `${records.length} row(s)${p.skipped ? `, ${p.skipped} skipped without a title` : ""} · matched to your collection: ${matched} · not in collection: ${records.length - matched}`;
}

function renderBatchPreview() {
  const box = $("#batch-preview");
  if (!box) return;
  if (!pendingBatch) { box.hidden = true; box.innerHTML = ""; return; }
  const items = pendingBatch.items;
  // Would-be merged Letterboxd datasets (existing + this batch), so profile
  // favourites resolve against a watched/ratings file in the same batch.
  const merged = { ...state.lb };
  for (const it of items) {
    if (it.kind !== "letterboxd" || !it.datasets) continue;
    for (const ds of Object.keys(it.datasets)) {
      const p = it.datasets[ds];
      if (ds === "profile") merged.favourites = p.favourites || [];
      else merged[ds] = p.records || [];
    }
  }
  const claimed = new Set();
  const rows = items.map((it, i) => {
    let type = "Unknown — skipped";
    let detail = "";
    const warns = [];
    if (it.error) {
      detail = `<span class="field-hint">Skipped: ${esc(it.error)}</span>`;
    } else if (it.kind === "share") {
      type = "Shared collection (.json)";
      detail = "Opens as a read-only guest view when imported.";
    } else if (it.kind === "collection") {
      type = it.result?.sourceKind === "tmdb-export" ? `Collection — TMDB/IMDb export (${esc(it.result.formatHint || "no format hint in file name")})` : "Collection (.csv/.xlsx)";
      const entries = it.result?.entries || [];
      let matched = 0;
      for (const e of entries) { const prev = findExistingEntry(e, state.entries, claimed); if (prev) { matched++; claimed.add(prev.id); } }
      detail = `${entries.length} title row(s)${it.result?.skipped ? `, ${it.result.skipped} skipped without a title` : ""} · ${matched} already in your collection (updated in place) · ${entries.length - matched} new`;
      if (it.result?.unknownColumns?.length) warns.push(`Unrecognized columns were ignored: ${it.result.unknownColumns.join(", ")}`);
      for (const w of it.result?.warnings || []) warns.push(w);
    } else if (it.kind === "letterboxd") {
      const dsList = Object.keys(it.datasets || {});
      type = it.isZip ? "Letterboxd export (.zip)" : `Letterboxd — ${dsList.map((ds) => LB_DS_LABELS[ds]?.split(" (")[0] || ds).join(", ")}`;
      detail = dsList.map((ds) => `${LB_DS_LABELS[ds]?.split(" (")[0] || ds}: ${batchDatasetDetail(ds, it.datasets[ds], merged)}`).join("<br />");
      for (const ds of dsList) for (const w of it.datasets[ds].warnings || []) warns.push(w);
    }
    return `<li>
      <label class="check"><input type="checkbox" data-batch-index="${i}" checked ${it.error ? "disabled" : ""} /> <strong>${esc(it.fileName)}</strong> — ${esc(type)}</label>
      <div class="field-hint" style="margin-left:26px">${detail}${warns.length ? `<br />${warns.map((w) => esc(w)).join("<br />")}` : ""}</div>
    </li>`;
  });
  const hasCollection = items.some((it) => it.kind === "collection" && !it.error);
  const hasProfile = items.some((it) => it.kind === "letterboxd" && it.datasets?.profile && !it.error);
  const selectable = items.filter((it) => !it.error).length;
  box.hidden = false;
  box.innerHTML = `
    <div style="margin-top:14px;background:var(--bg2);border:1px solid var(--line);border-radius:12px;padding:14px 16px">
      <strong>Batch import — ${items.length} file(s)</strong> <span class="field-hint">(each file routed by its contents; untick anything you do not want. Matched counts are previewed against your current collection — a collection file in this same batch can increase them. Unknown or malformed files are skipped without blocking the rest.)</span>
      <ul style="margin:8px 0;color:var(--muted);font-size:0.9rem">${rows.join("")}</ul>
      ${hasCollection ? `<div class="import-mode" role="radiogroup" aria-label="Import mode">
        <label class="check"><input type="radio" name="import-mode" value="replace" checked /> Replace my collection with the collection file(s) <span class="field-hint">(existing titles keep enrichment, notes, favourites and added date; titles absent from the file(s) are removed)</span></label>
        <label class="check"><input type="radio" name="import-mode" value="add" /> Add to my collection (already-present titles are updated in place)</label>
      </div>` : ""}
      ${hasProfile ? `<label class="check"><input type="checkbox" id="lb-profile-replace-favs-batch" /> Replace my Favourites with the matched profile favourites <span class="field-hint">(default off — matched favourites are appended in profile order; existing favourites are kept)</span></label>` : ""}
      <div class="card-actions" style="margin-top:0;padding-top:0">
        <button type="button" class="btn btn-sm" data-action="batch-apply">Import selected (${selectable})</button>
        <button type="button" class="btn btn-ghost btn-sm" data-action="batch-cancel">Cancel batch</button>
      </div>
    </div>`;
}

function updateBatchApplyLabel() {
  const btn = document.querySelector('[data-action="batch-apply"]');
  const box = $("#batch-preview");
  if (!btn || !box) return;
  const n = box.querySelectorAll("[data-batch-index]:checked").length;
  btn.textContent = `Import selected (${n})`;
}

async function applyBatchImport() {
  if (!pendingBatch) return;
  const box = $("#batch-preview");
  const items = pendingBatch.items;
  const selected = new Set([...box.querySelectorAll("[data-batch-index]:checked")].map((c) => Number(c.dataset.batchIndex)));
  const parts = [];
  // 1) Collection file(s) first, through the same upsert path as single
  //    imports (mode radios live in this batch preview).
  const collItems = items.filter((it, i) => selected.has(i) && it.kind === "collection" && !it.error);
  if (collItems.length) {
    const names = [...new Set(collItems.flatMap((it) => it.result?.unknownColumns || []))];
    pendingImport = {
      fileName: collItems.length === 1 ? collItems[0].fileName : `${collItems.length} collection files`,
      result: {
        entries: collItems.flatMap((it) => it.result?.entries || []),
        mappedColumns: [...new Set(collItems.flatMap((it) => it.result?.mappedColumns || []))],
        unknownColumns: names,
        skipped: collItems.reduce((s, it) => s + (it.result?.skipped || 0), 0),
        warnings: collItems.flatMap((it) => it.result?.warnings || []),
      },
    };
    confirmImport();
    const collMsg = $("#import-result")?.textContent || "";
    if (collMsg) parts.push(collMsg);
  }
  // 2) Letterboxd datasets (selection order; a later file wins per dataset).
  const lbDatasets = {};
  let lbUsed = false;
  items.forEach((it, i) => {
    if (!selected.has(i) || it.kind !== "letterboxd" || it.error || !it.datasets) return;
    lbUsed = true;
    for (const ds of Object.keys(it.datasets)) lbDatasets[ds] = it.datasets[ds];
  });
  if (lbUsed && Object.keys(lbDatasets).length) {
    pendingLb = { fileName: "batch import", datasets: lbDatasets, zipEntries: null };
    const msg = applyPendingLb({ profileReplaceFavs: $("#lb-profile-replace-favs-batch")?.checked === true });
    if (msg) { state.lbMessage = msg; parts.push(msg); }
  }
  // 3) A shared .json in the batch opens last, as the guest view.
  const shareItems = items.filter((it, i) => selected.has(i) && it.kind === "share" && !it.error);
  if (shareItems.length) {
    await openShareFile(shareItems[0].file);
    parts.push(`“${shareItems[0].fileName}” opened as a shared guest collection${shareItems.length > 1 ? ` (${shareItems.length - 1} other shared file(s) in this batch were not opened)` : ""}.`);
  }
  const bad = items.filter((it) => it.error);
  if (bad.length) parts.push(`Skipped ${bad.length} file(s): ${bad.map((it) => `“${it.fileName}” (${it.error})`).join("; ")}.`);
  const deselected = items.filter((it, i) => !selected.has(i) && !it.error).length;
  if (deselected > 0) parts.push(`${deselected} file(s) deselected.`);
  pendingBatch = null;
  renderBatchPreview();
  renderAll();
  renderLbImportState();
  const out = $("#batch-result");
  if (out) out.textContent = parts.length ? parts.join(" ") : "Nothing was selected — nothing imported.";
}

/* ---------------- export ---------------- */

function exportCsv() {
  const includePrices = $("#export-with-prices").checked === true; // explicit per-export opt-in
  const csv = entriesToCsv(state.entries, { includePrices });
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = includePrices ? "collect-a-tive-with-prices.csv" : "collect-a-tive.csv";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  // CSV stays plain numeric either way; note the selected display currency
  // (no conversion is ever applied to the numbers themselves).
  const note = $("#export-note");
  if (note) {
    note.textContent = includePrices
      ? `Exported ${state.entries.length} title(s) with prices as plain numbers (display currency selected: ${state.currency} — no conversion applied; CSV values stay numeric).`
      : `Exported ${state.entries.length} title(s) without prices.`;
  }
}

/* ---------------- wiring ---------------- */

function closeAddToMenus(except = null) {
  document.querySelectorAll("[data-addto-menu-for]").forEach((m) => { if (m !== except) m.hidden = true; });
  document.querySelectorAll('[data-action="addto"]').forEach((b) => { if (b.closest(".addto-wrap")?.querySelector("[data-addto-menu-for]") !== except) b.setAttribute("aria-expanded", "false"); });
}
/** Keep "Add to" menus inside the viewport: flip to right-aligned near the right edge. */
function placeAddToMenu(menu) {
  menu.style.left = "";
  menu.style.right = "";
  const wrap = menu.closest(".addto-wrap");
  if (!wrap) return;
  const r = wrap.getBoundingClientRect();
  if (r.left + 250 > window.innerWidth) {
    menu.style.left = "auto";
    menu.style.right = "0";
  }
}
function openAddToMenuFor(entryId) {
  const menu = document.querySelector(`[data-addto-menu-for="${CSS.escape(entryId)}"]`);
  if (menu) { closeAddToMenus(menu); placeAddToMenu(menu); menu.hidden = false; menu.closest(".addto-wrap")?.querySelector('[data-action="addto"]')?.setAttribute("aria-expanded", "true"); }
}

/* ---------------- TMDB enrichment (Settings) ---------------- */

function persistTmdbCache() {
  saveJSON(STORAGE.tmdbCache, state.tmdbCache);
}

function tmdbClient() {
  return createTmdbClient({ token: state.tmdbToken });
}

function openSettingsPanelTo(blockId) {
  setTab("settings");
  refreshTmdbSettings();
  refreshSharePreview();
  const block = blockId ? document.getElementById(blockId) : null;
  block?.scrollIntoView({ block: "start" });
}

function setTmdbStatus(msg) {
  const status = $("#tmdb-status");
  if (status) status.textContent = msg;
}

/** Input prefill + Enrich button state only. Deliberately never touches the
 *  status line: a validation result must stay visible until the next action
 *  (overwriting it here previously hid real 401/network errors behind the
 *  misleading "No token saved" default). */
/** Letterboxd year/title per collection entry (from imported datasets) —
 *  passed to the TMDB matcher as extra signals when the entry itself has
 *  no film year on file. The disc release date is never used this way. */
function letterboxdHintsByEntryId(entries = state.entries) {
  const hints = {};
  for (const ds of ["diary", "watched", "ratings", "reviews"]) {
    for (const rec of state.lb?.[ds] || []) {
      if (rec.year == null) continue;
      const [m] = matchWatches([rec], entries);
      if (m?.entryId && !hints[m.entryId]) hints[m.entryId] = { year: rec.year, title: rec.title || "" };
    }
  }
  return hints;
}

const TMDB_REASON_LABELS = {
  "no-candidates": "TMDB found no title like this",
  "title-mismatch": "only dissimilar titles came back",
  "year-conflict": "candidate years conflict with the known film year",
  "ambiguous": "several equally good candidates (see suggestions below)",
  "rejected": "rejected by you earlier",
};

function tmdbReasonBreakdown(summary) {
  const parts = Object.entries(summary.reasons || {})
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n} ${TMDB_REASON_LABELS[k] || k}`);
  return parts.length ? ` Reasons: ${parts.join("; ")}.` : "";
}

function refreshTmdbSettings() {
  const input = $("#tmdb-token-input");
  if (input && document.activeElement !== input) input.value = state.tmdbToken || "";
  const enrichBtn = $("#tmdb-enrich-btn");
  if (enrichBtn) enrichBtn.disabled = !state.tmdbToken || !!tmdbCancelFlag;
  renderTmdbSuggestions();
}

/** Pending scored-match suggestions (medium tier): confirm applies the
 *  match as a user decision; reject remembers "never this one". */
function pendingTmdbSuggestions() {
  const out = [];
  for (const [key, rec] of Object.entries(state.tmdbCache?.bySearch || {})) {
    if (rec?.suggestion && rec.suggestion.tmdbId != null) {
      const entry = state.entries.find((e) => movieSearchKey(e) === key);
      out.push({ key, entry, suggestion: rec.suggestion });
    }
  }
  return out;
}

function renderTmdbSuggestions() {
  const host = $("#tmdb-suggestions");
  if (!host) return;
  const pending = pendingTmdbSuggestions();
  if (!pending.length) { host.innerHTML = ""; return; }
  host.innerHTML = `<div class="notice-warn" role="group" aria-label="TMDB match suggestions">
    <strong>${pending.length} TMDB match suggestion(s) awaiting your decision</strong> <span class="field-hint">(nothing applied yet)</span>
    <div class="settings-row" style="margin-top:6px">
      <button type="button" class="btn btn-sm" data-action="tmdb-confirm-all-suggestions">Confirm all ${pending.length}</button>
      <button type="button" class="btn btn-ghost btn-sm" data-action="tmdb-reject-all-suggestions">Reject all</button>
    </div>
    ${pending.map(({ key, entry, suggestion: s }) => `<div class="suggestion-row" style="display:flex;gap:10px;align-items:center;margin-top:8px">
      ${s.posterUrl ? `<img class="poster-thumb" src="${esc(s.posterUrl)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()" />` : ""}
      <div style="flex:1">
        <strong>${esc(entry?.title || key)}</strong> → “${esc(s.title)}”${s.year ? ` (${s.year})` : ""} · score ${s.score}/100${s.runnerUp ? ` · runner-up “${esc(s.runnerUp.title)}” ${s.runnerUp.score}` : ""}
        <div class="field-hint">Signals: ${esc((s.signalsUsed || []).join(" + ") || "title")}${s.reasons?.length ? ` · ${esc(s.reasons.join("; "))}` : ""}</div>
      </div>
      <button type="button" class="btn btn-sm" data-action="tmdb-confirm-suggestion" data-key="${esc(key)}" data-tmdb-id="${s.tmdbId}">Confirm match</button>
      <button type="button" class="btn btn-ghost btn-sm" data-action="tmdb-reject-suggestion" data-key="${esc(key)}" data-tmdb-id="${s.tmdbId}">Reject</button>
    </div>`).join("")}
  </div>`;
}

async function confirmTmdbSuggestion(key, tmdbId) {
  const status = $("#tmdb-status");
  const entry = state.entries.find((e) => movieSearchKey(e) === key);
  if (!entry || !state.tmdbToken) { if (status) status.textContent = "Save a TMDB token first, then confirm the match."; return; }
  const suggestion = state.tmdbCache.bySearch[key]?.suggestion;
  try {
    const r = await enrichEntry({ ...entry, tmdbId: Number(tmdbId) }, tmdbClient(), state.tmdbCache);
    const updated = { ...r.entry, matchSource: "user-confirmed-suggestion", matchConfidence: "confirmed", matchSignals: suggestion?.signalsUsed?.length ? suggestion.signalsUsed : ["tmdbId"] };
    state.entries = state.entries.map((e) => (e.id === entry.id ? updated : e));
    state.tmdbCache.bySearch[key] = { tmdbId: Number(tmdbId), decided: "confirmed", suggestion: null, signalsUsed: updated.matchSignals, fetchedAt: new Date().toISOString() };
    learnTitleAlias(state.tmdbCache, updated, Number(tmdbId), suggestion?.title || r.entry?.title || "");
    persistTmdbCache();
    persistCollection();
    renderAll();
    refreshTmdbSettings();
    setTmdbStatus(`Confirmed: “${updated.title}” matched to TMDB #${tmdbId}. Your decision is remembered and wins over future auto-matching.`);
  } catch (e) {
    if (status) status.textContent = `Could not confirm that match: ${e.message}`;
  }
}

async function confirmAllTmdbSuggestions() {
  const pending = pendingTmdbSuggestions();
  let ok = 0;
  for (const { key, suggestion } of pending) {
    const before = state.tmdbCache.bySearch[key]?.decided;
    await confirmTmdbSuggestion(key, suggestion.tmdbId);
    if (state.tmdbCache.bySearch[key]?.decided === "confirmed" && before !== "confirmed") ok++;
  }
  setTmdbStatus(`Confirmed ${ok} of ${pending.length} suggestion(s). Decisions are remembered and win over future auto-matching.`);
}

function rejectAllTmdbSuggestions() {
  const pending = pendingTmdbSuggestions();
  for (const { key, suggestion } of pending) rejectTmdbSuggestion(key, suggestion.tmdbId);
  setTmdbStatus(`Rejected ${pending.length} suggestion(s) — those titles will not be asked again (clearing the TMDB cache resets decisions).`);
}

function rejectTmdbSuggestion(key, tmdbId) {
  const rec = state.tmdbCache.bySearch[key];
  state.tmdbCache.bySearch[key] = { ...(rec || {}), tmdbId: null, suggestion: null, decided: "rejected", rejectedTmdbId: Number(tmdbId) || null, fetchedAt: new Date().toISOString() };
  persistTmdbCache();
  renderAll();
  refreshTmdbSettings();
  setTmdbStatus("Suggestion rejected — this title will not be asked again (clearing the TMDB cache resets decisions). The entry itself is unchanged.");
}


/* ---------------- TMDB review queue (Library panel) ----------------
 * One decision queue for guessed / suggested / unmatched-with-candidates
 * titles. Keyboard (panel focused): ←/→ candidate, ↑/↓ item,
 * Enter/Y accept focused candidate, N reject, ? toggle help.
 * Decisions persist immediately (cache + collection) and manual
 * confirmations are learned as title aliases; decided titles never
 * re-enter the queue. */

let reviewItemIndex = 0;
let reviewCandIndex = 0;
const reviewSearchOverrides = new Map();

function reviewQueue() {
  return buildReviewQueue(state.entries, state.tmdbCache);
}

function reviewStatus(msg) {
  const el = $("#review-status");
  if (el) el.textContent = msg;
}

function openReviewPanel() {
  const panel = $("#review-panel");
  if (!panel) return;
  panel.hidden = false;
  reviewItemIndex = 0;
  reviewCandIndex = 0;
  renderReviewPanel();
  panel.focus({ preventScroll: true });
  panel.scrollIntoView({ block: "start", behavior: "smooth" });
}

function closeReviewPanel() {
  const panel = $("#review-panel");
  if (panel) panel.hidden = true;
}

function reviewItemCandidates(item) {
  return reviewSearchOverrides.get(item.entry.id) || item.candidates;
}

function candidateTierLabel(c) {
  const tier = c.confidence || (c.score != null && c.score >= 60 ? "high" : "medium");
  const signals = (c.signalsUsed?.length ? c.signalsUsed : ["title"]).join(" + ");
  return `TMDB match: ${tier} (${signals})`;
}

function renderReviewPanel() {
  const panel = $("#review-panel");
  const host = $("#review-item");
  const progress = $("#review-progress");
  if (!panel || !host) return;
  const q = reviewQueue();
  const threshold = Number($("#review-threshold")?.value ?? 60);
  const atAbove = reviewItemsAtOrAbove(q, threshold).length;
  const tc = $("#review-threshold-count");
  if (tc) tc.textContent = `titles at/above this confidence: ${atAbove}`;
  if (progress) progress.textContent = `${q.length} remaining`;
  if (!q.length) {
    host.innerHTML = `<p class="hint">All caught up — no guessed, suggested or unmatched-with-candidates titles are waiting for a decision.</p>`;
    return;
  }
  reviewItemIndex = Math.min(reviewItemIndex, q.length - 1);
  const item = q[reviewItemIndex];
  const entry = item.entry;
  const candidates = reviewItemCandidates(item);
  reviewCandIndex = Math.min(Math.max(0, reviewCandIndex), Math.max(0, candidates.length - 1));
  const gm = generatedCoverModel(entry);
  const coverUrl = sanitizeCoverUrl(entry.cover);
  const leftPoster = `<div class="poster review-poster" style="--h1:${gm.h1};--h2:${gm.h2};--s1:${gm.s1};--l1:${gm.l1};--s2:${gm.s2};--l2:${gm.l2}">${generatedCoverHTML(entry)}${coverUrl ? `<img class="cover" src="${esc(coverUrl)}" alt="Cover of ${esc(entry.filmTitle || entry.title)}" referrerpolicy="no-referrer" onerror="this.remove()" />` : ""}</div>`;
  const kindLabel = item.kind === "guessed" ? "Guessed by Title" : item.kind === "suggestion" ? "Suggestion awaiting review" : "Unmatched — candidates found";
  const candButtons = candidates.map((c, idx) => `<button type="button" class="review-cand${idx === reviewCandIndex ? " is-focused" : ""}" data-action="review-candidate" data-idx="${idx}" aria-pressed="${idx === reviewCandIndex}">
      ${c.posterUrl ? `<img class="cand-poster" src="${esc(c.posterUrl)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()" />` : ""}
      <span class="cand-main"><span class="cand-title">${esc(c.title || `TMDB #${c.tmdbId}`)}</span>${c.year ? ` (${esc(String(c.year))})` : ""}
      <span class="field-hint">${esc(candidateTierLabel(c))}${c.score != null ? ` · score ${c.score}` : ""}${c.voteAverage != null ? ` · TMDB rating: ${esc(String(c.voteAverage))}/10` : ""}${c.runtime ? ` · ${esc(String(c.runtime))} min` : ""}${c.directors?.length ? ` · Dir. ${esc(c.directors.join(", "))}` : ""}</span></span>
    </button>`).join("");
  host.innerHTML = `<div class="review-compare">
    <div class="review-side"><h4>Your title — ${esc(kindLabel)}</h4>
      ${leftPoster}
      <p style="margin-top:8px"><strong>${esc(entry.title)}</strong><br />
      <span class="field-hint">${esc([entry.year ? String(entry.year) : "", entry.format, entry.runtime ? `${entry.runtime} min` : "", entry.director].filter(Boolean).join(" · "))}</span></p>
    </div>
    <div class="review-side"><h4>TMDB candidate (${reviewCandIndex + 1} of ${candidates.length})</h4>
      <div class="review-candidates">${candButtons || `<p class="hint">No candidate recorded — search TMDB or enter an ID below.</p>`}</div>
      <div class="review-actions">
        <button type="button" class="btn btn-sm" data-action="review-accept">Accept (Enter)</button>
        <button type="button" class="btn btn-ghost btn-sm" data-action="review-reject">Reject match (N)</button>
        <span class="field-hint">Item ${reviewItemIndex + 1} of ${q.length} · ← → candidate · ↑ ↓ item</span>
      </div>
    </div>
  </div>`;
}

async function fetchCandidateData(tmdbId, snapshot) {
  const hit = state.tmdbCache.byId?.[String(tmdbId)]?.data;
  if (hit) return hit;
  if (!state.tmdbToken) {
    return {
      title: snapshot?.title || "", posterUrl: snapshot?.posterUrl || "", genres: [],
      runtime: snapshot?.runtime || null, directors: snapshot?.directors || [],
      voteAverage: snapshot?.voteAverage ?? null, voteCount: snapshot?.voteCount ?? null,
      releaseYear: snapshot?.year ?? null, collectionName: "", collectionPosterUrl: "",
    };
  }
  const client = tmdbClient();
  const details = await client.getMovie(tmdbId);
  const credits = await client.getCredits(tmdbId);
  const data = movieToCacheData(details, credits);
  state.tmdbCache.byId = state.tmdbCache.byId || {};
  state.tmdbCache.byId[String(tmdbId)] = { fetchedAt: new Date().toISOString(), data };
  return data;
}

async function acceptReviewCandidate(item, candidate) {
  if (!candidate?.tmdbId) return false;
  const entry = item.entry;
  const base = entry.matchSource === GUESSED_SOURCE && Number(candidate.tmdbId) !== Number(entry.tmdbId)
    ? clearGuessedEnrichment(entry)
    : entry;
  const data = await fetchCandidateData(candidate.tmdbId, candidate);
  const confidence = candidate.score != null ? (candidate.score >= 60 ? "high" : "medium") : (candidate.signalsUsed?.includes("year") ? "high" : "medium");
  const updated = applyEnrichment(base, data, {
    tmdbId: Number(candidate.tmdbId), source: "user-confirmed-suggestion", confidence,
    signalsUsed: candidate.signalsUsed?.length ? candidate.signalsUsed : ["title"],
  });
  state.entries = state.entries.map((e) => (e.id === entry.id ? updated : e));
  state.tmdbCache.bySearch = state.tmdbCache.bySearch || {};
  state.tmdbCache.bySearch[item.key] = {
    fetchedAt: new Date().toISOString(), tmdbId: Number(candidate.tmdbId), decided: "confirmed",
    matchSource: "user-confirmed-suggestion", matchConfidence: confidence,
    signalsUsed: updated.matchSignals, via: "score",
    ...(candidate.translatedTitle ? { translatedTitle: true } : {}),
  };
  learnTitleAlias(state.tmdbCache, updated, Number(candidate.tmdbId), candidate.title || data.title || "");
  reviewSearchOverrides.delete(entry.id);
  persistTmdbCache();
  persistCollection();
  return true;
}

async function afterReviewDecision(msg) {
  renderAll();
  renderReviewPanel();
  reviewStatus(msg);
  const panel = $("#review-panel");
  panel?.focus({ preventScroll: true });
}

async function acceptCurrentReview() {
  const q = reviewQueue();
  const item = q[reviewItemIndex];
  if (!item) return;
  const candidates = reviewItemCandidates(item);
  const candidate = candidates[reviewCandIndex];
  if (!candidate) { reviewStatus("No candidate to accept — search TMDB or enter an ID below."); return; }
  try {
    await acceptReviewCandidate(item, candidate);
    await afterReviewDecision(`Accepted “${candidate.title || candidate.tmdbId}” for “${item.entry.title}”. Your decision is remembered (and learned as an alias).`);
  } catch (e) {
    reviewStatus(`Could not accept that candidate: ${e.message}`);
  }
}

function rejectCurrentReview() {
  const q = reviewQueue();
  const item = q[reviewItemIndex];
  if (!item) return;
  const cleared = rejectReviewMatch(item.entry, state.tmdbCache);
  state.entries = state.entries.map((e) => (e.id === item.entry.id ? cleared : e));
  reviewSearchOverrides.delete(item.entry.id);
  persistTmdbCache();
  persistCollection();
  afterReviewDecision(`Rejected the match for “${item.entry.title}” — decided-unmatched, remembered across re-imports and re-enrichment.`);
}

async function confirmAllGuessedReview() {
  const guessed = reviewQueue().filter((i) => i.kind === "guessed");
  let ok = 0;
  for (const item of guessed) {
    const best = reviewBestCandidate(item) || item.candidates[0];
    if (best && (await acceptReviewCandidate(item, best).catch(() => false))) ok++;
  }
  await afterReviewDecision(`Confirmed ${ok} of ${guessed.length} guessed match(es).`);
}

async function confirmThresholdReview() {
  const threshold = Number($("#review-threshold")?.value ?? 60);
  const items = reviewItemsAtOrAbove(reviewQueue(), threshold);
  let ok = 0;
  for (const item of items) {
    const best = reviewBestCandidate(item);
    if (best && (await acceptReviewCandidate(item, best).catch(() => false))) ok++;
  }
  await afterReviewDecision(`Confirmed ${ok} title(s) at/above score ${threshold}.`);
}

async function manualIdReview() {
  const input = $("#review-manual-id");
  const id = Number(String(input?.value || "").trim());
  if (!Number.isFinite(id) || id <= 0) { reviewStatus("Enter a numeric TMDB ID first."); return; }
  const q = reviewQueue();
  const item = q[reviewItemIndex];
  if (!item) return;
  try {
    await acceptReviewCandidate(item, { tmdbId: id, title: "", signalsUsed: ["tmdbId"], score: null, confidence: "manual" });
    if (input) input.value = "";
    await afterReviewDecision(`Matched “${item.entry.title}” to TMDB #${id} by hand — remembered (and learned as an alias).`);
  } catch (e) {
    reviewStatus(`Could not apply TMDB #${id}: ${e.message}`);
  }
}

async function manualSearchReview() {
  const input = $("#review-search-input");
  const query = String(input?.value || "").trim();
  const q = reviewQueue();
  const item = q[reviewItemIndex];
  if (!item || !query) { reviewStatus("Type a title to search first."); return; }
  if (!state.tmdbToken) { reviewStatus("Save a TMDB token in Settings first, then search."); return; }
  try {
    const results = await tmdbClient().searchMovies(query, item.entry.year ?? null);
    const ranked = rankMovieCandidates(item.entry, results);
    const snapshots = ranked.slice(0, 3).map((s) => ({
      tmdbId: s.candidate.id, title: s.candidate.title || s.candidate.original_title || "",
      year: s.candidateYear, posterUrl: tmdbImageUrlSafe(s.candidate.poster_path),
      score: s.score, signalsUsed: s.signalsUsed, confidence: s.score >= 60 ? "high" : s.score >= 40 ? "medium" : "low",
      voteAverage: s.candidate.vote_average ?? null, voteCount: s.candidate.vote_count ?? null,
      runtime: s.candidate.runtime ?? null, directors: s.candidate.directors || [],
      ...(s.translatedTitle ? { translatedTitle: true } : {}),
    }));
    if (!snapshots.length && results.length) {
      for (const c of results.slice(0, 3)) snapshots.push({ tmdbId: c.id, title: c.title || "", year: c.release_date ? Number(c.release_date.slice(0, 4)) : null, posterUrl: tmdbImageUrlSafe(c.poster_path), score: null, signalsUsed: ["title"], confidence: "guessed", voteAverage: c.vote_average ?? null, voteCount: c.vote_count ?? null, runtime: null, directors: [] });
    }
    reviewSearchOverrides.set(item.entry.id, snapshots);
    reviewCandIndex = 0;
    renderReviewPanel();
    reviewStatus(snapshots.length ? `Found ${snapshots.length} candidate(s) for “${item.entry.title}”.` : "No TMDB results for that search.");
  } catch (e) {
    reviewStatus(`TMDB search failed: ${e.message}`);
  }
}

function tmdbImageUrlSafe(posterPath) {
  if (!posterPath) return "";
  return String(posterPath).startsWith("http") ? sanitizeCoverUrl(posterPath) : `https://image.tmdb.org/t/p/w500${String(posterPath).startsWith("/") ? posterPath : "/" + posterPath}`;
}

function defaultTmdbStatus() {
  setTmdbStatus(state.tmdbToken
    ? "Token saved in this browser only. Enrichment is ready."
    : "No token saved — enrichment is unavailable, everything else works as before.");
}

async function saveTmdbToken() {
  const input = $("#tmdb-token-input");
  const token = normalizeTmdbToken(input?.value);
  if (!token) {
    setTmdbStatus("Paste your TMDB credential first — Read Access Token (eyJ…) or API Key (32 chars) from themoviedb.org → Settings → API. Nothing was saved.");
    return;
  }
  if (token.length < 10) {
    setTmdbStatus("That looks too short to be a TMDB credential — copy the full Read Access Token (eyJ…) or the 32-character API Key (v3) from themoviedb.org → Settings → API (check nothing was cut off when pasting). Nothing was saved.");
    return;
  }
  // Persist first, then validate: a credential TMDB rejects stays saved but
  // clearly marked invalid — never silently dropped back to "No token saved".
  state.tmdbToken = token;
  saveJSON(STORAGE.tmdbToken, token);
  const formatLabel = detectTokenFormat(token) === "v3-api-key" ? "v3 API Key" : "v4 Read Access Token";
  setTmdbStatus(`Validating with TMDB (${formatLabel})…`);
  try {
    await createTmdbClient({ token }).validateToken();
    setTmdbStatus(`Token validated and saved locally (${formatLabel}) — only in this browser, sent only to api.themoviedb.org.`);
  } catch (e) {
    console.warn("[tmdb] credential validation failed:", e);
    setTmdbStatus(`Saved locally, but validation failed: ${e.message} Enrichment will fail until a valid credential is saved — fix it above or use Clear token.`);
  }
  refreshTmdbSettings();
}

function clearTmdbToken() {
  state.tmdbToken = "";
  try { localStorage.removeItem(STORAGE.tmdbToken); } catch { /* ignore */ }
  const input = $("#tmdb-token-input");
  if (input) input.value = "";
  setTmdbStatus("Token removed from this browser.");
  refreshTmdbSettings();
}

async function runTmdbEnrichment() {
  const status = $("#tmdb-status");
  const progress = $("#tmdb-progress");
  const enrichBtn = $("#tmdb-enrich-btn");
  const cancelBtn = $("#tmdb-cancel-btn");
  if (!state.tmdbToken) {
    if (status) status.textContent = "Add and validate your TMDB token above first — enrichment needs your own free key.";
    $("#tmdb-token-input")?.focus();
    return;
  }
  if (state.guest) {
    if (status) status.textContent = "You are viewing a shared collection — go back to your own collection to enrich it.";
    return;
  }
  tmdbCancelFlag = { cancelled: false };
  if (enrichBtn) enrichBtn.disabled = true;
  if (cancelBtn) cancelBtn.hidden = false;
  if (progress) progress.hidden = false;
  try {
    const { entries, summary } = await enrichCollection(state.entries, tmdbClient(), state.tmdbCache, {
      onProgress: ({ index, total, title }) => {
        if (progress) progress.textContent = `Enriching ${index} / ${total} — ${title}`;
      },
      shouldCancel: () => tmdbCancelFlag?.cancelled === true,
      onCache: () => persistTmdbCache(),
      hintsById: letterboxdHintsByEntryId(),
    });
    state.entries = entries;
    persistTmdbCache();
    persistCollection();
    renderAll();
    if (summary.authError) {
      if (status) status.textContent = `Stopped: ${summary.authError} Progress so far was kept.`;
    } else if (summary.cancelled) {
      if (status) status.textContent = `Enrichment stopped — ${summary.processed} title(s) processed and kept. Re-run any time; cached titles are not refetched.`;
    } else {
      const viaParts = [summary.matchedById ? `${summary.matchedById} by ID` : "", summary.matchedByAlias ? `${summary.matchedByAlias} by learned alias` : "", summary.matchedByScore ? `${summary.matchedByScore} by multi-signal` : ""].filter(Boolean);
      if (status) status.textContent = `Done: ${summary.matched} newly matched${viaParts.length ? ` (${viaParts.join(" · ")})` : ""}, ${summary.cached} served from cache${summary.suggested ? `, ${summary.suggested} new suggestion(s) below for your review` : ""}, ${summary.guessed ? `${summary.guessed} guessed by title (red banner), ` : ""}${summary.unmatched} without a TMDB match (left unchanged)${summary.errors ? `, ${summary.errors} error(s)` : ""}.${tmdbReasonBreakdown(summary)}`;
    }
    if (progress) progress.textContent = `${progress.textContent || ""} — finished.`;
  } finally {
    tmdbCancelFlag = null;
    if (enrichBtn) enrichBtn.disabled = false;
    if (cancelBtn) cancelBtn.hidden = true;
    refreshTmdbSettings();
  }
}

function rejectGuessedMatchFromDialog() {
  const form = entryForm();
  const id = String(form.elements.namedItem("id")?.value || "");
  const idx = state.entries.findIndex((e) => e.id === id);
  if (idx < 0) return;
  const entry = state.entries[idx];
  if (entry.matchSource !== GUESSED_SOURCE) return;
  state.entries[idx] = clearGuessedEnrichment(entry);
  // Decided-unmatched in the cache (both search keys): re-enrichment now
  // replays "rejected" with zero requests and never re-guesses this title.
  for (const key of [movieSearchKey(entry), collectionSearchKey(entry)]) {
    const prev = state.tmdbCache.bySearch[key] || { fetchedAt: new Date().toISOString(), tmdbId: null, matchSource: "", matchConfidence: "" };
    state.tmdbCache.bySearch[key] = { ...prev, tmdbId: null, collectionId: null, posterUrl: "", matchSource: "", matchConfidence: "", suggestion: null, guessed: false, decided: "rejected" };
  }
  persistTmdbCache();
  persistCollection();
  fillForm(state.entries[idx]);
  const st = $("#tmdb-one-status");
  if (st) st.textContent = "Guess rejected — the TMDB fields the guess filled were cleared, and this title is now marked decided-unmatched (re-enrichment won't guess it again). Press Save title to keep the cleared fields.";
  renderAll();
}

/** Per-title enrichment from the edit dialog: fills only empty form fields. */
async function fetchTmdbForFormTitle() {
  const form = entryForm();
  const status = $("#tmdb-one-status");
  const setStatus = (t) => { if (status) status.textContent = t; };
  if (!state.tmdbToken) {
    setStatus("Add your TMDB token in Settings first (Settings tab → TMDB enrichment), then try again — or just Save with a TMDB ID typed in.");
    return;
  }
  const get = (n) => String(form.elements.namedItem(n)?.value ?? "").trim();
  const manualId = get("tmdbId") ? Number(get("tmdbId")) : null;
  const entryLike = {
    title: get("title"),
    filmTitle: get("title"),
    year: get("year") ? Number(get("year")) : null,
    tmdbId: manualId,
    discs: { bluray: Number(get("blurayDiscs")) || 0, dvd: Number(get("dvdDiscs")) || 0 },
    cover: "", genres: [], runtime: null, director: "", rating: null,
  };
  if (!entryLike.title) {
    setStatus("Give the title a name first.");
    return;
  }
  setStatus("Asking TMDB…");
  try {
    const formId = entryLike.id || "_form-title";
    const hint = letterboxdHintsByEntryId([{ ...entryLike, id: formId }])[formId] || null;
    const r = await enrichEntry(entryLike, tmdbClient(), state.tmdbCache, { hint });
    persistTmdbCache();
    if (!r.matched) {
      setStatus(r.guessed ? "Guessed by title — it filled the empty fields; press Save title to keep them, or correct the TMDB ID above and fetch again." : "No confident TMDB match — nothing filled in. Type a TMDB ID above to match by hand.");
      return;
    }
    const e = r.entry;
    const fill = (name, value) => {
      const el = form.elements.namedItem(name);
      if (el && !String(el.value ?? "").trim() && value != null && value !== "") el.value = value;
    };
    fill("cover", e.cover);
    fill("genre", (e.genres || []).join(", "));
    fill("director", e.director);
    fill("runtime", e.runtime);
    fill("rating", e.rating);
    fill("year", e.year);
    if (e.tmdbId && !get("tmdbId")) form.elements.namedItem("tmdbId").value = e.tmdbId;
    setStatus(r.guessed
      ? "Guessed by title — empty fields filled; press Save title to keep them, or correct the TMDB ID above and fetch again."
      : `TMDB match: ${e.matchConfidence || "matched"}${e.matchSignals?.length ? ` (${e.matchSignals.join(" + ")})` : ""}. Empty fields filled — press Save title to keep them.`);
  } catch (err) {
    setStatus(err instanceof TmdbAuthError ? err.message : `TMDB lookup failed: ${err.message}`);
  }
}

/* ---------------- Share editions (Settings + Home) ---------------- */

function refreshSharePreview() {
  const pricesToggle = $("#share-include-prices");
  const notesToggle = $("#share-include-notes");
  const lbToggle = $("#share-include-letterboxd");
  if (!pricesToggle || !notesToggle || !lbToggle) return;
  pricesToggle.disabled = !state.showPrices;
  if (!state.showPrices) pricesToggle.checked = false;
  const pn = $("#share-prices-note");
  if (pn) {
    pn.textContent = state.showPrices
      ? "Default off. Only tick to put purchase prices in the share file."
      : "Locked off while “Show prices” above is off — turn it on there to ever include prices.";
  }
  const hasLb = lbAnyData() > 0;
  lbToggle.disabled = !hasLb;
  if (!hasLb) lbToggle.checked = false;
  const ln = $("#share-lb-note");
  if (ln) {
    ln.textContent = hasLb
      ? "Aggregates only — your raw watch log is never exported."
      : "No Letterboxd data imported yet — import in Stats to enable.";
  }
  const preview = $("#share-preview");
  if (preview) {
    preview.textContent = `Friends will see: ${state.entries.length} titles · ${state.favouriteIds.length} favourites · ${state.categories.length} categories · prices ${pricesToggle.checked && state.showPrices ? "INCLUDED" : "excluded"} · personal notes & comments ${notesToggle.checked ? "included" : "excluded"} · Letterboxd summary ${hasLb && lbToggle.checked ? "included" : "excluded"}.`;
  }
}

function downloadShareEdition() {
  const status = $("#share-status");
  const includePrices = $("#share-include-prices")?.checked === true && state.showPrices === true;
  const includeNotes = $("#share-include-notes")?.checked === true;
  const includeLb = $("#share-include-letterboxd")?.checked === true && lbAnyData() > 0;
  const snapshot = buildShareSnapshot(
    {
      entries: state.entries, favouriteIds: state.favouriteIds, categories: state.categories,
      categoryMembers: state.categoryMembers, homeSections: state.homeSections, statVis: state.statVis,
      profile: state.profile, currency: state.currency, showPrices: state.showPrices,
      letterboxdStats: includeLb ? letterboxdStats().stats : null,
    },
    { includePrices, includeNotes, includeLetterboxd: includeLb },
  );
  const blob = new Blob([JSON.stringify(snapshot, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "collect-a-tive-share.json";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  if (status) {
    status.textContent = `Share file downloaded: ${snapshot.entries.length} titles, prices ${includePrices ? "included" : "excluded (stripped)"}, notes ${includeNotes ? "included" : "excluded"}, Letterboxd summary ${snapshot.letterboxdSummary ? "included" : "excluded"}. Send it to a friend — they open it under Settings → Imports via “Open a shared collection…”.`;
  }
}

/* "Open a shared collection…" lives in Settings → Imports; the download
 * status stays in the Share block below it. Opening reports to both. */
function setShareStatus(msg) {
  for (const sel of ["#share-open-status", "#share-status"]) {
    const el = $(sel);
    if (el) el.textContent = msg;
  }
}

async function openShareFile(file) {
  try {
    const text = await file.text();
    const snapshot = parseShareSnapshot(text);
    enterGuestView(snapshot);
    setShareStatus(`Opened shared collection: ${snapshot.entries.length} titles. Use “Back to my collection” (top banner) to return — your own data was not touched.`);
  } catch (e) {
    setShareStatus(`Could not open that file: ${e.message}`);
  }
}

function enterGuestView(snapshot) {
  if (state.guest) exitGuestView();
  state.guest = {
    entries: state.entries, favouriteIds: state.favouriteIds, categories: state.categories,
    categoryMembers: state.categoryMembers, homeSections: state.homeSections, statVis: state.statVis,
    currency: state.currency, profile: state.profile, source: state.source,
    lbRecords: state.lbRecords, lbFileName: state.lbFileName, lbImportedAt: state.lbImportedAt,
    lb: state.lb, lbMeta: state.lbMeta,
  };
  state.entries = snapshot.entries;
  state.favouriteIds = snapshot.favouriteIds;
  state.categories = snapshot.categories;
  state.categoryMembers = snapshot.categoryMembers;
  state.homeSections = { ...DEFAULT_HOME_SECTIONS, ...snapshot.homeSections };
  state.statVis = { ...DEFAULT_STAT_VISIBILITY, ...snapshot.statVis };
  state.currency = snapshot.currency;
  state.profile = { ...state.profile, ...snapshot.profile };
  state.source = "share";
  state.lb = { diary: [], watched: [], watchlist: [], ratings: [], reviews: [], favourites: [] };
  state.lbMeta = {};
  state.lbRecords = [];
  state.lbFileName = "";
  state.lbImportedAt = null;
  state.lbMatches = [];
  state._lbDerived = null;
  state.guestLetterboxd = snapshot.letterboxdSummary;
  const banner = $("#guest-banner");
  if (banner) banner.hidden = false;
  setTab("home");
  renderAll();
}

function exitGuestView() {
  const backup = state.guest;
  if (!backup) return;
  Object.assign(state, backup);
  state.guest = null;
  state.guestLetterboxd = null;
  syncLbDiaryAlias();
  state._lbDerived = null;
  state.lbMatches = state.lbRecords.length ? matchWatches(state.lbRecords, state.entries) : [];
  const banner = $("#guest-banner");
  if (banner) banner.hidden = true;
  renderAll();
}

function wireTmdbShareSettings() {
  $("#tmdb-save-btn")?.addEventListener("click", () => { saveTmdbToken(); });
  $("#tmdb-clear-btn")?.addEventListener("click", clearTmdbToken);
  $("#tmdb-enrich-btn")?.addEventListener("click", () => { runTmdbEnrichment(); });
  $("#tmdb-cancel-btn")?.addEventListener("click", () => { if (tmdbCancelFlag) tmdbCancelFlag.cancelled = true; });
  $("#tmdb-clear-cache-btn")?.addEventListener("click", () => {
    if (!confirm("Clear the TMDB cache saved in this browser? Enrichment results already in your titles stay, but the NEXT enrichment run will refetch everything from TMDB (this clear is the only thing that forces a refetch — re-running enrichment otherwise only fetches titles with no cache entry yet).")) return;
    state.tmdbCache = emptyTmdbCache();
    persistTmdbCache();
    const s = $("#tmdb-status");
    if (s) s.textContent = "TMDB cache cleared — the next enrichment run will refetch from TMDB.";
  });
  $("#share-download-btn")?.addEventListener("click", downloadShareEdition);
  $("#share-open-btn")?.addEventListener("click", () => $("#share-file-input")?.click());
  $("#share-file-input")?.addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) openShareFile(file);
  });
  for (const sel of ["#share-include-prices", "#share-include-notes", "#share-include-letterboxd"]) {
    $(sel)?.addEventListener("change", refreshSharePreview);
  }
  refreshTmdbSettings();
  defaultTmdbStatus();
  refreshSharePreview();
}

function wire() {
  document.querySelectorAll("[data-tab]").forEach((btn) => btn.addEventListener("click", () => setTab(btn.dataset.tab)));

  $("#show-prices").addEventListener("change", (event) => {
    state.showPrices = event.target.checked === true;
    saveJSON(STORAGE.showPrices, state.showPrices);
    renderAll();
  });

  // Settings live on their own tab (see setTab); the currency display never
  // converts amounts (see formatPrice).
  $("#currency-select").addEventListener("change", (event) => {
    state.currency = normalizeCurrency(event.target.value);
    saveJSON(STORAGE.currency, state.currency);
    renderAll();
  });

  // profile (the Home Edit-profile form is also the profile-picture home;
  // clicking the avatar itself opens the same form)
  const avatarStatus = (text) => { const el = $("#avatar-status"); if (el) el.textContent = text; };
  const refreshAvatarControls = () => {
    const removeBtn = $("#avatar-remove-btn");
    if (removeBtn) removeBtn.hidden = !sanitizeAvatar(state.profile.avatarUrl);
  };
  const applyAvatar = (value, message) => {
    state.profile = { ...state.profile, avatarUrl: value };
    saveJSON(STORAGE.profile, state.profile);
    renderProfile();
    refreshAvatarControls();
    avatarStatus(message);
  };
  const toggleProfileForm = () => {
    if (state.guest) return;
    const form = $("#profile-form");
    form.hidden = !form.hidden;
    if (!form.hidden) {
      form.elements.namedItem("name").value = state.profile.name;
      form.elements.namedItem("tagline").value = state.profile.tagline;
      refreshAvatarControls();
      avatarStatus("");
      form.elements.namedItem("name").focus();
    }
  };
  document.querySelector('[data-action="edit-profile"]').addEventListener("click", toggleProfileForm);
  $("#profile-avatar")?.addEventListener("click", toggleProfileForm);
  $("#profile-avatar-img")?.addEventListener("error", () => {
    // Broken/expired picture URL: fall back to initials, never a broken icon.
    const img = $("#profile-avatar-img");
    const ini = $("#profile-avatar-initials");
    if (img) img.hidden = true;
    if (ini) { ini.hidden = false; ini.textContent = avatarInitials(state.profile.name); }
  });
  $("#avatar-file")?.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || state.guest) return;
    const verdict = validateAvatarFile(file);
    if (!verdict.ok) { avatarStatus(verdict.error); return; }
    try {
      const dataUrl = await fileToAvatarDataUrl(file);
      applyAvatar(dataUrl, "Profile picture updated — resized to fit (512 × 512 max).");
    } catch {
      avatarStatus("Couldn't read that image — try a different photo file.");
    }
  });
  $("#avatar-url-btn")?.addEventListener("click", () => {
    if (state.guest) return;
    const input = $("#avatar-url");
    const url = normalizeHttpUrl(input?.value);
    if (url === null) { avatarStatus("That link needs to start with http:// or https://."); return; }
    if (url === "") { avatarStatus("Paste an image link first."); return; }
    applyAvatar(url, "Profile picture set from the link.");
  });
  $("#avatar-remove-btn")?.addEventListener("click", () => {
    if (!state.guest) applyAvatar("", "Profile picture removed — your initials are shown again.");
  });
  $("#profile-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target;
    state.profile = {
      name: String(form.elements.namedItem("name").value || "").trim() || "My collection",
      tagline: String(form.elements.namedItem("tagline").value || "").trim(),
      avatarUrl: state.profile.avatarUrl || "",
    };
    saveJSON(STORAGE.profile, state.profile);
    form.hidden = true;
    renderProfile();
  });

  // library controls (re-render grid only, preserving focus)
  for (const sel of ["#filter-format", "#filter-genre", "#filter-decade", "#filter-studio", "#filter-country", "#filter-favs", "#sort-select"]) {
    $(sel).addEventListener("input", renderLibrary);
    $(sel).addEventListener("change", renderLibrary);
  }
  // Persist the Library sort (incl. price sorts) like the view mode; the
  // price fallback to Title happens in refreshSortOptions when prices are
  // hidden or a guest view is active.
  const savedSort = loadJSON(STORAGE.sort);
  if (typeof savedSort === "string" && savedSort) $("#sort-select").value = savedSort;
  refreshSortOptions();
  $("#sort-select").addEventListener("change", () => saveJSON(STORAGE.sort, $("#sort-select").value));
  // Search text: 'input' only. A 'change' listener here is harmful: when any
  // card button is clicked, the search box blurs, 'change' re-renders the
  // grid between mousedown and mouseup, and the click never fires.
  $("#filter-query").addEventListener("input", renderLibrary);
  $("#filter-review")?.addEventListener("change", renderLibrary);
  $("#review-threshold")?.addEventListener("input", () => {
    if (!$("#review-panel")?.hidden) renderReviewPanel();
  });
  $("#review-panel")?.addEventListener("keydown", (event) => {
    const tag = String(event.target?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    const q = reviewQueue();
    if (!q.length) return;
    const item = q[reviewItemIndex];
    const candCount = item ? reviewItemCandidates(item).length : 0;
    if (event.key === "ArrowRight") { reviewCandIndex = Math.min(candCount - 1, reviewCandIndex + 1); }
    else if (event.key === "ArrowLeft") { reviewCandIndex = Math.max(0, reviewCandIndex - 1); }
    else if (event.key === "ArrowDown") { reviewItemIndex = Math.min(q.length - 1, reviewItemIndex + 1); reviewCandIndex = 0; }
    else if (event.key === "ArrowUp") { reviewItemIndex = Math.max(0, reviewItemIndex - 1); reviewCandIndex = 0; }
    else if (event.key === "Enter" || event.key === "y" || event.key === "Y") { event.preventDefault(); acceptCurrentReview(); return; }
    else if (event.key === "n" || event.key === "N") { event.preventDefault(); rejectCurrentReview(); return; }
    else if (event.key === "?") { const h = $("#review-help"); if (h) h.hidden = !h.hidden; return; }
    else return;
    event.preventDefault();
    renderReviewPanel();
    $("#review-panel")?.focus({ preventScroll: true });
  });

  // global click delegation
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".addto-wrap")) closeAddToMenus();
    const target = event.target.closest("[data-action]");
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.id;
    switch (action) {
      case "star": toggleFavourite(id); break;
      case "addto": {
        const wrap = target.closest(".addto-wrap");
        const menu = wrap?.querySelector("[data-addto-menu-for]");
        if (menu) {
          const opening = menu.hidden;
          closeAddToMenus(opening ? menu : null);
          if (opening) placeAddToMenu(menu);
          menu.hidden = !opening;
          target.setAttribute("aria-expanded", String(opening));
        }
        break;
      }
      case "cat-create": {
        const entry = state.entries.find((e) => e.id === id);
        const input = target.closest(".addto-menu")?.querySelector("[data-new-cat-input]");
        const result = createCategory(input?.value || "", state.categories);
        if (result.error) { alert(result.error); break; }
        state.categories = [...state.categories, result.category];
        if (entry) state.categoryMembers = toggleMembership(state.categoryMembers, result.category.id, entryKey(entry), true);
        if (state.homeSections[`cat:${result.category.id}`] === undefined) state.homeSections[`cat:${result.category.id}`] = true;
        persistCategories(); persistHomeSections();
        renderAll();
        requestAnimationFrame(() => openAddToMenuFor(id));
        break;
      }
      case "cat-rename": {
        const input = document.querySelector(`[data-cat-rename-input="${CSS.escape(id)}"]`);
        const result = renameCategory(state.categories, id, input?.value || "");
        if (result.error) { alert(result.error); break; }
        state.categories = result.categories;
        persistCategories();
        renderAll();
        break;
      }
      case "cat-delete": {
        const cat = state.categories.find((c) => c.id === id);
        if (!cat || !confirm(`Delete category “${cat.name}”? Its titles stay in your collection.`)) break;
        const result = deleteCategory(state.categories, state.categoryMembers, id);
        state.categories = result.categories;
        state.categoryMembers = result.members;
        delete state.homeSections[`cat:${id}`];
        persistCategories(); persistHomeSections();
        renderAll();
        break;
      }
      case "toggle-customize": {
        const panel = $("#customize-panel");
        panel.hidden = !panel.hidden;
        target.setAttribute("aria-expanded", String(!panel.hidden));
        if (!panel.hidden) renderCustomizePanel();
        break;
      }
      case "stat-vis": {
        const key = target.dataset.key;
        state.statVis[key] = !visOn(state.statVis, key);
        persistStatVis();
        renderStats();
        renderHome();
        break;
      }
      case "fav-up": moveFavourite(id, -1); break;
      case "fav-down": moveFavourite(id, 1); break;
      case "edit": openEdit(id); break;
      case "delete": deleteEntry(id); break;
      case "open-add": openAdd(); break;
      case "close-dialog": dialog().close(); break;
      case "set-view":
        state.viewMode = target.dataset.view === "list" ? "list" : "grid";
        saveJSON(STORAGE.viewMode, state.viewMode);
        renderLibrary();
        break;
      case "export-csv": exportCsv(); break;
      case "open-share":
        openSettingsPanelTo("share-settings");
        break;
      case "open-tmdb":
        openSettingsPanelTo("tmdb-settings");
        break;
      case "exit-guest":
        exitGuestView();
        break;
      case "tmdb-fetch-one":
        fetchTmdbForFormTitle();
        break;
      case "tmdb-change-match": {
        const idInput = entryForm().elements.namedItem("tmdbId");
        if (idInput) { idInput.value = ""; idInput.focus(); idInput.select?.(); }
        const st = $("#tmdb-one-status");
        if (st) st.textContent = "Type the correct TMDB ID above, then Fetch TMDB info (or just Save with the ID) — saving a changed match replaces the guess.";
        break;
      }
      case "tmdb-reject-guess":
        rejectGuessedMatchFromDialog();
        break;
      case "tmdb-confirm-suggestion":
        confirmTmdbSuggestion(target.dataset.key, target.dataset.tmdbId);
        break;
      case "tmdb-reject-suggestion":
        rejectTmdbSuggestion(target.dataset.key, target.dataset.tmdbId);
        break;
      case "tmdb-confirm-all-suggestions":
        confirmAllTmdbSuggestions();
        break;
      case "tmdb-reject-all-suggestions":
        rejectAllTmdbSuggestions();
        break;
      case "open-review":
        setTab("library");
        openReviewPanel();
        break;
      case "review-close":
        closeReviewPanel();
        break;
      case "review-accept":
        acceptCurrentReview();
        break;
      case "review-reject":
        rejectCurrentReview();
        break;
      case "review-candidate":
        reviewCandIndex = Number(target.dataset.idx) || 0;
        renderReviewPanel();
        $("#review-panel")?.focus({ preventScroll: true });
        break;
      case "review-confirm-guessed":
        confirmAllGuessedReview();
        break;
      case "review-confirm-threshold":
        confirmThresholdReview();
        break;
      case "review-manual-id":
        manualIdReview();
        break;
      case "review-manual-search":
        manualSearchReview();
        break;
      case "goto-imports":
        openSettingsPanelTo(target.dataset.target || "imports-settings");
        break;
      case "load-demo":
        state.entries = seedData.items.map((e) => ({ ...emptyEntry(), ...e }));
        state.favouriteIds = [...seedData.favouriteIds];
        state.source = "seed";
        persistCollection();
        renderAll();
        break;
      case "open-shared-file":
        $("#share-file-input")?.click();
        break;
      case "google-signout":
        fetch("/api/auth/google/logout", { method: "POST" })
          .then(() => location.reload())
          .catch(() => location.reload());
        break;
      case "goto-library":
        setTab("library");
        break;
      case "goto-stats":
        setTab("stats");
        break;
      case "start-empty":
        if (confirm("Clear the demo collection and start empty? You can add titles yourself or import a file afterwards.")) {
          state.entries = [];
          state.favouriteIds = [];
          state.source = "manual";
          persistCollection();
          renderAll();
        }
        break;
      case "reset-demo":
        if (confirm("Replace your current collection with the demo collection again?")) {
          state.entries = seedData.items.map((e) => ({ ...emptyEntry(), ...e }));
          state.favouriteIds = [...seedData.favouriteIds];
          state.source = "seed";
          persistCollection();
          $("#import-result").textContent = "";
          renderAll();
        }
        break;
      case "clear-all":
        if (confirm("Delete every title in this browser collection? Export a CSV first if you want a backup.")) {
          state.entries = [];
          state.favouriteIds = [];
          state.source = "manual";
          persistCollection();
          renderAll();
        }
        break;
      case "confirm-import": confirmImport(); break;
      case "lb-browse": document.querySelector("#lb-file-input")?.click(); break;
      case "confirm-lb": confirmLetterboxdImport(); break;
      case "batch-apply": applyBatchImport(); break;
      case "batch-cancel":
        pendingBatch = null;
        renderBatchPreview();
        $("#batch-result").textContent = "Batch import cancelled — nothing was changed.";
        break;
      case "cancel-lb":
        pendingLb = null;
        state.lbMessage = "Letterboxd import cancelled — nothing was changed.";
        renderLbImportState();
        break;
      case "clear-lb-dataset": clearLbDataset(target.dataset.dataset); break;
      case "clear-lb-all": clearLbDataset("all"); break;
      case "cancel-import":
        pendingImport = null;
        panelHidePreview();
        $("#import-result").textContent = "Import cancelled — nothing was changed.";
        break;
    }
  });

  // import: picker + dropzone + window drag/drop
  const fileInput = $("#file-input");
  const dropzone = $("#dropzone");
  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener("change", () => {
    const files = [...(fileInput.files || [])];
    fileInput.value = "";
    if (files.length === 1) routeImportedFile(files[0]);
    else if (files.length > 1) stageBatchFiles(files);
  });
  // Letterboxd/shared file inputs live in Settings → Imports; the delegated
  // change listener below routes every picked file by content.
  document.addEventListener("change", (event) => {
    const el = event.target;
    if (el?.dataset?.homeSection) {
      state.homeSections[el.dataset.homeSection] = el.checked === true;
      persistHomeSections();
      renderHome();
      return;
    }
    if (el?.hasAttribute?.("data-cat-toggle")) {
      const entry = state.entries.find((e) => e.id === el.dataset.entryId);
      if (!entry) return;
      if (el.dataset.catId === "__favourites__") {
        const has = state.favouriteIds.includes(entry.id);
        if (el.checked && !has) state.favouriteIds = [...state.favouriteIds, entry.id];
        if (!el.checked && has) state.favouriteIds = state.favouriteIds.filter((f) => f !== entry.id);
        persistCollection();
        document.querySelectorAll(`[data-action="star"][data-id="${CSS.escape(entry.id)}"]`).forEach((b) => b.setAttribute("aria-pressed", String(el.checked)));
        renderHome();
      } else {
        state.categoryMembers = toggleMembership(state.categoryMembers, el.dataset.catId, entryKey(entry), el.checked === true);
        persistCategories();
        renderHome();
      }
      return;
    }
    if (el?.hasAttribute?.("data-batch-index")) { updateBatchApplyLabel(); return; }
    if (event.target?.id !== "lb-file-input") return;
    const files = [...(event.target.files || [])];
    event.target.value = "";
    if (files.length === 1) routeImportedFile(files[0]);
    else if (files.length > 1) stageBatchFiles(files);
  });
  document.addEventListener("keydown", (event) => {
    if (event.target?.id === "lb-dropzone" && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      document.querySelector("#lb-file-input")?.click();
      return;
    }
    // "Add to" menu: Enter in the new-category input creates it; Escape closes menus.
    if (event.target?.hasAttribute?.("data-new-cat-input") && event.key === "Enter") {
      event.preventDefault();
      event.target.closest(".addto-menu")?.querySelector('[data-action="cat-create"]')?.click();
      return;
    }
    if (event.key === "Escape") closeAddToMenus();
  });
  const overlay = $("#drag-overlay");
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) {
      dragDepth++;
      overlay.hidden = false;
    }
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) overlay.hidden = true;
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    dragDepth = 0;
    overlay.hidden = true;
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    if (files.length === 1) await routeImportedFile(files[0]);
    else await stageBatchFiles(files);
  });

  wireTmdbShareSettings();
  entryForm().addEventListener("submit", saveEntryFromForm);
}

(async () => {
  await bootstrapStorage();
  initState();
  wire();
  renderAll();
  setTab("home");
})();
