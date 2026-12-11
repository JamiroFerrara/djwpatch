// analysis-runner.js - the main thread's handle to a POOL of analysis workers (analysis-worker.js). Only small messages cross; PCM and each
// worker's decode LRU stay inside. runAnalysis({filePath, warpMarkers, beat0, totalBeats, opts}) -> {pab, fp, alignShift, sr}.
//   - FILE AFFINITY: a file is pinned to one worker (its PCM is warm there); a first analysis goes to the least-loaded worker.
//   - DISPOSABLE: pool off (DJ_ANALYSIS_WORKER=0), spawn failure or a worker fault -> that request runs SYNC on the main thread; repeated failures stay sync.
// Size: DJ_ANALYSIS_WORKERS, else min(4, cores-2), >= 1. The cap is about memory (each worker has its own LRU).

import { Worker } from "node:worker_threads";
import os from "node:os";
import { analyzeFile } from "./decode-analyze.js";

const ENABLED = process.env.DJ_ANALYSIS_WORKER !== "0";
const DEBUG = process.env.DJ_ANALYSIS_DEBUG === "1";       // log spawn failures + which path (worker/sync) each analyze took
const WORKER_URL = new URL("./analysis-worker.js", import.meta.url);

const POOL_SIZE = (() => {
  const env = parseInt(process.env.DJ_ANALYSIS_WORKERS || "", 10);
  if (Number.isFinite(env) && env >= 1) return env;
  const cores = (os.cpus() || []).length || 4;
  return Math.max(1, Math.min(4, cores - 2));
})();

let nextId = 1;
const pending = new Map();          // id -> { resolve, reject, slot }
const affinity = new Map();         // filePath -> slot index (pins a track to the worker that has its warm PCM)
let failures = 0;                   // consecutive worker failures across the pool; after a few we give up -> sync
let givenUp = false;

// one slot per pool worker. `load` = in-flight requests on it (drives least-loaded dispatch). `w` is null until spawned.
const slots = Array.from({ length: POOL_SIZE }, () => ({ w: null, load: 0 }));

function settle(slot, delta) { slot.load = Math.max(0, slot.load + delta); }

function onMessage(slot, m) {
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  settle(slot, -1);
  failures = 0;                                              // a clean reply -> the pool is healthy
  if (m.error) { const e = new Error(m.error.message); if (m.error.code) e.code = m.error.code; e.analysisError = true; p.reject(e); }
  else p.resolve(m.res);
}

function dropSlot(slot, err) {
  const w = slot.w; slot.w = null;
  if (w) { try { w.removeAllListeners(); } catch {} try { w.terminate(); } catch {} }
  for (const [id, p] of pending) {                          // reject only THIS slot's in-flight requests -> they fall back to sync
    if (p.slot === slot) { pending.delete(id); settle(slot, -1); p.reject(err || new Error("analysis worker gone")); }
  }
}

function spawnSlot(slot) {
  if (slot.w || givenUp || !ENABLED) return slot.w;
  try {
    const w = new Worker(WORKER_URL);
    w.on("message", (m) => onMessage(slot, m));
    w.on("error", (e) => { failures++; if (failures >= 3) givenUp = true; dropSlot(slot, e); });
    w.on("exit", (code) => { if (slot.w === w) { if (code !== 0) { failures++; if (failures >= 3) givenUp = true; } dropSlot(slot, new Error("analysis worker exited (" + code + ")")); } });
    slot.w = w;
    if (DEBUG) console.error(`[analysis] worker spawned (pool ${POOL_SIZE})`);
  } catch (e) {
    failures++; if (failures >= 3) givenUp = true; slot.w = null;
    if (DEBUG) console.error("[analysis] worker spawn failed -> sync fallback:", e.message);
  }
  return slot.w;
}

// Which worker runs this file: its pinned slot (warm PCM) if any, else the least-loaded slot (so distinct files spread).
function pickSlot(filePath) {
  let idx = (filePath && affinity.has(filePath)) ? affinity.get(filePath) : -1;
  if (idx < 0 || idx >= slots.length) {
    idx = 0;
    for (let i = 1; i < slots.length; i++) if (slots[i].load < slots[idx].load) idx = i;
    if (filePath) affinity.set(filePath, idx);
  }
  return slots[idx];
}

function runOnSlot(slot, msgBody) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, slot });
    settle(slot, +1);
    try {
      slot.w.postMessage({ id, ...msgBody });   // tiny message: {params:{...}} for analysis or {detect:{...}} for beatgrid detection
    } catch (e) {
      pending.delete(id); settle(slot, -1);
      reject(e);
    }
  });
}

// Spawn and pre-JIT every worker early so the first tracks are fast. Fire-and-forget; no-op when disabled.
let warmedUp = false;
export function warmupAnalysis() {
  if (!ENABLED || givenUp || warmedUp) return Promise.resolve(null);
  warmedUp = true;
  const ps = slots.map((slot) => {
    if (!spawnSlot(slot) || !slot.w) return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, { resolve: (res) => resolve(res), reject: () => resolve(null), slot });
      settle(slot, +1);
      try { slot.w.postMessage({ id, warmup: true }); } catch { pending.delete(id); settle(slot, -1); resolve(null); }
    });
  });
  return Promise.all(ps).then((rs) => rs.find(Boolean) || null);   // resolve with any worker's {warmedUp, ms} for the diag log
}

