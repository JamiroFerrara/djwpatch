// server-library.js - optional Library module (server side), reached only through the injected `core` API (never imports the core).
// Scans the set's audio clips + the Places into one list at /api/library; precious user data (edits, played, colours, crates) lives in
// library.json (the DATA FOLDER) keyed by track key, through store.js. docs/library.md

import fs from "node:fs";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { isDataless, downloadRequest, folderPlaceholders, placeholderKind, cloudRoots, setCloudRoots, underCloud } from "./cloud-download.js";
import { listVolumes, listVolumesAsync, relocateCandidates } from "./drives.js";
import path from "node:path";
import os from "node:os";
import { dataPath, writeJsonAtomic, readJsonSafe } from "./data-store.js";
import { openStore } from "./store.js";   // THE ONE WRITER for library.json (docs/library.md 7)
import { trackKey, trackKeys, foldAbs, foldPath, keyRel, isPlaceKey, splitKey, rekeyMap, rekeyList, rootHint, rootCandidates, relUnder } from "./track-key.js";   // THE TRACK KEY + the per-machine Place root
import { migrateLibrary3to4 } from "./migrations.js";   // shared storage infra (not the core app); userPath = the relocatable data folder
import { fixHome } from "./grid-pending.js";                   // THE reachability rule (docs/library-prep.md): which rows can host grid work
import * as diag from "./diagnostics.js";                      // shared recorder (infra, like data-store - NOT the core API)
import { walkPlace, diffCatalog, entryKind, placeCounts, folderTree, mergeSources, computeDiskStatus, pairMoves, moveSig, lostIndex, findLostIn, pairLost, formatLabel, dropboxRootsFromInfo, dropboxInfoPaths, underAnyRoot, normRel, CATALOG_SCHEMA, WALK_MAX_FILES } from "./catalog.js";   // PLACES + THE CATALOG (pure) - docs/library.md 2, 3
import { parseSongAls, songMeta, songLikeName, diskStemSets, setStemSongs, poolIndex, filesKey, alsRole, POOL_TRACK_K, gridBpm } from "./stem-songs.js";   // STEM SONGS (pure) - docs/stems.md 4
import { songName } from "./stem-deck.js";
import { migrateCrates, createCrate, renameCrate, removeCrate, addToCrate, removeFromCrate, setCrateOrder, moveCrates } from "./crates.js";   // CRATES, the one home of a manual order (pure) - docs/library.md 6

const baseName = (f) => path.basename(f || "").replace(/\.[^.]+$/, "");

// native BPM from warp markers (beats / seconds across the clip) — same idea as the deck's origBpm.
function bpmFromWarp(warp) {
  if (!warp || warp.length < 2) return null;
  const wm = warp.map((m) => ({ b: m.beat_time, s: m.sample_time }))
    .filter((m) => Number.isFinite(m.b) && Number.isFinite(m.s)).sort((a, z) => a.b - z.b);
  if (wm.length < 2) return null;
  const db = wm[wm.length - 1].b - wm[0].b, ds = wm[wm.length - 1].s - wm[0].s;
  return db > 0 && ds > 0 ? (60 * db) / ds : null;
}

// ---------------- warp "health" (the Status column): warped? Complex Pro for a full track? messy markers? warp tempo vs BPM tag? ----------------
// PURE, never throws (a missing input means no flag), no I/O.
const WARP_MODE_NAME = { 0: "Beats", 1: "Tones", 2: "Texture", 3: "Re-Pitch", 4: "Complex", 6: "Complex Pro" };
const MARKER_LIMIT = 8;        // a careful hand-warp is 1-2 markers (+ a few fixes); well beyond this = Live's auto-warp mess
const LONG_TRACK_BEATS = 128;  // ~32 bars in 4/4 - below this it's a loop/one-shot, so we don't demand Pro mode or check tempo

export function computeWarpStatus({ warping, warpMode, markers, lenBeats, bpmWarp, bpmTag, cached, grid, prepNote, missing, dupes, warpPro = true, proIgnored = false }) {
  const modeName = WARP_MODE_NAME[warpMode] || "?";
  const gst = grid && grid.st;   // beatgrid-store state for this file (from Analyze): ok/differs/proposed/review/ignored, or null
  const home = fixHome({ source: "set", missing });   // THE reachability rule: a missing file reads Missing, never a Fix
  const issues = [];   // worst-first; {label = short word for the cell, detail = the status-bar line}
  // A MISSING FILE outranks everything (the action is relocate, not report).
  if (missing)
    issues.push({ label: "Missing", detail: "File not found on disk - it was moved or deleted. Relocate it in Live (or restore the file), then rescan" });
  // A CONFIDENT grid fix outranks even "not warped": ONE Apply resolves it (orange = actionable).
  if (gst === "proposed" && home)
    issues.push({ label: "Fix", detail: `Grid fix ready${grid.bpm > 0 ? ` (${(+grid.bpm).toFixed(Math.abs(grid.bpm % 1) > 1e-9 ? 2 : 0)} BPM)` : ""}${warping === false ? " - will also warp the clip" : ""} - Check opens it on a deck so you can judge the current grid first, then Fix writes it (or right-click the row)`, fix: true });
  let notPro = false;   // exposed so the client can offer the row's "Warp in Complex Pro" action
  if (warping === false) {
    issues.push({ label: "No warp", detail: "Not warped - Warp + load fixes it" });
  } else {
    const longTrack = !(lenBeats > 0) || lenBeats >= LONG_TRACK_BEATS;   // unknown length -> treat as a full track
    if (markers > MARKER_LIMIT)
      issues.push({ label: "Messy", detail: `Check: auto-warped with ${markers} markers - the grid likely drifts` });   // no inner ";"/"·" so the multi-issue join below stays unambiguous
    if (longTrack && warpMode != null && warpMode !== 6 && !proIgnored) {   // the user dismissed the Pro suggestion for THIS mode
      issues.push({ label: "Not Pro", detail: `Check: ${modeName} warp mode - Complex Pro is recommended for full tracks (right-click: Warp in Complex Pro)` });
      notPro = true;
    }
    if (longTrack && bpmWarp > 0 && bpmTag > 0) {   // Live's tempo vs the file's tag tempo; ignore half/double (a valid feel) + rounding
      const r = bpmWarp / bpmTag, near = (x) => Math.abs(x - Math.round(x)) < 0.02;
      if (!(near(r) || near(1 / r)) && Math.abs(bpmWarp - bpmTag) / bpmTag > 0.03)
        issues.push({ label: "BPM?", detail: `Check: Live warped to ${bpmWarp.toFixed(1)} BPM but the file tag says ${bpmTag.toFixed(1)}` });
    }
  }
  if (gst === "review") {
    const gdet = grid && grid.det > 0 ? grid.det : null;   // a usable low-confidence detection -> the row can offer "Fix at N"
    const ramp = grid && grid.ramp != null ? Math.abs(grid.ramp) : null;   // TEMPO RAMP: name the reason, in the units the DJ feels
    issues.push(ramp
      ? { label: "Drifts", detail: `The tempo does not hold - it moves about ${ramp.toFixed(1)}% across this track, so no single flat grid fits all of it`
          + (gdet ? ` (the best single tempo is ${gdet.toFixed(Math.abs(gdet % 1) > 1e-9 ? 2 : 0)} BPM)` : "")
          + ". Press Review: Fix lays that one tempo down anyway, Keep leaves the track as it is - or warp it by hand in Live, which handles a moving tempo properly" }
      : { label: "Review", detail: "Grid needs your decision - detection was unsure" + (gdet ? ` (best guess ${gdet.toFixed(Math.abs(gdet % 1) > 1e-9 ? 2 : 0)} BPM)` : "")
          + ". Press Review: Fix applies the detected grid, Keep leaves the track as it is - or load it on a deck and check the grid editor" });
  }
  else if (gst === "differs")
    issues.push({ label: "Edited", detail: "Live's grid differs from the saved one - open the grid editor (double-tap Undo re-applies the saved grid)" });
  // A failed prep attempt shows at least amber (core.prepNote, in memory, cleared when a later attempt lands).
  if (prepNote)
    issues.push({ label: "Failed", detail: `Last prep attempt failed - ${prepNote}` });
  const state = missing ? "bad" : issues.length && issues[0].fix ? "fix" : warping === false ? "bad" : issues.length ? "warn" : "ok";
  const okDetail = `Warp looks good (${modeName}, ${markers} marker${markers === 1 ? "" : "s"})`;
  const gridNote = gst === "ok" ? " · grid verified" : gst === "ignored" ? " · grid fix ignored" : "";
  // duplicate note: hover-only (never changes the dot) - same PCM fingerprint under another path in this library
  const dupNote = dupes && dupes.length ? ` · same recording as ${dupes.join(", ")}` : "";
  const detail = (issues.length ? issues.map((i) => i.detail).join("; ") : okDetail) + gridNote + dupNote + " · " + (cached ? "analyzed" : "not analyzed yet");
  // pendingKind = the row's "ready" bucket (mirrors pendingWorkDetail): "fix" = confident proposal, "pro" = not-Pro full track (pref on). Review rows never.
  const pendingKind = !home ? null : gst === "proposed" ? "fix" : (warpPro && notPro && gst !== "review") ? "pro" : null;
  // grid/unwarped/notPro/pendingKind ride along so the client never re-derives store state.
  return { state, label: issues.length ? issues[0].label : "", detail, analyzed: !!cached, grid: gst || null,
    gridDet: gst === "review" && grid && grid.det > 0 ? grid.det : null,   // review rows only: the "Fix at N" number (null = detection failed, nothing to apply)
    gridRamp: gst === "review" && grid && grid.ramp != null ? grid.ramp : null,   // TEMPO RAMP: percent of tempo change across the track (null = not a drift case)
    unwarped: warping === false, notPro, pendingKind, fixHome: home, missing: !!missing };
}

// run `fn` over `items` with at most `limit` in flight (the bridge also caps ~200; this stays gentle).
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (i < items.length) { const idx = i++; try { out[idx] = await fn(items[idx], idx); } catch { out[idx] = null; } }
  });
  await Promise.all(workers);
  return out;
}

