// User-created categories/lists. Pure helpers, DOM-free and unit-tested.
// Membership is keyed by each entry's stable dedupe key (EAN/UPC/ASIN, else
// title+studio+release) so it survives re-imports even if an entry id changes.

export function makeCategoryId(name, existing = []) {
  const base = String(name || "category").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "category";
  let id = base;
  let n = 2;
  const taken = new Set(existing.map((c) => c.id));
  while (taken.has(id)) id = `${base}-${n++}`;
  return id;
}

export function validateCategoryName(name, existing = [], excludeId = null) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return { ok: false, error: "Name cannot be empty." };
  const clash = existing.some((c) => c.id !== excludeId && c.name.toLowerCase() === trimmed.toLowerCase());
  if (clash) return { ok: false, error: `A category named “${trimmed}” already exists.` };
  return { ok: true, name: trimmed };
}

export function createCategory(name, existing = []) {
  const v = validateCategoryName(name, existing);
  if (!v.ok) return { error: v.error };
  return { category: { id: makeCategoryId(v.name, existing), name: v.name } };
}

export function renameCategory(categories, id, name) {
  const v = validateCategoryName(name, categories, id);
  if (!v.ok) return { error: v.error };
  return { categories: categories.map((c) => (c.id === id ? { ...c, name: v.name } : c)) };
}

/** Remove a category (and its membership list). Titles are never touched. */
export function deleteCategory(categories, members, id) {
  const nextMembers = { ...members };
  delete nextMembers[id];
  return { categories: categories.filter((c) => c.id !== id), members: nextMembers };
}

/** Toggle one stable key in one category's member list. Returns a new map. */
export function toggleMembership(members, categoryId, key, on) {
  const current = new Set(members[categoryId] || []);
  if (on) current.add(key);
  else current.delete(key);
  return { ...members, [categoryId]: [...current] };
}

export function isMember(members, categoryId, key) {
  return (members[categoryId] || []).includes(key);
}

/** Resolve member keys to entries (membership order; missing keys skipped). */
export function resolveCategoryEntries(entries, memberKeys, keyOf) {
  const byKey = new Map();
  for (const e of entries) {
    const k = keyOf(e);
    if (!byKey.has(k)) byKey.set(k, e);
  }
  const out = [];
  for (const k of memberKeys || []) {
    const e = byKey.get(k);
    if (e) out.push(e);
  }
  return out;
}
