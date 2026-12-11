// catalog.js - PLACES AND THE CATALOG, the pure half (docs/library.md 2, 3, 8, 9). A catalog is a disposable per-Place file keyed by Place-relative path
// (survives Relocate). Plain data in, plain data out; server-library.js owns the I/O, except walkPlace (injectable fs).
// A file under TRACK_MIN_SEC is a SAMPLE (catalogued, not a track); no readable duration lists only under its folder; excluded subtrees are not walked.

import nodePath from "node:path";
import { DISK_EXTS, ONLINE_ONLY_MSG } from "./disk-load.js";
import { looksEvicted } from "./cloud-download.js";
import { fixHome } from "./grid-pending.js";        // THE reachability rule: which rows can host grid work (one function, three readers)

export const TRACK_MIN_SEC = 60;
export const CATALOG_SCHEMA = 2;   // 2: seenAt per entry, codec / bitrate / container in tags (a rebuild on the first boot)

const extOf = (name) => { const m = /\.([^.]+)$/.exec(name); return m ? m[1].toLowerCase() : ""; };
export const isAudioName = (name) => DISK_EXTS.has(extOf(name));

// ---- the walk: recursive, dotfiles skipped, `excludes` not entered. Returns rel POSIX path -> { size, mtime, blocks } + folders. ----
// The .asd is NOT recorded (liveHalfOf owns the Live half, read fresh). Unreadable folders are counted, never thrown.
// `maxFiles` is a stop: past it the walk returns `truncated` and the caller keeps the unreached records.
export const WALK_MAX_FILES = 500000;
// Bundles the OS shows as one file: an app, a plug-in, a Photos or Music library. Their audio is not the user's music.
export const PACKAGE_DIR = /\.(app|bundle|framework|photoslibrary|musiclibrary|tvlibrary|aplibrary)$/i;
// SONG SETS ride the same walk (docs/stems.md 4): every `.als` outside a Backup folder, rel -> { size, mtime }.
export const isSongSetRel = (rel) => /\.als$/i.test(rel) && !String(rel).split("/").some((seg) => /^backup$/i.test(seg));
export function walkPlace(root, { excludes = [], fs, maxFiles = WALK_MAX_FILES } = {}) {
  const files = new Map(), dirs = new Set(), als = new Map(); let errors = 0, truncated = false;
  const ex = new Set(excludes.map(normRel));
  const realOf = fs.realpathSync ? (p) => { try { return (fs.realpathSync.native || fs.realpathSync)(p); } catch { return p; } } : (p) => p;
  const seen = new Set();                                              // real paths walked: a link back up the tree or to a folder already walked is not walked again
  const walk = (dir, rel) => {
    if (files.size >= maxFiles) { truncated = true; return; }
    const real = realOf(dir);
    if (seen.has(real)) return;
    seen.add(real);
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { errors++; return; }
    dirs.add(rel);
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      let isDir = e.isDirectory(), isFile = e.isFile();
      if (e.isSymbolicLink && e.isSymbolicLink()) { try { const st = fs.statSync(nodePath.join(dir, e.name)); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; } }   // a Dirent reports a link as neither; a dead link is skipped
      if (isDir) { if (!ex.has(childRel) && !PACKAGE_DIR.test(e.name)) walk(nodePath.join(dir, e.name), childRel); continue; }
      if (isFile && isSongSetRel(childRel)) { try { const st = fs.statSync(nodePath.join(dir, e.name)); als.set(childRel, { size: st.size, mtime: Math.round(st.mtimeMs) }); } catch {} continue; }
      if (!isFile || !isAudioName(e.name)) continue;
      let st; try { st = fs.statSync(nodePath.join(dir, e.name)); } catch { errors++; continue; }
      files.set(childRel, { size: st.size, mtime: Math.round(st.mtimeMs), blocks: st.blocks == null ? null : st.blocks });
    }
  };
  walk(root, "");
  return { files, dirs, errors, truncated, als };
}
export function normRel(rel) { return String(rel || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""); }

