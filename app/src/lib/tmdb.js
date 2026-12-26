// Runtime TMDB enrichment: the owner's own TMDB credential (v4 Read Access
// Token or v3 API Key — both accepted, auto-detected), stored only in this
// browser (localStorage brc.v1.tmdbToken) and sent only to
// api.themoviedb.org. Everything here is DOM-free with injectable fetch/sleep
// so matching, pacing, backoff and caching are unit-tested with mocked fetch.
//
// Matching (multi-signal scored, decision tiers; lowest tier is an honest
// "guessed by title" fallback, flagged in the UI — never a silent guess):
//  - Strong IDs first: an existing/manual tmdbId is fetched by id; an IMDb
//    id (tt…) goes through TMDB /find and bypasses search entirely.
//    (UPC/EAN intentionally do NOT participate: TMDB has no mapping for
//    them — they are local dedupe identifiers only.)
//  - Otherwise candidates from movie search (year-filtered first when the
//    FILM year is known — the disc release date is never used as film year)
//    are scored on title similarity, film-year distance, runtime, director
//    and genre overlap (details fetched for the top 3, credits for the
//    top 2, to limit requests; vote_count/popularity only break ties).
//    A strong year conflict (>5y) vetoes a candidate outright (remakes).
//    Score ≥60 with a clear margin auto-matches ("high"); 40–59 (or a tied
//    top score) becomes a cached SUGGESTION for one-click confirm/reject;
//    below that, when search returned candidates at all, the most popular
//    candidate is applied as a GUESSED match (matchSource
//    "guessed-title-only", red "Guessed by Title" banner; zero candidates
//    stays honestly unmatched). Box sets are scored the same way against TMDB
//    collections first. Every outcome — including negatives, suggestions
//    and user rejections — is cached, so re-runs never refetch decided
//    titles; clearing the cache is the only thing that forces a refetch.
//
// Enrichment only FILLS missing fields (cover, genres, runtime, director,
// rating, year). Title, studio, prices, personal notes, Comment and dates
// are never overwritten. Provenance is recorded as provenance="tmdb" with
// matchSource/matchConfidence on the entry.

import { sanitizeCoverUrl, stripFormatSuffix } from "./model.js";

export const TMDB_API_BASE = "https://api.themoviedb.org/3";
export const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p/w500";
/** Minimum spacing between HTTP calls: ~3.8/s worst case, well under TMDB's ~40 req/10s. */
export const PACING_MS = 260;
/** Per-request timeout so a hung connection reports as a timeout, not a spinner. */
export const REQUEST_TIMEOUT_MS = 15000;
const MAX_RETRIES = 3;

// Mirrors SET_TITLE_RE in stats.js / build_seed.py (keep in sync).
const SET_TITLE_RE =
  /\b(collections?|trilog(?:y|ies)|antholog(?:y|ies)|films?\s+by|\d+\s*-\s*films?|chapters|sagas?|box\s*sets?|boxsets?|complete\s+\d+|ultimate\s+collection)\b/i;

export function isSetTitle(title) {
  return SET_TITLE_RE.test(String(title || ""));
}

export function discTotalLocal(entry) {
  const d = entry?.discs || {};
  return (d.bluray || 0) + (d.dvd || 0);
}

export function looksLikeSet(entry) {
  return isSetTitle(entry?.title || "") || discTotalLocal(entry) >= 3;
}

