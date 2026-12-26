# Blu-ray collection web app

A client-side collection explorer with three tabs — **Home** (your favourites),
**Library** (searchable/filterable collection), and **Stats** — built on top of
the same blu-ray.com exports the `br2lb` pipeline in this repo consumes.

Everything lives in the browser (`localStorage`). There is no server and no
account. Purchase prices are **hidden by default everywhere** (Home, Library,
Stats, exports) behind the “Show prices” switch in Settings; when shown they
are summed as plain numbers with currencies disregarded. The demo seed ships
with all prices stripped. **Settings** (gear button in the header) lets you pick
the display currency (SEK default, plus EUR, USD, GBP, DKK, NOK, CHF, JPY, AUD,
CAD; persisted in localStorage): amounts are formatted with
`Intl.NumberFormat` in that currency, but never converted — any currency in an
imported file is stripped on import and sums stay the plain numbers.

## Run it

```bash
cd app
npm install
npm run dev      # http://localhost:5173
npm test         # unit tests (CSV/XLSX mapping, stats, seed privacy)
npm run build    # production build into dist/
npm run preview  # serve the build on 127.0.0.1:4317
```

## Replace the demo data with your own collection

1. On blu-ray.com open **Collection → Export → Export as CSV instead** and save
   the file — any filename is fine.
2. In the app, go to **Library → Import your collection**, pick the file or
   drag & drop it anywhere on the page. `.xlsx` spreadsheets work too.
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
| Price | Price, Purchase price, Paid |
| Rating | Rating, My rating, IMDb rating (0–10 is halved to 0–5) |
| EAN / UPC / ASIN | EAN/Barcode, UPC, ASIN |
| Casing, Slipcover, Blu-ray/DVD discs, Digital copy, Date added, Watched, Comment, Retailer | same-named columns |
| TMDB / IMDb id | tmdbID, imdbID |

Format is taken from an explicit Format column when present, otherwise a
trailing ` 4K` means 4K UHD, a DVD-only row means DVD, and everything else is
Blu-ray — mirroring `src/br2lb/titles.py`.

**Export:** Library → “Export collection as CSV”. Prices are left out entirely
unless you tick “Include purchase prices in export” for that download.

## “Last added” ordering rule

Home’s **“Last added to your collection”** (and Library’s “Last added to
collection” sort) orders by when a disc joined the collection, newest first —
never by disc release date:

1. A parseable **Date added** from the import file (or typed when editing) wins.
2. Otherwise the internal `addedAt` timestamp is used, stamped at import or manual-add time and persisted with the entry.
3. Re-imports/replacements never bump a known title (same EAN/UPC/ASIN or title+studio+release key): without a Date added in the new file it keeps its original `addedAt`. Editing a title also keeps its original join date unless you change Date added itself.
4. Titles with neither date simply don’t appear in “Last added” (coverage is shown in the section hint; the demo seed has Date added for 168 of 169 titles).

A separate **“Newest disc releases”** group on Home ranks by disc Release date, so the two can’t be confused.

## Letterboxd diary import

In **Stats → Letterboxd** you can import a Letterboxd `diary.csv` / `ratings.csv`
(or the official export `.zip`, from which `diary.csv` is read) via picker or
drag-&-drop. Parsing is entirely local (nothing is uploaded); the raw watch log
plus computed matches are kept in `localStorage` under `brc.v1.letterboxd`, clearable
with the **Clear Letterboxd data** button. Matching prefers TMDB id, then normalized
title + film year (a known different year never matches — remakes stay unmatched
for the gap list), then Letterboxd URI slug; matches are read-only and never
overwrite collection fields. Stats shows watches logged, date span, owned watches,
% of collection watched, most-watched owned titles, average rating given, last
watched owned title, and a ranked **“Watched often but not in your collection”** gap
list. A compact version appears on Home once a diary is imported.

Favourites start **empty** — no titles are ever auto-selected (including on demo
reset); star anything yourself. Home’s suggestion groups (incl. the prominent
**Box sets** group, biggest by disc count then title) are suggestions only.

## Demo seed

`src/seed.json` is generated from a blu-ray.com export by
`tools/build_seed.py` (repo root): prices dropped, then film year/genre/
runtime/director enriched from the repo’s TMDb cache for single-film discs
only (box sets are left blank rather than guessed; disc release dates are kept
separate from film years). Regenerate with:

```bash
python3 tools/build_seed.py path/to/export.csv
```