// ---- availability: ok | online | missing (docs/library.md 3, 7). Dropbox classic: ZERO-BYTE under a Dropbox root = placeholder (elsewhere = missing).
// File Provider clouds and Windows Cloud Files: size > 0 with ZERO allocated blocks = "dataless". The test is `looksEvicted` (cloud-download.js, win32-floored). ----
export function classifyAvail({ size, blocks, underDropbox = false, underCloud = true, platform = process.platform }) {
  if (size === 0) return underDropbox ? "online" : "missing";
  if ((platform === "darwin" || platform === "win32") && underCloud && looksEvicted({ size, blocks, platform })) return "online";   // underCloud: the Place sits under a cloud client's folder (cloud-download.js cloudRoots)
  return "ok";
}
// Dropbox's info.json: { personal: { path }, business: { path } } -> the roots (pure parse).
export function dropboxRootsFromInfo(text) {
  try { const j = JSON.parse(text || "{}"); return Object.values(j).map((v) => v && v.path).filter((p) => typeof p === "string" && p); } catch { return []; }
}
// Dropbox info.json: ~/.dropbox (mac/Linux); Windows %LOCALAPPDATA%\Dropbox, then %APPDATA%\Dropbox and ~\.dropbox.
export function dropboxInfoPaths({ platform = process.platform, env = process.env, home = "" } = {}) {
  const out = [];
  if (platform === "win32") {
    if (env.LOCALAPPDATA) out.push(nodePath.win32.join(env.LOCALAPPDATA, "Dropbox", "info.json"));
    if (env.APPDATA) out.push(nodePath.win32.join(env.APPDATA, "Dropbox", "info.json"));
    if (home) out.push(nodePath.win32.join(home, ".dropbox", "info.json"));
    return out;
  }
  if (home) out.push(nodePath.posix.join(home, ".dropbox", "info.json"));
  return out;
}
// Either separator on both sides, case-folded on win32 like fileKey.
const foldPath = (p, platform) => { let s = String(p || "").replace(/\\/g, "/").replace(/\/+$/, ""); if (platform === "win32") s = s.toLowerCase(); return s; };
export function underAnyRoot(absPath, roots, platform = process.platform) {
  const p = foldPath(absPath, platform);
  return (roots || []).some((r) => { const f = foldPath(r, platform); return !!f && (p === f || p.startsWith(f + "/")); });
}

// ---- the catalog diff: tags kept when size + mtime are unchanged; an online entry reads no tags (never read a placeholder); a vanished file is dropped
// (its edits stay in library.json). tagWork = available rels, new or changed. ----
export function diffCatalog(prev, walked, { underDropbox = false, underCloud = true, platform = process.platform, now = Date.now() } = {}) {
  const next = {}, tagWork = [];
  for (const [rel, w] of walked) {
    const p = prev && prev[rel];
    const avail = classifyAvail({ size: w.size, blocks: w.blocks, underDropbox, underCloud, platform });
    const same = p && p.size === w.size && p.mtime === w.mtime;
    // seenAt = the Added column: stamped once, never later than the file's own mtime, so a rebuilt catalog does not read "today"
    const seenAt = p && p.seenAt > 0 ? p.seenAt : Math.min(now, w.mtime > 0 ? w.mtime : now);
    const e = { size: w.size, mtime: w.mtime, avail, tags: same ? p.tags : null, dur: same ? p.dur : null, seenAt };
    if (avail === "ok" && !(same && p.tags)) tagWork.push(rel);
    next[rel] = e;
  }
  const removed = prev ? Object.keys(prev).filter((rel) => !walked.has(rel)) : [];
  return { next, tagWork, removed };
}

