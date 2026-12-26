// Generative placeholder cover (src/lib/coverArt.js): deterministic,
// descriptive (title/year/format/studio/director), box-set aware.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  boxSetMeta, generatedCoverModel, generatedCoverSVG, parseFilmCount, spineStyles, whiteContrastOnHsl,
} from "../src/lib/coverArt.js";

const film = (over = {}) => ({
  title: "Arrival", filmTitle: "Arrival", year: 2016, releaseYear: 2017,
  format: "Blu-ray", studio: "Paramount", director: "Denis Villeneuve",
  genres: ["Drama", "Science Fiction"], discs: { bluray: 1, dvd: 0, digital: 0 }, ...over,
});

test("deterministic: same title + data always yields the same cover model", () => {
  const a = generatedCoverModel(film());
  const b = generatedCoverModel(film());
  assert.deepEqual(a, b);
  // Same title + genre family always yields the same palette, even when
  // small-print fields change.
  const renamed = generatedCoverModel(film({ studio: "Other" }));
  assert.equal(renamed.h1, a.h1);
  assert.equal(renamed.pattern, a.pattern);
});

test("describes the item: full title, film year, genre, director, studio", () => {
  const m = generatedCoverModel(film());
  assert.equal(m.title, "Arrival");
  assert.equal(m.yearLabel, "2016");
  assert.equal(m.yearKind, "film");
  assert.equal(m.director, "Denis Villeneuve");
  assert.equal(m.studio, "Paramount");
  assert.equal(m.format, "Blu-ray");
  assert.ok(m.genre, "primary genre present");
  assert.equal(m.box.isBoxSet, false);
  assert.equal(m.box.label, "");
});

test("disc year is labelled honestly when the film year is unknown", () => {
  const m = generatedCoverModel(film({ year: null, releaseYear: 2024 }));
  assert.equal(m.yearLabel, "Disc 2024");
  assert.equal(m.yearKind, "disc");
  const none = generatedCoverModel(film({ year: null, releaseYear: null }));
  assert.equal(none.yearLabel, "");
});

test("22-disc box set: label, capped spines and +N overflow", () => {
  const m = generatedCoverModel(film({
    title: "The Complete Collection (22 discs)", filmTitle: "The Complete Collection",
    discs: { bluray: 22, dvd: 0, digital: 0 }, genres: ["Action"],
  }));
  assert.equal(m.box.isBoxSet, true);
  assert.equal(m.box.discs, 22);
  assert.equal(m.box.label, "22-disc box set");
  assert.equal(m.box.spineCount, 8, "spines capped at 8");
  assert.equal(m.box.extraSpines, 14);
  assert.equal(spineStyles(m).length, 8);
});

test("film-count wording gives an N-film collection label", () => {
  assert.equal(parseFilmCount("Some Saga: The 12-Film Collection"), 12);
  assert.equal(parseFilmCount("A Trilogy"), 3);
  assert.equal(parseFilmCount("Arrival"), null);
  const meta = boxSetMeta({ title: "The 9-Film Collection", discs: { bluray: 9, dvd: 0, digital: 0 } });
  assert.equal(meta.label, "9-disc box set");
  assert.equal(meta.sublabel, "9-film collection");
});

test("box set by title wording without disc counts invents no count", () => {
  const meta = boxSetMeta({ title: "Ultimate Collection", discs: { bluray: 0, dvd: 0, digital: 0 } });
  assert.equal(meta.isBoxSet, true);
  assert.equal(meta.label, "Box set");
});

test("genre palettes steer hues; unknown genre falls back to title hash", () => {
  const horror = generatedCoverModel(film({ genres: ["Horror"] }));
  const comedy = generatedCoverModel(film({ genres: ["Comedy"] }));
  assert.notEqual(horror.h1, comedy.h1);
  assert.ok(horror.h1 >= 250 && horror.h1 <= 285, `horror hue ${horror.h1} in purple range`);
});

test("contrast: white title text reaches AAA (>= 7:1) on both gradient stops for every hue", () => {
  const m = generatedCoverModel(film());
  for (let h = 0; h < 360; h += 5) {
    assert.ok(whiteContrastOnHsl(h, m.s1, m.l1) >= 7, `hue ${h} light stop ${whiteContrastOnHsl(h, m.s1, m.l1).toFixed(2)}`);
    assert.ok(whiteContrastOnHsl(h, m.s2, m.l2) >= 7, `hue ${h} dark stop`);
  }
});

test("SVG motif is deterministic per title and differs across seeds", () => {
  const a = generatedCoverModel(film());
  const b = generatedCoverModel(film({ title: "Whiplash", filmTitle: "Whiplash" }));
  assert.equal(generatedCoverSVG(a), generatedCoverSVG(generatedCoverModel(film())));
  assert.ok(generatedCoverSVG(a).startsWith("<svg"));
  assert.ok(generatedCoverSVG(a) !== generatedCoverSVG(b) || a.pattern === b.pattern);
  assert.ok([0, 1, 2, 3].includes(a.pattern));
});

test("Box sets subheading is the concise ordering + star line; other suggestion groups have no hint", async () => {
  const { readFileSync } = await import("node:fs");
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const BOX_HINT = "Biggest sets by disc count, then title. Star one to add it to favourites.";
  assert.ok(main.includes(`"${BOX_HINT}"`), "exact Box sets subheading present");
  assert.ok(!main.includes("Studios in this selection"), "box-set studios/year summary gone");
  assert.ok(!main.includes("Suggestions only — star one"), "suggestions disclaimer gone");
  assert.ok(!main.includes("From your Rating column — star one"), "other group hints gone");
  assert.ok(!main.includes("make an evening of it"), "longest-films hint gone");
  assert.ok(main.includes('group("Box sets", s.boxSets, "boxSets", "Biggest sets'), "Box sets group keeps its ordering-rule subheading");
});

test("card template: generated cover replaces the monogram, real poster still layered first", async () => {
  const { readFileSync } = await import("node:fs");
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.ok(main.includes("data-gen-cover"), "generated cover rendered");
  assert.ok(main.includes("gen-cover-title"), "full title typography");
  assert.ok(main.includes("gen-cover-spines"), "box-set spines");
  assert.ok(!main.includes("poster-initials"), "no double-letter monogram remains");
  assert.ok(!main.includes("poster-title"), "old bottom-strip title removed");
  assert.ok(main.indexOf("${generatedCoverHTML(e)}") < main.indexOf('class="cover"'), "real poster layered above generated art");
});
