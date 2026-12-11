// data-store.js - per-user data directories + the crash-safe atomic JSON writer (no Electron dependency). Every JSON STORE goes through store.js.
// TWO LAYERS (docs/library.md 7): dataPath() = LOCAL, disposable or machine-bound (cache, logs, diagnostics, lock, license, window, catalogs, fps);
// userPath() = the DATA FOLDER, the precious portable stores (library, cues, grids, prefs, mixer, MIDI maps), relocatable to a synced folder.
// The pointer (data-folder.json) lives in the local dir. Two machines writing at once make a Dropbox "conflicted copy" (a last-resort fallback).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { looksEvicted } from "./cloud-download.js";   // the ONE cloud-placeholder test (that module imports nothing)

const APP = "DJWaveforms";

let _dir = null;
// macOS ~/Library/Application Support/DJWaveforms; Windows %APPDATA%\DJWaveforms; Linux ${XDG_CONFIG_HOME:-~/.config}/DJWaveforms. DJWF_DATA_DIR overrides.
export function appDataDir() {
  if (_dir) return _dir;
  let base;
  if (process.env.DJWF_DATA_DIR) base = process.env.DJWF_DATA_DIR;
  else if (process.platform === "win32") base = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), APP);
  else if (process.platform === "darwin") base = path.join(os.homedir(), "Library", "Application Support", APP);
  else base = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), APP);
  try { fs.mkdirSync(base, { recursive: true }); } catch {}
  _dir = base;
  return base;
}

export function dataPath(name) { return path.join(appDataDir(), name); }

// ---- The DATA FOLDER (precious stores) ----
export const POINTER_FILE = "data-folder.json";
// The stores that move with the data folder. Everything else stays local (see the header). midi-maps is a directory.
export const PRECIOUS_FILES = ["library.json", "cues.json", "cuemode.json", "grids.json", "mixer.json", "prefs.json", "midi.json", "loud.json", "proignore.json", "ui.json"];
export const PRECIOUS_DIRS = ["midi-maps"];
let _user = null;   // { dir, custom, pointer, reachable }
function readPointer() {
  try { const v = JSON.parse(fs.readFileSync(dataPath(POINTER_FILE), "utf8")); return v && typeof v.dir === "string" && path.isAbsolute(v.dir) ? v.dir : null; } catch { return null; }
}
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
// Is the data folder THERE: it stats and no store in it is an evicted cloud placeholder (looksEvicted, win32-floored: sub-KB stores live in the MFT).
// Unreachable -> the session runs from the local mirror until the poll sees it back.
export function folderReachable(dir) {
  if (!dir || !isDir(dir)) return false;
  for (const f of PRECIOUS_FILES) { try { const st = fs.statSync(path.join(dir, f)); if (looksEvicted({ size: st.size, blocks: st.blocks })) return false; } catch {} }
  return true;
}
// The DIRECTORY resolves once per process (a folder switch restarts); REACHABILITY is live. Unreachable: userPath() = the local mirror, never mkdir'ed under a mount point.
export function userDataDir() {
  if (!_user) { const pointer = readPointer(); _user = { pointer, custom: !!pointer, reachable: !!pointer && folderReachable(pointer) }; }
  return _user.custom && _user.reachable ? _user.pointer : appDataDir();
}
export function dataFolderState() { userDataDir(); return { localDir: appDataDir(), pointer: _user.pointer, custom: _user.custom, reachable: _user.reachable }; }
export function setDataFolderReachable(on) { userDataDir(); const was = _user.reachable; _user.reachable = !!on; return was !== _user.reachable; }
export function userPath(name) { return path.join(userDataDir(), name); }

// Dropbox writes "<name> (<who>'s conflicted copy <date>).json" beside a file two machines changed at once. Newest first.
export function conflictedCopies(absPath) {
  const dir = path.dirname(absPath), ext = path.extname(absPath), base = path.basename(absPath, ext);
  const out = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(base + " (") || !f.endsWith(ext) || !/conflicted copy/i.test(f)) continue;
      let m = 0; try { m = fs.statSync(path.join(dir, f)).mtimeMs; } catch {}
      out.push({ file: path.join(dir, f), name: f, mtimeMs: m });
    }
  } catch {}
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs).map((c) => c.file);
}