// ---- moves (docs/library.md 3): a left rel + an arrived rel with the SAME size and mtime = one file moved. Only exact, unique pairs of local files
// (never stubs, placeholders or shared signatures). A case-only rename is no move. ----
export const moveSig = (e) => (e && e.avail === "ok" && e.size > 0 && Number.isFinite(e.mtime) ? `${e.size}:${Math.round(e.mtime)}` : null);
export function pairMoves(prev, next, removed) {
  if (!prev || !next || !removed || !removed.length) return [];
  const sig = moveSig;
  const index = (m, e, rel) => { const s = sig(e); if (s) m.set(s, m.has(s) ? null : rel); };   // a second file with the signature poisons it
  const gone = new Map(), came = new Map();
  for (const rel of removed) index(gone, prev[rel], rel);
  for (const [rel, e] of Object.entries(next)) if (!prev[rel]) index(came, e, rel);
  const fold = (r) => r.normalize("NFC").toLowerCase();
  const out = [];
  for (const [s, from] of gone) { const to = came.get(s); if (from && to && fold(from) !== fold(to)) out.push({ from, to }); }
  return out;
}

// ---- the Format column (docs/history/library.md 9): the container and codec as a DJ reads them, a lossy one with its kbps -------
export function formatLabel(t) {
  if (!t) return "";
  const codec = String(t.codec || ""), cont = String(t.container || "");
  const name = /flac/i.test(codec) ? "FLAC" : /alac/i.test(codec) ? "ALAC" : /wav/i.test(cont) ? "WAV" : /aif/i.test(cont) ? "AIFF"
    : /layer 3|mp3/i.test(codec) ? "MP3" : /aac/i.test(codec) ? "AAC" : /opus/i.test(codec) ? "OPUS" : /vorbis/i.test(codec) || /ogg/i.test(cont) ? "OGG"
    : (codec || cont).split(/[\s/]/)[0].toUpperCase();
  return ["MP3", "AAC", "OGG", "OPUS"].includes(name) && t.bitrate > 0 ? `${name} ${Math.round(t.bitrate / 1000)}` : name;
}

// ---- lost tracks (docs/history/library.md 9), from the catalogs in memory: findLost = fingerprint, else unique size+mtime ("exact"), else unique name+size
// ("suggest", user-applied). Null when nothing is unique. ----
const baseFold = (rel) => rel.slice(rel.lastIndexOf("/") + 1).normalize("NFC").toLowerCase();
// lostIndex: the catalogs swept ONCE; findLostIn looks one entry up.
export function lostIndex(catalogs, { fpOf = null } = {}) {
  const fp = new Map(), sig = new Map(), nm = new Map();
  const add = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  for (const { place, files } of catalogs || []) {
    for (const [rel, e] of Object.entries(files || {})) {
      const hit = { place, rel };
      if (fpOf) { const f = fpOf(place, rel); if (f) add(fp, f, hit); }
      const s = moveSig(e); if (s) add(sig, s, hit);
      if (e && e.size > 0) add(nm, baseFold(rel) + "\0" + e.size, hit);
    }
  }
  return { fp, sig, nm };
}
export function findLostIn(index, entry) {
  if (!entry || !index) return null;
  const s = moveSig(entry), name = entry.name ? baseFold(String(entry.name)) : null;
  const one = (m, k) => { const a = k != null && m.get(k); return a && a.length === 1 ? a[0] : null; };
  const f = entry.fp ? one(index.fp, entry.fp) : null; if (f) return { ...f, how: "fingerprint" };
  const x = one(index.sig, s); if (x) return { ...x, how: "exact" };
  const g = name && entry.size > 0 ? one(index.nm, name + "\0" + entry.size) : null; if (g) return { ...g, how: "suggest" };
  return null;
}
export function findLost(entry, catalogs, opts = {}) { return findLostIn(lostIndex(catalogs, opts), entry); }

