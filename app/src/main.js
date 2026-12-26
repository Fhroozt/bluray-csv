import "./styles.css";
import seedData from "./seed.json";
import { addedTimeMs, dedupeKey, emptyEntry, fnv1a, formatPrice, normalizeCurrency, normalizeEntry, parseDateMs, sanitizeCoverUrl } from "./lib/model.js";
import { entriesToCsv, parseCsvText } from "./lib/csv.js";
import { parseXlsxBuffer } from "./lib/xlsx.js";
import { computeLetterboxdStats, matchWatches, parseLetterboxdText, parseLetterboxdZip } from "./lib/letterboxd.js";
import {
  computeStats, discTotal, filterEntries, filterOptions,
  formatRuntime, suggestions,
} from "./lib/stats.js";

const STORAGE = {
  collection: "brc.v1.collection",
  favourites: "brc.v1.favourites",
  showPrices: "brc.v1.showPrices",
  profile: "brc.v1.profile",
  source: "brc.v1.source",
  viewMode: "brc.v1.viewMode",
  currency: "brc.v1.currency",
  letterboxd: "brc.v1.letterboxd",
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
function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full/blocked — the app keeps working in-memory */
  }
}

const state = {
  entries: [],
  favouriteIds: [],
  showPrices: false,
  currency: "SEK",
  profile: { name: "Fhroozt", tagline: "Blu-ray & 4K, lovingly catalogued." },
  source: "seed",
  tab: "home",
  viewMode: "grid",
  lbRecords: [],
  lbMatches: [],
  lbFileName: "",
  lbImportedAt: null,
  lbMessage: "",
};

function initState() {
  const storedEntries = loadJSON(STORAGE.collection);
  if (Array.isArray(storedEntries)) {
    state.entries = storedEntries.map((e) => ({ ...emptyEntry(), ...e }));
    state.favouriteIds = loadJSON(STORAGE.favourites) || [];
    state.source = loadJSON(STORAGE.source) || "saved";
  } else {
    state.entries = seedData.items.map((e) => ({ ...emptyEntry(), ...e }));
    state.favouriteIds = [...seedData.favouriteIds];
    state.source = "seed";
  }
  state.showPrices = loadJSON(STORAGE.showPrices) === true; // default OFF
  state.currency = normalizeCurrency(loadJSON(STORAGE.currency)); // default SEK
  const profile = loadJSON(STORAGE.profile);
  if (profile && typeof profile === "object") state.profile = { ...state.profile, ...profile };
  state.viewMode = loadJSON(STORAGE.viewMode) === "list" ? "list" : "grid";
  const lb = loadJSON(STORAGE.letterboxd);
  if (lb && Array.isArray(lb.records)) {
    state.lbRecords = lb.records;
    state.lbFileName = lb.fileName || "";
    state.lbImportedAt = lb.importedAt || null;
    state.lbMatches = matchWatches(state.lbRecords, state.entries);
  }
  // favourites must point at existing entries
  const ids = new Set(state.entries.map((e) => e.id));
  state.favouriteIds = state.favouriteIds.filter((id) => ids.has(id));
}

function persistCollection() {
  saveJSON(STORAGE.collection, state.entries);
  saveJSON(STORAGE.favourites, state.favouriteIds);
  saveJSON(STORAGE.source, state.source);
  persistLetterboxd();
}

/** Persist raw Letterboxd records + freshly computed matches (collection is only read). */
function persistLetterboxd() {
  if (!state.lbRecords.length) {
    try { localStorage.removeItem(STORAGE.letterboxd); } catch { /* ignore */ }
    state.lbMatches = [];
    return;
  }
  state.lbMatches = matchWatches(state.lbRecords, state.entries);
  saveJSON(STORAGE.letterboxd, {
    records: state.lbRecords,
    matches: state.lbMatches,
    fileName: state.lbFileName,
    importedAt: state.lbImportedAt,
  });
}

function letterboxdStats() {
  const matches = matchWatches(state.lbRecords, state.entries);
  return { matches, stats: computeLetterboxdStats(state.lbRecords, matches, state.entries) };
}

/* ---------------- small helpers ---------------- */

function initialsOf(title) {
  const words = String(title || "?")
    .replace(/\s+4K$/i, "")
    .split(/[^A-Za-z0-9À-ÖØ-öø-ÿ]+/)
    .filter(Boolean);
  const meaningful = words.filter((w) => !/^(the|a|an)$/i.test(w));
  const pick = (meaningful.length ? meaningful : words).slice(0, 2);
  return pick.map((w) => w[0].toUpperCase()).join("") || "?";
}

