// Profile picture helpers (pure; canvas resizing lives in main.js).
// An avatar is either "" (initials placeholder), a resized data: URL from
// an uploaded photo, or an http(s) URL the owner pasted. It persists inside
// the profile object — so it syncs to the database document with everything
// else and rides along in share snapshots (friends see the same picture).
export const AVATAR_MAX_DIMENSION = 512;
export const AVATAR_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const AVATAR_MAX_DATA_URL_CHARS = 600_000;
export const AVATAR_JPEG_QUALITY = 0.85;

export function avatarInitials(name) {
  const words = String(name || "?")
    .split(/[^A-Za-z0-9À-ÖØ-öø-ÿ]+/)
    .filter(Boolean);
  const meaningful = words.filter((w) => !/^(the|a|an)$/i.test(w));
  const pick = (meaningful.length ? meaningful : words).slice(0, 2);
  return pick.map((w) => w[0].toUpperCase()).join("") || "?";
}

export function validateAvatarFile(file) {
  if (!file) return { ok: false, error: "Choose an image file first." };
  if (typeof file.type === "string" && file.type !== "" && !file.type.startsWith("image/")) {
    return { ok: false, error: "That file is not an image — choose a JPG, PNG, WebP or GIF photo." };
  }
  if (typeof file.size === "number" && file.size > AVATAR_MAX_FILE_BYTES) {
    return {
      ok: false,
      error: `That image is ${(file.size / 1048576).toFixed(1)} MB — please choose one under 2 MB (it gets resized to fit).`,
    };
  }
  return { ok: true };
}

/** Returns the normalized http(s) URL, "" for empty input, null when invalid. */
export function normalizeHttpUrl(value) {
  const s = String(value ?? "").trim();
  if (s === "") return "";
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** Keeps only avatars the app may store/share: bounded image data URLs or http(s) URLs. */
export function sanitizeAvatar(value) {
  const s = typeof value === "string" ? value.trim() : "";
  if (s === "") return "";
  if (/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(s)) {
    return s.length <= AVATAR_MAX_DATA_URL_CHARS ? s : "";
  }
  return normalizeHttpUrl(s) || "";
}

export function avatarKind(value) {
  const s = typeof value === "string" ? value.trim() : "";
  if (s === "") return "none";
  return s.startsWith("data:image/") ? "data" : "url";
}
