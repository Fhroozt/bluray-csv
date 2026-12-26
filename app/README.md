# Collect-a-tive

A client-side collection explorer with four tabs — **Home** (your favourites),
**Library** (searchable/filterable collection), **Stats**, and **Settings** —
built on top of the same blu-ray.com exports the `br2lb` pipeline in this repo
consumes.

When published, your state is saved in a **private Postgres database**
(one versioned JSON document per viewer, keyed by the verified account —
see “Database storage” below); `localStorage` remains the working/offline
copy in the tab. Anonymous/public visitors never touch the database: they
get the read-only shared/demo collection. Purchase prices are **hidden by default everywhere** (Home, Library,
Stats, exports) behind the “Show prices” switch in Settings; when shown they
are summed as plain numbers with currencies disregarded. The demo seed ships
with all prices stripped. The **Settings tab** lets you pick
the display currency (SEK default, plus EUR, USD, GBP, DKK, NOK, CHF, JPY, AUD,
CAD; persisted in localStorage): amounts are formatted with
`Intl.NumberFormat` in that currency, but never converted — any currency in an
imported file is stripped on import and sums stay the plain numbers.

## Database storage (published app)

`cursor-app.json` declares Postgres. `migrations/001_viewer_state.sql`
creates one table:

```sql
viewer_state (
  owner_sub text primary key,      -- verified viewer id (never displayed)
  state_json jsonb not null,       -- the whole app state as one document
  schema_version int not null default 1,
  updated_at timestamptz not null default now()
)
```

The document holds the same payloads the app keeps in localStorage —
collection (with TMDB enrichment and personal notes), favourites,
categories, Home/Stats visibility, currency/show-prices, TMDB cache and
Letterboxd datasets — under their `brc.v1.*` key names, **except the TMDB
token**, which deliberately stays localStorage-only (the server also strips
it if a client ever sends it). One document per viewer keeps every save
atomic (single-writer-per-viewer); splitting the cache/datasets into
separate columns would be an additive migration if sizes ever demand it.

Routes (`api/state.js`, web `GET`/`PUT(request)` signature):

- `GET` — the caller's document (plus server-chosen display fields
  `viewer: { name, email, kind }` — never the sub or a token), or
  `{ state: null }`; anonymous callers get
  `{ state: null, anonymous: true }` (200, never 500).
- `PUT` — requires a verified viewer (`requireIdentity`; anonymous → 401),
  replaces the caller's document wholesale (parameterized upsert).
  Responses are `Cache-Control: private, no-store`.

**Accounts.** Each signed-in viewer (the published app's Grok Build
identity — no app-level passwords) gets their own document above; the
client resolves its first boot in `src/lib/accounts.js`:

- **New account** (verified, no saved document): starts **empty** with a
  welcome panel offering collection/Letterboxd imports and manual add.
  The demo seed loads only from its explicit button (labelled sample
  data, clearable from Library) — never automatically, and a hosted
  share snapshot never becomes their landing either.
- **Anonymous** (public visit, no verified viewer): a sign-in landing —
  no one's collection and no seed presented as their own. Opening a
  shared-collection file works from there as the usual read-only guest
  view with its "Back to my collection" banner, which never writes.
- **Local-only** (static preview / no database): unchanged legacy
  behaviour (stored → hosted share → seed).

**Google sign-in (optional, public-link accounts).** On a public app the
platform sends no identity header for people, so visitors can also sign
in with Google: `GET /api/auth/google/login` (OAuth 2.0 + PKCE, signed
short-lived state cookie) → `GET /api/auth/google/callback` exchanges the
code server-side with `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` (bound as
app secrets; absent → login route 503s and the button stays hidden),
fetches the basic profile via userinfo, discards all Google tokens, and
sets our own signed httpOnly session cookie (30 days). The
`redirect_uri` is derived from the request host, overridable via
`GOOGLE_REDIRECT_URI` (used when Google's client validator will not
register the app's own host — e.g. a platform subdomain missing from
its Public Suffix List snapshot: register a bridge URL that 302s
code+state back to this host's callback instead; the PKCE cookie on
this host still binds the flow — a ready-made bridge lives in
[`../bridge/`](../bridge/README.md)). The signing key is
`SESSION_SECRET` when set, else a random key generated once and persisted
in `instance_keys` (`migrations/002_auth_keys.sql`) — never shipped or
supplied by hand. Identity resolution in `api/state.js`: valid Google
session (`google:<sub>` key) else Grok header else anonymous; `POST
/api/auth/google/logout` (same-origin only) clears the session. The
sign-in landing shows “Sign in with Google” only when configured, and
Google sessions get a header Sign out button.

