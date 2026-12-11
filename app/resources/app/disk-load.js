// disk-load.js - the PURE decisions of "drop any file" (docs/library.md 4): the route (version floor + Live's browser roots), the drop-file check,
// the file's LIVE HALF off its `.asd` and what a warp will COST, keep-a-warped-arrival, the sweep predicate. Nothing refuses a load over cost.

import { looksEvicted, underCloud } from "./cloud-download.js";   // the ONE cloud-placeholder test (that module imports nothing, so no cycle)

// Formats Live AND the app decode (audio-formats.md); anything else is refused before Live sees it.
export const DISK_EXTS = new Set(["wav", "aif", "aiff", "flac", "ogg", "mp3", "m4a", "mp4"]);

// create_audio_clip floor: 11.3.25+ or 12.0.5+. An UNREAD version (null) passes. Below it the load takes the browser route: a ROUTE choice, not a refusal.
export function liveVersionOk(v) {
  if (!v || !Number.isFinite(v.major)) return true;
  const { major, minor = 0, bugfix = 0 } = v;
  if (major >= 13) return true;
  if (major === 12) return !(minor === 0 && bugfix < 5);
  if (major === 11) return minor > 3 || (minor === 3 && bugfix >= 25);
  return false;
}
export const VERSION_FLOOR = "11.3.25 or 12.0.5 or newer";

// ============ THE ROUTE: "create" (create_audio_clip, 15-30 ms) above the floor; else "browser" (Browser.load_item): the path must map onto a browser
// ROOT (user_folders, user_library, current_project) and the rest becomes the folder walk. The LONGEST root wins. Under no root, the refusal names
// both ways out. Case-insensitive where the file system is. ============
export function pathCaseInsensitive(platform = process.platform) { return platform === "win32" || platform === "darwin"; }
function normPath(p, platform) { let s = String(p || "").replace(/\\/g, "/").replace(/\/+$/, ""); return pathCaseInsensitive(platform) ? s.toLowerCase() : s; }
// The path segments of `file` below `root`, or null when the file is not under it.
export function relSegments(file, root, platform = process.platform) {
  const f = normPath(file, platform), r = normPath(root, platform);
  if (!r || f === r || !f.startsWith(r + "/")) return null;
  return String(file).replace(/\\/g, "/").slice(r.length + 1).split("/").filter(Boolean);   // the ORIGINAL spelling: Live's browser names carry the real case
}
export function samePath(a, b, platform = process.platform) { return !!a && !!b && normPath(a, platform) === normPath(b, platform); }
export function noRouteMsg(liveVersion) {
  const v = liveVersion && Number.isFinite(liveVersion.major) ? `Live ${liveVersion.major}.${liveVersion.minor || 0}.${liveVersion.bugfix || 0}` : "this Live";
  return `${v} loads a file from disk only through one of Live's Places: add the folder as a Place in Live (Places > Add Folder), or update Live to ${VERSION_FLOOR}`;
}
export function diskRoute({ liveVersion, file, roots = [], platform = process.platform }) {
  if (liveVersionOk(liveVersion)) return { route: "create" };
  let best = null;
  for (const r of roots) {
    if (!r || !r.root) continue;
    const segs = relSegments(file, r.root, platform);
    if (segs && (!best || segs.length < best.segments.length)) best = { route: "browser", prop: r.prop || "user_folders", name: r.name, root: r.root, segments: segs };
  }
  return best || { route: "none", msg: noRouteMsg(liveVersion) };
}
// One walk level: exact name first, then a unique case-insensitive match.
export function matchChild(items, name) {
  const nm = (it) => String((it && it.raw ? it.raw.name : it && it.name) || "");
  const exact = items.find((it) => nm(it) === name);
  if (exact) return exact;
  const lc = String(name).toLowerCase(), cands = items.filter((it) => nm(it).toLowerCase() === lc);
  return cands.length === 1 ? cands[0] : null;
}
// The drop-file check (`stat` or null). A ZERO-BYTE file = the Dropbox classic placeholder; size > 0 with ZERO blocks = a dataless cloud placeholder
// (Live's read would be the download, synchronous on its main thread). Both refused with a hint naming the platform's file manager.
export function onlineOnlyMsg(platform = process.platform) {
  return platform === "win32"
    ? "Online only, not on this computer yet. In File Explorer: right-click the file > Make available offline (OneDrive: Always keep on this device)."
    : "Online only in Dropbox, not on this computer yet. In Finder: right-click the file > Make available offline.";
}
export const ONLINE_ONLY_MSG = onlineOnlyMsg();
export function checkDropFile({ file, stat, isAbsolute, platform = process.platform, inCloud = underCloud(file, platform) }) {
  const name = String(file || "").split(/[\\/]/).pop();
  if (!file || !isAbsolute) return { ok: false, reason: "relative", msg: "Dropped path is not an absolute file path" };
  const ext = (name.match(/\.([^.]+)$/) || [, ""])[1].toLowerCase();
  if (!DISK_EXTS.has(ext)) return { ok: false, reason: "format", msg: "Not a supported audio file (wav, aiff, flac, ogg, mp3, m4a)" };
  if (!stat) return { ok: false, reason: "missing", msg: `File not found: ${name}` };
  if (stat.isDirectory && stat.isDirectory()) return { ok: false, reason: "directory", msg: `${name} is a folder` };
  if (stat.size === 0) return { ok: false, reason: "online", msg: ONLINE_ONLY_MSG };
  // `looksEvicted` carries the win32 MFT floor (a small real file isn't a placeholder).
  if ((platform === "darwin" || platform === "win32") && inCloud && looksEvicted({ size: stat.size, blocks: stat.blocks, platform })) return { ok: false, reason: "online", msg: ONLINE_ONLY_MSG };
  return { ok: true, ext };
}

