// analysis-worker.js - runs the WHOLE audio-analysis pipeline (read file -> decode -> fingerprint -> peaks/bands)
// OFF the main event loop.
//
// WHY: both halves block the loop on the main thread - DECODE (audio-decode's FLAC/AIFF paths are synchronous;
// a 7-min FLAC blocks ~830ms every decode) AND the biquad+peaks pass (~0.6-1.8s). On the main thread that froze the
// ~30Hz position tick + VU meters on every uncached load / warp edit / colour-band drag. Doing it all here keeps the
// main thread live and means only TINY messages cross the boundary: a {filePath, warp, range, bands} request in, the
// compact base64 peaks/bands + fingerprint out. The big PCM (and the decode LRU) stay inside this worker - nothing is
// copied across threads. See decode-analyze.js for the pipeline and analysis-runner.js for the queue/fallback.

import { parentPort } from "node:worker_threads";
import { analyzeFile, analyzeSum, detectFileGrid, detectFileKey, measureFileLoudness, warmFileDecode } from "./decode-analyze.js";
import { warmupFilterPath } from "./peaks-bands.js";
import fs from "node:fs";
import { walkPlace } from "./catalog.js";

const walkFolder = ({ root, excludes }) => { const w = walkPlace(root, { fs, excludes }); return { files: [...w.files], dirs: [...w.dirs], errors: w.errors, truncated: w.truncated, als: [...w.als] }; };

// WARMUP: a fresh worker's V8 runs the peaks/biquad hot loop interpreted until it optimizes it - MEASURED on Windows/
// Electron 31 at ~20-33s for the FIRST real track vs ~0.5s once warm (same file). warmupFilterPath() pre-JITs the EXACT
// per-sample function the real path runs (runFilterBin, primitive args = no object-shape deopt) on synthetic stereo+mono
// PCM at startup, so the user's first track is fast too. No file I/O, output discarded; ~1s of background worker work.

parentPort.on("message", async (msg) => {
  const { id, params, detect, key, loud, warm, walk, sum, warmup: isWarmup } = msg;
  if (walk) { try { parentPort.postMessage({ id, res: walkFolder(walk) }); } catch (e) { parentPort.postMessage({ id, error: { message: String((e && e.message) || e) } }); } return; }
  if (isWarmup) { try { const ms = warmupFilterPath(); parentPort.postMessage({ id, res: { warmedUp: true, ms } }); } catch (e) { parentPort.postMessage({ id, error: { message: String((e && e.message) || e) } }); } return; }
  try {
    const res = detect ? await detectFileGrid(detect)   // beatgrid detection (BPM/downbeat) off the same decode LRU
              : key    ? await detectFileKey(key)       // musical key detection, also off the same decode LRU
              : loud   ? await measureFileLoudness(loud) // BS.1770 loudness (auto gain), also off the same decode LRU
              : warm   ? await warmFileDecode(warm)      // prefetch warm-up: decode into the LRU, tiny ack back (the PCM stays here)
              : sum    ? await analyzeSum(sum)           // a stem song: mix waveform / loudness / key on the SUM of its stems
                       : await analyzeFile(params);     // { pab:{peaksMin,peaksMax,bandLow,bandMid,bandHigh}, fp, alignShift, sr }
    parentPort.postMessage({ id, res });
  } catch (e) {
    // a real decode/analysis failure (bad path, unreadable, undecodable) = a result the caller renders as "no audio",
    // NOT a worker malfunction. Flag it so the runner propagates it instead of retrying on the main thread.
    parentPort.postMessage({ id, error: { message: (e && e.message) ? e.message : String(e), code: (e && e.code) || null } });
  }
});