Client sync (`src/main.js` storage adapter): load order is server DB →
existing localStorage (migrated up **once**, only when the server document
is empty **and** this browser has never synced (`brc.v1.dbMigrated`
unset) — a synced browser that signs in as a different viewer drops the
previous account's local copy instead of migrating it across; the local
copy is kept until the PUT answers 200, then marked). Afterwards
localStorage is the working
copy and each save pushes the whole document back, debounced (~600 ms),
with a “Saving… / Saved / Couldn't save — retrying…” indicator in the
header, retries on failure, and a flush when the tab hides. The guest
(shared-collection) view never syncs. Preview deployments are namespaced
(`preview:` key prefix) so they never write production rows.

Locally there is no published database: `npm run serve:db` serves the
build plus the same routes backed by PGlite (`.pglite/`, git-ignored) —
or Postgres when `DATABASE_URL` is set. The local viewer is **simulated**
(`cursor/identity.dev.js` — an invented “Dev Viewer”, not the owner);
only the published app has a real verified identity. `npm run build` runs
`scripts/migrate.mjs`, which applies `migrations/*.sql` to `DATABASE_URL`
under an advisory lock and skips cleanly when no URL is set.

## Run it

```bash
cd app
npm install
npm run dev      # http://localhost:5173 (static; localStorage-only mode)
npm run serve:db # after build: dist/ + /api/state on http://127.0.0.1:4318 (local PGlite database)
npm test         # unit tests (CSV/XLSX mapping, stats, seed privacy, database routes)
npm run build    # production build into dist/, then runs scripts/migrate.mjs (no-op without DATABASE_URL)
npm run preview  # serve the build on 127.0.0.1:4317
```

## Replace the demo data with your own collection

1. On blu-ray.com open **Collection → Export → Export as CSV instead** and save
   the file — any filename is fine.
2. In the app, go to **Settings → Imports → Your collection** (Library's
   **Import…** button takes you there), pick the file or drag & drop it
   anywhere on the page — a drop stages the file and opens its preview
   under Settings → Imports, importing nothing until you confirm.
   `.xlsx` spreadsheets work too.
3. Check the preview summary (titles parsed, rows skipped, unrecognized
   columns ignored, missing core columns), choose **Replace** or **Add**, and
   confirm. That’s it — your file replaces the demo.

No file handy? Press **“+ Add a title yourself”** in Library, use
“Start empty” on Home, or “Clear everything” — manual add/edit/delete all work
with no import at all.

## Import field mapping

Headers are matched case-insensitively, ignoring spaces/punctuation, so column
order and common renames are fine. Unknown columns are ignored and reported;
missing columns degrade gracefully. The recognizer also handles the known
blu-ray.com bug where the header omits `ASIN` but data rows contain it after
`EAN`, plus `,`/`;`/tab/pipe-delimited CSV.

| Canonical field | Accepted header names (examples) |
| --- | --- |
| Title | Title, Film, Name, Movie |
| Studio | Studio, Publisher, Label |
| Country | Country code, Country, Region |
| Film year | Year, Film year, Release year |
| Disc release date | Release date, Released |
| Genre | Genre, Category |
| Director | Director(s), Filmmaker |
| Runtime | Runtime, Running time, Duration |
| Format | Format, Media type |
| Cover | Cover URL, Poster, Image |
| Price | Price, Purchase price, Paid, Pris — any currency symbol/code (£, €, $, SEK, kr…) is stripped and only the number kept, never converted |
| Rating | Rating, My rating, IMDb rating (0–10 is halved to 0–5) |
| EAN / UPC / ASIN | EAN/Barcode, UPC, ASIN |
| Casing, Slipcover, Blu-ray/DVD discs, Digital copy, Date added, Watched, Comment, Retailer | same-named columns |
| TMDB / IMDb id | tmdbID, imdbID |