// What Settings shows: where the precious stores live right now, whether that is a chosen folder, and any trouble.
export function dataFolderInfo() {
  const st = dataFolderState(), dir = userDataDir();
  const conflicted = [];
  if (st.reachable || !st.custom) for (const f of PRECIOUS_FILES) for (const c of conflictedCopies(path.join(st.custom ? st.pointer : dir, f))) conflicted.push(path.basename(c));
  return { dir, custom: st.custom, pointer: st.pointer, unreachable: st.custom && !st.reachable, localDir: st.localDir, conflicted, otherOwner: st.custom && st.reachable ? otherOwner() : null };
}

// A folder already holding app data: the switch must ASK (use or replace).
export function folderHasStores(dir) { return PRECIOUS_FILES.some((f) => { try { return fs.statSync(path.join(dir, f)).isFile(); } catch { return false; } }); }

function copyStore(fromDir, toDir, name) {
  const from = path.join(fromDir, name), to = path.join(toDir, name);
  if (!fs.existsSync(from)) return false;
  fs.copyFileSync(from, to);
  try { if (fs.existsSync(from + ".bak")) fs.copyFileSync(from + ".bak", to + ".bak"); } catch {}
  return true;
}
function copyDirShallow(fromDir, toDir) {
  if (!isDir(fromDir)) return false;
  fs.mkdirSync(toDir, { recursive: true });
  for (const f of fs.readdirSync(fromDir)) { const src = path.join(fromDir, f); try { if (fs.statSync(src).isFile() && !f.endsWith(".tmp")) fs.copyFileSync(src, path.join(toDir, f)); } catch {} }
  return true;
}

// Point the precious stores at `dir` (null = local default); the caller restarts. Target must be an existing writable dir (not the cache or current folder).
// No stores there: copy the current ones. Stores there: `mode` "adopt" (keep theirs) or "replace" (ours, theirs moved to .replaced.json); no mode -> { ok: false, existing: true }.
// The pointer is written LAST.
export function switchDataFolder(dir, mode = null) {
  const cur = userDataDir();
  const target = dir == null ? appDataDir() : path.resolve(dir);
  if (path.resolve(target) === path.resolve(cur)) return { ok: false, error: "That is already the data folder" };
  if (!isDir(target)) return { ok: false, error: "That folder does not exist" };
  const analysis = path.join(appDataDir(), "analysis");
  if (path.resolve(target) === analysis || path.resolve(target).startsWith(analysis + path.sep)) return { ok: false, error: "The analysis cache cannot hold the data folder" };
  try { const probe = path.join(target, ".djwf-write-test"); fs.writeFileSync(probe, "1"); fs.unlinkSync(probe); } catch { return { ok: false, error: "That folder is not writable" }; }
  const existing = folderHasStores(target);
  if (existing && mode !== "adopt" && mode !== "replace") return { ok: false, existing: true };
  const copied = [];
  try {
    if (!existing || mode === "replace") {
      for (const f of PRECIOUS_FILES) {
        if (existing) { const aside = path.join(target, f); try { if (fs.existsSync(aside)) fs.renameSync(aside, path.join(target, path.basename(f, ".json") + ".replaced.json")); } catch {} }
        if (copyStore(cur, target, f)) copied.push(f);
      }
      for (const d of PRECIOUS_DIRS) if (copyDirShallow(path.join(cur, d), path.join(target, d))) copied.push(d + "/");
    }
    if (dir == null) { try { fs.unlinkSync(dataPath(POINTER_FILE)); } catch {} }
    else if (!writeJsonAtomic(dataPath(POINTER_FILE), { dir: target })) return { ok: false, error: "Could not save the setting" };
  } catch (e) { return { ok: false, error: e.message || String(e) }; }
  return { ok: true, dir: target, custom: dir != null, adopted: existing && mode === "adopt", copied };
}

// sync sleep for the Windows rename retry
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} }