// pairLost: a scan's cross-folder moves, only on signatures unique among the lost, the arrived and every catalog.
export function pairLost(lost, arrived, catalogs) {
  const index = (items) => { const m = new Map(); for (const it of items || []) { const s = moveSig(it.e); if (s) m.set(s, m.has(s) ? null : it); } return m; };
  const gone = index(lost), came = index(arrived);
  const count = new Map();
  for (const { files } of catalogs || []) for (const e of Object.values(files || {})) { const s = moveSig(e); if (s && gone.has(s)) count.set(s, (count.get(s) || 0) + 1); }
  const out = [];
  for (const [s, from] of gone) {
    const to = came.get(s);
    if (from && to && count.get(s) === 1 && !(from.place === to.place && from.rel === to.rel)) out.push({ from: { place: from.place, rel: from.rel }, to: { place: to.place, rel: to.rel } });
  }
  return out;
}

// ---- tracks vs samples: TRACK = known duration >= TRACK_MIN_SEC; SAMPLE = shorter; "folderOnly" = unknown ----
export function entryKind(e) {
  if (!e || !(e.dur > 0)) return "folderOnly";
  return e.dur >= TRACK_MIN_SEC ? "track" : "sample";
}
export function placeCounts(files) {
  const c = { tracks: 0, samples: 0, online: 0, missing: 0, unknown: 0, total: 0 };
  for (const e of Object.values(files || {})) {
    c.total++;
    if (e.avail === "online") c.online++; else if (e.avail === "missing") c.missing++;
    const k = entryKind(e); if (k === "track") c.tracks++; else if (k === "sample") c.samples++; else c.unknown++;
  }
  return c;
}
// The folder tree: every folder holding audio, RECURSIVE counts, children by name; rel "" = the root.
export function folderTree(files) {
  const nodes = new Map();
  const node = (rel) => { let n = nodes.get(rel); if (!n) { n = { rel, name: rel ? rel.split("/").pop() : "", tracks: 0, samples: 0, online: 0, unknown: 0, total: 0, kids: [] }; nodes.set(rel, n); } return n; };
  node("");
  for (const [rel, e] of Object.entries(files || {})) {
    const parts = rel.split("/"); parts.pop();
    const k = entryKind(e);
    for (let i = parts.length; i >= 0; i--) {
      const n = node(parts.slice(0, i).join("/"));
      n.total++; if (e.avail === "online") n.online++;
      if (k === "track") n.tracks++; else if (k === "sample") n.samples++; else n.unknown++;
    }
  }
  for (const n of nodes.values()) {
    if (!n.rel) continue;
    const parentRel = n.rel.includes("/") ? n.rel.slice(0, n.rel.lastIndexOf("/")) : "";
    node(parentRel).kids.push(n);
  }
  for (const n of nodes.values()) n.kids.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
  return nodes.get("");
}

// ---- one row per file: a file in the set and a Place is ONE set row carrying place/rel/folder/avail ("both"). "both" is always a SET row
// (a file under nested Places must not turn a disk row into a clipless "both"). ----
export function mergeSources(setRows, diskRows, fileKey = (s) => s) {
  const out = [], byKey = new Map();
  for (const r of setRows) { r.source = "set"; byKey.set(fileKey(r.file), r); out.push(r); }
  for (const d of diskRows) {
    const k = fileKey(d.file), hit = byKey.get(k);
    if (hit && hit.source !== "set") continue;    // the same file from a second Place: the first row stands
    if (hit) { hit.source = "both"; hit.place = d.place; hit.rel = d.rel; hit.folder = d.folder; hit.avail = d.avail; hit.cloud = d.cloud || null; hit.sizeBytes = d.sizeBytes || 0; hit.addedAt = d.addedAt || null; if (d.isLoop) hit.isLoop = true; continue; }   // cloud + size ride along (a set clip on a placeholder reads online only)
    d.source = "disk"; byKey.set(k, d); out.push(d);
  }
  return out;
}

