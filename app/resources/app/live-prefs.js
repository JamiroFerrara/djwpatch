// live-prefs.js - where Live keeps its per-version preferences, and the User Library location recorded there (Remote Scripts load from
// "<User Library>/Remote Scripts", which the user may have moved). READ-ONLY: never write Live's preferences. docs/packaging.md
//   Indexer.txt  - Live's own resolved path, appended at every start: "info: Configure: UserLibrary: '<path>' [<name>]" (the last one is current).
//   Library.cfg  - <UserLibrary><LibraryProject>: ProjectPath = the PARENT folder, ProjectName = the library folder (Live 12 dropped <DisplayName>).
//                  Used when the indexer has no line, resolved against the disk.
// Prefs folders: macOS ~/Library/Preferences/Ableton/Live <version>/, Windows %APPDATA%\Ableton\Live <version>\Preferences\.
// The most recently written folder = the Live that ran last.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Subfolders Live creates in every User Library (any one marks it); generic names left out.
const LIBRARY_MARKERS = ["Ableton Folder Info", "Ableton Project Info", "Remote Scripts", "Defaults", "Grooves"];
const INDEXER_TAIL_BYTES = 4 << 20;     // Indexer.txt grows to tens of MB; the tail is enough

function isDirectory(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function mtimeOf(p) { try { return fs.statSync(p).mtimeMs; } catch { return 0; } }

// Live's preference roots; the join follows the platform ASKED FOR (tests cover both layouts). Linux: none.
export function livePrefsRoots({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === "darwin") return [path.posix.join(home, "Library", "Preferences", "Ableton")];
  if (platform === "win32") {
    if (env.APPDATA) return [path.win32.join(env.APPDATA, "Ableton")];
    if (env.USERPROFILE) return [path.win32.join(env.USERPROFILE, "AppData", "Roaming", "Ableton")];
  }
  return [];
}

// Every "Live <version>" folder holding Library.cfg or Indexer.txt, newest first; both layouts probed on every platform.
export function livePrefsDirs(roots) {
  const out = [];
  for (const root of roots) {
    let names = [];
    try { names = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && /^Live\s+\d/i.test(d.name)).map(d => d.name); }
    catch { continue; }
    for (const name of names) {
      for (const dir of [path.join(root, name, "Preferences"), path.join(root, name)]) {
        const cfg = path.join(dir, "Library.cfg"), idx = path.join(dir, "Indexer.txt");
        const cfgM = mtimeOf(cfg), idxM = mtimeOf(idx);
        if (!cfgM && !idxM) continue;
        out.push({ version: name, dir, cfg: cfgM ? cfg : null, idx: idxM ? idx : null, cfgMtime: cfgM, idxMtime: idxM, mtime: Math.max(cfgM, idxM) });
        break;
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// The last "Configure: UserLibrary: '<path>' [<name>]" line in an Indexer.txt body, or null.
export function userLibraryFromIndexerText(text) {
  const re = /Configure: UserLibrary: '(.+)' \[([^\[\]]*)\]/g;
  let last = null, m;
  while ((m = re.exec(text || ""))) last = { dir: m[1], name: m[2] };
  return last;
}

function unxml(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

// The <UserLibrary> fields of a Library.cfg body, or null when the file has no such block. Values are XML-unescaped.
export function userLibraryFromCfgText(xml) {
  const block = /<UserLibrary>([\s\S]*?)<\/UserLibrary>/.exec(xml || "");
  if (!block) return null;
  const val = tag => { const m = new RegExp(`<${tag}\\s+Value="([^"]*)"`).exec(block[1]); return m && m[1] !== "" ? unxml(m[1]) : null; };
  return { path: val("ProjectPath"), name: val("ProjectName"), display: val("DisplayName"), location: val("ProjectLocation") };
}

export function looksLikeUserLibrary(dir, isDir = isDirectory) {
  return LIBRARY_MARKERS.some(m => isDir(path.join(dir, m)));
}

// The cfg candidates in order (DisplayName, ProjectLocation, ProjectPath/ProjectName, ProjectPath); the first that IS a User Library wins.
// None on disk -> the joined path with exists:false (an unplugged drive: never create folders there).
export function resolveUserLibraryFromCfg(cfg, isDir = isDirectory) {
  if (!cfg) return null;
  const cands = [];
  if (cfg.display) cands.push(cfg.display);
  if (cfg.location) cands.push(cfg.location);
  if (cfg.path && cfg.name) cands.push(path.join(cfg.path, cfg.name));
  if (cfg.path) cands.push(cfg.path);
  if (!cands.length) return null;
  for (const c of cands) if (isDir(c) && looksLikeUserLibrary(c, isDir)) return { dir: c, name: cfg.name, exists: true };
  const joined = cfg.path && cfg.name ? path.join(cfg.path, cfg.name) : cands[0];
  return { dir: joined, name: cfg.name, exists: false };
}

function readTail(file, maxBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally { fs.closeSync(fd); }
}

// The User Library of the last-run Live, or null (never started). { dir, name, exists, source: "indexer" | "library.cfg", version, prefsDir }.
// Cached on the two files' mtimes (polled every few seconds while Live is down).
let cache = null;
export function detectUserLibrary(opts = {}) {
  const isDir = opts.isDir || isDirectory;
  const dirs = livePrefsDirs(opts.roots || livePrefsRoots(opts));
  if (!dirs.length) return null;
  const p = dirs[0];
  const key = `${p.dir}|${p.cfgMtime}|${p.idxMtime}`;
  if (!opts.isDir && cache && cache.key === key) return cache.value;

  let idx = null, cfg = null;
  if (p.idx) { try { idx = userLibraryFromIndexerText(readTail(p.idx, INDEXER_TAIL_BYTES)); } catch {} }
  if (p.cfg) { try { cfg = userLibraryFromCfgText(fs.readFileSync(p.cfg, "utf8")); } catch {} }

  let value = null;
  if (idx && isDir(idx.dir)) value = { dir: idx.dir, name: idx.name, exists: true, source: "indexer" };
  if (!value && cfg) { const r = resolveUserLibraryFromCfg(cfg, isDir); if (r) value = { ...r, source: "library.cfg" }; }
  if (value && !value.exists && idx) value = { dir: idx.dir, name: idx.name, exists: false, source: "indexer" };   // both unreachable: report the path Live resolved, not our join
  if (!value && idx) value = { dir: idx.dir, name: idx.name, exists: false, source: "indexer" };
  if (value) value = { ...value, version: p.version, prefsDir: p.dir };
  if (!opts.isDir) cache = { key, value };
  return value;
}