Format is taken from an explicit Format column when present, otherwise a
trailing ` 4K` means 4K UHD, a DVD-only row means DVD, and everything else is
Blu-ray — mirroring `src/br2lb/titles.py`.

**Exported `tmdbID`/`imdbID` CSVs** (the per-format files the collection
tracker exports, header `tmdbID,imdbID,Title,Year,Directors,Review`) are
detected by their headers and labelled “TMDB/IMDb export” in previews.
Every present column maps: ids and directors as named, `Year` is the film
year, and `Review` becomes the title's Comment. There is no price, Date
added, studio or format column in this shape, so the edition comes from
the **file name** (`4k`/`UHD` → 4K UHD, `bluray` → Blu-ray), ranked below
an explicit Format column and a title suffix but above disc inference.
A confidently-known format (column, suffix or file name) is an edition
key: the same film imported from both a Blu-ray file and a 4K file stays
two entries, and re-imports merge enrichment/notes into each edition
without ever clearing known data with blanks.

**Export:** Library → “Export collection as CSV”. Prices are left out entirely
unless you tick “Include purchase prices in export” for that download.
**Add mode** updates titles that are already present from the file's data
(purchase prices included) instead of skipping those rows; a title keeps its
original added date unless the file has a Date added for it, and blanks in the
file never erase data already in the app.

## “Last added” ordering rule

Home’s **“Last added to your collection”** (and Library’s “Last added to
collection” sort) orders by when a disc joined the collection, newest first —
never by disc release date:

1. A parseable **Date added** from the import file (or typed when editing) wins.
2. Otherwise the internal `addedAt` timestamp is used, stamped at import or manual-add time and persisted with the entry.
3. Re-imports/replacements never bump a known title (same EAN/UPC/ASIN or title+studio+release key): without a Date added in the new file it keeps its original `addedAt`. Editing a title also keeps its original join date unless you change Date added itself.
4. Titles with neither date simply don’t appear in “Last added” (the demo seed has Date added for 168 of 169 titles).

A separate **“Newest disc releases”** group on Home ranks by disc Release date, so the two can’t be confused.

## Imports (all on the Settings page)

Everything is imported under **Settings → Imports** and nowhere else:
your collection file, Letterboxd data, and a friend's shared collection.
Library/Stats carry only an **Import…** navigation button. Files are
routed by content (never by filename alone), dropped files anywhere stage
a preview in Settings and import nothing until confirmed, and parsing is
entirely local. Selecting or dropping **several files at once** — a mix of
collection and Letterboxd files is fine — opens one **batch preview**
listing each file's detected type, row counts, matched counts, warnings
and profile overlaps; untick files to deselect them, malformed/unknown
files are listed with their reason and skipped without blocking the rest,
and one action applies everything selected with a single summary. A
Letterboxd export `.zip` behaves exactly like selecting its CSVs together.

**Re-imports never lose data.** Both Replace and Add modes upsert: a row
matched to a title you already have merges into it — the file wins only
where it actually has a value, and blanks/absent columns never erase TMDB
enrichment (poster, genres, film year, **runtime**, directors, TMDB id),
personal notes, letterboxd/manual ratings, favourites, category
memberships, or the original added date. Matching tolerates drift between
exports (EAN present in one file but not another, "June 6 2022" vs
"2022-06-06", casing, " 4K" suffixes). If localStorage fills up, a banner
says so instead of failing silently.

### Library price sorting

When **Show prices** is on (Settings), sortable by **Price · low to high**
or **high to low** — plain numeric order (currencies disregarded, never
converted), titles without a price last in both directions, title as
tiebreak. The options are disabled (with a hint) while prices are hidden
or in a guest view, and a persisted price sort falls back to Title
automatically, so ordering never leaks relative prices. The sort persists
with the Library view.

## Letterboxd import

