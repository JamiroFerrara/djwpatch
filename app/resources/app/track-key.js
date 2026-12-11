// track-key.js - pure: THE TRACK KEY and the per-machine PLACE ROOT (docs/library.md 7).
// Records are keyed `<placeId>/<rel>` under a Place (rel: forward slashes, NFC, lowercase), the same on every computer; else the folded absolute path.
// Nested Places: the deepest root wins. Roots bind PER MACHINE (place-roots.json); library.json carries only hints (last root per platform, a
// cloud-relative hint). Relocate is a local rebind and never rewrites a key.

import nodePath from "node:path";

const isWin = (p) => p === "win32";
const isAbs = (s) => /^([a-z]:[\\/]|\\\\|\/)/i.test(s);

// the pre-2026-09-08 `fileKey`: an absolute path as a machine-bound key
export function foldAbs(file, platform = process.platform) {
  const s = String(file || "");
  if (!isWin(platform)) return s;
  return (isAbs(s) ? s.replace(/\//g, "\\") : s).toLowerCase();
}
// a path with forward slashes and no trailing slash; case-folded on win32 (the volume is; the comparison must be)
export const foldPath = (p, platform = process.platform) => { let s = String(p || "").replace(/\\/g, "/").replace(/\/+$/, ""); if (isWin(platform)) s = s.toLowerCase(); return s; };
// the catalog's rel -> the key's rel
export function keyRel(rel) { return String(rel || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").normalize("NFC").toLowerCase(); }

// `file` under `root` (either separator, case-insensitive, both NFC first) -> the composed rel, else null
export function relUnder(root, file, platform = process.platform) {
  const rawR = String(root || "").normalize("NFC").replace(/\\/g, "/").replace(/\/+$/, "");
  const rawF = String(file || "").normalize("NFC").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!rawR || !rawF) return null;
  // Cut by the root's OWN length; only that prefix compares case-insensitively (lowercasing can change a length: Turkish dotted I).
  if (rawF.length <= rawR.length + 1 || rawF[rawR.length] !== "/") return null;
  if (rawF.slice(0, rawR.length).toLowerCase() !== rawR.toLowerCase()) return null;
  return rawF.slice(rawR.length + 1);   // the file's own spelling, minus the root
}

// places = [{ id, root }] with root BOUND on this machine (unbound Places are skipped by the caller)
export function trackKey(file, places, platform = process.platform) {
  const s = String(file || "");
  let best = null, bestLen = -1;
  for (const pl of places || []) {
    if (!pl || !pl.root) continue;
    const rel = relUnder(pl.root, s, platform);
    if (rel == null) continue;
    const len = foldPath(pl.root, platform).length;
    if (len > bestLen) { best = { id: pl.id, rel }; bestLen = len; }
  }
  return best ? `${best.id}/${keyRel(best.rel)}` : foldAbs(s, platform);
}
export function isPlaceKey(k) { return typeof k === "string" && !isAbs(k) && k.includes("/"); }
export function splitKey(k) { if (!isPlaceKey(k)) return null; const i = k.indexOf("/"); return { placeId: k.slice(0, i), rel: k.slice(i + 1) }; }

// EVERY KEY a file's records may live under, the owner's first: each Place key (deepest first), then the absolute path. Adding or removing a nested
// Place never rewrites library.json.
export function trackKeys(file, places, platform = process.platform) {
  const s = String(file || ""), hits = [];
  for (const pl of places || []) {
    if (!pl || !pl.root || !pl.id) continue;
    const rel = relUnder(pl.root, s, platform);
    if (rel != null) hits.push({ len: foldPath(String(pl.root).normalize("NFC"), platform).length, key: `${pl.id}/${keyRel(rel)}` });
  }
  hits.sort((a, b) => b.len - a.len);
  const out = hits.map((h) => h.key), abs = foldAbs(s, platform);
  if (!out.includes(abs)) out.push(abs);
  return out;
}

// Move absolute keys under a bound Place onto the Place key, in place (boot + a Place added/bound). An existing Place-key record wins. Returns the count.
export function rekeyMap(map, places, platform = process.platform) {
  if (!map || typeof map !== "object") return 0;
  let moved = 0;
  for (const k of Object.keys(map)) {
    if (isPlaceKey(k)) continue;
    const nk = trackKey(k, places, platform);
    if (nk === k || !isPlaceKey(nk)) continue;
    if (!(nk in map)) map[nk] = map[k];
    delete map[k]; moved++;
  }
  return moved;
}
export function rekeyList(list, places, platform = process.platform) {
  if (!Array.isArray(list)) return 0;
  let moved = 0;
  const seen = new Set();
  const out = [];
  for (const k of list) {
    const nk = isPlaceKey(k) ? k : trackKey(k, places, platform);
    if (nk !== k) moved++;
    if (seen.has(nk)) continue;
    seen.add(nk); out.push(nk);
  }
  list.splice(0, list.length, ...out);
  return moved;
}

// ---- finding a Place's root: the cloud roots this machine has (Dropbox info.json; iCloud Drive and home fixed) ----
export function icloudRoot(platform = process.platform, home = "") {
  if (!home) return null;
  return isWin(platform) ? nodePath.win32.join(home, "iCloudDrive") : nodePath.posix.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs");
}
// A hint for `root`: which well-known root it sits under (Dropbox, iCloud Drive, home) and where; null for an external drive.
export function rootHint(root, { platform = process.platform, home = "", dropboxRoots = [] } = {}) {
  const tryKind = (kind, base) => { const rel = base ? relUnder(base, root, platform) : null; return rel != null ? { kind, rel: rel.replace(/\\/g, "/") } : null; };
  for (const d of dropboxRoots || []) { const h = tryKind("dropbox", d); if (h) return h; }
  return tryKind("icloud", icloudRoot(platform, home)) || tryKind("home", home) || null;
}
// Candidate roots on THIS machine: this platform's last, then the hint against this machine's roots. The caller binds the first directory.
export function rootCandidates(pl, { platform = process.platform, home = "", dropboxRoots = [] } = {}) {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  if (pl && pl.roots && pl.roots[platform]) push(pl.roots[platform]);
  const h = pl && pl.hint;
  if (h && h.rel != null) {
    const join = (base) => (base ? (isWin(platform) ? nodePath.win32.join(base, ...h.rel.split("/")) : nodePath.posix.join(base, ...h.rel.split("/"))) : null);
    if (h.kind === "dropbox") for (const d of dropboxRoots || []) push(join(d));
    if (h.kind === "icloud") push(join(icloudRoot(platform, home)));
    if (h.kind === "home") push(join(home));
  }
  return out;
}