// ---- the readiness fold for a disk-only row (computeWarpStatus's shape). liveHalf: none / pending / analyzed ("pending" costs Live's analysis on load). ----
const liveNoteFor = (liveHalf) => (liveHalf === "pending" ? " Live analyses this track the first time it is warped, which holds its display for a few seconds; Analyze gets it over with." : "");
// THE "NEEDS PREPARE" PREDICATE: prepared = liveHalf "analyzed" AND waveform cached. ONE rule for the status, "N not ready", the crate and Ready.
export function needsPrep({ avail = "ok", mounted = true, cached = false, liveHalf = "none", missing = false } = {}) {
  if (!mounted || missing || avail === "missing" || avail === "online") return false;   // not preparable, not "not ready"
  return !(cached && liveHalf === "analyzed");
}
export function computeDiskStatus({ avail, mounted = true, cached = false, grid = null, liveHalf = "none", missing = false }) {
  const gst = grid && grid.st;
  const home = fixHome({ source: "disk", avail, missing, mounted });   // THE reachability rule: only a row whose audio is here carries ready work
  // liveHalf rides EVERY return (a review/fix row can owe Live's analysis too)
  const base = { analyzed: !!cached, grid: gst || null, gridDet: gst === "review" && grid && grid.det > 0 ? grid.det : null, unwarped: false, notPro: false, pendingKind: gst === "proposed" && home === "disk" ? "fix" : null, fixHome: home, missing: false, disk: true, needsPrep: needsPrep({ avail, mounted, cached, liveHalf, missing }), liveHalf,
    needsLive: liveHalf !== "analyzed" && !(!mounted || missing || avail === "missing" || avail === "online") };   // the LIVE half is owed until the .asd carries Live's analysis
  if (!mounted) return { ...base, state: "bad", label: "Offline", detail: "Not found - moved, renamed or unplugged; Relocate, or plug the drive in", ready: false, missing: true };
  if (missing || avail === "missing") return { ...base, state: "bad", label: "Missing", detail: "File not found on disk - it was moved or deleted (Rescan the Place after restoring it)", ready: false, missing: true };
  if (avail === "online") return { ...base, state: "bad", label: "Online", detail: `${ONLINE_ONLY_MSG} The row fills in by itself when it arrives.`, ready: false, online: true };
  if (gst === "review") { const b = grid.det > 0 ? grid.det : grid.bpm; return { ...base, state: "warn", label: "Review", detail: "Check the grid: detection was unsure" + (b > 0 ? ` (best guess ${(+b).toFixed(Math.abs(b % 1) > 1e-9 ? 2 : 0)} BPM)` : "") + " - a load warps the track on this grid; check it by ear in the grid editor" + liveNoteFor(liveHalf), ready: false }; }
  if (gst === "proposed") return { ...base, state: "fix", label: "Fix", detail: `Grid fix ready${grid.bpm > 0 ? ` (${(+grid.bpm).toFixed(Math.abs(grid.bpm % 1) > 1e-9 ? 2 : 0)} BPM)` : ""} - Fix writes it, which loads the track into Live for a moment` + liveNoteFor(liveHalf), ready: false };
  const gridOk = gst === "ok";
  if (cached && gridOk && liveHalf === "analyzed") return { ...base, state: "ok", label: "", detail: "Ready - analyzed, grid confirmed, Live analysis banked in the .asd", ready: true };
  // The hover answers off the same fold and names the missing half.
  const what = !cached ? "a load prepares it (1-3 s); Analyze makes it instant"
    : !gridOk ? "a load prepares the beatgrid (1-3 s); Analyze makes it instant"
    : liveHalf === "pending" ? "Live analyses this track the first time it is warped, which holds its display for a few seconds; Analyze gets it over with"
    : "Live has not analysed this track: the first load is cheap and the one after it pays for the analysis; Analyze gets it over with";
  return { ...base, state: "none", label: "", detail: `Not ready - ${what}.` + (cached && gridOk ? "" : liveNoteFor(liveHalf)), ready: false };
}