export async function runAnalysis({ filePath, warpMarkers, beat0, totalBeats, opts }) {
  // warp markers reduced to plain objects once (worker and sync fallback get identical input)
  const wm = (warpMarkers || []).map((m) => ({ beat_time: m.beat_time, sample_time: m.sample_time }));
  const params = { filePath, warpMarkers: wm, beat0, totalBeats, opts };
  if (ENABLED && !givenUp) {
    const slot = pickSlot(filePath);
    if (spawnSlot(slot) && slot.w) {
      try {
        const _t0 = performance.now();
        const r = await runOnSlot(slot, { params });
        if (r && typeof r === "object") r.workerMs = +(performance.now() - _t0).toFixed(1);   // round-trip incl. queueing behind same-slot work
        if (DEBUG) console.error("[analysis] analyzed in worker:", filePath);
        return r;
      } catch (e) {
        // a DECODE error is a real result (-> "no audio"): re-throw; only transport/lifecycle failures fall back to sync
        if (e && e.analysisError) throw e;
        console.error("[analysis] worker transport failed, running on main thread:", e.message);
        // fall through to synchronous pipeline below
      }
    }
  }
  if (DEBUG) console.error("[analysis] analyzed SYNC on main thread (" + (ENABLED ? "worker unavailable" : "worker disabled") + "):", String(filePath).split(/[\\/]/).pop());
  return analyzeFile(params);   // fallback: decode + compute inline on the main thread (simple, deterministic)
}

// BEATGRID DETECTION on the pool (warm LRU by affinity); sync fallback only on transport failure.
export async function runDetect({ filePath, tagBpm }) {
  const detect = { filePath, tagBpm: tagBpm || null };
  if (ENABLED && !givenUp) {
    const slot = pickSlot(filePath);
    if (spawnSlot(slot) && slot.w) {
      try {
        return await runOnSlot(slot, { detect });
      } catch (e) {
        if (e && e.analysisError) throw e;
        console.error("[analysis] detect worker transport failed, running on main thread:", e.message);
      }
    }
  }
  const { detectFileGrid } = await import("./decode-analyze.js");
  return detectFileGrid(detect);
}

// KEY DETECTION on the pool; same fallback contract.
export async function runKey({ filePath }) {
  const key = { filePath };
  if (ENABLED && !givenUp) {
    const slot = pickSlot(filePath);
    if (spawnSlot(slot) && slot.w) {
      try {
        return await runOnSlot(slot, { key });
      } catch (e) {
        if (e && e.analysisError) throw e;
        console.error("[analysis] key worker transport failed, running on main thread:", e.message);
      }
    }
  }
  const { detectFileKey } = await import("./decode-analyze.js");
  return detectFileKey(key);
}

// PREFETCH WARM-UP on the pool: best-effort, NO sync fallback (a main-thread warm-up is the stall the pool prevents), never throws.
export async function runWarm({ filePath }) {
  if (!(ENABLED && !givenUp)) return null;
  const slot = pickSlot(filePath);
  if (spawnSlot(slot) && slot.w) {
    try { return await runOnSlot(slot, { warm: { filePath } }); } catch { return null; }
  }
  return null;
}

// LOUDNESS on the pool; same fallback contract as runDetect.
export async function runLoud({ filePath }) {
  const loud = { filePath };
  if (ENABLED && !givenUp) {
    const slot = pickSlot(filePath);
    if (spawnSlot(slot) && slot.w) {
      try {
        return await runOnSlot(slot, { loud });
      } catch (e) {
        if (e && e.analysisError) throw e;
        console.error("[analysis] loudness worker transport failed, running on main thread:", e.message);
      }
    }
  }
  const { measureFileLoudness } = await import("./decode-analyze.js");
  return measureFileLoudness(loud);
}

// A STEM SONG's sum on the leader's worker; same fallback contract.
export async function runSum(sum) {
  const wm = (sum.warpMarkers || []).map((m) => ({ beat_time: m.beat_time, sample_time: m.sample_time }));
  const body = { ...sum, warpMarkers: wm };
  if (ENABLED && !givenUp) {
    const slot = pickSlot((sum.filePaths || [])[0] || null);
    if (spawnSlot(slot) && slot.w) {
      try { return await runOnSlot(slot, { sum: body }); }
      catch (e) { if (e && e.analysisError) throw e; console.error("[analysis] stem sum worker transport failed, running on main thread:", e.message); }
    }
  }
  const { analyzeSum } = await import("./decode-analyze.js");
  return analyzeSum(body);
}

// THE PLACE WALK on the pool (docs/history/library.md 9): a slow drive or hung share never stalls the tick loop. Main-thread fallback only when the pool is off or failed.
export async function runWalk({ root, excludes = [] }) {
  const walk = { root, excludes };
  if (ENABLED && !givenUp) {
    const slot = pickSlot(null);
    if (spawnSlot(slot) && slot.w) {
      try { return await runOnSlot(slot, { walk }); }
      catch (e) { if (e && e.analysisError) throw e; console.error("[analysis] walk worker transport failed, running on main thread:", e.message); }
    }
  }
  const [{ walkPlace }, fs] = await Promise.all([import("./catalog.js"), import("node:fs")]);
  const w = walkPlace(root, { fs: fs.default, excludes });
  return { files: [...w.files], dirs: [...w.dirs], errors: w.errors, truncated: w.truncated };
}

// Worker health for diagnostics: `givenUp` means every analysis runs SYNC and blocks the bridge.
export function workerStatus() {
  const workersAlive = slots.filter((s) => !!s.w).length;
  return { enabled: ENABLED, alive: workersAlive > 0, givenUp, failures, pending: pending.size, pool: POOL_SIZE, workersAlive, load: slots.reduce((a, s) => a + s.load, 0) };
}

export function shutdownAnalysis() {
  givenUp = true;                 // prevent a respawn during shutdown
  for (const slot of slots) { const w = slot.w; slot.w = null; if (w) { try { w.removeAllListeners(); } catch {} try { w.terminate(); } catch {} } }
  pending.clear();
  affinity.clear();
}
