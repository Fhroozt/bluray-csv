import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

test("Show prices lives only in Settings, not in the header/main UI", () => {
  const occurrences = html.split('id="show-prices"').length - 1;
  assert.equal(occurrences, 1);
  const header = html.slice(0, html.indexOf("</header>"));
  assert.ok(!header.includes("show-prices"), "show-prices must not be in the header");
  assert.ok(!header.includes("price-toggle"), "price toggle markup must not be in the header");
  const panelStart = html.indexOf('id="settings-panel"');
  const panelEnd = html.indexOf("</section>", panelStart);
  const panel = html.slice(panelStart, panelEnd);
  assert.ok(panel.includes('id="show-prices"'), "show-prices must be inside the Settings panel");
  assert.ok(panel.indexOf('id="show-prices"') < panel.indexOf('id="currency-select"'), "toggle sits next to (before) the currency selector");
  assert.ok(panel.includes("Settings") || panel.includes("Show prices"));
});

test("Settings panel keeps the no-conversion help text", () => {
  assert.ok(html.includes("no conversion is ever applied"));
});