Under **Settings → Imports → Letterboxd** you can import any combination
of `diary.csv`, `watched.csv`, `watchlist.csv`, `ratings.csv`,
`reviews.csv`, `profile.csv`, or the full export `.zip` (each recognised
by its columns; a misnamed file still lands in the right dataset, and the
filename breaks ties where headers are identical). Saving replaces only
the datasets in that import; each dataset can be cleared separately. Only
profile.csv's Favorite Films links are read from that file. Matching
prefers TMDB id, then normalized title + film year (a known different year
never matches — remakes stay in the gap list), then Letterboxd URI/slug;
trailing format tokens ("4K", "Ultra HD", "(4K)", "Blu-ray") are stripped
for this film-level matching only — collection identity still distinguishes
editions by their own identifiers/discs. Titles differing only by a generic
subtitle (“F1” vs “F1: The Movie”) also match via the shared
translation-equivalence stage, under the same year rules.

**Hard rule — Letterboxd never overwrites collection data.** Letterboxd
is a logging platform, so an import writes only to (a) the separate
Letterboxd store (raw logs, matches, aggregates), (b) the personal
rating + provenance described just below, (c) Favourites membership from
`profile.csv` only, and (d) the derived gap lists. It never changes a
title's name, years, format, studio, country, runtime, genres, directors,
cover/TMDB fields, price, added date, personal note or categories — even
when a Letterboxd variant differs; differing values are match signals
only, and unmatched variants land in the Stats gap lists. Guard tests
(`tests/letterboxd-guard.test.mjs`) pin this with conflicting fixtures.

**Star ratings update “My rating”.** On import, matched owned titles get
their personal rating from Letterboxd stars with this precedence: the
latest dated **diary** rating wins, then **ratings.csv** (latest dated),
then **reviews.csv**. Unrated entries never clear a rating. Letterboxd
stars are 0.5–5 and the app's canonical rating scale is already 0–5 in
0.5 steps, so they map 1:1. Provenance is stored per title
(`ratingSource`: `letterboxd` | `manual` | `csv-import`, plus date);
cards show "(from Letterboxd)" next to the stars. A **manual** rating
edit wins over collection CSVs and stands until the next Letterboxd
import refreshes it; a collection CSV rating only lands on titles with
no letterboxd/manual rating. Clearing a Letterboxd dataset does not
revert ratings already copied.

Stats → Letterboxd shows per-dataset results (watches, owned vs not-owned
watchlist, favourites owned/not-owned, ratings distribution, reviews)
recomputed whenever the collection changes — buying a watchlisted title
flips it to owned automatically. The privacy disclaimer about Letterboxd
data lives **only** in that Stats section; Home shows the summary stats
(without disclaimer text) subject to the section/stat toggles. Shares
carry Letterboxd aggregates only when opted in (never raw logs or review
text); “My rating” itself is personal taste data and travels with the
title's rating in share snapshots like any other rating.

Favourites start **empty** — no titles are ever auto-selected (including on demo
reset); star anything yourself. Home’s suggestion groups (incl. the prominent
**Box sets** group, biggest by disc count then title) are suggestions only.

## Demo seed

`src/seed.json` is generated from a blu-ray.com export by
`tools/build_seed.py` (repo root): prices dropped, then film year/genre/
runtime/director enriched from the repo’s TMDb cache for single-film discs
only (box sets are left blank rather than guessed; disc release dates are kept
separate from film years). Covers are baked only from honest sources, in
priority order: a cover/poster URL column on the export row, then a cached
movie's `poster_path`, then a cached TMDB collection's `poster_path` (image
URL `https://image.tmdb.org/t/p/w500<poster_path>`). The repo cache currently
stores no poster paths, so seeded covers start empty until the cache records
them — runtime TMDB enrichment (below) can fill them in the browser instead.
Regenerate with:

```bash
python3 tools/build_seed.py path/to/export.csv
```

## TMDB enrichment (optional, your own credential)

Settings tab → **TMDB enrichment**: paste either credential from
**themoviedb.org → Settings → API** — the v4 **Read Access Token** (the long
value starting `eyJ…`, listed under “API Read Access Token”) or the v3
**API Key** (32 characters, listed under “API Key”). The format is
auto-detected (v4 sent as `Authorization: Bearer`, v3 as `?api_key=`), paste
whitespace is trimmed, and saving validates with a cheap authenticated call
(`/configuration`) that surfaces the real failure (401 invalid credential,
network unreachable, too short/empty). The credential is stored only in this
browser (`localStorage` `brc.v1.tmdbToken`), sent only to
`api.themoviedb.org`, and never appears in exports or share files.