export function createLibrary(core) {
  let cache = { tracks: [], scannedAt: 0 };   // the MERGED list the client sees: set rows + every Place's track rows (mergeSources)
  let setRows = [];                          // the last set scan's rows alone (the disk rows are re-merged over them without a set scan)
  let setScan = null;                        // the last set scan's cells, groups, pool cells and occupied rows (STEM SONGS)
  let scanning = null;   // in-flight scan promise (dedupe concurrent scans)
  // per-file raw inputs of the last status: refreshStatus() re-folds a row from these + a patch, no rescan.
  let statusInputs = new Map();

  // Displayed BPM (sort, range filter, Match), by PLAYBACK truth: warped = Live's warp tempo; unwarped = the app's detection (core.gridBpm)
  // -> BPM tag -> Live's dormant .asd tempo. ONE fold (scan via baseFields + refreshStatus).
  const displayBpm = (file, inp, tagBpm) => {
    let v = inp && Number.isFinite(inp.bpmWarp) ? inp.bpmWarp : null;
    if (!inp || inp.warping === false) {                        // no clip at all (a DISK row) folds like an unwarped clip: the app's detection, then the tag
      const det = core.gridBpm ? core.gridBpm(file) : null;
      v = det > 0 ? det : tagBpm > 0 ? tagBpm : v;
    }
    return v != null ? Math.round(v * 10) / 10 : null;
  };

  // The row fields from the FILE (tags) + the warp grid, exactly the editable ones. ONE definition for scan BUILD and revert RESTORE.
  // `inp` = statusInputs (warp flag for the BPM fold); the BPM tag from `meta` (a re-tag restores the CURRENT tag).
  const baseFields = (meta, clipName, file, inp) => ({
    title: meta.title || (clipName || "").trim() || baseName(file),
    artist: meta.artist || "", album: meta.album || "", genre: meta.genre || "",
    comments: meta.comment || "",
    key: meta.key || "", keyColor: meta.keyColor || null,
    bpm: displayBpm(file, inp, meta.bpm),
    energyTag: meta.energyTag ?? null,
  });

  // ---------------- precious user-data store (library.json) ----------------
  // THE TRACK KEY (track-key.js) is the file identity: `<placeId>/<rel>` under a Place, else the folded absolute path. Place ROOTS bind per
  // machine (place-roots.json). Fallback keys fold case on win32 and separators on Windows-shaped paths (C:\ vs C:/ from drops).
  const platform = process.platform;
  const placeRoots = openStore({ name: "place-roots.json", layer: "local" });   // { placeId -> root on this machine }
  let boundCache = null;                                               // [{ id, root }] for keying, rebuilt on any binding change
  const bound = () => boundCache || (boundCache = activePlaces().map((pl) => ({ id: pl.id, root: displayRoot(pl) })).filter((p) => p.root));
  const keyOf = (f) => (isPlaceKey(f) ? f : trackKey(f, bound(), platform));
  // RECORDS BY ALIAS (docs/library.md 3): keysOf = every key naming the file (owner first); recKey = the key a store already holds, else the owner's.
  // Adding or removing a nested Place rewrites nothing in the shared library.json.
  let tombCache = null;
  const tombs = () => { const b = bound(); if (!tombCache || tombCache.b !== b) tombCache = { b, t: store.places.filter((p) => p.removed && p.roots && p.roots[platform]).map((p) => ({ id: p.id, root: p.roots[platform] })) }; return tombCache.t; };
  const pathKeysOf = (f) => { if (isPlaceKey(f)) return [f]; const ks = trackKeys(f, bound(), platform); for (const k of trackKeys(f, tombs(), platform)) if (isPlaceKey(k) && !ks.includes(k)) ks.push(k); return ks; };
  // THE FINGERPRINT AS AN ALIAS (docs/history/library.md 9): reads merge it and clears reach it; writes and moves stay on the path keys
  let fpKeys = null;                                                   // fp -> keys of the records carrying it; dropped on a stamp, a new record, a move, another computer's file
  const fpKeysOf = (fp) => {
    if (!fpKeys) { fpKeys = new Map(); for (const [k, r] of Object.entries(store.tracks)) if (r && r.fp) { const a = fpKeys.get(r.fp); if (a) a.push(k); else fpKeys.set(r.fp, [k]); } }
    return fpKeys.get(fp) || [];
  };
  const keysOf = (f) => { const ks = pathKeysOf(f); const fp = !isPlaceKey(f) && core.fpOf ? core.fpOf(f) : null; if (fp) for (const k of fpKeysOf(fp)) if (!ks.includes(k)) ks.push(k); return ks; };
  const recKey = (map, f) => { const ks = pathKeysOf(f); return (map && ks.find((k) => map[k] !== undefined)) || ks[0]; };
  // Two computers can key one file differently: READS merge the records (first alias wins per field), a CLEAR reaches every alias.
  const fillRec = (dst, src) => {                                   // dst keeps what it has; src fills the rest, one level into edits
    for (const [fld, val] of Object.entries(src || {})) {
      if (fld === "edits" && val && typeof val === "object") { const ed = dst.edits = { ...(dst.edits || {}) }; for (const [e, ev] of Object.entries(val)) if (!(e in ed)) ed[e] = ev; }
      else if (!(fld in dst)) dst[fld] = val;
    }
    return dst;
  };
  const recView = (f) => {
    const recs = keysOf(f).map((k) => store.tracks[k]).filter(Boolean);
    if (recs.length < 2) return recs[0];
    const v = {};
    for (const r of recs) fillRec(v, r);
    return v;
  };
  const eachRec = (f, fn) => { for (const k of keysOf(f)) if (store.tracks[k]) { fn(store.tracks[k]); cleanupRec(k); } };
  let dropboxRoots = null;
  const getDropboxRoots = () => {                                 // the client's info.json, wherever this OS keeps it (catalog.js dropboxInfoPaths)
    if (dropboxRoots) return dropboxRoots;
    let roots = [];
    for (const p of dropboxInfoPaths({ home: os.homedir() })) {
      let txt = ""; try { txt = fs.readFileSync(p, "utf8"); } catch { continue; }
      roots = dropboxRootsFromInfo(txt); if (roots.length) break;
    }
    return (dropboxRoots = roots);
  };
  const hintFor = (root) => rootHint(root, { platform, home: os.homedir(), dropboxRoots: getDropboxRoots() });
  setCloudRoots(cloudRoots({ platform, home: os.homedir(), env: process.env, dropboxRoots: getDropboxRoots() }));
  const SCHEMA = 4;   // 2: + places; 3: + crates, global `order` DROPPED; 4: Place-keyed tracks and crates, root bound per machine
  const EDITABLE = new Set(["title", "artist", "album", "genre", "key", "bpm", "comments", "energy"]);
  // A manual order belongs only to a crate (docs/library.md 6); the old global list is dropped, track records pass through.
  function migrate(s, from) {
    if (!s.tracks) s.tracks = {};
    for (const k of Object.keys(s.tracks)) if (s.tracks[k]) delete s.tracks[k].order;   // schema 1's per-entry ints
    if (!Array.isArray(s.places)) s.places = [];                                        // schema 1 -> 2
    migrateCrates(s);                                                                   // schema 2 -> 3 (drops `order`)
    const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };   // not isMounted: this runs inside openStore, before that const exists
    if (from < 4) migrateLibrary3to4(s, { platform, bind: (id, root) => { placeRoots.data[id] = root; placeRoots.save(); }, hintFor, mounted: isDir });   // 3 -> 4 (the keys move at boot, rekeyAll)
    return s;
  }
  // THE ONE WRITER (store.js): `tracks` merges per key, places and crates per element id; a newer file loads read-only; a migrated one is written back.
  const libFile = openStore({ name: "library.json", kind: "doc", schema: SCHEMA, maps: ["tracks"], lists: ["places", "crates"], migrate, debounceMs: 200 });
  const store = libFile.data;                                          // { tracks, places, crates }
  if (!Array.isArray(store.places)) store.places = [];
  if (!Array.isArray(store.crates)) store.crates = [];
  function saveSoon() { libFile.save(); }
  function flushStore() { libFile.flush(); flushCatalogs(); }
  // Another computer's edits landed: drop keying caches, re-fold every row IN MEMORY, the panel refetches. Never invalidate() (a full set rescan).
  libFile.onReload = () => { boundCache = null; fpKeys = null; dropRows(); for (const r of setRows) applyOverrides(r); remerge(); say({ t: "libscan", phase: "done" }); };

  const entry = (key) => store.tracks[key] || (store.tracks[key] = newRec(key));  // lazy per-file record
  function newRec(key) { const fp = core.fpOf ? core.fpOf(keyToFile(key)) : null; if (!fp) return {}; fpKeys = null; return { fp }; }   // a record made after its file decoded carries the fp at once

  // THE KEY FOLD, shared by the Library's Key cell and the deck's chip (keyFor): the EDIT (incl. "" = cleared) > tag key > detection (keyAuto).
  // `auto` marks a detection; cam undefined = no layer has an opinion. Never re-implement either half.
  function foldKey(rec, tagCam) {
    const ed = rec && rec.edits ? rec.edits.key : undefined;
    if (ed !== undefined) return { cam: ed === "" ? "" : ((core.keyToCamelot && core.keyToCamelot(ed)) || ed), auto: false };
    if (tagCam) return { cam: tagCam, auto: false };
    const ka = rec && rec.keyAuto;
    if (ka && ka.cam) return { cam: ka.cam, auto: true };
    return { cam: undefined, auto: false };
  }

  // overlay a stored record onto a freshly-scanned track (edits win)
  function applyOverrides(t) {
    rowJson.delete(t);
    const rec = recView(t.file);                           // by alias, merged: the record may live under a shallower Place's key (nested Places)
    // key-provenance reset FIRST: a detected Key is blanked before the overlays refill it (after them it wiped a just-typed edit).
    if (t.keyAuto) { t.key = ""; t.keyColor = null; }
    t.keyAuto = false;
    const tagCam = t.key;                                // the file's own key, captured BEFORE the edit loop below overwrites the cell
    if (rec && rec.edits) {
      // "" is the CLEARED sentinel (show blank); absent = show the tag. Reverting to the tag is revertTrack().
      for (const f of EDITABLE) if (rec.edits[f] !== undefined) t[f] = rec.edits[f];
      if (rec.edits.bpm !== undefined) {
        const n = Number(rec.edits.bpm);
        t.bpm = rec.edits.bpm === "" ? null : (Number.isFinite(n) ? n : t.bpm);
      }
    }
    t.origColor = (rec && rec.origColor) || null;   // the clip's colour before the FIRST library recolour (null = never recoloured here)
    // THE LIBRARY COLOUR: a track with no clip shows the stored colour; a clip's own colour wins while there is one.
    if (!t.color && rec && rec.color) t.color = rec.color;
    // energy: the edit, else the file's tag (set unconditionally so clearing falls back). playedAt is store-owned.
    t.energy = (rec && rec.edits && rec.edits.energy !== undefined)
      ? (rec.edits.energy === "" ? null : rec.edits.energy)     // "" = cleared on purpose; do NOT fall through to the tag
      : (t.energyTag != null ? t.energyTag : null);
    t.playedAt = (rec && rec.playedAt) || null;
    t.noWarp = !!(rec && rec.noWarp);                    // NEVER AUTO-WARP (the user's mark): every load plays the file as it is
    t.edited = !!(rec && rec.edits && Object.keys(rec.edits).length);   // drives the row menu's "Restore tags from file"
    // THE Key cell via foldKey (same as the deck). A typed key normalizes to Camelot; t.keyAuto dims a detection.
    // cam undefined = no layer has a key: leave the cell as found (writing "" over a stub blanks a displayed row).
    const kf = foldKey(rec, tagCam);
    if (kf.cam !== undefined) {
      t.key = kf.cam;
      t.keyColor = kf.cam && core.camelotColor ? core.camelotColor(kf.cam) : null;
      t.keyAuto = kf.auto;
    }
    return t;
  }

  // drop a store record once it carries no user data at all (edits/origColor/playedAt/keyAuto all gone)
  function cleanupRec(key) {
    const rec = store.tracks[key];
    if (rec && (!rec.edits || !Object.keys(rec.edits).length) && !rec.origColor && !rec.color && !rec.playedAt && !rec.keyAuto && !rec.noWarp) delete store.tracks[key];
  }

  // ---- detected-key store (keyAuto): {cam, conf, mtime} per untagged file; cam:null = undetectable, not re-chewed. Display fold in applyOverrides ----
  function keyAutoNeeded(file, mtime, force) {
    const rec = recView(file);
    if (rec && rec.edits && rec.edits.key !== undefined) return false;   // the user owns this cell (even cleared)
    if (force) return true;
    const ka = rec && rec.keyAuto;
    return !(ka && ka.mtime === mtime);
  }
  function setKeyAuto(file, { cam, conf, mtime }) {
    const rec = entry(recKey(store.tracks, file));
    rec.keyAuto = { cam: cam || null, conf: +(+(conf || 0)).toFixed(3), mtime: mtime || 0 };
    saveSoon();
    const row = cache.tracks.find((t) => t.file === file);
    if (row) applyOverrides(row);                             // the cached row's Key cell updates in place
    // A detection landing notifies the deck side (keyChanged) so a deck holding the file re-folds its chip now.
    if (core.keyChanged) core.keyChanged(file);
  }
  // THE DECK'S NAME through the same user-data layer (edit > "" cleared > tag). Returns the parts; the deck composes and falls back.
  function nameFor(file, meta) {
    const ed = (recView(file) || {}).edits || {};
    const fold = (f) => (ed[f] !== undefined ? (ed[f] === "" ? "" : String(ed[f]).trim()) : String((meta && meta[f]) || "").trim());
    return { artist: fold("artist"), title: fold("title") };
  }

  // THE DECK's Key via foldKey. Returns "" when cleared (an answer, not "nothing"): compare against the tag.
  function keyFor(file, tagCam) {
    const kf = foldKey(recView(file), tagCam || "");
    return kf.cam === undefined ? (tagCam || "") : kf.cam;
  }

  async function doScan() {
    const tracks = await core.song.get("tracks");
    // kicked off now so the one cache-dir read overlaps the track/slot scans below (ready by the time we build rows).
    const analyzedP = core.analyzedFiles ? core.analyzedFiles().catch(() => new Set()) : Promise.resolve(new Set());
    // 1) usable source tracks: skip group tracks (MIDI clips filtered per clip). STEM SONGS ride the walk (docs/stems.md 4); occupied scene rows are noted.
    const groupsNext = [], poolNext = [], cellsNext = new Map(), occupiedNext = new Set();
    let rowsNext = 0;
    const infos = (await mapLimit(tracks, 12, async (t, ti) => {
      const [foldable, nm, gt] = await Promise.all([t.get("is_foldable").catch(() => false), t.get("name").catch(() => ""), t.get("group_track").catch(() => null)]);
      const trackName = nm || "";
      if (foldable) { groupsNext.push({ ti, id: t.raw ? t.raw.id : null, name: trackName }); return null; }
      let slots = []; try { slots = await t.get("clip_slots"); } catch {}
      return { ti, slots, trackName, gid: gt && gt.raw ? gt.raw.id : null, pool: POOL_TRACK_K(trackName) };
    })).filter(Boolean);

    // 2) find the (track, scene) cells that actually hold a clip.
    const cells = [];
    await mapLimit(infos, 12, async (info) => {
      const has = await mapLimit(info.slots, 24, async (s) => { try { return await s.get("has_clip"); } catch { return false; } });
      rowsNext = Math.max(rowsNext, info.slots.length);
      info.slots.forEach((slot, si) => { if (has[si]) { occupiedNext.add(si); cells.push({ ti: info.ti, si, slot, trackName: info.trackName, pool: info.pool }); } });
    });

    // 3) read each clip's metadata; dedupe by file path (a track + its loaded duplicate collapse to one entry).
    const analyzed = await analyzedP;   // Set of analyzed-file path-hashes (O(1) lookup per row); empty set if the cache is off/unreadable
    const byFile = new Map();
    const inputsNext = new Map();       // fresh statusInputs, swapped in only when the scan lands (a failed scan keeps the old)
    await mapLimit(cells, 16, async (cell) => {
      // A DECK COPY NEVER MAKES A ROW (docs/library.md 4): skipped before the reads; a file whose only clips are copies lists as its folder row.
      if (core.isAppCopy && core.isAppCopy(cell.ti, cell.si)) return;
      const clip = await cell.slot.get("clip");
      if (!clip) return;
      if (cell.pool) { const f = await clip.get("file_path").catch(() => null); if (f) poolNext.push({ k: cell.pool, si: cell.si, file: f }); return; }   // THE POOL: a prepared song, never a row
      // ONE parallel batch per clip; is_audio_clip/file_path stay uncaught (a blip skips the row this scan), the rest only blank their field.
      const [isAudio, file, name, lenBeats, colorRaw, warp, warping, warpMode, looping, muted] = await Promise.all([
        clip.get("is_audio_clip"),
        clip.get("file_path"),
        clip.get("name").catch(() => ""),
        clip.get("length").catch(() => 0),
        clip.get("color").catch(() => null),
        clip.get("warp_markers").catch(() => []),
        clip.get("warping").catch(() => null),
        clip.get("warp_mode").catch(() => null),
        clip.get("looping").catch(() => false),
        clip.get("muted").catch(() => false),
      ]);
      if (isAudio && file) cellsNext.set(`${cell.ti}:${cell.si}`, { file, len: lenBeats, looping: !!looping, muted: !!muted, name: (name || "").trim(), bpm: bpmFromWarp(warp), gid: (infos.find((x) => x.ti === cell.ti) || {}).gid ?? null });
      if (!isAudio || !file || byFile.has(file)) return;
      const meta = await core.readFileMeta(file);
      const bpm = bpmFromWarp(warp);
      // LOOP vs TRACK: below LONG_TRACK_BEATS (the warp check's gate) is a loop; unknown length = track.
      const isLoop = lenBeats > 0 && lenBeats < LONG_TRACK_BEATS;
      const clipName = (name || "").trim();   // the clip's name in Live; the middle fallback for `title` (see baseFields)
      // WARP-ACCURATE "analyzed" (warpAnalyzed; path-hash fallback). Pre-read props ride along so warp_markers isn't read twice.
      const cachedNow = core.warpAnalyzed
        ? await core.warpAnalyzed(clip, { filePath: file, lengthBeats: lenBeats, warpMarkers: Array.isArray(warp) ? warp : [], warping })
        : (core.filePrefix ? analyzed.has(core.filePrefix(file)) : false);
      let missing = false; try { missing = !fs.existsSync(file); } catch {}   // moved/deleted file -> its own honest status (not a generic analyze "failed")
      const inputs = {
        warping, warpMode, markers: Array.isArray(warp) ? warp.length : 0, lenBeats,
        bpmWarp: bpm, bpmTag: meta.bpm, cached: cachedNow, warpArray: Array.isArray(warp) ? warp : [], missing,
      };
      inputsNext.set(file, inputs);
      const status = computeWarpStatus({ ...inputs, grid: core.gridState ? core.gridState(file, inputs.warpArray) : null, prepNote: core.prepNote ? core.prepNote(file) : null, warpPro: core.warpPro ? core.warpPro() : true, proIgnored: core.proIgnored ? core.proIgnored(file, inputs.warpMode) : false });
      byFile.set(file, applyOverrides({
        id: file, file, fileName: baseName(file),
        srcTrackIdx: cell.ti, srcSceneIdx: cell.si, track: cell.trackName || "",
        clipName,          // kept so revertTrack can re-derive `title` with the same clip-name fallback used here
        ...baseFields(meta, clipName, file, inputs),   // energyTag = "Energy 7" (Mixed In Key), the Energy column's fallback
        year: meta.year || null, format: formatLabel(meta),
        durationSec: meta.durationSec != null ? Math.round(meta.durationSec) : null,
        color: colorRaw != null ? core.colorToHex(colorRaw) : null,
        isLoop,
        status,
      }));
    });

    // Duplicate flagging (post-pass): rows sharing a PCM fingerprint (core.dupesOf). Hover only.
    if (core.dupesOf) {
      for (const [file, row] of byFile) {
        const dups = core.dupesOf(file).filter((p) => p !== file && byFile.has(p));
        if (!dups.length) continue;
        const inp = inputsNext.get(file);
        if (!inp) continue;
        inp.dupes = dups.map(baseName);
        row.status = computeWarpStatus({ ...inp, grid: core.gridState ? core.gridState(file, inp.warpArray) : null, prepNote: core.prepNote ? core.prepNote(file) : null, warpPro: core.warpPro ? core.warpPro() : true, proIgnored: core.proIgnored ? core.proIgnored(file, inp.warpMode) : false });
      }
    }
    const list = [...byFile.values()].sort((a, z) => a.title.localeCompare(z.title, undefined, { sensitivity: "base" }));
    setRows = list;
    statusInputs = inputsNext;
    for (const g of groupsNext) g.kids = infos.filter((x) => x.gid != null && x.gid === g.id && !x.pool).map((x) => x.ti);
    setScan = { groups: groupsNext, cells: cellsNext, pool: poolNext, occupied: occupiedNext, rows: rowsNext, trackNames: new Map(infos.map((x) => [x.ti, x.trackName])) };
    remerge(Date.now());
    if (core.onScanned) try { core.onScanned(list); } catch {}   // fire-and-forget: feeds the auto-analyze of never-seen SET tracks
    return cache;
  }
  // The merged list: set rows first (a file in both = ONE row, "both"), then each Place's TRACK rows (samples list under their folder only).
  function remerge(scannedAt = cache.scannedAt) {
    const disk = [];
    // a SAMPLE the set holds merges too, so its set row keeps its Place, folder and loop flag (else it vanished from its folder)
    const setKeys = new Set(setRows.map((r) => mergeKey(r.file)));
    for (const pl of activePlaces()) for (const r of placeTrackRows(pl, setKeys)) disk.push(r);
    buildSongs();
    const plain = (r) => !songs.hide.has(mergeKey(r.file));             // a stem file is never a plain row: its song is
    cache = { tracks: mergeSources(setRows.filter(plain), disk.filter(plain), mergeKey).concat(songs.rows), scannedAt };
  }

  // ================= STEM SONGS (docs/stems.md 4) =================
  // ONE ROW PER SONG from (a) a song .als under a Place, (b) N clips of one scene row, (c) N files a separation tool named (stem-songs.js).
  // First source names it (a > b > c). PREPARED = the pool holds the file list in one row. Stem files never list as tracks.
  let songs = { rows: [], byId: new Map(), hide: new Set() };
  const alsSongs = new Map();                                        // placeId -> Map(rel -> parsed song | { ok:false })
  const alsWalks = new Map();                                        // placeId -> the walk's Map(rel -> { size, mtime }) of .als files
  const alsParsed = new Map();                                       // abs path -> { sig: "size:mtime", res }
  const ALS_MAX_BYTES = 8 * 1024 * 1024;                             // a song .als is a few hundred KB; a production or a DJ set this big is not read
  const gunzip = (buf) => (buf[0] === 0x1f && buf[1] === 0x8b                                   // Live writes gzip; a set saved uncompressed is read as it is
    ? new Promise((res, rej) => zlib.gunzip(buf, { maxOutputLength: 256 * 1024 * 1024 }, (e, out) => (e ? rej(e) : res(out))))
    : Promise.resolve(buf));
  const isFileSync = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  async function parsePlaceSongs(pl, als) {
    const out = new Map();
    for (const [rel, st] of als || []) {
      const abs = placeAbs(pl, rel), sig = `${st.size}:${st.mtime}`;
      const hit = alsParsed.get(abs);
      if (hit && hit.sig === sig) { out.set(rel, hit.res); continue; }
      let res;
      try {
        const fst = await fs.promises.stat(abs);
        if (fst.size > ALS_MAX_BYTES) res = { ok: false, reason: "too big to be a song" };
        else if (fst.size > 0 && fst.blocks === 0) res = { ok: false, reason: "online only" };   // never materialize a cloud placeholder to read it
        else res = parseSongAls((await gunzip(await fs.promises.readFile(abs))).toString("utf8"), { alsDir: path.dirname(abs), join: (a, b) => path.join(a, ...b.split("/")), exists: isFileSync });
      } catch (e) { res = { ok: false, reason: `unreadable (${e.code || e.message})` }; }
      alsParsed.set(abs, { sig, res });
      out.set(rel, res);
    }
    alsSongs.set(pl.id, out);
  }
  // A song .als from anywhere on disk (a Finder drop onto a deck): read now, shaped like its Library row, the pool matched.
  async function alsSongAt(abs) {
    let fst; try { fst = await fs.promises.stat(abs); } catch (e) { return { error: `That Live set is not readable (${e.code || e.message})` }; }
    if (fst.size > ALS_MAX_BYTES) return { error: "Not a song - too big to be a song" };
    if (fst.size > 0 && fst.blocks === 0) return { error: "That Live set is online only - download it first" };
    let s; try { s = parseSongAls((await gunzip(await fs.promises.readFile(abs))).toString("utf8"), { alsDir: path.dirname(abs), join: (a, b) => path.join(a, ...b.split("/")), exists: isFileSync }); }
    catch (e) { return { error: `That Live set is not readable (${e.code || e.message})` }; }
    if (!s.ok) return { error: `Not a song - ${s.reason}` };
    const meta = songMeta(path.basename(abs)), files = s.stems.map((x) => x.file || x.want);
    const m = { src: "als", id: "song:" + abs, als: abs, folder: path.dirname(abs), title: meta.title, artist: meta.artist, bpm: gridBpm(s.stems[0].clip.targets) || meta.bpm, key: meta.key,
      n: s.n, files, roles: s.stems.map((x) => x.role), stems: s.stems, missing: s.stems.filter((x) => x.missing).map((x) => x.want), groupName: s.groupName, durationSec: s.durationSec, fkey: filesKey(files, mergeKey) };
    const pool = setScan ? poolIndex(setScan.pool, mergeKey).get(m.fkey) : null;
    m.pool = pool && pool.n === m.n ? { row: pool.row } : null;
    return { song: m };
  }
  const diskSetMemo = new WeakMap();                                 // catalog files object -> its stem sets (a new walk = a new object)
  function diskSetsOf(pl, cat) {
    let v = diskSetMemo.get(cat.files);
    if (!v) {
      const files = [];
      for (const [rel, e] of Object.entries(cat.files)) if (e && e.avail !== "missing") files.push({ file: placeAbs(pl, rel), dir: dirOf(rel), base: baseName(rel), dur: e.dur ?? null, title: (e.tags && e.tags.title) || "" });
      v = diskStemSets(files);
      diskSetMemo.set(cat.files, v);
    }
    return v;
  }
  const upMeta = (dir) => {                                           // the nearest folder name that carries a tempo or a key ("121 - Song - Gm")
    let d = dir;
    for (let k = 0; k < 3 && d; k++) { const m = songMeta(path.basename(d)); if (m.bpm || m.key) return m; d = d.includes("/") ? d.slice(0, d.lastIndexOf("/")) : ""; }
    return null;
  };
  function buildSongs() {
    const models = new Map(), refused = [];
    const add = (m) => { const same = m.files.map((f) => mergeKey(f)).sort().join("\n"); const cur = models.get(same); if (!cur) { models.set(same, { ...m, fkey: filesKey(m.files, mergeKey) }); return; } if (!cur.cells && m.cells) cur.cells = m.cells; };   // one song whatever the order its source lists the stems in
    // (a) the song .als files
    for (const pl of activePlaces()) {
      const m = alsSongs.get(pl.id); if (!m) continue;
      const cat = loadCatalog(pl); if (cat.mounted === false) continue;
      for (const [rel, s] of m) {
        if (s && !s.ok && songLikeName(path.basename(rel))) { const meta = songMeta(path.basename(rel)), abs = placeAbs(pl, rel); refused.push({ id: "song:" + abs, als: abs, place: pl.id, folder: dirOf(rel), rel, title: meta.title, artist: meta.artist, bpm: meta.bpm, key: meta.key, refused: s.reason, addedAt: ((alsWalks.get(pl.id) || new Map()).get(rel) || {}).mtime || null }); continue; }
        if (!s || !s.ok) continue;
        const abs = placeAbs(pl, rel), meta = songMeta(path.basename(rel));
        const st = (alsWalks.get(pl.id) || new Map()).get(rel) || {};
        add({ src: "als", id: "song:" + abs, als: abs, place: pl.id, folder: dirOf(rel), rel, title: meta.title, artist: meta.artist, bpm: gridBpm(s.stems[0].clip.targets) || meta.bpm, key: meta.key,
          n: s.n, files: s.stems.map((x) => x.file || x.want), roles: s.stems.map((x) => x.role), stems: s.stems, missing: s.stems.filter((x) => x.missing).map((x) => x.want), groupName: s.groupName, durationSec: s.durationSec, addedAt: st.mtime || null });
      }
    }
    // (b) stems already in the set
    if (setScan) {
      const spans = [...(core.stemSpans ? core.stemSpans() : []).map((x) => ({ ...x, kind: "deck" })),
        ...setScan.groups.filter((g) => g.kids && g.kids.length >= 2).map((g) => ({ tis: g.kids, name: g.name, kind: "group" }))];
      const cell = (ti, si) => setScan.cells.get(`${ti}:${si}`) || null;
      for (const sg of setStemSongs(spans, cell, setScan.rows)) {
        const nm = songName(sg.files, sg.clipNames[0] || sg.name), meta = songMeta(sg.name || "");
        add({ src: "set", id: "song:set:" + sg.tis.join(",") + ":" + sg.row, title: nm || sg.name || "Stems", artist: "", bpm: (cell(sg.tis[0], sg.row) || {}).bpm || meta.bpm || null, key: meta.key || null,
          n: sg.files.length, files: sg.files, roles: sg.files.map((f, k) => alsRole(sg.clipNames[k], setScan.trackNames.get(sg.tis[k]), f)), cells: sg.tis.map((ti) => ({ ti, si: sg.row })), trackNames: sg.tis.map((ti) => setScan.trackNames.get(ti) || ""), missing: [] });
      }
    }
    // (c) stem sets on disk
    for (const pl of activePlaces()) {
      const cat = loadCatalog(pl); if (!cat || cat.mounted === false || !cat.files) continue;
      for (const ds of diskSetsOf(pl, cat)) {
        const t0 = ds.titles[0], sameTitle = t0 && ds.titles.every((t) => t === t0);
        const meta = upMeta(ds.dir);
        add({ src: "disk", id: "song:disk:" + placeAbs(pl, ds.dir || ".") + "|" + filesKey(ds.files.map((f) => path.basename(f))), place: pl.id, folder: ds.dir, title: sameTitle ? t0 : ds.bare ? path.basename(ds.dir) || "Stems" : songName(ds.files, "Stems"),
          artist: "", bpm: meta && meta.bpm, key: meta && meta.key, n: ds.files.length, files: ds.files, roles: ds.roles, missing: [], durationSec: ds.dur != null ? Math.round(ds.dur) : null });
      }
    }
    const pidx = setScan ? poolIndex(setScan.pool, mergeKey) : new Map();
    const rows = [], byId = new Map(), hide = new Set();
    for (const m of models.values()) {
      for (const f of m.files) if (f) hide.add(mergeKey(f));
      const pool = pidx.get(m.fkey);
      m.pool = pool && pool.n === m.n ? { row: pool.row } : null;
      const facts = core.songFacts ? core.songFacts(m.files) : null;   // what a load of this song measured on the sum (key) and the grid it got (BPM)
      if (facts && facts.bpm && !m.bpm) m.bpm = facts.bpm;
      const keyCam = m.key || (facts && facts.key) || null;
      const avail = m.missing.length ? "missing" : "ok";
      const detail = m.missing.length ? `${m.missing.length} stem file${m.missing.length === 1 ? "" : "s"} not found: ${m.missing.map((f) => path.basename(f || "?")).join(", ")}`
        : m.pool ? "In the set - it loads as a copy of the clips the app keeps in its own tracks"
        : "Not in the set - it loads straight from its files (a few seconds); Add to set makes it instant";
      const row = {
        id: m.id, kind: "song", songSrc: m.src, file: m.id, fileName: m.als ? path.basename(m.als) : path.basename(m.folder || m.files[0] || ""),
        title: m.title || "Stems", artist: m.artist || "", album: "", genre: "", comments: "", key: keyCam || "", keyColor: keyCam && core.camelotColor ? core.camelotColor(keyCam) : null,
        bpm: m.bpm ? Math.round(m.bpm * 10) / 10 : null, source: m.src === "set" ? "set" : "disk", place: m.place || null, rel: m.rel || null, folder: m.folder != null ? m.folder : null,
        srcTrackIdx: -1, srcSceneIdx: -1, track: m.src === "set" ? (m.trackNames || []).join(", ") : "", durationSec: m.durationSec ?? null, addedAt: m.addedAt || null, color: null, isLoop: false, avail,
        stemN: m.n, stems: m.files.map((f, k) => ({ role: m.roles[k], file: f, name: path.basename(f || ""), missing: m.missing.includes(f), active: m.stems ? m.stems[k].active !== false : true })),
        prepared: !!m.pool, status: { state: m.pool ? "ok" : "none", ready: avail === "ok", missing: avail !== "ok", detail },
      };
      rows.push(row); byId.set(m.id, m);
    }
    for (const m of refused) {
      if (byId.has(m.id)) continue;
      const keyCam = m.key || null, detail = `Not a song - ${m.refused}`;
      rows.push({ id: m.id, kind: "song", songSrc: "als", file: m.id, fileName: path.basename(m.als), title: m.title || path.basename(m.als, ".als"), artist: m.artist || "", album: "", genre: "", comments: "",
        key: keyCam || "", keyColor: keyCam && core.camelotColor ? core.camelotColor(keyCam) : null, bpm: m.bpm || null, source: "disk", place: m.place, rel: m.rel, folder: m.folder, srcTrackIdx: -1, srcSceneIdx: -1,
        track: "", durationSec: null, addedAt: m.addedAt, color: null, isLoop: false, avail: "missing", stemN: 0, stems: [], refused: m.refused, prepared: false, status: { state: "none", ready: false, missing: true, detail } });
      byId.set(m.id, m);
    }
    songs = { rows, byId, hide };
  }

  // ================= PLACES + THE CATALOG (docs/library.md 2, 3, 8) =================
  // A Place's catalog is DISPOSABLE, one file per Place (catalog/<id>.json), keyed by Place-relative path. Records stay in library.json.
  const CATALOG_DIR = dataPath("catalog");
  const catalogs = new Map();                                   // placeId -> { schemaVersion, root, scannedAt, files, mounted, counts, tree }
  const placeScans = new Map();                                 // placeId -> in-flight scan promise
  const catPath = (id) => path.join(CATALOG_DIR, `${id}.json`);
  const placeById = (id) => store.places.find((p) => p.id === id && !p.removed) || null;
  // ONE WALK PER PLACE PER APP RUN. Never test store.places (it holds a TOMBSTONE per removed Place: a permanent rescan loop). An UNMOUNTED Place gives its claim back.
  const scannedThisRun = new Set();
  function activePlaces() { return store.places.filter((p) => !p.removed); }   // a removed Place stays as a tombstone so a re-add revives its id (and records)
  const isMounted = (root) => { try { return !!root && fs.statSync(root).isDirectory(); } catch { return false; } };
  // THE ROOT ON THIS MACHINE: the local binding, else the first candidate that is a directory, bound as found. Null = not here.
  function rootOf(pl) {
    if (!pl) return null;
    const b = placeRoots.data[pl.id]; if (b) return b;
    for (const c of rootCandidates(pl, { platform, home: os.homedir(), dropboxRoots: getDropboxRoots() })) if (isMounted(c)) { bindRoot(pl, c); return c; }
    return null;
  }
  function bindRoot(pl, root) {
    placeRoots.data[pl.id] = root; placeRoots.save(); boundCache = null; dropRows();
    if (!pl.roots || typeof pl.roots !== "object") pl.roots = {};
    if (pl.roots[platform] !== root) { pl.roots[platform] = root; pl.hint = hintFor(root); saveSoon(); }
  }
  // The root rows are spelled with: bound, else this platform's last, else any (an absent Place still lists its catalog).
  const displayRoot = (pl) => rootOf(pl) || (pl.roots && (pl.roots[platform] || Object.values(pl.roots)[0])) || null;
  // RELOCATE BY CONTENT (docs/history/library.md 9): another volume + the root's tail binds when 3 catalogued files match size and mtime. Stats are ASYNC.
  const volOpts = { fs, platform, env: process.env };
  const statAsync = async (p) => { try { return await fs.promises.stat(p); } catch { return null; } };
  const mountedAsync = async (root) => { const st = root ? await statAsync(root) : null; return !!st && st.isDirectory(); };
  const volumesAsync = () => listVolumesAsync({ fsp: fs.promises, platform, env: process.env });
  async function movedRoot(pl, cat, volumes = null) {
    const probe = Object.keys(cat.files || {}).slice(0, 3);
    if (!probe.length) return null;
    for (const c of relocateCandidates(displayRoot(pl), volumes || (await volumesAsync()), volOpts)) {
      const sts = await Promise.all(probe.map((rel) => statAsync(path.join(c, ...rel.split("/")))));
      if (probe.every((rel, i) => { const e = cat.files[rel], st = sts[i]; return !!st && st.size === e.size && Math.round(st.mtimeMs) === e.mtime; })) return c;
    }
    return null;
  }
  const placeAbs = (pl, rel) => path.join(displayRoot(pl) || `<${pl.id}>`, ...rel.split("/"));
  const relIndex = (files) => { const m = new Map(); for (const r of Object.keys(files || {})) m.set(keyRel(r), r); return m; };   // key rel -> the catalog's own spelling
  // THE STANDING REKEY RULE: an absolute key under a bound Place moves onto its Place key; Place keys never move (aliases).
  function rekeyAll() {
    const b = bound(); let n = 0;
    n += rekeyMap(store.tracks, b, platform);
    for (const c of store.crates) n += rekeyList(c.files, b, platform);
    if (n) saveSoon();
    for (const st of (core.pathKeyed ? core.pathKeyed() : [])) { try { if (rekeyMap(st.data, b, platform)) st.save(); } catch {} }
    return n;
  }
  // a key -> this machine's path (catalog spelling, else the set row's, else the key)
  function keyToFile(k) {
    const sp = splitKey(k);
    if (sp) {
      const pl = store.places.find((p) => p.id === sp.placeId);
      if (!pl) return k;
      const cat = loadCatalog(pl);
      return placeAbs(pl, (cat.byKey && cat.byKey.get(sp.rel)) || Object.keys(cat.lost).find((r) => keyRel(r) === sp.rel) || sp.rel);   // a file gone from disk keeps its own spelling (a crate ghost)
    }
    if (platform === "win32") { const t = cache.tracks.find((t) => foldAbs(t.file, platform) === k); if (t) return t.file; }
    return k;
  }
  // a slot whose file is gone resolves to a catalogued file with the same fingerprint (docs/history/library.md 9)
  const crateFile = (k) => { const f = keyToFile(k); if (!core.dupesOf || !path.isAbsolute(f) || locateInPlaces(f) || fs.existsSync(f)) return f; return core.dupesOf(f).find((p) => locateInPlaces(p)) || f; };
  const crateView = (c) => ({ ...c, files: c.files.map(crateFile) });
  const loadCatalog = (pl) => {
    if (catalogs.has(pl.id)) return catalogs.get(pl.id);
    const c = readJsonSafe(catPath(pl.id), null, (v) => v && typeof v === "object" && v.files && typeof v.files === "object");
    const cat = c && c.schemaVersion === CATALOG_SCHEMA ? c : { schemaVersion: CATALOG_SCHEMA, root: displayRoot(pl), scannedAt: 0, files: {} };
    if (!cat.lost || typeof cat.lost !== "object") cat.lost = {};         // rel -> { size, mtime, avail, at }: files that left this folder unpaired (docs/history/library.md 9)
    cat.mounted = isMounted(rootOf(pl)); cat.counts = placeCounts(cat.files); cat.tree = folderTree(cat.files); cat.byKey = relIndex(cat.files);
    catalogs.set(pl.id, cat);
    return cat;
  };
  const catSaveTimers = new Map();
  function writeCatalog(id) {
    catSaveTimers.delete(id);
    const cat = catalogs.get(id); if (!cat) return;
    try { fs.mkdirSync(CATALOG_DIR, { recursive: true }); writeJsonAtomic(catPath(id), { schemaVersion: CATALOG_SCHEMA, root: cat.root, scannedAt: cat.scannedAt, files: cat.files, lost: cat.lost }); }
    catch (e) { console.error(`catalog ${id} save:`, e.message); }
  }
  function saveCatalogSoon(pl) {
    clearTimeout(catSaveTimers.get(pl.id));
    catSaveTimers.set(pl.id, setTimeout(() => writeCatalog(pl.id), 300));
  }
  // a quit inside the 300 ms lost the catalog, and the next boot's walk could pair no move against an empty one
  function flushCatalogs() { for (const [id, t] of [...catSaveTimers]) { clearTimeout(t); writeCatalog(id); } }
  const say = (m) => { if (core.broadcast) try { core.broadcast(m); } catch {} };
  // The tag subset a catalog entry keeps (readFileMeta's fields minus nothing the row needs); dur = the duration.
  async function readEntryTags(abs) {
    const meta = await core.readFileMeta(abs).catch(() => ({}));
    const { durationSec, ...tags } = meta || {};
    return { tags, dur: durationSec > 0 ? Math.round(durationSec * 10) / 10 : null };
  }
  // MOVES (catalog.js pairMoves): a moved/renamed file takes its records, crate entries and path-keyed stores to the owner's key. An existing record wins.
  function applyMoves(pl, prev, next, removed) {
    const pairs = pairMoves(prev, next, removed);
    if (pairs.length) moveRecords(pairs.map(({ from, to }) => ({ oldAbs: placeAbs(pl, from), newAbs: placeAbs(pl, to) })), pl.name);
    return pairs;
  }
  // records follow a file from oldAbs to newAbs: a move inside a folder, between two folders (docs/history/library.md 9), or a Find applied
  function moveRecords(moves, label) {
    const keyed = core.pathKeyed ? core.pathKeyed() : [];
    let tracks = 0, other = 0, crated = 0;
    const canon = store.crates.map((c) => c.files.map(crateKey));   // each member resolved ONCE: a folder rename moves thousands of files
    for (const { oldAbs, newAbs } of moves) {
      const newKey = keyOf(newAbs);
      // EVERY alias's record moves (a track record folds them like a read).
      const move = (map, fold) => {
        if (map[newKey] !== undefined) return false;
        const ks = pathKeysOf(oldAbs).filter((k) => k !== newKey && map[k] !== undefined);   // never a copy's record through the fingerprint
        if (!ks.length) return false;
        let rec = map[ks[0]];
        if (fold && ks.length > 1) rec = ks.reduce((v, k) => fillRec(v, map[k]), {});
        for (const k of ks) delete map[k];
        map[newKey] = rec;
        return true;
      };
      if (move(store.tracks, true)) { tracks++; const rec = store.tracks[newKey]; if (rec && rec.file) rec.file = newAbs; }
      for (const st of keyed) if (move(st.data)) { other++; st.save(); }
      const was = keyOf(oldAbs);
      store.crates.forEach((c, ci) => { const ks = canon[ci], i = ks.indexOf(was); if (i >= 0 && !ks.includes(newKey)) { c.files[i] = newKey; ks[i] = newKey; crated++; } });
    }
    if (tracks || crated) { saveSoon(); fpKeys = null; }
    if (tracks || other || crated) console.log("[places] " + label + ": " + moves.length + " moved file(s) - records followed: " + tracks + " track, " + other + " loudness/Pro-ignore, " + crated + " crate entr" + (crated === 1 ? "y" : "ies"));
  }
  // CROSS-FOLDER MOVES: pair arrivals with every folder's lost pool once no scan runs
  const arrivals = new Map();                                           // placeId -> rels that arrived since the last pairing
  function pairAcross() {
    if (!arrivals.size) return;
    const cats = activePlaces().map((pl) => ({ pl, cat: loadCatalog(pl) })), byId = new Map(cats.map((c) => [c.pl.id, c]));
    const lost = [], came = [];
    for (const { pl, cat } of cats) {
      for (const [rel, e] of Object.entries(cat.lost)) lost.push({ place: pl.id, rel, e });
      const came0 = arrivals.get(pl.id);
      if (came0) { for (const rel of came0) if (cat.files[rel]) came.push({ place: pl.id, rel, e: cat.files[rel] }); else came0.delete(rel); if (!came0.size) arrivals.delete(pl.id); }
    }
    if (!came.length) return;
    const pairs = lost.length ? pairLost(lost, came, cats.map(({ pl, cat }) => ({ place: pl.id, files: cat.files }))) : [];
    // An unpaired arrival WAITS only while another catalog still lists a gone file of its signature. A copy never takes the records.
    const paired = new Set(pairs.map(({ to }) => to.place + "\0" + to.rel)), sigs = new Map();
    for (const { pl, cat } of cats) for (const [rel, e] of Object.entries(cat.files)) { const s = moveSig(e); if (s) { const a = sigs.get(s); if (a) a.push({ pl, rel }); else sigs.set(s, [{ pl, rel }]); } }
    const drop = (a) => { const set = arrivals.get(a.place); if (set) { set.delete(a.rel); if (!set.size) arrivals.delete(a.place); } };
    for (const a of came) {
      if (paired.has(a.place + "\0" + a.rel)) { drop(a); continue; }
      const twins = (sigs.get(moveSig(a.e)) || []).filter((t) => !(t.pl.id === a.place && t.rel === a.rel));
      if (!twins.some((t) => !fs.existsSync(placeAbs(t.pl, t.rel)))) drop(a);
    }
    if (!pairs.length) return;
    moveRecords(pairs.map(({ from, to }) => ({ oldAbs: placeAbs(byId.get(from.place).pl, from.rel), newAbs: placeAbs(byId.get(to.place).pl, to.rel) })), "across folders");
    for (const { from, to } of pairs) {
      const f = byId.get(from.place), t = byId.get(to.place), le = f.cat.lost[from.rel], te = t.cat.files[to.rel];
      if (le && le.seenAt > 0 && te) { te.seenAt = le.seenAt; saveCatalogSoon(t.pl); }
      delete f.cat.lost[from.rel]; saveCatalogSoon(f.pl);
      rowCache.delete(t.cat.files[to.rel]);                              // the arrival's row may have folded before its records came
    }
  }
  // The scan: stat walk (0.8 s per 95,000 files), diff, then tags for new/changed AVAILABLE files, four at a time.
  function scanPlace(pl, { force = false } = {}) {
    if (placeScans.has(pl.id)) return placeScans.get(pl.id);
    scannedThisRun.add(pl.id);                                          // claimed BEFORE the await, so a second GET arriving mid-walk does not queue another
    const run = (async () => {
      const cat = loadCatalog(pl);
      let root = rootOf(pl);
      if (!(await mountedAsync(root))) {
        const moved = await movedRoot(pl, cat);
        if (moved) { console.log(`[places] ${pl.name}: found at ${moved} (three files match by size and date)`); bindRoot(pl, moved); rekeyAll(); root = moved; }
      }
      const wasMounted = cat.mounted;
      cat.mounted = await mountedAsync(root);
      if (wasMounted !== cat.mounted) dropRows();
      // An unmounted Place gives the claim back (one stat, cannot reopen the rescan loop).
      if (!cat.mounted) { scannedThisRun.delete(pl.id); cat.counts = placeCounts(cat.files); cat.tree = folderTree(cat.files); cat.byKey = relIndex(cat.files); remerge(); return cat; }
      const t0 = Date.now();
      say({ t: "libscan", place: pl.id, name: pl.name, phase: "walk" });
      // the walk runs in the analysis worker (core.runWalk): a slow USB drive or a hung share used to stall ticks, decks and MIDI
      const wr = core.runWalk ? await core.runWalk({ root, excludes: pl.excludes || [] }) : null;
      const w = wr ? { files: new Map(wr.files), dirs: new Set(wr.dirs), errors: wr.errors, truncated: wr.truncated, als: new Map(wr.als || []) } : walkPlace(root, { fs, excludes: pl.excludes || [] });
      alsWalks.set(pl.id, w.als || new Map());
      await parsePlaceSongs(pl, w.als).catch((e) => console.error(`[songs] ${pl.name}:`, e.message));
      const prevFiles = cat.files;
      const under = underAnyRoot(root, getDropboxRoots());
      const { next, tagWork, removed } = diffCatalog(cat.files, w.files, { underDropbox: under, underCloud: underCloud(root, platform) });   // forced too: with no prev nothing is removed, so a move never paired
      // The walk hit its cap: files past it keep their records (not removed); logged and shown.
      if (w.truncated) {
        for (const rel of Object.keys(cat.files)) if (!next[rel]) next[rel] = cat.files[rel];
        console.warn(`[places] ${pl.name}: over ${WALK_MAX_FILES} audio files - the walk stopped there; the rest keep their last known state`);
      }
      if (!w.truncated) {                                                   // a walk that stopped at its cap cannot tell a move from a file it never reached
        const pairs = applyMoves(pl, cat.files, next, removed);
        for (const m of pairs) { const was = cat.files[m.from]; if (was && was.seenAt > 0) next[m.to].seenAt = was.seenAt; }   // a moved file keeps its Added date
        const movedFrom = new Set(pairs.map((m) => m.from)), movedTo = new Set(pairs.map((m) => m.to)), now = Date.now();
        for (const rel of removed) if (!movedFrom.has(rel)) { const e = cat.files[rel]; cat.lost[rel] = { size: e.size, mtime: e.mtime, avail: e.avail, at: now, seenAt: e.seenAt }; }
        for (const rel of Object.keys(cat.lost)) if (next[rel] || now - cat.lost[rel].at > CATALOG_KEEP_MS) delete cat.lost[rel];
        const came = arrivals.get(pl.id) || new Set();
        for (const rel of Object.keys(next)) if (!cat.files[rel] && !movedTo.has(rel)) came.add(rel);
        if (came.size) arrivals.set(pl.id, came);
      }
      if (force) { const owed = new Set(tagWork); for (const rel of Object.keys(next)) if (next[rel].avail === "ok" && !owed.has(rel)) { next[rel].tags = null; tagWork.push(rel); } }
      cat.root = root; cat.errors = w.errors;
      let done = 0;
      const total = tagWork.length;
      const t1 = Date.now();
      await mapLimit(tagWork, 4, async (rel) => {
        const e = next[rel]; if (!e) return;
        const r = await readEntryTags(placeAbs(pl, rel));
        e.tags = r.tags; e.dur = r.dur;
        if (++done % 25 === 0 || done === total) say({ t: "libscan", place: pl.id, name: pl.name, phase: "tags", done, total });
      });
      // an unchanged file keeps its entry OBJECT (so its cached row stands)
      let kept = 0;
      for (const rel of Object.keys(next)) {
        const p = prevFiles[rel], e = next[rel];
        if (p && p.size === e.size && p.mtime === e.mtime && p.avail === e.avail && p.dur === e.dur && (p.tags === e.tags || JSON.stringify(p.tags) === JSON.stringify(e.tags))) { next[rel] = p; kept++; }
      }
      // swapped in only now: another Place's scan ending mid-tag-read merged over the fresh objects and refolded every row
      const unchanged = kept === Object.keys(next).length && kept === Object.keys(prevFiles).length;
      cat.files = next;
      cat.scannedAt = Date.now(); cat.counts = placeCounts(cat.files); cat.tree = folderTree(cat.files); cat.byKey = relIndex(cat.files);
      if (!unchanged) saveCatalogSoon(pl);                                 // the file already holds these entries; a 10,000-entry rewrite is ~125 ms of the loop
      if ([...placeScans.keys()].every((id) => id === pl.id)) pairAcross();
      say({ t: "libscan", place: pl.id, name: pl.name, phase: "done", counts: cat.counts, truncated: w.truncated || undefined, errors: w.errors || undefined });
      console.log(`[places] ${pl.name}: ${w.files.size} audio files in ${w.dirs.size} folders, walk ${t1 - t0} ms, ${total} tag reads ${Date.now() - t1} ms, ${kept} unchanged (${cat.counts.tracks} tracks, ${cat.counts.samples} samples, ${cat.counts.online} online only${w.errors ? `, ${w.errors} unreadable` : ""})`);
      remerge();
      return cat;
    })().finally(() => placeScans.delete(pl.id));
    placeScans.set(pl.id, run);
    return run;
  }
  // A disk row from a catalog entry: baseFields + edits + source/place/rel/folder/avail + READINESS. The Live half from core.liveHalf.
  function diskRow(pl, cat, rel, e, analyzed) {
    const file = placeAbs(pl, rel);
    const tags = e.tags || {};
    const kind = entryKind(e);
    const folder = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const status = computeDiskStatus({
      avail: e.avail, mounted: cat.mounted !== false,
      cached: analyzed ? analyzed.has(core.filePrefix(file)) : false,
      grid: core.gridState ? core.gridState(file, []) : null,
      liveHalf: core.liveHalf ? core.liveHalf(file) : "none",   // its ONE owner reads the .asd beside the audio fresh (docs/history/library.md 8a)
    });
    return applyOverrides({
      id: file, file, fileName: baseName(file), source: "disk", place: pl.id, rel, folder,
      srcTrackIdx: -1, srcSceneIdx: -1, track: "", clipName: "",
      ...baseFields(tags, "", file, null),
      year: tags.year || null, durationSec: e.dur != null ? Math.round(e.dur) : null, addedAt: e.seenAt || null, format: formatLabel(tags),
      color: null, isLoop: kind === "sample", folderOnly: kind === "folderOnly", avail: e.avail,
      cloud: placeholderKind(e),   // which placeholder this is: Download exists for "dataless" only (cloud-download.js owns the rule)
      sizeBytes: e.size || 0,
      status,
    });
  }
  // THE ROW CACHE (docs/history/library.md 9): a disk row folds once per entry object; per-file changes mutate it in place. dropRows() on wholesale input changes.
  let rowCache = new WeakMap(), keyMemo = new Map(), rowJson = new WeakMap();
  const dropRows = () => { rowCache = new WeakMap(); keyMemo = new Map(); rowJson = new WeakMap(); };
  // A disk row's cached JSON text; applyOverrides and statusPayload forget it.
  const rowText = (r) => { if (r.source !== "disk") return JSON.stringify(r); let j = rowJson.get(r); if (j === undefined) { j = JSON.stringify(r); rowJson.set(r, j); } return j; };   // every bound-root change drops both (bindRoot, removePlace, onReload)
  const mergeKey = (f) => { let k = keyMemo.get(f); if (k === undefined) { k = keyOf(f); keyMemo.set(f, k); } return k; };   // relUnder per Place per row was ~30 ms of a 10,000-row merge
  function cachedDiskRow(pl, cat, rel, e) {
    let r = rowCache.get(e);
    if (!r) { r = diskRow(pl, cat, rel, e, analyzedSet); rowCache.set(e, r); }
    return r;
  }
  let analyzedSet = null, analyzedAt = 0;
  async function analyzedNow() {                                  // the analysis cache's path-hash set, refreshed at most every 5 s (one dir read)
    if (analyzedSet && Date.now() - analyzedAt < 5000) return analyzedSet;
    const prev = analyzedSet;
    analyzedSet = core.analyzedFiles ? await core.analyzedFiles().catch(() => new Set()) : new Set();
    analyzedAt = Date.now();
    if (prev) for (const h of prev) if (!analyzedSet.has(h)) { dropRows(); break; }   // the cache prune evicted a waveform: a cached row would still read analyzed
    return analyzedSet;
  }
  // NESTED PLACES: a file lists under the DEEPEST Place cataloguing it; one the inner Place lacks stays this Place's row.
  const nestedPrefixes = (pl) => {
    const root = displayRoot(pl); if (!root) return [];
    const out = [];
    for (const b of bound()) { if (b.id === pl.id) continue; const r = relUnder(root, b.root, platform); const inner = r != null ? placeById(b.id) : null; if (inner) out.push({ prefix: keyRel(r) + "/", cat: loadCatalog(inner) }); }
    return out;
  };
  function placeTrackRows(pl, setKeys = null) {                    // the Place's TRACK rows (the 60 s rule) plus samples the set holds
    const cat = loadCatalog(pl);
    const inner = nestedPrefixes(pl);
    const rows = [];
    for (const [rel, e] of Object.entries(cat.files)) {
      const kind = entryKind(e);
      if (kind !== "track" && !(kind === "sample" && setKeys)) continue;
      if (inner.length) { const kr = keyRel(rel); if (inner.some((n) => kr.startsWith(n.prefix) && n.cat.byKey && n.cat.byKey.has(kr.slice(n.prefix.length)))) continue; }   // a nested Place lists it
      if (kind === "track" || setKeys.has(keyOf(placeAbs(pl, rel)))) rows.push(cachedDiskRow(pl, cat, rel, e));
    }
    return rows;
  }
  // A folder node = its own files, not subfolders' (hover counts stay recursive).
  const dirOf = (rel) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
  // deep = folder + subfolders (what a search inside it covers).
  function folderRows(pl, rel, deep = false) {
    const cat = loadCatalog(pl); const pre = rel ? rel + "/" : "";
    const rows = [];
    for (const [r, e] of Object.entries(cat.files)) if (dirOf(r) === rel || (deep && (!pre || r.startsWith(pre)))) rows.push(cachedDiskRow(pl, cat, r, e));
    return songs.hide.size ? rows.filter((x) => !songs.hide.has(mergeKey(x.file))) : rows;   // a stem is its song's, never a row of its own
  }
  // an absolute path -> its Place-relative key, or null when the file is not under this Place
  const relIn = (pl, file) => { const r = relUnder(displayRoot(pl), file, platform); return r == null ? null : normRel(r); };
  // THE catalog-backed row for any file under a Place (fresh fold). Null when under no Place.
  function diskRowFor(file) {
    const hit = locateInPlaces(file);
    return hit ? diskRow(hit.pl, hit.cat, hit.rel, hit.cat.files[hit.rel], analyzedSet) : null;
  }
  // THE file -> { Place, catalog, key } lookup: relIn finds the Place, the key falls back case-insensitively; nested: the deepest Place wins.
  function locateInPlaces(file) {
    let best = null, bestLen = -1;
    for (const pl of activePlaces()) {
      const rel = relIn(pl, file); if (rel == null) continue;
      const len = foldPath(displayRoot(pl), platform).length;
      if (len <= bestLen) continue;
      const cat = loadCatalog(pl);
      const k = cat.files[rel] ? rel : cat.byKey && cat.byKey.get(keyRel(rel));
      if (k) { best = { pl, cat, rel: k }; bestLen = len; }
    }
    return best;
  }
  const rowFor = (id) => cache.tracks.find((t) => t.id === id) || diskRowFor(id) || { id, file: id };   // the merged list's row, else the catalog's, else the store stub
  // The tree rides the payload ONE level deep; GET /api/library/tree expands a node. Counts are recursive.
  const prune = (n, depth) => n && { rel: n.rel, name: n.name, tracks: n.tracks, samples: n.samples, online: n.online, unknown: n.unknown, total: n.total, hasKids: n.kids.length > 0, kids: depth > 0 ? n.kids.map((k) => prune(k, depth - 1)) : [] };
  function treeNode(pl, rel) {
    const cat = loadCatalog(pl);
    const want = normRel(rel);
    const find = (n) => (n.rel === want ? n : n.kids.map(find).find(Boolean));
    const n = cat.tree ? find(cat.tree) : null;
    return n ? prune(n, 1) : null;
  }
  const placeSummary = (pl) => { const cat = loadCatalog(pl); return { id: pl.id, name: pl.name, root: displayRoot(pl), bound: !!rootOf(pl), from: pl.from || "user", addedAt: pl.addedAt || 0, excludes: pl.excludes || [], mounted: cat.mounted !== false, scannedAt: cat.scannedAt || 0, scanning: placeScans.has(pl.id), counts: cat.counts, errors: cat.errors || 0, tree: prune(cat.tree, 1) }; };
  const newId = () => Math.random().toString(36).slice(2, 10);
  async function addPlace({ root, name, from }) {
    const abs = path.resolve(String(root || ""));
    if (!path.isAbsolute(abs)) throw new Error("a Place needs an absolute folder path");
    if (!isMounted(abs)) throw new Error(`Folder not found: ${abs}`);
    const same = (r) => foldPath(r, platform) === foldPath(abs, platform);
    const dup = activePlaces().find((p) => same(displayRoot(p)));
    if (dup) return placeSummary(dup);
    // a removed Place whose folder this is comes back with its id, so its edits, played marks and crate members do too
    const ghost = store.places.find((p) => p.removed && (Object.values(p.roots || {}).some(same) || rootCandidates(p, { platform, home: os.homedir(), dropboxRoots: getDropboxRoots() }).some(same)));
    const pl = ghost || { id: newId(), name: String(name || path.basename(abs) || abs).slice(0, 80), addedAt: Date.now(), from: from === "live" || from === "drive" ? from : "user", excludes: [], roots: {}, hint: null };
    if (ghost) { delete pl.removed; if (name) pl.name = String(name).slice(0, 80); } else store.places.push(pl);
    bindRoot(pl, abs); saveSoon(); rekeyAll();
    await scanPlace(pl, { force: !ghost });                            // a revived folder diffs against the catalog it kept: a 30k-file re-add re-reads no tag
    return placeSummary(pl);
  }
  function removePlace(id) {
    const pl = placeById(id); if (!pl) throw new Error("no such Place");
    pl.removed = Date.now(); saveSoon();                                // a tombstone: the records keep their Place keys and a re-add of the folder revives them
    delete placeRoots.data[id]; placeRoots.save(); boundCache = null; dropRows();
    catalogs.delete(id);                                                // the file stays for a re-add; the boot drops it after CATALOG_KEEP_MS
    remerge();
    return { ok: true };
  }
  async function relocatePlace(id, newRoot) {
    const pl = placeById(id); if (!pl) throw new Error("no such Place");
    const abs = path.resolve(String(newRoot || ""));
    if (!isMounted(abs)) throw new Error(`Folder not found: ${abs}`);
    bindRoot(pl, abs); rekeyAll();                                     // a LOCAL rebind: the keys are Place-relative and never move (the shared file is not rewritten)
    const cat = loadCatalog(pl); cat.root = abs; cat.mounted = true;
    await scanPlace(pl);
    return placeSummary(pl);
  }
  async function setExclude(id, rel, on) {
    const pl = placeById(id); if (!pl) throw new Error("no such Place");
    const r = normRel(rel); if (!r) throw new Error("the Place root cannot be excluded - remove the Place instead");
    const ex = new Set(pl.excludes || []); if (on) ex.add(r); else ex.delete(r);
    pl.excludes = [...ex]; saveSoon();
    await scanPlace(pl);
    return placeSummary(pl);
  }
  // a file's fingerprint learned (a decode): stamped on its records, and every row sharing it re-folds (docs/history/library.md 9)
  function noteFp(file, fp) {
    if (!file || !fp) return;
    let stamped = false;
    for (const k of pathKeysOf(file)) { const r = store.tracks[k]; if (r && r.fp !== fp) { r.fp = fp; stamped = true; } }
    if (stamped) { fpKeys = null; saveSoon(); }
    if (!stamped && !fpKeysOf(fp).length) return;                       // no record carries it: no row reads differently
    refoldFiles(new Set([file, ...(core.dupesOf ? core.dupesOf(file) : [])]));
  }
  // rows are folded in place, so a record cleared through an alias only reads cleared on a row built again from its tags
  function refoldFiles(files) {
    let n = 0;
    for (const f of files) { const hit = locateInPlaces(f); if (hit && rowCache.delete(hit.cat.files[hit.rel])) n++; }
    for (const r of setRows) if (files.has(r.file)) { applyOverrides(r); n++; }
    if (n) remerge();
  }
  const refoldAliases = (file) => { if (core.fpOf && core.dupesOf && core.fpOf(file)) refoldFiles(new Set(core.dupesOf(file))); };   // a write: the other files sharing its fp
  // A CRATE MEMBER GONE FROM DISK stays as a ghost row (docs/history/library.md 9)
  function ghostRow(id) {
    if (!path.isAbsolute(id)) return null;
    if (!fs.existsSync(id)) return { id, file: id, fileName: baseName(id), title: baseName(id), source: "disk", ghost: true, avail: "missing", status: computeDiskStatus({ avail: "missing" }) };
    if (locateInPlaces(id)) return null;                               // the file is there and catalogued: no ghost
    return { id, file: id, fileName: baseName(id), title: baseName(id), source: "disk", ghost: true, avail: "ok", status: { ...computeDiskStatus({ avail: "ok" }), state: "bad", label: "No folder", detail: "Its folder is not in the Library any more - add the folder again to bring the track back", ready: false } };   // a member whose Place was removed used to vanish from the crate without a word
  }
  // FIND (docs/history/library.md 9): a gone file's size and mtime (its folder's lost pool) looked up in every catalog in memory
  function lostEntryFor(file) {
    let best = null, bestLen = -1;
    for (const pl of activePlaces()) {
      const rel = relIn(pl, file); if (rel == null) continue;
      const len = foldPath(displayRoot(pl), platform).length; if (len <= bestLen) continue;
      const cat = loadCatalog(pl);
      const k = cat.lost[rel] ? rel : Object.keys(cat.lost).find((r) => keyRel(r) === keyRel(rel));
      if (k) { best = { pl, cat, rel: k, e: cat.lost[k] }; bestLen = len; }
    }
    return best;
  }
  function findFor(m) {
    const cats = activePlaces().map((pl) => ({ pl, cat: loadCatalog(pl) })), byId = new Map(cats.map((c) => [c.pl.id, c]));
    let ids = Array.isArray(m.ids) ? m.ids.filter((x) => typeof x === "string").slice(0, 5000) : [];
    if (m.place) {                                                      // a folder node's "Find lost tracks": every lost file under it
      const c = byId.get(String(m.place)), want = normRel(m.rel || "");
      ids = c ? Object.keys(c.cat.lost).filter((r) => !want || r === want || r.startsWith(want + "/")).map((r) => placeAbs(c.pl, r)) : [];
    }
    const catalogs = cats.map(({ pl, cat }) => ({ place: pl.id, files: cat.files }));
    const fpOf = core.fpOf ? (place, rel) => core.fpOf(placeAbs(byId.get(place).pl, rel)) : null;
    const index = lostIndex(catalogs, { fpOf });                       // ONE sweep of every catalog per request, not one per id (4.6 ms each at 10,000 files)
    const found = [];
    for (const id of ids) {
      const le = lostEntryFor(id); if (!le) continue;
      const hit = findLostIn(index, { ...le.e, name: path.basename(le.rel), fp: core.fpOf ? core.fpOf(id) : null });
      if (hit) { const c = byId.get(hit.place); found.push({ id, file: placeAbs(c.pl, hit.rel), how: hit.how, placeName: c.pl.name }); }
    }
    return { found, lost: ids.length };
  }
  function applyFind(id, file) {
    const hit = locateInPlaces(file);
    if (!id || !hit || !fs.existsSync(file)) throw new Error("the file found is no longer there - Rescan and Find again");
    const le = lostEntryFor(id);
    if (!le || fs.existsSync(id)) throw new Error("that track is not lost any more - its records stay where they are");   // a stale Find result must never strip a file that is back
    moveRecords([{ oldAbs: id, newAbs: file }], "find");
    delete le.cat.lost[le.rel]; saveCatalogSoon(le.pl);
    rowCache.delete(hit.cat.files[hit.rel]); remerge();
    return { ok: true, row: diskRowFor(file) };
  }
  // Re-stat online rows on request; returns changed rows. `all` = return the row anyway (the download landing needs one). Each id has its own try/catch.
  async function restat(ids, { all = false } = {}) {
    const out = [], touched = new Set();
    let changed = false;
    for (const id of ids.slice(0, 500)) {
      try {
        const hit = locateInPlaces(id); if (!hit) continue;
        const { pl, cat, rel } = hit; const e = cat.files[rel];
        let st; try { st = fs.statSync(id); } catch { continue; }
        const d = diffCatalog({ [rel]: e }, new Map([[rel, { size: st.size, mtime: Math.round(st.mtimeMs), blocks: st.blocks }]]), { underDropbox: underAnyRoot(rootOf(pl), getDropboxRoots()), underCloud: underCloud(rootOf(pl), platform) });
        const ne = d.next[rel];
        if (ne.avail === e.avail && !d.tagWork.length) { if (all) out.push(diskRow(pl, cat, rel, e, analyzedSet)); continue; }
        if (d.tagWork.length) { const r = await readEntryTags(id); ne.tags = r.tags; ne.dur = r.dur; }
        cat.files[rel] = ne; touched.add(pl); saveCatalogSoon(pl);
        changed = true;
        out.push(diskRow(pl, cat, rel, ne, analyzedSet));
      } catch (err) { console.log(`[places] restat ${id}: ${err && err.message}`); }
    }
    for (const pl of touched) { const cat = loadCatalog(pl); cat.counts = placeCounts(cat.files); cat.tree = folderTree(cat.files); cat.byKey = relIndex(cat.files); }   // once per Place: per id it was 36 ms each at 10,000 files
    if (changed) try { remerge(); } catch {}
    return out;
  }
  // ================= DOWNLOAD FOR CLOUD PLACEHOLDERS (cloud-download.js) =================
  // One queue, one file at a time: `brctl download` (iCloud on macOS) or a read in the worker (core.warmFile), never this thread or Live. Landed = blocks > 0.
  const DL_TIMEOUT_MS = 20 * 60 * 1000, DL_POLL_MS = 250;
  const dlQueue = []; const dlActive = new Map();   // file -> { startedAt, size, kind }
  let dlRunning = false;
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  function queueDownloads(files) {
    const queued = [], skipped = [], ready = [];
    for (const f of files) {
      if (typeof f !== "string" || !f) continue;
      let st; try { st = fs.statSync(f); } catch { skipped.push({ file: f, reason: "File not found" }); continue; }
      if (dlActive.has(f) || dlQueue.includes(f)) { queued.push(f); continue; }
      // ALREADY HERE is a stale row, not a refusal: answer `ready` so the client runs its landing path.
      if (!isDataless(st) || !underCloud(f, platform)) { if (st.size === 0) skipped.push({ file: f, reason: "Dropbox keeps this file in the cloud - Reveal in Finder, then Make available offline" }); else ready.push(f); continue; }
      dlQueue.push(f); queued.push(f);
    }
    if (dlQueue.length && !dlRunning) runDownloads().catch(() => {});
    return { queued, skipped, ready };
  }
  async function runDownloads() {
    dlRunning = true;
    try { while (dlQueue.length) await downloadOne(dlQueue.shift()); } finally { dlRunning = false; }
  }
  async function downloadOne(file) {
    let st; try { st = fs.statSync(file); } catch { say({ t: "libdl", file, state: "failed", msg: "File not found" }); return; }
    if (!isDataless(st) || !underCloud(file, platform)) { try { await restat([file]); } catch {} say({ t: "libdl", file, state: "done", sizeBytes: st.size, elapsedSec: 0 }); return; }
    const req = downloadRequest({ file, home: os.homedir() });
    const t0 = Date.now();
    dlActive.set(file, { startedAt: t0, size: st.size, kind: req.kind });
    const tick = () => say({ t: "libdl", file, state: "downloading", sizeBytes: st.size, elapsedSec: Math.round((Date.now() - t0) / 1000), kind: req.kind, left: dlQueue.length });
    tick();
    if (req.kind === "brctl") { try { spawn("brctl", req.args, { stdio: "ignore" }).on("error", () => {}); } catch {} }
    else if (core.warmFile) core.warmFile(file, false).catch(() => {});
    let lastTick = Date.now();
    while (Date.now() - t0 < DL_TIMEOUT_MS) {
      await sleepMs(DL_POLL_MS);
      let s2; try { s2 = fs.statSync(file); } catch { break; }
      if (s2.blocks > 0) {
        dlActive.delete(file);
        try { await restat([file]); } catch {}
        say({ t: "libdl", file, state: "done", sizeBytes: s2.size, elapsedSec: Math.round((Date.now() - t0) / 1000), left: dlQueue.length });
        return;
      }
      if (Date.now() - lastTick >= 1000) { lastTick = Date.now(); tick(); }
    }
    dlActive.delete(file);
    say({ t: "libdl", file, state: "failed", msg: "The download did not finish - check the cloud client", left: dlQueue.length });
  }
  function folderDownloadPlan(placeId, rel) {
    const pl = placeById(placeId); if (!pl) return null;
    const cat = loadCatalog(pl);
    const plan = folderPlaceholders(cat.files, normRel(rel || ""));
    return { count: plan.files.length, bytes: plan.bytes, stubs: plan.stubs, files: plan.files.map((k) => placeAbs(pl, k)) };
  }
  function scanAllPlaces(force) { return Promise.all(activePlaces().map((pl) => scanPlace(pl, { force }).catch((e) => { console.error(`[places] ${pl.name}:`, e.message); }))); }
  // warm every Place's catalog from disk at startup (no walk; the walk runs when the panel asks) so the first GET merges them
  for (const pl of activePlaces()) try { loadCatalog(pl); } catch {}
  const CATALOG_KEEP_MS = 30 * 864e5;
  for (const pl of store.places) if (pl.removed && Date.now() - pl.removed > CATALOG_KEEP_MS) try { fs.unlinkSync(catPath(pl.id)); } catch {}
  bound(); rekeyAll();                                                  // bind every root this machine has, then the standing rekey rule
  // Re-fold ONE row after a grid write / classify / ignore from the last raw inputs + `patch`. Returns { file, id, status, bpm } or null.
  // Finds the row by exact path, else track key; answers with the ROW's own id and file.
  let rowIdx = null;
  function rowForFile(file) {
    const hit = cache.tracks.find((t) => t.file === file); if (hit) return hit;
    const b = bound();
    if (!rowIdx || rowIdx.tracks !== cache.tracks || rowIdx.b !== b) { const m = new Map(); for (const t of cache.tracks) { const k = keyOf(t.file); if (!m.has(k)) m.set(k, t); } rowIdx = { tracks: cache.tracks, b, m }; }
    return rowIdx.m.get(keyOf(file)) || null;
  }
  const statusPayload = (r) => (rowJson.delete(r), { file: r.file, id: r.id, status: r.status, bpm: r.bpm, key: r.key, keyColor: r.keyColor || null, keyAuto: !!r.keyAuto, noWarp: !!r.noWarp });
  // A ROW THE LIST HOLDS IS NEVER DROPPED SILENTLY: answered as it stands, with a log line once per file.
  const refoldWarned = new Set();
  function cannotRefold(row, why) {
    if (refoldWarned.has(row.file)) return;
    refoldWarned.add(row.file);
    console.warn(`[libstatus] "${baseName(row.file)}" kept its status: ${why} (source ${row.source || "?"}, place ${row.place || "-"})`);
  }
  // THE RUN'S RECONCILE: an explicit scope's rows re-folded for the final message.
  const RECONCILE_MAX = 500;
  function reconcile(files) {
    if (!Array.isArray(files) || !files.length || files.length > RECONCILE_MAX) return [];
    const out = [];
    for (const f of new Set(files)) { try { const u = refreshStatus(f, {}); if (u) out.push(u); } catch {} }
    return out;
  }
  function refreshStatus(fileIn, patch = {}) {
    const row = rowForFile(fileIn);
    const file = row ? row.file : fileIn;
    const inp = row ? statusInputs.get(file) : null;
    if (row && !inp && row.source === "disk") {           // a disk-only row: re-fold its READINESS (a grid just landed, an analysis just cached)
      const pl = placeById(row.place); const cat = pl && catalogs.get(pl.id); const e = cat && cat.files[row.rel];
      if (!e) { cannotRefold(row, "its catalog entry is gone"); return statusPayload(row); }
      if (patch.cached) { analyzedSet = analyzedSet || new Set(); analyzedSet.add(core.filePrefix(file)); }
      const fresh = diskRow(pl, cat, row.rel, e, analyzedSet);
      Object.assign(row, fresh);
      return statusPayload(row);
    }
    // A SAMPLE or placeholder is never in cache.tracks: fold it fresh from its catalog.
    if (!row) {
      if (patch.cached) { analyzedSet = analyzedSet || new Set(); analyzedSet.add(core.filePrefix(file)); }
      const fresh = diskRowFor(file);
      return fresh ? statusPayload(fresh) : null;        // not a Library row at all (a file under no Place): nothing on screen to update
    }
    if (!inp) { cannotRefold(row, "a set row with no scan inputs"); return statusPayload(row); }
    if (patch.warping !== undefined) inp.warping = patch.warping;
    if (patch.warpMode !== undefined) inp.warpMode = patch.warpMode;
    if (Array.isArray(patch.warpArray)) { inp.warpArray = patch.warpArray; inp.markers = patch.warpArray.length; }
    if (Number.isFinite(patch.bpmWarp)) inp.bpmWarp = patch.bpmWarp;
    if (patch.cached !== undefined) inp.cached = patch.cached;
    if (patch.missing !== undefined) inp.missing = patch.missing;   // an analyze that hit ENOENT flips the row honest mid-run
    // re-derive duplicates live too - an Analyze that just learned this file's fingerprint may have exposed a twin
    if (core.dupesOf) inp.dupes = core.dupesOf(file).filter((p) => p !== file && cache.tracks.some((t) => t.file === p)).map(baseName);
    row.status = computeWarpStatus({ ...inp, grid: core.gridState ? core.gridState(file, inp.warpArray) : null, prepNote: core.prepNote ? core.prepNote(file) : null, warpPro: core.warpPro ? core.warpPro() : true, proIgnored: core.proIgnored ? core.proIgnored(file, inp.warpMode) : false });
    applyOverrides(row);                                 // re-fold the overlays too (a keyAuto may have just landed)
    // the BPM column follows the rewritten grid (and a fresh detection on unwarped rows) unless the user typed a BPM
    const rec = recView(file);
    // ("" counts as an edit here too - a user who deliberately blanked the BPM keeps it blank across a grid rewrite)
    const nb = displayBpm(file, inp, inp.bpmTag);
    if (nb != null && !(rec && rec.edits && rec.edits.bpm !== undefined)) row.bpm = nb;
    // key fields ride along so the Key cell can fill in live right after a detection lands (same libstatus push)
    return statusPayload(row);
  }

  function scan(force) {
    if (scanning) return scanning;
    if (!force && cache.scannedAt) return Promise.resolve(cache);
    if (core.isConnected && !core.isConnected()) { remerge(); return Promise.resolve(cache); }   // Live closed: skip the scan (every GET paid the 1.5 s timeout); rows stand
    scanning = doScan()
      .catch((e) => { console.error("library scan:", e.message); return cache; })
      .finally(() => { scanning = null; });
    return scanning;
  }

  // Mark the scan STALE but KEEP the track list, so an edit landing before the next GET still resolves its row.
  function invalidate() { cache = { tracks: cache.tracks, scannedAt: 0 }; }

  // ---- mutations (persisted) ----
  // edit one field of one track (by file id); returns the updated row.
  function editTrack(id, field, value) {
    if (!EDITABLE.has(field)) throw new Error("field not editable: " + field);
    const v = typeof value === "string" ? value.trim() : value;
    // Validate BEFORE touching the store (entry() creates a record). Emptying a cell STORES "" (cleared); "Restore tags from file" is revertTrack.
    let stored;
    if (v == null || v === "") stored = "";
    else if (field === "bpm") {
      const n = Number(v);
      if (!Number.isFinite(n)) throw new Error("bpm must be a number");   // NaN would be written as null: a silent success that dropped the value
      stored = n;
    } else if (field === "energy") {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 10) throw new Error("energy must be 1-10");
      stored = n;
    } else stored = v;
    const key = recKey(store.tracks, id);
    const rec = entry(key); rec.file = id; (rec.edits ||= {});
    rec.edits[field] = stored;   // always sets a key, so no "did that empty the record?" cleanup is needed here
    saveSoon();
    if (field === "key" && core.keyChanged) core.keyChanged(id);   // a deck holding this file re-folds its chip NOW
    if ((field === "artist" || field === "title") && core.nameChanged) core.nameChanged(id);   // same for the deck's "Artist - Title" name (see nameFor)
    refoldAliases(id);
    // Resolve the row from the cache, else a store-backed stub, so the client never reverts a successful edit.
    const row = rowFor(id);
    return applyOverrides(row);
  }

  // Drop EVERY user edit on a track (back to the file's tags). Played marks / origColor untouched.
  async function revertTrack(id) {
    let cleared = false; eachRec(id, (rec) => { if (rec.edits) { delete rec.edits; cleared = true; } }); if (cleared) { saveSoon(); refoldAliases(id); }
    if (core.keyChanged) core.keyChanged(id);   // the Key fell back to tag/detection: a loaded deck follows
    if (core.nameChanged) core.nameChanged(id);   // ...and so does the deck's name, which just fell back to the file's Artist/Title tags
    // Re-derive the file's fields (readFileMeta is mtime-cached), so a re-tagged file restores its CURRENT tags; the stub carries real values too.
    // .catch: never leave a half-done revert behind a rejected response.
    const row = rowFor(id);
    const inp = statusInputs.get(row.file);
    const meta = await core.readFileMeta(row.file).catch(() => ({}));
    Object.assign(row, baseFields(meta, row.clipName, row.file, inp || null));
    return applyOverrides(row);
  }

  // Set a track's colour: with a clip, recoloured in Live (.als); disk-only, stored in library.json. The stored colour is kept either way. "" clears it.
  async function setColor(id, color) {
    const key = recKey(store.tracks, id);
    // Resolve like rowFor (merged list, catalog, store stub), so a stale cache cannot lose the write.
    const found = cache.tracks.find((t) => t.id === id) || diskRowFor(id);
    const row = found || { id, file: id };
    const hasClip = !!found && found.source !== "disk";
    if (!color) {
      eachRec(id, (rec) => { delete rec.color; }); saveSoon();
      row.color = hasClip ? row.color : null;
      refoldAliases(id);
      return applyOverrides(row);
    }
    if (hasClip) {
      if (!core.setClipColor) throw new Error("colour editing not available");
      // snapshot the clip's colour the FIRST time it's recoloured here, so "Original clip's colour" can always restore it
      if ((!store.tracks[key] || !store.tracks[key].origColor) && row.color) { entry(key).origColor = row.color; }
      const r = await core.setClipColor({ file: id, color });   // recolours every clip in the set with this file
      if (r.color) row.color = r.color;
      const rec = entry(key); rec.file = id; rec.color = row.color || color; saveSoon();   // kept as well, so the colour survives the clip leaving the set
      refoldAliases(id);
      return applyOverrides(row);   // re-overlay so origColor rides back to the client
    }
    const rec = entry(key); rec.file = id; rec.color = color; saveSoon();
    refoldAliases(id);
    row.color = null;                      // applyOverrides lays the stored colour on (the fold, not a second rule)
    return applyOverrides(row);
  }

  // mark / unmark one track as played (persisted; survives restarts - the point of the feature).
  function setPlayed(id, played) {
    const key = recKey(store.tracks, id);
    if (played) { const rec = entry(key); rec.file = id; rec.playedAt = Date.now(); }
    else eachRec(id, (rec) => { delete rec.playedAt; });
    saveSoon(); refoldAliases(id);
    // Resolve from the cache, else a store-backed stub (the client never reverts a successful edit).
    const row = rowFor(id);
    return applyOverrides(row);
  }
  // The "Never auto-warp" mark: on the record (not in edits, so Restore tags keeps it), rides as `noWarp`; the WARP pad writes the same mark.
  function setNoWarp(id, on) {
    const key = recKey(store.tracks, id);
    if (on) { const rec = entry(key); rec.file = id; rec.noWarp = true; }
    else eachRec(id, (rec) => { delete rec.noWarp; });
    saveSoon(); refoldAliases(id);
    return applyOverrides(rowFor(id));
  }
  function clearAllPlayed() {
    let n = 0;
    for (const k of Object.keys(store.tracks)) {
      const rec = store.tracks[k];
      if (rec && rec.playedAt) { delete rec.playedAt; n++; cleanupRec(k); }
    }
    saveSoon();
    cache.tracks.forEach((t) => applyOverrides(t));
    return { ok: true, cleared: n };
  }

  // ---------------- CRATES (docs/library.md 6): the one home of a manual order. Ops are pure (crates.js); here: pick, save, word refusals ----------------
  const crateById = (id) => store.crates.find((c) => c.id === id) || null;
  const needCrate = (id) => { const c = crateById(String(id || "")); if (!c) throw new Error("no such crate"); return c; };
  // A member is compared by the FILE it names (so a shallower-key member still matches after a nested Place is added); new members use the owner's key.
  const crateKey = (x) => keyOf(isPlaceKey(x) ? keyToFile(x) : x);
  // CRATE MEMBERSHIP COMPARES THROUGH THE ALIASES (nested Places, the fingerprint): alias key -> the member entry holding it
  const aliasKeys = (x) => keysOf(isPlaceKey(x) ? keyToFile(x) : x);
  const listOf = (x) => (Array.isArray(x) ? x : x == null ? [] : [x]);
  const memberIndex = (c) => { const m = new Map(); for (const k of c.files) for (const a of aliasKeys(k)) if (!m.has(a)) m.set(a, k); return m; };
  const crateOps = {
    create: (m) => { const c = createCrate(store.crates, { name: m.name, files: m.files, fileKey: crateKey }); saveSoon(); return { ok: true, crate: crateView(c) }; },
    rename: (m) => { const c = renameCrate(store.crates, String(m.id || ""), m.name); if (!c) throw new Error("no such crate"); saveSoon(); return { ok: true, crate: crateView(c) }; },
    remove: (m) => { if (!removeCrate(store.crates, String(m.id || ""))) throw new Error("no such crate"); saveSoon(); return { ok: true }; },
    add: (m) => { const c = needCrate(m.id); const byAlias = memberIndex(c); const added = addToCrate(c, listOf(m.files).filter((f) => !aliasKeys(f).some((a) => byAlias.has(a))), crateKey); if (added) saveSoon(); return { ok: true, crate: crateView(c), added }; },
    removefiles: (m) => { const c = needCrate(m.id); const want = new Set(listOf(m.files).flatMap(aliasKeys)); const removed = removeFromCrate(c, c.files.filter((k) => aliasKeys(k).some((a) => want.has(a))), crateKey); if (removed) saveSoon(); return { ok: true, crate: crateView(c), removed }; },
    // the full permutation or nothing: a partial list is a filtered view, and writing it would drop members
    move: (m) => { if (!moveCrates(store.crates, m.order)) throw new Error("the crate order must list every crate once"); saveSoon(); return { ok: true, crates: store.crates.map(crateView) }; },   // the sidebar order (docs/history/library.md 9)
    order: (m) => { const c = needCrate(m.id); const byAlias = memberIndex(c); if (!setCrateOrder(c, listOf(m.files).map((f) => aliasKeys(f).map((a) => byAlias.get(a)).find(Boolean) || f), crateKey)) throw new Error("the crate order must list every track in the crate once"); saveSoon(); return { ok: true, crate: crateView(c) }; },
  };

  // ---------------- HTTP ----------------
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let body = "", done = false;
      req.on("data", (d) => {
        if (done) return;
        body += d;
        // SETTLE the promise BEFORE destroy (req.destroy() alone emits no 'end', so the request hung forever).
        if (body.length > 5e5) { done = true; reject(new Error("request body too large")); req.destroy(); }
      });
      req.on("end", () => { if (done) return; done = true; try { resolve(JSON.parse(body || "{}")); } catch (e) { reject(e); } });
      req.on("error", (e) => { if (done) return; done = true; reject(e); });
    });
  }
  const sendJson = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };
  // Every bulk route runs each id in its own try; when EVERY id throws, the first error is rethrown (the request itself is bad).
  async function bulkIds(ids, fn) {
    const out = []; let err = null;
    for (const id of Array.isArray(ids) ? ids : []) {
      if (!id || typeof id !== "string") continue;
      try { const t = await fn(id); if (t) out.push(t); }
      catch (e) { if (!err) err = e; console.log(`[api] bulk ${id}: ${e && e.message}`); }
    }
    if (err && !out.length) throw err;
    return out;
  }

  async function handleHttp(req, res) {
    try {
      const u = new URL(req.url, "http://localhost");
      const p = u.pathname;
      // CLIENT DRAG TRACE (ui/library.js): the window's half of a drag-to-deck, logged beside the server's `[load]` line.
      if (req.method === "POST" && p === "/api/library/trace") {
        const m = await readBody(req).catch(() => ({}));
        const msg = String(m && m.msg || "?").slice(0, 40);
        const rest = { ...m }; delete rest.msg;
        console.log(`[drag] ${msg} ${JSON.stringify(rest).slice(0, 300)}`);
        diag.event("info", "drag", msg, rest);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && p === "/api/library/load") {
        const m = await readBody(req).catch(() => ({}));
        // ARRIVAL logged before any await (a hang inside Live otherwise looks like it never arrived).
        console.log(`[load] deck ${(Number(m.deckIdx) | 0) + 1} <- request "${baseName(m.file) || "?"}"${m.warp ? ` warp=${m.warp}` : ""}`);
        // Require a real file + a valid deck (a null file skips the file-match check and would load clip (0,0) onto deck 0).
        let deckIdx = Number(m.deckIdx);
        if (!m.file || typeof m.file !== "string" || !Number.isInteger(deckIdx) || deckIdx < 0) return sendJson(res, 400, { error: "load requires a file path and a valid deckIdx" });
        if (m.plain && core.plainDeckForLoad) deckIdx = await core.plainDeckForLoad(deckIdx);   // the load prompt's answer on a stem deck: a plain deck first (docs/stems.md 1g)
        // warp:"grid" = "Warp + beatgrid": fix the SOURCE first, then load (freshCopy). warp:"pro" = switch the source to Complex Pro, then load. "asis"/absent = plain.
        const srcTrackIdx = Number.isInteger(m.srcTrackIdx) && m.srcTrackIdx >= 0 ? m.srcTrackIdx : -1;
        if (m.warp === "grid" && srcTrackIdx >= 0 && core.warpGridSource) await core.warpGridSource(m.file, deckIdx);   // deckIdx -> the veil note on the target deck; a DISK row detects inside its own load
        if (m.warp === "pro" && core.gridProMode) await core.gridProMode([m.file]);
        // No set cell (srcTrackIdx absent or -1) = a disk file: resolved in the set by path, else created (docs/library.md 4).
        const r = await core.loadClipToDeck({ deckIdx, srcTrackIdx, srcSceneIdx: m.srcSceneIdx | 0, file: m.file, fire: m.fire !== false, freshCopy: m.warp === "grid", noGrid: m.warp === "asis" });   // asis = play unwarped; only the disk create path reads it
        return sendJson(res, 200, r);
      }
      // edit/played/color take {id} or a BULK {ids:[...]} (responses return `tracks`).
      // select-to-warm / detect-ahead (docs/library.md 5): decode the pointed-at file now; at drag start, detect its tempo too.
      if (req.method === "POST" && p === "/api/library/warm") {
        const m = await readBody(req).catch(() => ({}));
        if (!m.file || typeof m.file !== "string") return sendJson(res, 400, { error: "warm requires a file path" });
        return sendJson(res, 200, core.warmFile ? await core.warmFile(m.file, !!m.detect) : { ok: false });
      }
      if (req.method === "POST" && p === "/api/library/edit") {
        const m = await readBody(req);
        if (Array.isArray(m.ids)) return sendJson(res, 200, { ok: true, tracks: await bulkIds(m.ids, (id) => editTrack(id, String(m.field), m.value)) });
        return sendJson(res, 200, { ok: true, track: editTrack(String(m.id), String(m.field), m.value) });
      }
      // undo every metadata edit on a track (row falls back to the file's tags) - the way BACK from a cleared field
      if (req.method === "POST" && p === "/api/library/revert") {
        const m = await readBody(req);
        if (Array.isArray(m.ids)) return sendJson(res, 200, { ok: true, tracks: await bulkIds(m.ids, (id) => revertTrack(id)) });
        if (!m.id || typeof m.id !== "string") return sendJson(res, 400, { error: "revert requires an id" });
        return sendJson(res, 200, { ok: true, track: await revertTrack(String(m.id)) });
      }
      if (req.method === "POST" && p === "/api/library/nowarp") {
        const m = await readBody(req);
        const ids = Array.isArray(m.ids) ? m.ids : (typeof m.id === "string" ? [m.id] : []);
        return sendJson(res, 200, { ok: true, tracks: await bulkIds(ids, (id) => setNoWarp(id, m.on !== false)) });
      }
      if (req.method === "POST" && p === "/api/library/played") {
        const m = await readBody(req);
        if (m.clearAll) return sendJson(res, 200, clearAllPlayed());
        if (Array.isArray(m.ids)) return sendJson(res, 200, { ok: true, tracks: await bulkIds(m.ids, (id) => setPlayed(id, m.played !== false)) });
        if (!m.id || typeof m.id !== "string") return sendJson(res, 400, { error: "played requires an id" });
        return sendJson(res, 200, { ok: true, track: setPlayed(m.id, m.played !== false) });
      }
      // ---- Crates (docs/library.md 6): /crates (create), /crates/rename, /remove, /add, /removefiles, /order ----
      if (req.method === "POST" && p.startsWith("/api/library/crates")) {
        const op = p === "/api/library/crates" ? "create" : p.slice("/api/library/crates/".length);
        if (!Object.hasOwn(crateOps, op)) return sendJson(res, 404, { error: "unknown crate action" });   // plain [op] resolved "constructor"/"toString" through Object.prototype and answered 200
        const m = await readBody(req);
        return sendJson(res, 200, crateOps[op](m));
      }
      if (p === "/api/library/order") return sendJson(res, 410, { error: "The global order is gone - build the order inside a crate" });   // schema 3 retired it (docs/library.md 6)
      if (req.method === "POST" && p === "/api/library/color") {
        const m = await readBody(req);
        // sequential on purpose: each recolour writes clips in the Live set over the one bridge socket
        if (Array.isArray(m.ids)) return sendJson(res, 200, { ok: true, tracks: await bulkIds(m.ids, (id) => setColor(id, String(m.color))) });
        return sendJson(res, 200, { ok: true, track: await setColor(String(m.id), String(m.color)) });
      }
      // ---- Places (docs/library.md 2, 3) ----
      // THE SOURCES, LIGHT: summaries, crates and drives only (no scan), so the sources column draws in one frame.
      if (req.method === "GET" && p === "/api/library/places") return sendJson(res, 200, { places: activePlaces().map(placeSummary), crates: store.crates.map(crateView), drives: drivesNow() });
      if (req.method === "POST" && p === "/api/library/places") {
        const m = await readBody(req);
        return sendJson(res, 200, { ok: true, place: await addPlace({ root: m.root, name: m.name, from: m.from }) });
      }
      if (req.method === "POST" && p === "/api/library/places/remove") { const m = await readBody(req); return sendJson(res, 200, removePlace(String(m.id))); }
      if (req.method === "POST" && p === "/api/library/places/rescan") {
        const m = await readBody(req); const pl = placeById(String(m.id)); if (!pl) return sendJson(res, 400, { error: "no such Place" });
        await scanPlace(pl, { force: m.force === true });
        return sendJson(res, 200, { ok: true, place: placeSummary(pl) });
      }
      if (req.method === "POST" && p === "/api/library/places/relocate") { const m = await readBody(req); return sendJson(res, 200, { ok: true, place: await relocatePlace(String(m.id), m.root) }); }
      if (req.method === "POST" && p === "/api/library/places/exclude") { const m = await readBody(req); return sendJson(res, 200, { ok: true, place: await setExclude(String(m.id), m.rel, m.on !== false) }); }
      if (req.method === "GET" && p === "/api/library/places/suggest") {   // Live's own Places (the browser's user folders), minus the ones already added
        const all = core.liveBrowserFolders ? await core.liveBrowserFolders().catch(() => []) : [];
        if (core.liveCapsRefresh) core.liveCapsRefresh();                   // below the floor the same read feeds the Library's greying
        const have = new Set(activePlaces().map((x) => foldPath(displayRoot(x), platform)));
        return sendJson(res, 200, { folders: all.filter((f) => f && f.root && !have.has(foldPath(f.root, platform))) });
      }
      if (req.method === "GET" && p === "/api/library/tree") {             // one folder node with its children (one level), for lazy expansion
        const pl = placeById(String(u.searchParams.get("place") || "")); if (!pl) return sendJson(res, 400, { error: "no such Place" });
        return sendJson(res, 200, { node: treeNode(pl, u.searchParams.get("rel") || "") });
      }
      if (req.method === "GET" && p === "/api/library/folder") {           // the rows IN one folder node (tracks, samples, placeholders) - its own files, not its subfolders'
        const pl = placeById(String(u.searchParams.get("place") || "")); if (!pl) return sendJson(res, 400, { error: "no such Place" });
        await analyzedNow();
        return sendJson(res, 200, { rows: folderRows(pl, normRel(u.searchParams.get("rel") || ""), u.searchParams.get("deep") === "1") });
      }
      if (req.method === "POST" && p === "/api/library/rows") {             // catalog rows for given file ids (a crate's samples, which the merged list never holds)
        const m = await readBody(req).catch(() => ({}));
        await analyzedNow();
        const ids = Array.isArray(m.ids) ? m.ids.filter((x) => typeof x === "string").slice(0, 5000) : [];
        return sendJson(res, 200, { rows: ids.map((id) => diskRowFor(id) || ghostRow(id)).filter(Boolean) });
      }
      if (req.method === "POST" && p === "/api/library/find") { const m = await readBody(req); return sendJson(res, 200, findFor(m)); }
      if (process.env.DJ_PROBE === "1" && req.method === "POST" && p === "/api/library/fp") { const m = await readBody(req); (core.noteFp || noteFp)(String(m.file || ""), String(m.fp || "")); return sendJson(res, 200, { ok: true }); }   // the harness plants a fingerprint (tools/nested-e2e.mjs)
      if (req.method === "POST" && p === "/api/library/find/apply") { const m = await readBody(req); return sendJson(res, 200, applyFind(String(m.id || ""), String(m.file || ""))); }
      if (req.method === "POST" && p === "/api/library/download") { const m = await readBody(req); return sendJson(res, 200, queueDownloads(Array.isArray(m.ids) ? m.ids.slice(0, 5000) : [])); }
      if (req.method === "POST" && p === "/api/library/download/folder") {
        const m = await readBody(req); const plan = folderDownloadPlan(String(m.place || ""), String(m.rel || ""));
        if (!plan) return sendJson(res, 404, { error: "No such folder" });
        if (m.dry) return sendJson(res, 200, { count: plan.count, bytes: plan.bytes, stubs: plan.stubs });
        return sendJson(res, 200, { ...queueDownloads(plan.files), count: plan.count, bytes: plan.bytes, stubs: plan.stubs });
      }
      if (req.method === "POST" && p === "/api/library/restat") { const m = await readBody(req); return sendJson(res, 200, { tracks: await restat(Array.isArray(m.ids) ? m.ids.filter((x) => typeof x === "string") : [], { all: !!m.all }) }); }
      // ---- STEM SONGS (docs/stems.md 4): a song row onto a stem deck, Add to set / Remove from set (the pool), and the pool's rows ----
      if (req.method === "POST" && p === "/api/library/loadsong") {
        const m = await readBody(req).catch(() => ({}));
        const deckIdx = Number(m.deckIdx);
        let song = songs.byId.get(String(m.id || ""));
        if (!song && typeof m.als === "string" && /\.als$/i.test(m.als) && path.isAbsolute(m.als)) { const a = await alsSongAt(m.als); if (a.error) return sendJson(res, 400, { error: a.error, refused: true }); song = a.song; }
        console.log(`[load] deck ${(deckIdx | 0) + 1} <- song request "${song ? song.title : m.id}"`);
        if (!song) return sendJson(res, 400, { error: "That song is no longer in the Library - press Rescan", refused: true });
        if (song.refused) return sendJson(res, 400, { error: `Not a song - ${song.refused}`, refused: true });
        if (!Number.isInteger(deckIdx) || deckIdx < 0) return sendJson(res, 400, { error: "load requires a valid deckIdx" });
        if (!core.loadSongToDeck) return sendJson(res, 400, { error: "Stem songs load with Live connected", refused: true });
        const r = await core.loadSongToDeck({ song, deckIdx, fire: m.fire !== false, stems: Number.isInteger(m.stems) ? m.stems : null });
        return sendJson(res, r && r.refused ? 400 : 200, r);
      }
      if (req.method === "POST" && (p === "/api/library/stems/prepare" || p === "/api/library/stems/unprepare")) {
        const m = await readBody(req).catch(() => ({}));
        const list = (Array.isArray(m.ids) ? m.ids : []).map((id) => songs.byId.get(String(id))).filter((s) => s && !s.refused);
        if (!list.length) return sendJson(res, 400, { error: "No stem songs selected", refused: true });
        const fn = p.endsWith("/unprepare") ? core.unprepareSongs : core.prepareSongs;
        if (!fn) return sendJson(res, 400, { error: "Preparing stems needs Live", refused: true });
        const r = await fn(list);
        return sendJson(res, r && r.refused ? 400 : 200, r || { ok: true });
      }
      if (req.method === "GET" && p === "/api/library/stems/pool") return sendJson(res, 200, core.poolList ? await core.poolList() : { tracks: [], rows: [] });
      // GET /api/library only (a typo'd POST used to fall in here and run a full scan).
      if (p !== "/api/library") return sendJson(res, 404, { error: "unknown library route" });
      const force = u.searchParams.get("rescan") === "1";
      await analyzedNow();
      if (force || !cache.scannedAt) await scan(force);
      // Places: SCAN ONLY WHAT IS UNSCANNED, once per Place per run (never via store.places: tombstones). scanPlace claims the id BEFORE its await
      // and gives it back when unmounted.
      const owed = force ? activePlaces() : activePlaces().filter((pl) => !scannedThisRun.has(pl.id));
      if (owed.length) await Promise.all(owed.map((pl) => scanPlace(pl, { force }).catch((e) => { console.error(`[places] ${pl.name}:`, e.message); })));
      else remerge();
      // gridPending = work waiting for Apply (fixes + Pro switches), so "Apply N" shows at load; gridPendingDetail itemizes it. `prep` = the runner snapshot.
      const rest = JSON.stringify({ scannedAt: cache.scannedAt, count: cache.tracks.length, scanning: !!scanning, places: activePlaces().map(placeSummary), crates: store.crates.map(crateView), drives: drivesNow(), setCount: setRows.length, gridPending: core.gridPending ? core.gridPending() : 0, gridPendingDetail: core.gridPendingDetail ? core.gridPendingDetail() : null, prep: core.prepStatus ? core.prepStatus() : null });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end('{"tracks":[' + cache.tracks.map(rowText).join(",") + "]," + rest.slice(1));
      return;
    } catch (e) {
      // A route throw is logged (else it reads like a request that never arrived).
      const where = `${req.method} ${req.url.split("?")[0]}`;   // `p` is scoped to the try above
      console.error(`[api] ${where}:`, e.message || e);
      diag.event("error", "library", `${where}: ${e.message || e}`);
      // A SyntaxError is always the request body's JSON: 400 on every route.
      sendJson(res, e instanceof SyntaxError || (e.message && /not editable|must be|must list|no such crate|no longer|not lost|MIDI|available|out of date/.test(e.message)) ? 400 : 500, { error: String(e.message || e) });
    }
  }

  // THE MOUNT POLL (docs/history/library.md 9), every 3 s while a window is connected; never two at once (a hung share holds one).
  let volSig = "", volumes = null, polling = false;
  const drivesNow = () => volumes || (volumes = listVolumes(volOpts));   // the GET's list: the last poll's, or one read before the first poll
  async function pollMounts() {
    if (polling || !core.hasClients || !core.hasClients()) return;
    polling = true;
    try {
      const vols = await volumesAsync(), sig = JSON.stringify(vols);
      volumes = vols;
      if (sig !== volSig) { volSig = sig; say({ t: "drives", volumes: vols }); }
      for (const pl of activePlaces()) {
        if (placeScans.has(pl.id)) continue;
        const cat = loadCatalog(pl), up = await mountedAsync(rootOf(pl));
        if (pl.removed || placeScans.has(pl.id)) continue;             // changed under the await
        if (up) { if (cat.mounted === false) scanPlace(pl).catch((e) => console.error(`[places] ${pl.name}:`, e.message)); continue; }
        if (await movedRoot(pl, cat, vols)) { scanPlace(pl).catch((e) => console.error(`[places] ${pl.name}:`, e.message)); continue; }
        if (cat.mounted !== false) {
          cat.mounted = false; scannedThisRun.delete(pl.id); dropRows(); remerge();
          say({ t: "libscan", place: pl.id, name: pl.name, phase: "done", counts: cat.counts });
        }
      }
    } catch (e) { console.error("[places] mount poll:", e.message); }
    finally { polling = false; }
  }
  setInterval(pollMounts, 3000).unref();

  // flush(): force debounced saves now. Needed on the Windows /api/graceful-exit path (no signals there). Idempotent.
  return { scan, invalidate, dropRows, handleHttp, get: () => cache, flush: flushStore, refreshStatus, reconcile, recordKey: recKey, diskRowFor, keyAutoNeeded, setKeyAuto, keyFor, nameFor, places: () => activePlaces().map(placeSummary), addPlace, scanAllPlaces, keyOf, keyToFile, setNoWarp, noteFp,
    warpModeOf: (file) => { const inp = statusInputs.get(file); return inp ? inp.warpMode : null; },
    occupiedRows: () => (setScan ? setScan.occupied : null),          // scene rows any clip sat in at the last set scan (a stem load's target row avoids them)
    songById: (id) => songs.byId.get(id) || null };   // the last scan's warp_mode for a file (pro-ignore records it)
}