/** Same normalization family as build_seed.py / Letterboxd matching. */
export function normalizeTmdbTitle(title) {
  let t = stripFormatSuffix(String(title ?? ""));
  t = t.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  t = t.replace(/[\u2018\u2019`']/g, "");
  t = t.replace(/&/g, " and ");
  t = t.replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
  for (const article of ["the ", "a ", "an "]) {
    if (t.startsWith(article)) t = t.slice(article.length);
  }
  return t;
}

/** Strip trailing edition/format words (mirrors Python strip_edition in
 *  src/br2lb/titles.py) so "Film Collector's Edition 4K" compares equal to
 *  TMDB's "Film". Applied repeatedly for stacked suffixes. */
const EDITION_SUFFIX_RE = /\s*(?:[-–—:]\s*|\s+)(?:collectors?(?:'s)?\s+edition|limited\s+edition|special\s+edition|deluxe\s+edition|ultimate\s+edition|steelbook|digibook|digipak|blu-?ray|uhd)\s*$/i;
export function stripEditionSuffixes(title) {
  let t = String(title ?? "").trim();
  for (;;) {
    const n = t.replace(EDITION_SUFFIX_RE, "").trim().replace(/[-–—:]+$/, "").trim();
    if (n === t) return t;
    t = n;
  }
}

/* ---- Title translation / equivalence ---------------------------------
 * Collection titles never change; this layer only widens MATCHING. Two
 * titles are translation-equivalent when their pre-colon mains normalize
 * equal and any subtitles are absent or generic ("The Movie" / "The
 * Film") on both sides. Meaningful subtitles — chapters, parts, numbered
 * sequels — are never stripped: "Dune: Chapter One" ≠ "Dune: Chapter Two"
 * here, and a bare main title does not equivalence-match a chaptered one. */
export function splitTitleSubtitle(title) {
  const raw = stripEditionSuffixes(stripFormatSuffix(String(title ?? ""))).trim();
  const idx = raw.indexOf(":");
  if (idx < 0) return { main: raw, subtitle: "" };
  return { main: raw.slice(0, idx).trim(), subtitle: raw.slice(idx + 1).trim() };
}

export function isGenericSubtitle(subtitle) {
  const n = normalizeTmdbTitle(subtitle || "");
  return n === "movie" || n === "film";
}

export function titlesEquivalentByTranslation(a, b) {
  const qa = splitTitleSubtitle(a);
  const cb = splitTitleSubtitle(b);
  if (!qa.main || !cb.main) return false;
  if (normalizeTmdbTitle(qa.main) !== normalizeTmdbTitle(cb.main)) return false;
  const sub = (s) => (s && !isGenericSubtitle(s) ? normalizeTmdbTitle(s) : "");
  return sub(qa.subtitle) === sub(cb.subtitle);
}

/** Extra search queries to retry (once each, miss-only) when the plain
 *  title search found nothing scoreable: subtitle expansions for bare
 *  titles ("F1" → "F1: The Movie" / "F1: The Film") and the pre-colon
 *  short form for subtitle-carrying titles ("F1: The Movie" → "F1"). */
export function titleSearchVariants(title) {
  const base = stripEditionSuffixes(stripFormatSuffix(String(title ?? ""))).trim();
  if (!base) return [];
  const { main, subtitle } = splitTitleSubtitle(base);
  const out = [];
  const push = (v) => {
    const t = String(v || "").trim();
    if (!t || t.toLowerCase() === base.toLowerCase()) return;
    if (out.some((x) => x.toLowerCase() === t.toLowerCase())) return;
    out.push(t);
  };
  if (!subtitle) {
    push(`${base}: The Movie`);
    push(`${base}: The Film`);
  } else {
    push(main);
  }
  return out.slice(0, 2);
}

/* ---- Learned title aliases -------------------------------------------
 * Every USER-confirmed match (suggestion confirm, manual TMDB ID save,
 * review-queue accept) teaches normalized title → tmdbId. Future titles
 * with the same normalized key — including the subtitle-equivalence key
 * (F1 ≡ F1: The Movie) — auto-apply from cache with no search requests.
 * A learned subtitle-addition pattern also prioritizes expanded-variant
 * searches for other short titles, but those still need corroborating
 * signals in scoring — patterns never blind-accept across films. */
export function titleAliasKeys(title) {
  const clean = stripEditionSuffixes(stripFormatSuffix(String(title ?? "")));
  const full = normalizeTmdbTitle(clean);
  const { main, subtitle } = splitTitleSubtitle(clean);
  const mainKey = normalizeTmdbTitle(main);
  const equiv = mainKey
    ? subtitle && !isGenericSubtitle(subtitle)
      ? `${mainKey}:${normalizeTmdbTitle(subtitle)}`
      : mainKey
    : "";
  return [...new Set([full, equiv].filter(Boolean))];
}

export function learnTitleAlias(cache, entry, tmdbId, candidateTitle = "") {
  if (!cache || tmdbId == null) return cache;
  if (!cache.aliases || typeof cache.aliases !== "object") cache.aliases = {};
  const title = entry?.title || entry?.filmTitle || "";
  for (const k of titleAliasKeys(title)) {
    cache.aliases[k] = { tmdbId: Number(tmdbId), fromTitle: title, candidateTitle: candidateTitle || "", at: new Date().toISOString() };
  }
  if (
    candidateTitle &&
    titlesEquivalentByTranslation(title, candidateTitle) &&
    normalizeTmdbTitle(stripEditionSuffixes(title)) !== normalizeTmdbTitle(stripEditionSuffixes(candidateTitle))
  ) {
    cache.patterns = { ...(cache.patterns || {}), subtitleAddition: true };
  }
  return cache;
}

export function lookupTitleAlias(cache, entry) {
  const aliases = cache?.aliases || {};
  const keys = titleAliasKeys(entry?.title || entry?.filmTitle || "");
  for (const k of keys) {
    if (aliases[k]?.tmdbId != null) return { ...aliases[k], matchedKey: k, fullKey: keys[0] || "" };
  }
  return null;
}

export function movieSearchKey(entry) {
  return `movie:${normalizeTmdbTitle(entry.title)}|${entry.year ?? ""}`;
}

export function collectionSearchKey(entry) {
  return `coll:${normalizeTmdbTitle(entry.title)}`;
}

export function tmdbImageUrl(posterPath) {
  const p = String(posterPath ?? "").trim();
  if (!p) return "";
  if (/^https?:\/\//i.test(p)) return sanitizeCoverUrl(p);
  return TMDB_IMAGE_BASE + (p.startsWith("/") ? p : "/" + p);
}

export function emptyTmdbCache() {
  return { byId: {}, bySearch: {}, byCollection: {}, byImdb: {}, aliases: {}, patterns: {} };
}

export function normalizeTmdbCache(raw) {
  const c = emptyTmdbCache();
  if (!raw || typeof raw !== "object") return c;
  for (const k of ["byId", "bySearch", "byCollection", "byImdb", "aliases", "patterns"]) {
    if (raw[k] && typeof raw[k] === "object" && !Array.isArray(raw[k])) c[k] = raw[k];
  }
  return c;
}

export class TmdbAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "TmdbAuthError";
  }
}

export class TmdbHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "TmdbHttpError";
    this.status = status;
  }
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * TMDB has two credential formats on the Settings → API page, and confusing
 * them is the classic "token isn't working" cause. Both are accepted and
 * auto-detected by shape:
 *  - v3 API Key: 32 hex characters, sent as ?api_key=…
 *  - v4 Read Access Token: long JWT starting "eyJ…", sent as Bearer.
 * Paste whitespace/newlines are stripped before anything else.
 */
export function normalizeTmdbToken(token) {
  return String(token ?? "").replace(/\s+/g, "");
}

export function detectTokenFormat(token) {
  const t = normalizeTmdbToken(token);
  if (!t) return "empty";
  return /^[a-f0-9]{32}$/i.test(t) ? "v3-api-key" : "v4-read-token";
}

export function createTmdbClient({ token, fetchFn, sleepFn, baseUrl = TMDB_API_BASE, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const doFetch = fetchFn || ((...a) => globalThis.fetch(...a));
  const sleep = sleepFn || defaultSleep;
  const cleanToken = normalizeTmdbToken(token);
  const format = detectTokenFormat(cleanToken);
  let lastCallAt = 0;

  async function pace() {
    const wait = PACING_MS - (Date.now() - lastCallAt);
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
  }

  async function request(path, { retry = 0 } = {}) {
    await pace();
    const url = baseUrl + path + (format === "v3-api-key" ? `${path.includes("?") ? "&" : "?"}api_key=${encodeURIComponent(cleanToken)}` : "");
    let res;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      res = await doFetch(url, {
        headers: format === "v3-api-key"
          ? { Accept: "application/json" }
          : { Authorization: `Bearer ${cleanToken}`, Accept: "application/json" },
        signal: controller?.signal,
      });
    } catch (e) {
      if (timer) clearTimeout(timer);
      if (e?.name === "AbortError") {
        throw new TmdbHttpError(0, `TMDB did not answer within ${Math.round(timeoutMs / 1000)}s (timeout). Check your connection and try again.`);
      }
      const detail = e?.message || "network error";
      throw new TmdbHttpError(0, `Could not reach TMDB (${detail}) — network/CORS problem: ${/fetch/i.test(detail) ? "the request could not be completed (offline, or blocked before it reached TMDB)" : detail}.`);
    }
    if (timer) clearTimeout(timer);
    if (res.status === 429 && retry < MAX_RETRIES) {
      const ra = Number(res.headers?.get?.("Retry-After"));
      const delay = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1000 * 2 ** retry;
      await sleep(delay);
      return request(path, { retry: retry + 1 });
    }
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    const tmdbSaid = body?.status_message ? ` TMDB said: ${body.status_message}` : "";
    if (res.status === 401) {
      throw new TmdbAuthError((format === "v3-api-key"
        ? "TMDB rejected that API key (401 — credential not accepted). Copy the 32-character API Key (v3) or the Read Access Token (v4, starts with eyJ…) from themoviedb.org → Settings → API."
        : "TMDB rejected that token (401 — credential not accepted). Copy the Read Access Token (v4, the long value starting eyJ…) from themoviedb.org → Settings → API — or paste the 32-character API Key (v3) instead; both formats work.") + tmdbSaid);
    }
    if (!res.ok) {
      throw new TmdbHttpError(res.status, `TMDB answered HTTP ${res.status}${tmdbSaid} — a TMDB-side problem, not your collection data. Try again in a moment.`);
    }
    if (body == null) {
      throw new TmdbHttpError(res.status, "TMDB answered with an unexpected response (not JSON).");
    }
    return body;
  }

  const qs = (params) => {
    const s = new URLSearchParams(params).toString();
    return s ? `?${s}` : "";
  };

  return {
    /** Lightweight validity check used when saving the token. Uses the SAME
     *  auth method enrichment will use (format-detected) against
     *  /configuration, which accepts both a v3 api_key and a v4 Bearer
     *  token with no session context (unlike /account). */
    async validateToken() {
      if (!cleanToken) {
        throw new TmdbAuthError("Paste your TMDB credential first — the v4 Read Access Token (starts with eyJ…) or the 32-character API Key (v3) from themoviedb.org → Settings → API.");
      }
      if (cleanToken.length < 10) {
        throw new TmdbAuthError("That looks too short to be a TMDB credential — copy the full Read Access Token (eyJ…) or the 32-character API Key (v3) from themoviedb.org → Settings → API (check nothing was cut off when pasting).");
      }
      await request("/configuration");
      return true;
    },
    async searchMovies(query, year) {
      const params = { query, include_adult: "false" };
      if (year != null) params.primary_release_year = String(year);
      const data = await request(`/search/movie${qs(params)}`);
      return Array.isArray(data?.results) ? data.results : [];
    },
    async searchCollections(query) {
      const data = await request(`/search/collection${qs({ query, include_adult: "false" })}`);
      return Array.isArray(data?.results) ? data.results : [];
    },
    /** Strong-ID lookup: /find/{imdb_id} → first movie result (or null). */
    async findByImdbId(imdbId) {
      const data = await request(`/find/${encodeURIComponent(imdbId)}${qs({ external_source: "imdb_id", language: "en-US" })}`);
      const movies = data?.movie_results;
      return Array.isArray(movies) && movies.length ? movies[0] : null;
    },
    async getMovie(id) {
      return request(`/movie/${encodeURIComponent(id)}`);
    },
    async getCredits(id) {
      return request(`/movie/${encodeURIComponent(id)}/credits`);
    },
    async getCollection(id) {
      return request(`/collection/${encodeURIComponent(id)}`);
    },
  };
}

function candidateYear(c) {
  const m = String(c?.release_date || "").match(/^(\d{4})/);
  if (m) return Number(m[1]);
  return c?.year != null ? Number(c.year) : null;
}

/* ---- Multi-signal candidate scoring ----------------------------------
 * Weights: title exact 40 / very-similar 25 / partial 10; film year exact
 * 25 / ±1yr 18 / 2–5y -5 / >5y VETO; runtime ≤2m +15, ≤5m +8, ≤15m +2,
 * >15m −10; director exact-name +15 / surname +8; genre overlap +5 each
 * (max +10). vote_count/popularity are tie-breaks only, never scored.
 * Only entry.year (the FILM year) is used for the year signal — the disc
 * releaseYear must never stand in for it. Missing signals score 0 (they
 * neither help nor hurt), so sparse records honestly land in the
 * suggestion tier instead of auto-matching on a title alone. */
export const SCORE_AUTO_MIN = 60;
export const SCORE_SUGGEST_MIN = 40;
export const SCORE_AUTO_MARGIN = 5;

function tokenSet(s) { return new Set(String(s || "").split(/\s+/).filter(Boolean)); }
function tokenSimilarity(a, b) {
  const A = tokenSet(a), B = tokenSet(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

function directorOverlap(entryDirector, candidateDirectors) {
  const mine = String(entryDirector || "").split(/[;,|]/).map((d) => normalizeTmdbTitle(d)).filter(Boolean);
  if (!mine.length || !candidateDirectors?.length) return { score: 0, reason: "" };
  const theirs = candidateDirectors.map((d) => normalizeTmdbTitle(typeof d === "string" ? d : d?.name || ""));
  for (const t of theirs) {
    if (t && mine.includes(t)) return { score: 15, reason: `Director matches (${t})` };
  }
  for (const t of theirs) {
    const surname = t.split(" ").pop();
    if (surname && surname.length > 2 && mine.some((m) => m.split(" ").pop() === surname)) {
      return { score: 8, reason: `Director surname matches (${surname})` };
    }
  }
  return { score: 0, reason: "", mismatch: theirs.some(Boolean) };
}

function genreOverlap(entryGenres, candidateGenres) {
  if (!entryGenres?.length || !candidateGenres?.length) return 0;
  const mine = new Set(entryGenres.map((g) => normalizeTmdbTitle(g)));
  let n = 0;
  for (const g of candidateGenres) if (mine.has(normalizeTmdbTitle(typeof g === "string" ? g : g?.name || ""))) n++;
  return Math.min(10, n * 5);
}

export function scoreMovieCandidate(entry, candidate, extra = {}) {
  const reasons = [];
  const signals = [];
  const want = normalizeTmdbTitle(stripEditionSuffixes(entry.title || entry.filmTitle || ""));
  const ct = normalizeTmdbTitle(stripEditionSuffixes(candidate?.title || ""));
  const co = candidate?.original_title ? normalizeTmdbTitle(stripEditionSuffixes(candidate.original_title)) : "";
  // Optional alternate title (e.g. the Letterboxd record's title/year for
  // this entry, when imported) counts as an exact-title signal too.
  const alt = entry.altTitle ? normalizeTmdbTitle(stripEditionSuffixes(entry.altTitle)) : "";
  let titleScore = 0;
  let subtitleMatch = false;
  let translatedTitle = false;
  if (want && (ct === want || co === want || (alt && (ct === alt || co === alt)))) {
    titleScore = 40; signals.push("title");
    reasons.push(ct === want || co === want ? (ct === want ? "Exact title match" : "Exact original-title match") : "Exact Letterboxd-title match");
  } else if (
    titlesEquivalentByTranslation(entry.title || entry.filmTitle || "", candidate?.title || "") ||
    (co && titlesEquivalentByTranslation(entry.title || entry.filmTitle || "", candidate.original_title || "")) ||
    (alt && titlesEquivalentByTranslation(entry.altTitle, candidate?.title || ""))
  ) {
    // Differ only by a generic subtitle (": The Movie" / ": The Film") —
    // a strong title signal, scored like an exact title. Chapter/numbered
    // subtitles never reach here (see titlesEquivalentByTranslation).
    translatedTitle = true;
    titleScore = 40; signals.push("title");
    reasons.push("Translated-title match");
  } else {
    // Subtitle extension (Python is_subtitle_extension): one title is the
    // other plus a subtitle, e.g. "Mad Max 2" / "Mad Max 2: The Road Warrior".
    if (want && ((ct.startsWith(`${want} `) && want.split(" ").length >= 2) || (want.startsWith(`${ct} `) && ct.split(" ").length >= 2) ||
      (co && ((co.startsWith(`${want} `) && want.split(" ").length >= 2) || (want.startsWith(`${co} `) && co.split(" ").length >= 2))))) {
      subtitleMatch = true;
    }
    const sim = Math.max(tokenSimilarity(want, ct), tokenSimilarity(want, co), alt ? Math.max(tokenSimilarity(alt, ct), tokenSimilarity(alt, co)) : 0);
    if (subtitleMatch) { titleScore = 25; signals.push("title"); reasons.push("Title-plus-subtitle match"); }
    else if (sim >= 0.8) { titleScore = 25; signals.push("title"); reasons.push("Very similar title"); }
    else if (sim >= 0.5) { titleScore = 10; signals.push("title"); reasons.push("Partially similar title"); }
  }
  const ey = entry.year ?? null;
  const cy = candidateYear(candidate);
  let yearScore = 0;
  let veto = false;
  if (ey != null && cy != null) {
    const d = Math.abs(cy - ey);
    if (d === 0) { yearScore = 25; signals.push("year"); reasons.push(`Film year ${ey} matches exactly`); }
    else if (d === 1) { yearScore = 18; signals.push("year"); reasons.push(`Film year within 1 (${ey} vs ${cy})`); }
    else if (d <= 5) { yearScore = -5; reasons.push(`Year conflict: yours ${ey}, candidate ${cy}`); }
    else { veto = true; reasons.push(`Year veto: yours ${ey}, candidate ${cy} (likely a remake)`); }
  }
  let score = titleScore + yearScore;
  const er = entry.runtime ?? null;
  const cr = extra.runtime ?? candidate?.runtime ?? null;
  if (er != null && cr != null) {
    const d = Math.abs(cr - er);
    if (d <= 2) { score += 15; signals.push("runtime"); reasons.push(`Runtime matches (${cr} min)`); }
    else if (d <= 5) { score += 8; signals.push("runtime"); reasons.push(`Runtime close (${cr} vs your ${er} min)`); }
    else if (d <= 15) { score += 2; signals.push("runtime"); }
    else { score -= 10; reasons.push(`Runtime differs (${cr} vs your ${er} min)`); }
  }
  const dir = directorOverlap(entry.director, extra.directors || candidate?.directors || []);
  if (dir.score) { score += dir.score; signals.push("director"); reasons.push(dir.reason); }
  else if (dir.mismatch) {
    // Credits were actually fetched and name different director(s): when
    // the collection knows its director, a popular wrong film must not
    // win on popularity alone. Penalty only — never a silent veto.
    score -= 20;
    reasons.push("Director mismatch");
  }
  const go = genreOverlap(entry.genres, extra.genres || candidate?.genres || []);
  if (go) { score += go; signals.push("genres"); reasons.push("Genre overlap"); }
  return { score, titleScore, yearScore, veto, titleExact: titleScore === 40, subtitleMatch, translatedTitle, signalsUsed: [...new Set(signals)], reasons, candidateYear: cy };
}

/** Rank search candidates: vetoed and title-weak ones dropped; score desc, vote_count/popularity as tie-breaks. */
export function rankMovieCandidates(entry, results, extrasById = {}) {
  return (results || [])
    .map((candidate) => ({
      candidate,
      ...scoreMovieCandidate(entry, candidate, extrasById[candidate.id] || {}),
      voteCount: candidate.vote_count ?? 0,
      popularity: candidate.popularity ?? 0,
    }))
    .filter((s) => !s.veto && s.titleScore >= 10)
    .sort((a, b) => b.score - a.score || b.voteCount - a.voteCount || b.popularity - a.popularity);
}

/* Dominance rule (mirrors Python src/br2lb/match.py): inside the exact-title
 * pool (or the subtitle pool), a sole candidate wins outright, as does one
 * whose vote_count is at least max(50, 10× the runner-up's). This is what
 * lets a sparse record (title only, no film year/runtime) auto-match the
 * well-known film instead of dead-ending when TMDB returns same-title
 * remakes with a handful of votes. */
export const DOMINANCE_FLOOR = 50;
export const DOMINANCE_RATIO = 10;

/** Tier decision over ranked candidates. effectiveYear = entry.year ??
 *  Letterboxd hint year (never the disc releaseYear). Returns
 *  { tier: "auto"|"suggestion"|"unmatched", top, confidence?, reason?, dominant? }. */
export function decideMovieMatch(ranked, effectiveYear = null) {
  const top = ranked?.[0];
  if (!top) return { tier: "unmatched", reason: "no-candidates" };
  const second = ranked[1];
  const marginOk = !second || top.score - second.score >= SCORE_AUTO_MARGIN;
  const yearOk = effectiveYear == null || top.candidateYear == null || Math.abs(top.candidateYear - effectiveYear) <= 1;
  let dominant = false;
  if ((top.titleExact || top.subtitleMatch) && yearOk) {
    const poolScore = top.titleExact ? 40 : 25;
    const pool = ranked.filter((s) => s.titleScore === poolScore);
    const runner = pool.find((s) => s !== top);
    dominant = !runner || (top.voteCount || 0) >= Math.max(DOMINANCE_FLOOR, (runner.voteCount || 0) * DOMINANCE_RATIO);
    if (dominant) top.reasons = [...(top.reasons || []), runner ? "Clearly the well-known title (vote dominance)" : "Only exact-title candidate"];
  }
  const autoExactYear = top.titleExact && top.yearScore >= 18 && yearOk && marginOk;
  if ((top.score >= SCORE_AUTO_MIN && marginOk) || autoExactYear || dominant) {
    return { tier: "auto", top, dominant, confidence: top.score >= SCORE_AUTO_MIN ? "high" : "medium" };
  }
  if (top.score >= SCORE_SUGGEST_MIN || (top.titleExact && yearOk) || (top.subtitleMatch && yearOk)) {
    return { tier: "suggestion", top, reason: "ambiguous" };
  }
  return { tier: "unmatched", top, reason: top.yearScore < 0 ? "year-conflict" : "title-mismatch" };
}

/** Legacy helper kept for compatibility: the auto-match pick from search-level scoring only. */
export function pickMovieMatch(entry, results) {
  const ranked = rankMovieCandidates(entry, results);
  const decision = decideMovieMatch(ranked, entry.year ?? null);
  if (decision.tier !== "auto") return null;
  const top = decision.top;
  return { candidate: top.candidate, confidence: decision.confidence, source: "tmdb-movie-search", score: top.score, signalsUsed: top.signalsUsed, reasons: top.reasons, translatedTitle: !!top.translatedTitle };
}

export function pickCollectionMatch(entry, results) {
  const want = normalizeTmdbTitle(entry.title);
  const scored = (results || [])
    .filter((c) => normalizeTmdbTitle(c.name || c.title || "") === want)
    .map((candidate) => {
      const signals = ["title"];
      const reasons = ["Exact collection name match"];
      let score = 40;
      if (candidate.poster_path) { score += 5; signals.push("poster"); reasons.push("Has collection poster"); }
      return { candidate, score, signalsUsed: signals, reasons, voteCount: candidate.vote_count ?? 0, popularity: candidate.popularity ?? 0 };
    })
    .sort((a, b) => b.score - a.score || b.voteCount - a.voteCount || b.popularity - a.popularity);
  const top = scored[0];
  if (!top) return null;
  if (scored[1] && top.score - scored[1].score < SCORE_AUTO_MARGIN) return null;
  return { candidate: top.candidate, confidence: "high", source: "tmdb-collection-search", score: top.score, signalsUsed: top.signalsUsed, reasons: top.reasons };
}

/** TMDB movie+credits payloads → the plain cache record stored by tmdbId. */
export function movieToCacheData(details, credits) {
  const directors = (Array.isArray(credits?.crew) ? credits.crew : [])
    .filter((c) => c.job === "Director")
    .map((c) => c.name)
    .filter(Boolean);
  return {
    title: details?.title || "",
    originalTitle: details?.original_title || "",
    posterUrl: tmdbImageUrl(details?.poster_path),
    genres: (Array.isArray(details?.genres) ? details.genres : []).map((g) => g.name).filter(Boolean),
    runtime: details?.runtime || null,
    directors,
    voteAverage: details?.vote_average ?? null,
    voteCount: details?.vote_count ?? null,
    overview: details?.overview || "",
    releaseYear: candidateYear(details),
    collectionName: details?.belongs_to_collection?.name || "",
    collectionPosterUrl: tmdbImageUrl(details?.belongs_to_collection?.poster_path),
  };
}

export const GUESSED_SOURCE = "guessed-title-only";
export const GUESSED_CONFIDENCE = "guessed";

/**
 * The guessed-tier pick: the most popular candidate TMDB returned for the
 * (format-stripped) title search — popularity first, then vote_count /
 * vote_average, then TMDB's own relevance order. Explicitly NOT scored:
 * by construction nothing on it met the confident/suggested bars.
 */
export function pickGuessedCandidate(candidates) {
  const list = (candidates || []).filter((c) => c && c.id != null);
  if (!list.length) return null;
  return list
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) =>
      (b.candidate.popularity ?? 0) - (a.candidate.popularity ?? 0) ||
      (b.candidate.vote_count ?? 0) - (a.candidate.vote_count ?? 0) ||
      (b.candidate.vote_average ?? 0) - (a.candidate.vote_average ?? 0) ||
      a.index - b.index)[0].candidate;
}

/** Which fields a guessed apply would fill (fill-missing only) — recorded so a reject clears exactly those. */
export function guessedFieldsFor(entry, data) {
  if (!entry || !data) return [];
  const fields = [];
  if (!entry.cover && data.posterUrl) fields.push("cover");
  if ((!entry.genres || !entry.genres.length) && data.genres?.length) fields.push("genres");
  if (entry.runtime == null && data.runtime) fields.push("runtime");
  if (!entry.director && data.directors?.length) fields.push("director");
  if (entry.year == null && data.releaseYear) fields.push("year");
  return fields;
}

/**
 * Undo a guessed match (Reject in the title dialog): clears exactly the
 * fields the guess filled plus its TMDB ids/scores. Pre-existing owner
 * data (cover, notes, year…) is untouched because the guess only filled
 * blanks. The caller marks the search decided-rejected so re-enrichment
 * never re-guesses this title.
 */
export function clearGuessedEnrichment(entry) {
  const out = { ...entry };
  for (const f of out.guessedFields || []) {
    if (f === "cover") out.cover = "";
    else if (f === "genres") out.genres = [];
    else if (f === "runtime") out.runtime = null;
    else if (f === "director") out.director = "";
    else if (f === "year") out.year = null;
  }
  out.tmdbId = null;
  out.tmdbVoteAverage = null;
  out.tmdbVoteCount = null;
  out.matchSource = "";
  out.matchConfidence = "";
  out.matchSignals = [];
  out.provenance = "";
  out.guessedFields = [];
  return out;
}

/** Compact candidate snapshot stored in cache records for the review queue. */
export function candidateSnapshot(candidate, scored = null, extra = {}) {
  return {
    tmdbId: candidate?.id ?? null,
    title: candidate?.title || candidate?.original_title || "",
    year: candidateYear(candidate),
    posterUrl: tmdbImageUrl(candidate?.poster_path),
    score: scored?.score ?? null,
    signalsUsed: scored?.signalsUsed || ["title"],
    confidence: scored ? (scored.score >= SCORE_AUTO_MIN ? "high" : scored.score >= SCORE_SUGGEST_MIN ? "medium" : "low") : "guessed",
    voteAverage: candidate?.vote_average ?? extra.voteAverage ?? null,
    voteCount: candidate?.vote_count ?? null,
    runtime: extra.runtime ?? candidate?.runtime ?? null,
    directors: extra.directors || [],
    ...(scored?.translatedTitle ? { translatedTitle: true } : {}),
  };
}

function snapshotFromCacheData(tmdbId, entry, data) {
  return {
    tmdbId: Number(tmdbId),
    title: data?.title || "",
    year: data?.releaseYear ?? null,
    posterUrl: data?.posterUrl || "",
    score: null,
    signalsUsed: entry?.matchSignals?.length ? entry.matchSignals : ["title"],
    confidence: entry?.matchConfidence || "guessed",
    voteAverage: data?.voteAverage ?? entry?.tmdbVoteAverage ?? null,
    voteCount: data?.voteCount ?? entry?.tmdbVoteCount ?? null,
    runtime: data?.runtime ?? null,
    directors: data?.directors || [],
  };
}

/**
 * The bulk review queue: every entry still needing a TMDB decision —
 * guessed-by-title, medium suggestions, unmatched with stored candidates.
 * User-decided titles (confirmed/rejected cache records) never appear.
 */
export function buildReviewQueue(entries, cache) {
  const items = [];
  const bySearch = cache?.bySearch || {};
  for (const entry of entries || []) {
    const key = movieSearchKey(entry);
    const rec = bySearch[key];
    if (rec?.decided === "rejected") continue;
    if (entry.matchSource === GUESSED_SOURCE) {
      if (rec?.decided === "confirmed") continue;
      let candidates = Array.isArray(rec?.candidates) && rec.candidates.length ? rec.candidates : null;
      if (!candidates && entry.tmdbId != null) {
        const data = cache?.byId?.[String(entry.tmdbId)]?.data;
        candidates = [data ? snapshotFromCacheData(entry.tmdbId, entry, data) : {
          tmdbId: Number(entry.tmdbId), title: "", year: entry.year ?? null,
          posterUrl: entry.cover || "", score: null,
          signalsUsed: entry.matchSignals?.length ? entry.matchSignals : ["title"],
          confidence: GUESSED_CONFIDENCE, voteAverage: entry.tmdbVoteAverage ?? null,
          voteCount: entry.tmdbVoteCount ?? null, runtime: entry.runtime ?? null, directors: [],
        }];
      }
      if (candidates?.length) items.push({ entry, kind: "guessed", key, candidates: candidates.slice(0, 3) });
      continue;
    }
    if (rec?.decided === "confirmed") continue;
    if (rec?.suggestion && rec.suggestion.tmdbId != null) {
      let candidates = Array.isArray(rec.candidates) && rec.candidates.length ? rec.candidates : null;
      if (!candidates) {
        const s = rec.suggestion;
        candidates = [
          { tmdbId: s.tmdbId, title: s.title || "", year: s.year ?? null, posterUrl: s.posterUrl || "", score: s.score ?? null, signalsUsed: s.signalsUsed || ["title"], confidence: "medium", voteAverage: null, voteCount: null, runtime: null, directors: [] },
          ...(s.runnerUp ? [{ tmdbId: s.runnerUp.tmdbId, title: s.runnerUp.title || "", year: s.runnerUp.year ?? null, posterUrl: "", score: s.runnerUp.score ?? null, signalsUsed: s.signalsUsed || ["title"], confidence: "medium", voteAverage: null, voteCount: null, runtime: null, directors: [] }] : []),
        ];
      }
      items.push({ entry, kind: "suggestion", key, candidates: candidates.slice(0, 3) });
      continue;
    }
    if (Array.isArray(rec?.candidates) && rec.candidates.length && (rec.reason === "title-mismatch" || rec.reason === "year-conflict")) {
      items.push({ entry, kind: "unmatched", key, candidates: rec.candidates.slice(0, 3) });
    }
  }
  return items;
}

/** Best (highest-scored) candidate of a queue item, else the first. */
export function reviewBestCandidate(item) {
  const list = item?.candidates || [];
  if (!list.length) return null;
  return [...list].sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity))[0];
}

/** Queue items whose best candidate scores at/above the threshold. */
export function reviewItemsAtOrAbove(queue, threshold) {
  return (queue || []).filter((item) => {
    const best = reviewBestCandidate(item);
    return best && best.score != null && best.score >= threshold;
  });
}

/**
 * Reject a queue item: clears a guessed fill surgically (pre-existing
 * data preserved), records decided-unmatched under both search keys so
 * re-enrichment/re-imports never re-ask. Returns the updated entry.
 */
export function rejectReviewMatch(entry, cache, now = () => new Date().toISOString()) {
  const cleared = entry?.matchSource === GUESSED_SOURCE ? clearGuessedEnrichment(entry) : { ...entry };
  if (cache) {
    cache.bySearch = cache.bySearch || {};
    for (const k of [movieSearchKey(entry), collectionSearchKey(entry)]) {
      const prev = cache.bySearch[k] || { fetchedAt: now(), tmdbId: null, matchSource: "", matchConfidence: "" };
      cache.bySearch[k] = { ...prev, tmdbId: null, collectionId: null, posterUrl: "", matchSource: "", matchConfidence: "", suggestion: null, candidates: null, guessed: false, decided: "rejected", fetchedAt: now() };
    }
  }
  return cleared;
}

/**
 * Fill only missing enrichment fields. Never touches title, studio, price,
 * retailer, personalNote, comment, dateAdded or any other owner data.
 */
export function applyEnrichment(entry, data, match = {}) {
  const out = { ...entry };
  if (data) {
    if (!out.cover && data.posterUrl) out.cover = data.posterUrl;
    if ((!out.genres || !out.genres.length) && data.genres?.length) out.genres = [...data.genres];
    if (out.runtime == null && data.runtime) out.runtime = data.runtime;
    if (!out.director && data.directors?.length) out.director = data.directors.join(", ");
    // HARD RULE: TMDB scores NEVER populate the personal rating. They are
    // stored in their own fields (tmdbVoteAverage/tmdbVoteCount), labelled
    // "TMDB rating" in the UI. out.rating ("My rating") comes only from
    // manual edits, collection CSV ratings, or Letterboxd stars.
    if (data.voteAverage != null) out.tmdbVoteAverage = data.voteAverage;
    if (data.voteCount != null) out.tmdbVoteCount = data.voteCount;
    if (out.year == null && data.releaseYear) out.year = data.releaseYear;
  }
  if (match.tmdbId != null) out.tmdbId = match.tmdbId;
  if (match.source) out.matchSource = match.source;
  if (match.confidence) out.matchConfidence = match.confidence;
  if (Array.isArray(match.signalsUsed) && match.signalsUsed.length) out.matchSignals = [...match.signalsUsed];
  if (match.tmdbId != null || match.source) out.provenance = "tmdb";
  // Any non-guessed match (confident, confirmed, manual) supersedes a
  // previous guess: the guessed-fields list no longer applies.
  if (match.source && match.source !== GUESSED_SOURCE) out.guessedFields = [];
  return out;
}

async function fetchMovieRecord(client, cache, tmdbId, now) {
  const hit = cache.byId[String(tmdbId)];
  if (hit) return { data: hit.data, fetched: false };
  const details = await client.getMovie(tmdbId);
  const credits = await client.getCredits(tmdbId);
  const data = movieToCacheData(details, credits);
  cache.byId[String(tmdbId)] = { fetchedAt: now(), data };
  return { data, fetched: true };
}

/**
 * Enrich one entry. Returns { entry, matched, fromCache }.
 * Cached search results (including negatives) are never refetched.
 */
export async function enrichEntry(entry, client, cache, { now = () => new Date().toISOString(), hint = null } = {}) {
  // 1) Existing/manual tmdbId wins outright (also how a confirmed
  //    suggestion and a hand-typed override persist across re-runs).
  if (entry.tmdbId != null && entry.tmdbId !== "") {
    const { data, fetched } = await fetchMovieRecord(client, cache, entry.tmdbId, now);
    const updated = applyEnrichment(entry, data, {
      tmdbId: Number(entry.tmdbId),
      source: entry.matchSource === "manual-id" ? "manual-id" : entry.matchSource === "user-confirmed-suggestion" ? "user-confirmed-suggestion" : "tmdb-id",
      confidence: entry.matchConfidence || "high",
      signalsUsed: entry.matchSignals?.length ? entry.matchSignals : ["tmdbId"],
    });
    return { entry: updated, matched: true, fromCache: !fetched, matchedVia: "id" };
  }

  // 1b) Strong IMDb id: /find bypasses search entirely. (UPC/EAN have no
  //     TMDB mapping and are never sent — local dedupe identifiers only.)
  const imdbId = String(entry.imdbId || "").trim();
  if (/^tt\d{7,}$/i.test(imdbId)) {
    const hit = cache.byImdb[imdbId];
    const tmdbId = hit ? hit.tmdbId : (await client.findByImdbId(imdbId))?.id ?? null;
    cache.byImdb[imdbId] = { fetchedAt: now(), tmdbId, matchSource: "tmdb-find-imdb", matchConfidence: tmdbId != null ? "high" : "" };
    if (tmdbId == null) {
      cache.bySearch[movieSearchKey(entry)] = { fetchedAt: now(), tmdbId: null, matchSource: "", matchConfidence: "" };
      return { entry, matched: false, fromCache: Boolean(hit) };
    }
    const { data, fetched } = await fetchMovieRecord(client, cache, tmdbId, now);
    cache.bySearch[movieSearchKey(entry)] = { fetchedAt: now(), tmdbId, matchSource: "tmdb-find-imdb", matchConfidence: "high", signalsUsed: ["imdbId"] };
    const updated = applyEnrichment(entry, data, { tmdbId, source: "tmdb-find-imdb", confidence: "high", signalsUsed: ["imdbId"] });
    return { entry: updated, matched: true, fromCache: Boolean(hit) && !fetched, matchedVia: "id" };
  }

  // 1c) Learned alias: a user-confirmed title→tmdbId mapping (including
  //     the subtitle-equivalence key). Applies from cache — zero search
  //     requests when the by-id record is already cached. A >5y conflict
  //     with cached release year means a same-title remake: fall through
  //     to normal scoring instead of blindly applying the alias.
  const alias = lookupTitleAlias(cache, entry);
  if (alias) {
    const cachedData = cache.byId?.[String(alias.tmdbId)]?.data;
    const yearConflict = entry.year != null && cachedData?.releaseYear != null && Math.abs(cachedData.releaseYear - entry.year) > 5;
    if (!yearConflict) {
      const { data, fetched } = await fetchMovieRecord(client, cache, alias.tmdbId, now);
      const signalsUsed = ["title"];
      if (entry.year != null && data.releaseYear != null && Math.abs(data.releaseYear - entry.year) <= 1) signalsUsed.push("year");
      const translatedTitle = alias.matchedKey !== alias.fullKey;
      cache.bySearch[movieSearchKey(entry)] = {
        fetchedAt: now(), tmdbId: Number(alias.tmdbId), matchSource: "learned-alias",
        matchConfidence: "high", signalsUsed, via: "alias", ...(translatedTitle ? { translatedTitle: true } : {}),
      };
      const updated = applyEnrichment(entry, data, { tmdbId: Number(alias.tmdbId), source: "learned-alias", confidence: "high", signalsUsed });
      return { entry: updated, matched: true, fromCache: !fetched, matchedVia: "alias" };
    }
  }

  // 2) Box sets/collections: TMDB collection search first (its own poster).
  if (looksLikeSet(entry)) {
    const key = collectionSearchKey(entry);
    let rec = cache.byCollection[key];
    if (!rec) {
      const results = await client.searchCollections(stripFormatSuffix(String(entry.title || "")));
      const pick = pickCollectionMatch(entry, results);
      rec = pick
        ? {
            fetchedAt: now(),
            collectionId: pick.candidate.id ?? null,
            name: pick.candidate.name || pick.candidate.title || "",
            posterUrl: tmdbImageUrl(pick.candidate.poster_path),
            matchSource: pick.source,
            matchConfidence: pick.confidence,
            signalsUsed: pick.signalsUsed || ["title"],
          }
        : { fetchedAt: now(), collectionId: null, name: "", posterUrl: "", matchSource: "", matchConfidence: "" };
      cache.byCollection[key] = rec;
    }
    if (rec.collectionId != null && rec.posterUrl) {
      const updated = applyEnrichment(entry, { posterUrl: rec.posterUrl }, {
        source: rec.matchSource || "tmdb-collection-search",
        confidence: rec.matchConfidence || "high",
        signalsUsed: rec.signalsUsed,
      });
      return { entry: updated, matched: true, fromCache: true };
    }
    // No confident collection: fall through to movie search (a "set" may be one film).
  }

  // 3) Scored movie search. Cached outcomes (match / suggestion /
  //    rejection / negative) are replayed without any requests — except
  //    that a new Letterboxd hint (year/title for this title) re-opens a
  //    negative or merely-suggested outcome for one re-score, since the
  //    hint is exactly the missing signal that kept it below auto tier.
  //    User decisions (confirmed/rejected) are never re-opened.
  const key = movieSearchKey(entry);
  // Lowest tier ("guessed by title"): search returned candidates but none
  // met the confident or suggestion bars. Apply the most popular hit,
  // flagged honestly (red banner in the UI) and recorded verbatim so a
  // later Change/Reject in the title dialog can undo exactly this.
  const applyGuessed = async (candidate, snapshots = null) => {
    const { data } = await fetchMovieRecord(client, cache, candidate.id, now);
    const guessedFields = guessedFieldsFor(entry, data);
    cache.bySearch[key] = {
      fetchedAt: now(), tmdbId: candidate.id,
      matchSource: GUESSED_SOURCE, matchConfidence: GUESSED_CONFIDENCE,
      signalsUsed: ["title"], guessed: true,
      candidates: snapshots && snapshots.length ? snapshots : [candidateSnapshot(candidate, null, { voteAverage: data?.voteAverage ?? null })],
    };
    const updated = applyEnrichment(entry, data, {
      tmdbId: candidate.id, source: GUESSED_SOURCE, confidence: GUESSED_CONFIDENCE, signalsUsed: ["title"],
    });
    updated.guessedFields = guessedFields;
    return { entry: updated, matched: true, guessed: true, fromCache: false, reason: "guessed-title-only", matchedVia: "guessed" };
  };
  const effectiveYear = entry.year ?? hint?.year ?? null;
  const scoringEntry = { ...entry, year: effectiveYear, altTitle: hint?.title || "" };
  const guard = (e) => { if (e instanceof TmdbAuthError) throw e; };
  const collectionFallback = async (query) => {
    try {
      const pick = pickCollectionMatch(scoringEntry, await client.searchCollections(query));
      if (!pick) return null;
      const posterUrl = tmdbImageUrl(pick.candidate.poster_path);
      cache.byCollection[collectionSearchKey(entry)] = {
        fetchedAt: now(), collectionId: pick.candidate.id ?? null,
        name: pick.candidate.name || pick.candidate.title || "", posterUrl,
        matchSource: pick.source, matchConfidence: pick.confidence, signalsUsed: pick.signalsUsed,
      };
      cache.bySearch[key] = { fetchedAt: now(), tmdbId: null, collectionId: pick.candidate.id ?? null, posterUrl, matchSource: pick.source, matchConfidence: pick.confidence, signalsUsed: pick.signalsUsed };
      return applyEnrichment(entry, { posterUrl }, { source: pick.source, confidence: pick.confidence, signalsUsed: pick.signalsUsed });
    } catch (e) { guard(e); return null; }
  };
  const found = cache.bySearch[key];
  if (found && found.decided !== "confirmed") {
    if (found.decided === "rejected") return { entry, matched: false, fromCache: true, suggestion: null, reason: "rejected" };
    if (found.tmdbId != null) {
      const { data } = await fetchMovieRecord(client, cache, found.tmdbId, now);
      const updated = applyEnrichment(entry, data, {
        tmdbId: Number(found.tmdbId),
        source: found.matchSource || "tmdb-movie-search",
        confidence: found.matchConfidence || "high",
        signalsUsed: found.signalsUsed,
      });
      return { entry: updated, matched: true, fromCache: true };
    }
    const hintReopens = hint?.year != null && entry.year == null;
    if (!hintReopens) {
      if (found.collectionId != null && found.posterUrl) {
        const updated = applyEnrichment(entry, { posterUrl: found.posterUrl }, { source: found.matchSource || "tmdb-collection-search", confidence: found.matchConfidence || "high", signalsUsed: found.signalsUsed });
        return { entry: updated, matched: true, fromCache: true };
      }
      if (found.suggestion) return { entry, matched: false, fromCache: true, suggestion: found.suggestion, reason: "ambiguous" };
      return { entry, matched: false, fromCache: true, reason: found.reason || "no-candidates" };
    }
  }
  const query = stripEditionSuffixes(stripFormatSuffix(String(entry.title || "")));
  const rawFirst = await client.searchMovies(query, effectiveYear);
  let ranked = rankMovieCandidates(scoringEntry, rawFirst);
  let rawSecond = [];
  const expansionRaw = [];
  const runExpansion = async () => {
    if (ranked.length) return;
    // Title translation retry (miss-only, bounded): expanded variants —
    // "F1" → "F1: The Movie" / "F1: The Film", or the pre-colon short form
    // of a subtitle-carrying title. Each variant is searched year-filtered
    // first, then unfiltered once, stopping at the first scoreable hit.
    // The final outcome is cached under the plain title key below, so a
    // re-run replays with zero requests.
    for (const variant of titleSearchVariants(query)) {
      const r1 = await client.searchMovies(variant, effectiveYear);
      expansionRaw.push(...r1);
      ranked = rankMovieCandidates(scoringEntry, r1);
      if (!ranked.length && effectiveYear != null) {
        const r2 = await client.searchMovies(variant, null);
        expansionRaw.push(...r2);
        ranked = rankMovieCandidates(scoringEntry, r2);
      }
      if (ranked.length) break;
    }
  };
  // A learned subtitle-addition pattern prioritizes expanded variants
  // for other short titles — corroboration still comes from scoring.
  if (!ranked.length && cache.patterns?.subtitleAddition) await runExpansion();
  if (!ranked.length && effectiveYear != null) {
    // The year-filtered search can hide a ±1-year catalogue entry (or a
    // same-title film under a different year); retry unfiltered once and
    // let scoring + vetoes decide.
    rawSecond = await client.searchMovies(query, null);
    ranked = rankMovieCandidates(scoringEntry, rawSecond);
  }
  if (!ranked.length) await runExpansion();
  if (!ranked.length) {
    const viaCollection = await collectionFallback(query);
    if (viaCollection) return { entry: viaCollection, matched: true, fromCache: false, matchedVia: "score" };
    // Candidates exist but none scored (all vetoed/dissimilar): guess the
    // most popular rather than leaving the title bare. Zero candidates
    // (rawAll empty) stays honestly unmatched below.
    const rawPool = [...rawFirst, ...rawSecond, ...expansionRaw];
    const guess = pickGuessedCandidate(rawPool);
    if (guess) return applyGuessed(guess, [...new Map(rawPool.filter((c) => c?.id != null).map((c) => [c.id, candidateSnapshot(c, null)])).values()].slice(0, 3));
    // Reason bucket: no results at all vs results whose titles don't match
    // vs title-matching results all vetoed on film year.
    const rawAll = rawPool;
    const reason = !rawAll.length ? "no-candidates"
      : rawAll.some((c) => scoreMovieCandidate(scoringEntry, c, {}).titleScore >= 10) ? "year-conflict"
      : "title-mismatch";
    cache.bySearch[key] = { fetchedAt: now(), tmdbId: null, matchSource: "", matchConfidence: "", reason };
    return { entry, matched: false, fromCache: false, reason };
  }
  // Details (runtime/genres) for the top 3, credits (director) for the
  // top 2 only — enough signals to separate remakes/cuts, bounded requests.
  const extras = {};
  const detailsById = {};
  const creditsById = {};
  for (const s of ranked.slice(0, 3)) {
    try {
      const details = await client.getMovie(s.candidate.id);
      detailsById[s.candidate.id] = details;
      extras[s.candidate.id] = { runtime: details?.runtime ?? null, genres: (details?.genres || []).map((g) => g.name).filter(Boolean) };
    } catch (e) { guard(e); extras[s.candidate.id] = {}; }
  }
  ranked = rankMovieCandidates(scoringEntry, ranked.map((s) => s.candidate), extras);
  for (const s of ranked.slice(0, entry.director ? 3 : 2)) {
    try {
      const credits = await client.getCredits(s.candidate.id);
      creditsById[s.candidate.id] = credits;
      extras[s.candidate.id] = { ...extras[s.candidate.id], directors: movieToCacheData(detailsById[s.candidate.id] || {}, credits).directors };
    } catch (e) { guard(e); /* director signal stays 0 for this candidate */ }
  }
  ranked = rankMovieCandidates(scoringEntry, ranked.map((s) => s.candidate), extras);
  const decision = decideMovieMatch(ranked, effectiveYear);
  const top = decision.top || ranked[0];
  const second = ranked[1];
  if (decision.tier !== "auto") {
    if (decision.tier === "suggestion") {
      const suggestion = {
        tmdbId: top.candidate.id,
        title: top.candidate.title || top.candidate.original_title || "",
        year: top.candidateYear,
        posterUrl: tmdbImageUrl(top.candidate.poster_path),
        score: top.score,
        confidence: "medium",
        signalsUsed: top.signalsUsed,
        reasons: top.reasons,
        ...(top.translatedTitle ? { translatedTitle: true } : {}),
        runnerUp: second ? { tmdbId: second.candidate.id, title: second.candidate.title || "", year: second.candidateYear, score: second.score } : null,
      };
      cache.bySearch[key] = { fetchedAt: now(), tmdbId: null, matchSource: "", matchConfidence: "", suggestion, signalsUsed: top.signalsUsed, reason: "ambiguous", candidates: ranked.slice(0, 3).map((s) => candidateSnapshot(s.candidate, s, { ...extras[s.candidate.id], voteAverage: detailsById[s.candidate.id]?.vote_average ?? null })) };
      return { entry, matched: false, fromCache: false, suggestion, reason: "ambiguous" };
    }
    const viaCollection = await collectionFallback(query);
    if (viaCollection) return { entry: viaCollection, matched: true, fromCache: false, matchedVia: "score" };
    // Below suggestion tier with candidates in hand: guessed fallback.
    const guess = pickGuessedCandidate(ranked.map((s) => s.candidate));
    if (guess) return applyGuessed(guess, ranked.slice(0, 3).map((s) => candidateSnapshot(s.candidate, s, { ...extras[s.candidate.id], voteAverage: detailsById[s.candidate.id]?.vote_average ?? null })));
    const reason = decision.reason || "title-mismatch";
    cache.bySearch[key] = { fetchedAt: now(), tmdbId: null, matchSource: "", matchConfidence: "", reason, candidates: ranked.slice(0, 3).map((s) => candidateSnapshot(s.candidate, s, { ...extras[s.candidate.id], voteAverage: detailsById[s.candidate.id]?.vote_average ?? null })) };
    return { entry, matched: false, fromCache: false, reason };
  }
  const winnerId = top.candidate.id;
  let data = cache.byId[String(winnerId)]?.data;
  if (!data) {
    const details = detailsById[winnerId] || await client.getMovie(winnerId);
    const credits = creditsById[winnerId] || await client.getCredits(winnerId);
    data = movieToCacheData(details, credits);
    cache.byId[String(winnerId)] = { fetchedAt: now(), data };
  }
  cache.bySearch[key] = { fetchedAt: now(), tmdbId: winnerId, matchSource: "tmdb-movie-search", matchConfidence: decision.confidence || "high", signalsUsed: top.signalsUsed, via: "score", ...(top.translatedTitle ? { translatedTitle: true } : {}) };
  if (hint?.year != null && entry.year == null) cache.bySearch[key].hintYear = hint.year;
  const updated = applyEnrichment(entry, data, { tmdbId: winnerId, source: "tmdb-movie-search", confidence: decision.confidence || "high", signalsUsed: top.signalsUsed });
  return { entry: updated, matched: true, fromCache: false, matchedVia: "score" };
}

/**
 * Sequential batch enrichment with progress + cancellation. A 401 stops the
 * batch (summary.authError) keeping whatever was already processed; other
 * per-title errors are counted and the batch continues. onCache(cache) is
 * called after every title so a cancelled run keeps its progress.
 */
export async function enrichCollection(entries, client, cache, { onProgress, shouldCancel, onCache, now, hintsById = {} } = {}) {
  const updated = [...entries];
  const summary = { total: entries.length, matched: 0, cached: 0, suggested: 0, guessed: 0, unmatched: 0, matchedById: 0, matchedByAlias: 0, matchedByScore: 0, errors: 0, cancelled: false, authError: null, processed: 0, reasons: {} };
  for (let i = 0; i < entries.length; i++) {
    if (shouldCancel?.()) {
      summary.cancelled = true;
      break;
    }
    onProgress?.({ index: i + 1, total: entries.length, title: entries[i].title });
    try {
      const r = await enrichEntry(entries[i], client, cache, { now, hint: hintsById[entries[i].id] || null });
      updated[i] = r.entry;
      summary.processed++;
      if (r.fromCache) summary.cached++;
      else if (r.guessed) summary.guessed++;
      else if (r.matched) {
        summary.matched++;
        if (r.matchedVia === "id") summary.matchedById++;
        else if (r.matchedVia === "alias") summary.matchedByAlias++;
        else if (r.matchedVia === "score") summary.matchedByScore++;
      }
      else if (r.suggestion) summary.suggested++;
      else summary.unmatched++;
      if (!r.matched) {
        const reason = r.reason || (r.suggestion ? "ambiguous" : "no-candidates");
        summary.reasons[reason] = (summary.reasons[reason] || 0) + 1;
      }
    } catch (e) {
      summary.processed++;
      if (e instanceof TmdbAuthError) {
        summary.authError = e.message;
        break;
      }
      summary.errors++;
    }
    onCache?.(cache);
  }
  return { entries: updated, summary };
}