**Enrich collection from TMDB** walks the collection politely — sequential
requests with ~260 ms pacing, backoff on 429, a Cancel button — and fills
only missing fields. Results are cached in `localStorage` (and synced into your private database document when published)
(`brc.v1.tmdbCache`) **after every title** (by TMDB id, by search key incl.
negatives/suggestions/decisions, by collection, by IMDb id; no TTL), so a
second run on the same collection makes **zero** TMDB requests and
re-importing a CSV never loses enrichment (see Imports above). **Clear TMDB
cache** is the only thing that forces a refetch.

### Exactly what comes from TMDB

| Endpoint | TMDB field | Stored as | Shown as |
|---|---|---|---|
| `GET /movie/{id}` | `id` | `entry.tmdbId` | match provenance line on cards |
| `GET /movie/{id}` | `poster_path` | `entry.cover` (w500 URL) | cover image |
| `GET /movie/{id}` | `genres[].name` | `entry.genres` | genre chips |
| `GET /movie/{id}` | `runtime` | `entry.runtime` | runtime |
| `GET /movie/{id}/credits` | crew with `job == "Director"` (`name`) | `entry.director` (joined ", ") | director line |
| `GET /movie/{id}` | `release_date` | `entry.year` (**year only**) | film year |
| `GET /movie/{id}` | `vote_average` | `entry.tmdbVoteAverage` | "TMDB rating: x/10" — **never** My rating |
| `GET /movie/{id}` | `vote_count` | `entry.tmdbVoteCount` | "(N votes)" next to TMDB rating |
| `GET /search/collection` / `GET /collection/{id}` | `id`, `name`, `poster_path` | collection cache; `poster_path` → `entry.cover` | box-set cover |
| `GET /search/movie`, `GET /find/{imdb_id}` | `id`, `title`, `original_title`, `release_date`, `poster_path`, `vote_count`, `popularity` | scoring/suggestion cache only | match source/signals; suggestion thumbnails |

Cached but **not applied to entries** (kept in the by-id cache record
only): TMDB `title`, `original_title`, `overview`, `belongs_to_collection`
name/poster. Not used anywhere: cast, backdrop, homepage; popularity is
used only as a transient ranking tie-break and is never stored. **Hard rule:** TMDB scores never populate the
personal rating (`entry.rating` / “My rating” comes only from manual
edits, collection CSV ratings, or Letterboxd stars; `ratingSource` is
never `"tmdb"`). The demo seed likewise carries no TMDB-derived personal
ratings (all 169 seeded ratings are empty).

### Matching: scored, four tiers

