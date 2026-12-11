// analysis-cache.js - persistent, DISPOSABLE cache of computed waveform analysis (peaks/bands + fingerprint), keyed by everything that shapes it,
// so a seen track skips the decode. Any miss or corruption just re-decodes. Local data dir, byte budget with LRU eviction. DJ_ANALYSIS_CACHE=0 disables.

import fs from "node:fs";
import path from "node:path";
import { appDataDir } from "./data-store.js";

const DIR = path.join(appDataDir(), "analysis");
const FORMAT = 5;          // bump if the cached output changes (invalidates all). 3 = MP3 alignment; 4 = its Info/Xing trigger fix; 5 = FLAC's final partial block
//                         `audio-decode` and `@wasm-audio-decoders/flac` are PINNED: their PCM feeds fingerprintPCM (hot-cue identity).
//                         Any upgrade needs a FORMAT bump here and expects cues to re-adopt.
// BYTE BUDGET (pref analysisCacheGB, docs/history/library.md 8): ~470 KB per track.
let budgetBytes = 2 * 1024 * 1024 * 1024;
export function setAnalysisBudget(bytes) { if (Number.isFinite(bytes) && bytes > 0) budgetBytes = Math.round(bytes); }
export function analysisBudget() { return budgetBytes; }

let dirReady = false;
function ensureDir() { if (dirReady) return; try { fs.mkdirSync(DIR, { recursive: true }); } catch {} dirReady = true; }

// FNV-1a 32-bit -> 8 hex chars. Cheap, deterministic, collision-safe enough for a disposable cache.
function hash(str) { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = (h * 0x01000193) >>> 0; } return h.toString(16).padStart(8, "0"); }

// The key captures every input that changes the waveform and NOTHING that drifts across a restart (a drift re-keys: grey dot + a slow reload):
//  - file identity = path + SIZE; mtime EXCLUDED (cloud sync and FAT re-stamp it).
//  - warp grid, render range, bin resolution, crossovers, format version.
//  - every float rounded to millibeat / millisecond (Live re-serializes markers with sub-ms drift on reopen).
export function analysisKey({ filePath, size, warpMarkers, beat0, totalBeats, binsPerBeat, bands, tempo, warping }) {
  if (!filePath) return null;
  const ms = (x) => Math.round((x || 0) * 1e3);   // beats -> millibeats, seconds -> milliseconds (stable across a reopen, still distinguishes a real warp/range change)
  const wm = warpMarkers || [];
  const wsig = wm.map((m) => ms(m.beat_time) + ":" + ms(m.sample_time)).join(",");
  // < 2 warp markers: the shape follows the PROJECT tempo, so fold it into the key for those clips only (warped keys stay byte-identical).
  const tsig = wm.length < 2 ? ("|t" + ms(60 / (tempo || 120))) : "";
  // UNWARPED: the beat->sec map is IDENTITY; "|uw" re-keys exactly these clips.
  const usig = warping === false ? "|uw" : "";
  const raw = [FORMAT, size | 0, ms(beat0), ms(totalBeats), binsPerBeat, (bands || []).join("_"), wsig].join("|") + tsig + usig;
  return hash(filePath) + "-" + hash(raw);   // path-hash prefix clusters one file's variants together (debuggable in the dir)
}

export async function getAnalysis(key) {
  if (!key) return null;
  ensureDir();
  const file = path.join(DIR, key + ".json");
  try {
    const o = JSON.parse(await fs.promises.readFile(file, "utf8"));
    if (o && o.peaksMin && o.peaksMax && o.bandLow && o.bandMid && o.bandHigh) {
      const now = new Date(); fs.promises.utimes(file, now, now).catch(() => {});   // LRU touch (best-effort, unawaited)
      return o;
    }
  } catch {}
  return null;
}

// Cheap EXISTENCE check for the warp-accurate "analyzed" dot; no LRU touch. A re-warp has a different key.
export async function hasAnalysis(key) {
  if (!key) return false;
  ensureDir();
  try { await fs.promises.access(path.join(DIR, key + ".json")); return true; } catch { return false; }
}

// Wipe ALL cached analysis ("Clear analysis cache"). Returns entries removed.
export async function clearAnalysisCache() {
  ensureDir();
  let removed = 0;
  try { for (const f of await fs.promises.readdir(DIR)) { if (f.endsWith(".json")) { try { await fs.promises.unlink(path.join(DIR, f)); removed++; } catch {} } } } catch {}
  return removed;
}

// Wipe ONE file's entries (`hash(filePath)-*.json`) for Re-analyze. Returns entries removed.
export async function clearAnalysisForFile(filePath) {
  if (!filePath) return 0;
  ensureDir();
  const prefix = hash(filePath) + "-";
  let removed = 0;
  try { for (const f of await fs.promises.readdir(DIR)) { if (f.startsWith(prefix) && f.endsWith(".json")) { try { await fs.promises.unlink(path.join(DIR, f)); removed++; } catch {} } } } catch {}
  return removed;
}

export async function setAnalysis(key, data) {
  if (!key || !data || !data.peaksMax) return;
  ensureDir();
  const file = path.join(DIR, key + ".json"), tmp = file + "." + process.pid + ".tmp";   // pid-scoped tmp avoids two writers clashing
  try {
    await fs.promises.writeFile(tmp, JSON.stringify({ peaksMin: data.peaksMin, peaksMax: data.peaksMax, bandLow: data.bandLow, bandMid: data.bandMid, bandHigh: data.bandHigh, fp: data.fp }));
    await fs.promises.rename(tmp, file);                                                   // atomic swap-in (no half-written reads)
  } catch { try { await fs.promises.unlink(tmp); } catch {} return; }
  prune();
}

// ---- "analyzed at all?" probe: the 8-char file-hash prefix of each entry name, read once per scan into a Set ----
export function pathHashOf(filePath) { return hash(filePath || ""); }
export async function analyzedPathHashes() {
  ensureDir();
  try {
    const set = new Set();
    for (const f of await fs.promises.readdir(DIR)) { if (f.length >= 9 && f[8] === "-" && f.endsWith(".json")) set.add(f.slice(0, 8)); }
    return set;
  } catch { return new Set(); }
}

// LRU eviction by BYTES, amortized (every 16 writes + once after startup); last use = mtime (touched on every hit).
let writes = 0;
export async function pruneAnalysisCache() {
  ensureDir();
  let all = []; try { all = await fs.promises.readdir(DIR); } catch { return { total: 0, removed: 0 }; }
  const files = all.filter((f) => f.endsWith(".json"));
  const timed = (await Promise.all(files.map(async (f) => { try { const st = await fs.promises.stat(path.join(DIR, f)); return { f, t: st.mtimeMs, size: st.size }; } catch { return null; } }))).filter(Boolean);
  let total = timed.reduce((a, e) => a + e.size, 0), removed = 0;
  if (total <= budgetBytes) return { total, removed };
  timed.sort((a, z) => a.t - z.t);
  for (const e of timed) {
    if (total <= budgetBytes) break;
    try { await fs.promises.unlink(path.join(DIR, e.f)); total -= e.size; removed++; } catch {}
  }
  return { total, removed };
}
function runPrune() { pruneAnalysisCache().catch(() => {}); }
function prune() { if (++writes % 16 === 0) runPrune(); }

// ONE prune shortly after startup (light sessions never reach 16 writes); unref'd.
try { const _t = setTimeout(() => { ensureDir(); runPrune(); }, 30000); if (_t && _t.unref) _t.unref(); } catch {}