// Windows rename can throw EPERM/EACCES/EBUSY while AV / indexer / Dropbox hold the file: retry with backoff.
function renameWithRetry(from, to, tries = 6) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; }
    catch (e) {
      if (i >= tries || (e.code !== "EPERM" && e.code !== "EACCES" && e.code !== "EBUSY")) throw e;
      sleepSync(15 * (i + 1));
    }
  }
}

// Atomic JSON write: keep the last-good `.bak`, write `.tmp`, rename in. Synchronous (the signal flush must complete).
export function writeJsonAtomic(absPath, obj) {
  const tmp = absPath + ".tmp", bak = absPath + ".bak";
  try {
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    // Refresh `.bak` ONLY from a current file that still PARSES.
    try { if (fs.existsSync(absPath)) { JSON.parse(fs.readFileSync(absPath, "utf8")); fs.copyFileSync(absPath, bak); } } catch {}
    // fd + fsync BEFORE the rename (else a power loss can leave an empty file).
    const fd = fs.openSync(tmp, "w");
    try { fs.writeFileSync(fd, JSON.stringify(obj)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }   // writeFileSync(fd) loops over short writes and leaves the fd open: fsync + close ourselves
    renameWithRetry(tmp, absPath);
    return true;
  } catch (e) {
    console.error(`writeJsonAtomic ${path.basename(absPath)}:`, e.message);  // surface (disk full etc.), don't swallow
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

// Load JSON with a `.bak` fallback and optional validate(obj)->bool. Returns the parsed value or `fallback`.
export function readJsonSafe(absPath, fallback = {}, validate = null) {
  for (const f of [absPath, absPath + ".bak", ...conflictedCopies(absPath)]) {   // a Dropbox conflicted copy is the last resort, never preferred over the file itself
    try {
      const v = JSON.parse(fs.readFileSync(f, "utf8"));
      if (v != null && (!validate || validate(v))) return v;
    } catch {}
  }
  return fallback;
}

// ---- THE OWNER FILE (advisory): owner.json { machine, pid, startedAt, seenAt }, heartbeated every 2 min, removed at clean shutdown. Another computer
// finding a beat < 10 min old is TOLD, never stopped (store.js's merge is the real safety). ----
const OWNER_FILE = "owner.json";
const OWNER_EVERY_MS = 120_000, OWNER_STALE_MS = 600_000;
const ownerId = { machine: os.hostname(), pid: process.pid, startedAt: Date.now() };
let ownerT = null;
function ownerPath() { const st = dataFolderState(); return st.custom ? path.join(st.pointer, OWNER_FILE) : null; }
function readOwner() { const p = ownerPath(); if (!p) return null; try { const o = JSON.parse(fs.readFileSync(p, "utf8")); return o && typeof o === "object" ? o : null; } catch { return null; } }
const isUs = (o) => o && o.machine === ownerId.machine && o.pid === ownerId.pid;
// the OTHER computer that has this folder open right now, or null
export function otherOwner() {
  const o = readOwner();
  if (!o || isUs(o) || o.machine === ownerId.machine) return null;      // our own stale file from a crash is not another computer
  if (!(Date.now() - (o.seenAt || 0) < OWNER_STALE_MS)) return null;
  return { machine: o.machine, seenAt: o.seenAt };
}
function beat() {
  const st = dataFolderState(); if (!st.custom || !st.reachable) return;
  const cur = readOwner();
  if (cur && !isUs(cur) && cur.machine !== ownerId.machine && Date.now() - (cur.seenAt || 0) < OWNER_STALE_MS) return;   // theirs and live: do not take it over, the notice stands
  try { fs.writeFileSync(ownerPath(), JSON.stringify({ ...ownerId, seenAt: Date.now() })); } catch {}
}
export function startOwnerHeartbeat() { if (ownerT) return; beat(); ownerT = setInterval(beat, OWNER_EVERY_MS); if (ownerT.unref) ownerT.unref(); }
export function releaseOwner() { clearInterval(ownerT); ownerT = null; const p = ownerPath(); if (!p) return; try { if (isUs(readOwner())) fs.unlinkSync(p); } catch {} }
