// crates.js - pure: CRATES, the one place a manual order lives (docs/library.md 6 "Crates" + "Order").
//
// A crate is an ordered list of files the DJ built by dragging rows onto its node (or the row menu's "Add to crate").
// Its file list IS its order. "All" and folder nodes have no manual order (they sort by column), "This set" is ordered
// by the clip's position in the Live set, and the Played view by when each track was played - so `store.order`, the
// global manual order of schema 1-2, is DROPPED by the schema-3 migration, not converted (the user judged a "My order"
// crate more confusing than the loss). Every op here returns what changed and never touches anything but `crates`.
//
// Identity: a crate stores THE TRACK KEY (track-key.js: `<placeId>/<rel>` under a Place, else the folded absolute path -
// the same key library.json's track records use), so a crate reads the same on every computer that has the folder. The
// caller's `fileKey` turns a row id into that key; every op takes row ids or keys and stores keys. The client sees
// crates through server-library's crateView, which turns the keys back into this machine's paths.

export const CRATE_SCHEMA = 3;

const ident = (s) => String(s || "");
const asList = (v) => (Array.isArray(v) ? v.filter((f) => typeof f === "string" && f) : []);

// schema 2 -> 3: `order` goes, `crates` arrives. Idempotent (a schema-3 store passes through unchanged).
export function migrateCrates(store) {
  if (!store || typeof store !== "object") return store;
  if (!Array.isArray(store.crates)) store.crates = [];
  store.crates = store.crates.filter((c) => c && typeof c === "object" && typeof c.id === "string" && c.id)
    .map((c) => ({ id: c.id, name: String(c.name || "Crate"), files: asList(c.files), addedAt: c.addedAt || 0 }));
  delete store.order;
  store.schemaVersion = CRATE_SCHEMA;
  return store;
}

// a short id that cannot collide with an existing crate's
export function newCrateId(crates, rnd = Math.random) {
  const have = new Set((crates || []).map((c) => c.id));
  for (;;) { const id = "c" + Math.floor(rnd() * 0x7fffffff).toString(36); if (!have.has(id)) return id; }
}

// a crate's name: trimmed, never empty, unique among its siblings ("Techno", "Techno 2", ...)
export function crateName(crates, want, exceptId = null) {
  const base = String(want || "").trim().replace(/\s+/g, " ").slice(0, 80) || "Crate";
  const taken = new Set((crates || []).filter((c) => c.id !== exceptId).map((c) => c.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) { const nm = `${base} ${n}`; if (!taken.has(nm.toLowerCase())) return nm; }
}

// `fileKey` rides through to addToCrate: a crate stores THE TRACK KEY, never a raw path, so any caller passing
// `files` must pass the same key function every other crate verb uses.
export function createCrate(crates, { name, files = [], fileKey = ident, now = Date.now(), rnd } = {}) {
  const c = { id: newCrateId(crates, rnd), name: crateName(crates, name), files: [], addedAt: now };
  crates.push(c);
  addToCrate(c, files, fileKey);
  return c;
}

export function renameCrate(crates, id, name) {
  const c = (crates || []).find((x) => x.id === id); if (!c) return null;
  c.name = crateName(crates, name, id);
  return c;
}

export function removeCrate(crates, id) {
  const i = (crates || []).findIndex((x) => x.id === id); if (i < 0) return false;
  crates.splice(i, 1);
  return true;
}

// append files that are not in the crate yet, in the given order; returns how many were added
export function addToCrate(crate, files, fileKey = ident) {
  if (!crate) return 0;
  const have = new Set(crate.files.map(fileKey));
  let n = 0;
  for (const f of asList(files)) { const k = fileKey(f); if (have.has(k)) continue; have.add(k); crate.files.push(k); n++; }
  return n;
}

// remove the given files; returns how many left
export function removeFromCrate(crate, files, fileKey = ident) {
  if (!crate) return 0;
  const drop = new Set(asList(files).map(fileKey));
  const before = crate.files.length;
  crate.files = crate.files.filter((f) => !drop.has(fileKey(f)));
  return before - crate.files.length;
}

// SET THE ORDER from a full list. The list must be a permutation of the crate (same members, each once): a partial
// list means the client posted a filtered or sorted view, and writing that would silently drop members - the bug the
// old global order had. Refused, not merged. Returns true when applied.
export function setCrateOrder(crate, files, fileKey = ident) {
  if (!crate) return false;
  const want = asList(files);
  if (want.length !== crate.files.length) return false;
  const have = new Set(crate.files.map(fileKey)), seen = new Set();
  for (const f of want) { const k = fileKey(f); if (!have.has(k) || seen.has(k)) return false; seen.add(k); }
  const byKey = new Map(crate.files.map((f) => [fileKey(f), f]));
  crate.files = want.map((f) => byKey.get(fileKey(f)));
  return true;
}

// MOVE CRATES: the sidebar order from the FULL list of crate ids, refused like setCrateOrder otherwise; the array is
// reordered in place (it is the store's own list). Returns true when applied.
export function moveCrates(crates, order) {
  if (!Array.isArray(crates) || !Array.isArray(order) || order.length !== crates.length) return false;
  const byId = new Map(crates.map((c) => [c.id, c]));
  if (new Set(order).size !== order.length || !order.every((id) => byId.has(id))) return false;
  crates.splice(0, crates.length, ...order.map((id) => byId.get(id)));
  return true;
}