Candidates are scored on every available signal — normalized title
(exact 40 / subtitle-or-very-similar 25 / partial 10; edition words and
trailing format tokens stripped, `original_title` counts as exact),
film year (exact +25, ±1 +18, 2–5y −5, >5y veto; **entry.year only** —
the disc release year is never used as the film year, but a Letterboxd
year/title hint for the title counts when imported), runtime
(≤2 min +15 … >15 min −10), director (exact +15 / surname +8, credits
fetched for the top 2 only), genres (+5 each, max +10; details fetched
for the top 3 only). `vote_count`/`popularity` are tie-breaks only,
except the **dominance rule** (mirroring the Python `br2lb` matcher):
inside the exact-title pool, a sole candidate — or one with
≥ max(50, 10× the runner-up's) votes — auto-matches even on title alone,
as does an exact title with exact/±1 film year. A stored TMDB id or IMDb
id (`/find/{external_source=imdb_id}`) bypasses search entirely; UPC/EAN
are never sent to TMDB (local dedupe only).

Tiers: **auto** (score ≥60 with margin, exact±1yr title, or dominance) is
applied and cached; **suggestion** (medium) is cached and listed in
Settings with poster/score/signals for one-click **Confirm/Reject** (bulk
Confirm all / Reject all too) — decisions persist and win over future
auto-matching and re-imports; **unmatched** records why (no TMDB title
found / only dissimilar titles / film-year conflicts), and the enrichment
summary reports counts **by reason** in plain language so the unmatched
number is never a mystery. Per-title provenance shows on cards as a
concise `TMDB match: <tier> (<signals>)` label (e.g. `high (title + year)`;
the TMDB score itself is labelled simply `TMDB rating: x/10`); a TMDB ID
can also be set by hand there. With no credential saved, everything works
exactly as before.

Last, below suggestions, a **guessed-by-title** fallback: when nothing
confident or suggestible matched but the title search returned
candidates, the most popular candidate (popularity, then votes) is
applied fill-missing-only and flagged everywhere it appears — red border
plus a red **“Guessed by Title”** banner (`matchSource:
guessed-title-only`, `matchConfidence: guessed`, signals `["title"]`).
The title dialog offers **Change match** (correct the TMDB ID) and
**Reject match** (removes exactly the guessed fill and remembers the
title as decided-unmatched, so re-enrichment never re-guesses). Zero
candidates still means honestly unmatched. In an offline simulation of
the 169-title seed against the build-time TMDB cache this tier changes
nothing (126 matched, 2 suggested, 40 no-candidates unmatched, 0
guessed) because every unmatched seed title has no candidate in that
pool; live searches will guess for plain titles that return candidates.

**Title translation.** Matching also treats titles that differ only by a
generic subtitle as equivalent — `F1` ≡ `F1: The Movie` ≡ `F1: The Film`
(final example handled in either direction) — scored as a strong title
signal (internal provenance `translatedTitle`; the card label stays
terse, e.g. `TMDB match: high (title + year)`). When a plain search
finds nothing scoreable, expansion retries are searched once each
(`F1` → `F1: The Movie`, `F1: The Film`; a subtitle-carrying query tries
its pre-colon short form), year-filtered first, and the outcome is
cached under the plain title key so re-runs make no requests. Chapter /
part / numbered subtitles are **never** stripped (`Chapter One` ≠
`Chapter Two`, and a bare title does not match a chaptered sequel on
equivalence alone), and the >5-year veto still blocks remakes. The
guessed tier remains below translator-assisted matches. The same
generic-subtitle equivalence is shared by Letterboxd matching in
`matchWatches` (same year rules; collection titles never change).

**Learned aliases & cross-import signals.** Every user-confirmed match
(suggestion confirm, manual TMDB ID in the editor, review-queue accept)
stores a normalized-title → tmdbId alias (including the
subtitle-equivalence key, e.g. `F1` → the `F1: The Movie` id); later
copies of the same normalized title auto-apply from cache with no
search requests, unless the cached release year conflicts by >5 years
(a same-title remake). A learned subtitle-addition pattern also makes
expanded-variant searches run before the unfiltered retry for other
short titles — acceptance still needs scoring corroboration. Letterboxd
matches lend their film year and Name variant to TMDB search/scoring
for the collection copy (diary/watched/ratings/reviews, in that order)
when the collection has no film year — as match signals only; the disc
release date is still never a film year, and Letterboxd remains a
read-only overlay. When the collection knows a director, top-3
candidates' credits are checked: a confirmed director mismatch costs
20 points so a popular wrong film cannot win on votes alone. The
enrichment summary breaks matches down by ID / learned alias /
multi-signal, with guessed counted separately. (Seed simulation vs the
build-time cache pool after these changes: 126 matched (by ID in the
offline pool), 3 suggested, 39 unmatched, 0 guessed, 0 alias — the
expansion moved one title from no-candidates into suggestions; alias
and Letterboxd-signal paths need real user data to engage.)

**Review queue.** Library → **Review matches** (also linked from the
Stats enrichment summary, and a **Needs review** filter) opens one
decision queue for every guessed, suggested and
unmatched-with-candidates title: your title beside up to three TMDB
candidates with terse `TMDB match: <tier> (<signals>)` labels, manual
TMDB-ID entry and title search. Keyboard: ←/→ candidate, ↑/↓ item,
Enter/Y accept, N reject (decided-unmatched, remembered across
re-imports), ? help. **Confirm all guessed** and a score-threshold
slider with a live count bulk-apply decisions; user-decided titles are
never in the queue and never touched. Accepts save immediately,
upgrade provenance (banner clears), and teach the alias store.

## Covers

Cards render real cover art when a title has one — lazy-loaded `<img>` with
the title as alt text and the generated placeholder behind it; a broken URL
removes the image and falls back to the placeholder (no broken-image icons),
with a 2:3 slipcover-style crop. Sources, in priority order: an imported
Cover/Poster URL column, the build-time seed baking above, runtime TMDB
enrichment, or a Cover URL typed in the edit dialog. Nothing is scraped or
hotlinked from blu-ray.com.

When no poster exists (or fails to load) a **generative cover** is drawn
in code (`src/lib/coverArt.js`, deterministic per title — the same title
renders the same cover on every device and in shared views, with no
image data stored). It describes the item at a glance: full title in
wrapped type, film year (a disc year is labelled “Disc YYYY” when no film
year is known), primary genre, director and studio small print, over a
layered gradient + SVG motif tinted by genre family and decade (lightest
stops stay dark enough for AAA white-text contrast). Box sets get a
stacked-spines graphic whose spine count reflects the disc count
(capped at 8, with a `+N` overflow) plus an “N-disc box set” /
“N-film collection” label. The format badge and the red Guessed-by-Title
banner overlay generated covers exactly as they overlay real posters.

## Home layout, favourites & categories

Home's **Customize Home** panel (the primary place for this; Settings holds
global preferences only) toggles each Home section — stat chips, Favourites,
custom categories, Box sets, Last added, Newest disc releases, other
suggestion groups, Letterboxd panel — persisted, with defaults showing
everything currently shown. On the Stats page each stat block/chip likewise
has a **Show on Home** toggle controlling the matching Home chip (Letterboxd
stats follow the same pattern). The star on any card is a favourites-only
quick toggle; **Add to** (on Library/Home cards and in the edit dialog) also
manages Favourites and your own custom categories — create, rename, delete,
persisted, with membership keyed by the stable title key so it survives
re-import; deleting a category never deletes titles. Per-title personal notes
(“My note: why I bought it / why I like it”) edit from the dialog, show on
cards when present, persist locally, and round-trip through CSV export as
the **My note** column — deliberately distinct from blu-ray.com's own
**Comment** column, which stays `Comment`.