// THE LIVE HALF off the `.asd` (docs/history/library.md 8a):
//   "none"      no `.asd`: warp-on is tens of ms.
//   "pending"   an `.asd` without the analysis: warp-on probably runs it inline (seconds, Live blocked). Predicts a COST, never refuses.
//   "analyzed"  the analysis is there: ~1 ms of block per beat, forever, and it travels with the audio.
// Live 12's 13-byte trailer (double, uint8 flag, int32): analysed 0.0 / 1 / 5, overview-only DBL_MAX / 0 / -2147483648. The flag byte decides;
// anything unrecognised reads "pending" (the safe direction). Live 10/11 layouts untested (they read "pending").
export const ASD_TRAILER_BYTES = 13;
export function asdAnalyzedFromTrailer(buf) {
  if (!buf || buf.length < ASD_TRAILER_BYTES) return false;
  const t = buf.subarray(buf.length - ASD_TRAILER_BYTES);
  return t.readUInt8(8) === 1;
}
export function liveHalfFor({ asdStat, analyzed }) {
  if (!asdStat) return "none";
  return analyzed ? "analyzed" : "pending";
}

// What a warp will cost, in words and ms of Live block, so the app can SAY it (measured: 4.7 s at 324 beats; 17.2 s / 4.6 s block on a 109 MB FLAC). Audio never drops.
export function warpCostFor({ liveHalf, beats = 0 }) {
  if (liveHalf === "analyzed") return { blockMs: Math.round(Math.max(0, beats) * 1.1), heavy: false };
  if (liveHalf === "none") return { blockMs: 0, heavy: false };
  return { blockMs: 1500, heavy: true };
}
// What the load does with the clip Live hands it: "grid" (unwarped: the app's grid), "keep" (warped by an analysed .asd, a saved
// default clip, or a short loop: its markers stay), "takeover" (a LONG file Live had not analysed arrives mid-auto-warp under
// Auto-Warp ON: its launch is dropped until Live's analysis lands and Live then writes its own grid; warp off, then the app's
// grid, history/library.md 8d). lenBeats unknown = a track, the maybeSetPro rule.
export function arrivalPlan({ warping, liveHalf, lenBeats }) {
  if (warping !== true) return "grid";
  const loop = Number.isFinite(lenBeats) && lenBeats > 0 && lenBeats < 128;
  return loop || liveHalf === "analyzed" ? "keep" : "takeover";
}

// The sweep predicate: "dup" (a copy of a user's clip) keeps the last copy of a file; "disk" copies are disposable even as the last one, but not before
// `minDiskAgeMs` (a delete during Live's background analysis blocks Live up to 0.9 s).
export function sweepVerdict({ origin, active, count, ageMs = Infinity, minDiskAgeMs = 15000, fill = false }) {
  if (active && !(fill && active === "plain")) return "keep-active";   // active: "stem" | "plain" (the kind of deck that holds the cell) | true
  if (fill) return "remove";                                 // a stem deck's silent fill is never anyone's copy of a song, and a plain deck never plays one
  if (origin === "disk") return ageMs < minDiskAgeMs ? "keep-young" : "remove";
  return (count || 0) < 2 ? "keep-last" : "remove";
}

// Which of the last session's copy records still belong to THIS set (docs/library.md 7). The set's own file path
// decides whenever both sessions knew it; the track name at the cell is the fallback, and on its own it let two sets
// that share a name at one index share a record, so the sweep could delete the DJ's own clip.
export function copyBelongsHere({ savedSet, setNow, savedNames, namesNow, trackIdx, platform = process.platform }) {
  if (savedSet && setNow && !samePath(savedSet, setNow, platform)) return false;
  if (Array.isArray(savedNames) && Array.isArray(namesNow)) return savedNames[trackIdx] === namesNow[trackIdx];
  return true;
}

// Live's create_audio_clip error strings (docs/library.md 4), folded to one line the status bar can show.
export function createErrorMsg(raw, file) {
  const s = String(raw || ""), name = String(file || "").split(/[\\/]/).pop();
  if (/no audio data/i.test(s)) return ONLINE_ONLY_MSG;
  if (/valid audio file/i.test(s)) return `Live cannot read ${name}`;
  if (/absolute path/i.test(s)) return "Dropped path is not an absolute file path";
  if (/already has a clip/i.test(s)) return "Load slot was not empty - try again";
  return `Live refused the file: ${s || "unknown error"}`;
}