function huePair(title) {
  const n = parseInt(fnv1a(String(title || "")), 16);
  return { h1: n % 360, h2: (n * 7 + 130) % 360 };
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
  const { h1, h2 } = huePair(e.filmTitle || e.title);
  const cover = sanitizeCoverUrl(e.cover);
  const details = detailLine(e);
  const stars = e.rating ? `<span class="stars" aria-label="Rated ${e.rating} of 5">${starsText(e.rating)}</span> ` : "";
  const genres = (e.genres || [])
    .slice(0, 3)
    .map((g) => `<span class="genre-chip">${esc(g)}</span>`)
    .join("");
  const moreGenres = (e.genres || []).length > 3 ? `<span class="genre-chip">+${e.genres.length - 3}</span>` : "";
  const controls = favControls
    ? `<div class="fav-controls">
         <button type="button" class="icon-btn" data-action="fav-up" data-id="${esc(e.id)}" aria-label="Move ${esc(e.title)} up">↑ Move up</button>
         <button type="button" class="icon-btn" data-action="fav-down" data-id="${esc(e.id)}" aria-label="Move ${esc(e.title)} down">↓ Move down</button>
         <button type="button" class="icon-btn" data-action="edit" data-id="${esc(e.id)}">Edit</button>
       </div>`
    : `<div class="card-actions">
         <button type="button" class="icon-btn" data-action="edit" data-id="${esc(e.id)}">Edit</button>
         <button type="button" class="icon-btn danger" data-action="delete" data-id="${esc(e.id)}">Delete</button>
       </div>`;
  return `<article class="card" data-entry-id="${esc(e.id)}">
    <div class="poster" style="--h1:${h1};--h2:${h2}">
      ${cover ? `<img class="cover" src="${esc(cover)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />` : ""}
      <span class="poster-initials" aria-hidden="true">${esc(initialsOf(e.filmTitle || e.title))}</span>
      <span class="poster-title">${esc(e.filmTitle || e.title)}</span>
      <span class="format-badge">${esc(e.format)}</span>
      <button type="button" class="star-btn" data-action="star" data-id="${esc(e.id)}" aria-pressed="${isFav}" aria-label="${isFav ? "Remove from Home favourites" : "Pin to Home favourites"}: ${esc(e.title)}" title="${isFav ? "Remove from Home favourites" : "Pin to Home favourites"}">${starIcon(isFav)}</button>
    </div>
    <div class="card-body">
      <h3 class="card-title"><button type="button" data-action="edit" data-id="${esc(e.id)}">${esc(e.title)}</button></h3>
      ${metaLine(e) ? `<p class="meta">${esc(metaLine(e))}</p>` : ""}
      ${e.director ? `<p class="submeta">${esc(e.director)}</p>` : ""}
      ${genres || moreGenres ? `<div class="genre-chips">${genres}${moreGenres}</div>` : ""}
      ${stars || details.length ? `<p class="detail-line">${stars}${esc(details.join(" · "))}</p>` : ""}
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
  $("#profile-avatar").textContent = initialsOf(name);
  $("#demo-notice").hidden = state.source !== "seed";
}