## Profile picture

The Home profile header is the one place for the owner's picture: click
the header avatar (or **Edit profile**) to open the profile form, which
offers an image upload (validated ≤2 MB *before* resizing, then drawn to
canvas at max 512 px and stored as a JPEG data URL), a paste-a-link
option (http(s) URLs only), and **Remove** back to the initials derived
from the display name. A broken link falls back to the initials instead
of showing a broken-image icon. The picture lives in the profile state,
so it persists in the private database document like everything else,
survives reloads and re-imports, and travels inside share snapshots so
friends see it too. The demo seed has no picture (initials placeholder);
guests see the picture read-only.

## Share with friends

Settings tab → **Share with friends** (also Home → **Share**): a live preview
of exactly what friends will see, with toggles for purchase prices (locked
off unless “Show prices” is on; excluded/stripped by default), personal
notes & comments (included by default, clearly labelled), and a Letterboxd
summary (off by default; aggregates only — the raw watch log is never
exported). **Download share edition (.json)** writes a self-contained
snapshot (`kind: "bluray-share"`, `version: 1`): owner profile, titles with
enrichment already merged in (friends need no TMDB key and the app makes no
TMDB fetches), favourites order, custom categories + memberships, Home
section/stat visibility, and the currency display setting. The TMDB token is
never in a share file.

A friend opens the file via **Settings → Imports → Open a shared
collection…** for a read-only guest view (banner: “Back to my collection”)
that never overwrites their own
local collection. Or the owner drops the file in as `app/src/share.json`
before publishing: the hosted app then boots straight into the shared
collection (fallback chain: your saved collection → `share.json` → demo
seed), so friends opening the published link see the owner's collection, not
the demo. Whether the published app is private, team-only, or public is
still the owner's choice in the publish dialog — unchanged.
