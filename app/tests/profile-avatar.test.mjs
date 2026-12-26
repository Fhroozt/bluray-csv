// Profile picture helpers + share-snapshot round-trip (synthetic values only).
import test from "node:test";
import assert from "node:assert/strict";
import {
  AVATAR_MAX_DATA_URL_CHARS,
  avatarInitials,
  normalizeHttpUrl,
  sanitizeAvatar,
  validateAvatarFile,
} from "../src/lib/profile.js";
import { buildShareSnapshot, parseShareSnapshot } from "../src/lib/share.js";

const DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEB";
const DATA_URL_LONG = "data:image/png;base64," + "A".repeat(AVATAR_MAX_DATA_URL_CHARS + 10);

test("avatarInitials: name, two names, leading article, empty", () => {
  assert.equal(avatarInitials("Fhroozt"), "F");
  assert.equal(avatarInitials("Henrik Johansson"), "HJ");
  assert.equal(avatarInitials("The Matrix"), "M");
  assert.equal(avatarInitials(""), "?");
  assert.equal(avatarInitials(undefined), "?");
});

test("validateAvatarFile: missing, non-image and oversize are friendly errors", () => {
  assert.equal(validateAvatarFile(null).ok, false);
  assert.match(validateAvatarFile(null).error, /choose an image/i);
  const text = validateAvatarFile({ type: "text/plain", size: 100 });
  assert.equal(text.ok, false);
  assert.match(text.error, /not an image/i);
  const big = validateAvatarFile({ type: "image/png", size: 3 * 1024 * 1024 });
  assert.equal(big.ok, false);
  assert.match(big.error, /under 2 MB/);
  assert.equal(validateAvatarFile({ type: "image/png", size: 500_000 }).ok, true);
  assert.equal(validateAvatarFile({ type: "image/webp", size: 10 }).ok, true);
});

test("normalizeHttpUrl: http(s) only", () => {
  assert.equal(normalizeHttpUrl("https://example.org/a.jpg"), "https://example.org/a.jpg");
  assert.equal(normalizeHttpUrl(" http://example.org/a.jpg "), "http://example.org/a.jpg");
  assert.equal(normalizeHttpUrl(""), "");
  assert.equal(normalizeHttpUrl("ftp://example.org/a.jpg"), null);
  assert.equal(normalizeHttpUrl("javascript:alert(1)"), null);
  assert.equal(normalizeHttpUrl("not a url"), null);
  assert.equal(normalizeHttpUrl("/local/path.jpg"), null);
});

test("sanitizeAvatar: bounded data URLs and http(s) pass; everything else drops", () => {
  assert.equal(sanitizeAvatar(DATA_URL), DATA_URL);
  assert.equal(sanitizeAvatar("https://example.org/p.png"), "https://example.org/p.png");
  assert.equal(sanitizeAvatar(DATA_URL_LONG), "");
  assert.equal(sanitizeAvatar("data:text/html;base64,PHNjcmlwdD4="), "");
  assert.equal(sanitizeAvatar("javascript:alert(1)"), "");
  assert.equal(sanitizeAvatar(undefined), "");
  assert.equal(sanitizeAvatar(42), "");
});

const stateWith = (avatarUrl) => ({
  profile: { name: "Test Owner", tagline: "hi", avatarUrl },
  entries: [],
  favouriteIds: [],
  categories: [],
  categoryMembers: {},
  homeSections: {},
  statVis: {},
  currency: "SEK",
  showPrices: false,
});

test("share snapshot round-trip carries the avatar (data URL and http URL)", () => {
  for (const avatarUrl of [DATA_URL, "https://example.org/me.jpg"]) {
    const snapshot = buildShareSnapshot(stateWith(avatarUrl));
    assert.equal(snapshot.profile.avatarUrl, avatarUrl);
    const parsed = parseShareSnapshot(JSON.parse(JSON.stringify(snapshot)));
    assert.equal(parsed.profile.avatarUrl, avatarUrl);
  }
});

test("share snapshot omits absent/oversized avatars and never leaks the token key", () => {
  assert.equal(buildShareSnapshot(stateWith("")).profile.avatarUrl, "");
  assert.equal(buildShareSnapshot(stateWith(DATA_URL_LONG)).profile.avatarUrl, "");
  const snapshot = buildShareSnapshot({ ...stateWith(DATA_URL), tmdbToken: "should-not-travel" });
  assert.equal(JSON.stringify(snapshot).includes("should-not-travel"), false);
  assert.equal(JSON.stringify(snapshot).includes("tmdbToken"), false);
});
