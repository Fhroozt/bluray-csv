// Generative placeholder cover art (used only when no real poster exists
// or fails to load). Pure and deterministic: the same entry data always
// renders the same cover on every device and in shared views — no image
// data is stored or shipped. The cover describes the item at a glance:
// full title, year, genre, director/studio small print, format badge
// (rendered by the card), and for box sets a stacked-spines graphic whose
// spine count reflects the disc count.

import { discTotal, isBoxSet } from "./stats.js";

const MAX_SPINES = 8;

/** Stable FNV-1a hash (same algorithm family as stable entry ids). */
export function coverHash(text) {
  let h = 0x811c9dc5;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Genre families keyed by hue pair. Checked in order against the entry's
// genre list (first match wins); unknown genres fall back to the title hash.
const GENRE_PALETTES = [
  [/horror/i, 265, 292],
  [/sci-?fi|science fiction/i, 212, 186],
  [/animation|family/i, 30, 46],
  [/comedy/i, 38, 20],
  [/romance/i, 332, 304],
  [/western/i, 24, 38],
  [/action|adventure/i, 18, 40],
  [/crime|noir|thriller|mystery/i, 222, 236],
  [/fantasy/i, 152, 190],
  [/musical|music/i, 278, 322],
  [/war|history/i, 82, 104],
  [/drama/i, 232, 258],
];

function genrePalette(genres) {
  const list = (genres || []).map((g) => String(g));
  for (const [re, h1, h2] of GENRE_PALETTES) {
    if (list.some((g) => re.test(g))) return { h1, h2, genreKey: list.find((g) => re.test(g)) };
  }
  return null;
}

/** Film count explicitly stated by the title wording, or null. */
export function parseFilmCount(title) {
  const t = String(title || "");
  const numeric =
    t.match(/\b(\d{1,3})\s*(?:[-–—]\s*)?(?:films?|movies?)\b/i) ||
    t.match(/\b(?:films?|movies?)\s*(?:[-–—:]\s*)(\d{1,3})\b/i);
  if (numeric) {
    const n = parseInt(numeric[1], 10);
    if (n > 0) return n;
  }
  if (/\btrilog(?:y|ies)\b/i.test(t)) return 3;
  if (/\bquadrilogy\b/i.test(t)) return 4;
  return null;
}

/** Box-set facts for the generated cover: label, spines, overflow. */
export function boxSetMeta(entry) {
  const discs = discTotal(entry || {});
  const filmCount = parseFilmCount(entry?.title || entry?.filmTitle || "");
  const box = isBoxSet(entry || {});
  if (!box) return { isBoxSet: false, discs, filmCount, label: "", sublabel: "", spineCount: 0, extraSpines: 0 };
  let label = "Box set";
  let sublabel = "";
  if (discs > 0 && filmCount) {
    label = `${discs}-disc box set`;
    sublabel = `${filmCount}-film collection`;
  } else if (discs > 0) {
    label = `${discs}-disc box set`;
  } else if (filmCount) {
    label = `${filmCount}-film collection`;
  }
  const basis = discs > 0 ? discs : filmCount || 3;
  return {
    isBoxSet: true,
    discs,
    filmCount,
    label,
    sublabel,
    spineCount: Math.min(basis, MAX_SPINES),
    extraSpines: Math.max(0, basis - MAX_SPINES),
  };
}

/** Deterministic design model for one entry's generated cover. */
export function generatedCoverModel(entry) {
  const title = String(entry?.filmTitle || entry?.title || "").trim() || "Untitled";
  const hash = coverHash(title.toLowerCase());
  const year = entry?.year || null;
  const discYear = !year ? entry?.releaseYear || null : null;
  const decadeBand = Math.floor(((year || discYear || 0) || 0) / 10);
  // Decade tint: a small deterministic hue/saturation shift so 70s covers
  // don't look identical to 90s ones; unknown year means no shift.
  const decadeShift = year || discYear ? ((decadeBand * 13) % 24) - 12 : 0;
  const genre = genrePalette(entry?.genres);
  const base = genre ? { h1: genre.h1, h2: genre.h2 } : { h1: hash % 360, h2: (hash * 7 + 130) % 360 };
  const h1 = (((base.h1 + decadeShift) % 360) + 360) % 360;
  const h2 = (((base.h2 + decadeShift) % 360) + 360) % 360;
  const primaryGenre = genre?.genreKey || (entry?.genres?.[0] ? String(entry.genres[0]) : "");
  return {
    title,
    hash,
    h1,
    h2,
    // Lightest gradient stops are capped dark enough that white title text
    // keeps a AAA-grade contrast ratio on every palette (see tests).
    s1: 58,
    l1: 21,
    s2: 62,
    l2: 13,
    pattern: hash % 4,
    patternSeed: (hash >>> 4) % 997,
    yearLabel: year ? String(year) : discYear ? `Disc ${discYear}` : "",
    yearKind: year ? "film" : discYear ? "disc" : "",
    genre: primaryGenre,
    studio: String(entry?.studio || "").trim(),
    director: String(entry?.director || "").trim(),
    format: String(entry?.format || "").trim(),
    box: boxSetMeta(entry || {}),
  };
}

/** Decorative SVG motif for a generated cover (aria-hidden by caller). */
export function generatedCoverSVG(model) {
  const seed = model.patternSeed;
  const ox = seed % 60;
  const oy = (seed * 3) % 70;
  const open = `<svg class="gen-cover-svg" viewBox="0 0 200 300" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">`;
  if (model.pattern === 1) {
    // Concentric rings drifting off the top-right corner.
    const rings = [26, 52, 82, 116, 154]
      .map((r, i) => `<circle cx="${168 + ox / 3}" cy="${18 + oy / 2}" r="${r}" fill="none" stroke="#ffffff" stroke-opacity="${0.16 - i * 0.025}" stroke-width="7"/>`)
      .join("");
    return `${open}${rings}<circle cx="${150 - ox / 4}" cy="${238}" r="30" fill="#e8b64c" fill-opacity="0.20"/></svg>`;
  }
  if (model.pattern === 2) {
    // Sunburst rays from the bottom-left corner.
    const rays = Array.from({ length: 7 }, (_, i) => {
      const a = (-18 - i * 13) * (Math.PI / 180);
      const x = Math.round(-10 + Math.cos(a) * 340);
      const y = Math.round(310 + Math.sin(a) * 340);
      return `<polygon points="-10,310 ${x},${y} ${x + 26},${y + 30}" fill="#ffffff" fill-opacity="${i % 2 ? 0.05 : 0.11}"/>`;
    }).join("");
    return `${open}${rays}<circle cx="${168 - ox / 3}" cy="${52 + oy / 3}" r="17" fill="#e8b64c" fill-opacity="0.35"/></svg>`;
  }
  if (model.pattern === 3) {
    // Stacked contour arcs across the lower half.
    const arcs = Array.from({ length: 6 }, (_, i) => {
      const y = 176 + i * 22 + (oy % 9);
      return `<path d="M-10 ${y} Q 100 ${y - 34 - (seed % 13)} 210 ${y}" fill="none" stroke="#ffffff" stroke-opacity="${0.16 - i * 0.02}" stroke-width="6"/>`;
    }).join("");
    return `${open}${arcs}<circle cx="${36 + ox / 2}" cy="${64}" r="13" fill="#e8b64c" fill-opacity="0.30"/></svg>`;
  }
  // Diagonal bands sweeping upward.
  const bands = Array.from({ length: 5 }, (_, i) => {
    const x = -70 + i * 62 + ox;
    return `<rect x="${x}" y="-40" width="30" height="400" fill="#ffffff" fill-opacity="${i % 2 ? 0.05 : 0.10}" transform="rotate(24 100 150)"/>`;
  }).join("");
  return `${open}${bands}<circle cx="${158 - ox / 4}" cy="${66 + oy / 3}" r="15" fill="#e8b64c" fill-opacity="0.32"/></svg>`;
}

/** Stacked-spines graphic markup data: spine hues/heights from the model. */
export function spineStyles(model) {
  const n = model.box.spineCount;
  const out = [];
  for (let i = 0; i < n; i++) {
    const hue = (((model.h1 + ((i * 13 + model.patternSeed) % 37) - 18) % 360) + 360) % 360;
    const height = 58 + ((model.patternSeed * (i + 3) * 7) % 34); // 58–91 (%)
    out.push({ hue, heightPct: height });
  }
  return out;
}

/* WCAG relative luminance / contrast for an HSL colour (test sanity aid). */
export function relativeLuminanceHsl(h, s, l) {
  const sn = s / 100;
  const ln = l / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = ln - c / 2;
  let r, g, b;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const lin = (v) => {
    const v2 = v + m;
    return v2 <= 0.03928 ? v2 / 12.92 : Math.pow((v2 + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function whiteContrastOnHsl(h, s, l) {
  return 1.05 / (relativeLuminanceHsl(h, s, l) + 0.05);
}