function renderHome() {
  const stats = computeStats(state.entries);
  const favs = state.favouriteIds.map((id) => state.entries.find((e) => e.id === id)).filter(Boolean);
  const byFormatCount = Object.fromEntries(stats.byFormat.map((f) => [f.key, f.count]));
  const chips = [
    `<strong>${stats.total}</strong>&nbsp;titles`,
    `<strong>${byFormatCount["4K UHD"] || 0}</strong>&nbsp;on 4K UHD`,
    `<strong>${byFormatCount["Blu-ray"] || 0}</strong>&nbsp;on Blu-ray`,
    `<strong>${stats.byStudio.length}</strong>&nbsp;studios`,
    `<strong>${stats.byCountry.length}</strong>&nbsp;countries`,
    `<strong>${favs.length}</strong>&nbsp;favourites`,
  ];
  if (stats.runtime.covered) chips.push(`<strong>${formatRuntime(stats.runtime.minutes)}</strong>&nbsp;of film (runtime known for ${stats.runtime.covered})`);
  if (stats.filmYearSpan) chips.push(`<strong>${stats.filmYearSpan.min}–${stats.filmYearSpan.max}</strong>&nbsp;film years`);
  else if (stats.releaseYearSpan) chips.push(`<strong>${stats.releaseYearSpan.min}–${stats.releaseYearSpan.max}</strong>&nbsp;disc releases`);
  const topGenre = stats.topGenres[0];
  if (topGenre) chips.push(`Mostly&nbsp;<strong>${esc(topGenre.key)}</strong>`);
  $("#home-chips").innerHTML = chips.map((c) => `<span class="chip"><span class="dot" aria-hidden="true">●</span>${c}</span>`).join("");

  $("#home-favourites").innerHTML = favs.map((e, i) => cardHTML(e, { favControls: true, index: i })).join("");
  $("#home-fav-empty").hidden = favs.length > 0;

  // Compact Letterboxd panel (full section lives in Stats).
  const lbHome = $("#home-letterboxd");
  if (state.lbRecords.length) {
    const { stats: lb } = letterboxdStats();
    const topGap = lb.gaps[0];
    lbHome.innerHTML = `<div class="notice" style="margin-top:18px">
      <p><strong>Letterboxd:</strong> ${lb.totalWatches} watches logged · ${lb.uniqueOwnedWatched} owned title(s) watched (${lb.pctCollectionWatched}% of your collection)${lb.lastWatchedOwned ? ` · Last watched owned: <strong>${esc(lb.lastWatchedOwned.title)}</strong> (${esc(lb.lastWatchedOwned.date || "")})` : ""}${topGap ? ` · Watched often but not owned: <strong>${esc(topGap.title)}</strong> (${topGap.watches}×)` : ""}</p>
      <button type="button" class="btn btn-ghost btn-sm" data-action="goto-stats">Letterboxd stats</button>
    </div>`;
  } else {
    lbHome.innerHTML = "";
  }

  const s = suggestions(state.entries, state.favouriteIds);
  const groups = [];
  const group = (title, hint, items) => {
    if (!items.length) return;
    groups.push(`<div class="suggest-group"><h3>${esc(title)}</h3><p class="hint">${esc(hint)}</p><div class="card-grid">${items.map((e) => cardHTML(e)).join("")}</div></div>`);
  };
  // Box sets first (prominent suggestions group, distinct from Favourites).
  if (s.boxSets.length) {
    const studios = [...new Set(s.boxSets.map((e) => e.studio).filter(Boolean))].slice(0, 3);
    const years = s.boxSets.map((e) => e.year ?? e.releaseYear).filter(Boolean);
    const yearPart = years.length ? ` Disc/film years ${Math.min(...years)}–${Math.max(...years)}.` : "";
    group(
      "Box sets",
      `Biggest sets by disc count, then title.${studios.length ? ` Studios in this selection: ${studios.join(", ")}.` : ""}${yearPart} Suggestions only — star one to pin it to your Favourites.`,
      s.boxSets,
    );
  } else if (state.entries.length) {
    groups.push(`<div class="suggest-group"><h3>Box sets</h3><p class="hint">Biggest sets by disc count, then title.</p><p class="empty-note">No box sets or multi-disc sets detected in this collection yet (needs a Collection/Trilogy/Box set-style title or 3+ discs). Suggestions never fill your Favourites automatically.</p></div>`);
  }
  group("Highest rated by you", "From your Rating column — star one to pin it to Home.", s.byRating);
  group("Oldest films you own", "Film year, where known. Star to pin.", s.oldest);
  group("Longest films", "Runtime where known — make an evening of it.", s.longest);
  const addedCovered = state.entries.filter((e) => addedTimeMs(e) != null).length;
  group(
    "Last added to your collection",
    `When each disc joined your collection — from Date added in your import, or the day you imported/added it here. Not disc release dates. Coverage: ${addedCovered} of ${state.entries.length} titles have an added date.`,
    s.lastAdded,
  );
  group("Newest disc releases", "Latest disc Release dates — a different thing from Last added above.", s.recentReleases);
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

function currentFilters() {
  return {
    query: $("#filter-query").value,
    format: $("#filter-format").value,
    genre: $("#filter-genre").value,
    decade: $("#filter-decade").value,
    studio: $("#filter-studio").value,
    country: $("#filter-country").value,
    favouritesOnly: $("#filter-favs").checked,
    favouriteIds: state.favouriteIds,
    sort: $("#sort-select").value,
  };
}

function renderLibrary() {
  rebuildFilterOptions();
  const grid = $("#library-grid");
  grid.classList.toggle("list", state.viewMode === "list");
  $("#view-grid-btn").setAttribute("aria-pressed", String(state.viewMode === "grid"));
  $("#view-list-btn").setAttribute("aria-pressed", String(state.viewMode === "list"));
  const filtered = filterEntries(state.entries, currentFilters());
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

function barChartHTML(title, hint, rows, { limit = 12 } = {}) {
  const shown = rows.slice(0, limit);
  if (!shown.length) {
    return `<section class="chart-panel"><h3>${esc(title)}</h3><p class="hint">${esc(hint)}</p><p class="empty-note">No data for this breakdown yet.</p></section>`;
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
  return `<section class="chart-panel"><h3>${esc(title)}</h3><p class="hint">${esc(hint)}</p>${bars}</section>`;
}

let pendingLb = null;

function letterboxdSectionHTML() {
  const { stats: lb } = letterboxdStats();
  const importControls = `
    <div class="dropzone" id="lb-dropzone" tabindex="0" role="button" data-action="lb-browse" aria-label="Choose a Letterboxd diary CSV or export zip to import">
      <strong>Import Letterboxd diary</strong>
      <span>Drop diary.csv / ratings.csv or the Letterboxd export .zip here, or click to browse</span>
    </div>
    <input type="file" id="lb-file-input" accept=".csv,.zip,text/csv,application/zip" hidden />
    <p class="hint">Parsed and matched entirely in this browser — nothing is uploaded. Matching uses normalized title + film year (TMDB id, then Letterboxd slug, as fallbacks) and never changes your collection titles.</p>
    ${pendingLb ? `
    <div id="lb-preview" style="margin-top:14px;background:var(--bg2);border:1px solid var(--line);border-radius:12px;padding:14px 16px">
      <strong>Parsed “${esc(pendingLb.fileName)}”</strong> — ${pendingLb.records.length} watch row(s)${pendingLb.skipped ? `, ${pendingLb.skipped} skipped without a title` : ""}${pendingLb.zipEntry ? ` (from ${esc(pendingLb.zipEntry)} inside the zip)` : ""}.
      <ul style="margin:8px 0;color:var(--muted);font-size:0.9rem">
        <li>Date span: ${esc(pendingLb.span || "no parseable dates")}</li>
        <li>Matched to your collection: ${pendingLb.matched} · Not in collection: ${pendingLb.unmatched}</li>
        ${pendingLb.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}
      </ul>
      <p class="hint">Saving replaces any previously imported watch log.</p>
      <div class="card-actions" style="margin-top:0;padding-top:0">
        <button type="button" class="btn btn-sm" data-action="confirm-lb">Save watch log (${pendingLb.records.length} rows)</button>
        <button type="button" class="btn btn-ghost btn-sm" data-action="cancel-lb">Cancel</button>
      </div>
    </div>` : ""}
    ${state.lbMessage ? `<p class="import-result" role="status" aria-live="polite">${esc(state.lbMessage)}</p>` : ""}`;
  if (!lb.hasData) {
    return `<section class="chart-panel" style="margin-top:16px"><h3>Letterboxd</h3>
      <p class="empty-note">No Letterboxd diary imported yet — watch behaviour vs your collection will appear here once you import diary.csv, ratings.csv, or the Letterboxd export .zip. No numbers are invented before then.</p>
      ${importControls}</section>`;
  }
  const mostWatched = lb.mostWatchedOwned.length
    ? lb.mostWatchedOwned.map((m) => `<div class="bar-row" style="grid-template-columns:1fr auto"><span class="bar-label" title="${esc(m.title)}">${esc(m.title)}${m.year ? ` (${m.year})` : ""}</span><span class="bar-value">${m.watches} watch${m.watches === 1 ? "" : "es"}${m.rewatches ? ` · ${m.rewatches} rewatch${m.rewatches === 1 ? "" : "es"}` : ""}${m.lastWatched ? ` · last ${esc(m.lastWatched)}` : ""}</span></div>`).join("")
    : `<p class="empty-note">None of the logged watches matched a title in your collection yet.</p>`;
  const gaps = lb.gaps.length
    ? lb.gaps.slice(0, 10).map((g) => `<div class="lb-row"><span class="lb-row-title">${esc(g.title)}${g.year ? ` <span class="submeta">(${g.year})</span>` : ""}</span><span class="submeta">${g.watches}× watched${g.rewatches ? ` · ${g.rewatches} rewatch` : ""}${g.lastWatched ? ` · last ${esc(g.lastWatched)}` : ""}${g.avgRating != null ? ` · avg ★${g.avgRating}` : ""}</span></div>`).join("")
    : `<p class="empty-note">Every logged watch matched your collection — no gaps.</p>`;
  return `<section class="chart-panel" style="margin-top:16px"><h3>Letterboxd</h3>
    <p class="hint">From “${esc(state.lbFileName || "diary import")}”${state.lbImportedAt ? ` · imported ${esc(String(state.lbImportedAt).slice(0, 10))}` : ""}. Matched locally by title + film year (TMDB id / Letterboxd slug fallbacks); collection titles are never overwritten. Nothing was uploaded.</p>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-value">${lb.totalWatches}</div><div class="kpi-label">Watches logged</div><div class="kpi-sub">${lb.dateSpan ? `${lb.dateSpan.min} – ${lb.dateSpan.max}` : "no parseable dates"}</div></div>
      <div class="kpi"><div class="kpi-value">${lb.ownedWatches}</div><div class="kpi-label">Watches of owned titles</div><div class="kpi-sub">${lb.uniqueOwnedWatched} unique owned title(s) matched</div></div>
      <div class="kpi"><div class="kpi-value">${lb.pctCollectionWatched}%</div><div class="kpi-label">Of your collection watched</div><div class="kpi-sub">${lb.uniqueOwnedWatched} of ${lb.collectionTotal} titles</div></div>
      <div class="kpi"><div class="kpi-value">${lb.avgRating != null ? `★${lb.avgRating}` : "—"}</div><div class="kpi-label">Average Letterboxd rating given</div><div class="kpi-sub">${lb.ratedCount} rated watch(es)</div></div>
      <div class="kpi"><div class="kpi-value" style="font-size:1.05rem;padding-top:6px">${lb.lastWatchedOwned ? esc(lb.lastWatchedOwned.title) : "—"}</div><div class="kpi-label">Last watched owned title</div><div class="kpi-sub">${lb.lastWatchedOwned ? esc(lb.lastWatchedOwned.date || "") : "none matched yet"}</div></div>
    </div>
    <h3 style="margin-top:18px">Most-watched owned titles</h3>
    ${mostWatched}
    <h3 style="margin-top:18px">Watched often but not in your collection (gap / wishlist)</h3>
    ${gaps}
    <div class="card-actions"><button type="button" class="btn btn-danger-ghost btn-sm" data-action="clear-letterboxd">Clear Letterboxd data</button></div>
    ${importControls}
  </section>`;
}

function renderStats() {
  const root = $("#stats-root");
  const stats = computeStats(state.entries, { showPrices: state.showPrices });
  if (!state.entries.length) {
    root.innerHTML = `<h2>Stats</h2><p class="empty-note">No titles yet. Import a collection or add titles in Library and your stats will appear here.</p>${letterboxdSectionHTML()}`;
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
    : `<section class="chart-panel"><h3>Purchase prices</h3><p class="hint">Hidden. Prices never appear here while “Show prices” is off — open Settings (gear in the header) and turn it on there if you want to see totals. When shown they are plain sums with currencies disregarded, no conversion.</p></section>`;

  root.innerHTML = `
    <h2>Stats</h2>
    <p class="hint">Computed live from all ${stats.total} titles in your collection.</p>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-value">${stats.total}</div><div class="kpi-label">Titles</div><div class="kpi-sub">${stats.totalDiscs} discs total (${stats.totalBluRay} Blu-ray · ${stats.totalDvd} DVD)</div></div>
      <div class="kpi"><div class="kpi-value">${esc(spanLabel)}</div><div class="kpi-label">Year span</div><div class="kpi-sub">${esc(spanSub)}</div></div>
      <div class="kpi"><div class="kpi-value">${formatRuntime(stats.runtime.minutes)}</div><div class="kpi-label">Total runtime</div><div class="kpi-sub">${stats.runtime.minutes.toLocaleString("en")} minutes · ${stats.runtime.covered} of ${stats.total} titles</div></div>
      <div class="kpi"><div class="kpi-value">${stats.byStudio.length}</div><div class="kpi-label">Studios / publishers</div><div class="kpi-sub">Top: ${esc(stats.topStudios[0]?.key || "—")}</div></div>
      <div class="kpi"><div class="kpi-value">${stats.byCountry.length}</div><div class="kpi-label">Countries / regions</div><div class="kpi-sub">Top: ${esc(stats.topGenres[0] ? stats.byCountry[0]?.key || "—" : "—")}</div></div>
      <div class="kpi"><div class="kpi-value">${stats.byGenre[0] ? esc(stats.byGenre[0].key) : "—"}</div><div class="kpi-label">Top genre</div><div class="kpi-sub">${stats.byGenre[0] ? `${stats.byGenre[0].count} titles carry it` : "no genre data yet"}</div></div>
    </div>
    ${coverageNotes.length ? `<p class="hint">${coverageNotes.map(esc).join(" ")}</p>` : ""}
    <div class="chart-grid">
      ${barChartHTML("By format", "Editions in the collection.", stats.byFormat)}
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
  for (const name of ["home", "library", "stats"]) {
    $(`#view-${name}`).hidden = name !== tab;
    $(`#tab-${name}`).setAttribute("aria-selected", String(name === tab));
  }
  if (tab === "stats") renderStats();
  if (tab === "home") renderHome();
  if (tab === "library") renderLibrary();
}

function renderAll() {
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
    price: state.showPrices ? get("price") : "",
    casing: get("casing"),
    slipcover: form.elements.namedItem("slipcover").checked ? "1" : "0",
    blurayDiscs: get("blurayDiscs"),
    dvdDiscs: get("dvdDiscs"),
    digitalCopy: get("digitalCopy"),
    dateAdded: get("dateAdded"),
    watched: form.elements.namedItem("watched").checked ? "1" : "0",
    comment: get("comment"),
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
    // Manual add: stamped now unless the owner typed a Date added.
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
  const wantFav = form.elements.namedItem("favourite").checked;
  if (wantFav && !state.favouriteIds.includes(entry.id)) state.favouriteIds = [...state.favouriteIds, entry.id];
  if (!wantFav) state.favouriteIds = state.favouriteIds.filter((f) => f !== entry.id);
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
  persistCollection();
  renderAll();
}

/* ---------------- import ---------------- */

let pendingImport = null;

async function parseImportFile(file) {
  const name = file.name || "import";
  if (/\.xlsx?$/i.test(name) || /spreadsheet|excel/i.test(file.type)) {
    return { result: parseXlsxBuffer(await file.arrayBuffer(), { source: "import" }), fileName: name };
  }
  if (/\.csv$|\.tsv$|\.txt$/i.test(name) || /csv|text\/plain/i.test(file.type)) {
    return { result: parseCsvText(await file.text(), { source: "import" }), fileName: name };
  }
  throw new Error(`“${name}” is neither a .csv nor an .xlsx file. Export your collection from blu-ray.com as CSV, or save your spreadsheet as .xlsx, then try again.`);
}

function dedupeWithin(items) {
  const seen = new Set();
  const out = [];
  let dupes = 0;
  for (const e of items) {
    const key = dedupeKey(e);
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
  const existingKeys = new Set(state.entries.map(dedupeKey));
  const newInAdd = items.filter((e) => !existingKeys.has(dedupeKey(e))).length;
  panel.hidden = false;
  panel.innerHTML = `
    <strong>Parsed “${esc(fileName)}”</strong> — ${items.length} title(s) read${dupes ? `, ${dupes} duplicate row(s) inside the file` : ""}${result.skipped ? `, ${result.skipped} row(s) skipped without a title` : ""}.
    ${result.unknownColumns.length ? `<p class="hint">Unrecognized columns were ignored: ${esc(result.unknownColumns.join(", "))}.</p>` : ""}
    ${result.warnings.length ? `<ul>${result.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
    <div class="import-mode" role="radiogroup" aria-label="Import mode">
      <label class="check"><input type="radio" name="import-mode" value="replace" checked /> Replace my collection with this file</label>
      <label class="check"><input type="radio" name="import-mode" value="add" /> Add to my collection (${newInAdd} new, ${items.length - newInAdd} already present)</label>
    </div>
    <div class="card-actions" style="margin-top:0;padding-top:0">
      <button type="button" class="btn btn-sm" data-action="confirm-import">Import ${items.length} titles</button>
      <button type="button" class="btn btn-ghost btn-sm" data-action="cancel-import">Cancel</button>
    </div>`;
}

function confirmImport() {
  if (!pendingImport) return;
  const { fileName, result } = pendingImport;
  const mode = document.querySelector('input[name="import-mode"]:checked')?.value || "replace";
  const { items, dupes } = dedupeWithin(result.entries);
  // Added-to-collection rule for imports:
  //  1. A parseable Date added in the file is authoritative for that title.
  //  2. Otherwise a title already in the collection (same EAN/UPC/ASIN or
  //     title+studio+release key) keeps its original addedAt — re-importing
  //     or replacing never falsely bumps unchanged titles to "just added".
  //  3. Genuinely new titles without a Date added get the import moment.
  // In Add mode duplicates are skipped below, so they are never bumped either.
  const existingByKey = new Map(state.entries.map((e) => [dedupeKey(e), e]));
  const nowISO = new Date().toISOString();
  const stampAddedAt = (item) => {
    const fromFile = parseDateMs(item.dateAdded);
    if (fromFile != null) {
      item.addedAt = new Date(fromFile).toISOString();
    } else {
      const prev = existingByKey.get(dedupeKey(item));
      const prevMs = prev ? addedTimeMs(prev) : null;
      item.addedAt = prev?.addedAt || (prevMs != null ? new Date(prevMs).toISOString() : nowISO);
    }
    return item;
  };
  let added = 0;
  let skippedDupes = 0;
  if (mode === "replace") {
    state.entries = items.map(stampAddedAt);
    const ids = new Set(items.map((e) => e.id));
    state.favouriteIds = state.favouriteIds.filter((id) => ids.has(id));
    added = items.length;
  } else {
    const existingKeys = new Set(state.entries.map(dedupeKey));
    const fresh = items.filter((e) => {
      if (existingKeys.has(dedupeKey(e))) {
        skippedDupes++;
        return false;
      }
      return true;
    });
    state.entries = [...state.entries, ...fresh.map(stampAddedAt)];
    added = fresh.length;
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
  $("#import-result").textContent = `Imported ${added} title(s) from “${fileName}” (${mode === "replace" ? "replaced the previous collection" : `added to your collection`})${dupes ? ` · ${dupes} duplicate(s) in file skipped` : ""}${skippedDupes ? ` · ${skippedDupes} already-present title(s) skipped` : ""}${result.skipped ? ` · ${result.skipped} row(s) without a title skipped` : ""}. ${priceNote}`;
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
  if (/\.csv$/i.test(name) || /csv|text\/plain/i.test(file.type)) return parseLetterboxdText(await file.text());
  throw new Error(`“${name}” is not a Letterboxd diary.csv/ratings.csv or export .zip. Download your data from Letterboxd (Settings → Import/Export) and try again.`);
}

async function handleLetterboxdFile(file) {
  try {
    const parsed = await parseLetterboxdFile(file);
    const matches = matchWatches(parsed.records, state.entries);
    const stats = computeLetterboxdStats(parsed.records, matches, state.entries);
    pendingLb = {
      fileName: file.name || "letterboxd",
      records: parsed.records,
      skipped: parsed.skipped,
      warnings: parsed.warnings,
      zipEntry: parsed.zipEntry || null,
      matched: stats.ownedWatches,
      unmatched: stats.unmatchedWatches,
      span: stats.dateSpan ? `${stats.dateSpan.min} – ${stats.dateSpan.max}` : null,
    };
    state.lbMessage = "";
  } catch (err) {
    pendingLb = null;
    state.lbMessage = `Letterboxd import failed: ${err?.message || err}`;
  }
  setTab("stats");
  renderStats();
}

function confirmLetterboxdImport() {
  if (!pendingLb) return;
  state.lbRecords = pendingLb.records;
  state.lbFileName = pendingLb.fileName;
  state.lbImportedAt = new Date().toISOString();
  state.lbMessage = `Saved ${pendingLb.records.length} watch row(s) from “${pendingLb.fileName}” — ${pendingLb.matched} matched your collection, ${pendingLb.unmatched} not owned. Parsed and stored only in this browser.`;
  pendingLb = null;
  persistLetterboxd();
  renderAll();
  setTab("stats");
}

function clearLetterboxd() {
  if (!confirm("Clear the imported Letterboxd watch log from this browser? Your collection is not affected.")) return;
  state.lbRecords = [];
  state.lbMatches = [];
  state.lbFileName = "";
  state.lbImportedAt = null;
  pendingLb = null;
  state.lbMessage = "Letterboxd data cleared.";
  persistLetterboxd();
  renderAll();
  setTab("stats");
}

async function looksLikeLetterboxd(file) {
  const name = (file.name || "").toLowerCase();
  if (name.endsWith(".zip")) return true;
  if (/(letterboxd|diary|ratings|watched)/.test(name) && name.endsWith(".csv")) return true;
  if (name.endsWith(".csv")) {
    try {
      const head = (await file.text()).slice(0, 2000).toLowerCase();
      return head.includes("letterboxd uri") || head.includes("letterboxd.com/film") || (head.includes(",rewatch,") || head.startsWith("rewatch")) || /^date,name,year/.test(head.trim());
    } catch {
      return false;
    }
  }
  return false;
}

async function routeImportedFile(file) {
  if (await looksLikeLetterboxd(file)) {
    setTab("stats");
    await handleLetterboxdFile(file);
  } else {
    setTab("library");
    await handleImportFile(file);
    $("#import-panel").scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

/* ---------------- export ---------------- */

function exportCsv() {
  const includePrices = $("#export-with-prices").checked === true; // explicit per-export opt-in
  const csv = entriesToCsv(state.entries, { includePrices });
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = includePrices ? "bluray-collection-with-prices.csv" : "bluray-collection.csv";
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

function wire() {
  document.querySelectorAll("[data-tab]").forEach((btn) => btn.addEventListener("click", () => setTab(btn.dataset.tab)));

  $("#show-prices").addEventListener("change", (event) => {
    state.showPrices = event.target.checked === true;
    saveJSON(STORAGE.showPrices, state.showPrices);
    renderAll();
  });

  // Settings: currency display (never converts amounts; see formatPrice).
  $("#settings-btn").addEventListener("click", () => {
    const panel = $("#settings-panel");
    panel.hidden = !panel.hidden;
    $("#settings-btn").setAttribute("aria-expanded", String(!panel.hidden));
  });
  $("#currency-select").addEventListener("change", (event) => {
    state.currency = normalizeCurrency(event.target.value);
    saveJSON(STORAGE.currency, state.currency);
    renderAll();
  });

  // profile
  document.querySelector('[data-action="edit-profile"]').addEventListener("click", () => {
    const form = $("#profile-form");
    form.hidden = !form.hidden;
    if (!form.hidden) {
      form.elements.namedItem("name").value = state.profile.name;
      form.elements.namedItem("tagline").value = state.profile.tagline;
      form.elements.namedItem("name").focus();
    }
  });
  $("#profile-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target;
    state.profile = {
      name: String(form.elements.namedItem("name").value || "").trim() || "My collection",
      tagline: String(form.elements.namedItem("tagline").value || "").trim(),
    };
    saveJSON(STORAGE.profile, state.profile);
    form.hidden = true;
    renderProfile();
  });

  // library controls (re-render grid only, preserving focus)
  for (const sel of ["#filter-query", "#filter-format", "#filter-genre", "#filter-decade", "#filter-studio", "#filter-country", "#filter-favs", "#sort-select"]) {
    $(sel).addEventListener("input", renderLibrary);
    $(sel).addEventListener("change", renderLibrary);
  }

  // global click delegation
  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.id;
    switch (action) {
      case "star": toggleFavourite(id); break;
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
      case "goto-import":
        setTab("library");
        $("#import-panel").scrollIntoView({ behavior: "smooth", block: "start" });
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
      case "cancel-lb":
        pendingLb = null;
        state.lbMessage = "Letterboxd import cancelled — nothing was changed.";
        renderStats();
        break;
      case "clear-letterboxd": clearLetterboxd(); break;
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
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (file) routeImportedFile(file);
  });
  // Letterboxd file input is rendered dynamically inside Stats — delegate.
  document.addEventListener("change", (event) => {
    if (event.target?.id !== "lb-file-input") return;
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) handleLetterboxdFile(file);
  });
  document.addEventListener("keydown", (event) => {
    if (event.target?.id === "lb-dropzone" && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      document.querySelector("#lb-file-input")?.click();
    }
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
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    await routeImportedFile(file);
  });

  entryForm().addEventListener("submit", saveEntryFromForm);
}

initState();
wire();
renderAll();
setTab("home");
