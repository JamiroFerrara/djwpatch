// DJ Waveforms server: Live bridge (ableton-js), deck state + transport, analysis, HTTP + WebSocket. Map: AGENTS.md.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PerformanceObserver } from "node:perf_hooks";
import { Ableton } from "ableton-js";
import { Device as LiveDevice } from "ableton-js/ns/device";   // a rack's chain devices arrive as raw handles (the Beat Repeat overlay's rack walk)
import { parseFile as parseAudioTags } from "music-metadata";
import { WebSocketServer } from "ws";
import { dataPath, readJsonSafe, writeJsonAtomic, appDataDir, dataFolderInfo, switchDataFolder, startOwnerHeartbeat, releaseOwner } from "./data-store.js";   // dataPath = local (disposable), userPath = the DATA FOLDER (precious)
import { createLibrary } from "./server-library.js";
import { createMixer } from "./server-mixer.js";
import { WARP_MODES, governingCue, nextModeCue } from "./cue-mode.js";   // WARP MODE PER CUE (the section model, pure) - docs/transport-cue.md 8d
import { orderDecks, anchorDecks, planAssign, nameRank } from "./deck-order.js";              // deck slot -> Live audio track (pure)
import { STEM_MIN, STEM_MAX, POOL_TRACK_RE, resolveStemDecks, stemUnits, stemParent, setFaders, stemShaped, autoStemGroups, autoKey, songFingerprint, stemLabel, songName, stemMutes, stemPresetState, stemPresetPlan, sumPab, burst, bracePlan, makeSlotGroup, makeTrackGroup } from "./stem-deck.js";
import { POOL_TRACK_NAME, POOL_TRACK_K, songLoadRefusal } from "./stem-songs.js";   // STEM SONGS: the pool's names and the load refusals (docs/stems.md 4)
import { trackRole, routeStems, isRole, rolePick, setRolePick } from "./stem-roles.js";
const NO_STEM_NAME = "DJW no stem";   // a silent fill clip on a stem track the loaded song has no stem for (stemFillEmpty)
import { analysisKey, getAnalysis, setAnalysis, hasAnalysis, analyzedPathHashes, pathHashOf, clearAnalysisCache, clearAnalysisForFile, setAnalysisBudget } from "./analysis-cache.js";
import { runAnalysis, runDetect, runKey, runLoud, runWarm, runWalk, runSum, shutdownAnalysis, workerStatus, warmupAnalysis } from "./analysis-runner.js";
import { dbToClipGain, clipGainToDb } from "./loudness.js";   // Live's measured clip-gain taper
import { DETECT_VER, RAMP_OK_PCT, RAMP_STEP_J } from "./beat-detect.js";                      // grids the app set under an OLDER detector re-classify on the next Analyze (classifyClipGrid trust gate)
import { makeSecToBeat, makeBeatToSec } from "./warp-grid.js";          // file-second <-> clip-beat (Serato cue placement + beatgrid remaps)
import { renderGeometry, predictCreatedClipGeometry } from "./render-geometry.js";                  // the ONE render-range computation (keys the analysis cache)
import { liveProposal, livePendingFix, reachIndex, pendingFixEntries, writableFix } from "./grid-pending.js";   // THE pending-grid-fix predicate + reachability rule
import { holdPress, holdRelease, holdLatch, commitDelayMs, CUE_FIRE_MARGIN_MS } from "./cue-hold.js";   // hot-cue hold-to-play decisions, pure
import { ejectVerdict, ejectBudgetMs, EJECT_POLL_MS, EJECT_RIDE_POLL_MS } from "./eject-restore.js";   // EJECT: when an ejected clip may be written home, pure
import { vhAt, vhRetempo, vhLock, slipExitPlan, clampK, slipSettled, slipHeal, slipWriteDelay, slipWidenLine, slipOffAfterSlide, slipMoveDistance, slipExitChoice } from "./slip.js";   // SLIP LOOP, pure
import { makeBrWatch } from "./beat-repeat.js";                                  // BEAT REPEAT OVERLAY: the devices on a deck's tracks, listeners only (docs/stems.md 9)
import { escaped as loopEscaped, wrapIntoLoop, loopPhase, periodsPast, escapeTick as loopEscapeTick, slidePlan, slideEarlyPlan, engagePlan, growPlan, autoLoopCue, LOOP_RECAPTURE_MAX_ATTEMPTS } from "./loop-guard.js";   // loop-escape decisions, pure
import { realMarkers, analyzeGrid, planTargets, planFlatGrid, planShift, planBpm, makeRemap,
         planGlideStart, planGlideAdjust, glideFinalGrid, applyOps, verifyFlat, targetsLanded } from "./warp-writer.js";   // beatgrid WRITE planning (grid mode)
import { createPrepRunner, prepError } from "./prep-runner.js";     // serialized, health-gated runner for every Live-mutating library op
import { createBridgeHealth, createRewireGate } from "./bridge-health.js";
import { liveVersionOk, diskRoute, noRouteMsg, pathCaseInsensitive, samePath, matchChild, checkDropFile, arrivalPlan, sweepVerdict, copyBelongsHere, createErrorMsg, ASD_TRAILER_BYTES, asdAnalyzedFromTrailer, liveHalfFor, warpCostFor } from "./disk-load.js";   // DROP ANY FILE (docs/library.md 4): the pure rules of the load-from-disk branch
import { keyToCamelot, camelotColor } from "./musical-key.js";          // key string -> Camelot + wheel colour (pure)
import { pitchTarget, pitchWrites, pairCents, clampShift, syncSolve, syncAction, soundingKey, shiftRefusal, fineWriteValue } from "./key-shift.js";   // KEY SHIFT math (pure) - docs/key-shift.md
import { commentTexts, energyFromTags, keyFromTags } from "./tag-intel.js";  // energy/key from Mixed In Key & co tags
import { readSeratoMarkers } from "./serato-cues.js";                   // read-only Serato hot-cue import (file tags)
import * as remoteScript from "./remote-script.js";
import { batchVerdict, restorePlan, isMarker } from "./batch-steps.js";
import { APPLY_TABLE } from "./apply-table.js";   // the timed fallback's apply times
import * as Lx from "./launch.js";   // THE LAUNCH, pure
import { detectUserLibrary } from "./live-prefs.js";                    // the User Library location (a below-the-floor browser root)
import { claimInstance, releaseInstance, guardParent } from "./instance-lock.js";  // singleton: two clients on Live's bridge = "No Signal"
import os from "node:os";
import { openStore, flushAllStores, storesInfo, startStorePoll, onStoreNotice, writeBackup, resolveBackup, readBackup, applyBackup } from "./store.js";   // THE ONE WRITER for every JSON store
import * as diag from "./diagnostics.js";   // always-on diagnostics recorder (/api/diagnostics)
import { createLicense, trialStep } from "./license.js";   // licensed/grace/trial state machine (docs/licensing.md)
import { createUpdateCheck } from "./update-check.js";     // update NOTICE only (checks latest.json)
import { builtChannel, resolveChannel, linksFor } from "./store-channel.js";   // which store this copy came from + its Buy / update links

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The build version lives only in package.json.
const VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;
const PORT = Number(process.env.DJWF_PORT) || 8721;   // env-overridable so a desktop wrapper can pick a free port on collision
const EXIT_TOKEN = process.env.DJWF_EXIT_TOKEN || "";   // shared secret gating /api/graceful-exit; empty = endpoint closed
const MAX_DECKS = 16;      // safety cap — build a deck per project track, up to this many
const FEATURES = { library: process.env.DJ_LIBRARY !== "0", mixer: process.env.DJ_MIXER !== "0", midi: process.env.DJ_MIDI !== "0" };  // detachable modules (DJ_LIBRARY=0 / DJ_MIXER=0 / DJ_MIDI=0 = Lite build)
const ANALYSIS_CACHE = process.env.DJ_ANALYSIS_CACHE !== "0";  // DJ_ANALYSIS_CACHE=0 = always re-decode (perf testing)
const TIMING = process.env.DJ_TIMING === "1";   // DJ_TIMING=1 = per-stage load timing
const tnow = () => performance.now();
const BINS_PER_BEAT = 100; // waveform resolution along the beat axis
const TICK_MS = 33;        // ~30 Hz position broadcast; the client DLL interpolates,
                           // so it looks like 60 Hz at half the cost.

// ableton-js's logger routes into the diagnostics recorder (connect / disconnect events); it never logs per packet.
const quiet = diag.makeBridgeLogger(console.error);
// commandTimeoutMs 10 s: at 2 s a throttled laptop's slow heartbeat reply falsely disconnects and rebuilds every deck.
const ableton = new Ableton({ logger: quiet, commandTimeoutMs: 10000, messageLatencyWarnMs: 2000 });

// SAFETY NET: an ableton-js TimeoutError nobody caught would kill the server (crash/respawn loop under load).
// A dropped bridge command is always recoverable, so LOG and stay alive. Explicit fatal exits are unaffected.
function onAsyncFault(kind, err) {
  const msg = err?.message ?? err;
  if (err?.name === "DisconnectError" || /disconnected before|client is disconnected/i.test(String(msg))) { diag.event("info", "bridge", `command dropped by a disconnect (${kind}): ${msg}`); return; }
  if (err?.name === "TimeoutError" || /timed out/i.test(String(msg))) { diag.count("bridgeTimeouts"); diag.event("warn", "bridge", `command timeout (${kind}, ignored): ${msg}`); console.error(`bridge ${kind} (ignored):`, msg); }
  else { diag.event("error", "fault", `${kind}: ${msg}`); console.error(`${kind}:`, err?.stack || msg); }
}
process.on("unhandledRejection", (err) => onAsyncFault("unhandledRejection", err));
process.on("uncaughtException", (err) => onAsyncFault("uncaughtException", err));

// STARTUP BANNER: verify the GC fix flags main.js intended (DJWF_V8_FLAGS) against the real execArgv; log PASS/FAIL.
{
  const want = (process.env.DJWF_V8_FLAGS || "").split(/\s+/).filter(Boolean);   // empty under plain `node` dev (no flags expected)
  const have = process.execArgv;                                                  // what V8/Node ACTUALLY parsed as options
  const missing = want.filter((f) => !have.includes(f));
  const runtime = process.versions.electron ? `electron ${process.versions.electron}` : `node ${process.versions.node}`;
  console.log(`[startup] DJ Waveforms v${VERSION}  pid=${process.pid}  ${runtime}  v8=${process.versions.v8}  ${process.platform}/${process.arch}`);
  console.log(`[startup] V8 GC: young-gen=${have.includes("--no-minor-ms") ? "classic Scavenger (--no-minor-ms ON)" : "V8 default"}  flags-source=${process.env.DJWF_V8_FLAGS_SOURCE || "default"}  execArgv=[${have.join(" ")}]`);
  if (want.length && missing.length) {
    console.error(`[startup] *** WARNING: expected V8 flags NOT active: [${missing.join(" ")}] - the Electron-42 stall-fix is OFF in this build. Waveforms will freeze + VU will drop under load. ***`);
  } else if (want.length) {
    console.log(`[startup] V8 GC stall-fix VERIFIED active: [${want.join(" ")}]`);
  }
}
// Log every event-loop block > 150 ms (a stall freezes ticks and VU); tells a missing GC fix from another cause.
{
  let _lagAt = Date.now();
  setInterval(() => { const d = Date.now() - _lagAt - 250; if (d > 150) { const _m = process.memoryUsage(); console.error(`⚠ LOOP BLOCKED ~${d}ms  aBuf=${(_m.arrayBuffers/1048576).toFixed(0)} ext=${(_m.external/1048576).toFixed(0)} heap=${(_m.heapUsed/1048576).toFixed(0)} rss=${(_m.rss/1048576).toFixed(0)}MB @${new Date().toISOString().slice(11, 23)}`); diag.count("loopBlocks"); diag.noteLoopBlock(d); diag.event("warn", "loop", `event loop blocked ~${d}ms`); } _lagAt = Date.now(); }, 250).unref();
}
// GC SUMMARY every 2 s (skipped idle): scavenge count + GC ms, to match LOOP BLOCKED stalls to allocation churn.
try {
  const KMAJOR = 2;   // perf_hooks NODE_PERFORMANCE_GC_MAJOR (mark-compact); scavenge=1, incremental=4, weakcb=8
  let _gcN = 0, _gcMajor = 0, _gcMs = 0;
  new PerformanceObserver((l) => { for (const e of l.getEntries()) { _gcN++; _gcMs += e.duration; if (e.detail?.kind === KMAJOR) _gcMajor++; } }).observe({ entryTypes: ["gc"] });
  setInterval(() => { if (_gcN) { console.error(`[gc] ${_gcN} GCs (${_gcMajor} major) ${_gcMs.toFixed(0)}ms total in 2s @${new Date().toISOString().slice(11, 23)}`); _gcN = _gcMajor = 0; _gcMs = 0; } }, 2000).unref();
} catch {}
// DJ_LAG=1: log every individual GC > 60 ms.
if (process.env.DJ_LAG === "1") {
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.duration > 60) console.error(`⚠ GC ${e.duration.toFixed(0)}ms (kind ${e.detail?.kind}) @${new Date().toISOString().slice(11, 23)}`); }).observe({ entryTypes: ["gc"] }); } catch {}
}

let decks = [];                 // current deck payloads (index-aligned)
let trackCount = 0;             // total tracks in the Live set (reported to UI for the default lane count)
let probeTwin = null;           // DJ_PROBE: the slip harness's reference clip
let probeRec = null;            // DJ_PROBE: the audio harness's record track (Live records its own output)
let songTracks = [];           // cached Live track list (refreshed in buildAllDecks on every rescan)
// DECK <-> LIVE TRACK: audioTracks in Live order; a slot follows one (deckCtx[i].trackIdx). Deck index != track index,
// so every "trackIdx:sceneIdx" key reads ctx.trackIdx. Persisted as track NAMES per slot (prefs.deckTracks).
let audioTracks = [];
let setFaderInfo = { infos: [], buses: new Set(), faders: [] };   // FADERS of the set (stem-deck.js setFaders), read by every rescan
let deckUnits = [];            // what a deck slot can follow: a plain audio track, or a STEM DECK (a leader + its N stems, stem-deck.js stemUnits)
const deckCtx = [];             // { track, slots, clip, removePos }
const wsClients = new Set();
const storeNoticeWait = [];   // store notices from before any window opened: the first window's hello hears them
let live = { beat: [0, 0, 0, 0], beatTs: [0, 0, 0, 0], playing: [false, false, false, false], tempo: 120, isPlaying: false, quantization: "q_bar", sig: 4, record: false };   // record = Live's Arrangement Record. beatTs = when each deck's position SAMPLE landed (the tick sends its AGE)
let rigReady = false;          // true once buildAllDecks has bound every deck since the last connect: only then is live.playing Live's truth (trial gate)
let liveConnected = false;      // true while the AbletonJS bridge is up — drives the Remote Script status (connected => installed+working)
// Live's Solo doubles as CUE (PFL) when Cue Out differs from Main Out. No LOM read exists, so the mode is INFERRED:
// a solo mutes siblings only in plain Solo mode. "cue" shows the headphone buttons, "solo" hides them. Probing is only
// silent with the transport stopped, so the last detected mode persists to disk for mid-set rebuilds.
const cueModeStore = openStore({ name: "cuemode.json", kind: "doc" });   // { mode }
let cueMode = (() => { const m = cueModeStore.data.mode; return (m === "cue" || m === "solo") ? m : "cue"; })();
function persistCueMode() { cueModeStore.data.mode = cueMode; cueModeStore.save(); }

// ---- server-side prefs (served/edited at /api/prefs) ----
// warpPro: app-warped TRACKS get Complex Pro. autoAnalyze: background-Analyze never-seen rows. keyDetect: fill blank keys. All default ON.
const prefsStore = openStore({ name: "prefs.json", kind: "doc" });
const DATAFOLDER_RESTART_CODE = 75;   // "restart me, deliberate": main.js restarts without counting a crash
const appPrefs = prefsStore.data;   // the doc itself: set a field, then persistPrefs()
if (typeof appPrefs.warpPro !== "boolean") appPrefs.warpPro = true;
// cueImmediate (Settings, governs MIDI + keyboard too): true = the CUE gesture acts at once (momentary q_no_q drop);
// false = press and release land on the launch grid. Default true (a grid-quantized audition reads as broken).
if (typeof appPrefs.cueImmediate !== "boolean") appPrefs.cueImmediate = true;
if (typeof appPrefs.autoAnalyze !== "boolean") appPrefs.autoAnalyze = true;
appPrefs.keyDetect = true;   // ALWAYS ON; a stored false from the old switch must not keep keys blank
if (typeof appPrefs.autoGain !== "boolean") appPrefs.autoGain = true;
if (typeof appPrefs.stemsResetOnLoad !== "boolean") appPrefs.stemsResetOnLoad = true;   // STEM DECKS: a song loaded by the app starts with every stem playing (off = the tracks keep their mutes)
if (!appPrefs.slip || typeof appPrefs.slip !== "object" || Array.isArray(appPrefs.slip)) appPrefs.slip = {};   // SLIP LOOP per deck slot: { "0": true }
if (!Array.isArray(appPrefs.stemDecks)) appPrefs.stemDecks = [];   // STEM DECKS: [{ first: trackName, firstIdx, n, parent? }] (stem-deck.js)
// analysisCacheGB: the cache budget, default 2 (~470 KB per track, docs/history/library.md 8).
if (!(Number(appPrefs.analysisCacheGB) > 0)) appPrefs.analysisCacheGB = 2;
function applyCacheBudget() { try { setAnalysisBudget(Math.round(appPrefs.analysisCacheGB * 1024 * 1024 * 1024)); } catch {} }
applyCacheBudget();   // level every app-initiated deck load to TARGET_LUFS (see AUTO GAIN below)
function persistPrefs() { prefsStore.save(); }
// THE CLIENT'S SETTINGS (ui/prefs.js): ui.json (data folder) = what the user CHOSE; ui-local.json = what was measured on this screen.
// Unknown keys travel; values are strings; `_imported` marks the one-time localStorage import.
const uiStore = openStore({ name: "ui.json", kind: "doc" });
const uiLocal = openStore({ name: "ui-local.json", kind: "doc", layer: "local" });
const LOCAL_UI_KEYS = new Set(["deckSize", "deckSizePref", "libColW", "libColWeight", "libColWHeal1", "libColWVer", "libHeight", "libHeightPx", "libHeightRatio", "libSrcW", "railWidth", "winBounds", "mxKnobColsL", "mxKnobRowM", "mxSMeterW", "mxPlace", "mxMasterUnderLib", "mxOpen", "libSrcOpen", "libSrcShow", "sidebarHidden", "deckCtrls", "optRenderQLevel", "optRenderQuality", "optPerfHud"]);
const uiBag = (k) => (LOCAL_UI_KEYS.has(k) ? uiLocal : uiStore);
function uiApply(changes, { onlyIfAbsent = false } = {}) {
  let sh = false, lo = false;
  for (const [k, v] of Object.entries(changes || {})) {
    if (typeof k !== "string" || !k || k.startsWith("_") || k.length > 80) continue;
    const st = uiBag(k);
    if (onlyIfAbsent && st.data[k] !== undefined) continue;
    if (v === null) delete st.data[k]; else if (typeof v === "string" && v.length <= 200000) st.data[k] = v; else continue;
    if (st === uiStore) sh = true; else lo = true;
  }
  if (sh) uiStore.save(); if (lo) uiLocal.save();
}
const uiPayload = () => { const local = { ...uiLocal.data }; delete local._imported; return { shared: uiStore.data, local, localKeys: [...LOCAL_UI_KEYS], importNeeded: uiLocal.data._imported !== true }; };
prefsStore.onReload = () => applyCacheBudget();   // another computer's prefs landed

// ---- PCM-fingerprint index (fps.json: filePath -> fp), learned from every decode; powers DUPLICATE flagging ----
// LOCAL (absolute paths), through the one writer; flushed on exit.
const fpsFile = openStore({ name: "fps.json", layer: "local", debounceMs: 500 });
const fpIndex = fpsFile.data;
function noteFp(file, fp) {
  if (!file || !fp || fpIndex[file] === fp) return;
  fpIndex[file] = fp;
  fpsFile.save();
  setImmediate(() => { try { if (library) library.noteFp(file, fp); } catch {} });   // the fp is a Library record alias (docs/history/library.md 9); off the caller's path
  // a new fingerprint may expose a twin: re-fold the OTHER rows' hover notes
  for (const p of dupesOf(file)) pushLibStatus(p, {});
}
function dupesOf(file) {
  const fp = fpIndex[file];
  if (!fp) return [];
  const out = [];
  for (const p in fpIndex) if (p !== file && fpIndex[p] === fp) out.push(p);
  return out;
}

// ---- AUTO GAIN (loud.json: filePath -> { lufs, peak, mtime }) ----
// Every app load is levelled to TARGET_LUFS (-12 integrated) by ONE clip.gain write on the app's DECK COPY; source and .als untouched.
// The pre-write gain is remembered for the OFF restore. lufs:null = unmeasurable, stored. Pref `autoGain`, default ON.
const TARGET_LUFS = -12;
const clampGainDb = (db) => Math.max(-24, Math.min(12, db));
const loudStore = openStore({ name: "loud.json", debounceMs: 500 });   // { track key -> measurement }
const loudIndex = loudStore.data;
// THE TRACK KEY for path-keyed stores (loud, proignore): the Library's Place-relative key when on, else the path.
// A record's key is the one the map already holds, else the owner's (the alias rule, docs/library.md 3).
function libKey(file, map) { return library && library.recordKey ? library.recordKey(map, file) : library && library.keyOf ? library.keyOf(file) : String(file || ""); }
function noteLoud(file, entry) {
  if (!file || !entry) return;
  loudIndex[libKey(file, loudIndex)] = entry;
  loudStore.save();
}
// THE LIVE HALF, read off the `.asd` beside the audio (docs/history/library.md 8a, disk-load.js `liveHalfFor`); it travels with the file.
// 13 bytes from the end, cached by size:mtime; NEVER read a cloud placeholder (it would hydrate). Never write or delete an .asd.
function statSafe(p) { try { return fs.statSync(p); } catch { return null; } }   // a stat or null: the .asd read, the drop checks
const asdFlagCache = new Map();                                      // abs .asd path -> { key, analyzed }
function liveHalfOf(file) {
  const asd = file + ".asd", st = statSafe(asd);
  if (!st) return "none";
  const key = `${st.size}:${Math.round(st.mtimeMs)}`;
  const hit = asdFlagCache.get(asd);
  if (hit && hit.key === key) return liveHalfFor({ asdStat: st, analyzed: hit.analyzed });
  let analyzed = false;
  if (st.size >= ASD_TRAILER_BYTES && st.blocks !== 0) {
    let fd = null;
    try {
      fd = fs.openSync(asd, "r");
      const buf = Buffer.alloc(ASD_TRAILER_BYTES);
      fs.readSync(fd, buf, 0, ASD_TRAILER_BYTES, st.size - ASD_TRAILER_BYTES);
      analyzed = asdAnalyzedFromTrailer(buf);
    } catch {}
    finally { if (fd != null) try { fs.closeSync(fd); } catch {} }
  }
  asdFlagCache.set(asd, { key, analyzed });
  return liveHalfFor({ asdStat: st, analyzed });
}

// PRO-IGNORE: TRACK KEY -> the warp_mode ignored, so a re-warp re-surfaces the suggestion. Own store (not-Pro tracks may have no fp).
const proIgnoreFile = openStore({ name: "proignore.json" });
const proIgnore = proIgnoreFile.data;                                 // { track key -> ignoredWarpMode }
function saveProIgnore() { proIgnoreFile.save(); }
function proIgnoredMatch(file, warpMode) { const m = proIgnore[libKey(file, proIgnore)]; return m != null && warpMode != null && m === warpMode; }   // still ignored ONLY while the mode is unchanged

// Fresh store entry or null (mtime-keyed).
async function freshLoud(file) {
  const e = loudIndex[libKey(file, loudIndex)];
  if (!e) return null;
  let mtime = 0; try { mtime = (await fs.promises.stat(file)).mtimeMs; } catch {}
  return mtime && e.mtime === mtime ? e : null;
}
// Original gain per CLIP ID, captured on the first write this session (the OFF restore). Never per deck; in-memory on purpose (never guess).
const agOrigByClip = new Map();   // clip raw id -> gain float
// Measure loudness in the pool and store it, deduped per file; `applyDeckIdx` applies on landing if that deck shows the file.
const loudInflight = new Map();   // file -> Promise
function ensureLoudness(file, applyDeckIdx = null) {
  if (!file) return Promise.resolve(null);
  let p = loudInflight.get(file);
  if (!p) {
    p = (async () => {
      let mtime = 0; try { mtime = (await fs.promises.stat(file)).mtimeMs; } catch {}
      const t0 = Date.now();
      const r = await runLoud({ filePath: file });
      if (r && r.fp) noteFp(file, r.fp);
      const entry = { lufs: r && r.lufs != null ? r.lufs : null, peak: r && r.peak != null ? r.peak : null, mtime };
      noteLoud(file, entry);
      console.log(`[gain] measured "${path.basename(file)}": ${entry.lufs} LUFS, peak ${entry.peak} dBFS (${Date.now() - t0}ms)`);
      return entry;
    })().finally(() => loudInflight.delete(file));
    loudInflight.set(file, p);
  }
  if (applyDeckIdx != null) p.then((entry) => {
    if (!entry || entry.lufs == null) return;
    const ctx = deckCtx[applyDeckIdx];
    if (ctx && ctx.clip && decks[applyDeckIdx] && decks[applyDeckIdx].file === file && boundIsCopy(ctx)) applyDeckGain(applyDeckIdx, ctx.clip, file, ctx).catch(() => {});   // a late measurement lands on our copy only (the DJ may have launched their own clip of the file since)
  }).catch((e) => console.error(`[gain] measure ${path.basename(file)}: ${e.message}`));
  return p;
}
// The ONE apply: known loudness -> one clip.gain write. Never measures. The first write reads the inherited gain (also the materialization barrier).
// `loudP` lets the load path start the store lookup early.
async function applyDeckGain(deckIdx, clip, file, ctx, loudP = null) {
  if (!appPrefs.autoGain || !clip || !file) return null;
  try {
    const e = await (loudP || freshLoud(file));
    if (!e || e.lufs == null) return null;                  // unknown/unmeasurable -> leave the clip alone
    const db = +clampGainDb(TARGET_LUFS - e.lufs).toFixed(1);
    const f = dbToClipGain(db);
    if (f == null) return null;
    const cid = (clip.raw && clip.raw.id) || null;
    if (cid != null && !agOrigByClip.has(cid)) agOrigByClip.set(cid, await clip.get("gain").catch(() => null));
    if (ctx && ctx.modeInFlight) { try { await ctx.modeInFlight; } catch {} }   // WARP MODE PER CUE: one set at a time on a clip
    if (ctx && ctx.pitchInFlight) { try { await ctx.pitchInFlight; } catch {} }   // KEY SHIFT: the same rule for a pitch set
    const gp = clip.set("gain", f);
    if (ctx) { ctx.pendingGain = gp; gp.catch(() => {}).finally(() => { if (ctx.pendingGain === gp) ctx.pendingGain = null; }); }
    await gp;
    if (ctx) { ctx.gainDb = db; ctx.gainFile = file; }
    // Stamp only when the deck META shows this file (mid-load it still shows the outgoing clip).
    if (decks[deckIdx] && !decks[deckIdx].empty && decks[deckIdx].file === file) { decks[deckIdx].gainDb = db; broadcast({ t: "gain", index: deckIdx, db }); }
    console.log(`[gain] deck ${deckIdx + 1} "${path.basename(file)}": ${e.lufs} LUFS -> ${db > 0 ? "+" : ""}${db} dB`);
    return db;
  } catch (err) { console.error(`[gain] deck ${deckIdx + 1}: ${err.message}`); return null; }
}
// Level a BOUND deck, measuring first when needed. Both callers have a free worker. Fire-and-forget.
function levelBoundDeck(deckIdx, clip, file, ctx) {
  freshLoud(file).then((e) => {
    if (e) return e.lufs != null ? applyDeckGain(deckIdx, clip, file, ctx) : null;
    return ensureLoudness(file, deckIdx);
  }).catch(() => {});
}
// Pref flip: ON levels loaded decks; OFF restores copies WE levelled this session. Never a guessed gain.
async function autoGainPrefFlip(on) {
  for (let i = 0; i < decks.length; i++) {
    const ctx = deckCtx[i], d = decks[i];
    if (ctx && ctx.stems && ctx.clip && d && !d.empty) {                 // STEM DECK: the song's summed loudness, one delta per stem; OFF restores each stem
      try {
        const f = ctx.cueFp ? loudIndex[ctx.cueFp] : null;
        if (on) { if (ctx.gainWant && ctx.gainWant === ctx.cueFp && f && f.lufs != null) await applyStemGain(i, f.lufs); }
        else if (ctx.gainDb != null && ctx.gainFile === ctx.cueFp) await restoreStemGain(i);
      } catch (e) { console.error(`[gain] pref flip deck ${i + 1}: ${e.message}`); }
      continue;
    }
    if (!ctx || !ctx.clip || !d || d.empty || !d.file) continue;
    try {
      if (on) { if (boundIsCopy(ctx)) await applyDeckGain(i, ctx.clip, d.file, ctx); }   // the DJ's own clip bound in place is never levelled
      else if (ctx.gainDb != null && ctx.gainFile === d.file) {
        const orig = agOrigByClip.get((ctx.clip.raw && ctx.clip.raw.id) || null);
        if (orig == null) continue;
        await ctx.clip.set("gain", orig);
        ctx.gainDb = null; ctx.gainFile = null; d.gainDb = null;
        broadcast({ t: "gain", index: i, db: null });
      }
    } catch (e) { console.error(`[gain] pref flip deck ${i + 1}: ${e.message}`); }
  }
}
let lastCue = null;   // { i, t } of the latest cue-ON click, to auto-revert a plain solo
let lastProbeAt = 0;  // throttle for the stopped-transport mode re-probe (see the is_playing listener)
// the selected clip slot = (selected track) ∩ (selected scene)
let selectedTrackId = null;
let selectedSceneIdx = -1;
const sceneIdxById = new Map();

// band crossovers (Hz) + normalize percentile: `let`, tunable live via /api/colorbands (part of the cache key).
let BAND_LO_HZ = 400, BAND_MID_HZ = 1200, BAND_HI_HZ = 3500, NORM_PCT = 0.925;
// snapshot of the analysis inputs (passed explicitly so the worker is pure)
function analysisOpts() { return { binsPerBeat: BINS_PER_BEAT, bandLoHz: BAND_LO_HZ, bandMidHz: BAND_MID_HZ, bandHiHz: BAND_HI_HZ, normPct: NORM_PCT, tempo: live.tempo }; }

// ableton-js returns a Color instance (has .hex); also handle raw number/string
function colorToHex(c) {
  if (c == null) return "#39d0d8";
  if (typeof c === "object" && typeof c.hex === "string") return c.hex;
  if (typeof c === "number") return "#" + (c & 0xffffff).toString(16).padStart(6, "0");
  if (typeof c === "string") return c.startsWith("#") ? c : "#" + c;
  return "#39d0d8";
}

// ── Musical key -> Camelot, from the FILE's tags (Live has no per-clip key) ──
// Folded through the Library (withKeyFold -> keyFor) so edits and detection win as in the Library. Tag read cached per path+mtime.
const keyCache = new Map();   // filePath -> { mtime, info }   (the TAG read only - the edit/detection layers fold per call)
// Which tag carries key/energy is tag-intel.js's job (probed on real MIK files); don't inline it.

async function readKey(filePath) {
  if (!filePath) return null;
  let mtime = 0; try { mtime = (await fs.promises.stat(filePath)).mtimeMs; } catch {}
  const hit = keyCache.get(filePath);
  if (hit && hit.mtime === mtime) return withKeyFold(filePath, hit.info);
  // Reuse the Library's parse of this file at the same mtime instead of a second full tag parse.
  const fm = fileMetaCache.get(filePath);
  if (fm && fm.mtime === mtime && fm.info) {
    let info = null;
    if (fm.info.key) info = { key: fm.info.key, keyColor: fm.info.keyColor || camelotColor(fm.info.key) };
    if (Number.isFinite(fm.info.bpm) && fm.info.bpm > 0) info = { ...(info || {}), bpmTag: Math.round(fm.info.bpm * 100) / 100 };
    if (fm.info.artist) info = { ...(info || {}), artist: fm.info.artist };   // the deck's "Artist - Title" name rides the SAME parse (see foldTrackName)
    if (fm.info.title) info = { ...(info || {}), title: fm.info.title };
    keyCache.set(filePath, { mtime, info });
    return withKeyFold(filePath, info);
  }
  let info = null;
  try {
    const md = await parseAudioTags(filePath, { duration: false, skipCovers: true });
    const cam = keyFromTags(md);
    if (cam) info = { key: cam, keyColor: camelotColor(cam) };
    const bpmT = md.common && Number(md.common.bpm);                        // the file's BPM tag: the grid tool's prefill + cross-check
    if (Number.isFinite(bpmT) && bpmT > 0) info = { ...(info || {}), bpmTag: Math.round(bpmT * 100) / 100 };
    // ARTIST / TITLE ride this same parse (one parse on the load path).
    const art = ((md.common && md.common.artist) || "").trim(), tit = ((md.common && md.common.title) || "").trim();
    if (art) info = { ...(info || {}), artist: art };
    if (tit) info = { ...(info || {}), title: tit };
  } catch { /* unreadable / unsupported container -> no key, deck still works */ }
  keyCache.set(filePath, { mtime, info });
  return withKeyFold(filePath, info);
}
// THE deck's key, through server-library.js foldKey (keyFor), so deck and Library always agree. Outside readKey's cache.
function withKeyFold(filePath, info) {
  const tagCam = (info && info.key) || "";
  const cam = library && library.keyFor ? library.keyFor(filePath, tagCam) : tagCam;
  if (cam === tagCam) return info;                                    // nothing overrode the file's own key
  if (!cam) {                                                         // cleared cell -> no chip, but keep bpmTag
    const rest = { ...(info || {}) };
    delete rest.key; delete rest.keyColor;
    return Object.keys(rest).length ? rest : null;
  }
  return { ...(info || {}), key: cam, keyColor: camelotColor(cam) };
}

// A Key edit re-folds the chip on every deck holding the file, live: {t:"deckkey"}, never broadcastDeck (1.5 MB of peaks).
async function refreshDeckKey(file) {
  if (!file || !decks.some((d) => d && !d.empty && d.file === file)) return;   // nothing loaded from this file -> no work, no tag read
  const info = await readKey(file).catch(() => null);
  const key = (info && info.key) || "", keyColor = (info && info.keyColor) || null;
  for (let i = 0; i < decks.length; i++) {
    const d = decks[i];
    if (!d || d.empty || d.file !== file || (d.key || "") === key) continue;
    if (key) { d.key = key; d.keyColor = keyColor; } else { delete d.key; delete d.keyColor; }
    broadcast({ t: "deckkey", index: i, key, keyColor });
  }
}

// THE DECK'S TRACK NAME: "Artist - Title" from tags, Library edits first (nameFor, "" = blank); the clip name only when no layer has one.
function foldTrackName(filePath, info, fallback) {
  const f = library && library.nameFor
    ? library.nameFor(filePath, info || {})
    : { artist: (info && info.artist) || "", title: (info && info.title) || "" };
  const nm = [f.artist, f.title].filter(Boolean).join(" - ");
  if (nm) return nm;
  const fb = (fallback || "").trim();
  return fb || (filePath ? path.basename(filePath).replace(/\.[^.]+$/, "") : "");
}

// An Artist/Title edit re-folds the NAME on every deck holding the file: {t:"deckname"}, never broadcastDeck.
async function refreshDeckName(file) {
  if (!file || !decks.some((d) => d && !d.empty && d.file === file)) return;
  const info = await readKey(file).catch(() => null);
  for (let i = 0; i < decks.length; i++) {
    const d = decks[i];
    if (!d || d.empty || d.file !== file) continue;
    const nm = foldTrackName(file, info, (deckCtx[i] && deckCtx[i].clipName) || "");
    if (nm === d.name) continue;
    d.name = nm;
    if (deckCtx[i]) deckCtx[i].cueName = nm;
    broadcast({ t: "deckname", index: i, name: nm });
  }
}

// LIBRARY: one tag parse per file -> the list's display metadata, cached by mtime.
const fileMetaCache = new Map();   // filePath -> { mtime, info } (mtime-keyed so re-tagging a file in Serato/MIK refreshes its key/BPM without a restart)
async function readFileMeta(filePath) {
  if (!filePath) return {};
  let mtime = 0; try { mtime = (await fs.promises.stat(filePath)).mtimeMs; } catch {}
  const hit = fileMetaCache.get(filePath);
  if (hit && hit.mtime === mtime) return hit.info;
  let info = {};
  try {
    const md = await parseAudioTags(filePath, { duration: true, skipCovers: true });
    const c = md.common || {};
    const cam = keyFromTags(md);                    // key tag/blob, else the comment ("8A - Energy 7") - same rule as the deck reader
    const genre = Array.isArray(c.genre) ? c.genre[0] : c.genre;
    info = {
      artist: (c.artist || "").trim(), title: (c.title || "").trim(), album: (c.album || "").trim(),
      genre: (genre || "").trim(), year: c.year || null,
      key: cam || "", keyColor: cam ? camelotColor(cam) : null,
      durationSec: (md.format && md.format.duration) || null,
      bpm: Number.isFinite(c.bpm) ? c.bpm : null,   // tag BPM (Serato/MIK write TBPM/tmpo); used only to cross-check Live's warp tempo, never shown
      comment: (commentTexts(md)[0] || "").slice(0, 400),   // seeds the Comments column (edits override); capped
      energyTag: energyFromTags(md),                // Mixed In Key's 1-10 energy from grouping/comment; the library's Energy fallback
      codec: (md.format && md.format.codec) || null, bitrate: (md.format && md.format.bitrate) || null, container: (md.format && md.format.container) || null,   // the Library's Format column (catalog.js formatLabel)
    };
  } catch { /* unreadable -> empty meta; the row still lists by filename */ }
  fileMetaCache.set(filePath, { mtime, info });
  return info;
}

const bridgeHealth = createBridgeHealth({ ableton, isConnected: () => liveConnected });
// THE prep runner: every Live-mutating library op, one file in flight, health-gated. Executors are the prep* functions below.
// prepNotes: per-file "last attempt failed" (in-memory), folded into the row's Status detail.
const prepNotes = new Map();
const prepNoted = (fn) => async (e, h) => {
  try {
    const r = await fn(e, h);
    if (r && ["applied", "warped", "review", "pro"].includes(r.outcome) && prepNotes.delete(e.file)) pushLibStatus(e.file, {});
    return r;
  } catch (err) {
    prepNotes.set(e.file, PREP_REASON_MSG[err && err.reason] || (err && err.message) || "failed");
    pushLibStatus(e.file, {});
    throw err;
  }
};
const prepRunner = createPrepRunner({
  broadcast: (m) => broadcast(m),
  isConnected: () => liveConnected,
  bridgePing: () => bridgeHealth.bridgePing(),
  pendingCount: () => pendingWorkCount(),
  pendingDetail: () => pendingWorkDetail(),   // rides every gridscan broadcast so the panel's line follows a run without refetching the list
  executors: { applyFix: prepNoted((e, h) => prepApplyFix(e, h)), warpAndGrid: prepNoted((e, h) => prepWarpAndGrid(e, h)), setProMode: prepNoted((e, h) => prepSetPro(e, h)), prepareDisk: prepNoted((e, h) => prepDisk(e, h)), stemSong: (e, h) => prepStemSong(e, h) },
  reenumerate: async () => { prepClipList = null; },   // clip handles are stale after a Live restart: resolve by path
  diag,
});

// Optional Library module, reached only via this core API.
const library = FEATURES.library ? createLibrary({
  song: ableton.song,
  isConnected: () => liveConnected,
  hasClients: () => wsClients.size > 0,                             // the mount poll runs only while a window is open (docs/history/library.md 9)
  runWalk,                                                         // the Place walk in the analysis worker (docs/history/library.md 9)
  colorToHex,
  readFileMeta,
  loadClipToDeck,
  setClipColor,
  // key helpers for normalizing user-edited keys in the editable user-data layer (library.json)
  keyToCamelot, camelotColor,
  // a Key edit / revert landed -> re-fold the chip on any deck already holding that file (see refreshDeckKey)
  keyChanged: (file) => { refreshDeckKey(file).catch(() => {}); },
  // an Artist/Title edit / revert landed -> re-fold the NAME on any deck already holding that file (refreshDeckName)
  nameChanged: (file) => { refreshDeckName(file).catch(() => {}); },
  // cheap "has this file ever been analyzed?" probe (path-hash) - kept as a fallback for the Status dot.
  analyzedFiles: analyzedPathHashes, filePrefix: pathHashOf,
  // WARP-ACCURATE "is this clip's CURRENT warp cached?" (scan time only)
  warpAnalyzed: isWarpAnalyzed,
  // grid-store state for a file + the confident pending-fix count (hoisted functions)
  gridState: gridStateForPath, gridPending: pendingWorkCount, gridPendingDetail: pendingWorkDetail,
  // the app's detected/stored tempo for a file - the unwarped rows' display-BPM fold (see displayBpm there)
  gridBpm: gridBpmForPath,
  // the file's "last prep attempt failed" note (or null) - folded into the Status dot's hover detail
  prepNote: (file) => prepNotes.get(file) || null,
  // OTHER paths sharing this file's PCM fingerprint (the fps.json index) - the duplicate-recording hover note
  dupesOf,
  fpOf: (file) => fpIndex[file] || null, noteFp,                    // THE one read of fps.json the Library makes, and the harness's plant (docs/history/library.md 9)
  // the unwarped-drop "Warp + beatgrid" choice: detect -> warp + grid the SOURCE clip BEFORE the load copies it
  warpGridSource,
  // the not-Pro-drop "Switch to Complex Pro" choice: same warp_mode write as the row's right-click action
  gridProMode,
  // select-to-warm + detection at drag start (docs/library.md 5): decode into the worker LRU, detect ahead
  warmFile,
  // is the Pro suggestion on, and dismissed for this file's current warp_mode
  warpPro: () => !!appPrefs.warpPro,
  proIgnored: (file, warpMode) => proIgnoredMatch(file, warpMode),
  // the prep runner's snapshot rides the GET /api/library payload so a freshly opened panel sees a run in progress
  prepStatus: () => ({ ...prepRunner.status(), analyzing: analyzeRunning || analyzeLiveHalfOn || analyzeQueued() }),   // + whether Analyze is still going: a freshly opened panel and the watchdog read the same truth
  // PLACES (docs/library.md): scan progress, a disk row's Live half, Live's own Places.
  broadcast: (m) => broadcast(m),
  // liveHalfOf IS THE ONLY OWNER of a file's Live half: rows and the load path read the same fresh answer.
  liveHalf: (file) => liveHalfOf(file),
  // the app's own deck copies: the scan skips their cells, so a copy never makes a Library row (docs/library.md 4)
  isAppCopy: (ti, si) => appCopies.has(`${ti}:${si}`),
  pathKeyed: () => [loudStore, proIgnoreFile],
  liveBrowserFolders,
  liveCapsRefresh: () => liveBrowserRoots({ fresh: true }).catch(() => []),   // Settings just listed Live's Places: the greying follows a Place added in Live (docs/library.md 4)
  // fires after every completed scan with the fresh row list - feeds the auto-analyze of never-seen tracks
  onScanned: (tracks) => maybeAutoAnalyze(tracks),
  // STEM SONGS (docs/stems.md 4): the stem decks' tracks, a song onto a deck, Add to set / Remove from set (the pool), the pool's rows
  stemSpans, loadSongToDeck, prepareSongs, unprepareSongs, songFacts, poolList, plainDeckForLoad,
}) : null;

// Optional mixer module: strips + master, observed only while a mixer client is connected, riding the tick.
const mixer = FEATURES.mixer ? createMixer({
  ableton,
  getDeckContexts: () => deckCtx,
  colorToHex,
  requestTick: () => broadcastTick(),   // a mapped param changing schedules a tick, so knobs update with the transport stopped
  liveUp: () => liveConnected,           // the meter heartbeat stops when Live drops (else ticks keep the LIVE pill falsely green)
  isDeckPlaying: (i) => !!(live.playing && live.playing[i]),   // VU meters only for playing decks
  getTempo: () => live.tempo || 120,                            // snapshot glide durations are in BEATS -> ms via the live tempo at fire time
  // quantized snapshots fire on the same launch boundary as a quantized play
  snapQuantWaitMs: async () => { const b = await beatsToBoundary(); return live.tempo > 0 ? b * 60000 / live.tempo : 0; },
  // A write Live refused, re-read and healed: a STEM LEVEL's own fader lives on the deck, not in the mixer (docs/mixer.md 4b).
  onWriteHealed: (key, raw) => { const m = /^d(\d+)\.s(\d+)\.vol$/.exec(key); if (!m) return; const s = deckCtx[+m[1]] && deckCtx[+m[1]].stems && deckCtx[+m[1]].stems[+m[2]]; if (s) s.volEchoUntil = 0; stemVolFromLive(+m[1], +m[2], raw); },
}) : null;

// Optional MIDI module: DETACHABLE (the free edition strips it), loaded dynamically. The "[midi seam]" marks are its ONLY core references.
let midi = null;
if (FEATURES.midi && fs.existsSync(path.join(__dirname, "server-midi.js"))) {
  try {
    const { createMidi } = await import("./server-midi.js");
    midi = createMidi({
      appDir: __dirname,
      ableton,   // DJWCues latch (djw-device.js) reads device parameters through the same client
      getDecks: () => decks,
      getDeckCtx: () => deckCtx,
      getLive: () => live,
      isLiveConnected: () => liveConnected,
      getClients: () => wsClients,
      broadcast: (obj) => broadcast(obj),
      getSongTime: () => songTimeNow(),   // [midi seam] midi-clock's bar-line anchor + drift PLL read Live's song position through this one getter
      quantGridBeats,
      mixer,
      // transport/cue/loop/tempo actions - function declarations hoist, so these bind fine here
      playDeck, pauseDeck, stopDeck, navDeck, cueDeck, seekDeck, jumpDeck, moveLoop,
      nudgeDeck: (i, delta) => nudgeDeck(i, delta, { echo: true }),   // hardware nudges echo the shift to every window
      setPauseBeat: (i, beat) => setPauseBeat(i, beat, { broadcast: true }),   // MIDI parked moves echo the needle to every window
      cuePress, cueRelease, cueTransport,   // hot-cue hold-to-play + the transport CUE (press/release semantics)
      setLoop, clearLoop, rollDeck, setSlip, slipOn, stemSet, stemPreset, stemPresetOn, setCue, clearCue, setTempo, setQuant, setRecord, unloadDeck,
      keyShiftStep: (i, semis) => pitchStep(i, semis), keySync: (i) => pitchSync(i), keyReset: (i) => pitchShiftTo(i, 0),   // KEY SHIFT (MIDI)
      gridNudge,   // grid-mode glide from a hardware jog on a playing deck with the grid editor open
    });
    midi.init();
  } catch (e) { midi = null; console.error("midi module load failed (MIDI disabled):", e.message); }
}

// ---------- licensing + trial gate + update notice (docs/licensing.md) ----------
// initLicense() classifies SYNCHRONOUSLY (no network at boot); background loops start after listen.
const license = createLicense({ log: (lvl, msg, data) => diag.event(lvl, "license", msg, data) });
license.initLicense();
// STORE CHANNEL (docs/licensing.md 12): the first build that runs here stamps its store; the links come from the site's stores.json.
const storeChannel = resolveChannel(builtChannel(__dirname), () => readJsonSafe(dataPath("store-channel.json"), null), (o) => writeJsonAtomic(dataPath("store-channel.json"), o));
let storesSite = readJsonSafe(dataPath("stores.json"), null);
const storeLinks = () => linksFor(storeChannel, storesSite);
const clientUpdate = () => { const u = updateCheck.getUpdate(); return u ? { ...u, url: storeLinks().update || u.url } : null; };
diag.event("info", "store", "channel " + storeChannel);
const updateCheck = createUpdateCheck({
  currentVersion: VERSION,
  log: (lvl, msg, data) => diag.event(lvl, "update", msg, data),
  onChange: () => broadcast({ t: "update", update: clientUpdate() }),   // a newer public release appeared -> live-update every open tab
  onStores: (s) => {
    if (JSON.stringify(s) === JSON.stringify(storesSite)) return;
    storesSite = s;
    try { writeJsonAtomic(dataPath("stores.json"), s); } catch {}
    broadcast({ t: "links", links: storeLinks() });
    broadcast({ t: "update", update: clientUpdate() });
  },
});
// TRIAL GATE: a 1 s interval only while unlicensed; after 15 min of continuous play it pauses every deck ONCE via pauseDeck
// (never markers / fire / loops). Every start of the gate waits for idle: counting begins once every deck has stopped, so it can never
// pause a set already playing (a crash-restart mid-set, a Deactivate mid-set; the manual's "never mid-set").
let trialTimer = null, trialRunSec = 0;
function startTrialGate() {
  if (trialTimer) return;
  trialRunSec = 0;
  let waitIdle = true;
  trialTimer = setInterval(async () => {
    const anyPlaying = !!(live.playing && live.playing.some(Boolean));
    // "Idle" counts only once Live is connected and every deck has reported (live.playing starts all false before the bridge is up).
    const known = rigReady && liveConnected && !decks.some((d) => d && d.reason === "loading");
    const step = trialStep(trialRunSec, anyPlaying, waitIdle, known);
    trialRunSec = step.runSec; waitIdle = !!step.waitIdle;
    if (step.event === "warning") broadcast({ t: "trial", event: "warning", inSec: 60 });
    else if (step.event === "interrupt") {
      const idx = []; for (let i = 0; i < (live.playing ? live.playing.length : 0); i++) if (live.playing[i]) idx.push(i);
      try { await Promise.allSettled(idx.map((i) => { if (deckCtx[i]) { deckCtx[i].cueHold = null; cueCancelPending(i); cueHoldSync(i); } return pauseDeck(i); })); } catch {}   // plain quantized pause; a held preview must not latch it away
      broadcast({ t: "trial", event: "interrupt", limitSec: 900 });
    }
  }, 1000);
  if (trialTimer.unref) trialTimer.unref();
}
function stopTrialGate() { if (trialTimer) { clearInterval(trialTimer); trialTimer = null; trialRunSec = 0; } }
license.onChange((st) => {
  if (st.status === "trial") startTrialGate(); else stopTrialGate();
  broadcast({ t: "license", state: st });   // push the flip to every tab so Settings + the TRIAL pill update without a reload
});
// Booted unlicensed -> the gate runs from the start (onChange only fires on CHANGES).
if (license.getState().status === "trial") startTrialGate();


// ---------- hot cues (app-owned, persisted; NOT warp markers) ----------
// cues.json: { fingerprint -> { path, name, durBeats, cues: { slot -> beat } } }. PCM fingerprint survives rename/move/retag; path fallback self-heals.
// Stored in BEATS. Never written into the audio file, .asd or .als.
const cuesFile = openStore({ name: "cues.json", debounceMs: 200 });    // THE ONE WRITER (store.js): envelope, schema guard, staleness merge, mirror
const cuesStore = cuesFile.data;                                       // { fingerprint -> rec }, mutated in place; saveCues() persists
function saveCues() { cuesFile.save(); }
// Another computer's cues landed: every deck holding a track refolds.
cuesFile.onReload = () => { for (const c of deckCtx) if (c && c.cueFp) cuesChanged(c.cueFp, true); };
// CLEAN BRIDGE SHUTDOWN: close the socket so the script drops this client's listeners. Timeboxed, never hangs; runs LAST
// (the marker restore needs the bridge).
async function cleanBridgeShutdown() {
  if (!liveConnected) return;
  liveConnected = false;                                   // the socket is about to be null: every timer that still asks Live must stop first
  try { await Promise.race([Promise.resolve(ableton.close && ableton.close()), new Promise((r) => setTimeout(r, 200))]); } catch {}
}
// ONE idempotent graceful shutdown: POSIX SIGTERM, or on Windows the /api/graceful-exit POST (kill is uncatchable there).
// Order: restore markers (bridge OPEN), then close.
let gracefulDone = false;
async function doGracefulShutdown(reason) {
  if (gracefulDone) return; gracefulDone = true;
  diag.finalizeSession(reason);
  try { releaseOwner(); } catch {}
  try { if (library) library.flush(); } catch {}   // library.json and the pending catalog writes (catalogs are not store.js stores)
  try { flushAllStores(); } catch {}   // every pending debounced save; the ONLY flush on the Windows graceful-exit path
  shutdownAnalysis();
  try { midi && midi.shutdown(); } catch {}   // [midi seam] dark out LEDs + close ports
  // Restore moved markers HOME before dropping the bridge; timeboxed, and a trip is recorded in diagnostics.
  // LIVE ALREADY GONE = nothing to write into: skip it, or the whole timebox is spent on writes that cannot land and
  // the record reads as if the app had been too slow (`cleanBridgeShutdown` guards the same way).
  const owed = () => (deckCtx || []).filter((c) => c && c.clip && ((c.markerMoved && c.origClip) || (c.modeMoved && c.modeBase != null) || (c.pitchBase && (c.pitchMoved || c.pitchShift)))).length + ejectOwed.size;   // + a just-ejected clip whose stop has not landed
  try {
    if (!liveConnected) {
      const stuck = owed();
      if (stuck) diag.event("warn", "shutdown", `Live was already disconnected at quit; ${stuck} clip(s) keep the marker, warp mode or transpose the app wrote`, { reason, stuck, liveUp: false });
    } else {
      const t0 = Date.now(), n = owed();
      const restored = await Promise.race([restoreAllMovedMarkers().then(() => true), new Promise((r) => setTimeout(() => r(false), 600))]);
      if (n) console.log(`[quit] ${n} clip(s) put home in ${Date.now() - t0} ms${restored ? "" : " (timebox tripped)"}`);
      if (!restored) diag.event("warn", "shutdown", `clip-restore timebox tripped (600ms); ${owed()} clip(s) may be left with a moved marker, warp mode or transpose in the set`, { reason, stuck: owed(), liveUp: true });
    }
  } catch {}
  try { flushAllStores(); } catch {}   // the restore just cleared what it owed (the solo mutes' record): saved, or the next start reads it stale
  try { await Promise.race([cleanBridgeShutdown(), new Promise((r) => setTimeout(r, 500))]); } catch {}   // Windows dead-port fix: tell Live to stop pushing to our (about-to-die) port
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => { await doGracefulShutdown(sig); process.exit(0); });
process.on("beforeExit", () => { try { flushAllStores(); } catch {} });
process.on("exit", () => { diag.finalizeSession("exit"); try { midi && midi.shutdown(); } catch {} releaseInstance(); });   // on ANY exit: session end, controller LEDs dark, singleton lock dropped (all sync; idempotent)
// Resolve a track's stored cues and heal its metadata; fp miss -> adopt a record under the same path.
function findCues({ fp, filePath, name, durBeats }) {
  if (!fp) return {};
  let rec = cuesStore[fp];
  if (!rec && filePath) {
    for (const [k, r] of Object.entries(cuesStore)) {
      if (r && r.path === filePath) { rec = r; delete cuesStore[k]; cuesStore[fp] = r; saveCues(); break; }
    }
  }
  if (!rec) return {};
  let changed = false;
  if (filePath && rec.path !== filePath) { rec.path = filePath; changed = true; }
  if (name && rec.name !== name) { rec.name = name; changed = true; }
  if (durBeats != null && rec.durBeats !== durBeats) { rec.durBeats = durBeats; changed = true; }
  if (changed) saveCues();
  return rec.cues || {};
}

// The song's MASTER file in the stems' folder: the full mix named after the song, with or without " - Full". Its cues ARE the song's cues (the stems carry none).
const STEM_WORD_RE = /(vocals?|vox|acapella|drums?|percussion|bass|others?|melody|instrumental|music|guitar|piano|keys|synth)/i;
function masterBaseOf(file) {
  return String(file || "").split(/[\\/]/).pop().replace(/\.[^.]+$/, "")
    .replace(/\[[^\]]*\]/g, " ").replace(/\(([^)]*)\)/g, (m, x) => (STEM_WORD_RE.test(x) ? " " : m))
    .replace(/_mvsep_.*$/i, "").replace(/^(\d{8,}-[0-9a-f]{6,}-)+/i, "").replace(/[_\s]+/g, " ").trim();
}
function masterFile(stemFiles, dirFiles) {
  const stems = new Set((stemFiles || []).map(String));
  const names = (stemFiles || []).map(masterBaseOf).filter(Boolean);
  if (!names.length) return null;
  let p = names[0];
  for (const n of names.slice(1)) { let k = 0; while (k < p.length && k < n.length && p[k] === n[k]) k++; p = p.slice(0, k); }
  const song = p.replace(/[\s._-]+$/, "").trim().toLowerCase();
  if (song.length < 3) return null;
  return (dirFiles || []).find((f) => {
    if (stems.has(String(f)) || !/\.(wav|aif|aiff|mp3|flac|m4a)$/i.test(f)) return false;
    return masterBaseOf(f).replace(/\s-\s*full$/i, "").toLowerCase() === song;
  }) || null;
}
// Imported Serato cue slots (1..8) in BEATS, via the current warp map (parser: serato-cues.js).
async function computeSeratoSlots(filePath, warpMarkers, beat0, totalBeats, warping) {
  const raw = await readSeratoMarkers(filePath);
  if (!raw.length) return {};
  const secToBeat = warping === false ? ((s) => s) : makeSecToBeat(warpMarkers, 60 / (live.tempo || 120));   // unwarped: cue seconds ARE deck "beats" (the reported markers are a dormant grid)
  const lo = beat0 || 0, hi = (beat0 || 0) + (totalBeats || 0);
  const slots = {};
  for (const c of raw) {
    const slot = c.index + 1; if (slot < 1 || slot > 8) continue;
    const beat = Math.max(lo, Math.min(hi, secToBeat(c.ms / 1000)));  // clamp into the rendered range so a 0s/end cue stays visible (warp grid may start after the file)
    slots[slot] = { beat, color: c.color, name: c.name || "" };       // name = the label stored in the file (Serato's own / MIK's exported cues)
  }
  return slots;
}
// Merge USER cues (editable) with imported Serato cues (locked) into one slot map { slot -> { beat, src, color?, name } }.
// A user cue wins its slot; a displaced Serato cue moves to the lowest empty slot. A user cue is a bare number or an object.
function cueBeatOf(v) { return (typeof v === "number") ? v : (v && Number.isFinite(v.beat) ? v.beat : NaN); }
function cueNameOf(v) { return (v && typeof v === "object" && typeof v.name === "string") ? v.name : ""; }
function cueColorOf(v) { return (v && typeof v === "object" && typeof v.color === "string") ? v.color : ""; }   // per-cue colour override (right-click menu); absent on bare-number / name-only cues
function cueModeOf(v) { return (v && typeof v === "object" && Number.isInteger(v.mode)) ? v.mode : null; }        // per-cue WARP MODE (cue-mode.js, the section model); null = none
function cueLoopOf(v) { return (v && typeof v === "object" && v.loop > 0) ? v.loop : null; }                       // per-cue LOOP length in BARS (the cue fires and loops); null = plain cue
function cueAutoOf(v) { return !!(v && typeof v === "object" && v.auto === true && v.loop > 0); }                  // LOOP WHEN REACHED: the loop also engages as the playhead plays into the cue
// Rebuild a USER cue value, a bare number when it carries nothing else.
function userCueVal(beat, name, color, mode = null, loop = null, auto = false) { return (name || color || mode != null || loop != null) ? { beat, ...(name ? { name } : {}), ...(color ? { color } : {}), ...(mode != null ? { mode } : {}), ...(loop != null ? { loop } : {}), ...(auto && loop != null ? { auto: true } : {}) } : beat; }
function mergedHotCues(i) {
  const ctx = deckCtx[i]; if (!ctx) return {};
  const rec = ctx.cueFp ? cuesStore[ctx.cueFp] : null;
  const user = (rec && rec.cues) || {}, ser = ctx.seratoSlots || {}, hidden = (rec && rec.hiddenSerato) || [], out = {};
  const serNames = (rec && rec.seratoNames) || {}, serColors = (rec && rec.seratoColors) || {}, serModes = (rec && rec.seratoModes) || {}, serLoops = (rec && rec.seratoLoops) || {}, serAuto = (rec && rec.seratoAutoLoops) || {};   // per-cue mode / loop / auto-loop for Serato cues, keyed by SOURCE index
  for (let s = 1; s <= 8; s++) { const b = cueBeatOf(user[s]); if (Number.isFinite(b)) out[s] = { beat: b, src: "user", name: cueNameOf(user[s]), color: cueColorOf(user[s]) || undefined, mode: cueModeOf(user[s]) ?? undefined, loop: cueLoopOf(user[s]) ?? undefined, auto: cueAutoOf(user[s]) || undefined }; }  // user cues claim their slots
  const displaced = [];
  for (let s = 1; s <= 8; s++) {
    const c = ser[s]; if (!c || hidden.includes(s - 1)) continue;       // skip Serato cues hidden in-app (keyed by source index = slot-1)
    // `color` = the app override; `seratoColor` = the imported raw colour, never auto-applied. name: the rename wins, else the file's label.
    const e = { beat: c.beat, src: "serato", seratoColor: c.color, color: serColors[s - 1] || undefined, sidx: s - 1, name: serNames[s - 1] || c.name || "", mode: Number.isInteger(serModes[s - 1]) ? serModes[s - 1] : undefined, loop: serLoops[s - 1] > 0 ? serLoops[s - 1] : undefined, auto: (serLoops[s - 1] > 0 && serAuto[s - 1] === true) || undefined };
    if (!out[s]) out[s] = e; else displaced.push(e);                    // serato at its own slot if free
  }
  for (const e of displaced) { let s = 1; while (s <= 8 && out[s]) s++; if (s <= 8) out[s] = e; }  // else relocate to the lowest empty slot
  const fills = (rec && rec.fills) || {};                               // app-owned "tint the section from this cue" flag, keyed by DISPLAYED slot
  for (let s = 1; s <= 8; s++) if (out[s]) out[s].fill = !!fills[s];
  return out;
}
// Every deck holding this audio re-folds its pads; `modes` = the section map changed, so the clip follows it now.
function cuesChanged(fp, modes) {
  for (let j = 0; j < deckCtx.length; j++) {
    const c = deckCtx[j]; if (!c || c.cueFp !== fp) continue;
    const merged = mergedHotCues(j);
    if (decks[j]) decks[j].hotCues = merged;
    broadcast({ t: "cues", index: j, cues: merged });
    if (modes) modeRefresh(j);
  }
}
function clearDeckCues(i) { const ctx = deckCtx[i]; if (ctx) { ctx.cueFp = null; ctx.seratoSlots = null; } }  // a non-decoded deck has no cue identity
// Reset to the imported Serato state (Shift-click the Cue pill).
function resetCues(i, key) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cueFp) return;
  if (key && key !== ctx.cueFp) return;
  const rec = cuesStore[ctx.cueFp];
  if (rec) { rec.cues = {}; rec.hiddenSerato = []; rec.fills = {}; rec.seratoColors = {}; rec.seratoModes = {}; rec.seratoLoops = {}; rec.seratoAutoLoops = {}; saveCues(); }   // back to the imported state: drop user cues + un-hide + drop colour/fill overrides
  cuesChanged(ctx.cueFp, true);
}
function setCue(i, slot, beat, key) {
  const ctx = deckCtx[i];
  if (!ctx || !ctx.cueFp || !(slot >= 1 && slot <= 8) || !Number.isFinite(beat)) return;  // no audio identity -> can't persist
  if (key && key !== ctx.cueFp) return;                              // stale click (deck rebound to another clip) -> ignore, don't mis-write
  let rec = cuesStore[ctx.cueFp];
  if (!rec) rec = cuesStore[ctx.cueFp] = { path: ctx.cuePath || "", name: ctx.cueName || "", durBeats: ctx.cueDur ?? null, cues: {} };
  const prevName = cueNameOf(rec.cues[slot]), prevColor = cueColorOf(rec.cues[slot]), prevMode = cueModeOf(rec.cues[slot]), prevLoop = cueLoopOf(rec.cues[slot]), prevAuto = cueAutoOf(rec.cues[slot]);   // keep any name/colour/warp mode/loop if this slot is being repositioned
  rec.cues[slot] = userCueVal(beat, prevName, prevColor, prevMode, prevLoop, prevAuto); saveCues();
  cuesChanged(ctx.cueFp, true);
}
// Rename the cue SHOWN in `slot`; a Serato cue's name is an app override by source index. Empty = remove.
function setCueName(i, slot, name, key) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cueFp || !(slot >= 1 && slot <= 8)) return;
  if (key && key !== ctx.cueFp) return;                                // stale click (deck rebound) -> ignore
  name = (typeof name === "string") ? name.trim().slice(0, 40) : "";   // sane cap
  const entry = mergedHotCues(i)[slot]; if (!entry) return;            // nothing in this slot to name
  let rec = cuesStore[ctx.cueFp];
  if (!rec) rec = cuesStore[ctx.cueFp] = { path: ctx.cuePath || "", name: ctx.cueName || "", durBeats: ctx.cueDur ?? null, cues: {} };
  if (entry.src === "serato") {
    rec.seratoNames = rec.seratoNames || {};
    if (name) rec.seratoNames[entry.sidx] = name; else delete rec.seratoNames[entry.sidx];
  } else {
    const b = cueBeatOf(rec.cues[slot]); if (!Number.isFinite(b)) return;
    rec.cues[slot] = userCueVal(b, name, cueColorOf(rec.cues[slot]), cueModeOf(rec.cues[slot]), cueLoopOf(rec.cues[slot]), cueAutoOf(rec.cues[slot]));  // keep any colour override; bare number again when neither name nor colour remain
  }
  saveCues();
  cuesChanged(ctx.cueFp);
}
// Per-cue COLOUR override (Serato: by source index). Empty/invalid removes it. The file is never touched.
function setCueColor(i, slot, color, key) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cueFp || !(slot >= 1 && slot <= 8)) return;
  if (key && key !== ctx.cueFp) return;                                // stale click (deck rebound) -> ignore
  const hex = /^#[0-9a-fA-F]{6}$/.test(String(color || "")) ? String(color).toLowerCase() : "";   // "" => reset to slot default
  const entry = mergedHotCues(i)[slot]; if (!entry) return;            // nothing shown in this slot to colour
  let rec = cuesStore[ctx.cueFp];
  if (!rec) rec = cuesStore[ctx.cueFp] = { path: ctx.cuePath || "", name: ctx.cueName || "", durBeats: ctx.cueDur ?? null, cues: {} };
  if (entry.src === "serato") {
    rec.seratoColors = rec.seratoColors || {};
    if (hex) rec.seratoColors[entry.sidx] = hex; else delete rec.seratoColors[entry.sidx];
  } else {
    const b = cueBeatOf(rec.cues[slot]); if (!Number.isFinite(b)) return;
    rec.cues[slot] = userCueVal(b, cueNameOf(rec.cues[slot]), hex, cueModeOf(rec.cues[slot]), cueLoopOf(rec.cues[slot]), cueAutoOf(rec.cues[slot]));    // keep any name; collapse to bare number when neither name nor colour remain
  }
  saveCues();
  cuesChanged(ctx.cueFp);
}
// Per-cue WARP MODE; a Serato cue's by SOURCE index (it can relocate, and a mode on the wrong cue is audible).
function setCueMode(i, slot, mode, key) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cueFp || !(slot >= 1 && slot <= 8)) return;
  if (key && key !== ctx.cueFp) return;                                // stale click (deck rebound) -> ignore
  const m = Number.isInteger(mode) && WARP_MODES.some((w) => w.id === mode) ? mode : null;   // null = clear
  const entry = mergedHotCues(i)[slot]; if (!entry) return;
  let rec = cuesStore[ctx.cueFp];
  if (!rec) rec = cuesStore[ctx.cueFp] = { path: ctx.cuePath || "", name: ctx.cueName || "", durBeats: ctx.cueDur ?? null, cues: {} };
  if (entry.src === "serato") {
    rec.seratoModes = rec.seratoModes || {};
    if (m != null) rec.seratoModes[entry.sidx] = m; else delete rec.seratoModes[entry.sidx];
  } else {
    const b = cueBeatOf(rec.cues[slot]); if (!Number.isFinite(b)) return;
    rec.cues[slot] = userCueVal(b, cueNameOf(rec.cues[slot]), cueColorOf(rec.cues[slot]), m, cueLoopOf(rec.cues[slot]), cueAutoOf(rec.cues[slot]));
  }
  saveCues();
  cuesChanged(ctx.cueFp, true);
}
const CUE_LOOP_BARS = [0.25, 0.5, 1, 2, 4, 8, 16, 32];   // the loop-pad vocabulary, shared so a cue loop is a loop the pads can also make
// Per-cue LOOP in bars: the cue relocates AND loops. null/0 clears.
function setCueLoop(i, slot, bars, key) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cueFp || !(slot >= 1 && slot <= 8)) return;
  if (key && key !== ctx.cueFp) return;
  const b2 = CUE_LOOP_BARS.includes(bars) ? bars : null;
  const entry = mergedHotCues(i)[slot]; if (!entry) return;
  let rec = cuesStore[ctx.cueFp];
  if (!rec) rec = cuesStore[ctx.cueFp] = { path: ctx.cuePath || "", name: ctx.cueName || "", durBeats: ctx.cueDur ?? null, cues: {} };
  if (entry.src === "serato") {
    rec.seratoLoops = rec.seratoLoops || {};
    if (b2 != null) rec.seratoLoops[entry.sidx] = b2; else { delete rec.seratoLoops[entry.sidx]; if (rec.seratoAutoLoops) delete rec.seratoAutoLoops[entry.sidx]; }
  } else {
    const b = cueBeatOf(rec.cues[slot]); if (!Number.isFinite(b)) return;
    rec.cues[slot] = userCueVal(b, cueNameOf(rec.cues[slot]), cueColorOf(rec.cues[slot]), cueModeOf(rec.cues[slot]), b2, cueAutoOf(rec.cues[slot]));
  }
  saveCues();
  cuesChanged(ctx.cueFp, false);
}
// LOOP WHEN REACHED: the loop engages as the head plays into the cue (cueAutoLoopWatch). Needs a length.
function setCueAutoLoop(i, slot, on, key) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cueFp || !(slot >= 1 && slot <= 8)) return;
  if (key && key !== ctx.cueFp) return;
  const entry = mergedHotCues(i)[slot], rec = cuesStore[ctx.cueFp];
  if (!entry || !entry.loop || !rec) return;
  if (entry.src === "serato") {
    rec.seratoAutoLoops = rec.seratoAutoLoops || {};
    if (on) rec.seratoAutoLoops[entry.sidx] = true; else delete rec.seratoAutoLoops[entry.sidx];
  } else {
    const v = rec.cues[slot];
    rec.cues[slot] = userCueVal(cueBeatOf(v), cueNameOf(v), cueColorOf(v), cueModeOf(v), cueLoopOf(v), !!on);
  }
  saveCues();
  cuesChanged(ctx.cueFp, false);
}
function clearCue(i, slot, key) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cueFp) return;
  if (key && key !== ctx.cueFp) return;                              // stale click (deck rebound) -> ignore
  const entry = mergedHotCues(i)[slot]; if (!entry) return;          // what's actually shown in this slot (serato may be relocated)
  let rec = cuesStore[ctx.cueFp];
  if (entry.src === "serato") {                                      // HIDE an imported cue in-app (by source index) — never touches the file
    if (!rec) rec = cuesStore[ctx.cueFp] = { path: ctx.cuePath || "", name: ctx.cueName || "", durBeats: ctx.cueDur ?? null, cues: {} };
    rec.hiddenSerato = rec.hiddenSerato || [];
    if (!rec.hiddenSerato.includes(entry.sidx)) rec.hiddenSerato.push(entry.sidx);
  } else {                                                           // delete a USER cue (a user cue is never relocated, so slot == its key)
    if (!rec || !rec.cues || !(slot in rec.cues)) return;
    delete rec.cues[slot];
  }
  if (rec && rec.fills) delete rec.fills[slot];                       // the section tint started at this cue -> it goes away with the cue
  saveCues();
  cuesChanged(ctx.cueFp, true);
}
// Cue-section BACKGROUND TINT from this cue to the next (or clip end). App-owned.
function setCueFill(i, slot, on, key) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cueFp || !(slot >= 1 && slot <= 8)) return;
  if (key && key !== ctx.cueFp) return;                              // stale click (deck rebound) -> ignore
  let rec = cuesStore[ctx.cueFp];
  if (!rec) rec = cuesStore[ctx.cueFp] = { path: ctx.cuePath || "", name: ctx.cueName || "", durBeats: ctx.cueDur ?? null, cues: {} };
  rec.fills = rec.fills || {};
  if (on) rec.fills[slot] = true; else delete rec.fills[slot];
  saveCues();
  cuesChanged(ctx.cueFp);
}

// The clip a deck displays, STICKY like a real deck: 1. a clip PLAYING on the track; 2. the LOADED clip, parked;
// 3. the clip selected in Live (cue an empty deck from Live); 4. nothing. Returns { clip, slotIdx }.
// A no-fire LOAD CLAIMS the deck for its slot: Live re-reports the outgoing slot for a moment and would win rule 1.
const LOAD_CLAIM_MS = 3000;                        // covers Live's quantized stop settling (a bar at slow tempo)
const loadClaimed = (ctx) => ctx.loadClaimSlot >= 0 && Date.now() - ctx.loadClaimAt < LOAD_CLAIM_MS;
async function pickClip(ctx) {
  if (ctx.unloaded) return { clip: null, slotIdx: -1 };   // deck explicitly UNLOADED -> stay empty until the next real load
  const track = ctx.track, slots = ctx.slots;
  const playingIdx = ctx.playingSlotIdx;            // kept current by the playing_slot_index listener + addDeck
  const stalePlaying = loadClaimed(ctx) && playingIdx !== ctx.loadClaimSlot;   // a "playing" slot that isn't the one we loaded is Live still reporting the outgoing clip
  if (!stalePlaying && playingIdx != null && playingIdx >= 0 && slots[playingIdx]) {
    const [has, clip] = await Promise.all([          // has_clip + clip in one round-trip (was two serial gets)
      slots[playingIdx].get("has_clip"),
      slots[playingIdx].get("clip").catch(() => null),
    ]);
    if (has && clip) return { clip, slotIdx: playingIdx };
  }
  const ls = ctx.loadedSlotIdx;                                          // STICKY: the loaded track stays on the deck
  if (ls != null && ls >= 0 && slots[ls] && await slots[ls].get("has_clip"))
    return { clip: await slots[ls].get("clip"), slotIdx: ls };
  if (selectedTrackId != null && track.raw?.id === selectedTrackId && selectedSceneIdx >= 0) {  // empty deck -> preview
    const sel = slots[selectedSceneIdx];
    if (sel && await sel.get("has_clip"))
      return { clip: await sel.get("clip"), slotIdx: selectedSceneIdx };
  }
  return { clip: null, slotIdx: -1 };
}

// GLOBAL analysisKey inputs, bundled so the three callers can never drift. No mtime (cloud sync re-stamps; identity = path + size).
function analysisKeyFor({ filePath, size, warpMarkers, beat0, totalBeats, warping }) {
  // `warping` re-keys only unwarped clips ("|uw").
  return analysisKey({ filePath, size, warpMarkers, beat0, totalBeats, binsPerBeat: BINS_PER_BEAT, bands: [BAND_LO_HZ, BAND_MID_HZ, BAND_HI_HZ, NORM_PCT], tempo: live.tempo, warping });
}

// The user-facing fix for an OS-blocked read, by platform (status bar, deck hint, diagnostics).
function noAudioPermissionHint(filePath) {
  const home = os.homedir();
  const rel = filePath && home && filePath.startsWith(home + path.sep) ? filePath.slice(home.length + 1).split(path.sep)[0] : null;
  const folder = rel && /^(Desktop|Documents|Downloads)$/i.test(rel) ? rel + " folder" : (filePath && /^\/Volumes\//.test(filePath) ? "external volume" : "folder");
  if (process.platform === "darwin") return `macOS is blocking the app from reading this file. Allow DJ Waveforms under System Settings > Privacy & Security > Files and Folders (${folder}), then quit and reopen the app and load the track again.`;
  if (process.platform === "win32") return "Windows is blocking the app from reading this file (folder permissions, or a cloud-sync folder that has not downloaded it). Make the file available offline or move it, then load the track again.";
  return "The OS is blocking the app from reading this file (folder permissions). Fix the permission, then load the track again.";
}

async function buildDeck(index, name, fallbackColor, clip) {
  // cueFp/seratoSlots are NOT cleared here: a setcue during a warp rebuild must keep its identity.
  if (!clip) { clearDeckCues(index); return { index, name, color: fallbackColor, empty: true, reason: "no active clip" }; }
  const _b0 = TIMING ? tnow() : 0;
  // First round: colour + name + audio in one parallel batch.
  const [colorRaw, rawName, isAudio] = await Promise.all([
    clip.get("color").catch(() => null),
    clip.get("name").catch(() => ""),
    clip.get("is_audio_clip"),
  ]);
  const _bBatch1 = TIMING ? tnow() : 0;
  const color = colorRaw != null ? colorToHex(colorRaw) : fallbackColor;
  let dispName = (rawName || "").trim();
  if (!isAudio) { clearDeckCues(index); return { index, name: dispName || name, color, empty: true, reason: "midi" }; }
  if (dispName === NO_STEM_NAME && !(deckCtx[index] && deckCtx[index].stems)) { clearDeckCues(index); return { index, name, color: fallbackColor, empty: true, reason: "no active clip" }; }   // a stem deck's silent fill left on a track that is a plain deck again: nothing to play, the sweep takes it

  // The rest of the clip geometry in ONE parallel batch; sibling-dependent defaults resolve after the fetch.
  const src = clip.leader || clip;                                             // a stem deck's geometry is its LEADER's
  const [filePath, lengthBeats, startMarkerR, loopStartR, loopEndR, endMarkerR, sigNumR, sigDenR, loopingR, warpRaw, launchModeR, warpingR, launchQuantR, legatoR, sampleLenR, sampleRateR, warpModeR, pitchCoarseR, pitchFineR] = await Promise.all([
    src.get("file_path"),
    src.get("length"),
    src.get("start_marker").catch(() => null),
    src.get("loop_start").catch(() => null),
    src.get("loop_end").catch(() => null),
    src.get("end_marker").catch(() => null),
    src.get("signature_numerator").catch(() => 4),
    src.get("signature_denominator").catch(() => 4),
    src.get("looping").catch(() => true),
    src.get("warp_markers").catch(() => []),
    src.get("launch_mode").catch(() => 0),
    src.get("warping").catch(() => null),
    src.get("launch_quantization").catch(() => 0),                            // LAUNCH CONFIG: a failed read reads as "already safe" (an older Live degrades to no writes)
    src.get("legato").catch(() => false),
    src.get("sample_length").catch(() => null),                                // AUDIO END: the file's own length, the only honest right edge (end_marker goes stale)
    src.get("sample_rate").catch(() => null),
    src.get("warp_mode").catch(() => null),                                   // WARP MODE PER CUE: the clip's own mode = the base a mode-less section returns to
    src.get("pitch_coarse").catch(() => null),                                // KEY SHIFT: the clip's own pitch = the base
    src.get("pitch_fine").catch(() => null),
  ]);
  const sampleSecs = (sampleLenR > 0 && sampleRateR > 0) ? sampleLenR / sampleRateR : null;   // null on an older Live that doesn't expose them -> renderGeometry falls back to end_marker
  const stemSnap = clip.members ? await clip.snapshot() : null;               // STEM DECK: every stem's own launch config, markers and base values, read once in one burst
  if (stemSnap && stemSnap.some((x) => x.warping !== warpingR)) throw Object.assign(new Error("stems of mixed warp"), { deckReason: "the stems must be all warped or all unwarped" });   // never bound: a looping-on write would warp the unwarped stems at once
  if (stemSnap && !clip.home) clip.home = { warp_mode: stemSnap.map((x) => x.warp_mode), pitch_coarse: stemSnap.map((x) => x.pitch_coarse), pitch_fine: stemSnap.map((x) => x.pitch_fine) };
  const warping = warpingR;   // DIAG: the seek primitives assume a WARPED clip
  const _bBatch2 = TIMING ? tnow() : 0;
  if (!dispName && filePath) dispName = path.basename(filePath).replace(/\.[^.]+$/, "");
  if (!dispName) dispName = name;
  const clipDispName = dispName;   // the clip-name/filename FALLBACK; tags win (foldTrackName)
  const _ctxBd = deckCtx[index], _relocating = !!(_ctxBd && _ctxBd.markerMoved && _ctxBd.origClip);   // a rebuild during a launchAt relocate must read HOME, not the moved marker / forced launch mode
  const startMarker = (_relocating && _ctxBd.origClip.startMarker != null) ? _ctxBd.origClip.startMarker : (startMarkerR != null ? startMarkerR : 0);
  const loopStart = loopStartR != null ? loopStartR : 0;
  const loopEnd = loopEndR != null ? loopEndR : ((loopStart || 0) + (lengthBeats || 1));
  const endMarker = endMarkerR != null ? endMarkerR : loopEnd;
  const sigNum = sigNumR, sigDen = sigDenR, looping = loopingR;
  const warpMarkers = warpRaw || [];
  if (deckCtx[index]) deckCtx[index].warping = warping;   // DIAG/guard: remember whether Live has this clip warped
  if (deckCtx[index]) await normalizeLaunch(deckCtx[index], clip, { launch_mode: launchModeR, launch_quantization: launchQuantR, legato: legatoR }, stemSnap);   // launch like a DJ deck (once per bind, normalizeLaunch)
  if (deckCtx[index] && !_relocating && !deckCtx[index].carried) deckCtx[index].origClip = { startMarker, loopStart, loopEnd, looping, launchMode: launchModeR, warping, ...(stemSnap ? { members: stemSnap.map((x) => ({ startMarker: x.start_marker, loopStart: x.loop_start, loopEnd: x.loop_end, looping: x.looping, launchMode: x.launch_mode, warping: x.warping })) } : {}) };   // snapshot HOME ONCE per bind (never mid-relocate). `warping` gates restoreClip: an unwarped orig never gets the looping restore

  // Render geometry via the shared renderGeometry (same as clipAnalysisGeometry). dj = the active pad loop.
  const { overlay, startBeat, beat0, totalBeats } = renderGeometry({
    startMarker, loopStart, loopEnd, endMarker, lengthBeats, sigNum,
    looping, dj: deckCtx[index] && deckCtx[index].djLoop,
    warpMarkers, warping, spbFallback: 60 / (live.tempo || 120), sampleSecs,
  });
  // Key-tag and Serato-cue reads start together, overlapping each other and the decode; each caches by path.
  const keyP = readKey(filePath).catch(() => null);
  const seratoP = computeSeratoSlots(filePath, warpMarkers, beat0, totalBeats, warping).catch(() => ({}));
  // metadata that works even if the audio can't be read
  // warp-marker beat positions (drawn in grid mode)
  // dedupe near-coincident markers (Live often leaves a stray marker a few ms past a loop point -> double line)
  const rawBeats = (warpMarkers || []).map((m) => m.beat_time).filter((b) => Number.isFinite(b)).sort((a, b) => a - b);
  const warpBeats = rawBeats.filter((b, k) => k === 0 || b - rawBeats[k - 1] > 0.05);
  // ORIGINAL tempo = beats / seconds across the warp markers (sample_time in seconds); null if unwarpable.
  let origBpm = null;
  if (warpMarkers && warpMarkers.length >= 2) {
    const wm = warpMarkers.map((m) => ({ b: m.beat_time, s: m.sample_time })).sort((a, z) => a.b - z.b);
    const db = wm[wm.length - 1].b - wm[0].b, ds = wm[wm.length - 1].s - wm[0].s;
    if (db > 0 && ds > 0) origBpm = 60 * db / ds;
  }
  // Cache key + lookup start before the key-tag await (the ~20-80 ms tag parse would delay it). Never rejects.
  let cacheKeyP = Promise.resolve(null);
  if (ANALYSIS_CACHE && filePath && totalBeats <= 100000) {
    // totalBeats > 100k = a wrecked range: render it, never cache it (one wrote ~335 MB per drop).
    cacheKeyP = fs.promises.stat(filePath)
      .then((st) => analysisKeyFor({ filePath, size: st.size, warpMarkers, beat0, totalBeats, warping }))
      .catch(() => null);
  } else if (ANALYSIS_CACHE && filePath) {
    console.error(`  [deck ${index}] "${name}": clip range spans ${Math.round(totalBeats)} beats - likely a damaged start/end marker range; analysis will not be cached`);
  }
  const hitP = cacheKeyP.then((k) => (k ? getAnalysis(k) : null));
  const keyInfo = await keyP;                // Camelot key from the file's tag, or null
  dispName = foldTrackName(filePath, keyInfo, clipDispName);   // "Artist - Title" from tags + Library edits; the clip name only when no layer has one
  const _bKey = TIMING ? tnow() : 0;
  const meta = { index, name: dispName, color, file: filePath || null, warpMode: Number.isInteger(warpModeR) ? warpModeR : null, lengthBeats: totalBeats, beat0, startBeat, sigNum, sigDen,
                 looping: overlay ? false : looping, loop: overlay,
                 binsPerBeat: BINS_PER_BEAT, warpBeats, origBpm, cue: !!(deckCtx[index] && deckCtx[index].solo),
                 warping,   // false = UNWARPED: seconds-true times, no fake grid/BPM, beat pads off
                 pitchCoarse: Number.isFinite(pitchCoarseR) ? pitchCoarseR : null, pitchFine: Number.isFinite(pitchFineR) ? pitchFineR : null,
                 ...(deckCtx[index] && deckCtx[index].pitchBase && deckCtx[index].clip === clip ? { shiftCents: deckCtx[index].pitchShift || 0, baseCents: pairCents(deckCtx[index].pitchBase) } : {}),   // KEY SHIFT: a rebuild of the same clip keeps its shift
                 ...(keyInfo || {}) };

  // inputs kept so the colour customizer can recompute the bands without re-querying Live.
  if (deckCtx[index]) deckCtx[index].recompute = { filePath, warpMarkers, beat0, totalBeats, warping };
  if (clip.members) return buildStemTail(index, clip, { meta, filePath, warpMarkers, beat0, totalBeats, warping, clipName: clipDispName });   // STEM DECK: every stem analysed on the leader's range, one song identity

  // ANALYSIS CACHE hit (file mtime+size, warp grid, range, crossovers) skips the decode. Disposable.
  let pab, fp;
  const cacheKey = await cacheKeyP;
  const hit = await hitP;
  if (hit) {
    pab = { peaksMin: hit.peaksMin, peaksMax: hit.peaksMax, bandLow: hit.bandLow, bandMid: hit.bandMid, bandHigh: hit.bandHigh };
    fp = hit.fp;
    diag.recordAnalysis({ file: filePath, source: "deck", cached: true });   // disk-cache hit -> waveform ~instant (the fast path we want every load to take)
  } else {
    // Decode + analyse in the worker. Blocked read (OS privacy / ACL) or undecodable: the deck still runs, without a waveform.
    let res;
    try {
      if (!filePath) throw Object.assign(new Error("clip has no file path"), { code: "NOPATH" });
      res = await runAnalysis({ filePath, warpMarkers, beat0, totalBeats, opts: { ...analysisOpts(), warping } });   // worker thread; sync fallback if the worker is down
    } catch (e) {
      const blocked = e.code === "EPERM" || e.code === "EACCES";
      const reason = blocked ? "audio blocked (OS file permission)"
                   : e.code === "ENOENT" ? "file not found"
                   : e.code === "NOPATH" ? "no file path"
                   : e.code === "RANGE" ? "clip range too long to draw"
                   : "decode failed";
      console.error(`  [deck ${index}] "${name}" -> ${filePath ? path.basename(filePath) : "?"}: ${reason} (${e.code || e.message})`);
      // The WHY travels as `hint` (status bar, deck name, diagnostics). macOS privacy on Desktop/Documents/Downloads needs a relaunch after granting.
      const hint = blocked ? noAudioPermissionHint(filePath) : null;
      diag.event("warn", "analysis", `${filePath ? path.basename(filePath) : "?"}: ${reason} (${e.code || e.message})${hint ? " - " + hint : ""}`, { deck: index, code: e.code || null });
      clearDeckCues(index);
      return { ...meta, noAudio: true, reason, hint, filePath: filePath || null };
    }
    pab = res.pab;
    if (res.alignShift) console.log(`  [deck ${index}] MP3 aligned to Live: shifted ${res.alignShift} samples (${(res.alignShift / res.sr * 1000).toFixed(1)}ms) [Xing frame + gapless trim]`);
    if (res.decode && /^(aac|alac|mp4a)/.test(res.decode)) console.log(`  [deck ${index}] M4A decoded via ${res.decode}${/coreaudio|mediafoundation/.test(res.decode) ? " (the OS codec Live itself uses - PCM identical to Live's)" : " (in-process fallback)"}`);
    if (res.note) console.log(`  [deck ${index}] decode note: ${res.note}`);
    fp = res.fp;
    diag.recordAnalysis({ file: filePath, source: "deck", cached: false, worker: res.workerMs != null, workerMs: res.workerMs, ...(res.t || {}) });   // per-stage timing (read=I/O, decode, compute=biquads)
    if (cacheKey) setAnalysis(cacheKey, { ...pab, fp }).catch(() => {});   // persist for next time (fire-and-forget)
    // A cache MISS just became an entry: tell clients so the Library dot flips live (every load path).
    if (cacheKey && filePath) { const am = JSON.stringify({ t: "analyzed", file: filePath }); for (const ws of wsClients) { try { ws.send(am); } catch {} } pushLibStatus(filePath, { cached: true }); }   // ...and a disk row's readiness fold learns it the same moment
  }
  const _bCache = TIMING ? tnow() : 0;
  // hot-cue identity: the decoded-audio fingerprint (survives rename/move/tag-edit). See findCues.
  if (deckCtx[index]) { deckCtx[index].cueFp = fp; deckCtx[index].cuePath = filePath; deckCtx[index].cueName = dispName; deckCtx[index].cueDur = totalBeats; deckCtx[index].clipName = clipDispName; }   // clipName = the fallback refreshDeckName re-folds against when every name layer is cleared
  noteFp(filePath, fp);                       // deck loads feed the duplicate index too (organic coverage)
  findCues({ fp, filePath, name: dispName, durBeats: totalBeats });   // adopt/heal this track's USER-cue record under the fingerprint
  const seratoSlots = await seratoP;         // imported Serato cues (read-only), placed on the warp grid
  if (deckCtx[index]) deckCtx[index].seratoSlots = seratoSlots;
  const hotCues = mergedHotCues(index);                               // user cues + Serato cues (locked) -> one slot map
  console.log(`  [deck ${index}] "${dispName}" -> ${path.basename(filePath)} (${totalBeats.toFixed(1)}b, ${warpMarkers.length} wm, ${Object.keys(seratoSlots).length} serato cue)${hit ? " [cached]" : ""}`);
  if (TIMING) {
    const _bEnd = tnow();
    console.log(`[timing] buildDeck ${index}: batch1=${(_bBatch1-_b0).toFixed(0)} batch2=${(_bBatch2-_bBatch1).toFixed(0)} key=${(_bKey-_bBatch2).toFixed(0)} cache/decode=${(_bCache-_bKey).toFixed(0)} serato=${(_bEnd-_bCache).toFixed(0)} TOTAL=${(_bEnd-_b0).toFixed(0)}ms${hit?" [cached]":""}`);
  }
  diag.count("decksBuilt");                                            // build churn is itself a signal (a reconnect rebuilds every deck)
  // AUTO GAIN: gainFile = the file the correction belongs to; a bind to another file clears it.
  const _ctx = deckCtx[index];
  let _gainDb = null;
  if (_ctx) {
    if (_ctx.gainFile === filePath && _ctx.gainDb != null) _gainDb = _ctx.gainDb;
    else if (_ctx.gainFile && _ctx.gainFile !== filePath) { _ctx.gainDb = null; _ctx.gainFile = null; }
    if (_ctx.gainWant && _ctx.gainWant !== filePath) _ctx.gainWant = null;   // the deck moved to another file -> the old load's want is dead
  }
  return { ...meta, ...pab, hotCues, cueKey: fp, grid: gridStatusFor(fp, warpMarkers), gainDb: _gainDb };   // cueKey = track identity echoed on setcue/clearcue; grid = stored-grid chip; gainDb = auto-gain on this copy
}


// Re-run the band analysis for every bound deck with the CURRENT crossovers (colour customizer). Serialized.
let bandChain = Promise.resolve();
function recomputeAllBands() {
  bandChain = bandChain.catch(() => {}).then(async () => {
    for (let i = 0; i < deckCtx.length; i++) {
      const ctx = deckCtx[i];
      const rc = ctx && ctx.recompute;
      if (!rc || !decks[i] || decks[i].empty || decks[i].noAudio) continue;
      if (ctx.stems) {                                             // STEM DECK: every stem re-analyses on the new crossovers (the decode LRU keeps it cheap)
        try { await rebuildDeck(i); } catch (e) { console.error(`band recompute deck ${i}: ${e.message}`); }
        continue;
      }
      try {
        const bnd = ctx.boundId, gen = ctx.warpGen;                // SUPERSEDE: drop the result if the deck was rebound, torn down or re-warped meanwhile
        const res = await runAnalysis({ filePath: rc.filePath, warpMarkers: rc.warpMarkers, beat0: rc.beat0, totalBeats: rc.totalBeats, opts: { ...analysisOpts(), warping: rc.warping } });   // worker re-uses its resident PCM (no re-read/re-decode)
        if (deckCtx[i] !== ctx || ctx.boundId !== bnd || ctx.warpGen !== gen || !decks[i] || decks[i].empty || decks[i].noAudio) continue;   // warpGen: a warp rebuild changes geometry without changing boundId
        decks[i] = { ...decks[i], ...res.pab };
        broadcastDeck(i, true);
      } catch (e) { console.error(`band recompute deck ${i}: ${e.message}`); }
    }
  });
  return bandChain;
}

// "advancing" = transport running AND the shown clip is the one playing on its track
function recomputePlaying(i) {
  const ctx = deckCtx[i];
  if (!ctx) return;                                          // deck torn down between a transport toggle and this call
  const was = live.playing[i];
  live.playing[i] = !!live.isPlaying && ctx.boundSlotIdx >= 0 && ctx.boundSlotIdx === ctx.playingSlotIdx;
  if (was !== live.playing[i]) diag.event("info", "deck", `deck ${i + 1} playing ${!!was} -> ${live.playing[i]} (transport ${!!live.isPlaying}, bound slot ${ctx.boundSlotIdx}, playing slot ${ctx.playingSlotIdx})`);
  // the deferred Live half: a few seconds after the LAST deck stops (a pause between tracks must not start it)
  if (!was && live.playing[i]) { clearTimeout(deferredLiveT); ctx.rollAt = Date.now(); if ((ctx.cueRelaunchAt || 0) > Date.now()) ctx.cueRelaunchAt = Date.now(); }   // a launch from parked has LANDED: nothing is queued past now (the settle still applies)   // KEY SHIFT: sync's reference is the deck that started most recently
  else if (was && !live.playing[i] && !live.playing.some(Boolean) && liveHalfDeferred.size) armDeferredLiveHalf();
  if (was && !live.playing[i]) {                            // JUST STOPPED (the quantized stop reached the grid) -> park the UI
    modeClearTimer(ctx);                                     // WARP MODE PER CUE: a stop cancels any aimed write
    const mode = ctx.stopMode; ctx.stopMode = null;          // "pause" = freeze where it stopped; else = return to start marker
    clearTimeout(ctx.stopWatch); ctx.cueRelaunchAt = 0; ctx.cueScrubUntil = 0; ctx.cueStopPre = 0; ctx.stopStale = false; ctx.cueOffGrid = false;   // the stop landed: watchdog, relaunch window and pre-queued-stop record are spent
    // PAUSE: snap the landing to the launch-quant grid (lastPosBeat trails the bar by one notification interval). Quant Off = as-is.
    let atBeat = ctx.lastPosBeat ?? 0;
    if (mode === "pause" || mode === "cue") {
      // mode "cue": park back AT THE CUE, never where the stop landed.
      if (mode === "cue" && ctx.cueReturnBeat != null) atBeat = ctx.cueReturnBeat;
      else {
        const g = quantGridBeats((decks[i] && decks[i].sigNum) || live.sig || 4);
        if (g > 0 && ctx.warping !== false) atBeat = Math.round(atBeat / g) * g;   // unwarped: freeze exactly where the stop landed (no grid)
      }
      ctx.pausedBeat = atBeat; if (decks[i]) decks[i].pausedBeat = atBeat;
      armMarker(i, atBeat);                                  // pre-stage the resume marker so Play is a bare fire()
      modeEvalAt(i, atBeat);                                 // WARP MODE PER CUE: the landing section's mode, silent
      if (mode === "cue" && ctx.cuePauseLoop && ctx.cuePauseLoop.beat === atBeat && !ctx.cueHold) cueLoopArm(i, atBeat, ctx.cuePauseLoop.bars, false);   // a pad TAP while a Pause landed: its cue's loop, as on a parked deck
    }
    ctx.cueReturnBeat = null; ctx.cuePauseLoop = null;
    broadcastStopped(i, mode === "cue" ? "pause" : mode, (mode === "pause" || mode === "cue") ? atBeat : deckStartBeat(i));   // the client parks a "cue" landing exactly like a pause (freeze at atBeat)
    if (mode !== "pause" && mode !== "cue" && ctx.markerMoved && !ctx.unloaded) { markMoved(ctx, false); ctx.pendingRestore = restoreClip(ctx.clip, ctx.origClip).finally(() => { ctx.pendingRestore = null; }); }   // returned to start -> the moved cue goes home; a re-play awaits the exposed promise
    if (mode !== "pause" && mode !== "cue" && !ctx.unloaded) modeEvalAt(i, deckStartBeat(i));   // WARP MODE PER CUE: a stop parks at the start marker -> its section (the base unless a mode cue sits there). An EJECT writes nothing: the clip is leaving and may still be sounding (8f)
    if (ctx.unloaded) scheduleSweep();                       // an ejected deck's stop landed -> its copy is spent -> sweep (a plain stop keeps the clip loaded)
  }
  if (live.playing[i]) {
    ctx.cueFirePending = false;                              // the launch landed - an early pad release from here on is a plain return, not a queued-fire park
    if (ctx.cueParkOnLand != null) {                         // the pad was released BEFORE this launch landed -> issue the deferred return now
      const back = ctx.cueParkOnLand; ctx.cueParkOnLand = null;
      if (!ctx.cueHold) cueReturnNow(i, back, false, !!ctx.cueParkInstant);   // unless a new press re-entered the preview in the meantime
    }
    if (ctx.pausedBeat != null) {                            // it's actually rolling -> drop any stale pause point
      ctx.pausedBeat = null; if (decks[i]) decks[i].pausedBeat = null;
    }
  }
}

// (re)bind a deck to its chosen clip: rebuild peaks + wire listeners. No-op when the clip hasn't changed.
// A LOAD OUTLIVES A RESTART: Live has no "loaded", only the app's sticky loadedSlotIdx, which a restart forgot (the deck came up
// empty and the sweep then took its copy). Each Live track's loaded cell is kept in prefs.deckLoads and taken back on a fresh build
// only while that cell still holds the same file.
function rememberLoad(ctx, clip) {
  const map = appPrefs.deckLoads || (appPrefs.deckLoads = {}), key = ctx.trackName;
  if (!key) return;
  const row = clip && !ctx.unloaded && ctx.loadedSlotIdx >= 0 && ctx.boundSlotIdx === ctx.loadedSlotIdx ? ctx.loadedSlotIdx : -1;
  if (row < 0) { if (map[key]) { delete map[key]; persistPrefs(); } return; }
  (clip.leader || clip).get("file_path").then((file) => {
    const label = ctx.stems && ctx.songLabel ? ctx.songLabel : null, cur = map[key];   // a stem song's Library name rides along (songLabelOf checks its files)
    if (!file || ctx.boundSlotIdx !== row || (cur && cur.row === row && cur.file === file && JSON.stringify(cur.label || null) === JSON.stringify(label))) return;
    map[key] = label ? { row, file, label } : { row, file }; persistPrefs();
  }).catch(() => {});
}
async function recallLoad(ctx) {
  const rec = appPrefs.deckLoads && appPrefs.deckLoads[ctx.trackName], slot = rec && ctx.slots && ctx.slots[rec.row];
  if (!slot) return;
  try {
    if (!(await slot.get("has_clip"))) return;
    const c = await slot.get("clip");
    if (c && (await (c.leader || c).get("file_path")) === rec.file) ctx.loadedSlotIdx = rec.row;
  } catch {}
}
// Every position event of the clip that sounds on deck i.
function deckPos(i, ctx, pos) {
  const prevPos = live.beat[i];
  live.beat[i] = pos; live.beatTs[i] = tnow();
  if (Math.abs(pos) > 1e-6) ctx.lastPosBeat = pos;     // last REAL playhead. A stopped clip reports EXACTLY 0; intros before 1.1.1 play at NEGATIVE beats, so no `pos > 0` gate
  if (ctx.glide) glideWatch(i, pos);         // grid glide: normalize once the playhead clears the ramp
  slideWatch(i, pos);                        // LOOP SLIDE in flight: must run BEFORE the watchdog (it hands it the new loop)
  slipWatch(i, pos);                         // SLIP LOOP: the virtual head runs on; an exit in flight watches for its landing
  if (ctx.brWatch) ctx.brWatch.notePos(pos, live.beatTs[i], live.tempo);   // BEAT REPEAT: a relocate re-reads the song offset (chance mode only)
  loopEscapeCheck(i, pos);                   // an active DJ loop the audio has LEFT -> pull it back (LOOP ESCAPE WATCHDOG)
  cueLoopWatch(i, pos);                      // CUE LOOP on a playing deck: engage once the relocate has landed
  cueAutoLoopWatch(i, pos);                  // LOOP WHEN REACHED: the playhead played into a flagged cue loop
  modeTrack(i, pos);                         // WARP MODE PER CUE: catch-up + aim the next mode cue (the section model)
  broadcastTick();
}
async function bindDeck(i) {
  const ctx = deckCtx[i];
  const _t0 = TIMING ? tnow() : 0;
  const { clip, slotIdx } = await pickClip(ctx);
  const _tPick = TIMING ? tnow() : 0;
  const newId = clip?.raw?.id ?? null;
  if (!ctx.carry && newId != null && ejectOwed.size) {             // the same clip LOADED AGAIN while its eject stop is still in the air: take the record back instead of restoring it (8f)
    const rec = ejectOwed.get(newId);
    if (rec && !rec.taken) { ejectOwed.delete(newId); clearTimeout(rec.timer); rec.timer = null; ctx.carry = rec; }
  }
  if (ctx.carry) {                                                 // a rebuild on the same clip: the app's state rides through (no restore writes under the head); another clip: the old one goes home
    const carry = ctx.carry; ctx.carry = null;
    if (clip && newId != null && newId === carry.clipId) { Object.assign(ctx, carry.fields); ctx.launchOrig = carry.launchOrig; ctx.launchNorm = true; ctx.carried = true; carry.taken = true; }
    else restoreCarried(carry).catch(() => {});
  }
  ctx.boundSlotIdx = slotIdx;
  recomputePlaying(i);
  if (ctx.stems) stemGapNote(i, ctx, !!clip);                     // STEM DECK: a row with a gap binds nothing; say which stem track is empty (before the no-change return)
  if (ctx.boundId === newId && ctx.boundId !== undefined) {      // no change - but a previewed clip that started playing is loaded now: remember it (a restart kept it empty)
    const held = appPrefs.deckLoads && appPrefs.deckLoads[ctx.trackName], memo = `${ctx.loadedSlotIdx}:${newId}`;
    if (clip && decks[i] && !decks[i].empty && ctx.loadedSlotIdx >= 0 && ctx.boundSlotIdx === ctx.loadedSlotIdx && !(held && held.row === ctx.loadedSlotIdx) && ctx.loadMemo !== memo) { ctx.loadMemo = memo; rememberLoad(ctx, clip); }   // once per clip and row: a load in flight or an unreadable path never writes or retries
    return;
  }
  // The clip CHANGED -> the outgoing clip goes back to its bind snapshot. A pre-stage may be queued or in flight on it. ORDER:
  // drop armWant (a queued stage coalesces out), AWAIT the running stage (it finishes on the OLD clip), clear markerMoved/armedBeat, restore on pendingRestore.
  if (!ctx.carried && (ctx.djLoop || ctx.markerMoved || ctx.pendingArm || ctx.armWant != null || ctx.armedBeat != null)) {
    const lq = ctx.launchJob ? launchYield(ctx) : null;           // THE LAUNCH: a job waiting on the OLD clip is dropped now (it would fire it on its line)
    ctx.armWant = null;                                          // a queued stage now coalesces out on the armWant mismatch (skips its Live writes and won't set armedBeat)
    if (ctx.pendingArm) { try { await ctx.pendingArm; } catch {} }   // an already-running stage finishes writing the OLD clip (and its markerMoved) before we switch clips
    const old = ctx.clip, oldOrig = ctx.origClip, prevRestore = ctx.pendingRestore;
    loopTimersCancel(ctx); loopStateReset(ctx); ctx.cueLoopPending = null; ctx.roll = null; ctx.slipExit = null; markMoved(ctx, false); ctx.armedBeat = null;   // cleared AFTER the await: a mid-flight stage sets them on completion
    ctx.loopEpoch = (ctx.loopEpoch || 0) + 1; ctx.loopGuard = null;   // loop ops queued against the OUTGOING clip are skipped by the epoch
    if (old && oldOrig) {
      const p = (async () => {
        if (prevRestore) { try { await prevRestore; } catch {} }              // let a just-stopped restore finish first (never two write-sequences on one clip)
        if (lq) await lq;
        try { await restoreClip(old, oldOrig); } catch {}
      })();
      ctx.pendingRestore = p; p.finally(() => { if (ctx.pendingRestore === p) ctx.pendingRestore = null; });
    }
  }
  // ...and its LAUNCH CONFIG: claimed synchronously (before buildDeck normalizes the new clip), chained behind the marker restore.
  const oldLaunch = takeLaunchOrig(ctx), oldTouched = ctx.launchTouched; ctx.launchTouched = null;
  if (oldLaunch || oldTouched) {
    const prevR = ctx.pendingRestore;
    const q = (async () => { if (prevR) { try { await prevR; } catch {} } await restoreLaunch(oldLaunch, oldTouched); })();
    ctx.pendingRestore = q; q.finally(() => { if (ctx.pendingRestore === q) ctx.pendingRestore = null; });
  }
  if (ctx.modeMoved && ctx.clip && ctx.modeBase != null) modeRestoreOld(ctx, ctx.clip, ctx.modeBase);   // WARP MODE PER CUE: the outgoing clip's mode goes HOME (chained behind its marker restore)
  if (!ctx.carried) modeResetCtx(ctx);
  if (ctx.clip && ctx.pitchBase && ctx.pitchCur && (ctx.pitchShift || !samePitch(ctx.pitchCur, ctx.pitchBase))) pitchRestoreOld(ctx, ctx.clip, { ...ctx.pitchBase }, { ...ctx.pitchCur });   // KEY SHIFT: the outgoing clip's pitch goes home
  if (!ctx.carried) pitchResetCtx(ctx);                             // (carried: the mode and pitch state of the same clip stay as they are)
  ctx.boundId = newId;
  ctx.clip = clip;
  if (clip && clip.isGroup && ctx.track && ctx.track.isGroup) ctx.track.pulseK = Math.max(0, clip.members.indexOf(clip.pulse));   // STEM DECK: the playing slot follows an active stem
  ctx.pausedBeat = null;                                          // a different clip loaded -> reset the pause point
  ctx.cueHold = null; ctx.cueReturnBeat = null; ctx.tempCueBeat = null; ctx.cueFirePending = false; ctx.cueParkOnLand = null; ctx.cueStopPre = 0; ctx.cueRelaunchAt = 0; cueCancelPending(i); cueHoldSync(i);   // ...and any pad preview / temp cue / pending commit (they belong to the outgoing clip)
  ctx.stopMode = null; ctx.stopStale = false; clearTimeout(ctx.stopWatch);   // a stop queued on the OUTGOING clip can never land; carrying its claim refused CUE on the new track

  // A fresh decode can block this loop ~1 s: tell the UI the lane is loading and yield once so that frame flushes.
  if (clip && !ctx.carried) { broadcast({ t: "deckLoading", index: i }); await new Promise((r) => setImmediate(r)); }   // a rebuild rebinding the same clip is no load: no veil over another deck's change

  let built;
  try {
    built = await buildDeck(i, ctx.name, ctx.color, clip);
    if (!ctx.carried && built && !built.empty && built.warpMode != null && deckCtx[i] === ctx && ctx.boundId === newId) { ctx.modeBase = built.warpMode; ctx.modeCur = built.warpMode; }   // WARP MODE PER CUE: the base = the clip's own mode at bind
    if (!ctx.carried && built && !built.empty && deckCtx[i] === ctx && ctx.boundId === newId) pitchInitFromBuild(ctx, built, clip);   // KEY SHIFT: never shift on load
    if (ctx.carried && built && !built.empty) { built.shiftCents = ctx.pitchShift || 0; built.baseCents = ctx.pitchBase ? pairCents(ctx.pitchBase) : 0; }   // the carried key shift shows as before
    ctx.carried = false;
  } catch (e) {
    // A bridge timeout inside buildDeck: release the boundId claim (so the next rescan re-binds) and push a CLEAR deck.
    console.error(`buildDeck deck ${i}: ${e.message}`);
    ctx.carried = false;
    if (deckCtx[i] !== ctx || ctx.boundId !== newId) return;      // a newer bind already took the lane -> leave it alone
    ctx.boundId = undefined; ctx.clip = null;
    decks[i] = { index: i, name: ctx.name, color: ctx.color, empty: true, reason: e.deckReason || "load failed" };
    broadcastDeck(i);
    return;
  }
  if (deckCtx[i] !== ctx || ctx.boundId !== newId) return;        // SUPERSEDE: a newer bind committed while the analysis ran -> drop this result
  if (ctx.stems && !clip && built && built.empty && ctx.stemGap) built.reason = ctx.stemGap;
  decks[i] = built;
  rememberLoad(ctx, built && !built.empty ? clip : null);
  const kp = ctx.keepPark; ctx.keepPark = null;
  if (kp && built && !built.empty && ctx.boundSlotIdx === kp.row && !live.playing[i]) { ctx.tempCueBeat = kp.cue; setPauseBeat(i, kp.beat); }   // a rebuilt rig: the parked deck stays where it was parked (the frame below carries it)
  const _tBuild = TIMING ? tnow() : 0;
  // nav availability (dim prev/next), from ONE parallel occupancy read.
  const occ = await slotsOccupancy(ctx);
  decks[i].hasPrev = nearestClipSlot(ctx, occ, -1) >= 0;
  decks[i].hasNext = nearestClipSlot(ctx, occ, +1) >= 0;
  const _tNav = TIMING ? tnow() : 0;
  maybeAutoUnloop(i);                                             // app-loaded full track with Loop on -> reveal it un-looped (the write rides async)
  broadcastDeck(i);
  if (ctx.stems && built && !built.empty) stemAfterBind(i, ctx, built);   // STEM DECK: stems staged to one start, the sum measured once per song
  // AUTO GAIN bind hook (gainWant): level now; the ONLY place a load MEASURES, after the waveform build. User-launched clips never have gainWant.
  if (appPrefs.autoGain && ctx.gainWant && built && !built.empty && built.file === ctx.gainWant && ctx.gainDb == null && clip && (ctx.stems || boundIsCopy(ctx))) {
    levelBoundDeck(i, clip, ctx.gainWant, ctx);
  }
  // KEY bind hook: a keyless deck detects after the build (never races the deck for a worker). Lands via {t:"deckkey"}.
  // Needed because a track loaded straight onto a deck is cached and so skipped by the background auto-analyze.
  if (built && !built.empty && !built.noAudio && built.file && !built.key) {
    maybeDetectKey(built.file).catch((e) => console.error(`[key] ${path.basename(built.file)}: ${e && (e.code || e.message)}`));
  }
  // GRID bind hook: a disk create that ARRIVED warped gets its markers classified here, off the load path.
  ctx.gridBuiltFile = built && !built.empty && !built.noAudio ? built.file : null;
  if (ctx.gridClassifyWant && ctx.gridBuiltFile === ctx.gridClassifyWant && clip) {
    ctx.gridClassifyWant = null;
    classifyKeptGrid(built.file, clip);
  }

  clearTimeout(ctx.warpTimer);
  // Old clip's listeners off and new ones on, each as one parallel batch (different objects, safe).
  await Promise.all([
    ctx.removePos && ctx.removePos().catch(() => {}),
    ctx.removeColor && ctx.removeColor().catch(() => {}),
    ctx.removeWarp && ctx.removeWarp().catch(() => {}),
    ctx.removeMode && ctx.removeMode().catch(() => {}),
    ctx.removePitchC && ctx.removePitchC().catch(() => {}),
    ctx.removePitchF && ctx.removePitchF().catch(() => {}),
  ].filter(Boolean));
  ctx.removePos = ctx.removeColor = ctx.removeWarp = ctx.removeMode = ctx.removePitchC = ctx.removePitchF = null;
  ctx.autoLoopPrev = null;   // the outgoing clip's last position is no "previous sample" for the incoming one
  if (clip) {
    const [rp, rc, rw, rm, rpc, rpf, pos] = await Promise.all([
      clip.addListener("playing_position", (pos) => deckPos(i, ctx, pos)),
      // live re-tint when the displayed clip's color changes in Live
      clip.addListener("color", (c) => setDeckColor(i, colorToHex(c))),
      // warp markers edited on this clip -> re-warp + resend
      clip.addListener("warp_markers", () => scheduleWarpRebuild(i)).catch((e) => { console.error(`  [deck ${i}] warp_markers not observable here: ${e.message}`); return null; }),
      clip.addListener("warp_mode", (v) => { if (deckCtx[i] === ctx && ctx.boundId === newId) modeFromLive(i, v); }).catch(() => null),   // WARP MODE PER CUE: Live's mode for THIS binding (the boundId check keeps an outgoing restore's echo off the new base)
      clip.addListener("pitch_coarse", (v) => { if (deckCtx[i] === ctx && ctx.boundId === newId) pitchFromLive(i, "pitch_coarse", v); }).catch(() => null),   // KEY SHIFT: follow Live, own writes filtered
      clip.addListener("pitch_fine", (v) => { if (deckCtx[i] === ctx && ctx.boundId === newId) pitchFromLive(i, "pitch_fine", v); }).catch(() => null),
      clip.get("playing_position").catch(() => null),
    ]);
    if (deckCtx[i] !== ctx || ctx.boundId !== newId) {              // a rebind committed during these round-trips -> these listeners belong to a dead ctx: unsubscribe them
      await Promise.all([rp, rc, rw, rm, rpc, rpf].map((r) => (r ? Promise.resolve().then(r).catch(() => {}) : null)).filter(Boolean));
      return;
    }
    ctx.removePos = rp; ctx.removeColor = rc; ctx.removeWarp = rw; ctx.removeMode = rm; ctx.removePitchC = rpc; ctx.removePitchF = rpf;
    if (pos != null) { live.beat[i] = pos; live.beatTs[i] = tnow(); }
    if (live.gridWrite == null) probeGridWrite(ctx);   // one-time beatgrid-write capability probe (first bound clip wins)
  }
  if (TIMING) {
    const _tEnd = tnow();
    console.log(`[timing] bindDeck ${i}: pick=${(_tPick-_t0).toFixed(0)} build=${(_tBuild-_tPick).toFixed(0)} nav=${(_tNav-_tBuild).toFixed(0)} listeners=${(_tEnd-_tNav).toFixed(0)} TOTAL=${(_tEnd-_t0).toFixed(0)}ms`);
  }
}

// Warp markers edited on the bound clip -> rebuild peaks from the CACHED decode and resend. Debounced.
function scheduleWarpRebuild(i) {
  const ctx = deckCtx[i];
  clearTimeout(ctx.warpTimer);
  ctx.warpTimer = setTimeout(async () => {
    if (!ctx.clip) return;
    const myGen = (ctx.warpGen = (ctx.warpGen || 0) + 1), bnd = ctx.boundId;   // SUPERSEDE token: a later warp edit or rebind makes this rebuild stale
    try {
      const prev = decks[i];
      const next = await buildDeck(i, ctx.name, ctx.color, ctx.clip);        // re-warp from the LRU decode (no re-read)
      if (deckCtx[i] !== ctx || ctx.boundId !== bnd || ctx.warpGen !== myGen || !ctx.clip) return;   // a newer warp rebuild / rebind / teardown won -> drop this stale result
      decks[i] = next;
      if (ctx.pausedBeat != null && next && !next.empty) next.pausedBeat = ctx.pausedBeat;   // buildDeck's meta has no pausedBeat: keep the parked needle through a warp rebuild
      const peaksSame = prev && prev.peaksMax === next.peaksMax && prev.peaksMin === next.peaksMin;
      const warpsSame = prev && JSON.stringify(prev.warpBeats) === JSON.stringify(next.warpBeats);
      // A pure grid SHIFT keeps the peaks but moves beat0, startBeat and pausedBeat: the client must swap them ATOMICALLY with the markers.
      const geomSame = prev && prev.beat0 === next.beat0 && prev.startBeat === next.startBeat
        && prev.lengthBeats === next.lengthBeats && (prev.pausedBeat ?? null) === (next.pausedBeat ?? null);
      if (peaksSame && warpsSame && geomSame) return;                        // nothing actually changed (spurious) -> silent
      if (peaksSame && geomSame) {                                           // only cue markers moved -> lightweight overlay update
        const msg = JSON.stringify({ t: "markers", index: i, warpBeats: next.warpBeats });
        for (const ws of wsClients) { try { ws.send(msg); } catch {} }
      } else {
        broadcastDeck(i, true);                                             // audio re-warped OR the beat frame moved -> full update (rare)
      }
    } catch (e) { console.error(`deck ${i} warp rebuild: ${e.message}`); }
  }, 350);
}

// FORCE-REBUILD a loaded deck from Live's CURRENT geometry, always re-broadcasting (Re-analyze). Fixes a lane left stale when no rebuild trigger fired.
async function rebuildDeck(i) {
  const ctx = deckCtx[i], d = decks[i];
  if (!ctx || !ctx.clip || !d || d.empty) return;
  const bnd = ctx.boundId, gen = (ctx.warpGen = (ctx.warpGen || 0) + 1);   // supersede any in-flight warp rebuild
  const next = await buildDeck(i, ctx.name, ctx.color, ctx.clip);          // reads Live's CURRENT geometry
  if (deckCtx[i] !== ctx || ctx.boundId !== bnd || ctx.warpGen !== gen || !ctx.clip) return;   // a rebind/teardown/newer rebuild won the race
  if (ctx.pausedBeat != null && next && !next.empty) next.pausedBeat = ctx.pausedBeat;          // keep the parked needle (as scheduleWarpRebuild)
  decks[i] = next;
  broadcastDeck(i, true);                                                  // ALWAYS resend: a client showing stale geometry must be corrected
}

// ==================================================================================================================
// STEM DECKS (docs/stems.md 1): a slot bound to N consecutive audio tracks. ctx.track / slots / clip are stem-deck.js groups,
// so the transport runs unchanged on all N. Here: opening the tracks, per-stem analysis, song identity, mute/solo/level, the sum, AUTO GAIN.
const stemGroupOpts = {
  quantized: () => !!live.isPlaying && live.quantization !== "q_no_q" && quantGridBeats(live.sig || 4) > 0,   // withNoQuant sets q_no_q in step, so its immediate CUE fires count as unquantized
  boundaryMs: () => msToBoundary(),
  onHeal: (h, g) => { if (h.moves && h.moves.length) console.log(`[stems] heal after ${h.reason}: spread ${h.spread.toFixed(4)} beats -> ${h.moves.map((m) => `stem ${m.k + 1} ${m.delta > 0 ? "+" : ""}${m.delta.toFixed(4)}`).join(", ")} (${h.ms} ms)`); else if (h.structural) {
    diag.event("info", "stems", `stems apart after ${h.reason} (spread ${h.spread != null ? h.spread.toFixed(3) : "?"} beats${h.ownLoops ? ", own loop braces" : ""}) - left as Live has them`);
    const i = deckCtx.findIndex((c) => c && c.clip === g), ctx = deckCtx[i];
    if (ctx && ctx.stems && live.playing[i] && h.idle && h.idle.length) broadcast({ t: "status", deck: i, kind: "hint", msg: `${h.idle.map((k) => (ctx.stems[k] ? ctx.stems[k].trackName : `Stem ${k + 1}`)).join(", ")} stopped in Live` });
  } },
};
function deckTrackIdxs(ctx) { return ctx && ctx.stems ? ctx.stems.map((s) => s.trackIdx) : ctx ? [ctx.trackIdx] : []; }
function stemDeckName(unit) { return unit.parent ? unit.parent.name : unit.name; }   // an empty stem deck reads as its fader, like a plain deck reads as its track
// Open the N tracks of a stem unit: per stem its slots, mute and mixer volume; the groups the deck will talk to.
async function openStems(i, unit) {
  const per = await Promise.all(unit.stems.map(async (a, k) => {
    const [slots, mute, md] = await Promise.all([a.track.get("clip_slots"), a.track.get("mute").catch(() => false), a.track.get("mixer_device").catch(() => null)]);
    const volParam = md ? await md.get("volume").catch(() => null) : null;
    const vol = volParam ? await volParam.get("value").catch(() => null) : null;
    const pick = unit.def ? rolePick(unit.def.roles, k, a.name, unit.stems.map((x) => x.name)) : null, named = trackRole(a.name);
    return { k, track: a.track, trackIdx: a.idx, trackName: a.name, slots, mute: !!mute, userMute: !!mute && !soloMuteOwed(a.name), solo: false, vol, volParam, clip: null, boundId: null, file: null, label: a.name,
             role: pick || named, roleSrc: pick ? "pick" : named ? "name" : null };
  }));
  const rows = Math.min(...per.map((s) => s.slots.length));
  const gaps = new Map();
  const slots = [];
  for (let r = 0; r < rows; r++) slots.push(makeSlotGroup(per.map((s) => s.slots[r]), r, { clipOpts: stemGroupOpts, onGap: (row, miss) => (miss.length ? gaps.set(row, miss) : gaps.delete(row)) }));
  return { track: makeTrackGroup(per.map((s) => s.track)), slots, stems: per, gaps };
}
// Stem deck build: every stem analysed on the LEADER's beat0 / totalBeats; song identity from the N fingerprints; mix waveform from the sum.
async function buildStemTail(index, group, { meta, filePath, warpMarkers, beat0, totalBeats, warping, clipName }) {
  const ctx = deckCtx[index], stems = (ctx && ctx.stems) || [];
  const others = await Promise.all(group.members.slice(1).map((m) => Promise.all(["file_path", "warp_markers", "color", "name"].map((p) => m.get(p).catch(() => null)))));
  const mem = [{ file: filePath, wm: warpMarkers, color: meta.color, clipName }, ...others.map(([f, wm, c, n]) => ({ file: f || null, wm: wm || [], color: c != null ? colorToHex(c) : meta.color, clipName: String(n || "").trim() }))];
  mem.forEach((m) => { m.fill = m.clipName === NO_STEM_NAME; });        // a silent fill (stemFillEmpty): the track plays no stem of this song
  { const c = deckCtx[index]; let un = false;                            // a solo left on a track that plays no stem of this song would mute every real one, with nothing on screen to undo it
    mem.forEach((m, k) => { if (m.fill && c && c.stems && c.stems[k] && c.stems[k].solo) { c.stems[k].solo = false; un = true; } });
    if (un) { stemApplyMutes(index); stemBroadcast(index); } }
  const real = mem.filter((m) => !m.fill);
  const opts = { ...analysisOpts(), warping }, cacheable = ANALYSIS_CACHE && totalBeats <= 100000;
  const res = await Promise.all(mem.map(async (m) => {
    if (m.fill) return { fill: true };
    if (!m.file) return { noAudio: true, reason: "no file path" };
    try {
      const st = await fs.promises.stat(m.file);
      const key = cacheable ? analysisKeyFor({ filePath: m.file, size: st.size, warpMarkers: m.wm, beat0, totalBeats, warping }) : null;
      const hit = key ? await getAnalysis(key) : null;
      if (hit) return { pab: { peaksMin: hit.peaksMin, peaksMax: hit.peaksMax, bandLow: hit.bandLow, bandMid: hit.bandMid, bandHigh: hit.bandHigh }, fp: hit.fp, size: st.size, mtime: st.mtimeMs, cached: true };
      const r = await runAnalysis({ filePath: m.file, warpMarkers: m.wm, beat0, totalBeats, opts });
      if (key) { setAnalysis(key, { ...r.pab, fp: r.fp }).catch(() => {}); broadcast({ t: "analyzed", file: m.file }); pushLibStatus(m.file, { cached: true }); }
      return { pab: r.pab, fp: r.fp, size: st.size, mtime: st.mtimeMs };
    } catch (e) {
      const reason = e.code === "EPERM" || e.code === "EACCES" ? "audio blocked (OS file permission)" : e.code === "ENOENT" ? "file not found" : "decode failed";
      console.error(`  [deck ${index}] stem ${path.basename(m.file)}: ${reason} (${e.code || e.message})`);
      return { noAudio: true, reason };
    }
  }));
  mem.forEach((m, k) => { if (res[k].fp && m.file) noteFp(m.file, res[k].fp); });
  const songFp = songFingerprint(res.filter((r) => !r.fill).map((r) => r.fp || null));
  const lab = songLabelOf(ctx, mem.map((m) => (m.fill ? null : m.file)));                 // a Library song on these very files: its row's name and key, the deck and the row say the same
  const name = lab ? [lab.artist, lab.title].filter(Boolean).join(" - ") : songName(real.map((m) => m.file), meta.name);
  const allAudio = res.every((r) => r.pab || r.fill);
  const mtime = Math.max(0, ...res.map((r) => r.mtime || 0)), size = res.reduce((a, r) => a + (r.size || 0), 0);
  const sumKey = cacheable && allAudio ? analysisKeyFor({ filePath: "stems:" + real.map((m) => m.file).sort().join("|"), size, warpMarkers, beat0, totalBeats, warping }) : null;
  const sumHit = sumKey ? await getAnalysis(sumKey) : null;
  const pab = sumHit ? { peaksMin: sumHit.peaksMin, peaksMax: sumHit.peaksMax, bandLow: sumHit.bandLow, bandMid: sumHit.bandMid, bandHigh: sumHit.bandHigh } : (sumPab(res.map((r) => r.pab)) || {});
  const facts = songFp && loudIndex[songFp] && loudIndex[songFp].mtime === mtime ? loudIndex[songFp] : null;   // the song's loudness + key, measured on the sum
  if (ctx && songFp && allAudio && (!sumHit || !facts)) ctx.stemSumWant = { songFp, files: real.map((m) => m.file), deckFiles: mem.map((m) => (m.fill ? null : m.file)), wm: warpMarkers, beat0, totalBeats, warping, cacheKey: sumHit ? null : sumKey, mtime };
  const dir = real.length && real[0].file ? path.dirname(real[0].file) : null;   // the song's master (full mix) in the stems' folder: its Serato cues are the song's cues
  const masterPath = dir ? masterFile(real.map((m) => m.file), fs.readdirSync(dir).map((n) => path.join(dir, n))) : null;
  const masterSlots = masterPath ? await computeSeratoSlots(masterPath, warpMarkers, beat0, totalBeats, warping) : {};
  if (ctx) { ctx.cueFp = songFp; ctx.cuePath = masterPath; ctx.cueName = name; ctx.cueDur = totalBeats; ctx.clipName = clipName; ctx.seratoSlots = masterSlots; }   // cueFp = the song's identity (cues stored against it); seratoSlots = the master's Serato cues, mapped on the leader's warp grid
  if (songFp) findCues({ fp: songFp, filePath: null, name, durBeats: totalBeats });
  const hotCues = mergedHotCues(index);
  let gainDb = null;
  if (ctx) {
    if (ctx.gainFile === songFp && ctx.gainDb != null) gainDb = ctx.gainDb;
    else if (ctx.gainFile && ctx.gainFile !== songFp) { ctx.gainDb = null; ctx.gainFile = null; }
    if (typeof ctx.gainWant === "string" && ctx.gainWant.startsWith(STEM_GAIN_WANT)) ctx.gainWant = ctx.gainWant === STEM_GAIN_WANT + ctx.boundSlotIdx ? songFp || null : null;   // a stem load's claim becomes the song's, on the ROW it loaded (a rebuild of the old row mid-load must not level the DJ's own clips there)
    if (ctx.gainWant && ctx.gainWant !== songFp) ctx.gainWant = null;
  }
  const payload = mem.map((m, k) => {
    const s = stems[k] || {}, label = m.fill ? s.role || "No stem" : stemLabel(m.file, m.clipName, s.trackName);
    if (stems[k]) { s.clip = group.members[k]; s.boundId = group.members[k].raw.id; s.file = m.fill ? null : m.file; s.label = label; s.empty = m.fill; }
    return { k, name: label, trackName: s.trackName || "", color: m.color, file: m.fill ? null : m.file, mute: !!s.mute, userMute: !!s.userMute, solo: !!s.solo, vol: s.vol ?? null, ...(m.fill ? { empty: true } : {}), ...(res[k].pab || {}), ...(res[k].noAudio ? { noAudio: true, reason: res[k].reason } : {}) };
  });
  const songKey = (lab && lab.key) || (facts && facts.key) || null;     // the song's own key (its set's name) before detection on the sum
  const keyOf = songKey ? { key: songKey, keyColor: camelotColor(songKey) } : { key: undefined, keyColor: undefined };   // the SONG's key - never one stem's tag or detection
  console.log(`  [deck ${index}] stems "${name}": ${mem.length} x ${totalBeats.toFixed(1)}b, ${res.filter((r) => r.cached).length} cached${sumHit ? ", mix cached" : ""}${songFp ? "" : " (no song identity: a stem could not be read)"}`);
  const out = { ...meta, name, file: null, ...pab, ...keyOf, hotCues, cueKey: songFp, grid: null, gainDb, stems: payload, stemN: mem.length, stemParent: (ctx && ctx.mixerTrackName) || null };
  if (!res.some((r) => r.pab)) return { ...out, noAudio: true, reason: (res.find((r) => r.reason) || {}).reason || "no audio" };
  return out;
}
// A stem deck asked for a row with a gap binds nothing and says so on its lane, once per ask.
function stemGapNote(i, ctx, bound) {
  const row = bound ? null : [ctx.playingSlotIdx, ctx.loadedSlotIdx].find((r) => r != null && r >= 0 && ctx.stemGaps.has(r));
  ctx.stemGap = null;
  if (row == null) { ctx.stemGapSaid = null; return; }
  const miss = ctx.stemGaps.get(row).map((k) => `"${ctx.stems[k].trackName}"`).join(", ");
  ctx.stemGap = `scene ${row + 1} has no clip on ${miss}`;
  if (ctx.stemGapSaid === ctx.stemGap) return;                         // every Live selection change re-binds: say it once per gap
  ctx.stemGapSaid = ctx.stemGap;
  if (decks[i] && decks[i].empty && decks[i].reason !== ctx.stemGap) { decks[i].reason = ctx.stemGap; broadcastDeck(i); }
}
// After a stem deck binds: stems with differing start markers are staged to the leader's while parked; then the sum is measured if needed.
function stemAfterBind(i, ctx, built) {
  const o = ctx.origClip;
  if (o && o.members && !live.playing[i] && ctx.pausedBeat == null && Number.isFinite(o.startMarker) &&
      o.members.some((m) => !(Math.abs((m.startMarker ?? NaN) - o.startMarker) < 0.01))) setPauseBeat(i, o.startMarker);
  const w = ctx.stemSumWant; ctx.stemSumWant = null;
  if (w) stemSumRun(i, w);
  const f = !w && ctx.cueFp ? loudIndex[ctx.cueFp] : null;   // a song whose sum is measured already: AUTO GAIN levels a stem load at once
  if (f && f.lufs != null && appPrefs.autoGain && ctx.gainWant === ctx.cueFp && ctx.gainDb == null) applyStemGain(i, f.lufs).catch(() => {});
}
const stemSumInflight = new Map();   // song fp + mix cache key -> Promise (one sum per song and band setting at a time)
function stemSumRun(i, w) {
  const fk = `${w.songFp}|${w.cacheKey || ""}`;
  let p = stemSumInflight.get(fk);
  if (!p) {
    const t0 = Date.now();
    p = runSum({ filePaths: w.files, warpMarkers: w.wm, beat0: w.beat0, totalBeats: w.totalBeats, opts: { ...analysisOpts(), warping: w.warping }, want: { pab: !!w.cacheKey, loud: true, key: true } })
      .then((r) => {
        if (w.cacheKey && r.pab) setAnalysis(w.cacheKey, { ...r.pab, fp: w.songFp }).catch(() => {});
        const key = r.key && r.key.camelot ? r.key.camelot : null;
        loudIndex[w.songFp] = { lufs: r.lufs ?? null, peak: r.peak ?? null, mtime: w.mtime, key, keyConf: r.key ? +(r.key.conf || 0).toFixed(3) : 0 };
        loudStore.save();
        console.log(`[stems] sum of ${w.files.length}: ${r.lufs} LUFS, key ${key || "-"} (${Date.now() - t0} ms)`);
        return r;
      })
      .finally(() => stemSumInflight.delete(fk));
    stemSumInflight.set(fk, p);
  }
  p.then((r) => {
    const c = deckCtx[i], d = decks[i], f = loudIndex[w.songFp];
    if (!c || c.cueFp !== w.songFp || !d || d.empty) return;
    if (w.cacheKey && r.pab) { decks[i] = { ...d, ...r.pab }; broadcastDeck(i, true); }
    if (f && f.key && decks[i].key !== f.key && !(songLabelOf(c, w.deckFiles || w.files) || {}).key) { decks[i].key = f.key; decks[i].keyColor = camelotColor(f.key); broadcast({ t: "deckkey", index: i, key: f.key, keyColor: decks[i].keyColor }); }
    if (appPrefs.autoGain && c.gainWant === w.songFp && c.gainDb == null && f && f.lufs != null) applyStemGain(i, f.lufs).catch(() => {});
  }).catch((e) => console.error(`[stems] sum deck ${i + 1}: ${e.message}`));
}
// AUTO GAIN on a stem deck: ONE delta from the summed loudness on top of each stem's own gain. The first write remembers the gain for OFF.
async function applyStemGain(i, lufs) {
  const ctx = deckCtx[i], g = ctx && ctx.clip;
  if (!g || !g.members || !Number.isFinite(lufs)) return null;
  const delta = +clampGainDb(TARGET_LUFS - lufs).toFixed(1);
  for (const m of g.members) { const id = m.raw.id; if (!agOrigByClip.has(id)) agOrigByClip.set(id, await m.get("gain").catch(() => null)); }
  const orig = g.members.map((m) => agOrigByClip.get(m.raw.id));
  if (orig.some((f) => !Number.isFinite(f))) return null;
  for (const k of ["modeInFlight", "pitchInFlight"]) if (ctx[k]) { try { await ctx[k]; } catch {} }
  const gp = burst(g.members.map((m, k) => m.set("gain", orig[k] > 0 ? dbToClipGain(Math.min(24, clipGainToDb(orig[k]) + delta)) : 0)));
  ctx.pendingGain = gp; gp.catch(() => {}).finally(() => { if (ctx.pendingGain === gp) ctx.pendingGain = null; });
  await gp;
  ctx.gainDb = delta; ctx.gainFile = ctx.cueFp;
  if (decks[i] && !decks[i].empty) { decks[i].gainDb = delta; broadcast({ t: "gain", index: i, db: delta }); }
  console.log(`[gain] deck ${i + 1} stems: ${lufs} LUFS summed -> ${delta > 0 ? "+" : ""}${delta} dB on each stem`);
  return delta;
}
async function restoreStemGain(i) {
  const ctx = deckCtx[i], g = ctx && ctx.clip;
  if (!g || !g.members) return false;
  const orig = g.members.map((m) => agOrigByClip.get(m.raw.id));
  if (orig.some((f) => f == null)) return false;
  await burst(g.members.map((m, k) => m.set("gain", orig[k])));
  ctx.gainDb = null; ctx.gainFile = null;
  if (decks[i]) { decks[i].gainDb = null; broadcast({ t: "gain", index: i, db: null }); }
  return true;
}
// Stem MUTE = track mute; SOLO is app-side (Live's solo is the headphone cue); LEVEL = track volume via the mixer.
function stemBroadcast(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.stems) return;
  const st = ctx.stems.map((s) => ({ k: s.k, mute: s.mute, userMute: s.userMute, solo: s.solo, vol: s.vol }));
  const d = decks[i]; if (d && Array.isArray(d.stems)) d.stems.forEach((x, k) => { if (st[k]) Object.assign(x, { mute: st[k].mute, userMute: st[k].userMute, solo: st[k].solo, vol: st[k].vol }); });
  broadcast({ t: "stems", index: i, stems: st });
}
function stemApplyMutes(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.stems) return Promise.resolve();
  const want = stemMutes(ctx.stems);
  const w = Promise.all(ctx.stems.map((s, k) => {
    if (s.mute === want[k]) return null;
    s.mute = want[k]; s.muteEchoUntil = Date.now() + STEM_ECHO_MS;             // echoes of our writes (in order) are not the DJ's hand
    return s.track.set("mute", want[k]).catch((e) => console.error(`stem mute deck ${i + 1} stem ${k + 1}:`, e.message));
  }));
  saveSoloMutes();
  return w;
}
// THE MUTES A SOLO MADE, saved by set and track name: a crash (kill -9) skips stemsHome, and the next start would read them as the
// DJ's own mutes. A stem deck opened in the same set gives them back (openStems reads them as not the DJ's, addDeck applies).
function saveSoloMutes() {
  const tracks = [];
  for (const c of deckCtx) if (c && c.stems) for (const x of c.stems) if (x.mute && !x.userMute) tracks.push(x.trackName);
  const next = tracks.length ? { set: liveSongFile, tracks } : null;
  if (JSON.stringify(appPrefs.stemSoloMutes || null) === JSON.stringify(next)) return;
  if (next) appPrefs.stemSoloMutes = next; else delete appPrefs.stemSoloMutes;
  persistPrefs();
}
const soloMuteOwed = (name) => { const o = appPrefs.stemSoloMutes; return !!(o && o.set === liveSongFile && Array.isArray(o.tracks) && o.tracks.includes(name)); };
function stemSet(i, k, m) {
  const ctx = deckCtx[i], s = ctx && ctx.stems && ctx.stems[k | 0];
  if (!s) return;
  const d = decks[i], fill = !!(d && Array.isArray(d.stems) && d.stems[k | 0] && d.stems[k | 0].empty);   // a track with no stem of this song: no mute, no solo (a solo there mutes every real stem, and its pad is inert)
  if (fill && (typeof m.mute === "boolean" || typeof m.solo === "boolean")) { if (typeof m.solo === "boolean" && !Number.isFinite(m.vol)) return; delete m.mute; delete m.solo; }
  let mutes = false;
  if (typeof m.mute === "boolean") { s.userMute = m.mute; mutes = true; }
  if (typeof m.solo === "boolean") { s.solo = m.solo; mutes = true; }
  if (mutes) stemApplyMutes(i);
  if (Number.isFinite(m.vol) && s.volParam) {
    s.vol = Math.max(0, Math.min(1, m.vol)); s.volEchoUntil = Date.now() + STEM_ECHO_MS;
    if (mixer && mixer.queueParamWrite) mixer.queueParamWrite(`d${i}.s${s.k}.vol`, s.volParam, s.vol);
    else s.volParam.set("value", s.vol).catch(() => {});
  }
  stemBroadcast(i);
}
// Acapella / Instrumental (deck controls and MIDI): one mute pass, one broadcast.
const stemNames = (c) => c.stems.map((s) => (s.empty ? null : s.label));   // null = a track with no stem of this song
function stemPresetOn(i) { const c = deckCtx[i]; return c && c.stems ? stemPresetState(c.stems, stemNames(c)) : null; }
function stemPreset(i, which) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.stems) return;
  const plan = stemPresetPlan(ctx.stems, stemNames(ctx), which);
  if (!plan) { broadcast({ t: "status", deck: i, kind: "hint", msg: "No Vocals stem on this deck" }); return; }
  for (const o of plan) { const s = ctx.stems[o.k]; if (o.mute !== undefined) s.userMute = o.mute; if (o.solo !== undefined) s.solo = o.solo; }
  stemApplyMutes(i); stemBroadcast(i);
}
// A song the app loads starts with every stem playing (pref stemsResetOnLoad).
function stemResetMutes(i) { const ctx = deckCtx[i]; if (!ctx || !ctx.stems) return; for (const s of ctx.stems) { s.userMute = false; s.solo = false; } stemApplyMutes(i); stemBroadcast(i); }
// A mute that is not our echo is the DJ's hand: it becomes the stem's own mute; a contradicted solo is dropped.
const STEM_ECHO_MS = 800;
function stemMuteFromLive(i, k, v) {
  const ctx = deckCtx[i], s = ctx && ctx.stems && ctx.stems[k]; if (!s) return;
  if (s.mute === v || Date.now() < (s.muteEchoUntil || 0)) return;
  s.mute = v; s.userMute = v;
  if (stemMutes(ctx.stems)[k] !== v) { for (const x of ctx.stems) x.solo = false; stemApplyMutes(i); } else saveSoloMutes();
  stemBroadcast(i);
}
function stemVolFromLive(i, k, v) {
  const ctx = deckCtx[i], s = ctx && ctx.stems && ctx.stems[k]; if (!s || !Number.isFinite(v) || s.vol === v || Date.now() < (s.volEchoUntil || 0)) return;   // a drag's older echoes must not pull the level back
  s.vol = v;
  clearTimeout(ctx.stemVolT); ctx.stemVolT = setTimeout(() => stemBroadcast(i), 60);   // a fader drag in Live: one small message per ~frame
}
// Teardown and dissolve: every stem back to its own mute.
async function stemsHome(ctx) {
  if (!ctx || !ctx.stems) return;
  clearTimeout(ctx.stemVolT);
  if (!ctx.stems.some((s) => s.solo)) return;
  for (const s of ctx.stems) s.solo = false;
  await Promise.all(ctx.stems.map((s) => (s.mute !== s.userMute ? s.track.set("mute", s.userMute).then(() => { s.mute = s.userMute; }).catch(() => {}) : null)));
  saveSoloMutes();
}
// {t:"stemrole", index, k, role}: name stem k's TRACK role (null = by name/position). Saved on the stem deck; no Live write.
function setStemRole(i, k, role) {
  const ctx = deckCtx[i], s = ctx && ctx.stems && ctx.stems[k | 0], def = ctx && ctx.unit && ctx.unit.def;
  if (!s || !def) return;
  const names = ctx.stems.map((x) => x.trackName), roles = setRolePick(def.roles, k | 0, s.trackName, role, names);
  if (roles.length) def.roles = roles; else delete def.roles;
  const pick = rolePick(roles, k | 0, s.trackName, names), named = trackRole(s.trackName);
  s.role = pick || named; s.roleSrc = pick ? "pick" : named ? "name" : null;
  persistPrefs();
  broadcast({ t: "stemroles", index: i, roles: ctx.stems.map((x) => ({ role: x.role, roleSrc: x.roleSrc })) });
}
// The beatgrid editor and warp verbs work on one file: a stem deck refuses.
function stemRefuse(i, what) {
  const c = deckCtx[i]; if (!c || !c.stems) return false;
  broadcast({ t: "status", deck: i, kind: "hint", msg: what === "warp" ? "Stems are warped in Live" : "The grid editor works on single tracks" });
  return true;
}
// {t:"stemdeck", index, n, parent?}: deck `index` + the next n-1 audio tracks become a stem deck (n 0 = plain). Serialized on the rescan chain;
// refused while an affected deck loads or loops. first = a fader pick's first feeder: the stem deck starts THERE.
function setStemDeck(i, n, parent, first) {
  const run = rescanChain.catch(() => {}).then(async () => {
    if (Number.isInteger(first) && (n | 0) > 0 && deckCtx[i | 0] && deckCtx[i | 0].trackIdx !== first) {
      const c = deckCtx[i | 0];
      if (c.stems && deckTrackIdxs(c).includes(first)) await setStemDeckNow(i, 0, null);
      const j = deckCtx.findIndex((x) => x && x.trackIdx === first);
      if (j < 0) throw new Error("the fader's first track is not on a deck of its own - make that deck plain first");
      i = j;
    }
    return withRigChange(() => setStemDeckNow(i, n, parent));
  });
  rescanChain = run.catch(() => {});
  return run;
}
const deckBusy = (c, k) => (!c ? null : c.loading ? `deck ${k + 1} is still loading` : c.djLoop ? `deck ${k + 1} is in a loop - exit it first` : live.playing[k] ? `deck ${k + 1} is playing - stop it first` : null);   // a rebuild under a playing deck: a solo going home is heard, and a plain deck would inherit one stem's clip
// MAKE THIS DECK A STEM DECK (docs/stems.md 1g): n new audio tracks right after the deck's track, named by role, routed INTO it. The
// DJ's track is the BUS and the deck's mixer strip (its rack, fader, sends and mappings drive the stem mix). On the bus: Audio From
// "No Input" and Monitor In (a feeder passes only while the bus monitors input, and In must not bleed the sound card in; its own
// clips are silent meanwhile, measured). Live arms an inserted track: un-armed. Any failure deletes every track this call made and
// puts the bus back, so nothing half-made stays. The tracks listener's rescans queue behind this op (coalesced).
const MAKE_ROLES = ["Vocals", "Drums", "Bass", "Other", "Piano", "Guitar", "Keys", "Synth"];
let rigChanging = false;                                                // a stem deck being made or dissolved: no load lands on tracks that are appearing or leaving (checked once at the start was not enough)
const RIG_CHANGING_MSG = "the decks are being changed - try again in a moment";
async function withRigChange(fn) { if (rigChanging) throw new Error(RIG_CHANGING_MSG); rigChanging = true; try { return await fn(); } finally { rigChanging = false; } }
// Live selects a track it creates (and moves the selection off one it deletes): the DJ's selection goes back BEFORE the rebuild, or a
// deck showing the selected cell empties under another deck's change.
const selectedTrackNow = () => selectedTrackId;                           // the listener's value: ableton-js caches a get of selected_track
// EVERY TRACK, SCENE OR CLIP THE APP MAKES OR REMOVES GOES INSIDE undoStep. Live records an API-made structure only inside an
// undo step, yet records a mute or level written on it later: its crash recovery then replays a change onto an object that never
// existed and aborts (docs/live-safety.md). Begin and end ride the socket un-awaited, in order with the calls between (~6 ms on a copy).
function undoStep(fn) {
  ableton.song.beginUndoStep().catch(() => {});
  const end = () => { ableton.song.endUndoStep().catch(() => ableton.song.endUndoStep().catch(() => {})); };   // an extra end is harmless (measured); a lost one would fold the DJ's next edits into this step
  let r; try { r = fn(); } catch (e) { end(); throw e; }
  return Promise.resolve(r).finally(end);
}
async function selectTrackBack(id) { if (id != null) { await ableton.song.view.set("selected_track", id).catch(() => {}); selectedTrackId = id; } }
function makeStemDeck(i, n) {                                            // a plain deck: make it; a made stem deck: resize it (the deck menu's chips and the load prompt both land here)
  const run = rescanChain.catch(() => {}).then(() => withRigChange(() => (deckCtx[i | 0] && deckCtx[i | 0].stems ? resizeMadeDeckNow(i | 0, n | 0) : makeStemDeckNow(i | 0, n | 0))));
  rescanChain = run.catch(() => {});
  return run;
}
// The stem tracks the app makes: created at `at` and on, named "<Role> <bus>", routed into the bus, un-armed, no stop buttons.
// Returns the record of each ({ id, name, devices }); on a throw the caller deletes what `made` holds so far.
async function addMadeTracks(at, names, busName, made) {
  for (let k = 0; k < names.length; k++) {
    await undoStep(async () => {
      const t = await ableton.song.createAudioTrack(at + k);
      made.push({ id: t.raw ? t.raw.id : null, name: names[k] });
      await t.set("name", names[k]);
      await t.set("current_output_routing", busName);
      await t.set("arm", false).catch(() => {});
      made[made.length - 1].devices = (await t.get("devices").catch(() => [])).length;   // Live's default track may carry devices: those are not the DJ's work
      const slots = await t.get("clip_slots").catch(() => []);
      await burst(slots.map((s) => s.set("has_stop_button", false).catch(() => {})));   // a scene launched in Live must not stop the stems through the empty slots' stop buttons
    });
  }
  return made;
}
// The stem-shaped fader a track is one stem of (a Separate Stems group, stem tracks into a bus): a song's stem, never a stem deck's bus.
function stemFaderOf(trackIdx) {
  const infos = setFaderInfo.infos || [];
  return (setFaderInfo.faders || []).find((f) => f.members.includes(trackIdx) && stemShaped(f.members.map((m) => (infos[m] ? infos[m].name : "")))) || null;
}
const stemOfSongMsg = (ctx, f) => `"${ctx.trackName}" is one stem of "${f.name}", not a deck of yours - load the song on one of your decks`;
async function makeStemDeckNow(i, n) {
  const ctx = deckCtx[i];
  if (!ctx) throw new Error(`deck ${i + 1} is not available`);
  if (ctx.stems) throw new Error(`deck ${i + 1} already plays stems - make it a plain deck first`);
  if (!(n >= STEM_MIN && n <= STEM_MAX)) throw new Error(`a stem deck has ${STEM_MIN} to ${STEM_MAX} tracks`);
  const why = deckBusy(ctx, i); if (why) throw new Error(why);
  const sf = stemFaderOf(ctx.trackIdx); if (sf) throw new Error(stemOfSongMsg(ctx, sf));
  const ti = ctx.trackIdx, busName = String(ctx.trackName || ""), bus = ctx.track;
  if (!busName) throw new Error("name this track in Live first - the stems are routed to it by name");
  if ((setFaderInfo.infos || []).filter((t) => t.name === busName).length > 1) throw new Error(`two tracks are named "${busName}" - rename one in Live first (the stems are routed to it by name)`);
  const [inputWas, monWas] = await Promise.all([bus.get("current_input_routing").catch(() => null), bus.get("current_monitoring_state").catch(() => null)]);
  const roles = MAKE_ROLES.slice(0, n), names = roles.map((r) => `${r} ${busName}`), made = [], t0 = performance.now(), sel = selectedTrackNow();   // "Vocals TRACK A": the role first (the recogniser reads it), the bus after (two made decks never swap definitions)
  try {
    await addMadeTracks(ti + 1, names, busName, made);
    await undoStep(async () => { await bus.set("current_input_routing", "No Input"); await bus.set("current_monitoring_state", 0); });   // recorded: a recovery replays the bus too
    await selectTrackBack(sel);
  } catch (e) {
    console.error(`[stems] make deck ${i + 1}:`, e.message);
    await deleteMadeTracks(made).catch(() => {});
    if (typeof inputWas === "string") await bus.set("current_input_routing", inputWas).catch(() => {});
    if (Number.isInteger(monWas)) await bus.set("current_monitoring_state", monWas).catch(() => {});
    await sleepMs(300); await rebuildKeepingLoads();
    throw new Error(`Stem deck not made - ${e.message}; nothing was left in the set`);
  }
  await sleepMs(300);                                                 // Live reports each new track on its own
  const def = { first: names[0], firstIdx: ti + 1, n, names, parent: busName, made: { bus: busName, input: inputWas, monitor: monWas, devices: made.map((m) => m.devices || 0) } };
  appPrefs.stemDecks = [...(appPrefs.stemDecks || []), def];
  persistPrefs();
  await rebuildKeepingLoads();
  const now = madeDeckOf(busName);
  resaveDeckOrder();
  await reindexCopies().catch((e) => console.error("copies reindex:", e.message));
  scheduleSweep();
  if (library) library.invalidate();
  console.log(`deck ${i + 1} -> a stem deck of ${n} new tracks routed into "${busName}" (now deck ${now + 1}, ${(performance.now() - t0).toFixed(0)} ms)`);
  return { changed: true, deck: now };
}
// RESIZE A MADE STEM DECK to n tracks: more = new tracks after the last stem (the next roles), fewer = the last tracks go, only when they
// hold nothing of the DJ's (the same rule as Plain deck). The deck's shape changes, so a parked song leaves it (the sweep takes the
// copies); refused while it plays or loads. Never on a fader of the DJ's own tracks: the app adds and removes only what it made.
// TRAP: a prefs save can replace `appPrefs.stemDecks` with a parsed copy (the store's staleness merge), so a definition is found
// by CONTENT, never held by identity across a persistPrefs().
const sameDef = (a, b) => !!(a && b && (a === b || (a.made && b.made ? a.made.bus === b.made.bus : a.first === b.first && a.firstIdx === b.firstIdx && a.n === b.n)));
// THE BUS OF A MADE STEM DECK passes its stems only under Monitor In or Auto (docs/stems.md 1g). Read Off at a bind (a crash
// recovery, a set saved before the make, the DJ's undo), it goes back to In: the deck cannot play otherwise, and Plain deck is the
// way back. Turned Off by hand in Live while the deck exists: never overridden, said once in the status bar.
const BUS_PASSES = (v) => v === 0 || v === 1;
async function busMonitorHeal(i, bus) {
  const ctx = deckCtx[i]; if (!ctx) return;
  const [v, input] = await Promise.all([bus.get("current_monitoring_state").catch(() => null), bus.get("current_input_routing").catch(() => null)]);
  if (typeof input === "string" && input !== "No Input") await undoStep(() => bus.set("current_input_routing", "No Input")).catch(() => {});   // under In a real input would play the sound card into the deck
  if (!Number.isInteger(v) || BUS_PASSES(v)) return;
  ctx.busMonEchoUntil = Date.now() + 1500;
  const ok = await undoStep(() => bus.set("current_monitoring_state", 0)).then(() => true).catch(() => false);
  console.log(`[stems] deck ${i + 1}: the bus "${ctx.mixerTrackName}" read Monitor Off - ${ok ? "set back to In" : "could not set it (the deck is silent)"}`);
  if (!ok) broadcast({ t: "status", deck: i, kind: "warn", msg: `"${ctx.mixerTrackName}" has Monitor Off - the stem deck is silent until it is In or Auto` });
}
function busMonitorFromLive(i, v) {
  const ctx = deckCtx[i]; if (!ctx || Date.now() < (ctx.busMonEchoUntil || 0)) return;
  if (!BUS_PASSES(v)) broadcast({ t: "status", deck: i, kind: "warn", msg: `"${ctx.mixerTrackName}" has Monitor Off - the stem deck is silent until it is In or Auto` });
}
const madeDefOf = (bus) => (appPrefs.stemDecks || []).find((d) => d && d.made && d.made.bus === bus) || null;
const madeDeckOf = (bus) => deckCtx.findIndex((c) => c && c.stems && c.unit && c.unit.def && c.unit.def.made && c.unit.def.made.bus === bus);
async function resizeMadeDeckNow(i, n) {
  const ctx = deckCtx[i];
  if (!ctx || !ctx.stems) throw new Error(`deck ${i + 1} is not a stem deck`);
  const unitDef = ctx.unit && ctx.unit.def, made0 = unitDef && unitDef.made;
  if (!made0) throw new Error(`deck ${i + 1} plays tracks of yours - the app adds and removes only the stem tracks it made`);
  const def = madeDefOf(made0.bus) || unitDef, made = def.made;                  // the saved definition (the unit's may be an orphaned copy)
  if (!(n >= STEM_MIN && n <= STEM_MAX)) throw new Error(`a stem deck has ${STEM_MIN} to ${STEM_MAX} tracks`);
  const cur = ctx.stems.length;
  if (n === cur) return { changed: false, deck: i };
  const why = deckBusy(ctx, i); if (why) throw new Error(why);
  const busName = made.bus, t0 = performance.now();
  if (n < cur) {                                                              // refuse BEFORE the eject: a refused shrink once ejected the song and then kept the tracks
    const held = await madeTracksRemovable({ stems: ctx.stems.slice(n) }, { ...made, devices: (made.devices || []).slice(n) });
    if (held) throw new Error(`the stem tracks hold something of yours (${held}) - remove it in Live, or keep ${cur} stem tracks`);
  }
  if (!ctx.unloaded && ctx.loadedSlotIdx >= 0) await unloadDeck(i);          // a song on the old shape cannot ride the new one
  await stemsHome(ctx);
  if (n > cur) {
    const have = new Set(ctx.stems.map((s) => s.trackName));
    const names = MAKE_ROLES.map((r) => `${r} ${busName}`).filter((nm) => !have.has(nm)).slice(0, n - cur);
    if (names.length < n - cur) throw new Error(`no stem role left for ${n} tracks`);
    const added = [], sel = selectedTrackNow();
    try { await addMadeTracks(ctx.stems[cur - 1].trackIdx + 1, names, busName, added); await selectTrackBack(sel); }
    catch (e) {
      console.error(`[stems] resize deck ${i + 1}:`, e.message);
      await deleteMadeTracks(added).catch(() => {});
      await sleepMs(300); await rebuildKeepingLoads();
      throw new Error(`Stem tracks not added - ${e.message}; the deck is as it was`);
    }
    def.n = n; def.names = [...def.names, ...added.map((m) => m.name)]; made.devices = [...(made.devices || ctx.stems.map(() => 0)), ...added.map((m) => m.devices || 0)];
  } else {
    await sweepLeftovers().catch(() => {});                                   // the app's copies on the leaving tracks go first
    const going = ctx.stems.slice(n);
    const held = await madeTracksRemovable({ stems: going }, { ...made, devices: (made.devices || []).slice(n) });
    if (held) throw new Error(`the stem tracks hold something of yours (${held}) - remove it in Live, or keep ${cur} stem tracks`);
    const sel = selectedTrackNow();
    await deleteMadeTracks(going.map((s) => ({ id: s.track && s.track.raw ? s.track.raw.id : null, name: s.trackName })));
    if (!going.some((s) => trackIdOf(s.track) === sel)) await selectTrackBack(sel);
    for (const s of going) for (const k of [...appCopies.keys()]) if (k.startsWith(`${s.trackIdx}:`)) appCopies.delete(k);
    saveDiskCopies();
    def.n = n; def.names = def.names.slice(0, n); if (Array.isArray(made.devices)) made.devices = made.devices.slice(0, n); if (Array.isArray(def.roles)) def.roles = def.roles.slice(0, n);
  }
  if (def !== unitDef) Object.assign(unitDef, { n: def.n, names: def.names }, Array.isArray(def.roles) ? { roles: def.roles } : {});   // the deck's own copy follows, whichever the resolve reads
  persistPrefs();
  await sleepMs(300);
  await rebuildKeepingLoads();
  const now = madeDeckOf(busName);
  resaveDeckOrder();
  await reindexCopies().catch((e) => console.error("copies reindex:", e.message));
  scheduleSweep();
  if (library) library.invalidate();
  console.log(`deck ${i + 1} -> ${cur} to ${n} stem tracks routed into "${busName}" (now deck ${now + 1}, ${(performance.now() - t0).toFixed(0)} ms)`);
  return { changed: true, deck: now };
}
// The tracks this app made, by id from a FRESH list, highest index first (an index shifts as its neighbour goes).
async function deleteMadeTracks(made) {
  const ids = new Set(made.map((m) => m.id).filter((x) => x != null));
  if (!ids.size) return 0;
  let n = 0;
  for (;;) {
    const fresh = await ableton.song.get("tracks");
    let at = -1; for (let k = fresh.length - 1; k >= 0; k--) if (fresh[k].raw && ids.has(fresh[k].raw.id)) { at = k; break; }
    if (at < 0) break;
    await undoStep(() => ableton.song.deleteTrack(at)); ids.delete(fresh[at].raw.id); n++;
  }
  return n;
}
// Plain deck on a MADE stem deck: the stem tracks go only when they hold nothing of the DJ's (no clip once the app's copies are
// swept, no device, still routed into the bus); else they stay, the definition goes, and the deck says why.
async function madeTracksRemovable(ctx, made) {
  const per = await Promise.all(ctx.stems.map(async (s, k) => {
    const [slots, devices, out] = await Promise.all([s.track.get("clip_slots").catch(() => []), s.track.get("devices").catch(() => []), s.track.get("current_output_routing").catch(() => "")]);
    const has = await Promise.all(slots.map((sl) => sl.get("has_clip").catch(() => true)));
    const born = Array.isArray(made.devices) ? made.devices[k] || 0 : 0;                          // devices Live's default track came with are not the DJ's
    return { name: s.trackName, clips: has.filter((h, si) => h && !appCopies.has(`${s.trackIdx}:${si}`)).length, devices: Math.max(0, devices.length - born), routed: String(out) === made.bus };   // the app's own copies (a song still young for the sweep) go with the track
  }));
  const held = per.filter((p) => p.clips || p.devices || !p.routed);
  return held.length ? held.map((p) => `"${p.name}"${p.clips ? ` holds ${p.clips} clip${p.clips === 1 ? "" : "s"}` : p.devices ? ` holds ${p.devices} device${p.devices === 1 ? "" : "s"}` : " is routed elsewhere"}`).join(", ") : null;
}
async function setStemDeckNow(i, n, parent) {
  {
    i = i | 0; n = n | 0;
    const ctx = deckCtx[i];
    if (!ctx) throw new Error(`deck ${i + 1} is not available`);
    const busy = deckBusy;
    const defs = (appPrefs.stemDecks || []).filter((d) => !(ctx.unit && ctx.unit.def && sameDef(d, ctx.unit.def)));   // by content: a save may have copied the array under the unit
    let madeNote = null, keyId = null;                                  // the Live id of the track the changed deck follows: indices shift under a make or a delete
    if (n === 0) {
      if (!ctx.stems) return { changed: false };
      const why = busy(ctx, i); if (why) throw new Error(why);
      await stemsHome(ctx);
      const made = (ctx.unit && ctx.unit.def && ctx.unit.def.made) || null;   // the tracks go only when they hold nothing of the DJ's (madeTracksRemovable), in whatever set
      if (made) {                                                       // the app made these tracks: they go with the deck, or the deck stays (never a half state with the bus muted for its own clips)
        await sweepLeftovers().catch(() => {});                       // the app's copies on the stem tracks go first
        const held = await madeTracksRemovable(ctx, made);
        if (held) throw new Error(`the stem tracks hold something of yours (${held}) - remove it in Live, or keep the stem deck`);
        const bus = ctx.mixerTrack || songTracks[ctx.stems[0].trackIdx - 1] || null;   // the bus is the track right before the first stem, whatever it is called now
        keyId = bus && bus.raw ? bus.raw.id : null;
        let delErr = null; const sel = selectedTrackNow();
        try { await deleteMadeTracks(ctx.stems.map((s) => ({ id: s.track && s.track.raw ? s.track.raw.id : null, name: s.trackName }))); }
        catch (e) { delErr = e; }
        finally {                                                       // the bus goes back whatever happened above: a half-deleted run must never leave it muted for its own clips
          for (const s of ctx.stems) for (const k of [...appCopies.keys()]) if (k.startsWith(`${s.trackIdx}:`)) appCopies.delete(k);   // their copies went with them; the cells below shift up
          saveDiskCopies();
          if (bus) {
            if (typeof made.input === "string") await bus.set("current_input_routing", made.input).catch(() => {});
            if (Number.isInteger(made.monitor)) await bus.set("current_monitoring_state", made.monitor).catch(() => {});
          }
          if (!ctx.stems.some((s) => trackIdOf(s.track) === sel)) await selectTrackBack(sel);
        }
        await sleepMs(300);
        if (delErr) { appPrefs.stemDecks = defs; persistPrefs(); await rebuildKeepingLoads(); throw new Error(`some stem tracks could not be removed (${delErr.message}) - the bus "${made.bus}" plays its own clips again; remove the rest in Live`); }
        madeNote = `Deck ${i + 1} is a plain deck again - its ${ctx.stems.length} stem tracks were removed`;
      }
      else keyId = trackIdOf(ctx.stems[0].track);
      appPrefs.stemDecks = defs;
      if (ctx.unit && ctx.unit.def && ctx.unit.def.auto) appPrefs.stemAutoOff = [...(appPrefs.stemAutoOff || []), autoKey(ctx.stems.map((s) => s.trackName))].slice(-50);   // made plain by the DJ: never an auto stem deck again
    } else {
      if (!(n >= STEM_MIN && n <= STEM_MAX)) throw new Error(`a stem deck has ${STEM_MIN} to ${STEM_MAX} tracks`);
      if (ctx.stems && ctx.stems.length === n && (parent == null || parent === (ctx.unit.def.parent || ""))) return { changed: false };
      const p = audioTracks.findIndex((a) => a.idx === ctx.trackIdx);
      if (p < 0 || p + n > audioTracks.length) throw new Error(`deck ${i + 1} needs ${n} audio tracks starting with its own - the set has ${p < 0 ? 0 : audioTracks.length - p}`);
      const span = audioTracks.slice(p, p + n), mine = new Set(deckTrackIdxs(ctx));
      const why = busy(ctx, i); if (why) throw new Error(why);
      for (const a of span.slice(1)) {
        if (mine.has(a.idx)) continue;
        const k = deckCtx.findIndex((c) => c && deckTrackIdxs(c).includes(a.idx));
        if (k < 0) throw new Error(`track "${a.name}" is not a deck of its own (a stem deck's mixer strip?) - it cannot join a stem deck`);
        if (deckCtx[k].stems) throw new Error(`track "${a.name}" already plays on the stem deck of deck ${k + 1}`);
        const w = busy(deckCtx[k], k); if (w) throw new Error(w);
      }
      if (ctx.stems) await stemsHome(ctx);
      const was = ctx.unit && ctx.unit.def, roles = was && Array.isArray(was.roles) ? was.roles : null;   // the DJ's role picks stay with their tracks (by name)
      keyId = trackIdOf(span[0].track);
      appPrefs.stemDecks = [...defs, { first: span[0].name, firstIdx: span[0].idx, n, names: span.map((a) => a.name), ...(parent ? { parent: String(parent) } : was && was.parent && parent == null ? { parent: was.parent } : {}), ...(roles && roles.length ? { roles } : {}) }];
    }
    persistPrefs();
    await rebuildKeepingLoads();
    resaveDeckOrder();
    await reindexCopies().catch((e) => console.error("copies reindex:", e.message));
    scheduleSweep();                                                    // the copies a dissolved deck was parked on are spent now
    if (library) library.invalidate();
    const now = keyId != null ? deckOfTrackId(keyId) : -1;
    console.log(n ? `deck ${i + 1} -> a stem deck of ${n} tracks from "${ctx.trackName}" (now deck ${now + 1})` : `deck ${i + 1} -> a plain deck again${madeNote ? ` (${madeNote})` : ""}`);
    return { changed: true, deck: now };
  }
}

const trackIdOf = (t) => (t && t.raw && t.raw.id != null ? t.raw.id : null);
const deckOfTrackId = (id) => deckCtx.findIndex((c) => c && trackIdOf(c.stems ? c.stems[0].track : c.track) === id);   // a stem deck by its first stem, a plain deck by its track
// build one deck for a track + wire its track-level listeners.
async function addDeck(i, track, trackIdx = -1, unit = null) {
  const st = unit && unit.stems ? await openStems(i, unit) : null;           // STEM DECK: the N tracks behind one track / slot / clip surface
  if (st) track = st.track;
  // 6 independent gets in ONE parallel batch.
  const [name, colorRaw, slots, playingSlotIdx, solo, mutedViaSolo] = await Promise.all([
    track.get("name"),
    track.get("color").catch(() => null),
    st ? st.slots : track.get("clip_slots"),
    track.get("playing_slot_index").catch(() => -1),
    track.get("solo").catch(() => false),                // CUE state (Live's Solo doubles as PFL/cue)
    track.get("muted_via_solo").catch(() => false),      // true on a sibling => some track is soloing in plain Solo mode
  ]);
  let color; try { color = colorRaw == null ? "#39d0d8" : colorToHex(colorRaw); } catch { color = "#39d0d8"; }
  // loadedSlotIdx = the sticky loaded clip; pausedBeat = where a Pause froze it; lastPosBeat = the last REAL position (Live resets a stopped clip to 0);
  // stopMode = the stop in flight ("pause" | "stop" | "cue" | null); djLoop = active pad loop; djLoopSaved = the clip state to restore on exit.
  deckCtx[i] = { track, trackIdx, trackName: name, slots, name: st ? stemDeckName(unit) : name, color, clip: null, removePos: null, removeColor: null, removeWarp: null,   // trackIdx/trackName = WHICH Live track this deck slot follows (see audioTracks)
                 unit, stems: st ? st.stems : null, stemGaps: st ? st.gaps : null, mixerTrack: unit && unit.parent ? unit.parent.track : null, mixerTrackName: unit && unit.parent ? unit.parent.name : null,   // STEM DECK: the N stems, the rows with a gap, the mixer strip (the parent group or bus, else none)
                 removeTrackSlot: null, removeTrackColor: null, removeSolo: null, removeMuted: null, removeFired: null, lastSelfFireAt: 0,
                 solo: !!solo, mutedViaSolo: !!mutedViaSolo, warpTimer: null, playingSlotIdx, boundSlotIdx: -1,
                 loadedSlotIdx: playingSlotIdx >= 0 ? playingSlotIdx : -1, pausedBeat: null, lastPosBeat: 0, stopMode: null,
                 cueRelaunchAt: 0, cueStopPre: 0, stopSeq: 0,     // uninitialised, `undefined <= number` is false: the pre-queued-stop branch never matched on a first CUE tap
                 loadClaimAt: 0, loadClaimSlot: -1, loadClaimPrev: -1,   // an explicit load's claim on this deck (see loadClaimed): which slot it filled, which it moved off, when

                 djLoop: null, djLoopSaved: null, roll: null, slide: null, loopChain: null, loopOps: 0, loopEpoch: 0, loopSettleUntil: 0, loopGuard: null,   // loopChain/loopOps/loopEpoch = the per-deck loop-op queue; loopGuard = the escape watchdog's state
                 unloaded: false, unloadedFromSlot: -1 };
  const kept = rescanKeep && track.raw ? rescanKeep.get(track.raw.id) : null;
  if (kept && kept.n === (st ? st.stems.length : 0) && !(playingSlotIdx >= 0)) Object.assign(deckCtx[i], { loadedSlotIdx: kept.loaded, unloaded: kept.unloaded, unloadedFromSlot: kept.from, keepPark: kept.park });
  else if (!kept && !(playingSlotIdx >= 0)) await recallLoad(deckCtx[i]);   // a fresh build (a restart, or Live's): the load this track held
  const held = appPrefs.deckLoads && appPrefs.deckLoads[name];
  if (st && held && held.label && held.row === deckCtx[i].loadedSlotIdx) deckCtx[i].songLabel = held.label;   // the song's name, not its stem clip's
  if (kept && kept.carry && kept.n === (st ? st.stems.length : 0)) deckCtx[i].carry = kept.carry;   // the bind takes it over if the same clip comes back (bindDeck), else restores it
  const sameId = (a, b) => !!(a && b && a.raw && b.raw && a.raw.id != null && a.raw.id === b.raw.id);   // track handles are re-read per build: compare by Live id
  if (kept && kept.stems && st && kept.n === st.stems.length && kept.stems.every((w, k) => w && sameId(w.track, st.stems[k].track))) {   // the same stem deck again: its solo and own mutes ride through the rebuild
    kept.taken = true; st.stems.forEach((s, k) => { s.solo = kept.stems[k].solo; s.userMute = kept.stems[k].userMute; });
  } else if (st && st.stems.some((s) => s.mute && !s.userMute)) stemApplyMutes(i);   // a solo's mutes left by a crash go home (saveSoloMutes)
  decks[i] = { index: i, name: deckCtx[i].name, color, empty: true, reason: "loading" };
  await bindDeck(i);

  // Listener registrations in ONE parallel batch, after the first bind; handles assigned as each resolves (a partial failure stays removable).
  const listenerRegs = [];
  // follow clip launches on this track
  listenerRegs.push(track.addListener("playing_slot_index", (idx) => {
    const ctx = deckCtx[i]; if (!ctx) return;                  // torn down (rescan/teardown) between the notification and here
    if (ctx.stemResetRow != null && idx === ctx.stemResetRow) { ctx.stemResetRow = null; stemResetMutes(i); }   // a rolling stem load: the new song is heard now, its stems all play
    // A STALE RE-REPORT of the slot we just loaded over (loadClaimed) would undo the load: ignored inside that window only.
    if (idx >= 0 && idx === ctx.loadClaimPrev && loadClaimed(ctx)) return;
    ctx.playingSlotIdx = idx;
    if (ejectOwed.size) ejectLanded(ctx, idx);                 // an ejected clip's quantized stop just landed -> it goes home now
    // A clip PLAYING here -> the deck is loaded again. EXCEPTION: during an EJECT's stop Live re-reports the pending slot; ignore that slot. idx<0 drops the guard.
    if (idx >= 0) { if (!(ctx.unloaded && idx === ctx.unloadedFromSlot)) { ctx.loadedSlotIdx = idx; ctx.unloaded = false; } }
    else ctx.unloadedFromSlot = -1;
    bindDeck(i).then(() => recomputePlaying(i)).then(broadcastTick).then(() => scheduleSweep())
      .catch((e) => console.error(`deck ${i} rebind:`, e.message));
  }).then((h) => { deckCtx[i].removeTrackSlot = h; }));
  // EXTERNAL / MIDI triggers: fired_slot_index moves at trigger time, so rise the fill for launches/stops we didn't send (ours set lastSelfFireAt).
  listenerRegs.push(track.addListener("fired_slot_index", (idx) => {
      const ctx = deckCtx[i]; if (!ctx) return;
      if (Date.now() - (ctx.lastSelfFireAt || 0) < 600) return;       // we caused this fire -> already armed explicitly
      if (idx === -2) armDeck(i, "stop", null, "stop");               // external STOP queued -> red fill
      else if (idx >= 0) {
        if (live.playing[i]) armDeck(i, "swap", null);                // external launch while playing -> yellow countdown
        else armDeck(i, "launch", deckStartBeat(i));                  // external launch of a cued/stopped deck -> rise + freeze at the start marker
      }
    }).then((h) => { deckCtx[i].removeFired = h; })
      .catch((e) => console.error(`deck ${i} fired_slot_index not observable here: ${e.message}`)));
  // live re-tint when the TRACK color changes in Live (last colour change wins)
  listenerRegs.push(track.addListener("color", (c) => { const hex = colorToHex(c); deckCtx[i].color = hex; setDeckColor(i, hex); })
    .then((h) => { deckCtx[i].removeTrackColor = h; }));
  // CUE (headphones): track.solo lights the button; muted_via_solo reveals Solo-vs-Cue mode.
  listenerRegs.push(track.addListener("solo", (v) => { deckCtx[i].solo = !!v; broadcastCue(i); recomputeCueMode(); })
    .then((h) => { deckCtx[i].removeSolo = h; }));
  listenerRegs.push(track.addListener("muted_via_solo", (v) => { deckCtx[i].mutedViaSolo = !!v; recomputeCueMode(); })
    .then((h) => { deckCtx[i].removeMuted = h; }));
  for (const s of (st ? st.stems : [])) {                                      // STEM DECK: each stem's mute and level follow Live (own writes read as echoes)
    listenerRegs.push(s.track.addListener("mute", (v) => stemMuteFromLive(i, s.k, !!v)).then((h) => { s.removeMute = h; }).catch(() => {}));
    if (s.volParam) listenerRegs.push(s.volParam.addListener("value", (v) => stemVolFromLive(i, s.k, v)).then((h) => { s.removeVol = h; }).catch(() => {}));
  }
  const madeBus = st && unit && unit.def && unit.def.made && madeDefOf(unit.def.made.bus) ? deckCtx[i].mixerTrack : null;
  if (madeBus) {                                                                 // a MADE stem deck plays through its bus: Monitor Off there = a silent deck
    listenerRegs.push(busMonitorHeal(i, madeBus));
    listenerRegs.push(madeBus.addListener("current_monitoring_state", (v) => busMonitorFromLive(i, v)).then((h) => { deckCtx[i].removeBusMon = h; }).catch(() => {}));
  }
  await Promise.all(listenerRegs);
  brStart(i);                                                                  // BEAT REPEAT: the deck's devices, listeners only (not awaited: off the build path)
}

// ---- BEAT REPEAT OVERLAY (docs/stems.md 9, beat-repeat.js): every Beat Repeat on the deck's tracks, parent and racks, listener-only ----
// LIVE'S CLOCK ON EVERY EVENT: the script stamps each frame (ts = wall ms, pt = Live's precise ms) and the client emits "message"
// before it runs the listeners, so a listener reads the stamp of the event it is handling. Live events are timed by these, never
// by a fixed latency (4.1 needed 20 ms here, 5.x 10, a fit either way).
const bridgeMsg = { ts: 0, pt: null };
ableton.on("message", (d) => { bridgeMsg.ts = d.ts; bridgeMsg.pt = d.pt ?? null; });
const eventAgeMs = () => Math.min(30, Math.max(0, Date.now() - bridgeMsg.ts));   // the event being handled, since Live sent it
const brLabels = new Map();   // "Grid:7" -> "1/16": Live's labels are the same on every Beat Repeat
async function brLabel(p, nm, v) {
  const k = `${nm}:${v}`; if (brLabels.has(k)) return brLabels.get(k);
  const l = await p.sendCommand("str_for_value", [v]); brLabels.set(k, l); return l;
}
function brStart(i) {
  const ctx = deckCtx[i]; if (!ctx || ctx.brWatch) return;
  ctx.brWatch = makeBrWatch({
    tracks: async () => {
      const ts = ctx.stems ? ctx.stems.map((s) => s.track) : [ctx.track];
      let parent = ctx.mixerTrack || null;
      if (!parent) {
        const g = await ts[0].get("group_track").catch(() => null);
        if (g && g.raw && g.raw.id != null) parent = (songTracks || []).find((t) => t && t.raw && t.raw.id === g.raw.id) || null;
      }
      return parent ? [...ts, parent] : ts;
    },
    stemOf: (k) => (ctx.stems && k < ctx.stems.length ? k : null),                   // a stem's own track draws on that stem; the deck's track or parent on the whole deck
    makeDevice: (raw) => new LiveDevice(ableton, raw),
    sig: () => (decks[i] && decks[i].sigNum) || live.sig || 4,
    headAt: () => headNow(i) - (live.playing[i] ? eventAgeMs() * (live.tempo || 120) / 60000 : 0),   // the capture happened as Live sent the change
    songOffset: async () => { const t = await songTimeNow(); return headNow(i) - t; },
    now: tnow, eventClock: () => bridgeMsg.pt, tempo: () => live.tempo || 120, songQuant: () => quantGridBeats(live.sig || 4),
    songAt: async (tEv) => {                                                          // LOOPER: the song beat when Live sent the change, both stamps on Live's clock
      if (tEv == null) return null;
      const r = await ableton.song.sendCommand("song_time_js");
      return live.isPlaying ? r.beats - (r.pt - tEv) * (live.tempo || 120) / 60000 : r.beats;
    },
    linear: () => !!live.playing[i] && ctx.warping !== false,
    onState: () => { if (deckCtx[i] !== ctx) return; brDirty.add(i); if (!tickScheduled) { tickScheduled = true; setTimeout(flushTick, 0); } },   // a change goes out on the next turn, not a tick period later
    label: brLabel,
    log: (m) => diag.event("info", "deck", `deck ${i + 1} beat repeat: ${m}`),
  });
  ctx.brWatch.start();
}

// The deck units: saved stem decks resolved (name, then index), each one's mixer parent found and dropped from the rig.
let autoSeen = [];   // AUTO STEM DECKS the last build made (rescanTracks names them in the status bar)
async function stemDeckUnits(tracks) {
  let resolved = resolveStemDecks(audioTracks, appPrefs.stemDecks);
  // AUTO STEM DECKS (docs/stems.md 1e): a group of stem tracks is one stem deck, saved like any other so its roles and a Plain
  // deck stick. Re-derived from the set, so one that no longer resolves (another set, the group deleted) is dropped.
  const held = new Set(resolved.flatMap((r) => audioTracks.slice(r.start, r.start + r.n).map((a) => a.idx)));
  const autos = autoStemGroups(audioTracks, setFaderInfo.infos, setFaderInfo.faders, held, appPrefs.stemAutoOff);
  const took = new Set(resolved.map((r) => r.def)), stale = (appPrefs.stemDecks || []).filter((d) => d && d.auto && !took.has(d));
  autoSeen = autos;
  if (autos.length || stale.length) {
    appPrefs.stemDecks = [...(appPrefs.stemDecks || []).filter((d) => !stale.includes(d)), ...autos.map((g) => ({ first: g.names[0], firstIdx: g.firstIdx, n: g.names.length, names: g.names, auto: g.group }))];
    persistPrefs();
    if (autos.length) resolved = resolveStemDecks(audioTracks, appPrefs.stemDecks);
  }
  if (!resolved.length) return stemUnits(audioTracks, [], new Set());
  let healed = false;                                                   // a def follows its tracks: a rename or move today resolves by the names saved now
  for (const r of resolved) {
    const span = audioTracks.slice(r.start, r.start + r.n), names = span.map((a) => a.name), d = r.def;
    if (d.first !== span[0].name || d.firstIdx !== span[0].idx || JSON.stringify(d.names || null) !== JSON.stringify(names)) { d.first = span[0].name; d.firstIdx = span[0].idx; d.names = names; healed = true; }
  }
  if (healed) persistPrefs();
  const infos = setFaderInfo.infos;                                     // read by the rescan's one batch
  const hidden = new Set(), parentOf = new Map();
  for (const r of resolved) {
    const p = stemParent(audioTracks.slice(r.start, r.start + r.n).map((a) => infos[a.idx]), infos, r.def);
    if (p >= 0) { hidden.add(p); parentOf.set(r.def, { idx: p, name: infos[p].name, track: tracks[p] }); }
  }
  return stemUnits(audioTracks, resolved, hidden).map((u) => (u.stems ? { ...u, parent: parentOf.get(u.def) || null } : u));
}

// Read the track list and build a deck per AUDIO track (capped); MIDI and group tracks take no lane.
async function buildAllDecks() {
  rigReady = false;
  const tracks = await ableton.song.get("tracks");
  songTracks = tracks;                                   // the FULL list, so srcTrackIdx stays absolute
  // Classify tracks in ONE parallel batch; probes default to "show" on error (only a CONFIRMED MIDI/group is dropped).
  const tClass = TIMING ? performance.now() : 0;
  const flags = await Promise.all(tracks.map((t, idx) => Promise.all([
    t.get("has_midi_input").catch(() => false),
    t.get("is_foldable").catch(() => false),
    t.get("name").catch(() => ""),                       // names ride the same batch: the saved deck order is by track NAME
    t.get("current_output_routing").catch(() => ""),     // FADERS: who feeds whom (a bus is never a deck), same batch
    t.get("group_track").catch(() => null),
  ]).then(([midi, fold, name, out, gt]) => ({ idx, id: t.raw ? t.raw.id : null, name: String(name || ""), midi: !!midi, foldable: !!fold, out: String(out || ""), groupId: gt && gt.raw && gt.raw.id != null ? gt.raw.id : null,
    audio: !midi && !fold && String(name || "") !== LIB_TRACK_NAME && !POOL_TRACK_RE.test(String(name || "")) }))));   // the app's own tracks (Add to set: the library track and the stem pool) are never a deck
  setFaderInfo = { infos: flags, ...setFaders(flags) };
  if (TIMING) console.log(`[timing] rig classify: ${tracks.length} tracks in ${(performance.now() - tClass).toFixed(1)} ms`);
  audioTracks = tracks.map((track, idx) => ({ idx, name: flags[idx].name, track })).filter((_, idx) => flags[idx].audio && !setFaderInfo.buses.has(idx));   // a BUS (a track others send their output to) is a fader, never a deck
  trackNamesAt = { tracks, names: flags.map((f) => String(f.name || "")) };   // the show load finds the pool by these (a rescan follows every track change)
  watchPoolTracks(tracks, flags).catch((e) => console.error("pool watch:", e.message));
  deckUnits = await stemDeckUnits(tracks);                // STEM DECKS collapse their N tracks into one slot; their mixer parent leaves the rig
  trackCount = deckUnits.length;                         // the displayable deck count — drives the default lane count + the header title
  // Which track each SLOT follows, settled BEFORE the cap. A rebuild in the same set keeps every deck on its track (anchorDecks).
  // A set's first build: Live order with the auto stem decks after the DJ's tracks, then the saved per-slot choice. The saved
  // order is THIS set's only when every name it holds is here, or was here before this rebuild (a track the DJ just deleted);
  // another set that shares a few names keeps Live's order and the pref stays for the set it was made for.
  const savedOrder = Array.isArray(appPrefs.deckTracks) ? appPrefs.deckTracks : null;
  const here = new Set(deckUnits.map((u) => u.name)), known = new Set([...here, ...(lastRig || []).map((r) => r && r.name)]);
  const orderIsOurs = !!savedOrder && savedOrder.every((nm) => !nm || known.has(nm));
  if (savedOrder && !orderIsOurs && !buildAllDecks.saidOrder) { buildAllDecks.saidOrder = true; console.log("[decks] the saved deck order names tracks this set does not have - Live order (the order stays saved for its own set)"); }
  lastOrderOurs = orderIsOurs;
  const anchored = rigAnchor && anchorDecks(deckUnits.map((u) => ({ u, id: trackIdOf(u.track), members: u.stems ? u.stems.map((s) => trackIdOf(s.track)) : null })), rigAnchor);
  const isAuto = (u) => !!(u.def && u.def.auto);
  const ordered = anchored ? anchored.map((k) => k.u)
    : orderDecks([...deckUnits.filter((u) => !isAuto(u)), ...deckUnits.filter(isAuto)], orderIsOurs ? savedOrder.map((nm) => (nm && here.has(nm) ? nm : null)) : null, appPrefs.deckTrackNth);
  const nDecks = Math.min(MAX_DECKS, ordered.length);
  live.beat = new Array(nDecks).fill(0);               // size the per-deck clock arrays to the shown deck count
  live.beatTs = new Array(nDecks).fill(0);
  live.playing = new Array(nDecks).fill(false);
  // DENSE placeholders before the async build: an undefined hole serializes to null and crashes the renderer.
  const next = [];
  for (let i = 0; i < nDecks; i++) next[i] = { index: i, color: "#39d0d8", empty: true, reason: "loading" };
  decks = next;
  // Build every deck CONCURRENTLY (each touches only its own index).
  await Promise.all(ordered.slice(0, nDecks).map((a, i) => addDeck(i, a.track, a.idx, a).catch((e) => console.error(`deck ${i} build:`, e.message))));
  rigReady = liveConnected;
  if (mixer) await mixer.wire().catch((e) => console.error("mixer wire:", e.message));   // re-resolve the mixer's Live handles after the build (no-op until a mixer client connects)
}

// THE POOL NEVER PLAYS: a scene launched in Live fires the pool's muted clips too, and they would run to the end (N warped streams
// for nothing). One listener per pool track stops the slot the moment Live reports it playing. Re-armed by every build.
let poolWatch = [];
async function watchPoolTracks(tracks, flags) {
  const old = poolWatch; poolWatch = [];
  for (const r of old) { try { await r(); } catch {} }
  for (let idx = 0; idx < tracks.length; idx++) {
    if (!POOL_TRACK_RE.test(flags[idx].name)) continue;
    const t = tracks[idx];
    try {
      t.set("arm", false).catch(() => {});                              // a pool track from before today's build may still be armed (Live arms an inserted track; REC would record onto it)
      poolWatch.push(await t.addListener("playing_slot_index", (v) => { if (v >= 0) t.get("clip_slots").then((slots) => slots[v] && slots[v].stop()).catch(() => {}); }));   // the slots read at the event: Prepare adds scenes without a rebuild
    } catch (e) { console.error(`pool watch "${flags[idx].name}":`, e.message); }
  }
}
// drop every per-deck + per-track listener and clear deck state, so a rescan rebuilds cleanly (no leaked listeners)
async function teardownDecks() {
  const pw = poolWatch; poolWatch = [];
  for (const r of pw) { try { await r(); } catch {} }
  if (mixer) await mixer.teardown().catch((e) => console.error("mixer teardown:", e?.message || e));   // drop the mixer's observers first; a timed-out removal must not reject teardownDecks
  for (const ctx of deckCtx) if (ctx) await teardownDeck(ctx);
  deckCtx.length = 0;
}
// ONE deck's teardown (also assignDeckTrack). Never touches Live's audio; only our listeners and edits go home.
async function teardownDeck(ctx) {
  ctx.torn = true;                                                // THE LAUNCH: no new job on a deck going away
  clearTimeout(ctx.warpTimer);
  if (ctx.cuePendingFire) { clearTimeout(ctx.cuePendingFire.timer); ctx.cuePendingFire = null; }   // a pending cue commit must not fire into a torn-down deck
  clearTimeout(ctx.stopWatch);                                    // ...nor a stop watchdog (the seq guard already no-ops it, but the timer would outlive the deck)
  if (ctx.brWatch) { await ctx.brWatch.stop().catch(() => {}); ctx.brWatch = null; }   // BEAT REPEAT: every device listener
  if (ctx.launchJob || ctx.launchTouched) await launchQuiesce(ctx);   // THE LAUNCH: a waiting job would fire the old deck on its line
  const di = deckCtx.indexOf(ctx), playing = di >= 0 && !!live.playing[di];
  const keep = rescanKeep && ctx.track && ctx.track.raw ? rescanKeep.get(ctx.track.raw.id) : null;
  if (keep && ctx.clip && ctx.clip.raw) keep.carry = carryOf(ctx, playing);   // a rebuild: the same clip binds again and takes this over; else it goes home after the build
  else { loopTimersCancel(ctx); await restoreBoundClip(ctx, { playing }); }   // return any launchAt-moved cue AND the normalized launch config home before we drop the deck (a playing clip: only what is not heard); a carried loop keeps its waiting slip exit, whose timer runs on the rebuilt deck
  for (const k of ["removePos", "removeColor", "removeWarp", "removeMode", "removePitchC", "removePitchF", "removeTrackSlot", "removeTrackColor", "removeSolo", "removeMuted", "removeFired", "removeBusMon"]) {
    if (ctx[k]) { try { await ctx[k](); } catch {} ctx[k] = null; }
  }
  if (ctx.stems) {                                                // STEM DECK: an app-side solo goes home (a rebuild carries it instead: another deck's change must not be heard here), then the per-stem listeners
    if (!rescanKeep) await stemsHome(ctx);
    for (const s of ctx.stems) for (const k of ["removeMute", "removeVol"]) if (s[k]) { try { await s[k](); } catch {} s[k] = null; }
  }
}

// The Live tracks a deck can follow (right-click menu): every audio track, with the slot holding it.
function liveTrackList() {
  return deckUnits.map((a) => ({ idx: a.idx, name: a.name, deck: deckCtx.findIndex((c) => c && c.trackIdx === a.idx), ...(a.stems ? { stems: a.stems.length } : {}) }));   // a stem deck is ONE entry (its leader); its other tracks and its mixer parent are not offered
}
// Each menu open re-reads routing behind its answer (~25 ms); a changed set of buses rescans the rig.
async function refreshFaderInfo() {
  const tracks = songTracks.length ? songTracks : null; if (!tracks || !liveConnected) return;
  const prev = setFaderInfo.infos;
  if (prev.length !== tracks.length) return;
  const got = await Promise.all(tracks.map((t) => Promise.all([t.get("current_output_routing").catch(() => ""), t.get("name").catch(() => "")])));
  const infos = prev.map((x, idx) => ({ ...x, out: String(got[idx][0] || ""), name: String(got[idx][1] || "") }));
  const next = setFaders(infos), was = [...setFaderInfo.buses].sort().join(), now = [...next.buses].sort().join();
  setFaderInfo = { infos, ...next };
  if (was !== now) rescanTracks().catch((e) => console.error("rescan after a routing change:", e.message));
}
// FADERS a stem deck can be made from: a group or bus with 2-8 consecutive audio feeders. deck = slot of the first; on = already exactly this.
function faderList() {
  const pos = new Map(audioTracks.map((a, p) => [a.idx, p]));
  return setFaderInfo.faders.filter((f) => f.members.every((m) => pos.has(m)) && f.members.every((m, q) => q === 0 || pos.get(m) === pos.get(f.members[0]) + q)).map((f) => {
    const deck = deckCtx.findIndex((c) => c && deckTrackIdxs(c).includes(f.members[0]));
    const c = deck >= 0 ? deckCtx[deck] : null;
    return { name: f.name, kind: f.kind, first: f.members[0], n: f.members.length, members: f.members, deck,
      on: !!(c && c.stems && c.stems.length === f.members.length && c.stems[0].trackIdx === f.members[0]) };
  });
}
// What rides every deck frame beside the built deck: its Live track, SLIP, the Beat Repeat overlay.
function deckLive(i) { const c = deckCtx[i]; return { liveTrack: liveTrackOf(i), slip: slipOn(i), br: c && c.brWatch ? c.brWatch.state : null }; }
function liveTrackOf(i) { const c = deckCtx[i]; return c && c.track ? { idx: c.trackIdx, name: c.trackName, ...(c.stems ? { stems: c.stems.map((s) => ({ idx: s.trackIdx, name: s.trackName, role: s.role, roleSrc: s.roleSrc })), parent: c.mixerTrackName, made: !!(c.unit && c.unit.def && c.unit.def.made) } : {}) } : null; }   // made: the app added these stem tracks (Plain deck removes them)
// Point deck slot i at audio track trackIdx. A track held by deck j SWAPS; only affected slots rebuild; Live's audio is never touched.
// Refused mid-load or under a DJ loop. Serialized on the rescan chain; order persists as names (prefs.deckTracks).
// Tear down and build the given slots [slot, track, trackIdx, unit] (a null track = left empty). A start_marker write under a playing
// head is ignored by Live, so the clips' state rides as in a full rebuild (8e).
async function rebuildSlots(jobs) {
  let keep = rescanKeep = keepOf(jobs.map(([k]) => deckCtx[k]));
  try {
    for (const [k] of jobs) { if (deckCtx[k]) await teardownDeck(deckCtx[k]); deckCtx[k] = null; decks[k] = { index: k, color: "#39d0d8", empty: true, reason: "loading" }; }
    await Promise.all(jobs.map(([k, track, idx, unit]) => (track ? addDeck(k, track, idx, unit) : Promise.resolve()).catch((e) => console.error(`deck ${k} reassign:`, e.message))));
  } finally { keep = rescanKeep; rescanKeep = null; }
  await keepSettle(keep);
}
function assignDeckTrack(i, trackIdx) {
  const run = rescanChain.catch(() => {}).then(async () => {
    i = i | 0; trackIdx = trackIdx | 0;
    if (!(i >= 0 && i < deckCtx.length) || !deckCtx[i]) throw new Error(`deck ${i + 1} is not available`);
    const entry = deckUnits.find((a) => a.idx === trackIdx);
    if (!entry) throw new Error(audioTracks.some((a) => a.idx === trackIdx) ? "that track plays on a stem deck (or is its mixer strip) - pick the stem deck itself" : "that track is not an audio track of this set - hit Refresh if it was just added");
    const plan = planAssign(deckCtx.map((c) => (c ? c.trackIdx : null)), i, trackIdx);
    if (!plan.changed) return { changed: false };
    const j = plan.j;
    const busy = (k) => { const c = deckCtx[k]; if (!c) return null; if (c.loading) return `deck ${k + 1} is still loading`; if (c.djLoop) return `deck ${k + 1} is in a loop - exit it first`; return null; };
    const why = busy(i) || (j >= 0 ? busy(j) : null);
    if (why) throw new Error(why);
    const oldEntry = deckUnits.find((a) => a.idx === deckCtx[i].trackIdx) || null;
    const jobs = [[i, entry]];
    if (j >= 0) jobs.push([j, oldEntry]);
    await rebuildSlots(jobs.map(([k, a]) => [k, a && a.track, a && a.idx, a]));
    for (const [k] of jobs) recomputePlaying(k);
    saveDeckOrder(true);
    if (mixer) await mixer.wire().catch((e) => console.error("mixer wire:", e.message));   // strips follow the new tracks (racks, sends, meters)
    if (library) library.invalidate();
    console.log(`deck ${i + 1} -> track ${trackIdx + 1} "${entry.name}"${j >= 0 ? ` (swapped with deck ${j + 1})` : ""}`);
    return { changed: true, i, j };
  });
  rescanChain = run.catch(() => {});
  return run;
}

// Track-list signature by LOM id: unchanged on a same-set reconnect, new for a different set (gates the Library rescan).
const trackSig = () => songTracks.map((t) => t?.raw?.id ?? "").join(",");

// Re-scan tracks and rebuild all decks. SERIALIZED on a promise chain, so "reload" never goes out mid-build.
let rescanChain = Promise.resolve();
// A rebuild keeps each parked deck's load (a rebuilt deck takes only a PLAYING row).
let rescanKeep = null;
let probeOrphan = null;   // dev probe: the slot `orphan` emptied, for `adopt`
let lastRig = null;     // per slot before the last rebuild { id, members, name }: a saved deck order whose names were all here or there is THIS set's (buildAllDecks)
let rigAnchor = null;   // the same, only while a rebuild runs: its decks stay on their tracks (a set's first build has none)
const rigNow = () => deckCtx.map((c) => (c && c.track ? { id: trackIdOf(c.track), members: c.stems ? c.stems.map((s) => trackIdOf(s.track)) : null, name: c.trackName } : null));
async function rebuildKeepingLoads(build = buildAllDecks) {
  const inFlight = deckCtx.filter((c) => c && c.loading && c.loadGate).map((c) => c.loadGate.catch(() => {}));   // a load mid-way (a direct stem load is 2-6 s) finishes on its deck first, or the copies it lands would be orphaned
  if (inFlight.length) await Promise.race([Promise.all(inFlight), sleepMs(12000)]);
  lastRig = rigAnchor = rigNow();
  rescanKeep = keepOf(deckCtx);
  await teardownDecks();
  let keep = rescanKeep;
  try { await build(); } finally { keep = rescanKeep; rescanKeep = null; rigAnchor = null; }
  await keepSettle(keep);
}
function keepOf(ctxs) {
  return new Map(ctxs.filter((c) => c && c.track && c.track.raw).map((c) => [c.track.raw.id, { loaded: c.loadedSlotIdx, unloaded: c.unloaded, from: c.unloadedFromSlot, n: c.stems ? c.stems.length : 0,
    park: c.pausedBeat != null && !live.playing[deckCtx.indexOf(c)] ? { beat: c.pausedBeat, row: c.boundSlotIdx, cue: c.tempCueBeat ?? null } : null,   // a parked deck keeps its needle and its CUE point
    stems: c.stems ? c.stems.map((s) => ({ track: s.track, solo: s.solo, mute: s.mute, userMute: s.userMute })) : null }]));   // a stem deck's solo rides through (teardown skips stemsHome under a rebuild); teardown adds `carry` (the bound clip's state)
}
async function keepSettle(keep) {
  for (const k of keep.values()) {
    if (k.carry && !k.carry.taken) await restoreCarried(k.carry);       // the clip did not bind again: what the app wrote on it goes home (a playing one: only what is not heard)
    if (!k.stems || k.taken || !k.stems.some((s) => s.solo)) continue;   // a stem deck that did not come back in the same shape: the mutes its solo made go home now
    await Promise.all(k.stems.map((s) => (s.mute !== s.userMute ? s.track.set("mute", s.userMute).catch(() => {}) : null)));
  }
  saveSoloMutes();
}
let lastOrderOurs = false;     // buildAllDecks applied the saved order (this set's): a rig change may re-save it from the built names
// Live RENUMBERS an auto-named track ("7-Kick" becomes "11-Kick") when tracks are inserted before it: the order saved by name must
// follow, so after a change the app makes it is saved again from the names the build read.
function resaveDeckOrder() { if (lastOrderOurs) saveDeckOrder(false); }
// The per-slot track NAMES, and beside them each track's rank among its name (two tracks called "Audio" stay apart).
function saveDeckOrder(force) {
  const names = deckCtx.map((c) => (c ? c.trackName : null));
  const nth = deckCtx.map((c) => (c ? nameRank(deckUnits, { idx: c.trackIdx, name: c.trackName }) : null));
  if (!force && JSON.stringify(names) === JSON.stringify(appPrefs.deckTracks) && JSON.stringify(nth) === JSON.stringify(appPrefs.deckTrackNth)) return;
  appPrefs.deckTracks = names; appPrefs.deckTrackNth = nth; persistPrefs();
}
// After a change in Live: the first deck now on another track says so, and a new auto stem deck names itself (status bar).
// Nothing when no deck kept its track (another set: every deck changes).
function rigMovedNote(before) {
  const after = rigNow(), msgs = [];
  if (!before.some((b) => b && after.some((a) => a && a.id === b.id))) return;
  const moved = before.map((b, k) => (b && after[k] && after[k].id !== b.id ? k : -1)).filter((k) => k >= 0);
  if (moved.length) msgs.push(`Deck ${moved[0] + 1} now follows "${after[moved[0]].name}" (was "${before[moved[0]].name}")${moved.length > 1 ? `, ${moved.length - 1} more deck${moved.length > 2 ? "s" : ""} after it` : ""}`);
  for (const g of autoSeen) {
    const k = deckCtx.findIndex((c) => c && c.stems && c.stems[0].trackName === g.names[0]);
    if (k >= 0 && !moved.includes(k)) msgs.push(`"${g.group}" plays as one stem deck, Deck ${k + 1}`);
  }
  if (msgs.length) broadcast({ t: "status", msg: msgs.join(". "), kind: "hint" });
}
let rescanQueued = null;       // a burst of track events (the app or the DJ adding several tracks) = ONE pending rescan, never one rebuild per event
let rescanForced = false;      // someone asked for the queued rescan outright (a routing change keeps the track list): it rebuilds whatever the list says
// ifChanged = the tracks listener: a change the app made has already rebuilt from this very list, and a second rebuild flashes every deck.
// Resolves true when it rebuilt.
function rescanTracks(ifChanged = false) {
  if (!ifChanged) rescanForced = true;
  if (rescanQueued) return rescanQueued;
  const run = rescanChain.catch(() => {}).then(async () => {
    rescanQueued = null;
    const force = rescanForced; rescanForced = false;
    if (!force && (await ableton.song.get("tracks")).map((t) => t?.raw?.id ?? "").join(",") === trackSig()) return false;
    const before = rigNow();
    await rebuildKeepingLoads();
    resaveDeckOrder();                                               // this set's saved order follows what the build kept
    rigMovedNote(before);
    await reindexCopies().catch((e) => console.error("copies reindex:", e.message));   // a moved track shifted the copies' cells: re-file them before the scan reads them
    if (library) library.invalidate();                              // tracks changed -> next /api/library re-scans
    console.log(`rescan: ${trackCount} tracks -> ${decks.length} decks`);
    return true;
  });
  rescanQueued = run; rescanChain = run;
  return run;
}

async function setup() {
  // 8 leading gets in ONE parallel batch; tempo/is_playing stay uncaught (a dead bridge fails setup and re-runs on reconnect).
  const [tempo, isPlaying, quantization, sig, record, scenes, selTrack, selScene, songFile] = await Promise.all([
    ableton.song.get("tempo"),
    ableton.song.get("is_playing"),
    ableton.song.get("clip_trigger_quantization").catch(() => "q_bar"),
    ableton.song.get("signature_numerator").catch(() => 4),   // global time-signature numerator -> beats-per-bar for the launch-boundary countdown
    ableton.song.get("record_mode").catch(() => 0),           // 1 = Live's Arrangement Record armed -> the header REC light shows it, and follows a toggle in Live too
    ableton.song.get("scenes").catch(() => []),
    ableton.song.view.get("selected_track").catch(() => null),
    ableton.song.view.get("selected_scene").catch(() => null),
    ableton.song.get("file_path").catch(() => null),                // WHICH SET this is: copy records are stamped with it (diskcopies.json)
  ]);
  liveSongFile = typeof songFile === "string" ? songFile : "";
  live.tempo = tempo; live.isPlaying = isPlaying; live.quantization = quantization; live.sig = sig; live.record = !!record;
  // scene id -> index, then seed the selection (pickClip reads it in buildAllDecks)
  scenes.forEach((s, idx) => { if (s.raw?.id != null) sceneIdxById.set(s.raw.id, idx); });
  selectedTrackId = selTrack?.raw?.id ?? null;
  selectedSceneIdx = selScene?.raw?.id != null ? (sceneIdxById.get(selScene.raw.id) ?? -1) : -1;

  await buildAllDecks();
  // No startup sweep: the registry of our copies starts empty.

  // song-level listeners are wired ONCE (they read deckCtx.length at call time).
  // tracks added/removed -> rebuild + refetch (skipped if this Live can't observe tracks); selection -> re-evaluate every deck.
  const reselect = () => {
    for (let i = 0; i < deckCtx.length; i++)
      bindDeck(i).catch((e) => console.error(`deck ${i} reselect:`, e.message));
  };
  // All song-level registrations in ONE parallel batch; optional ones catch, core ones fail setup().
  await Promise.all([
    ableton.song.addListener("tracks", () => {
      copiesShiftedAt = Date.now();                                  // cells may have shifted: no copy learns its clip from a cell until it is re-filed
      rescanTracks(true).then((rebuilt) => { if (rebuilt) for (const ws of wsClients) { try { ws.send(JSON.stringify({ t: "reload" })); } catch {} } })
        .catch((e) => console.error("tracks-change rescan:", e.message));
    }).catch((e) => console.error("tracks listener not available:", e.message)),
    ableton.song.addListener("scenes", () => { copiesShiftedAt = Date.now(); reindexCopiesSoon(); }).catch(() => {}),   // a scene inserted or deleted shifts every cell below it: the app's copies are re-filed by their clips
    ableton.song.addListener("tempo", (t) => { slipRetempo(t); live.tempo = t; broadcastTick(); cueReschedulePendings().catch(() => {}); }),
    ableton.song.addListener("clip_trigger_quantization", (q) => { const own = noQuantEcho(q); live.quantization = q; launchRequant(q); if (own) return; broadcastTick(); cueReschedulePendings().catch(() => {}); }),   // push the snap grid live and move pending cue commits; withNoQuant's own drop is NOT a SNAP gesture (see withNoQuant)
    ableton.song.addListener("record_mode", (v) => { live.record = !!v; broadcastTick(); }).catch(() => {}),     // mirror Live's Arrangement Record -> the header REC light
    ableton.song.addListener("signature_numerator", (n) => { live.sig = n || 4; }).catch(() => {}),              // keep beats-per-bar current for the boundary countdown
    ableton.song.addListener("is_playing", (p) => {
      live.isPlaying = p;
      for (let i = 0; i < deckCtx.length; i++) recomputePlaying(i);
      broadcastTick();
      // On a GLOBAL transport stop, re-probe Solo/Cue mode (throttled): the only silent moment, and a mode switch has no LOM signal.
      if (!p && Date.now() - lastProbeAt > 5000) { lastProbeAt = Date.now(); detectCueMode(); }
    }),
    ableton.song.view.addListener("selected_track", (t) => {
      selectedTrackId = t?.raw?.id ?? null;
      if (!rigChanging) reselect();                                  // a stem deck being made moves Live's selection onto each new track: the rebuild binds once, after the selection went back
    }),
    ableton.song.view.addListener("selected_scene", (s) => {
      selectedSceneIdx = s?.raw?.id != null ? (sceneIdxById.get(s.raw.id) ?? -1) : -1; reselect();
    }),
  ]);

  // Probe Solo vs Cue once (stopped-only, silent). NOT awaited: ~190 ms, and cueMode is seeded from cuemode.json.
  detectCueMode();
  console.log("Setup complete: decks bound, listeners wired.");
}

// ---------- broadcast ----------
// Ticks coalesce into one ~30 Hz send (TICK_MS) however many decks play; values are read at flush time.
let tickScheduled = false;
const brDirty = new Set();   // decks whose Beat Repeat overlay changed since the last tick
function broadcastTick() { if (!tickScheduled) { tickScheduled = true; setTimeout(flushTick, TICK_MS); } }
function flushTick() {
  tickScheduled = false;
  diag.noteTick();   // realtime data is flowing -> the bridge is genuinely live (stale-detector freshness)
  // age[i] = ms since deck i's position was SAMPLED; the client anchors its DLL at (arrival - age). Capped.
  const _now = tnow();
  const age = live.beat.map((_, i) => { const ts = live.beatTs[i]; return ts ? Math.min(250, Math.max(0, Math.round(_now - ts))) : 0; });
  // ts = server send time; with the clksync offset the client subtracts this tick's wire delay too.
  let vh = null;                                                 // SLIP: the virtual head of every slipping deck, at this send time (absent when none slips)
  for (let i = 0; i < deckCtx.length; i++) { const c = deckCtx[i]; if (c && c.vh && c.djLoop) (vh || (vh = new Array(live.beat.length).fill(null)))[i] = +vhAt(c.vh, _now).toFixed(4); }
  let br = null;                                                 // BEAT REPEAT: overlay changes only, once each
  if (brDirty.size) { br = {}; for (const i of brDirty) { const c = deckCtx[i]; br[i] = c && c.brWatch ? c.brWatch.state : null; } brDirty.clear(); }
  const msg = JSON.stringify({ t: "tick", ts: +_now.toFixed(1), beat: live.beat, age, playing: live.playing, tempo: live.tempo, isPlaying: live.isPlaying, q: live.quantization, record: live.record, ...(live.gridWrite != null ? { gw: live.gridWrite ? 1 : 0 } : {}), ...(vh ? { vh } : {}), ...(br ? { br } : {}), ...(mixer ? mixer.tickPayload() : {}) });   // mixer meters ride THIS tick (gated to >= 1 mixer client); gw = beatgrid-write capability
  for (const ws of wsClients) { try { ws.send(msg); } catch {} }
}
// Bridge-state push, independent of ticks (a silent bridge sends none): tells the LIVE pill why it is grey.
function broadcastHealth() {
  const msg = JSON.stringify({ t: "health", bridge: liveConnected });
  for (const ws of wsClients) { try { ws.send(msg); } catch {} }
}
function broadcastDeck(i, keepClock) {
  const msg = JSON.stringify({ t: "deck", index: i, deck: decks[i] ? { ...decks[i], ...deckLive(i) } : decks[i], keepClock: !!keepClock });
  // FAT message (337 KB-1.55 MB): only ui-hello'd APP WINDOWS get t:"deck"; module sockets used to JSON.parse it all on the main thread.
  for (const ws of wsClients) { if (!ws.uiClient) continue; try { ws.send(msg); } catch {} }
}
// lightweight colour update (no waveform rebuild on the wire)
function setDeckColor(i, color) {
  if (!decks[i] || decks[i].color === color) return;
  decks[i].color = color;
  const msg = JSON.stringify({ t: "color", index: i, color });
  for (const ws of wsClients) { try { ws.send(msg); } catch {} }
}

// Live's launch quantization enum -> grid size in beats (a bar = signature numerator)
function quantGridBeats(sig) {
  switch (live.quantization) {
    case "q_no_q": return 0;                                                  // None -> precise, no snap
    case "q_8_bars": return 8 * sig; case "q_4_bars": return 4 * sig; case "q_2_bars": return 2 * sig; case "q_bar": return sig;
    case "q_half": return 2; case "q_half_triplet": return 4 / 3; case "q_quarter": return 1; case "q_quarter_triplet": return 2 / 3;
    case "q_eight": return 0.5; case "q_eight_triplet": return 1 / 3; case "q_sixtenth": return 0.25; case "q_sixtenth_triplet": return 1 / 6; case "q_thirtytwoth": return 0.125;
    default: return sig;                                                      // unknown -> snap to 1 bar
  }
}

function broadcast(obj) { const msg = JSON.stringify(obj); for (const ws of wsClients) { try { ws.send(msg); } catch {} } }

// ---------- armed-transition fills (the rising bar) ----------
// Beats from the global transport to the next launch boundary (ceil(t / grid) * grid, as Live uses); 0 = lands instantly.
// The song time NOW: Live's main thread sees it move once per audio buffer (43 ms steps at 2048); THE LAUNCH's script runs it on.
async function songTimeNow() { return live.launch ? (await ableton.song.sendCommand("song_time_js")).est : ableton.song.get("current_song_time"); }
async function beatsToBoundary() {
  if (!live.isPlaying) return 0;                                  // stopped transport -> a launch starts it immediately
  const g = quantGridBeats(live.sig || 4);
  if (g <= 0) return 0;                                           // quantization Off -> instant, no countdown
  let t; try { t = await songTimeNow(); } catch { return 0; }
  if (t == null || !isFinite(t)) return 0;
  return Math.max(0, Math.ceil((t + 1e-4) / g) * g - t);
}
// A quantized transition is pending on deck i: "launch" (yellow, frozen at landingBeat), "stop" (red, mode says which), "swap" (yellow over the outgoing wave).
// Skipped when the landing is instant (a 0 ms fill just flashes).
async function armDeck(i, kind, landingBeat, mode) {
  if (!decks[i] || decks[i].empty) return;
  const beatsLeft = await beatsToBoundary();
  if (beatsLeft < 1e-3) return;
  const fillMs = live.tempo > 0 ? beatsLeft * 60 / live.tempo * 1000 : 0;
  broadcast({ t: "arm", index: i, kind, landingBeat: (landingBeat != null ? landingBeat : null), fillMs, mode: mode || null });
}

// ---------- cue (headphones = track.solo in Live's Cue/PFL mode) ----------
function broadcastCue(i) {
  const on = !!(deckCtx[i] && deckCtx[i].solo);
  if (decks[i]) decks[i].cue = on;
  broadcast({ t: "cue", index: i, on });
}
function broadcastCueMode() { broadcast({ t: "cuemode", mode: cueMode }); }
// Solo-vs-Cue from observed tracks: a solo that mutes a sibling = SOLO mode (hide buttons); none muted = CUE; nothing soloed = keep last.
function recomputeCueMode() {
  const cs = deckCtx.filter((c) => c && c.track);
  const anyMuted = cs.some((c) => c.mutedViaSolo);
  const anySolo = cs.some((c) => c.solo);
  let mode = cueMode;
  if (anyMuted) mode = "solo";
  else if (anySolo) mode = "cue";
  // self-correct: a cue-ON click that mutes the mix (Solo mode) is undone; this app doesn't do solo.
  if (mode === "solo" && lastCue && Date.now() - lastCue.t < 1500) {
    const ctx = deckCtx[lastCue.i];
    if (ctx && ctx.track && ctx.solo) ctx.track.set("solo", false).catch(() => {});
  }
  if (mode !== cueMode) { cueMode = mode; broadcastCueMode(); persistCueMode(); }
}
// One-time Solo/Cue probe (no direct LOM read): solo a track, see if a sibling mutes. Stopped transport only.
async function detectCueMode() {
  try {
    if (live.isPlaying) return;
    lastProbeAt = Date.now();
    const a = deckCtx.find((c) => c && c.track);
    const b = deckCtx.find((c) => c && c.track && c !== a);
    if (!a || !b) return;
    const before = a.solo;
    await a.track.set("solo", true);
    await new Promise((r) => setTimeout(r, 140));
    const muted = await b.track.get("muted_via_solo").catch(() => false);
    await a.track.set("solo", before);                                    // revert — never leave a probe-solo behind
    const mode = muted ? "solo" : "cue";
    if (mode !== cueMode) { cueMode = mode; broadcastCueMode(); }
    persistCueMode();                                                      // remembered so a mid-set rebuild restores it
    console.log(`cue/solo mode: ${mode}`);
  } catch (e) { console.error("cue mode detect:", e.message); }
}
// headphones button -> toggle track.solo (= cue/PFL); the listener echoes it.
async function cueDeck(i, on) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.track) return;
  if (on) lastCue = { i, t: Date.now() };
  try { await ctx.track.set("solo", !!on); } catch (e) { console.error(`deck ${i} cue:`, e.message); }
}

// UNWARPED-clip physics (Live 12, docs/transport-cue.md):
//   - scrub() and movePlayingPos() are silent NO-OPS: never route unwarped decks to them.
//   - start_marker is READ-ONLY; loop_start is writable (seconds), DRAGS start_marker, and fire() launches there.
//   - writing looping=true FORCES WARP ON and reinterprets the braces as beats. NEVER write looping unwarped.
// Park/seek/cue/resume work; nudge, beat-jump, loops, rolls and the beatgrid refuse.
function refuseUnwarped(i, msg) {
  const ctx = deckCtx[i];
  if (!ctx || ctx.warping !== false) return false;
  broadcast({ t: "status", msg, kind: "hint" });
  return true;
}

// Jump a PLAYING deck to fraction [0,1], QUANTIZED via clip.scrub (absolute, song-grid snapped, phase-locked). Target snapped to a clip bar first.
// A self-timed movePlayingPos here broke alignment (a relative shift keeps the old phase offset).
async function seekDeck(i, frac, quantize = true) {
  const d = decks[i], ctx = deckCtx[i];
  if (!d || d.empty || !ctx || !ctx.clip || !live.playing[i]) return;        // stopped decks set the start marker, not seek
  if (ctx.slipExit && ctx.slipExit.phase !== "wait") { await slipYield(i); if (deckCtx[i] !== ctx || !live.playing[i]) return; }   // a slip exit still landing
  if (ctx.warping === false) quantize = false;                               // unwarped: seconds domain - there is no grid to round the target to
  frac = Math.max(0, Math.min(1, frac));
  const beat0 = d.beat0 || 0, len = d.lengthBeats || 1, sig = d.sigNum || 4, g = quantGridBeats(sig);
  let target = beat0 + frac * len;
  if (quantize && g) target = Math.round(target / g) * g;                    // NEAREST grid line (smallest shift); matches the client
  target = Math.max(beat0, Math.min(beat0 + len, target));
  // UNWARPED relocate: loop_start + fire inside launchAt; broadcast the real time-to-boundary (the client can't estimate it in seconds).
  if (ctx.warping === false) {
    armDeck(i, "seek", target);
    if (!(await launchAt(i, target))) console.error(`seek deck ${i}: unwarped relocate did not land (loop_start write refused?)`);
    return true;                                                           // a trigger is now QUEUED (see the cue-hold caller: a stop issued before it lands is dropped by Live)
  }
  // WARPED relocate: broadcast the REAL time-to-boundary, merged over the client's estimate (armFromServer). Not awaited.
  if (quantize && g > 0) armDeck(i, "seek", target);
  // seeking OUTSIDE an active loop -> leave the loop first, or Live wraps the head straight back in.
  const lp = d.loop;
  if (quantize && g > 0 && launchable(i)) { const r = await launchRelocateNow(i, { target, kind: "seek" }).catch((e) => { console.error(`[launch] deck ${i + 1} seek:`, e.message); return false; }); if (r) return true; if (deckCtx[i] !== ctx || !live.playing[i]) return; }   // THE LAUNCH: a loop it leaves goes with the relaunch
  if (lp && (target < lp.inBeat - 1e-3 || target > lp.inBeat + lp.beats + 1e-3)) await exitLoopOff(i);
  // A PLAYING one-shot RELOCATES via launchAt (marker + fire, verified); false -> scrub. Only with a real launch quant (SNAP None re-fire = off-grid).
  if (quantize && g > 0 && await launchAt(i, target)) { ctx.cueOffGrid = false; return true; }   // QUEUED a trigger (the scrubs queue nothing); a grid-quantized relocate retires the off-grid warning
  try {
    claimScrub(ctx);                                                       // a scrub APPLIES ~200 ms later and resumes playback: a cue return inside that window is undone, so claim it
    await ctx.clip.scrub(target); await ctx.clip.stopScrub();               // looping clip / active loop / SNAP=None -> proven absolute song-grid scrub
  }
  catch (e) { console.error(`seek deck ${i}:`, e.message); }
}
// ESC -> cancel the pending quantized action, best-effort: a pending stop re-fires; a pending seek re-scrubs to where the clip will naturally be.
function cancelDeck(i) {
  const ctx = deckCtx[i], d = decks[i]; if (!ctx) return;
  if (slipExitCancel(i)) return;                             // ESC on a slip exit waiting on its line: the loop stays
  if (ctx.slipExit) return;                                  // one already being written is past recall: a re-scrub would land under its move
  if (jumpCancel(i)) return;                                 // ESC on a beat jump waiting on its line
  if (ctx.jumpOp) { ctx.jumpAcc = 0; ctx.jumpReaim = false; if (ctx.launchJob) launchCancel(ctx).catch(() => {}); return; }   // THE LAUNCH: a jump still waiting in Live
  if (ctx.stopMode && live.playing[i] && ctx.clip) {
    ctx.stopMode = null; ctx.cueReturnBeat = null; ctx.cueStopPre = 0; clearTimeout(ctx.stopWatch);
    claimRelaunch(ctx);                                      // this fire QUEUES a trigger: claim the window like every other fire
    try { ctx.clip.fire(); } catch {}
    return;
  }
  if (ctx.warping === false) return;                         // unwarped: an armed SEEK can't be overridden (scrub is a no-op); the pending fire just lands
  if (ctx.launchQueuedUntil > Date.now()) return;            // a relaunch Live fired lands on its line (measured 6/6): no "cancelled", no scrub under it
  if (ctx.launchJob && (ctx.launchJob.kind === "seek" || ctx.launchJob.kind === "cue loop")) { launchCancel(ctx).catch(() => {}); return; }   // the caller says "cancelled"; one Live staged lands
  if (live.playing[i] && ctx.clip && d && !d.empty) {
    const sig = d.sigNum || 4, g = quantGridBeats(sig), beat0 = d.beat0 || 0, len = d.lengthBeats || 1, pos = live.beat[i] || 0;
    let natural = pos; if (g > 0) natural = Math.ceil((pos + 1e-4) / g) * g;                       // the position the clip naturally reaches at the boundary
    if (d.looping !== false) natural = beat0 + ((((natural - beat0) % len) + len) % len); else natural = Math.max(beat0, Math.min(beat0 + len, natural));
    claimScrub(ctx);                                                                              // same window as every scrub (~200 ms apply, resumes playback)
    ctx.clip.scrub(natural).then(() => ctx.clip.stopScrub()).catch(() => {});                      // override the armed scrub with a no-op landing
    broadcast({ t: "cancelled", index: i });
  }
}

// Cue a NON-PLAYING deck to `beat`: sets pausedBeat and PRE-STAGES start_marker (armMarker) so Play is a bare fire(). Loops don't stage. No echo.
function setPauseBeat(i, beat, opts) {
  const ctx = deckCtx[i], d = decks[i];
  if (!ctx || !d || d.empty || live.playing[i]) return;      // only a parked deck has a transient cue (a playing deck seeks instead)
  ctx.pausedBeat = beat;                                     // the NEEDLE moves; the cue point does NOT (only the CUE button sets that - see cuePress)
  if (ctx.tempCueBeat == null) ctx.tempCueBeat = beat;       // AUTO CUE: the first placement after a load is the load-time park, so a fresh track sits AT its cue. Only that first one.
  d.pausedBeat = beat;
  armMarker(i, beat);                                        // pre-stage the marker so Play is instant
  modeEvalAt(i, beat);                                       // WARP MODE PER CUE: a parked deck takes its section's mode now (after the stage)
  // MIDI/hardware parked moves have no acting client drawing optimistically: echo the position to every window.
  if (opts && opts.broadcast) broadcastStopped(i, "pause", beat);
}

// NUDGE: shift a PLAYING deck's phase by `delta` beats (delta > 0 = audio right = head to an earlier beat). WARPED clips only.
// clip.move_playing_pos(-delta): relative, UNQUANTIZED, no retrigger on Live 11/12 (do NOT revert to scrub). ~200 ms apply latency self-cancels.
// Moves do NOT stack in Live: one pending REPLACES the last (latest-wins). So nudgeDeck ACCUMULATES and drains the SUM every
// NUDGE_APPLY_MS; an isolated nudge fires at once. Measured, docs/transport-cue.md.
const NUDGE_APPLY_MS = APPLY_TABLE.NUDGE_APPLY_MS;

async function nudgeDeck(i, delta, opts) {
  const d = decks[i], ctx = deckCtx[i];
  if (!d || d.empty || !ctx || !ctx.clip || !live.playing[i]) return;          // only a PLAYING deck can be nudged
  if (refuseUnwarped(i, "Unwarped track - nudge needs a warped clip (Live can't move unwarped audio).")) return;   // silent no-op on unwarped clips; covers MIDI/keyboard nudges (the UI refuses client-side)
  const st = ctx.nudgeAcc || (ctx.nudgeAcc = { want: 0, timer: null, lastAt: 0 });
  st.want += delta;
  if (opts && opts.echo) st.echo = true;                                       // this drain came from hardware -> tell the windows (below)
  if (st.timer) return;                                                        // a drain is scheduled; this delta rides it
  const fire = async () => {
    const w = st.want; st.want = 0; st.lastAt = Date.now();
    const echo = st.echo; st.echo = false;
    if (Math.abs(w) < 1e-9) return;
    try {
      await ctx.clip.movePlayingPos(-w);                                       // relative, unquantized; the pacing is what makes consecutive ones SUM
      // A HARDWARE nudge: echo the same optimistic shift the Shift+drag does, or the DLL filters it in over ~1 s (or hides it under the deadband).
      if (echo) broadcast({ t: "nudged", index: i, delta: w });
    } catch (e) { console.error(`nudge deck ${i}:`, e.message); }
  };
  const sx = ctx.slipExit;
  if (sx && sx.phase !== "wait") {                                             // a slip exit landing or verifying: nudge after it, or its heal undoes the nudge
    const t0 = Date.now();
    const hold = () => {
      if (deckCtx[i] === ctx && ctx.slipExit === sx && Date.now() - t0 < 2500) { st.timer = setTimeout(hold, 20); return; }
      st.timer = null;
      if (deckCtx[i] === ctx && ctx.clip && live.playing[i]) fire(); else st.want = 0;
    };
    st.timer = setTimeout(hold, 20); return;
  }
  const since = Date.now() - st.lastAt;
  if (since >= NUDGE_APPLY_MS) { fire(); return; }                             // idle: apply instantly - a single tap keeps zero added latency
  st.timer = setTimeout(() => {
    st.timer = null;
    if (deckCtx[i] === ctx && ctx.clip && live.playing[i]) fire();             // deck stopped/rebound while pending -> drop (bending a parked deck is meaningless)
    else st.want = 0;
  }, NUDGE_APPLY_MS - since);
}

// BEAT JUMP on a PLAYING deck by `delta` beats (> 0 = forward, the opposite sign to nudgeDeck). The client clamps delta.
async function jumpDeck(i, delta, noLaunch = false) {
  const d = decks[i], ctx = deckCtx[i];
  if (!d || d.empty || !ctx || !ctx.clip || !live.playing[i] || !isFinite(delta) || Math.abs(delta) < 1e-6) return;
  if (refuseUnwarped(i, "Unwarped track - beat jumps need a warped clip (Live can't move unwarped audio).")) return;   // MIDI/keyboard jump pads; the UI dims them client-side
  if (ctx.djLoop) return slideLoop(i, delta);                                      // jump WHILE looping = SLIDE the whole loop (a raw relative move would wrap inside the brace)
  if (ctx.slipExit && ctx.slipExit.phase !== "wait") {                             // a slip exit still landing: jump from where it lands
    await slipYield(i);
    if (deckCtx[i] !== ctx || !live.playing[i]) return;
    if (ctx.djLoop) return slideLoop(i, delta);
  }
  // A JUMP IS ONE LAUNCH (7h): relaunched on the SNAP line at the head's place there plus delta; presses add up while it waits in Live.
  // Not launched (refused three lines, an old script, SNAP None): the timed relative move below, landing on its line.
  if (!noLaunch && launchable(i) && !isLoopClip(i) && quantGridBeats(live.sig || 4) > 0 && !ctx.jump) return launchJumpPress(i, delta);   // THE LAUNCH: relaunched on the line, the head's place plus delta
  if (ctx.jump) { ctx.jump.delta += delta; armJump(i, ctx.jump); return; }
  if (isLoopClip(i)) return jumpRelaunch(i, delta);                               // a clip's own live loop: a relative move inside a brace is folded away
  const bpms = (live.tempo || 120) / 60000, grid = quantGridBeats(live.sig || 4);   // the grid beatsToBoundary reads
  let b = 0;
  if (grid > 0) { b = await beatsToBoundary().catch(() => 0); if (deckCtx[i] !== ctx || !live.playing[i]) return; while (b / bpms < SLIP_MOVE_APPLY_MS + 15) b += grid; }
  if (ctx.jump) { ctx.jump.delta += delta; armJump(i, ctx.jump); return; }      // another press got here first across the read
  const j = ctx.jump = { delta, timer: null, lineAt: Date.now() + b / bpms, relaunch0: ctx.cueRelaunchAt, scrub0: ctx.cueScrubUntil };
  armJump(i, j);
  j.timer = setTimeout(() => jumpMoveNow(i, ctx, j), Math.max(0, j.lineAt - SLIP_MOVE_APPLY_MS - Date.now()));
}
async function jumpRelaunch(i, delta) {                                           // marker + fire on the line (the jump before the timed move)
  const d = decks[i], ctx = deckCtx[i];
  const b = await beatsToBoundary().catch(() => 0), pos = headNow(i);
  const lo = Math.min(0, d.beat0 || 0), hi = lo + (d.lengthBeats || 0);
  if (await launchAt(i, Math.max(lo, Math.min(hi, pos + b + delta)))) return;
  try { await ctx.clip.movePlayingPos(delta); } catch (e) { console.error(`jump deck ${i}:`, e.message); }
}
function armJump(i, j) {
  const bpms = (live.tempo || 120) / 60000, fillMs = Math.max(0, Math.round(j.lineAt - Date.now()));
  if (fillMs > 30) broadcast({ t: "arm", index: i, kind: "seek", jump: true, landingBeat: +(headNow(i) + fillMs * bpms + j.delta).toFixed(3), fillMs, mode: null });
}
function jumpCancel(i) {
  const ctx = deckCtx[i], j = ctx && ctx.jump;
  if (!j) return false;
  clearTimeout(j.timer); ctx.jump = null;
  broadcast({ t: "cancelled", index: i });
  return true;
}
async function jumpMoveNow(i, ctx, j) {
  if (ctx.jump !== j) return;
  ctx.jump = null;
  const d = decks[i];
  if (deckCtx[i] !== ctx || !live.playing[i] || !ctx.clip || ctx.djLoop || ctx.slipExit || ctx.cueRelaunchAt !== j.relaunch0 || ctx.cueScrubUntil !== j.scrub0) return;   // the deck moved on: that move wins
  const bpms = (live.tempo || 120) / 60000, pos = headNow(i) + SLIP_MOVE_APPLY_MS * bpms;
  const lo = Math.min(0, (d && d.beat0) || 0), hi = lo + ((d && d.lengthBeats) || 0);
  const move = Math.max(lo, Math.min(hi, pos + j.delta)) - pos;
  if (Math.abs(move) < 1e-6) return;
  try { await ctx.clip.movePlayingPos(move); if (!(j.lineAt - Date.now() > 30)) broadcast({ t: "nudged", index: i, delta: -move }); }   // SNAP None: no fill went out, the clients shift their clock as for a nudge
  catch (e) { console.error(`jump deck ${i}:`, e.message); }
}
// SLIDE the active loop by `delta` beats (beat-jump while looping), phase-locked, still looping. docs/transport-cue.md 7e
// ONE WRITE: `clip.position` moves loop_start, loop_end and start_marker together at constant length; Live carries the head at its phase.
// NEVER widen or resize a live brace instead: CHANGING A LIVE LOOP'S LENGTH TELEPORTS THE PLAYHEAD.
// The write goes out SLIDE_APPLY_MS before a launch line (`slidePlan`, loop-guard.js). One state object (`ctx.slide`), one watcher
// (`slideWatch`), writes via `queueLoopOp`; the loop and bracket move when the AUDIO does. restoreClip puts all three properties home.
const SLIDE_APPLY_MS = APPLY_TABLE.SLIDE_APPLY_MS;       // the MEDIAN measured apply (224-345 ms), so the aim IS the line; early and late landings are both phase-continuous
const SLIDE_LAND_GRACE_MS = 400;  // how long past the due apply to wait before committing the loop anyway (never hold a loop the audio is not in)
const SLIDE_EARLY_OUT_MS = APPLY_TABLE.SLIDE_EARLY_OUT_MS;   // Complex Pro drops a move landing out of the old brace 250-420 ms after the brace write (19 of 19), not 550-780 (11 of 11)
const SLIDE_EARLY_WRAP_MS = APPLY_TABLE.SLIDE_EARLY_WRAP_MS;  // a forward move past the wrap: the brace (latest apply 345 ms) must be in before the wrap
const SLIDE_APPLY_MIN_MS = APPLY_TABLE.SLIDE_APPLY_MIN_MS;
const SLIDE_MOVE_LATE_MS = 40;    // the early move lands this long after its line, so a wrap line is behind the head
const SLIDE_MOVE_MISS_MS = 150;   // Live acks an early slide's move and drops it, 22 of 142 presses (landings come within 30 ms of due): unseen this long past due, it goes once more
// `keepHead` = a TRIM (the lit loop pad's arrows, "Loop move"): the brace moves, the head plays on. A sub-bar move of the AUDIO would
// put the track out of phase with the other deck; the brace alone is inaudible until the wrap, so it is ONE position write now, no line
// (a head the new brace leaves behind folds a whole loop, Live's own, in phase). 7i.
async function slideLoopNow(i, delta, keepHead = false) {
  const ctx = deckCtx[i], d = decks[i];
  if (!d || d.empty || !ctx || !ctx.clip || !ctx.djLoop || !live.playing[i] || !isFinite(delta)) return;
  if (ctx.slipExit && ctx.slipExit.launch && ctx.slipExit.phase !== "wait") return;   // THE LAUNCH: the exit is fired, the loop is leaving
  if (ctx.slipExit && ctx.slipExit.launch && !(await launchCancel(ctx))) return;
  slipExitCancel(i);                                                               // a jump while a slip exit waits: the loop moves, the exit is dropped
  if (!keepHead && launchable(i) && await launchMoveNow(i, { delta }).catch((e) => { console.error(`[launch] deck ${i + 1} jump:`, e.message); return false; })) return;
  const lp = ctx.djLoop, beats = lp.beats, bars = lp.bars, trackLen = (d.beat0 || 0) + (d.lengthBeats || 0);
  const s = ctx.slide;
  if (s && (s.wroteAt || keepHead)) { s.after = (s.after || 0) + delta; s.afterKeep = keepHead; return; }   // a move is on its way (or a trim meets a waiting jump): this press is the NEXT slide
  const base = s ? s.inBeat : lp.inBeat;                                           // presses ACCUMULATE while one waits on its line
  const newIn = Math.max(Math.min(0, d.beat0 || 0), Math.min(trackLen - beats, base + delta));   // keep the whole loop on the clip (which can start before 1.1.1 = negative beats)
  if (Math.abs(newIn - base) < 1e-6) return;                                       // already against an end -> nothing to do
  if (s) { s.inBeat = newIn; s.outBeat = newIn + beats; return; }                   // re-aim the move the timer is already holding
  ctx.slide = { inBeat: newIn, outBeat: newIn + beats, beats, bars, keepHead,
                timer: null, wroteAt: 0, moved: 0, after: 0,
                lastPos: live.beat[i] };
  return keepHead ? slideMoveNow(i, ctx.slide) : slideTry(i);
}
// Pick the line and arm the ONE write SLIDE_APPLY_MS before it.
async function slideTry(i) {
  const ctx = deckCtx[i], s = ctx && ctx.slide, lp = ctx && ctx.djLoop, d = decks[i];
  if (!s || !lp || s.timer || s.wroteAt || !ctx.clip || !live.playing[i]) return;
  const mpb = live.tempo > 0 ? 60000 / live.tempo : 500;
  let toLine = 0; try { toLine = await beatsToBoundary(); } catch {}
  if (deckCtx[i] !== ctx || ctx.slide !== s || !ctx.djLoop || !live.playing[i]) return;   // the read is a bridge round trip - the deck can be rebound or the loop cleared under it
  const grid = quantGridBeats((d && d.sigNum) || live.sig || 4), delta = s.inBeat - lp.inBeat;
  const plan = SLIDE_SHORT_KEEP_OFFSET && Math.abs(delta) < lp.beats
    ? slideEarlyPlan({ toLine, grid, lead: SLIDE_APPLY_MS / mpb, phase: loopPhase(lp, headNow(i)), beats: lp.beats, delta,
                       outLead: SLIDE_EARLY_OUT_MS / mpb, wrapLead: SLIDE_EARLY_WRAP_MS / mpb, applyMin: SLIDE_APPLY_MIN_MS / mpb, late: 2 * SLIDE_MOVE_LATE_MS / mpb })
    : slidePlan({ toLine, grid, lead: SLIDE_APPLY_MS / mpb });
  s.early = plan.early || null; s.lineAt = Date.now() + plan.atBeats * mpb;
  const leadMs = s.early === "out" ? SLIDE_EARLY_OUT_MS : s.early === "wrap" ? SLIDE_EARLY_WRAP_MS : SLIDE_APPLY_MS;
  s.timer = setTimeout(() => { s.timer = null; queueLoopOp(i, "loop slide", () => slideMoveNow(i, s)); }, Math.max(0, plan.atBeats * mpb - leadMs));
}
// THE SHORT-JUMP CHOICE (a jump shorter than the loop, braces overlapping), decided by ear:
//   true  = KEEP-OFFSET (shipped): position write + movePlayingPos(delta), the audio moves exactly `delta`.
//   false = LIVE-NATIVE: position write alone (Live's whole-loop fold).
// slide-e2e section 4 reads this line and asserts the selected behaviour.
const SLIDE_SHORT_KEEP_OFFSET = true;
// THE WRITE. A *Now body: the caller is already inside the loop-op chain.
async function slideMoveNow(i, s) {
  const ctx = deckCtx[i], lp = ctx && ctx.djLoop, c = ctx && ctx.clip;
  if (!c || !lp || !s || ctx.slide !== s) return;
  if (!live.playing[i]) { ctx.slide = null; return; }                              // stopped before its line -> the jump is moot
  const moved = s.inBeat - lp.inBeat;
  if (Math.abs(moved) < 1e-6) { ctx.slide = null; return; }
  try {
    const sentAt = tnow();
    await c.set("position", s.inBeat);
    const got = await c.get("loop_start").catch(() => null);                       // Live can clamp the brace at the clip ends: commit the loop Live actually took
    if (got != null && Math.abs(got - s.inBeat) > 0.02) { s.inBeat = got; s.outBeat = got + s.beats; }
    s.keep = SLIDE_SHORT_KEEP_OFFSET && !s.keepHead && Math.abs(s.inBeat - lp.inBeat) < s.beats ? s.inBeat - lp.inBeat : 0;
    if (s.keep && s.early) {                                                       // EARLY: the brace now (the head is in both), the move just after the line
      s.off = lp.off || 0; s.moved = NaN; s.dueAt = s.lineAt + SLIDE_MOVE_LATE_MS;
      s.moveTimer = setTimeout(() => queueLoopOp(i, "loop slide move", () => slideKeepNow(i, s)), Math.max(0, s.dueAt - SLIP_MOVE_APPLY_MS - Date.now()));
    } else {
      if (s.keep) { await c.movePlayingPos(s.keep); }               // OVERLAPPING braces, keep-offset: carry the head by the same delta
      s.off = slipOffAfterSlide(lp.off, s.keep, s.beats);                          // SLIP: the head now sits that far off the clip's clock
      s.moved = s.keepHead ? (headNow(i) >= s.outBeat - 1e-3 ? -s.beats : 0) : s.inBeat - lp.inBeat;   // a trim: the head plays on; past the new end Live folds it a whole loop
      s.dueAt = Date.now() + SLIDE_APPLY_MS;
    }
    markMoved(ctx, true);                                                        // position dragged start_marker: restoreClip returns all three home
    ctx.armedBeat = s.inBeat;                                                      // armMarker's invariant: while markerMoved is set, armedBeat names where the marker is
    s.wroteAt = Date.now();
  } catch (e) { console.error(`slide loop deck ${i}:`, e.message); ctx.slide = null; }
}
// THE EARLY SLIDE's move (slideEarlyPlan), in the chain. The brace is Live's already; a head it carried past the old out-point (no wrap
// there any more) is the same phase one loop back. Settled, stopped or rebound since: the head stays where the brace left it.
async function slideKeepNow(i, s) {
  const ctx = deckCtx[i], lp = ctx && ctx.djLoop, c = ctx && ctx.clip;
  if (!c || !lp || ctx.slide !== s || !live.playing[i]) return;
  const bpms = (live.tempo || 120) / 60000, b = (Number.isFinite(live.beat[i]) ? live.beat[i] : lp.inBeat) + (Math.max(0, tnow() - (live.beatTs[i] || tnow())) + SLIP_MOVE_APPLY_MS) * bpms;
  const move = s.keep - lp.beats * Math.floor((b - lp.inBeat) / lp.beats);
  try {
    s.moved = move; await c.movePlayingPos(move);
    s.off = slipOffAfterSlide(lp.off, s.keep, s.beats);
  } catch (e) { console.error(`slide loop deck ${i}:`, e.message); }
}
// Position events during a slide: after the write, a step of exactly `moved` beats IS the audio moving; loop + bracket follow it then.
function slideWatch(i, pos) {
  const ctx = deckCtx[i], s = ctx && ctx.slide; if (!s) return;
  if (!ctx.djLoop || !ctx.clip || !live.playing[i]) { clearTimeout(s.timer); ctx.slide = null; return; }
  const last = s.lastPos; s.lastPos = pos;
  if (!s.wroteAt) return;                                                          // still waiting on the line the plan booked
  const landed = Number.isFinite(last) && Math.abs((pos - last) - s.moved) < 0.35;
  if (!landed && s.early && Number.isFinite(s.moved) && !s.resent && Date.now() > s.dueAt + SLIDE_MOVE_MISS_MS) {
    s.resent = true; s.dueAt = Date.now() + SLIP_MOVE_APPLY_MS;
    queueLoopOp(i, "loop slide move", () => slideKeepNow(i, s));
    return;
  }
  if (!landed && Date.now() < s.dueAt + SLIDE_LAND_GRACE_MS) return;
  ctx.slide = null;
  ctx.djLoop = { inBeat: s.inBeat, beats: s.beats, bars: s.bars, slid: true, off: s.off || 0 };   // SYNCHRONOUS: loopEscapeCheck runs next and must see the new loop
  if (decks[i]) decks[i].loop = { inBeat: s.inBeat, beats: s.beats, bars: s.bars };
  broadcastLoop(i);
  if (s.after) slideLoop(i, s.after, !!s.afterKeep);                               // presses that arrived while this move was in flight are the next slide
}
// Once the write is out, every other loop verb must see the new loop first (called at their top, same op chain).
function slideSettle(i) {
  const ctx = deckCtx[i], s = ctx && ctx.slide;
  if (!s || !s.wroteAt) return;
  ctx.slide = null;
  ctx.djLoop = { inBeat: s.inBeat, beats: s.beats, bars: s.bars, slid: true, off: s.off || 0 };
  if (decks[i]) decks[i].loop = { inBeat: s.inBeat, beats: s.beats, bars: s.bars };
}

// LOOP ROLL: a momentary loop held on a pad. Enter = setLoop at the position (a roll gets a virtual head even with SLIP off); a release with
// that head takes the SLIP exit; the wall-clock catch-up below is the fallback when the head was lost. Plain playing deck with no loop only. `on`: true / false / "toggle".
async function rollDeck(i, bars, on) {
  const d = decks[i], ctx = deckCtx[i];
  if (!d || d.empty || !ctx || !ctx.clip) return;
  if (refuseUnwarped(i, "Unwarped track - loop rolls need a warped clip (looping would force Live to warp it).")) return;
  const want = on === "toggle" ? !ctx.roll : !!on;
  if (want) {                                                                    // ENTER the roll
    if (ctx.roll || ctx.djLoop || !live.playing[i] || !(bars > 0)) return;       // only from a plain playing deck (no active loop) -> slip stays simple + safe
    ctx.roll = { startBeat: (live.beat[i] != null ? live.beat[i] : 0), startTime: Date.now() };
    await setLoop(i, bars);                                                      // proven loop-engage: snapshots the clip so the exit restores it exactly
    if (!ctx.djLoop) ctx.roll = null;                                            // setLoop bailed -> not rolling
  } else {                                                                       // EXIT -> slip to the ungated position, then leave the loop
    const roll = ctx.roll; ctx.roll = null;
    if (!ctx.djLoop) return;                                                     // loop already gone (cleared elsewhere) -> nothing to do
    if (!roll || ctx.vh) { await clearLoop(i); return; }                         // roll flag lost -> just exit; a virtual head -> the SLIP exit lands on it
    const trackLen = (d.beat0 || 0) + (d.lengthBeats || 0);
    await clearLoop(i);                                                          // exit FIRST: movePlayingPos wraps inside a live brace
    if (!live.playing[i]) return;                                               // stopped mid-roll -> nothing to slip
    const elapsed = Math.max(0, (Date.now() - roll.startTime) / 1000) * ((live.tempo || 120) / 60);   // beats advanced while held, measured AFTER clearLoop
    let wouldBe = roll.startBeat + elapsed;
    if (trackLen > 0) wouldBe = Math.min(trackLen, wouldBe);
    const current = (live.beat[i] != null ? live.beat[i] : wouldBe);
    try { await ctx.clip.movePlayingPos(wouldBe - current); }                   // RELATIVE catch-up to the ungated position; never writes markers/.als
    catch (e) { console.error(`roll slip deck ${i}:`, e.message); }
  }
}

// ---------- SLIP LOOP (docs/stems.md 8, docs/transport-cue.md 7f) ----------
// A loop keeps a VIRTUAL HEAD (entry beat + song beats since). Three exits (`slipExitChoice`): the MOVE exit (looping off early, one relative
// move of whole loops), the WIDEN exit (one loop_end write), the POSITION exit (one `position` write of k loops, then looping off).
// The landing is verified against the virtual head; one loop off -> one movePlayingPos.
const SLIP_OFF_APPLY_MS = APPLY_TABLE.SLIP_OFF_APPLY_MS;      // Live applies a looping-off write 338-345 ms after it (seen as its own undo of a wrap in between)
let SLIP_WRAP_GUARD_MS = 80;      // the position write's apply jitter (+-60 ms) plus one event: a landing this close to a wrap is a coin toss
const SLIP_LAND_MAX_MS = APPLY_TABLE.SLIP_LAND_MAX_MS;       // the position write's apply (224-345 ms measured) plus one position event, then looping goes off regardless
const SLIP_MOVE_APPLY_MS = APPLY_TABLE.SLIP_MOVE_APPLY_MS;     // movePlayingPos applies ~222 ms after its write, measured on the landing (slip-audio-e2e)
const SLIP_OFF_LEAD_MS = APPLY_TABLE.SLIP_OFF_LEAD_MS;       // MOVE EXIT, plain and stem decks: looping-off goes out this long before the line. Complex Pro goes silent ~200 ms when the move lands within ~60 ms of looping-off's apply (400: 6 of 6; 600 and 800: 0 of 9); a stem deck's burst needs at least 640 (at 460, 1 of 20 exits landed 1.6 beats off)
const SLIP_OFF_GUARD_MS = 30;        // looping-off applies 338-345 ms after its write: a wrap this close to its window counts as inside
const SLIP_WIDEN_FLOOR_MS = APPLY_TABLE.SLIP_WIDEN_FLOOR_MS;     // a loop_end write applies on the first song 16th at least 178-265 ms after it: aimed this plus half a 16th before a wrap, it lands on it
const SIXTEENTH = 0.25;
const SLIP_OFF_SETTLE_MS = APPLY_TABLE.SLIP_OFF_SETTLE_MS;     // verify only events this long after the looping-off write (Live applies it as of its write moment, 338-345 ms later)
function slipOn(i) { return !!(appPrefs.slip && appPrefs.slip[i]); }
function setSlip(i, on) {
  if (!(i >= 0 && i < decks.length)) return;
  const want = on === "toggle" ? !slipOn(i) : !!on;
  if (want) appPrefs.slip[i] = true; else delete appPrefs.slip[i];
  persistPrefs();
  const ctx = deckCtx[i];
  if (ctx && !want && ctx.vh && !ctx.vh.forced) { ctx.vh = null; if (slipExitCancel(i)) clearLoop(i); }   // off mid-loop: the exit is a plain one again, a waiting one now
  broadcast({ t: "slip", index: i, on: want });
}
// The deck's head now: the last sample run on at the tempo, folded into a running DJ loop.
function headNow(i) {
  const b = live.beat[i]; if (!Number.isFinite(b)) return 0;
  if (!live.playing[i]) { const c = deckCtx[i], d = decks[i]; return (c && c.pausedBeat != null) ? c.pausedBeat : (d && d.startBeat != null ? d.startBeat : b); }   // parked: where the next Play starts
  let h = b + Math.max(0, tnow() - (live.beatTs[i] || tnow())) * (live.tempo || 120) / 60000;
  const lp = deckCtx[i] && deckCtx[i].djLoop;
  if (lp && lp.beats > 0 && h >= lp.inBeat) h = lp.inBeat + ((h - lp.inBeat) % lp.beats);
  return h;
}
// A loop engaged on a playing deck: the virtual head starts at the last sample before it (a roll always gets one).
function slipAnchor(i, pre, lp, lead = 0.5) {
  const ctx = deckCtx[i]; if (!ctx) return;
  ctx.slipExit = null; ctx.vh = null;
  const forced = !!ctx.roll;
  if (!(slipOn(i) || forced) || !pre || !Number.isFinite(pre.beat) || ctx.warping === false) return;
  if (pre.beat < lp.inBeat - lead || pre.beat > lp.inBeat + lp.beats) return;   // not a sample of this loop's stretch: slipWatch anchors on the first one inside
  ctx.vh = { beat: pre.beat, t: pre.t || tnow(), tempo: live.tempo || 120, forced };
}
// Every position event: keep the virtual head, or anchor it (SLIP turned on mid-loop, or a parked loop that started).
function slipWatch(i, pos) {
  const ctx = deckCtx[i]; if (!ctx) return;
  const s = ctx.slipExit, t = live.beatTs[i];
  if (s && s.phase !== "wait") {                                              // an exit waiting on its line still has a live loop: the virtual head is kept below
    if (s.launch) return;                                                    // THE LAUNCH: Live lands it, nothing to watch
    const e = vhAt(s.vh, t) - pos;
    if (s.phase === "land") {
      if (Math.abs(e) < (s.landTol || 0.35)) { s.landed = true; s.landPos = pos; }
    }
    else if (s.phase === "verify") s.errs.push({ at: Date.now(), e });
    return;
  }
  const vh = ctx.vh, lp = ctx.djLoop;
  if (!vh) {
    if (lp && live.playing[i] && slipOn(i) && ctx.warping !== false && !ctx.slide && pos >= lp.inBeat - 0.05 && pos <= lp.inBeat + lp.beats + 0.05) {
      ctx.vh = { beat: pos, t, tempo: live.tempo || 120, forced: false };
      lp.slid = true;                                                          // anchored mid-loop: the clip's clock is whole loops off this head
    }
    return;
  }
  if (!lp || !live.playing[i] || !(slipOn(i) || vh.forced)) { ctx.vh = null; return; }
  if (!ctx.slide && !(ctx.loopOps > 0)) ctx.vh = vhLock(vh, pos + (lp.off || 0), t, lp.beats);   // the head sits `off` from the virtual head's phase after a loop jump
}
function slipRetempo(tempo) {
  const t = tnow();
  for (const ctx of deckCtx) {
    if (!ctx) continue;
    if (ctx.vh) ctx.vh = vhRetempo(ctx.vh, t, tempo);
    if (ctx.slipExit && ctx.slipExit.vh) ctx.slipExit.vh = vhRetempo(ctx.slipExit.vh, t, tempo);   // a waiting exit has no head of its own yet
  }
}
// THE EXIT rides a LINE (`slipExitLine`). `slipExitNow` runs inside the loop-op chain and plans the line: reachable now, it writes;
// otherwise it ARMS a timer OUTSIDE the chain, the way the slide does, so a seek, a stop or another loop verb is never queued behind
// the wait and CANCELS it instead (`slipExitCancel`). The loop plays on meanwhile, bracket and ghost included. The timer queues
// `slipExitWriteNow`, the one write, held only until looping is off; the verify runs detached.
function slipExitCancel(i) {
  const ctx = deckCtx[i], d = decks[i], s = ctx && ctx.slipExit;
  if (!s || s.phase !== "wait") return false;
  if (s.launch) launchCancel(ctx).catch(() => {});                            // THE LAUNCH: dropped in Live unless already staged (then it lands)
  clearTimeout(s.timer); ctx.slipExit = null;
  if (d && d.loop && d.loop.exit) { d.loop = { inBeat: d.loop.inBeat, beats: d.loop.beats, bars: d.loop.bars }; broadcastLoop(i); }
  broadcast({ t: "cancelled", index: i });                                    // the fill and the pulse go
  return true;
}
// A relocate while a slip exit is writing (a jump, a seek, a hot cue): the exit drops its verify and heal, which would pull the move
// back onto the virtual head, and the move waits until looping is OFF in Live: a marker written while the exit's brace is still live is
// clamped into it and the deck stays in the loop (measured). A nudge instead waits for the whole exit (nudgeDeck).
async function slipYield(i) {
  const ctx = deckCtx[i], s = ctx && ctx.slipExit;
  if (!s || s.phase === "wait") return;
  s.yield = true;
  if (s.launch) { if (s.landing) await s.landing.catch(() => {}); return; }     // THE LAUNCH: the relocate goes from the landing
  if (s.phase === "verify") ctx.slipExit = null;
  const t0 = Date.now();
  while (deckCtx[i] === ctx && ctx.slipExit === s && !(s.move ? s.wroteAt : s.offAt) && Date.now() - t0 < 1500) await new Promise((r) => setTimeout(r, 8));
  let until = s.offAt ? s.offAt + SLIP_OFF_APPLY_MS : 0;
  if (s.move && s.wroteAt) until = Math.max(until, s.wroteAt + SLIP_MOVE_APPLY_MS + 40);   // the move exit: the relocate goes from the LANDING, so its relative move lands first
  const left = until - Date.now();
  if (left > 0) await new Promise((r) => setTimeout(r, left));
}
async function slipExitNow(i, forceOff) {
  const ctx = deckCtx[i], d = decks[i], lp = ctx.djLoop;
  if (ctx.slipExit) return;                                                   // already waiting on its line, or writing
  const s = { vh: null, phase: "wait", timer: null, forceOff: !!forceOff, landed: false, errs: [], k: 0, beats: lp.beats, inBeat: lp.inBeat, at: Date.now(), toWrapMs: null, lineMs: 0, waitMs: 0, wroteAt: 0, offAt: 0, landPos: null };
  if (ctx.slide) { clearTimeout(ctx.slide.timer); ctx.slide = null; }         // a jump still waiting on its line is overtaken: the exit wins
  const bpms = (live.tempo || 120) / 60000, headAt = slipHeadAt(i, lp, bpms);
  const grid = quantGridBeats((d && d.sigNum) || live.sig || 4);
  let head = headAt(tnow()), toLine = 0;
  if (head >= lp.inBeat - 1e-3 && grid > 0 && lp.beats > grid + 1e-6) {       // a loop longer than the grid leaves on a SNAP line; a shorter one on its own wrap
    try { toLine = await beatsToBoundary(); } catch {}
    if (deckCtx[i] !== ctx || ctx.djLoop !== lp || ctx.slipExit || !ctx.vh || !live.playing[i]) return clearLoopPlainNow(i, forceOff);   // the read is a bridge round trip
    head = headAt(tnow());
  }
  const ch = slipExitChoice({ head, inBeat: lp.inBeat, beats: lp.beats, slid: !!lp.slid, off: lp.off || 0, grid, toLine, bpms, vhNow: ctx.vh ? vhAt(ctx.vh, tnow()) : NaN,
                              applyMs: SLIDE_APPLY_MS, wrapGuardMs: SLIP_WRAP_GUARD_MS, offApplyMs: SLIP_OFF_APPLY_MS, offLeadMs: SLIP_OFF_LEAD_MS, offGuardMs: SLIP_OFF_GUARD_MS,
                              widenFloorMs: SLIP_WIDEN_FLOOR_MS, sixteenth: SIXTEENTH });
  const w = ch.w;
  if (ch.move) { s.move = true; s.offLeadMs = ch.move.offLeadMs; s.lineAt = Date.now() + ch.move.line / bpms; }
  if (ch.widen) s.widen = true;                                               // the WIDEN exit: no k to count; with SNAP on it lands ON a wrap
  if (!(w > 0) && !s.move) return slipExitWriteNow(i, s);                     // reachable now: write inside this chain op
  s.lineMs = Math.round(w / bpms);
  ctx.slipExit = s;
  const fillMs = s.move ? Math.round(s.lineAt - Date.now()) : s.lineMs + SLIDE_APPLY_MS;
  if (d && d.loop) { d.loop = { ...d.loop, exit: true }; broadcastLoop(i); }   // the bracket fades: leaving on the line
  broadcast({ t: "arm", index: i, kind: "slip", landingBeat: +(vhAt(ctx.vh, tnow()) + fillMs * bpms).toFixed(3), fillMs, mode: null });   // the rising fill of every quantized jump, landing on the virtual head
  s.timer = setTimeout(() => { s.timer = null; queueLoopOp(i, "slip exit", () => slipExitWriteNow(i, s)); }, s.lineMs);
}
// The deck's head run on at the tempo, unfolded (the plan folds it itself).
function slipHeadAt(i, lp, bpms) { return (now) => (Number.isFinite(live.beat[i]) ? live.beat[i] : lp.inBeat) + Math.max(0, now - (live.beatTs[i] || now)) * bpms; }
// THE WRITE. A *Now body inside the chain: now, or from the timer. The deck may have moved on during the wait: stopped, SLIP off or
// relocated out of the brace falls to the plain exit; a loop another verb already left is nothing.
async function slipExitWriteNow(i, s) {
  const ctx = deckCtx[i], d = decks[i], c = ctx && ctx.clip, lp = ctx && ctx.djLoop;
  if (!c || !lp || (ctx.slipExit && ctx.slipExit !== s)) return;
  const bpms = (live.tempo || 120) / 60000, headAt = slipHeadAt(i, lp, bpms);
  let now = tnow(), head = headAt(now);
  const vh = ctx.vh;
  if (!vh || !live.playing[i] || (s.lineMs && (head < lp.inBeat - 0.05 || head > lp.inBeat + lp.beats + 0.05))) {
    ctx.slipExit = null; if (s.lineMs) broadcast({ t: "cancelled", index: i });
    return clearLoopPlainNow(i, s.forceOff);
  }
  if (s.widen && s.lineMs) {                                                    // a late timer: past the wrap's window, so the next wrap
    const w = slipWidenLine({ phase: loopPhase(lp, head), beats: lp.beats, lead: SLIP_WIDEN_FLOOR_MS * bpms });
    if (w >= SIXTEENTH) { s.timer = setTimeout(() => { s.timer = null; queueLoopOp(i, "slip exit", () => slipExitWriteNow(i, s)); }, (w - SIXTEENTH / 2) / bpms); return; }
  }
  s.vh = vh; ctx.slipExit = s; s.phase = "hold";                                 // COMMITTED: the app's loop goes now, so nothing may cancel it past here (ESC in the write delay left Live looping a loop the app had dropped) and a relocate yields
  loopStateReset(ctx, d);
  if (ctx.origClip) ctx.origClip.looping = false;                              // clearLoop's rule: a clear that ends with the switch off redefines HOME's switch
  broadcastLoop(i, { inBeat: lp.inBeat, beats: lp.beats });                     // the loop is leaving: the client keeps it on screen until the audio lands
  if (s.move) {
    if (s.lineAt - Date.now() >= s.offLeadMs - 25) return slipMoveWriteNow(i, s, c, lp, vh, bpms);   // the off must still apply before the line's wrap
    s.move = false;                                                             // the timer ran late (a blocked event loop): the line's window is gone, the position exit takes it
  }
  if (s.widen) { const r = await slipWidenWriteNow(i, s, c, lp, vh, bpms); if (r !== false) return; }
  if (head >= lp.inBeat - 1e-3) {
    const w = slipWriteDelay({ phase: loopPhase(lp, head), beats: lp.beats, lead: SLIDE_APPLY_MS * bpms, offApply: SLIP_OFF_APPLY_MS * bpms, guard: SLIP_WRAP_GUARD_MS * bpms });
    if (w > 0) {                                                                // the loop holds a moment longer, so the landing is clean
      s.waitMs = Math.round(w / bpms);
      for (const until = Date.now() + s.waitMs; Date.now() < until && !s.yield && deckCtx[i] === ctx && ctx.slipExit === s;) await new Promise((r) => setTimeout(r, Math.min(8, until - Date.now())));   // a relocate (slipYield) ends the hold: looping goes off at once
      if (deckCtx[i] !== ctx || ctx.slipExit !== s) return;
      if (!live.playing[i]) { ctx.slipExit = null; try { await c.set("looping", false); } catch {} return; }
      now = tnow(); head = headAt(now);
    }
  }
  const plan = slipExitPlan({ inBeat: lp.inBeat, beats: lp.beats, head, v: vhAt(vh, now), lead: SLIDE_APPLY_MS * bpms });
  const lo = Math.min(0, (d && d.beat0) || 0), hi = d && d.lengthBeats > 0 ? (d.beat0 || 0) + d.lengthBeats : Infinity;
  const k = s.yield ? 0 : plan.entered ? clampK(plan.k, { inBeat: lp.inBeat, beats: lp.beats, lo, hi }) : 0;   // a relocate is waiting: no landing to make, only looping off
  if (k !== plan.k && !s.yield) s.clamped = true;                                           // the virtual head is past the clip: no heal may chase it off the audio (it stopped the deck)
  const hp = plan.entered ? loopPhase(lp, head) : null;
  s.k = k; s.toWrapMs = hp == null ? null : Math.round((lp.beats - hp) / bpms); s.phase = "land";
  try {
    if (k !== 0) {
      const sentAt = tnow();
      await c.set("position", lp.inBeat + k * lp.beats);
      s.wroteAt = Date.now();
      markMoved(ctx, true); ctx.armedBeat = null;                            // position carried start_marker along: restoreClip returns it home at the stop
      while (!s.landed && Date.now() - s.wroteAt < SLIP_LAND_MAX_MS && deckCtx[i] === ctx && ctx.slipExit === s) await new Promise((r) => setTimeout(r, 8));
    }
    if (deckCtx[i] !== ctx || ctx.slipExit !== s) return;
    s.phase = "off";
    await c.set("looping", false);
    s.offAt = Date.now();
    s.phase = "verify";
  } catch (e) { console.error(`slip exit deck ${i}:`, e.message); if (ctx.slipExit === s) ctx.slipExit = null; return; }
  return slipExitTail(i, ctx, s);
}
// THE MOVE EXIT's writes (slipMoveLine): looping off now, early in the last pass with no wrap before the line, then ONE relative move of
// whole loops timed to land on the line. Nothing wraps at the line, so nothing of the loop is heard past it. A virtual head past the
// clip's end lands on the last whole loop that fits and is never healed further (a heal there ran the head off the audio and stopped the deck).
async function slipMoveWriteNow(i, s, c, lp, vh, bpms) {
  const ctx = deckCtx[i], d = decks[i];
  s.phase = "off";
  markMoved(ctx, true); ctx.armedBeat = null;                                 // no marker moves here, but the DJ loop's brace is still on the clip: restoreClip owes it home
  try {
    await c.set("looping", false); s.offAt = Date.now();
    const wait = s.lineAt - SLIP_MOVE_APPLY_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (deckCtx[i] !== ctx || ctx.slipExit !== s) return;
    if (!live.playing[i]) { ctx.slipExit = null; return; }                       // stopped meanwhile (a relocate pressed meanwhile waits in slipYield for this landing)
    const now = tnow(), head = slipHeadAt(i, lp, bpms)(now);                    // linear: looping is off and no wrap came since
    let { k, r, move } = slipMoveDistance({ v: vhAt(s.vh || vh, now), head, beats: lp.beats, off: lp.off });   // s.vh: retempoed during the wait; the residue rides the same move: one jump
    const hi = d && d.lengthBeats > 0 ? (d.beat0 || 0) + d.lengthBeats : Infinity, land = head + SLIP_MOVE_APPLY_MS * bpms;
    if (land + move > hi - 0.25) { k = Math.max(0, Math.floor((hi - 0.25 - land) / lp.beats)); move = k * lp.beats; s.clamped = true; }
    s.k = k; s.resid = r; s.phase = "verify"; s.wroteAt = Date.now();
    if (Math.abs(move) > 1e-6) await c.movePlayingPos(move);
    s.verifyFrom = Date.now() + SLIP_MOVE_APPLY_MS + 120;
    await new Promise((r) => setTimeout(r, SLIP_MOVE_APPLY_MS + 40));            // the chain holds until the move has landed (as the position exit does): a loop pressed now anchors on the landed head
  } catch (e) { console.error(`slip exit deck ${i}:`, e.message); if (ctx.slipExit === s) ctx.slipExit = null; return; }
  return slipExitTail(i, ctx, s);
}
// THE WIDEN EXIT, for a loop too short for the move exit, or SNAP None with nothing to wait for. Live derives the head from
// the clip's own clock folded into the brace, so growing the brace to the track's end drops the head on the unfolded clock - the virtual
// head - in one write, sample-exact: no k to count, no wrap before looping-off applies. Not after a slide (the clock moved with the
// brace, `lp.slid`). The brace grows 32 beats past the landing, never to a stem's own end. false = the landing is too near the track's end.
async function slipWidenWriteNow(i, s, c, lp, vh, bpms) {
  const ctx = deckCtx[i], d = decks[i];
  const hi = d && d.lengthBeats > 0 ? (d.beat0 || 0) + d.lengthBeats : null, land = vhAt(vh, tnow()) + (SLIP_LAND_MAX_MS + SLIP_OFF_APPLY_MS) * bpms;
  if (!(hi > land + lp.beats)) { s.widen = false; return false; }
  const end = Math.min(hi, land + 32);
  s.phase = "land"; s.k = 0; s.landTol = Math.min(0.35, lp.beats / 3);
  markMoved(ctx, true); ctx.armedBeat = null;
  try {
    await c.set("loop_end", end); s.wroteAt = Date.now();
    while (!s.landed && Date.now() - s.wroteAt < SLIP_LAND_MAX_MS && deckCtx[i] === ctx && ctx.slipExit === s) await new Promise((r) => setTimeout(r, 8));
    if (deckCtx[i] !== ctx || ctx.slipExit !== s) return;
    s.phase = "off";
    await c.set("looping", false); s.offAt = Date.now();
    s.phase = "verify";
  } catch (e) { console.error(`slip exit deck ${i}:`, e.message); if (ctx.slipExit === s) ctx.slipExit = null; return; }
  return slipExitTail(i, ctx, s);
}
// THE TAIL of all three exits, once looping is off (still in the chain): a relocate pressed meanwhile (slipYield) leaves nothing to
// verify; a landing clamped at the clip's end is never healed (a heal there ran the head off the audio), a stem deck only realigns
// its stems; else the verify runs detached.
async function slipExitTail(i, ctx, s) {
  if (s.yield) { if (ctx.slipExit === s) ctx.slipExit = null; return; }
  if (s.clamped) {
    if (ctx.clip && ctx.clip.isGroup) {                                          // STEM DECK: the N positions still align
      if (s.move) await new Promise((r) => setTimeout(r, 120));
      await ctx.clip.heal("slip").catch(() => {});
    }
    ctx.lastSlip = s.move
      ? { at: s.at, move: true, lead: Math.round(s.lineAt - s.wroteAt), k: s.k, clamped: true, lineMs: s.lineMs, landPos: null, heal: 0 }
      : { at: s.at, move: false, lead: null, k: s.k, clamped: true, lineMs: s.lineMs, waitMs: s.waitMs, toWrapMs: s.toWrapMs, landPos: s.landPos == null ? null : +s.landPos.toFixed(4), heal: 0 };
    ctx.slipExit = null; return;
  }
  slipVerify(i, ctx, s).catch((e) => console.error(`slip verify deck ${i}:`, e.message));
}
async function slipVerify(i, ctx, s) {
  const gone = () => deckCtx[i] !== ctx || ctx.slipExit !== s || !live.playing[i];
  const settle = async (from) => {                                              // the error once three position events after `from` agree
    while (Date.now() - from < 900) {
      await new Promise((r) => setTimeout(r, 20));
      if (gone()) return undefined;
      const e = slipSettled(s.errs.filter((x) => x.at >= from).map((x) => x.e));
      if (e != null) return e;
    }
    return null;
  };
  let err = await settle(s.verifyFrom || s.offAt + SLIP_OFF_SETTLE_MS), healTotal = 0;
  s.err = err;
  for (let n = 0; n < 2 && err != null; n++) {                                  // one heal; a second only if the first did not land
    const move = slipHeal(err, s.beats); if (!move) break;
    let sentAt = 0;
    await queueLoopOp(i, "slip heal", async () => {
      if (ctx.djLoop || !live.playing[i] || ctx.slipExit !== s || !ctx.clip) return;   // a new loop or a stop since: the deck has moved on
      await ctx.clip.movePlayingPos(move); sentAt = Date.now(); healTotal += move; s.healed = true;
    });
    if (!sentAt) break;
    err = await settle(sentAt + NUDGE_APPLY_MS + 60);
  }
  if (err === undefined) { if (ctx.slipExit === s) ctx.slipExit = null; return; }
  if (ctx.clip && ctx.clip.isGroup && ctx.slipExit === s) await ctx.clip.heal("slip").catch(() => {});   // STEM DECK: the N positions after the moves
  if (s.err != null && Math.abs(s.err) > 0.02) console.log(`[slip] deck ${i + 1} exit settled ${s.err.toFixed(3)} beats off (${s.move ? "move" : s.widen ? "widen" : "position"} exit, heal ${healTotal.toFixed(3)})`);   // drift on another rig shows here
  ctx.lastSlip = { at: s.at, move: !!s.move, widen: !!s.widen, lead: s.move ? Math.round(s.lineAt - s.wroteAt) : null, k: s.k, toWrapMs: s.toWrapMs, lineMs: s.lineMs, waitMs: s.waitMs, landed: s.landed, landPos: s.landPos == null ? null : +s.landPos.toFixed(4), landMs: s.wroteAt ? (s.offAt - s.wroteAt) : 0, offMs: s.offAt - s.at,
                   err: s.err == null ? null : +s.err.toFixed(4), heal: +healTotal.toFixed(4), after: err == null ? null : +err.toFixed(4), healed: !!s.healed, doneMs: Date.now() - s.at };
  if (ctx.slipExit === s) ctx.slipExit = null;
}

// ---------- HOT CUE hold-to-play + transport CUE (docs/transport-cue.md) ----------
// Decisions in cue-hold.js (pure); this glue uses only setPauseBeat + playDeck, seekDeck, and the quantized stop with stopMode "cue".
// EVERY PRESS ARMS ITS DEFAULT OUTCOME AND THE HOLD OVERRIDES IT: parked = stay parked (the fire commits at boundary - CUE_FIRE_MARGIN_MS
// only if still held); playing CUE = the return stop, queued at press. NO hold timer. commitDelayMs() picks the boundary.
// Live SILENTLY DROPS a clip.stop() aimed at a clip with a queued trigger: RELAUNCH_SETTLE_MS is that window, and the stop waits it out.
const RELAUNCH_SETTLE_MS = 90;
// clip.scrub() queues no trigger but APPLIES ~200 ms later and resumes playback: a stop inside this absolute window is undone.
const SCRUB_SETTLE_MS = APPLY_TABLE.SCRUB_SETTLE_MS;
function claimScrub(ctx) { if (ctx) { if (ctx.launchJob) launchCancel(ctx).catch(() => {}); ctx.cueScrubUntil = Date.now() + SCRUB_SETTLE_MS; } }   // a launch still waiting in Live goes

// ---- WARP MODE PER CUE (docs/transport-cue.md 8d) ----
// A cue's mode governs its SECTION (until the next mode cue); before the first, the clip's own mode (ctx.modeBase). One write: modeWrite.
//   PARKED  - modeEvalAt at park, silent.
//   LAUNCH  - aimed at the boundary (modeScheduleAt), never at press.
//   REACHED - modeTrack per position sample: a timer at the next mode cue (lead self-calibrates via EMA) plus a catch-up.
// FROZEN under an active loop; never on unwarped clips. Other writers wait out ctx.modeInFlight, NEVER modeWrite's chain (mutual wait = deadlock).
// A warp_mode from Live that is not our echo is the DJ's hand: it becomes the base (modeFromLive). Mode goes HOME on unload/swap/teardown/quit only.
const MODE_LEAD_MS0 = 25;
let modeLeadMs = MODE_LEAD_MS0;   // the crossing lead, ONE value for the rig (it measures bridge write latency, which no deck owns)
function modeResetCtx(ctx) { modeClearTimer(ctx); ctx.modeBase = null; ctx.modeCur = null; ctx.modeMoved = false; ctx.modeDirty = false; ctx.modeSection = undefined; ctx.modeQuiet = 0; ctx.modeLastErr = null; }
function modeClearTimer(ctx) { if (ctx && ctx.modeTimer) { clearTimeout(ctx.modeTimer.timer); ctx.modeTimer = null; } }
function modeFrozen(i) { const ctx = deckCtx[i]; return !!(ctx && (ctx.djLoop || isLoopClip(i))); }
function modeBroadcast(i) { const ctx = deckCtx[i]; if (!ctx) return; if (decks[i]) decks[i].warpMode = ctx.modeCur; broadcast({ t: "deckmode", index: i, mode: ctx.modeCur }); }
function modeWantAt(i, beat) { const ctx = deckCtx[i], d = decks[i]; if (!ctx || !d || d.empty) return null; const sec = governingCue(d.hotCues, beat); return sec ? sec.mode : ctx.modeBase; }
function modeRestoreOld(ctx, clip, base) {                                    // the outgoing clip's mode home, chained behind its marker restore
  const prev = ctx.pendingRestore;
  const p = (async () => { if (prev) { try { await prev; } catch {} } if (ctx.modeInFlight) { try { await ctx.modeInFlight; } catch {} } if (ctx.pitchInFlight) { try { await ctx.pitchInFlight; } catch {} } try { await clip.set("warp_mode", base); } catch (e) { console.error("warp mode restore:", e.message); } })();
  ctx.pendingRestore = p; p.finally(() => { if (ctx.pendingRestore === p) ctx.pendingRestore = null; });
}
// THE write, idempotent against ctx.modeCur. opts.targetBeat = an aimed crossing: fold the landing error into the lead.
function modeWrite(i, mode, opts) {
  const ctx = deckCtx[i];
  if (!ctx || !ctx.clip || ctx.warping === false || !Number.isInteger(mode) || mode === ctx.modeCur) return Promise.resolve();
  const clip = ctx.clip, prev = ctx.modeWriting;
  const p = (async () => {
    if (prev) { try { await prev; } catch {} }
    for (const k of ["pendingArm", "pendingRestore", "loopChain", "pendingGain", "pitchInFlight"]) if (ctx[k]) { try { await ctx[k]; } catch {} }
    if (deckCtx[i] !== ctx || ctx.clip !== clip || mode === ctx.modeCur) return;   // rebound / swapped / already there while we waited
    const t0 = Date.now();
    const sp = clip.set("warp_mode", mode); ctx.modeInFlight = sp;            // the raw set is what OTHER writers wait out (never this chain: mutual wait = deadlock)
    try { await sp; } finally { if (ctx.modeInFlight === sp) ctx.modeInFlight = null; }
    ctx.modeCur = mode; ctx.modeMoved = mode !== ctx.modeBase;                 // exact, not sticky: a return to the base leaves nothing to restore
    modeBroadcast(i);
    if (opts && opts.targetBeat != null && live.playing[i] && live.tempo > 0) {
      const g0 = Date.now(); const pos = await clip.get("playing_position").catch(() => null);
      if (typeof pos === "number") {
        const err = ((pos - opts.targetBeat) / live.tempo) * 60000 - (Date.now() - g0) / 2;   // ms late (>0) against the aimed beat, the read's own half round-trip taken off
        ctx.modeLastErr = err;                                                  // the last crossing's landing error, for the harness (flags)
        if (Math.abs(err) < 400) modeLeadMs = Math.max(0, Math.min(120, modeLeadMs + 0.3 * err));
        if (process.env.DJ_MODE_DIAG) console.log(`[MODE diag] deck ${i} -> ${mode} @${opts.targetBeat.toFixed(2)} set ${Date.now() - t0}ms err ${err.toFixed(0)}ms lead ${modeLeadMs.toFixed(0)}ms`);
      }
    }
  })().catch((e) => console.error(`warp mode deck ${i}:`, e.message));
  ctx.modeWriting = p; p.finally(() => { if (ctx.modeWriting === p) ctx.modeWriting = null; });
  return p;
}
// Write the section's mode if the section CHANGED (or on a press). The base is never written proactively.
function modeEvalAt(i, beat, explicit) {
  const ctx = deckCtx[i], d = decks[i];
  if (!ctx || !d || d.empty || ctx.warping === false || !Number.isFinite(beat)) return;
  const sec = governingCue(d.hotCues, beat), key = sec ? sec.beat : null, prevKey = ctx.modeSection;   // prevKey undefined = never evaluated on this clip
  if (process.env.DJ_MODE_DIAG) console.log(`[MODE diag] deck ${i} eval @${beat.toFixed(2)} sec=${key} prev=${prevKey} explicit=${!!explicit} cur=${ctx.modeCur} base=${ctx.modeBase} want=${sec ? sec.mode : ctx.modeBase}`);
  if (!explicit && prevKey !== undefined && key === prevKey) return;
  ctx.modeSection = key;
  if (sec) modeWrite(i, sec.mode);
  else if (prevKey != null || explicit) modeWrite(i, ctx.modeBase);
}
// The cue map changed: parked = apply now; playing = on the next sample outside the quiet window, loop or not.
function modeRefresh(i) {
  const ctx = deckCtx[i], d = decks[i]; if (!ctx || !d || d.empty) return;
  if (live.playing[i]) { ctx.modeDirty = true; return; }
  modeEvalAt(i, ctx.pausedBeat != null ? ctx.pausedBeat : deckStartBeat(i), true);
}
// A warp_mode that is not our echo = the DJ's hand in Live: the new base. Ignored while our write is queued or in flight.
function modeFromLive(i, v) {
  const ctx = deckCtx[i];
  if (!ctx || !Number.isInteger(v) || v === ctx.modeCur) return;
  ctx.modeCur = v;
  if (!ctx.modeWriting && !ctx.modeInFlight) { ctx.modeBase = v; ctx.modeMoved = false; }
  modeBroadcast(i);
}
// Every sample of a PLAYING deck: catch up to the head's section and aim a timer at the next mode cue. modeQuiet guards the aimed window.
function modeTrack(i, pos) {
  const ctx = deckCtx[i], d = decks[i];
  if (!ctx || !d || d.empty || ctx.warping === false || !live.playing[i]) return;
  const dirty = ctx.modeDirty && Date.now() >= (ctx.modeQuiet || 0);      // the map changed under the head (modeRefresh): apply its section once, outside the quiet window, loop or not
  if (dirty) { ctx.modeDirty = false; modeEvalAt(i, pos, true); }
  if (modeFrozen(i)) { if (ctx.modeTimer && ctx.modeTimer.kind === "cross") modeClearTimer(ctx); return; }
  if (Date.now() < (ctx.modeQuiet || 0)) return;
  if (!dirty) modeEvalAt(i, pos);
  const nb = nextModeCue(d.hotCues, pos);
  if (!nb || !(live.tempo > 0)) { if (ctx.modeTimer && ctx.modeTimer.kind === "cross") modeClearTimer(ctx); return; }
  if (ctx.modeTimer && ctx.modeTimer.kind === "launch") return;           // a launch already owns the next write
  const at = Date.now() + ((nb.beat - pos) * 60000) / live.tempo - modeLeadMs;
  if (ctx.modeTimer && ctx.modeTimer.beat === nb.beat && Math.abs(ctx.modeTimer.at - at) < 12) return;   // same aim, same time -> keep it
  modeClearTimer(ctx);
  if (nb.mode === ctx.modeCur) return;                                     // the next section is already the playing mode -> nothing to aim
  const rec = { kind: "cross", beat: nb.beat, at, timer: null };
  rec.timer = setTimeout(() => {
    if (ctx.modeTimer !== rec) return; ctx.modeTimer = null;
    if (deckCtx[i] !== ctx || !live.playing[i] || modeFrozen(i)) return;
    const sec = governingCue(d.hotCues, nb.beat), m = sec ? sec.mode : ctx.modeBase;   // re-read at fire: the map may have changed since the aim
    ctx.modeSection = sec ? sec.beat : null; ctx.modeQuiet = Date.now() + modeLeadMs + 250;
    if (Number.isInteger(m)) modeWrite(i, m, { targetBeat: nb.beat });
  }, Math.max(0, at - Date.now()));
  ctx.modeTimer = rec;
}
// A launch that will land at `beat` on the boundary at absolute ms `atMs`: aim that section's mode there.
function modeScheduleAt(i, atMs, beat) {
  const ctx = deckCtx[i]; if (!ctx || !Number.isFinite(atMs)) return;
  const mode = modeWantAt(i, beat);
  if (!Number.isInteger(mode) || mode === ctx.modeCur) return;             // nothing to switch -> the catch-up keeps tracking as usual
  modeClearTimer(ctx);
  const rec = { kind: "launch", beat, at: atMs, timer: null };
  const fire = () => {
    if (ctx.modeTimer !== rec) return; ctx.modeTimer = null; if (deckCtx[i] !== ctx) return;
    const d = decks[i], sec = d && !d.empty ? governingCue(d.hotCues, beat) : null, m = sec ? sec.mode : ctx.modeBase;   // re-read at fire: the map may have changed since the aim
    ctx.modeSection = sec ? sec.beat : null; ctx.modeQuiet = atMs + 250;
    if (Number.isInteger(m)) modeWrite(i, m);
  };
  ctx.modeTimer = rec;
  const delay = atMs - modeLeadMs - Date.now();
  if (delay <= 0) fire(); else rec.timer = setTimeout(fire, delay);
}
// Beside a fire: absolute ms of the landing boundary, or null (nothing to switch).
function modeBoundaryProbe(i, beat) {
  const ctx = deckCtx[i]; if (!ctx || ctx.warping === false) return Promise.resolve(null);
  const mode = modeWantAt(i, beat); if (!Number.isInteger(mode) || mode === ctx.modeCur) return Promise.resolve(null);
  const t0 = Date.now();
  return msToBoundary().then((ms) => t0 + ms).catch(() => null);
}

// ---- KEY SHIFT (docs/key-shift.md): Live's Transpose / Detune; base goes home on unload/swap/teardown/quit, never on load or a press ----
const pitchOrigByClip = new Map();   // clip raw id -> { base, wrote }, captured on the first write (agOrigByClip's rule: a reused copy inherits a transpose)
const PITCH_LOG_MAX = 40;
function samePitch(a, b) { return !!a && !!b && a.coarse === b.coarse && Math.abs((a.fine || 0) - (b.fine || 0)) < 1e-6; }
function pitchPair(coarse, fine) { return Number.isFinite(coarse) ? { coarse: Math.round(coarse), fine: Number.isFinite(fine) ? fine : 0 } : null; }
function pitchCurAfter(cur, prop, val) { return prop === "pitch_coarse" ? { ...cur, coarse: val } : { ...cur, fine: fineWriteValue(val) }; }
function pitchResetCtx(ctx) { ctx.pitchBase = null; ctx.pitchCur = null; ctx.pitchShift = 0; ctx.pitchMoved = false; ctx.pitchAgain = false; }
function pitchClipId(clip) { return (clip && clip.raw && clip.raw.id) || null; }
// At bind: base = the clip's pitch, shift 0, unless it still reads our last write over a captured base.
function pitchInitFromBuild(ctx, built, clip) {
  const now = pitchPair(built.pitchCoarse, built.pitchFine);
  if (!now) { pitchResetCtx(ctx); return; }
  const cid = pitchClipId(clip), rec = cid != null ? pitchOrigByClip.get(cid) : null;
  let base = now;
  if (rec && rec.wrote && samePitch(now, rec.wrote) && !samePitch(now, rec.base)) base = { ...rec.base };
  else if (rec) { rec.base = { ...now }; rec.wrote = null; }
  ctx.pitchBase = base; ctx.pitchCur = { ...now }; ctx.pitchShift = pairCents(now) - pairCents(base); ctx.pitchMoved = !samePitch(now, base); ctx.pitchAgain = false;
  built.shiftCents = ctx.pitchShift; built.baseCents = pairCents(base);
}
function pitchBroadcast(i) {
  const ctx = deckCtx[i], d = decks[i]; if (!ctx || !d || d.empty) return;
  d.shiftCents = ctx.pitchShift || 0; d.baseCents = ctx.pitchBase ? pairCents(ctx.pitchBase) : 0;
  broadcast({ t: "pitch", index: i, shiftCents: d.shiftCents, baseCents: d.baseCents });
}
// The raw set, logged with its time (the harness checks no pitch set lands between a press and its fire).
function pitchSet(ctx, clip, prop, val) {
  const sp = clip.set(prop, val);
  ctx.pitchInFlight = sp;
  (ctx.pitchLog || (ctx.pitchLog = [])).push({ t: Date.now(), prop, val });
  if (ctx.pitchLog.length > PITCH_LOG_MAX) ctx.pitchLog.shift();
  sp.catch(() => {}).finally(() => { if (ctx.pitchInFlight === sp) ctx.pitchInFlight = null; });
  return sp;
}
// Coalescing writer; waits out the other writers (they wait out pitchInFlight, never this chain).
function pitchApply(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip) return Promise.resolve();
  if (ctx.pitchWriting) { ctx.pitchAgain = true; return ctx.pitchWriting; }
  const clip = ctx.clip, id = ctx.boundId;
  const bound = () => deckCtx[i] === ctx && ctx.clip === clip && ctx.boundId === id && !!ctx.pitchBase && !!ctx.pitchCur;
  const p = (async () => {
    for (let n = 0; n < 16; n++) {
      for (const k of ["pendingArm", "pendingRestore", "loopChain", "pendingGain", "modeWriting"]) if (ctx[k]) { try { await ctx[k]; } catch {} }
      if (!bound()) return;
      const w = pitchWrites(ctx.pitchCur, pitchTarget(ctx.pitchBase, ctx.pitchShift));
      if (!w.length) return;
      if (ctx.modeInFlight) { try { await ctx.modeInFlight; } catch {} }
      if (!bound()) return;
      const cid = pitchClipId(clip);
      if (cid != null && !pitchOrigByClip.has(cid)) pitchOrigByClip.set(cid, { base: { ...ctx.pitchBase }, wrote: null });
      const [prop, val] = w[0];
      try { await pitchSet(ctx, clip, prop, val); }
      catch (e) { console.error(`key shift deck ${i + 1} ${prop}=${val}:`, e.message); return; }
      ctx.pitchCur = pitchCurAfter(ctx.pitchCur, prop, val);
      const rec = cid != null ? pitchOrigByClip.get(cid) : null; if (rec) rec.wrote = { ...ctx.pitchCur };
      ctx.pitchMoved = !samePitch(ctx.pitchCur, ctx.pitchBase);
    }
  })();
  ctx.pitchWriting = p;
  p.finally(() => { if (ctx.pitchWriting === p) { ctx.pitchWriting = null; if (ctx.pitchAgain) { ctx.pitchAgain = false; pitchApply(i); } } });
  return p;
}
function pitchRefusalMsg(i, why) {
  if (why === "unwarped") return `Deck ${i + 1} is unwarped - Live would resample it and change its speed, so key shift is off. Grid, then WARP makes it shiftable`;
  if (why === "repitch") return `Deck ${i + 1} is in a Re-Pitch section, where Live ignores the transpose - key shift waits until the playhead leaves it`;
  return "";
}
function pitchTell(ws, msg) {
  if (!msg) return;
  if (ws) { try { ws.send(JSON.stringify({ t: "status", msg, kind: "hint" })); } catch {} }
  else broadcast({ t: "status", msg, kind: "hint" });
}
// Absolute shift in cents, capped at +/-12 semitones. A non-zero shift is refused on an unwarped deck and in Re-Pitch; 0 never is.
function pitchShiftTo(i, cents, opts = {}) {
  const ctx = deckCtx[i], d = decks[i];
  if (!ctx || !ctx.clip || !d || d.empty || d.noAudio || !ctx.pitchBase || !Number.isFinite(cents)) return false;
  const want = clampShift(cents);
  if (want === (ctx.pitchShift || 0)) { if (opts.echo) pitchBroadcast(i); return true; }
  const why = want !== 0 ? shiftRefusal({ warping: ctx.warping, warpMode: ctx.modeCur }) : null;
  if (why) { pitchTell(opts.ws, pitchRefusalMsg(i, why)); pitchBroadcast(i); return false; }
  ctx.pitchShift = want;
  pitchBroadcast(i);
  pitchApply(i);
  return true;
}
function pitchStep(i, semis) { const ctx = deckCtx[i]; if (ctx) pitchShiftTo(i, (ctx.pitchShift || 0) + Math.round(semis) * 100); }
// Sync reference: the most recently started playing keyed deck, else the lowest deck.
function pitchSyncRef(i) {
  let best = null;
  for (let j = 0; j < decks.length; j++) {
    const o = decks[j], c = deckCtx[j];
    if (j === i || !o || o.empty || o.noAudio || !o.key || !c) continue;
    const playing = !!live.playing[j];
    if (!best || (playing && (!best.playing || (c.rollAt || 0) > best.rollAt))) best = { j, playing, rollAt: c.rollAt || 0, key: soundingKey(o.key, (c.pitchBase ? pairCents(c.pitchBase) : 0) + (c.pitchShift || 0)) };
  }
  return best;
}
// toggle (double-click) resets when already synced; MIDI keysync always syncs.
function pitchSync(i, opts = {}) {
  const ctx = deckCtx[i], d = decks[i], N = i + 1;
  if (!ctx || !ctx.clip || !d || d.empty || d.noAudio || !ctx.pitchBase) return;
  if (!d.key) { pitchTell(opts.ws, `Deck ${N} has no key yet - nothing to sync from`); return; }
  const ref = pitchSyncRef(i);
  if (!ref || !ref.key) { pitchTell(opts.ws, `Nothing to sync deck ${N} to - load a track with a key on another deck`); return; }
  const own = soundingKey(d.key, pairCents(ctx.pitchBase)), prev = ctx.pitchShift || 0;
  const solved = syncSolve(own, ref.key), R = `deck ${ref.j + 1} (${ref.key})`;
  if (solved && solved.semis === 0 && prev === 0) { pitchTell(opts.ws, `Deck ${N} (${own}) already fits ${R} - ${solved.rel === "same key" ? "the same key" : `the ${solved.rel}`}`); return; }
  const act = syncAction(prev, solved, !!opts.toggle);
  if (act.action === "none") return;
  if (!pitchShiftTo(i, act.shiftCents, opts)) return;
  if (act.action === "reset" || solved.semis === 0) pitchTell(opts.ws, `Deck ${N} is back in its own key (${own})`);
  else pitchTell(opts.ws, `Deck ${N} ${solved.semis > 0 ? "+" : ""}${solved.semis} -> ${solved.key}, ${solved.rel === "same key" ? "the same key as" : `the ${solved.rel} of`} ${R} - a starting point, check it by ear`);
}
// A value that is not our own echo is a hand change in Live: the new base, shift 0 (as modeFromLive). Ignored while our write lands.
function pitchFromLive(i, prop, v) {
  const ctx = deckCtx[i];
  if (!ctx || !ctx.pitchCur || !Number.isFinite(v)) return;
  const k = prop === "pitch_coarse" ? "coarse" : "fine";
  if (Math.abs((ctx.pitchCur[k] || 0) - v) < 1e-6) return;
  ctx.pitchCur = { ...ctx.pitchCur, [k]: k === "coarse" ? Math.round(v) : v };
  if (ctx.pitchWriting || ctx.pitchInFlight) return;
  ctx.pitchBase = { ...ctx.pitchCur }; ctx.pitchShift = 0; ctx.pitchMoved = false;
  const cid = pitchClipId(ctx.clip), rec = cid != null ? pitchOrigByClip.get(cid) : null;
  if (rec) { rec.base = { ...ctx.pitchBase }; rec.wrote = null; }
  pitchBroadcast(i);
}
// The outgoing clip's pitch home, chained behind its restores (read back first).
function pitchRestoreOld(ctx, clip, base, cur) {
  const prev = ctx.pendingRestore, inflight = ctx.pitchInFlight;
  const p = (async () => {
    if (prev) { try { await prev; } catch {} }
    if (inflight) { try { await inflight; } catch {} }
    const [cc, ff] = await Promise.all([clip.get("pitch_coarse").catch(() => null), clip.get("pitch_fine").catch(() => null)]);
    let c = pitchPair(cc, ff) || { ...cur };
    for (const [prop, val] of pitchWrites(c, base)) {
      try { await pitchSet(ctx, clip, prop, val); c = pitchCurAfter(c, prop, val); } catch (e) { console.error("key shift restore:", e.message); }
    }
    const cid = pitchClipId(clip), rec = cid != null ? pitchOrigByClip.get(cid) : null; if (rec) rec.wrote = { ...c };
  })();
  ctx.pendingRestore = p; p.finally(() => { if (ctx.pendingRestore === p) ctx.pendingRestore = null; });
}
// The bound clip's pitch home (restoreBoundClip): shift 0, then the one writer takes it back, so an in-flight set is waited out.
async function pitchRestoreBound(ctx) {
  if (!ctx.clip || !ctx.pitchBase || !ctx.pitchCur) return;
  ctx.pitchShift = 0;
  const i = deckCtx.indexOf(ctx);
  if (i >= 0) {
    for (let n = 0; n < 3 && (ctx.pitchWriting || !samePitch(ctx.pitchCur, ctx.pitchBase)); n++) await pitchApply(i);
  } else {
    if (ctx.pitchInFlight) { try { await ctx.pitchInFlight; } catch {} }
    for (const [prop, val] of pitchWrites(ctx.pitchCur, ctx.pitchBase)) {
      try { await pitchSet(ctx, ctx.clip, prop, val); ctx.pitchCur = pitchCurAfter(ctx.pitchCur, prop, val); } catch {}
    }
  }
  ctx.pitchMoved = !samePitch(ctx.pitchCur, ctx.pitchBase);
}

// Wall-clock ms to the next launch-quant boundary (0 = it lands instantly: SNAP None or a stopped transport).
async function msToBoundary() {
  const b = await beatsToBoundary();
  return live.tempo > 0 ? b * 60000 / live.tempo : 0;
}
// One launch-quant period in ms; 0 when nothing quantizes or tempo is unknown.
function quantPeriodMs() {
  const g = quantGridBeats(live.sig || 4);
  if (!(g > 0) || !(live.tempo > 0) || !live.isPlaying) return 0;
  return g * 60000 / live.tempo;
}
// A quantized stop in flight: Live sometimes never lands one, and a stuck ctx.stopMode kills pause and CUE. This guarantees it can't stay blocked.
function armStopWatch(i, mode, deferMs = 0) {
  const ctx = deckCtx[i]; if (!ctx) return 0;
  slipExitCancel(i);                                    // a stop on its way: a slip exit waiting on the same line is moot
  jumpCancel(i);
  const seq = (ctx.stopSeq || 0) + 1; ctx.stopSeq = seq;
  ctx.stopStale = false; ctx.stopRetried = false;
  stopWatchTimer(i, mode, seq, deferMs);
  return seq;
}
// Budget = 2 grid periods + 1.5 s (floor 2.5 s) + any deferral behind a queued relaunch.
function stopWatchTimer(i, mode, seq, deferMs = 0) {
  const ctx = deckCtx[i]; if (!ctx) return;
  clearTimeout(ctx.stopWatch);
  const per = quantPeriodMs();
  ctx.stopWatch = setTimeout(() => {
    const c = deckCtx[i];
    if (!c || c.stopSeq !== seq || c.stopMode !== mode) return;      // landed (recomputePlaying consumed it) or superseded
    if (!live.playing[i]) { c.stopMode = null; c.cueReturnBeat = null; c.cueFirePending = false; c.cueStopPre = 0; c.cueRelaunchAt = 0; return; }   // stopped by some other route - just tidy up
    const tag = `[${new Date().toISOString().slice(11, 23)}] deck ${i}: quantized ${mode} has not landed (pre=${!!c.cueStopPre} relaunchIn=${Math.round((c.cueRelaunchAt || 0) - Date.now())}ms hold=${c.cueHold ? "y" : "n"} pending=${c.cuePendingFire ? c.cuePendingFire.kind : "-"} per=${Math.round(per)}ms)`;
    if (!c.stopRetried && c.clip) {
      // ASK AGAIN, once (a trigger queued from outside can swallow the stop). One retry, never a loop.
      c.stopRetried = true; c.cueRelaunchAt = 0; c.lastSelfFireAt = Date.now();
      console.warn(`${tag} - re-issuing once`);
      Promise.resolve(c.clip.stop()).catch((e) => console.error(`stop retry deck ${i}:`, e.message));
      stopWatchTimer(i, mode, seq);
      return;
    }
    // Still nothing: mark it STALE (not null), so a late landing still parks AT THE CUE.
    c.stopStale = true; c.cueFirePending = false; c.cueStopPre = 0; c.cueRelaunchAt = 0;
    console.warn(`${tag} - giving up; unblocking the transport (a late landing still parks correctly)`);
    broadcast({ t: "cancelled", index: i });                         // the red stop fill is a lie now
    broadcast({ t: "noact", index: i });                             // ...and so is the button pulse
  }, Math.max(2500, per * 2 + 1500) + deferMs);
}
// A press produced NO action: undo only its button pulse, never the armed fills.
function noAction(i) { broadcast({ t: "noact", index: i }); }
// EVERY fire queues a trigger and a stop before it lands is dropped: each fire claims a window cueReturnNow waits out.
function claimRelaunch(ctx) { if (ctx) { if (ctx.launchJob) launchCancel(ctx).catch(() => {}); ctx.cueRelaunchAt = Date.now() + quantPeriodMs(); } }   // a launch still waiting in Live goes
// ONE command with global quantization dropped (acts now, ~10 ms). live.quantization updates in step (quantPeriodMs reads it).
// The ~20-40 ms global drop is the accepted cost of CDJ-immediate CUE. Our OWN writes are flagged so the listener doesn't read
// them as a SNAP change (that re-scheduled every pending commit to fire at once, a bar early).
let noQuantHold = 0, noQuantExpect = null;
function noQuantEcho(q) { return noQuantHold > 0 && q === noQuantExpect; }
async function withNoQuant(fn) {
  const saved = live.quantization !== "q_no_q" ? live.quantization : null;
  if (!saved) return fn();                                  // already unquantized or nested: nothing to change or restore (an inner call must never restore early)
  noQuantHold++;
  try {
    noQuantExpect = "q_no_q";
    try { await ableton.song.set("clip_trigger_quantization", "q_no_q"); } catch {}
    live.quantization = "q_no_q";
    return await fn();
  } finally {
    noQuantExpect = saved;
    try { await ableton.song.set("clip_trigger_quantization", saved); } catch {}
    live.quantization = saved;
    noQuantHold--;
  }
}
// An UNQUANTIZED preview that gets LATCHED leaves the deck off-grid: say so once and name the fixes (drag re-snaps, Shift+drag nudges).
function cueLatchHint(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cueOffGrid) return;
  const name = (decks[i] && decks[i].name) ? decks[i].name : `Deck ${i + 1}`;   // deckLabel() is a CLIENT function - the server names its own decks
  broadcast({ t: "status", msg: `${name} is playing off the grid - drag the wave to snap it back, or Shift+drag to nudge it by hand`, kind: "hint" });
}
// Broadcast hold state (edge-triggered) so Play doesn't dress as playing during a preview. With every window gone, holds resolve as releases.
function releaseOrphanCueHolds() {
  for (let i = 0; i < deckCtx.length; i++) {
    const ctx = deckCtx[i]; if (!ctx || !ctx.cueHold) continue;
    ctx.cueHold = { ...ctx.cueHold, n: 1 };                  // collapse multi-pad counts: there is no one left to release the others
    cueRelease(i).catch((e) => console.error(`orphan cue release deck ${i}:`, e.message));
  }
}
// A window connecting mid-hold gets the current state (that socket only).
function cueHoldHello(ws) {
  for (let i = 0; i < deckCtx.length; i++) {
    const ctx = deckCtx[i]; if (!ctx || !ctx.cueHold) continue;
    try { ws.send(JSON.stringify({ t: "cuehold", index: i, on: true, latched: !!ctx.cueHold.latched, src: ctx.cueHoldVia || "pad" })); } catch {}
  }
}
function cueHoldSync(i) {
  const ctx = deckCtx[i]; if (!ctx) return;
  const on = !!ctx.cueHold, latched = !!(ctx.cueHold && ctx.cueHold.latched);
  const sig = on ? (latched ? 2 : 1) : 0;
  if (ctx.cueHoldSent === sig) return;
  ctx.cueHoldSent = sig;
  broadcast({ t: "cuehold", index: i, on, latched, src: ctx.cueHoldVia || "pad" });   // only a CUE-BUTTON hold dresses the CUE button as pressed
}

function cueCancelPending(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.cuePendingFire) return;
  clearTimeout(ctx.cuePendingFire.timer);
  ctx.cuePendingFire = null;
}
function cueSchedulePending(i, beat, kind, boundaryInMs) {
  const ctx = deckCtx[i];
  cueCancelPending(i);
  const rec = { beat, kind, latched: false, staged: false, boundaryAt: Date.now() + boundaryInMs,
                timer: setTimeout(() => { cueCommitFire(i).catch((e) => console.error(`cue commit deck ${i}:`, e.message)); }, Math.max(0, boundaryInMs - CUE_FIRE_MARGIN_MS)) };
  ctx.cuePendingFire = rec;
  return rec;
}
// DJ_LAUNCH_LOG: the CUE hold's relaunch, with the marker Live holds just after the fire (a relaunch to the clip START once, unexplained).
function logCueHold(i, ctx, p, fired) {
  const at = Date.now(), c = ctx.clip, j = ctx.launchJob, head = `[launch] deck ${i + 1} cue hold${p.boundaryAt ? "" : " (immediate)"}: cue ${p.beat}`;
  c.get("start_marker").then((sm) => console.log(`${head} fired=${fired} staged=${!!p.staged} marker=${sm} armed=${ctx.armedBeat} moved=${!!ctx.markerMoved} job=${j ? `${j.kind}${j.sent ? "" : " unsent"}` : "none"} restore=${!!ctx.pendingRestore} stop=${ctx.stopMode}${p.boundaryAt ? ` ${p.boundaryAt - at} ms to the line` : ""}`)).catch(() => {});
  setTimeout(() => c.get("playing_position").then((pp) => console.log(`${head} 700 ms on: Live's head ${(+pp).toFixed(2)}, the tick's ${(+live.beat[i]).toFixed(2)}`)).catch(() => {}), 700);
}
// The commit: the press proved a hold (still held, or latched) -> fire.
async function cueCommitFire(i) {
  const ctx = deckCtx[i]; if (!ctx) return;
  const p = ctx.cuePendingFire; if (!p) return;
  ctx.cuePendingFire = null;
  if (!ctx.cueHold && !p.latched) return;                    // released just now (the release also cancels the timer - belt and braces)
  if (!ctx.clip || !decks[i] || decks[i].empty) return;
  ctx.cueBoundaryAt = p.boundaryAt;                          // cueTryCancelFire's cleanup needs to know when the boundary passes
  if (p.kind === "relocate") {                               // transport CUE held on a PLAYING deck: relaunch from the temp cue at the boundary
    ctx.lastSelfFireAt = Date.now();
    ctx.cueRelaunchAt = p.boundaryAt;                        // a stop issued before this lands would be swallowed by the queued trigger
    let fired = false;
    try {
      if (p.staged && !ctx.launchJob) { ctx.fireAt = Date.now(); await ctx.clip.fire(); fired = true; modeScheduleAt(i, p.boundaryAt, p.beat); }  // the press pre-staged the marker -> bare fire, lands dead on the line
      else if (await launchAt(i, p.beat)) fired = true;       // stage failed -> marker move + fire inside the margin (~80ms, covered)
      else { claimScrub(ctx); await ctx.clip.scrub(p.beat); await ctx.clip.stopScrub(); }   // launchAt refused (loop / DJ loop): absolute scrub. `fired` stays false: the pre-queued stop is still Live's order and must not be cleared
    } catch (e) { console.error(`cue relocate deck ${i}:`, e.message); }
    if (LAUNCH_LOG) logCueHold(i, ctx, p, fired);
    const pl = ctx.cuePauseLoop; ctx.cuePauseLoop = null;
    if (pl && pl.beat === p.beat) cueLoopArm(i, p.beat, pl.bars, true);
    // THE HOLD UPGRADE: the fire OVERRIDES the stop the press queued, so drop our record of it. ONLY when a fire really went out; unfired = the tap.
    if (fired && ctx.stopMode === "cue") { ctx.stopMode = null; ctx.cueReturnBeat = null; ctx.cueStopPre = 0; clearTimeout(ctx.stopWatch); }
    else if (!fired && p.latched && ctx.stopMode === "cue" && live.playing[i]) {
      try { await ctx.clip.fire(); ctx.stopMode = null; ctx.cueReturnBeat = null; ctx.cueStopPre = 0; clearTimeout(ctx.stopWatch); }   // latched: the queued stop must still be overridden (the bare re-fire ESC uses) or the deck stops anyway
      catch (e) { console.error(`cue latch keep deck ${i}:`, e.message); }
    }
    return;
  }
  if (live.playing[i]) return;                               // the deck started via something else mid-wait: the hold rides that playback; release still returns to the cue
  ctx.cueFirePending = true;                                 // a release from here on races the queued launch (see cueRelease)
  ctx.cueCommitKeep = p.latched;                             // a latched pending must fire even though the hold object is already gone
  try { await playDeck(i, true); } finally { ctx.cueCommitKeep = false; }
}
// Tempo / SNAP changed with commits pending: re-read the boundary and re-schedule them.
async function cueReschedulePendings() {
  for (let i = 0; i < deckCtx.length; i++) {
    const ctx = deckCtx[i]; if (!ctx || !ctx.cuePendingFire) continue;
    const p = ctx.cuePendingFire;
    const ms = commitDelayMs(await msToBoundary(), quantPeriodMs(), p.kind === "relocate" ? CUE_FIRE_MARGIN_MS : 0);   // a relocate cannot be taken back: never re-aim it at a line too close to reach
    if (!ctx.cuePendingFire || ctx.cuePendingFire !== p) continue;   // resolved while we read
    clearTimeout(p.timer);
    p.boundaryAt = Date.now() + ms;                            // BEFORE any fire: a stale cueRelaunchAt made the return-stop fire straight into the queued trigger (Live drops it)
    if (ms <= CUE_FIRE_MARGIN_MS) { cueCommitFire(i).catch((e) => console.error(`cue commit deck ${i}:`, e.message)); continue; }
    p.timer = setTimeout(() => { cueCommitFire(i).catch((e) => console.error(`cue commit deck ${i}:`, e.message)); }, ms - CUE_FIRE_MARGIN_MS);
    broadcast({ t: "arm", index: i, kind: p.kind === "relocate" ? "seek" : "launch", landingBeat: p.beat, fillMs: ms, mode: null, hold: true });
  }
}
// track.stop_all_clips() CANCELS a queued clip trigger (clip.stop() cannot). Best-effort on a release inside the commit margin; a lost race falls back to cueParkOnLand.
function cueTryCancelFire(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.track) return;
  ctx.lastSelfFireAt = Date.now();
  ctx.track.sendCommand("stop_all_clips").catch(() => {});
  const delay = Math.max(300, (ctx.cueBoundaryAt || 0) - Date.now() + 400);
  setTimeout(() => {                                         // the cancel won iff the boundary passed with no launch -> finish the park
    const c = deckCtx[i]; if (!c || c.cueHold || c.cuePendingFire || live.playing[i]) return;
    c.cueFirePending = false;
    if (c.cueParkOnLand != null) {
      const b = c.cueParkOnLand; c.cueParkOnLand = null;
      c.stopMode = null;
      setPauseBeat(i, b);
      broadcast({ t: "cancelled", index: i });
    }
  }, delay);
}
async function cuePress(i, beat, fromCueBtn, loopBars) {
  const d = decks[i], ctx = deckCtx[i];
  if (!d || d.empty || !ctx || !ctx.clip || !Number.isFinite(beat)) return;
  if (!fromCueBtn) ctx.cueStopVia = null;                    // a pad-origin hold: its stops are never the CUE button's (the immediate-stop pref is CUE-scoped)
  if (!ctx.cueHold) ctx.cueHoldVia = fromCueBtn ? "cue" : "pad";   // which control OWNS this hold (the first press of a chain); clients draw it pressed
  if (!fromCueBtn && !ctx.cueHold && ctx.stopMode === "pause" && !ctx.stopStale && live.playing[i]) {
    // A PAUSE STILL LANDING: the pad acts as on a paused deck. The pause's queued stop becomes the return to this cue (the tap) and
    // a hold upgrades it to a relaunch on the same line: the CUE button's pair on a playing deck, with the stop already in Live.
    ctx.cueHold = { n: 1, beat, latched: false }; ctx.cueHoldVia = "pad";
    ctx.stopMode = "cue"; ctx.cueReturnBeat = beat; armStopWatch(i, "cue"); ctx.cueStopPre = Date.now();
    ctx.cuePauseLoop = { beat, bars: loopBars || 0 };        // the cue's loop: staged once the stop has parked (the tap), engaged once the relaunch lands (the hold)
    cueHoldSync(i);
    return cueHoldArm(i, beat, quantPeriodMs());
  }
  const returnPending = ctx.stopMode === "cue";              // a preview-release stop is still waiting on the grid -> a re-press re-enters the preview (stutter)
  const { hold, act } = holdPress(ctx.cueHold, { playing: !!live.playing[i], returnPending }, beat);
  ctx.cueHold = hold;
  if (act === "start") {                                     // parked -> park + stage now; the fire commits at boundary - margin iff still held
    setPauseBeat(i, beat);                                   // this alone IS the tap: park at the cue, marker pre-staged, nothing fired
    // CDJ rule: the cue point is set ONLY by pressing CUE on a paused deck. A hot-cue pad press passes here and must NOT claim it.
    cueLoopArm(i, beat, loopBars, false);
    if (fromCueBtn) ctx.tempCueBeat = beat;
    if (fromCueBtn && appPrefs.cueImmediate) {           // CDJ CUE: audition NOW (bare fire, marker staged). Hot-cue PADS keep riding the launch grid
      ctx.cueBoundaryAt = Date.now();
      ctx.cueFirePending = true;
      ctx.cueOffGrid = true;
      await withNoQuant(() => playDeck(i, true));
      cueHoldSync(i);
      return;
    }
    if (ctx.cuePendingFire && ctx.cuePendingFire.kind === "press") {   // second pad during the wait: re-park + retarget the SAME boundary commit
      const p = ctx.cuePendingFire; p.beat = beat;
      broadcast({ t: "arm", index: i, kind: "launch", landingBeat: beat, fillMs: Math.max(0, p.boundaryAt - Date.now()), mode: null, hold: true });
      return;
    }
    const ms = commitDelayMs(await msToBoundary(), quantPeriodMs());   // ONE read shared by timer and arm broadcast. need 0 = the next line (a regretted fire is cancellable: cueTryCancelFire)
    if (!ctx.cueHold) { cuePressAborted(i, ctx); return; }   // released during the boundary read -> the park above already did everything a tap needs
    if (ms <= CUE_FIRE_MARGIN_MS) {                          // nothing quantizes: fire now (instant press-to-sound)
      ctx.cueBoundaryAt = Date.now() + ms;
      ctx.cueFirePending = true;
      ctx.cueRaceUntil = Date.now() + ms + CUE_FIRE_MARGIN_MS;   // fired inside the margin: a release within the margin after the line is still a TAP
      await playDeck(i, true);                               // fromCuePress: this IS the preview's launch - it must not latch on its own hold
    } else {
      cueSchedulePending(i, beat, "press", ms);
      broadcast({ t: "arm", index: i, kind: "launch", landingBeat: beat, fillMs: ms, mode: null, hold: true });   // hold-tagged: the client draws it only once the press has proven a hold
    }
  } else if (act === "jump") {                               // playing -> relocate to the cue (the existing quantized jump/stutter)
    const pr = ctx.cuePendingFire;
    if (pr && pr.kind === "relocate" && ctx.cueHoldVia === "pad") { pr.beat = beat; pr.staged = false; ctx.cueReturnBeat = beat; if (ctx.cuePauseLoop) ctx.cuePauseLoop = { beat, bars: loopBars || 0 }; cueHoldSync(i); return; }   // a second pad while the hold's relaunch waits: the SAME line, the new cue
    if (returnPending) ctx.cueReturnBeat = beat;             // if the queued stop slips in mid-relaunch it now parks at the NEW cue
    if (loopBars > 0 && launchable(i) && !ctx.slipExit) {   // THE LAUNCH: the cue loop is one relaunch (the loop op chain: no loop verb interleaves)
      let done; const took = new Promise((r) => (done = r));
      queueLoopOp(i, "cue loop", async () => done(await launchCueLoopNow(i, beat, loopBars, done).catch((e) => { console.error(`[launch] deck ${i + 1} cue loop:`, e.message); return false; }))).finally(() => done(false));
      if (await took) { cueHoldSync(i); return; }
    }
    const b0 = d.beat0 || 0, len = d.lengthBeats || 1;
    await seekDeck(i, (beat - b0) / len, true);                 // seekDeck claims its own window: launchAt a RELAUNCH one, the scrub fallback a SCRUB one
    cueLoopArm(i, beat, loopBars, true);
  }
  cueHoldSync(i);
}
// A preview launch aborted before its fire: consume the park-on-land that will never land.
function cuePressAborted(i, ctx) {
  ctx.cueFirePending = false;
  if (ctx.cueParkOnLand != null) {
    const b = ctx.cueParkOnLand; ctx.cueParkOnLand = null;
    ctx.stopMode = null;
    setPauseBeat(i, b);
  }
  broadcast({ t: "cancelled", index: i });
}
// Return-to-cue stop on a PLAYING deck (stopMode "cue"). CUE-button stops honour cueImmediate via a momentary quant drop (serialized writes).
async function cueReturnNow(i, beat, quiet, tap) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip) return;
  const instant = !!tap || !!(appPrefs.cueImmediate && ctx.cueStopVia === "cue");   // tap = a pad tap whose fire won the race: never play on to a line
  if (!quiet) ctx.cueStopVia = null;                         // a pre-queued stop keeps the CUE origin: the release that confirms it is still a CUE stop
  ctx.stopMode = "cue"; ctx.cueReturnBeat = beat;            // claim the landing NOW: whatever stops this deck parks back at the cue
  // A relaunch still QUEUED: Live drops a stop aimed at it (stopMode "cue" would stick, buttons go dead). Wait for the landing, then stop.
  // Ask Live where the line is (one read, release path only) rather than claimRelaunch's upper bound.
  const cap = Math.max(1200, quantPeriodMs() + 500);          // a queued trigger can sit a FULL grid period out (4 bars = 8 s at 120 BPM)
  let wait = Math.max(0, (ctx.cueRelaunchAt || 0) + RELAUNCH_SETTLE_MS - Date.now());
  if (wait > 0) wait = Math.min(wait, (await msToBoundary()) + RELAUNCH_SETTLE_MS, cap);
  wait = Math.max(wait, Math.max(0, (ctx.cueScrubUntil || 0) - Date.now()));   // a pending SCRUB applies ~200 ms in; a stop before that is undone when it lands
  const seq = armStopWatch(i, "cue", wait);                   // the watchdog budget starts when the command actually goes out
  if (wait > 0) { setTimeout(() => { cueStopFire(i, seq, instant, quiet).catch((e) => console.error(`cue return deck ${i}:`, e.message)); }, wait); return; }
  await cueStopFire(i, seq, instant, quiet);
}
// The return stop itself; the seq/stopMode guard drops it if superseded while waiting.
async function cueStopFire(i, seq, instant, quiet) {
  const ctx = deckCtx[i];
  if (!ctx || !ctx.clip || ctx.stopSeq !== seq || ctx.stopMode !== "cue" || !live.playing[i]) return;
  ctx.cueRelaunchAt = 0;
  ctx.lastSelfFireAt = Date.now();
  try {
    if (instant) await withNoQuant(() => ctx.clip.stop());
    else { await ctx.clip.stop(); if (!quiet) armDeck(i, "stop", null, "pause"); }   // quiet = armed at PRESS: the red fill waits for the release that confirms the tap
  } catch (e) { console.error(`cue return deck ${i}:`, e.message); }
}
// The pre-queued stop is still the standing order: nothing relaunched over it and nothing else claimed the deck.
function cuePreStopStanding(i) {
  const ctx = deckCtx[i];
  return !!(ctx && ctx.cueStopPre && ctx.stopMode === "cue" && !ctx.stopStale && (ctx.cueRelaunchAt || 0) <= ctx.cueStopPre);
}
async function cueRelease(i, latch) {
  const ctx = deckCtx[i]; if (!ctx) return;
  const p = ctx.cuePendingFire;
  if (latch && ctx.cueHold) {                                // release dragged over Play (cueup latch:true): latch, then release normally
    ctx.cueHold = holdLatch(ctx.cueHold);
    cueLatchHint(i);                                         // an unquantized preview just became part of the mix - name the fix
    if (p) p.latched = true;                                 // the scheduled commit must outlive the hold (a latched hold releases to act "none")
  }
  const { hold, act, beat } = holdRelease(ctx.cueHold, !!live.playing[i]);
  ctx.cueHold = hold;
  const raceTap = !hold && !(p && p.latched) && Date.now() <= (ctx.cueRaceUntil || 0);   // a tap whose fire landed first (owner, 2026-10-03: stop at once)
  ctx.cueRaceUntil = 0;
  cueHoldSync(i);
  if (act === "none") noAction(i);                           // nothing lands from this release: the client must drop the pulse it armed
  if (!hold && p && !p.latched) cueCancelPending(i);         // the hold dissolved un-latched -> the commit must never fire
  if (act === "return") {                                    // stop back to the cue (a cancelled relocate lands here too = the CUE tap)
    if (p && !p.latched) broadcast({ t: "cancelled", index: i });   // the cancelled relocate's fill must go even for an instant stop
    if (cuePreStopStanding(i) && Math.abs((ctx.cueReturnBeat ?? beat) - beat) < 1e-6) {
      ctx.cueStopVia = null; ctx.cueStopPre = 0;             // THE TAP, already queued at press: nothing to send - just show the fill it has been riding silently
      armDeck(i, "stop", null, "pause");
    } else await cueReturnNow(i, beat, false, raceTap);
  } else if (act === "park") {                               // released before any launch landed
    if (ctx.cueFirePending && ctx.clip) {
      // The commit's fire is out: try the track-level cancel; the deferred return is the fallback for a lost race.
      ctx.cueParkOnLand = beat; ctx.cueParkInstant = raceTap;
      cueTryCancelFire(i);
    } else {                                                 // no fire went out -> the press-time park stands. THE TAP.
      ctx.stopMode = null;
      setPauseBeat(i, beat);
      broadcast({ t: "cancelled", index: i });               // clears the client's armed-launch fill
    }
  }
}
// A hold on a PLAYING deck whose return stop is already queued: the relaunch from the cue commits at boundary - margin iff still held.
async function cueHoldArm(i, beat, per) {
  const ctx = deckCtx[i];
  const ms = commitDelayMs(await msToBoundary(), per, per > 0 ? CUE_FIRE_MARGIN_MS : 0);   // never fire a relocate into a line too close to reach; keyed on the GRID, not the pre-queue
  if (deckCtx[i] !== ctx || !ctx.cueHold) return;            // released during the read: the queued stop lands on its own - exactly the tap
  if (ms <= CUE_FIRE_MARGIN_MS) {                            // nothing quantizes (SNAP None / stopped transport): relaunch from the cue immediately (CDJ back-cue feel)
    ctx.lastSelfFireAt = Date.now();
    ctx.cueRelaunchAt = Date.now() + RELAUNCH_SETTLE_MS;
    try { await launchAt(i, beat); } catch (e) { console.error(`cue relocate deck ${i}:`, e.message); }
  } else {
    const rec = cueSchedulePending(i, beat, "relocate", ms);
    broadcast({ t: "arm", index: i, kind: "seek", landingBeat: beat, fillMs: ms, mode: null, hold: true });   // a relocate is a JUMP, not a start: the seek fill lands itself
    // stage the marker during the wait so the commit is a bare fire (a playing clip reads start_marker only on the next fire)
    if (ctx.pendingArm) { try { await ctx.pendingArm; } catch {} }
    if (ctx.cuePendingFire === rec && rec.beat === beat) { const st = await launchAt(i, beat, true).catch(() => false); if (rec.beat === beat) rec.staged = st; }   // a second pad retargeted it meanwhile: the commit moves the marker itself
  }
}
// Transport CUE. PLAYING: hold relocates to the temp cue (commits at boundary - margin), a TAP is a quantized stop back to it; release over Play latches.
// PARKED: hold-to-play preview (cuePress path). Pressed during a pad preview: ends it.
async function cueTransport(i, on) {
  const d = decks[i], ctx = deckCtx[i];
  if (!d || d.empty || !ctx || !ctx.clip) return;
  if (!on) return cueRelease(i);
  if (live.playing[i]) {
    if (ctx.cueHold) { ctx.cueHold = { ...ctx.cueHold, n: 1, latched: false }; ctx.cueStopVia = "cue"; return cueRelease(i); }   // CUE during a pad preview = release-all: back to the preview's cue
    const landing = ctx.stopMode === "pause" && !ctx.stopStale;   // a PAUSE still landing: the deck still sounds, so CUE is the playing deck's CUE (back to the cue point) and the pause's stop is its return, already queued
    if (ctx.stopMode != null && !ctx.stopStale && !landing) { noAction(i); return; }   // a stop/return is already landing -> nothing to add (say so); stopStale = the watchdog gave up, let it through
    const beat = ctx.tempCueBeat != null ? ctx.tempCueBeat : deckStartBeat(i);
    ctx.cueHold = { n: 1, beat, latched: false };            // a hold the release resolves via holdRelease (playing -> "return" = the stop back to the cue)
    ctx.cueStopVia = "cue"; ctx.cueHoldVia = "cue";
    ctx.cueStopPre = 0;
    cueHoldSync(i);
    const per = quantPeriodMs();
    // CDJ CUE (pref cueImmediate): press jumps now and plays, release stops instantly. Nothing is queued.
    if (appPrefs.cueImmediate) {
      if (landing) { ctx.stopMode = null; clearTimeout(ctx.stopWatch); }   // the fire below overrides the pause's stop (as ESC's re-fire does)
      ctx.cueOffGrid = true;                                 // an unquantized relocate is off Live's launch grid until something re-snaps it
      ctx.lastSelfFireAt = Date.now();
      // FAST PATH: the marker is already at the temp cue after a parked launch: bare fire (~15 ms vs ~120 ms launchAt).
      const staged = ctx.armedBeat != null && Math.abs(ctx.armedBeat - beat) < 0.05 && ctx.markerMoved && !ctx.launchJob;   // a job in flight may restage the marker: launchAt yields to it
      try {
        if (ctx.pendingArm) { try { await ctx.pendingArm; } catch {} }   // never fire mid marker write
        if (staged) await withNoQuant(() => { claimRelaunch(ctx); ctx.fireAt = Date.now(); return ctx.clip.fire(); });
        else await withNoQuant(async () => {
          // launchAt refuses a looping clip / DJ loop: fall back to the absolute scrub like seekDeck.
          if (!(await launchAt(i, beat))) { try { claimScrub(ctx); await ctx.clip.scrub(beat); await ctx.clip.stopScrub(); } catch (e) { console.error(`cue scrub deck ${i}:`, e.message); } }
        });
      } catch (e) { console.error(`cue relocate deck ${i}:`, e.message); }
      if (LAUNCH_LOG) logCueHold(i, ctx, { beat, staged }, true);
      return;
    }
    // ARM THE DEFAULT OUTCOME NOW: queue the return stop at press; a later fire() in the same quant window OVERRIDES it.
    // That pair makes tap-vs-hold exact with no hold timer. Skipped when nothing quantizes or the stop is immediate.
    const preQueue = per > 0 && !appPrefs.cueImmediate;
    if (preQueue && landing) { ctx.stopMode = "cue"; ctx.cueReturnBeat = beat; armStopWatch(i, "cue"); ctx.cueStopPre = Date.now(); }
    else if (preQueue) { await cueReturnNow(i, beat, true); ctx.cueStopPre = Date.now(); }
    return cueHoldArm(i, beat, per);
  }
  const beat = ctx.pausedBeat != null ? ctx.pausedBeat : (d.pausedBeat != null ? d.pausedBeat : deckStartBeat(i));
  ctx.cueStopVia = "cue";
  return cuePress(i, beat, true);                            // parked -> preview from the parked cue while held (same deferred commit; a tap is truly silent)
}

// ---------- launch configuration, normalized ONCE per bind ----------
// Trigger (fire() stops a playing Toggle clip), global quant (a per-clip value overrides SNAP), no Legato (defeats every marker stage, silently).
// Live 12's LOM has no follow_action_* on Clip.
const LAUNCH_SAFE = { launch_mode: 0, launch_quantization: 0, legato: false };
async function normalizeLaunch(ctx, clip, was, stemSnap) {
  if (ctx.launchNorm) return;                                                 // once per bind: a rebuild must never re-read normalized values as "the user's"
  ctx.launchNorm = true;
  if (clip.members && stemSnap) {                                             // STEM DECK: each stem from ITS own config (one Toggle stem would stop on every relaunch)
    const mem = clip.members.map((c, k) => ({ clip: c, was: { launch_mode: stemSnap[k].launch_mode, launch_quantization: stemSnap[k].launch_quantization, legato: stemSnap[k].legato } }));
    const todo = mem.map((m) => ({ m, keys: Object.keys(LAUNCH_SAFE).filter((p) => m.was[p] != null && m.was[p] !== LAUNCH_SAFE[p]) })).filter((x) => x.keys.length);
    if (!todo.length) return;
    ctx.launchOrig = ctx.launchOrig || { clip, was: {}, members: mem };
    try { await burst(todo.map(async ({ m, keys }) => { for (const p of keys) await m.clip.set(p, LAUNCH_SAFE[p]); })); }
    catch (e) { console.error("normalizeLaunch (stems):", e.message); ctx.launchNorm = false; return; }
    console.log(`[launch] "${ctx.name}": ${todo.length} stem(s) set to Trigger / global quantization / no legato (restored on unload)`);
    return;
  }
  const diff = Object.keys(LAUNCH_SAFE).filter((k) => was[k] !== LAUNCH_SAFE[k]);
  if (!diff.length) return;                                                   // the ordinary clip: nothing to write, nothing to restore
  ctx.launchOrig = ctx.launchOrig || { clip, was };                           // recorded BEFORE the writes and NEVER overwritten (a failed write would bake half-normalized state in)
  for (const k of diff) { try { await clip.set(k, LAUNCH_SAFE[k]); } catch (e) { console.error(`normalizeLaunch ${k}:`, e.message); ctx.launchNorm = false; return; } }
  console.log(`[launch] "${ctx.name}": ${diff.map((k) => `${k} ${JSON.stringify(was[k])}->${JSON.stringify(LAUNCH_SAFE[k])}`).join(", ")} (restored on unload)`);
}
// Every markerMoved write goes through here: `markGen` tells a refused launch whether anything else wrote it since its send.
function markMoved(ctx, v) { ctx.markerMoved = v; ctx.markGen = (ctx.markGen || 0) + 1; }
function takeLaunchOrig(ctx) { const o = ctx.launchOrig; ctx.launchOrig = null; ctx.launchNorm = false; return o; }   // synchronous claim: the next bind must never see a stale launchNorm
async function restoreLaunch(o, touched = null) {                              // put the user's clip back exactly as they had it
  if (touched) { try { await batchSteps(touched, Object.entries(LAUNCH_SAFE).map(([k, v]) => ["set", k, v])); } catch { for (const [k, v] of Object.entries(LAUNCH_SAFE)) { try { await touched.set(k, v); } catch {} } } }   // a launch wrote its config: the bind's values first, safe ones too
  if (!o) return;
  if (o.members) { await Promise.all(o.members.map((m) => restoreLaunch({ clip: m.clip, was: Object.fromEntries(Object.keys(LAUNCH_SAFE).map((p) => [p, m.was[p] == null ? LAUNCH_SAFE[p] : m.was[p]])) }))); return; }   // STEM DECK: each stem to its own
  for (const k of Object.keys(LAUNCH_SAFE)) {
    if (o.was[k] === LAUNCH_SAFE[k]) continue;
    try { await o.clip.set(k, o.was[k]); } catch (e) { console.error(`restoreLaunch ${k}:`, e.message); }
  }
}
// ---------- instant launch-at-a-beat (start_marker + fire, not the ~200 ms scrub) ----------
// restoreClip: marker + brace back to ctx.origClip. Brace writes stick only while looping is ON; moving start_marker drags loop_start.
// MARKER AND BRACE ONLY: the launch config belongs to bind/unbind (this also runs mid-session on stop).
// The loop's BASE, read once before the first loop write: what the exit puts back. A stem deck keeps every stem's own
// (the group's snapshot, one burst) and the scalars are the leader's; with looping off Live reports the markers as the brace.
async function loopBaseSnapshot(c) {
  if (c.snapshot) {
    const members = (await c.snapshot()).map((x) => ({ looping: x.looping, loopStart: x.loop_start, loopEnd: x.loop_end, startMarker: x.start_marker, warping: x.warping }));
    return { ...members[0], members };
  }
  const [looping, loopStart, loopEnd, startMarker] = await Promise.all([c.get("looping").catch(() => false), c.get("loop_start").catch(() => null), c.get("loop_end").catch(() => null), c.get("start_marker").catch(() => null)]);
  return { looping, loopStart, loopEnd, startMarker };
}
// THE ONE BRACE WRITER, looping already on: Live refuses a loop_start at or past loop_end (the bridge throws), so the order
// comes from the clip's current brace (bracePlan); a stem deck orders every stem from its own (the group's setBrace).
async function writeBrace(clip, loopStart, loopEnd) {
  if (clip.setBrace) return clip.setBrace(loopStart, loopEnd);
  const [step1, step2] = bracePlan([await clip.get("loop_start").catch(() => null)], loopStart, loopEnd)[0];
  await clip.set(step1[0], step1[1]); await clip.set(step2[0], step2[1]);
}
async function restoreClip(clip, orig) {
  if (!clip || !orig) return;
  if (clip.members && orig.members) {                                          // STEM DECK: every stem to ITS own home in one burst
    const lead = orig.members[0] || {};
    await Promise.all(clip.members.map((m, k) => { const o = { ...(orig.members[k] || {}) }; if (orig.looping != null && orig.looping !== lead.looping) o.looping = orig.looping; return restoreClip(m, o); }));
    return;
  }
  // UNWARPED: restore via loop_start ONLY (start_marker is read-only and follows it); a looping-ON write would FORCE WARP ON.
  if (orig.warping === false) {
    try {
      if (orig.loopStart != null) await clip.set("loop_start", orig.loopStart);   // drags start_marker home with it
    } catch (e) { console.error("restoreClip (unwarped):", e.message); }
    return;
  }
  // ONE PASS (8g): the whole way home as one datagram on a plain clip. A refused brace end (behind the current start) -> start-first in a
  // second pass; a refused marker -> only the Loop switch is still owed (the chain swallows that refusal too); anything else -> the chain.
  if (live.batch && !clip.members) {
    const plan = restorePlan(orig);
    const run = async (steps) => { try { await batchSteps(clip, steps); return null; } catch (e) { if (e.step == null) throw e; return e; } };   // null = done, an Error = the refused step, a throw = no runner
    try {
      let steps = plan.first, r = await run(steps);
      if (r && r.step === 1 && plan.onEndRefused) { steps = plan.onEndRefused; r = await run(steps); }
      if (r && isMarker(steps, r.step)) r = await run(plan.switchOnly);
      if (!r) return;
      throw r;
    } catch (e) { console.error(`restoreClip: batch -> chain (${e.message})`); }
  }
  try {
    await clip.set("looping", true);
    if (orig.loopStart != null && orig.loopEnd != null && orig.loopEnd > orig.loopStart) await writeBrace(clip, orig.loopStart, orig.loopEnd);
    else { if (orig.loopEnd != null) await clip.set("loop_end", orig.loopEnd); if (orig.loopStart != null) await clip.set("loop_start", orig.loopStart); }
    if (orig.startMarker != null) { try { await clip.set("start_marker", orig.startMarker); } catch {} }   // a refused marker never keeps the Loop switch from going home
    await clip.set("looping", !!orig.looping);
  } catch (e) { console.error("restoreClip:", e.message); }
}
// Everything the app wrote goes home: marker + brace, then launch config. Sequential: concurrent sets on one clip drop silently.
// `playing`: the clip is sounding and nothing the DJ hears may change under the head (quit mid-set, a deck swap): the brace, the
// warp mode and the key stay as they sound; only the start marker (harmless while playing, skipped inside a DJ loop where Live would
// pull the brace after it) and the launch config go home. A parked clip goes home whole, a DJ loop included.
async function restoreBoundClip(ctx, { playing = false } = {}) {
  const o = takeLaunchOrig(ctx), touched = ctx.launchTouched; ctx.launchTouched = null;   // claimed first, so a re-bind normalizes fresh even if the writes below throw
  if (ctx.pitchInFlight) { try { await ctx.pitchInFlight; } catch {} }         // KEY SHIFT: one set at a time on a clip
  if ((ctx.markerMoved || ctx.djLoop) && ctx.clip && ctx.origClip) {
    if (!playing) { try { await restoreClip(ctx.clip, ctx.origClip); } catch {} }
    else if (!ctx.djLoop && ctx.origClip.warping !== false && ctx.origClip.startMarker != null) { try { await ctx.clip.set("start_marker", ctx.origClip.startMarker); } catch {} }
    markMoved(ctx, false);
  }
  if (!playing && ctx.modeMoved && ctx.clip && ctx.modeBase != null) {        // WARP MODE PER CUE: the mode goes home with the marker (teardown / swap / quit - never a stop)
    modeClearTimer(ctx); if (ctx.modeInFlight) { try { await ctx.modeInFlight; } catch {} }
    try { await ctx.clip.set("warp_mode", ctx.modeBase); ctx.modeCur = ctx.modeBase; } catch {} ctx.modeMoved = false;
  }
  if (!playing && ctx.clip && ctx.pitchBase && ctx.pitchCur && (ctx.pitchShift || !samePitch(ctx.pitchCur, ctx.pitchBase))) { try { await pitchRestoreBound(ctx); } catch {} }   // KEY SHIFT: the transpose goes home (never on a stop)
  await restoreLaunch(o, touched);
}
// STATE THAT RIDES A REBUILD: a deck torn down and built again on the SAME clip keeps what the app wrote and owes on it, and nothing
// is written under the head (a brace written back under a playing loop teleports it; a pitch or mode write is heard). A clip that
// does not come back goes home after the build (`restoreCarried`).
const CARRY_KEYS = ["origClip", "markerMoved", "armedBeat", "djLoop", "djLoopSaved", "djLoopFromCue", "vh", "cueLoopPending", "modeBase", "modeCur", "modeMoved",
                    "pitchBase", "pitchCur", "pitchShift", "pitchMoved", "gainWant", "gainDb", "gainFile", "launchTouched"];
function carryOf(ctx, playing) {
  const c = ctx.clip && ctx.clip.raw ? ctx.clip : null; if (!c) return null;
  const fields = {}; for (const k of CARRY_KEYS) fields[k] = ctx[k];
  return { clipId: c.raw.id, clip: c, track: ctx.track, slot: ctx.playingSlotIdx, playing: !!playing, launchOrig: takeLaunchOrig(ctx), fields, taken: false };
}
async function restoreCarried(carry) {
  if (!carry || carry.taken) return;
  if (carry.playing && !carry.rides && carry.track && carry.slot >= 0) {
    // STILL SOUNDING AND NO DECK HOLDS IT (its track stopped being a deck): nothing is written under the head, and Live ignores a
    // start_marker write there anyway. It rides as an eject's record does (8f), with no deadline and no stop of ours: home WHOLE
    // once it stops, taken back by the bind if a deck holds the clip again.
    carry.rides = true; carry.playing = false; carry.deck = -1; carry.trackId = carry.track.raw ? carry.track.raw.id : null; carry.at = Date.now();
    ejectOwed.set(carry.clipId, carry); ejectWatch(carry);
    return;
  }
  carry.taken = true;
  try { await restoreBoundClip({ clip: carry.clip, ...carry.fields, launchOrig: carry.launchOrig }, { playing: carry.playing || !!carry.quitPlaying }); } catch {}
}
async function restoreAllMovedMarkers() {                                       // SIGINT/SIGTERM: put every deck's clip back before exit; a playing clip keeps what it sounds like
  await Promise.all([...(deckCtx || []).map((ctx, i) => (ctx ? Promise.all([restoreBoundClip(ctx, { playing: !!live.playing[i] }).catch(() => {}), stemsHome(ctx).catch(() => {})]) : null)).filter(Boolean),
                     ...[...ejectOwed.values()].map((rec) => { if (rec.rides) rec.quitPlaying = true; return ejectFlush(rec, "quit"); })]);   // ...and a clip whose eject stop has not landed yet goes home WHOLE: the DJ asked for it to be gone, and Live still holds its queued stop
}

// EJECT ON A PLAYING DECK: an eject issues a QUANTIZED stop, so the clip sounds on for up to a grid period. Nothing it owes is
// written until that stop has LANDED (the 8e rule: no brace, warp mode or transpose write under a head the DJ can hear), and
// then it goes home WHOLE - the .als is never left altered. docs/transport-cue.md 8f.
const ejectOwed = new Map();                                                    // clip id -> the carry record an ejected clip still owes
function ejectDefer(i, ctx) {
  const rec = carryOf(ctx, false);                                              // playing:false = the FULL restore, run once the stop lands
  if (!rec) return;
  rec.deck = i; rec.track = ctx.track; rec.trackId = ctx.track && ctx.track.raw ? ctx.track.raw.id : null;
  rec.slot = ctx.playingSlotIdx; rec.at = Date.now(); rec.prevRestore = ctx.pendingRestore; rec.prevArm = ctx.pendingArm;
  // The deck owes NOTHING on this clip from here on, so bindDeck's clip-change restore and the stop's own park write nothing.
  modeClearTimer(ctx);
  ctx.origClip = null; markMoved(ctx, false); ctx.armedBeat = null; ctx.armWant = null;
  loopTimersCancel(ctx); loopStateReset(ctx); ctx.cueLoopPending = null; ctx.roll = null; ctx.slipExit = null;
  ctx.loopEpoch = (ctx.loopEpoch || 0) + 1; ctx.loopGuard = null;               // a loop op queued against the outgoing clip is skipped by the epoch
  modeResetCtx(ctx); pitchResetCtx(ctx);
  ejectOwed.set(rec.clipId, rec);
  ejectWatch(rec);
}
// The LANDING is Live dropping the clip from the track's playing slot (measured: playing_slot_index goes to -2 the same sample
// the position stops advancing). The slot listener is the fast path; this poll is the backstop. Decisions: eject-restore.js.
function ejectWatch(rec) {
  const budget = ejectBudgetMs(quantPeriodMs());
  rec.deadline = rec.rides ? Infinity : Date.now() + budget;                    // a riding clip (restoreCarried) is the DJ's to stop: it waits as long as it sounds
  const poll = rec.rides ? EJECT_RIDE_POLL_MS : EJECT_POLL_MS;
  const tick = async () => {
    rec.timer = null;
    if (rec.taken || ejectOwed.get(rec.clipId) !== rec) return;
    if (rec.rides && !liveConnected) { rec.timer = setTimeout(tick, poll); return; }   // a dropped bridge says nothing about a clip that may play for minutes
    let idx;
    try { idx = await rec.track.get("playing_slot_index"); } catch { idx = undefined; }
    const say = ejectVerdict({ idx, slot: rec.slot, isPlaying: live.isPlaying, connected: liveConnected, overdue: Date.now() >= rec.deadline, retried: !!rec.retried });
    if (say === "home") return void ejectFlush(rec, Date.now() >= rec.deadline ? "timebox" : "poll");
    if (say === "retry") {                                                      // ASK AGAIN, once: a trigger queued from outside can swallow a stop (probe E)
      rec.retried = true; rec.deadline = Date.now() + budget;
      const c = deckCtx[rec.deck]; if (c) c.lastSelfFireAt = Date.now();
      console.warn(`[eject] deck ${rec.deck + 1}: the quantized stop has not landed - re-issuing once`);
      try { await rec.clip.stop(); } catch {}
    }
    rec.timer = setTimeout(tick, poll);
  };
  rec.timer = setTimeout(tick, poll);
}
async function ejectFlush(rec, why) {
  if (rec.taken || ejectOwed.get(rec.clipId) !== rec) return;
  clearTimeout(rec.timer); rec.timer = null;
  ejectOwed.delete(rec.clipId);
  for (const p of [rec.prevArm, rec.prevRestore]) if (p) { try { await p; } catch {} }   // a stage still writing the marker, or a restore already running: never two write sequences on one clip
  const ms = Date.now() - rec.at;
  await restoreCarried(rec);
  if (why === "timebox") console.log(`[eject] deck ${rec.deck + 1}: clip home ${ms} ms after the press (${why})`);
}
// The stop landed on this deck's track (its playing_slot_index moved off the ejected slot).
function ejectLanded(ctx, idx) {
  const tid = ctx && ctx.track && ctx.track.raw ? ctx.track.raw.id : null;
  for (const rec of [...ejectOwed.values()]) if (rec.trackId != null && rec.trackId === tid && idx !== rec.slot) ejectFlush(rec, "landed").catch(() => {});
}
// Launch deck i AT `beat` instantly + grid-synced: move start_marker, fire(). Marker goes HOME via restoreClip. Returns false when it can't (caller scrubs).
async function launchAt(i, beat, stageOnly) {
  const ctx = deckCtx[i], d = decks[i];
  if (!ctx || !ctx.clip || !d || d.empty) return false;
  const orig = ctx.origClip;
  if (ctx.modeInFlight) { try { await ctx.modeInFlight; } catch {} }           // WARP MODE PER CUE: never move the marker beside a mode write on the same clip
  if (ctx.pitchInFlight) { try { await ctx.pitchInFlight; } catch {} }         // KEY SHIFT: nor beside a pitch set
  if (!orig) return false;
  // A clip already looping (Live's switch or a DJ loop): a bare start_marker write sticks and fire() starts at it (probes P7/P8, docs/transport-cue.md).
  // It skips the one-shot looping-off and brace widen, so the marker must land INSIDE the current brace; outside it, refuse.
  const keepLoop = !!orig.looping || !!ctx.djLoop;
  if (keepLoop && ctx.warping !== false) {
    const [lo, hi] = ctx.djLoop
      ? [ctx.djLoop.inBeat, ctx.djLoop.inBeat + ctx.djLoop.beats]                    // the ACTIVE loop's brace - the clip's own saved one is not what is playing
      : [Math.min(orig.loopStart ?? -Infinity, orig.loopEnd ?? Infinity), Math.max(orig.loopStart ?? -Infinity, orig.loopEnd ?? Infinity)];
    if (!(beat >= lo - 1e-6 && beat <= hi + 1e-6)) { return false; }
  }
  // UNWARPED: loop_start (writable, drags start_marker) -> verify via start_marker -> fire. No looping writes, loop_end untouched.
  if (ctx.warping === false) {
    const c2 = ctx.clip;
    if (ctx.djLoop) { return false; }   // setLoop refuses unwarped decks, so this can't happen; the branch writes loop_start, the loop's own in-point
    if (ctx.pendingRestore) { try { await ctx.pendingRestore; } catch {} }   // never write over a just-stopped restore still in flight
    markMoved(ctx, true);
    try {
      if (!!live.playing[i] && !ctx.launchNorm && orig.launchMode !== 0) await c2.set("launch_mode", 0);   // the bind already normalized to Trigger; this only runs if that failed
      await c2.set("loop_start", beat);
      let stuck = false;
      for (let k = 0; k < 5; k++) {
        const got = await c2.get("start_marker").catch(() => null);                     // start_marker follows loop_start on unwarped clips
        if (got != null && Math.abs(got - beat) < 0.05) { stuck = true; break; }
        await new Promise((r) => setTimeout(r, 12));
      }
      if (!stuck) { await restoreClip(c2, orig); markMoved(ctx, false); ctx.armedBeat = null; return false; }
      ctx.armedBeat = beat;                                                    // same invariant as the warped branch below: markerMoved set => armedBeat names where the marker is
      if (stageOnly) return true;
      ctx.lastSelfFireAt = Date.now();
      claimRelaunch(ctx);                                                      // the fire below queues a trigger; a cue return issued before it lands would be dropped by Live
      ctx.fireAt = Date.now();
      await c2.fire();
      return true;
    } catch (e) {
      console.error(`launchAt deck ${i} (unwarped):`, e.message);
      try { await restoreClip(c2, orig); } catch {}
      markMoved(ctx, false);
      return false;
    }
  }
  const c = ctx.clip;
  if (ctx.pendingRestore) { try { await ctx.pendingRestore; } catch {} }       // don't move the marker while a prior just-stopped restore is still writing it
  if (ctx.launchJob) { await launchYield(ctx); if (deckCtx[i] !== ctx || ctx.clip !== c) return false; }   // THE LAUNCH: a waiting job's stage would overwrite this marker
  const playing = !!live.playing[i];                                           // a PLAYING clip in Toggle/Gate/Repeat mode STOPS on fire() instead of relaunching -> force Trigger first
  markMoved(ctx, true);                                                      // about to dirty the clip -> guarantee a later restore even if a write throws midway
  try {
    // A launch_mode write is a PASS OF ITS OWN, ahead: in the write pass it hides that pass's other writes from the next pass's fire (8g).
    if (playing && !ctx.launchNorm && orig.launchMode !== 0) await c.set("launch_mode", 0);   // already Trigger on a normalized deck: writes nothing here
    // WIDEN the brace so `beat` sits inside it: Live rejects a start_marker past loop_end. restoreClip restores the brace. (keepLoop: looping is on and the brace is the user's loop: touch neither.)
    const sig = d.sigNum || 4, lo0 = Math.min(d.beat0 || 0, orig.loopStart || 0, beat) - sig;
    const hi0 = Math.max(orig.loopEnd || 0, (d.beat0 || 0) + (d.lengthBeats || 0), beat) + sig;
    let stuck = false, via = "chain";
    // ONE PASS (8g): the stage as one datagram, the marker read back IN the pass (fresh 70/70). A throw (a refused step, an old
    // script, the chain switch) falls to the chain below; the fire is a later datagram either way, so it lands in a later pass.
    if (live.batch && (!c.members || c.batch)) {
      const steps = keepLoop ? [["set", "start_marker", beat], ["get", "start_marker"]]
        : [["set", "looping", true], ["set", "loop_end", hi0], ["set", "loop_start", lo0], ["set", "start_marker", beat], ["get", "start_marker"], ["set", "looping", false]];
      try {
        const r = await batchSteps(c, steps), ri = keepLoop ? 1 : 4, got = r[ri];
        via = "batch";
        if ((r.all || [r]).every((a) => a && a[ri] != null && Math.abs(a[ri] - beat) < 0.05)) stuck = true;   // a stem deck: EVERY stem's marker landed (a group read answers null unless all agree)
        else { const g2 = await c.get("start_marker").catch(() => null); if (g2 != null && Math.abs(g2 - beat) < 0.05) stuck = true; }   // one late look, then the clamped-marker verdict below
      } catch { via = "chain"; }
    }
    if (via === "chain") {
      // THE CHAIN: one pass per hop. Concurrent sets as separate datagrams are NOT the batch (the fire's view, 8g): keep them sequential.
      if (!keepLoop) { await c.set("looping", true); await c.set("loop_end", hi0); await c.set("loop_start", lo0); }   // marker writes need looping ON (verified)
      await c.set("start_marker", beat);
      for (let k = 0; k < 5; k++) {                                              // VERIFY the write landed before firing; never sticks -> restore and return false (caller scrubs)
        const got = await c.get("start_marker").catch(() => null);
        if (got != null && Math.abs(got - beat) < 0.05) { stuck = true; break; }
        await new Promise((r) => setTimeout(r, 12));
      }
    }
    if (!stuck) { await restoreClip(c, orig); markMoved(ctx, false); ctx.armedBeat = null; return false; }
    ctx.armedBeat = beat;                                                      // INVARIANT for armMarker's early-out: while markerMoved is set, armedBeat names where the marker ACTUALLY is
    if (!keepLoop && via === "chain") await c.set("looping", false);           // one-shot: play forward from `beat`; a clip the USER set to loop keeps looping (the batch wrote it in its pass)
    if (stageOnly) return true;                                                // PRE-STAGE only (armMarker): the caller fires later, so Play is a bare fire()
    ctx.lastSelfFireAt = Date.now();                                           // app-initiated launch -> the fired_slot_index observer skips it
    claimRelaunch(ctx);                                                        // the fire below queues a trigger; a cue return issued before it lands would be dropped by Live
    const _bp = modeBoundaryProbe(i, beat);                                    // WARP MODE PER CUE: read the boundary beside the fire (a get, never a set)
    ctx.fireAt = Date.now();   // probe flags: press-to-fire
    await c.fire();
    _bp.then((at) => { if (at != null) modeScheduleAt(i, at, beat); }).catch(() => {});
    return true;
  } catch (e) {
    console.error(`launchAt deck ${i}:`, e.message);
    try { await restoreClip(c, orig); } catch {}                              // failed mid-write -> put the clip back so the scrub fallback sees a clean one-shot
    markMoved(ctx, false);
    return false;
  }
}
// THE definition of "this clip IS a loop" (armMarker and playDeck's resume must agree): Loop switch ON and <= 32 bars. Full tracks often have the switch on.
function isLoopClip(i) {
  const ctx = deckCtx[i], d = decks[i];
  const sig = (d && d.sigNum) || live.sig || 4;
  return !!(ctx && ctx.origClip && ctx.origClip.looping && d && d.lengthBeats > 0 && d.lengthBeats <= 32 * sig);
}
// PRE-STAGE the start cue at CUE time so Play is a BARE fire() (launchAt at play time ~79 ms can slip a bar). Sets ctx.armedBeat.
// Serialized on ctx.pendingArm (Play awaits it); rapid re-cues COALESCE via ctx.armWant. markerMoved -> restored HOME on stop/swap/teardown.
function armMarker(i, beat) {
  const ctx = deckCtx[i]; if (!ctx) return;
  const orig = ctx.origClip;
  // A clip with its Loop switch on stages too (P7); only a REAL loop is excluded (resume fires it from the loop start).
  if (ctx.djLoop || !orig || isLoopClip(i) || !ctx.clip || !decks[i] || decks[i].empty || live.playing[i]) { ctx.armedBeat = null; ctx.armWant = null; return; }   // (unwarped decks stage too - launchAt's loop_start branch handles their domain)
  // ALREADY STAGED HERE -> no writes (the common case; the 6-read stage cost 50 ms of a 156 ms CUE press). Sound because every path that sends the marker HOME clears markerMoved.
  if (ctx.markerMoved && ctx.armedBeat === beat && ctx.armWant === beat) return;
  ctx.armWant = beat;                                                         // latest cue wins
  const prev = ctx.pendingArm;
  ctx.pendingArm = (async () => {
    if (prev) { try { await prev; } catch {} }                                // serialize: never two marker writes in flight on the same clip
    if (ctx.armWant !== beat || live.playing[i]) return;                      // superseded by a newer cue (coalesce - skip the Live writes) or the deck started playing
    const ok = await launchAt(i, beat, true);                                 // stageOnly -> move + verify the marker, DON'T fire
    ctx.armedBeat = ok ? beat : null;                                         // armed -> Play bare-fires here; failed -> Play falls back to launchAt
  })();
}

// Header BPM scrub: Live's project tempo, clamped 20-999; the listener echoes it back.
async function setTempo(bpm) {
  if (!ableton || !isFinite(bpm)) return;
  const t = Math.max(20, Math.min(999, bpm));
  try { await ableton.song.set("tempo", t); live.tempo = t; broadcastTick(); }
  catch (e) { console.error("setTempo:", e.message); }
}
// Header SNAP scrub: Live's global launch quantization, guarded to the known enum.
async function setQuant(q) {
  if (!ableton || !QUANT_ENUM.has(q)) return;
  try { await ableton.song.set("clip_trigger_quantization", q); live.quantization = q; broadcastTick(); }
  catch (e) { console.error("setQuant:", e.message); }
}
// Before arming REC: stopped -> move the playhead past the last event and drop a "New mix" locator (append, never overwrite); rolling -> warn. All best-effort.
async function prepareArrangementForRecord() {
  const barBeats = live.sig || 4;
  const barOf = (b) => Math.floor(b / barBeats + 1e-6) + 1;                      // 1-indexed bar for the status message
  const lastEvent = Number(await ableton.song.get("last_event_time").catch(() => 0)) || 0;
  let startAt = Number(await ableton.song.get("current_song_time").catch(() => 0)) || 0;
  const wouldOverwrite = lastEvent > 1e-4 && startAt < lastEvent - 1e-4;         // playhead sits inside/before existing material
  if (live.isPlaying) {                                                          // never relocate a rolling transport (jump mid-play = disruptive)
    if (wouldOverwrite) broadcast({ t: "status", msg: "Heads up: the Arrangement has material near the playhead - REC may overwrite it. Stop, move Live's playhead past the material, then arm REC.", kind: "error" });
    console.log(`[rec] arm while playing: lastEvent=${lastEvent.toFixed(2)} cur=${startAt.toFixed(2)} wouldOverwrite=${wouldOverwrite} (no relocate)`);
    return;
  }
  let appended = false;
  if (wouldOverwrite) {
    startAt = Math.ceil(lastEvent / barBeats - 1e-6) * barBeats;                 // first bar boundary at/after the last event
    await ableton.song.set("current_song_time", startAt).catch(() => {});
    broadcast({ t: "status", msg: `Arrangement already has material - the new take will append after it, from bar ${barOf(startAt)}.`, kind: "hint" });
    appended = true;
  }
  // "New mix" locator at the record start, unless one is already there (setOrDeleteCue TOGGLES and would delete it).
  const cues = await ableton.song.get("cue_points").catch(() => []);
  const times = await Promise.all(cues.map((c) => c.get("time").catch(() => null)));
  if (times.some((t) => t != null && Math.abs(t - startAt) < 1e-3)) {            // a locator is already here -> leave it be
    console.log(`[rec] arm: lastEvent=${lastEvent.toFixed(2)} start=${startAt.toFixed(2)} appended=${appended} locator=already-present`);
    return;
  }
  const names = await Promise.all(cues.map((c) => c.get("name").catch(() => "")));
  const n = names.filter((nm) => /^New mix/i.test(nm || "")).length;             // number repeat takes: New mix, New mix 2, ...
  const label = n ? `New mix ${n + 1}` : "New mix";
  await ableton.song.setOrDeleteCue().catch(() => {});                           // creates a locator at current_song_time (== startAt)
  const after = await ableton.song.get("cue_points").catch(() => []);
  const at = await Promise.all(after.map((c) => c.get("time").catch(() => null)));
  const idx = at.findIndex((t) => t != null && Math.abs(t - startAt) < 1e-3);
  if (idx >= 0) await after[idx].set("name", label).catch(() => {});
  console.log(`[rec] arm: lastEvent=${lastEvent.toFixed(2)} start=${startAt.toFixed(2)} appended=${appended} locator="${label}"@${startAt.toFixed(2)}${idx < 0 ? " (created, name unset)" : ""}`);
}
// Header REC: arm/disarm ARRANGEMENT recording, turning Automation Arm on FIRST (else a recorded set has zero automation). Left on at disarm.
async function setRecord(on) {
  if (!ableton) return;
  try {
    if (on) {
      try { await prepareArrangementForRecord(); } catch (e) { console.error("setRecord arrangement prep:", e.message); }   // best-effort append-guard + locator; must never block the arm below
      await ableton.song.set("session_automation_record", 1).catch(() => {});   // Automation Arm ON -> control moves become Arrangement automation
      const armed = await ableton.song.get("session_automation_record").catch(() => null);   // VERIFY it engaged: Automation Arm off = zero automation captured
      if (!armed) { console.error("setRecord: Automation Arm did NOT engage"); broadcast({ t: "status", msg: "Recording armed, but Live's Automation Arm did not turn on - your fader/EQ moves may not be captured. Check Live's transport bar.", kind: "error" }); }
      await ableton.song.set("record_mode", 1);
      live.record = true;
    } else {
      await ableton.song.set("record_mode", 0);
      live.record = false;
    }
    broadcastTick();
  } catch (e) { console.error("setRecord:", e.message); }
}
const QUANT_ENUM = new Set(["q_no_q", "q_8_bars", "q_4_bars", "q_2_bars", "q_bar", "q_half", "q_half_triplet",
  "q_quarter", "q_quarter_triplet", "q_eight", "q_eight_triplet", "q_sixtenth", "q_sixtenth_triplet", "q_thirtytwoth"]);

// ---------- beat jump + loop (performance pad) ----------
// Playing: jumpDeck (movePlayingPos), or slideLoop under a DJ loop. Not playing: the cue moves client-side (setPauseBeat).

function broadcastLoop(i, leaving) {
  const d = decks[i];
  // `looping` switches the client to the full-track view while a DJ loop is live
  const msg = JSON.stringify({ t: "loop", index: i, loop: d ? (d.loop || null) : null, looping: d ? d.looping !== false : null, ...(leaving ? { leaving } : {}) });
  for (const ws of wsClients) { try { ws.send(msg); } catch {} }
}

// ---- LOOP OP QUEUE: every loop verb is several bridge writes; un-serialized they interleave and Live plays through a brace the app believes in.
// ONE promise chain per deck, press order. loopOps counts queued+running so the escape watchdog judges only quiet state.
const LOOP_SETTLE_MS = APPLY_TABLE.LOOP_SETTLE_MS;   // post-op grace: a movePlayingPos lands ~250 ms out (NUDGE_APPLY_MS); reading that as an escape recaptures needlessly
// THE LOOP STATE RESET: the app's loop, its slide and its virtual head are gone (and the deck's bracket, when `d` is given).
function loopStateReset(ctx, d) {
  ctx.djLoop = null; ctx.djLoopSaved = null; ctx.djLoopFromCue = false; ctx.slide = null; ctx.vh = null;
  if (d) { d.loop = null; d.looping = false; }
}
// Every timer a loop or a jump holds, cleared where the clip changes, on eject and at teardown; a beat jump's state goes with its timer.
function loopTimersCancel(ctx) {
  if (ctx.slide) { clearTimeout(ctx.slide.timer); clearTimeout(ctx.slide.moveTimer); }
  if (ctx.slipExit) clearTimeout(ctx.slipExit.timer);
  if (ctx.jump) { clearTimeout(ctx.jump.timer); ctx.jump = null; }
}
function queueLoopOp(i, label, fn) {
  const ctx = deckCtx[i]; if (!ctx) return Promise.resolve();
  const epoch = ctx.loopEpoch || 0;   // bumped on clip swap: a queued op must not run against the clip that replaced its own
  ctx.loopOps = (ctx.loopOps || 0) + 1;
  const run = () => ((deckCtx[i] !== ctx || (ctx.loopEpoch || 0) !== epoch) ? Promise.resolve() : ((ctx.modeInFlight || ctx.pitchInFlight) ? Promise.all([ctx.modeInFlight, ctx.pitchInFlight].map((q) => q && q.catch(() => {}))).then(() => fn()) : fn()))   // WARP MODE PER CUE + KEY SHIFT: one set at a time on a clip
    .catch((e) => console.error(`${label} deck ${i}:`, e.message))
    .finally(() => { const c = deckCtx[i]; if (c === ctx) { c.loopOps = Math.max(0, (c.loopOps || 1) - 1); c.loopSettleUntil = Date.now() + LOOP_SETTLE_MS; } });   // a rebind swaps deckCtx[i] wholesale - never decrement a fresh context's counter
  return ctx.loopChain = (ctx.loopChain || Promise.resolve()).then(run);
}
function setLoop(i, bars, atBeat) { const at = tnow(); return queueLoopOp(i, "loop", () => setLoopNow(i, bars, atBeat, at)); }
function clearLoop(i, forceOff, noSlip) { return queueLoopOp(i, "loop clear", () => clearLoopNow(i, forceOff, noSlip)); }
function exitLoopOff(i) { return queueLoopOp(i, "loop off", () => exitLoopOffNow(i)); }
function slideLoop(i, delta, keepHead = false) { return queueLoopOp(i, "loop slide", () => slideLoopNow(i, delta, keepHead)); }
// LOOP MOVE (the lit loop pad's arrows, MIDI "Loop move", Alt+T/Y): the running loop's brace by `delta` beats, the head plays on (7i).
function moveLoop(i, delta) {
  const ctx = deckCtx[i];
  if (!ctx || !ctx.djLoop || !live.playing[i] || !isFinite(delta) || Math.abs(delta) < 1e-6) return;
  return slideLoop(i, delta, true);
}

// ---- CUE LOOP: parked -> staged before the fire; playing -> wait for the relocate to LAND (a brace behind a moving head jumps it off-grid). ----
function cueLoopArm(i, beat, bars, playing) {
  const ctx = deckCtx[i]; if (!ctx) return;
  ctx.cueLoopPending = null;
  if (!(bars > 0)) { if (ctx.djLoopFromCue) clearLoop(i, false, true); return; }   // a plain cue leaves a cue loop behind (a seek: never a slip); a pad loop is the user's and stays
  if (playing) ctx.cueLoopPending = { beat, bars, until: Date.now() + Math.max(1200, quantPeriodMs() + 500) };   // a queued trigger can sit a full grid period out
  else { ctx.djLoopFromCue = true; setLoop(i, bars, beat); }
}
function cueLoopWatch(i, pos) {
  const ctx = deckCtx[i], p = ctx && ctx.cueLoopPending; if (!p) return;
  if (Date.now() > p.until) { ctx.cueLoopPending = null; return; }         // the relocate never landed
  const d = decks[i], sig = (d && d.sigNum) || 4;
  if (pos < p.beat - 0.25 || pos >= p.beat + p.bars * sig) return;         // not there yet, or already past the loop
  ctx.cueLoopPending = null; ctx.djLoopFromCue = true;
  setLoop(i, p.bars, p.beat);
}
// LOOP WHEN REACHED: the head is already inside the brace, so the write only has to beat the out-point. Running loops keep priority.
function cueAutoLoopWatch(i, pos) {
  const ctx = deckCtx[i], d = decks[i]; if (!ctx) return;
  const prev = ctx.autoLoopPrev, rolling = !!live.playing[i];
  ctx.autoLoopPrev = rolling ? pos : null;
  if (!rolling || !d || !d.hotCues || ctx.warping === false || ctx.cueHold) return;
  if (ctx.djLoop || ctx.cueLoopPending || ctx.slide || ctx.glide || ctx.loopOps > 0 || d.loop || d.looping) return;
  const c = autoLoopCue(d.hotCues, prev, pos, d.sigNum || 4); if (!c) return;
  ctx.djLoopFromCue = true;
  setLoop(i, c.loop, c.beat);
}

// ---- LOOP ESCAPE WATCHDOG: Live can cross loop_end before the brace lands and play on while the app shows a loop. ----
// Decisions in loop-guard.js; recapture phase-locked, and if recovery keeps failing drop the loop state. docs/transport-cue.md 7c
function loopEscapeCheck(i, pos) {
  const ctx = deckCtx[i]; if (!ctx) return;
  const lp = ctx.djLoop;
  if (!lp) { ctx.loopGuard = null; return; }   // no loop = nothing to guard; keeps the ~30 Hz position path allocation-free
  const now = Date.now();
  const verdict = loopEscapeTick(ctx.loopGuard, lp, pos, {
    playing: !!live.playing[i] && !!ctx.clip && ctx.warping !== false,
    busy: (ctx.loopOps || 0) > 0 || now < (ctx.loopSettleUntil || 0) || !!ctx.slide,   // an op in flight or just landed, or a SLIDE in flight (djLoop names the OLD loop until the audio moves)
    now,
  });
  ctx.loopGuard = verdict.state;
  if (!verdict.recapture) return;
  const n = verdict.recapture.attempt;
  diag.event("warn", "deck", `deck ${i + 1}: playhead escaped the DJ loop (pos ${pos.toFixed(1)}, loop ${lp.inBeat.toFixed(1)}+${lp.beats}b) - recapture attempt ${n}`);
  queueLoopOp(i, "loop recapture", () => recaptureLoop(i, n));
}
// Recapture: attempt 1 re-asserts + pulls back whole loop periods (movePlayingPos); then launchAt inside the brace, then scrub; the last gives up and exits the loop.
async function recaptureLoop(i, attempt) {
  const ctx = deckCtx[i], d = decks[i];
  const lp = ctx && ctx.djLoop;
  if (!lp || !ctx.clip || !d || d.empty || !live.playing[i] || ctx.warping === false) return;
  const pos0 = live.beat[i] != null ? live.beat[i] : 0;
  if (!loopEscaped(lp, pos0)) return;                       // an op queued ahead of us already fixed it
  const c = ctx.clip, out = lp.inBeat + lp.beats, nm = d.name || "";
  if (attempt >= LOOP_RECAPTURE_MAX_ATTEMPTS) {
    diag.event("warn", "deck", `deck ${i + 1} "${nm}": loop recapture gave up - dropping the loop state (audio continues forward)`);
    await exitLoopOffNow(i);                                // the Now body: we already ARE the queued op
    return;
  }
  // Re-assert the engage as setLoop wrote it: looping FIRST, then the brace.
  await c.set("looping", true);
  await writeBrace(c, lp.inBeat, out);
  const cur = live.beat[i] != null ? live.beat[i] : pos0;
  if (attempt <= 1) {
    await c.movePlayingPos(-periodsPast(lp, cur) * lp.beats);
  } else {
    const target = wrapIntoLoop(lp, cur);
    const sig = d.sigNum || 4, g = quantGridBeats(sig);
    let ok = false;
    if (g > 0) { try { ok = await launchAt(i, target); } catch { ok = false; } }
    if (!ok) { claimScrub(ctx); try { await c.scrub(target); await c.stopScrub(); } catch {} }
  }
}

// LOOP: auto-loop N BARS, instant. Playing -> in-point = the beat nearest the press (launch.js loopIn); stopped -> the start marker (intro loop).
// A different size RESIZES (keeps the in-point). The original brace/looping/marker is snapshotted and restored on exit.
// ORDER: looping ON first, then the brace (brace writes on a non-looping clip are silently dropped).
// THE TIMED PATH, a loop too short to hold the apply window: a late press takes the next cell (a brace landing behind the head folds it late, 7d).
// A loop too short for the apply window goes out now for a cell its brace lands ahead of, or inside (`ahead`).
let ENGAGE_APPLY = { applyMin: 280, applyMax: 450, guard: 30 };   // ms from the first write to Live's brace apply, the chain (looping, a read, two brace writes)
let ENGAGE_APPLY_BATCH = { applyMin: 260, applyMax: 450, guard: 30 };   // the same writes in ONE pass land ~20 ms sooner at the low end, the top unchanged (tools/brace-apply-probe.mjs, 2026-10-02)
async function setLoopNow(i, bars, atBeat, pressAt) {
  const ctx = deckCtx[i], d = decks[i];
  if (!d || d.empty || !ctx || !ctx.clip || !(bars > 0)) return;      // works whether the deck is PLAYING or STOPPED
  slideSettle(i);                                                    // a slide already written to Live owns the brace now
  if (refuseUnwarped(i, "Unwarped track - loops need a warped clip (looping would force Live to warp it).")) return;   // the looping-ON write WARPS an unwarped clip (covers MIDI loop pads)
  if (ctx.slipExit && ctx.slipExit.launch) { const se = ctx.slipExit; if (se.phase === "wait" && await launchCancel(ctx)) slipExitCancel(i); else await se.landing; }   // THE LAUNCH: an exit still waiting is dropped (the DJ wants the loop), one Live staged lands first
  if (launchable(i) && !ctx.djLoop && !(d.loop || d.looping) && await launchEngageNow(i, bars, atBeat, pressAt).catch((e) => { console.error(`[launch] deck ${i + 1} engage:`, e.message); return false; })) return;
  if (launchable(i) && ctx.djLoop && Math.abs(bars * (d.sigNum || 4) - ctx.djLoop.beats) > 1e-6 && await launchMoveNow(i, { newBars: bars, keepIn: Number.isFinite(atBeat) || !!ctx.djLoopFromCue }).catch((e) => { console.error(`[launch] deck ${i + 1} resize:`, e.message); return false; })) return;   // a grow keeps the start; a shrink loops the part the head is in (owner, 2026-10-06)
  const c = ctx.clip, sig = d.sigNum || 4, beats = bars * sig;
  slipExitCancel(i);                                                 // a loop press while a slip exit waits: the DJ wants the loop, resized
  if (ctx.stems && !ctx.djLoop && c.loopsAgree && !(await c.loopsAgree().catch(() => true))) {   // the stems LOOP different regions (a loop scene launched by hand): one brace cannot be written over them. Hidden braces of non-looping stems differ freely (the loop writes them all)
    broadcast({ t: "status", deck: i, kind: "hint", msg: "The stems loop different regions in Live" });
    return;
  }
  const pre = live.playing[i] ? { beat: live.beat[i], t: live.beatTs[i] } : null;   // SLIP: the last sample before the loop, where the virtual head starts
  const useBatch = !!(live.batch && (!c.members || c.batchBrace));                // ONE PASS (8g): looping + the brace as one datagram (one per stem, in one burst); the chain otherwise
  const engageApply = useBatch ? ENGAGE_APPLY_BATCH : ENGAGE_APPLY;
  try {
    const resizing = !!ctx.djLoop;
    if (!resizing) ctx.djLoopSaved = (ctx.markerMoved && ctx.origClip)
      ? { looping: ctx.origClip.looping, loopStart: ctx.origClip.loopStart, loopEnd: ctx.origClip.loopEnd, startMarker: ctx.origClip.startMarker, members: ctx.origClip.members }   // a launchAt relocate is live -> the loop's BASE is HOME, not the moved cue
      : await loopBaseSnapshot(c);                           // snapshot ONCE so exit restores the clip exactly (a stem deck: every stem its own)
    const trackLen = (d.beat0 || 0) + (d.lengthBeats || 0);   // the deck's own right edge (renderGeometry pinned it to the audio end); a fresh end_marker read can be far past the audio
    let inBeat, slipLead = 0.5, clockOff = false;
    if (Number.isFinite(atBeat)) inBeat = atBeat;                                   // CUE LOOP: the cue owns the in-point (a resize from the pads still keeps it, below)
    else if (resizing) inBeat = ctx.djLoop.inBeat;                                  // keep the in-point; only change length
    else if (live.playing[i]) {                                                     // the loop-size cell the head is in when Live applies the brace
      const own = !!(d.loop || d.looping); clockOff = own; const pos = own ? (live.beat[i] != null ? live.beat[i] : 0) : headNow(i), cellMs = beats * 60000 / (live.tempo || 120);   // a loop of the clip's own already wraps the head: no prediction
      const near = Lx.loopIn({ head: pos, beats });
      const fits = !own && (near + beats - pos) * 60000 / (live.tempo || 120) > engageApply.applyMax + engageApply.guard;   // the press's own in-point, when the head cannot pass its out-point before the brace applies
      inBeat = fits ? near : Math.floor(pos / beats) * beats;
      if (fits) slipLead = Math.max(0.5, near - pos + 0.5);
      let plan = !fits && !own && ctx.warping !== false && engagePlan({ ...engageApply, phaseMs: (pos - inBeat) * 60000 / (live.tempo || 120), cellMs });
      if (plan && trackLen && inBeat + (plan.cells + 1) * beats > trackLen) plan = null;   // the track-end clamp below would pull the brace back behind the head
      ctx.lastEngage = { pressMs: pressAt != null ? Math.round(tnow() - pressAt) : null, leftMs: Math.round((inBeat + beats - pos) * 60000 / (live.tempo || 120)), cells: plan ? plan.cells : null, waitMs: plan ? Math.round(plan.waitMs) : 0 };
      if (plan && plan.cells > 0) {
        jumpCancel(i);                                                              // a loop drops a beat jump waiting on its line (it would fire into the wait)
        inBeat += plan.cells * beats; slipLead = plan.cells * beats + 0.5;          // the press sample is of this stretch: the head plays into the loop
        if (plan.waitMs > 0) {
          const r0 = ctx.cueRelaunchAt, s0 = ctx.cueScrubUntil;
          if (!resizing) { d.loop = { inBeat, beats, bars }; d.looping = false; broadcastLoop(i); }   // the bracket and the pad now, not after the wait
          await new Promise((r) => setTimeout(r, plan.waitMs));
          if (deckCtx[i] !== ctx || ctx.clip !== c) return;
          if (!live.playing[i] || ctx.cueRelaunchAt !== r0 || ctx.cueScrubUntil !== s0) { inBeat = Math.floor(headNow(i) / beats) * beats; slipLead = 0.5; }   // relocated or stopped meanwhile: the plain floor
        }
      }
    }
    else inBeat = (d.pausedBeat != null ? d.pausedBeat : (d.startBeat != null ? d.startBeat : 0));  // NOT PLAYING -> intro loop at the current cue (pausedBeat) or the launch cue
    const clipStart = Math.min(0, d.beat0 || 0);   // warped tracks can start BEFORE 1.1.1 (negative beats): never clamp to 0
    if (inBeat < clipStart) inBeat = clipStart;
    let outBeat = inBeat + beats;
    if (trackLen && outBeat > trackLen) { outBeat = trackLen; if (inBeat >= outBeat) inBeat = Math.max(clipStart, outBeat - beats); }
    let regrown = false;
    const gp = resizing && live.playing[i] && !ctx.vh && beats > ctx.djLoop.beats + 1e-6 && Math.abs(inBeat - ctx.djLoop.inBeat) < 1e-6 &&   // a GROW without Slip: off, then a fresh engage (growPlan)
      growPlan({ pMs: (headNow(i) - inBeat) * 60000 / (live.tempo || 120), mMs: ctx.djLoop.beats * 60000 / (live.tempo || 120), nMs: beats * 60000 / (live.tempo || 120), offApply: SLIP_OFF_APPLY_MS, applyMax: ENGAGE_APPLY.applyMax, guard: ENGAGE_APPLY.guard });
    if (gp) {
      if (decks[i]) { decks[i].loop = { inBeat, beats, bars }; broadcastLoop(i); }   // the bracket now: the audio plays straight on into it
      if (gp.waitMs) await new Promise((r) => setTimeout(r, gp.waitMs));
      if (deckCtx[i] !== ctx || ctx.clip !== c) return;
      if (live.playing[i]) {                                                        // stopped meanwhile: the plain write below
        await c.set("looping", false);
        await new Promise((r) => setTimeout(r, SLIP_OFF_APPLY_MS));
        if (deckCtx[i] !== ctx || ctx.clip !== c) return;
        regrown = true;
      }
    }
    let written = false;
    if (useBatch) {                                                                 // looping FIRST, then the brace end-first; Live refusing the end (it sits behind the current start) -> start-first in a second pass
      try {
        if (c.members) await c.batchBrace(inBeat, outBeat);                          // a stem deck: each stem's own order, the retry only for the stems that need it
        else { try { await batchSteps(c, [["set", "looping", true], ["set", "loop_end", outBeat], ["set", "loop_start", inBeat]]); } catch (e) { if (e.step === 1) await batchSteps(c, [["set", "loop_start", inBeat], ["set", "loop_end", outBeat]]); else throw e; } }
        written = true;
      } catch (e) { console.error(`loop deck ${i}: batch -> chain (${e.message})`); }
    }
    if (!written) {
      await c.set("looping", true);                                                 // looping FIRST (see note above), then the brace
      await writeBrace(c, inBeat, outBeat);
    }
    ctx.djLoop = { inBeat, beats, bars, slid: regrown || clockOff || (resizing && !!ctx.djLoop.slid) }; ctx.slide = null;   // slid: the clip's clock is not the virtual head (the widen exit needs it)
    if (!resizing) slipAnchor(i, pre, ctx.djLoop, slipLead);
    if (decks[i]) { decks[i].loop = { inBeat, beats, bars }; decks[i].looping = false; }   // render full-track + bracket (not zoom-to-brace)
    broadcastLoop(i);
  } catch (e) { console.error(`loop deck ${i}:`, e.message); }
}
// Exit the loop -> return the clip to its BASE (the snapshot): a saved loop RESUMES, a one-shot plays forward; a bare saved loop tapped off just loses looping.
// `owned` = we set the loop and hold the base. `forceOff` = CLEAR (Shift): same restore, ending with the Loop switch OFF.
// `noSlip` = a seek's release (a cue press letting a cue loop go): the deck goes where the seek lands, never to the virtual head.
async function clearLoopNow(i, forceOff, noSlip) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip) return;
  if (ctx.warping === false) return;                   // unwarped clips cannot loop, and looping writes are forbidden there (true = force-warp)
  if (noSlip) slipExitCancel(i);
  else if (ctx.slipExit) {                                                // pressed again while the exit waits: the loop stays; once Live holds it, a new loop after the landing
    const se = ctx.slipExit;
    if (!se.launch) { slipExitCancel(i); return; }
    if (se.phase === "wait" && await launchCancel(ctx)) { slipExitCancel(i); return; }   // dropped in Live before its stage
    if (se.beats > 0) return setLoopNow(i, se.beats / ((decks[i] && decks[i].sigNum) || 4), se.inBeat);   // RELOOP: the same loop back, as rekordbox, CDJ and Serato
    return;
  }
  if (ctx.djLoop && launchable(i) && (quantGridBeats((decks[i] && decks[i].sigNum) || live.sig || 4) > 0 || noSlip || !ctx.vh) && !(ctx.djLoopSaved && ctx.djLoopSaved.looping && !forceOff)) return launchExitNow(i, forceOff, noSlip);   // THE LAUNCH: relaunched where the exit lands, on the line (a Slip exit on SNAP None leaves at once: the timed exit)
  slideSettle(i);                                                    // a slide already written to Live owns the brace now
  const saved = ctx.djLoopSaved, owned = !!ctx.djLoop;
  if (!noSlip && owned && ctx.vh && live.playing[i] && !(saved && saved.looping && !forceOff)) return slipExitNow(i, forceOff);   // SLIP: the exit lands on the virtual head (a clip's own saved loop resumes as before)
  return clearLoopPlainNow(i, forceOff);
}
// The plain exit: the clip goes back to its base now. Also where a slip exit lands when its deck stopped or left the loop while it waited.
async function clearLoopPlainNow(i, forceOff) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip) return;
  const c = ctx.clip, saved = ctx.djLoopSaved, owned = !!ctx.djLoop;
  loopStateReset(ctx);
  const d = decks[i], sig = (d && d.sigNum) || 4;
  let resume = null, whole = false;                    // if the base was a saved loop, its bracket comes back
  if (!forceOff && owned && saved && saved.looping && saved.loopStart != null && saved.loopEnd != null) {
    const len = saved.loopEnd - saved.loopStart;
    // A brace spanning the WHOLE file is the tiled looping view, not a bracket: hand that back.
    whole = !!(d && d.lengthBeats > 0 && len >= d.lengthBeats - 0.01);
    if (len > 0 && !whole) resume = { inBeat: saved.loopStart, beats: len, bars: len / sig };
  }
  if (d) { d.loop = resume; d.looping = whole; }       // full-track view; bracket = the resumed saved loop, or none (whole-file brace -> back to the tiled looping view)
  // A clear ending with the switch off must STICK: HOME's looping follows it (even if the write fails), or the next stop-restore resurrects the loop.
  if ((forceOff || !(owned && saved && saved.looping)) && ctx.origClip) ctx.origClip.looping = false;
  broadcastLoop(i);
  let restage = false;                                 // set when the base marker is written back: re-stage the parked cue once quiet
  // A BRACE BEHIND A PLAYING HEAD IS AN INSTANT UNQUANTIZED JUMP: past the base brace, skip the restore while playing; restoreClip does it at the next stop.
  const hb = live.beat[i];
  const headOut = !!(owned && saved && live.playing[i] && Number.isFinite(hb) &&
                     saved.loopStart != null && saved.loopEnd != null &&
                     (hb < saved.loopStart - 1e-6 || hb > saved.loopEnd + 1e-6));
  try {
    if (headOut) { await c.set("looping", false); }     // deferred to restoreClip - see above
    else if (owned && saved) {                         // the base brace and marker go home as restoreClip writes them (a stem deck: every stem its own), ending with the base looping flag
      await restoreClip(c, { ...saved, looping: forceOff ? false : !!saved.looping });   // SAVED-loop base -> true (resumes); one-shot base / CLEAR -> false (forward)
      if (saved.startMarker != null) {
        // THE MARKER JUST WENT HOME, so a pre-staged cue is a lie: clear it or Play bare-fires from the track start.
        markMoved(ctx, false); ctx.armedBeat = null; ctx.armWant = null;
        restage = true;                                // re-arm AFTER the looping write (two write sequences on one clip at once are unreliable)
      }
    } else {
      await c.set("looping", false);                   // bare saved loop toggled off (or CLEARed) -> continue forward (brace untouched)
    }
  } catch (e) { console.error(`loop clear deck ${i}:`, e.message); }
  if (restage && ctx.pausedBeat != null) armMarker(i, ctx.pausedBeat);   // clip quiet -> re-stage the parked cue so Play stays a bare fire
}
// Seeking OUT of the loop -> looping off, continue where the seek lands; no base restore, brace intact.
async function exitLoopOffNow(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip) return;
  if (ctx.warping === false) return;                   // never a looping write on an unwarped clip (true force-warps)
  slipExitCancel(i);                                   // a slip exit waiting on its line: the seek is where the deck goes
  loopStateReset(ctx, decks[i]);                       // a seek out of the loop is where the deck goes: no slip
  broadcastLoop(i);
  try { await ctx.clip.set("looping", false); } catch (e) { console.error(`loop off deck ${i}:`, e.message); }
}

// A clip's position and the song time, read in ONE pass (one frame): their difference is exact (0.00 ms spread over 25 reads,
// 2026-10-04), where the app's event clock is a few ms off and a switch staged from it lands that far out of phase.
// `est` = the song time NOW (the script runs it on between Live's per-buffer updates, Launch.py): line distances read it; the head's
// arithmetic keeps the exact pair (pos, beats), both a buffer old together.
async function posAndSong(clip) { const [pos, r] = await Promise.all([clip.get("playing_position"), ableton.song.sendCommand("song_time_js")]); return { pos, beats: r.beats, est: Number.isFinite(r.est) ? r.est : r.beats, at: tnow() }; }
const songAtNow = (s, bpms) => (Number.isFinite(s.est) ? s.est : s.beats) + (tnow() - s.at) * bpms;
// ---- THE LAUNCH (docs/transport-cue.md 7h, launch.js, live-script/Launch.py). Every loop verb on a playing warped deck is ONE launch:
// the sounding clip staged (brace, start_marker) and refired by Live's own quantized fire, held and timed in Live's pass by the
// script; a job past its deadline is refused (Live untouched) and planned again for the next line. DJ_LAUNCH=0 = the timed path.
const LAUNCH_OFF = process.env.DJ_LAUNCH === "0", LAUNCH_LOG = process.env.DJ_LAUNCH_LOG === "1";
const launchWaiting = new Map(); let launchSeq = 0;
function launchResolve(id, out) { const w = launchWaiting.get(id); if (w) { launchWaiting.delete(id); w(out); } }
function onLaunchEvent(d) { if (d) launchResolve(d.id, d); }
// A disconnect: every job answers (the script drops a dead connection's jobs; what it staged is unknown, so each one owes its restore).
function launchDropAll() { for (const id of [...launchWaiting.keys()]) launchResolve(id, { ok: false, why: "disconnected" }); for (const c of deckCtx) if (c) c.launchJob = null; }
async function probeLaunch(gen) {
  live.launch = false;
  if (LAUNCH_OFF || !live.batch) return;
  let ok = false;
  try { const r = await ableton.song.sendCommand("launch_cancel_js", { id: "probe" }); ok = !!(r && r.state === "gone"); } catch {}
  if (gen !== probeGen) return;                                          // a newer connect's probe owns the verdict
  live.launch = ok;
  if (live.launch) ableton.eventListeners.set("djwf_launch", [onLaunchEvent]);   // ableton-js clears its listeners on every disconnect
  console.log(`launch verbs: ${live.launch ? "available" : "NOT available (Remote Script predates THE LAUNCH: restart Live) - loops use the timed path"}`);
}
function launchGate(ctx) { return !!(live.launch && live.batch && ctx && ctx.clip && ctx.warping !== false && !(ctx.origClip && ctx.origClip.looping)); }
const launchClipIds = (c) => (c.members ? c.members.map((m) => m.raw.id) : [c.raw.id]);
const posClip = (c) => c.pulse || c.leader || c;
// One job: resolves with the script's answer ({ ok, why }), after the fire (before the line). `ctx.launchJob` names the one in flight,
// claimed BEFORE the config write (a stop in that hop finds it). `still()` = the caller's plan still holds after any wait.
// Live untouched only for why = late, cancelled, stopped, busy; any other refusal may have staged (or fired) part of it.
const LAUNCH_UNTOUCHED = new Set(["late", "cancelled", "stopped", "busy"]);
async function launchSend(i, ctx, { line, bpms, song, pre, stage, kind, stageMs, still = () => true }) {
  for (let n = 0; ctx.launchJob; n++) {                                   // ONE launch per deck: a waiting one gives way; one Live staged lands first, line and all
    if (n === 3) return { ok: false, why: "busy" };                       // never two jobs on one clip
    const prev = ctx.launchJob;
    if (await launchCancel(ctx)) { await Promise.race([prev.settled, sleepMs(1000)]); continue; }   // a cancelled one clears its claim after its hop in flight and its settle
    await Promise.race([prev.done, sleepMs(Math.max(0, prev.lineAt - Date.now()) + 2500)]);
    await sleepMs(Math.max(0, prev.lineAt - Date.now() + 20));
  }
  const stopping = () => ctx.torn || ((ctx.stopMode === "pause" || ctx.stopMode === "stop") && !ctx.stopStale);   // a Pause or Stop pressed while the verb read Live: its fire would override the stop (a stale one plays on)
  if (deckCtx[i] !== ctx || !ctx.clip || !still() || stopping()) return { ok: false, why: "cancelled" };
  const id = `L${++launchSeq}`, c = ctx.clip, done = new Promise((r) => launchWaiting.set(id, r));
  let settledNow; const settled = new Promise((r) => { settledNow = r; });
  const lj = ctx.launchJob = { id, line, kind, sent: false, done, settled, songQ: pre && pre.some((st) => st[1] === "launch_quantization" && st[2] === 0) ? live.quantization : null, lineAt: Date.now() + Math.max(0, (line - songAtNow(song, bpms)) / bpms) };
  let out = { ok: false, why: "error", msg: "no outcome" }, markWas = null;
  try {
    out = await (async () => {
      if (pre && pre.some((st) => st[1] === "launch_quantization" && st[2] !== 0)) ctx.launchTouched = c;   // a spacing on the clip goes home at unload even if every settle fails
      if (pre && pre.length) { try { await batchSteps(c, pre); } catch (e) { return { ok: false, why: "error", msg: `config: ${e.message}` }; } }   // the launch config a pass of its own ahead (8g: it hides its pass's other writes from the fire)
      if (lj.cancelled || ctx.launchJob !== lj || deckCtx[i] !== ctx || ctx.clip !== c || !live.playing[i] || !still() || stopping()) return { ok: false, why: "cancelled" };
      const job = Lx.launchJob({ id, line, bpms, clips: launchClipIds(c), stage, stageMs });
      const sentToLine = (line - songAtNow(song, bpms)) / bpms;
      markWas = { moved: ctx.markerMoved, armed: ctx.armedBeat };
      markMoved(ctx, true); ctx.armedBeat = null; markWas.gen = ctx.markGen;   // owed from the send on: a staged job cannot be called back
      lj.sent = true; ctx.launchSentAt = Date.now();                        // probe flags: press-to-send (fireAt waits for the line)
      try { const acc = await ableton.song.sendCommand("launch_js", { job }); if (LAUNCH_LOG && acc) lj.acc = `sent ${sentToLine.toFixed(0)} ms before by the app, Live had ${((line - acc.t) / bpms).toFixed(0)} at receipt`; }
      catch (e) { return { ok: false, why: "error", msg: e.message }; }
      return Promise.race([done, sleepMs(Math.max(0, (line - songAtNow(song, bpms)) / bpms) + 2000).then(() => ({ ok: false, why: "no answer" }))]);
    })();
  } catch (e) { out = { ok: false, why: "error", msg: e.message }; }
  finally {
    launchResolve(id, out);
    if (ctx.launchJob === lj) ctx.launchJob = null;
  }
  try {
    if (!out.ok && lj.sent && !LAUNCH_UNTOUCHED.has(out.why)) ableton.song.sendCommand("launch_cancel_js", { id }).catch(() => {});   // a job Live may still hold never fires later on a stale plan
    if (!out.ok && markWas && LAUNCH_UNTOUCHED.has(out.why) && ctx.markGen === markWas.gen && ctx.armedBeat == null) { markMoved(ctx, markWas.moved); ctx.armedBeat = markWas.armed; }   // Live untouched: nothing owed, a parked CUE keeps its bare fire
    if (LAUNCH_LOG) console.log(`[launch] deck ${i + 1} ${kind} line ${line} ${out.ok ? `staged ${((line - out.stage_t) / bpms).toFixed(0)} ms, fired ${((line - out.fire_t) / bpms).toFixed(0)} ms before` : `NOT ${out.why}`} (${lj.acc || "?"})`);
    if (out.ok) {
      claimRelaunch(ctx); ctx.lastSelfFireAt = ctx.fireAt = Date.now(); ctx.launchQueuedUntil = Date.now() + Math.max(0, (line - songAtNow(song, bpms)) / bpms) + 40;   // restoreClip returns the brace and the marker at the stop
      const lead = (line - out.fire_t) / bpms;
      if (!(lead > 10)) diag.event("warn", "deck", `deck ${i + 1}: launch fired late: next line (${kind} fired ${lead.toFixed(0)} ms before its line; STAGE_MS/DEAD_MS too tight here?)`);
    } else {
      await launchSettle(ctx, c);                                         // its launch config went out ahead: off the clip before any fallback writes (8g: it hides its pass's others)
      if (out.why !== "late") diag.event("warn", "deck", `deck ${i + 1}: launch ${kind} ${out.why}${out.msg ? ` (${out.msg})` : ""}`);
    }
  } finally { settledNow(); }
  return out;
}
// The song's quantization changed: a job waiting on the song's lines (lq 0) has a line Live may not have now (up to 8 bars out).
function launchRequant(q) { for (const c of deckCtx || []) if (c && c.launchJob && c.launchJob.songQ && c.launchJob.songQ !== q) launchCancel(c).catch(() => {}); }
// Cancel the job in flight if Live has not staged it yet: true = cancelled (nothing happened in Live). One not sent yet is dropped here.
async function launchCancel(ctx) {
  const lj = ctx && ctx.launchJob; if (!lj) return true;
  if (!lj.sent) { lj.cancelled = true; launchResolve(lj.id, { ok: false, why: "cancelled" }); return true; }
  try { const r = await ableton.song.sendCommand("launch_cancel_js", { id: lj.id }); if (r && r.cancelled) { launchResolve(lj.id, { ok: false, why: "cancelled" }); return true; } }
  catch {}
  return false;
}
// A deck going away (teardown, a clip change): its job is cancelled, or one Live staged is waited past its line, then the config settles
// (a rebuild's bind would read a spacing left on the clip as the DJ's own and write it into the set at unload).
async function launchQuiesce(ctx) {
  const lj = ctx.launchJob, t = ctx.launchTouched;
  let until = ctx.launchQueuedUntil || 0;
  if (lj && !(await launchYield(ctx))) until = Math.max(until, lj.lineAt + 30);
  const left = Math.min(400, until - Date.now()); if (left > 0) await sleepMs(left);
  if (t) await launchSettle(ctx, t);
}
// Before the app's own marker write or fire on the clip: a waiting job is cancelled (the bridge is FIFO: the cancel lands first); one Live
// staged is let fire first (its stage would overwrite the marker, its fire race ours). true = cancelled or none.
async function launchYield(ctx) {
  const lj = ctx.launchJob; if (!lj) return true;
  if (await launchCancel(ctx)) { await Promise.race([lj.settled, sleepMs(1000)]); return true; }   // its config settled before the caller's own writes (8g)
  await Promise.race([lj.done, sleepMs(Math.max(0, lj.lineAt - Date.now()) + 300)]);
  return false;
}
const launchUntilLine = (song, line, bpms, extraMs = 30) => sleepMs(Math.max(0, (line - songAtNow(song, bpms)) / bpms + extraMs));
// After the line (or any refusal): the CAPTURED clip's launch quantization goes back to the song's (every other fire assumes it).
function launchSettle(ctx, c) { return batchSteps(c, [["set", "launch_quantization", 0]]).then(() => { if (ctx.launchTouched === c && !ctx.launchJob) ctx.launchTouched = null; }, () => {}); }
function launchable(i) { const ctx = deckCtx[i], d = decks[i]; return !!(launchGate(ctx) && live.playing[i] && d && !d.empty); }
function trackSpan(d) { const lo = Math.min(0, (d && d.beat0) || 0); return { lo, hi: d && d.lengthBeats > 0 ? (d.beat0 || 0) + d.lengthBeats : Infinity }; }

// THE ENGAGE (and a cue loop reached by the head): false = not taken here (the caller runs the timed path).
async function launchEngageNow(i, bars, atBeat, pressAt) {
  const ctx = deckCtx[i], d = decks[i], c = ctx.clip, sig = d.sigNum || 4, beats = bars * sig, bpms = (live.tempo || 120) / 60000;
  if (ctx.djLoop || (d && (d.loop || d.looping))) return false;
  const g = Lx.lineSpacing({ cap: 1, bpms }), lead = g && Lx.stageLead({ g, bpms }); if (!lead) return false;     // any line works (the relaunch is seamless): the finest certain one
  const pre = { beat: live.beat[i], t: live.beatTs[i] };
  const [song, saved] = await Promise.all([posAndSong(posClip(c)),
    ctx.markerMoved && ctx.origClip ? { looping: ctx.origClip.looping, loopStart: ctx.origClip.loopStart, loopEnd: ctx.origClip.loopEnd, startMarker: ctx.origClip.startMarker, members: ctx.origClip.members } : loopBaseSnapshot(c)]);
  const cur = await loopBaseSnapshot(c);                                  // the brace Live holds now orders the steps
  if (deckCtx[i] !== ctx || ctx.clip !== c || ctx.djLoop || !launchable(i)) return false;
  const { lo, hi } = trackSpan(d), cue = Number.isFinite(atBeat);
  let r = null, inB = cue ? atBeat : null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const songAt = songAtNow(song, bpms);
    let line = Lx.pickLine({ song: songAt, g, bpms });
    if (line == null) return false;
    if (inB == null) inB = Lx.loopIn({ head: song.pos, beats });          // the head at the press, what the DJ heard
    if (!cue) line = Lx.lineAtIn({ line, g, song: song.beats, pos: song.pos, inBeat: inB });   // an in-point ahead of the head: the relaunch waits for the head to reach it
    const plan = Lx.engagePlan({ headAtLine: song.pos + (line - song.beats), beats, inBeat: inB, lo, hi });
    if (!plan) return false;
    const fromOut = Math.max(...[cur].concat(cur.members || []).map((m) => (Number.isFinite(m.loopEnd) ? m.loopEnd : -Infinity)), plan.outBeat);
    if (attempt === 0) {
      ctx.djLoopSaved = saved;
      ctx.djLoop = { inBeat: plan.inBeat, beats: plan.outBeat - plan.inBeat, bars, slid: false, off: 0, launch: true }; ctx.slide = null;
      slipAnchor(i, pre, ctx.djLoop, Math.max(0.5, plan.inBeat - (Number.isFinite(pre.beat) ? pre.beat : plan.inBeat) + 0.5));
      d.loop = { inBeat: plan.inBeat, beats: ctx.djLoop.beats, bars }; d.looping = false; broadcastLoop(i);
    } else if (ctx.djLoop) { ctx.djLoop.inBeat = plan.inBeat; d.loop = { inBeat: plan.inBeat, beats: ctx.djLoop.beats, bars }; broadcastLoop(i); }
    ctx.lastEngage = { pressMs: pressAt != null ? Math.round(tnow() - pressAt) : null, launch: true, line, g, attempt, start: +plan.start.toFixed(3) };
    const lp = ctx.djLoop;
    r = await launchSend(i, ctx, { line, bpms, song, pre: Lx.preSteps(Lx.LQ[g]), stage: Lx.braceSteps({ fromIn: plan.inBeat, fromOut, ...plan }), kind: "engage", stageMs: lead, still: () => ctx.djLoop === lp });
    if (r.ok) { await launchUntilLine(song, line, bpms); launchSettle(ctx, c); return true; }
    if (r.why !== "late" || deckCtx[i] !== ctx || ctx.clip !== c || !live.playing[i]) break;
  }
  if (deckCtx[i] !== ctx) return true;
  loopStateReset(ctx, d); broadcastLoop(i);                              // no loop
  if (r && !LAUNCH_UNTOUCHED.has(r.why)) batchSteps(c, [["set", "looping", false]]).catch(() => {});   // the brace may be staged in Live: it plays on unlooped, as the app shows (the restore is owed)
  return !(r && r.why === "late" && live.playing[i] && ctx.clip === c);   // three lines refused: the timed engage takes the press
}

// THE MOVE of a running loop: a LOOP JUMP (`delta`) or a RESIZE (`newBars`). The loop and the bracket move when the line passes;
// meanwhile ctx.slide marks it in flight (the escape watchdog waits). false = not taken here.
async function launchMoveNow(i, { delta = 0, newBars = null, keepIn = false }) {
  const ctx = deckCtx[i], d = decks[i], c = ctx.clip, lp = ctx.djLoop, sig = (d && d.sigNum) || 4, bpms = (live.tempo || 120) / 60000;
  if (!lp || !launchable(i)) return false;
  const newBeats = newBars != null ? newBars * sig : null;
  const g = Lx.lineSpacing({ cap: 1, bpms }); if (!g || !Lx.stageLead({ g, bpms })) return false;
  const song = await posAndSong(posClip(c));
  if (deckCtx[i] !== ctx || ctx.clip !== c || ctx.djLoop !== lp || !live.playing[i]) return true;
  if (song.pos < lp.inBeat - 1e-3 || song.pos > lp.inBeat + lp.beats + 1e-3) return false;   // the head is not in the loop (still playing into it): the timed path
  const { lo, hi } = trackSpan(d);
  let r = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = song.pos, room = Lx.roomInLoop({ head, song: song.beats, inBeat: lp.inBeat, beats: lp.beats });
    const line = Lx.pickLine({ song: songAtNow(song, bpms), g, bpms, room });
    if (line == null) return false;
    const vhAtLine = newBeats != null && ctx.vh ? vhAt(ctx.vh, tnow() + (line - songAtNow(song, bpms)) / bpms) : null;   // SLIP: a resize lands the virtual head's place (7d, owner's call 2026-10-01)
    const plan = Lx.movePlan({ headAtLine: head + (line - song.beats), inBeat: lp.inBeat, beats: lp.beats, delta, newBeats, keepIn, vhAtLine, off: lp.off || 0, lo, hi });
    if (newBeats == null && Math.abs(plan.delta) < 1e-6) return true;     // already against an end
    const s = ctx.slide = { launch: true, inBeat: plan.inBeat, outBeat: plan.outBeat, beats: plan.outBeat - plan.inBeat, line };
    r = await launchSend(i, ctx, { line, bpms, song, pre: Lx.preSteps(Lx.LQ[g]), stage: Lx.braceSteps({ fromIn: lp.inBeat, fromOut: lp.inBeat + lp.beats, ...plan }), kind: newBeats == null ? "jump" : "resize", stageMs: Lx.stageLead({ g, bpms, roomBeats: room(line) }), still: () => ctx.djLoop === lp && ctx.slide === s });
    if (r.ok) {
      await launchUntilLine(song, line, bpms);
      launchSettle(ctx, c);
      if (deckCtx[i] !== ctx || ctx.slide !== s) return true;
      ctx.slide = null;
      const vhL = ctx.vh ? vhAt(ctx.vh, tnow()) : NaN, hL = plan.start + (songAtNow(song, bpms) - line);
      let off = lp.off || 0;
      if (newBeats == null) off = slipOffAfterSlide(off, plan.delta, lp.beats);
      else if (Number.isFinite(vhL)) { const m = Math.round((vhL - hL - off) / lp.beats), o = off + m * lp.beats, nb = s.beats; off = o - Math.round(o / nb) * nb; }   // the loops the old length counted, in the new one
      ctx.djLoop = { inBeat: plan.inBeat, beats: s.beats, bars: newBars != null ? newBars : lp.bars, slid: true, off, launch: true };
      if (d) d.loop = { inBeat: plan.inBeat, beats: s.beats, bars: ctx.djLoop.bars };
      broadcastLoop(i);
      return true;
    }
    if (ctx.slide === s) ctx.slide = null;
    if (r.why !== "late" || deckCtx[i] !== ctx || ctx.djLoop !== lp || !live.playing[i]) return true;
  }
  return !(r && r.why === "late");                                       // three lines refused: the timed move takes the press
}

// A RELOCATE of a playing warped deck on the next SNAP line: to `target`, or by `delta` from where the head is at the line (a beat
// jump). The brace widens to hold the start and looping goes off in the same pass (launchAt's stage), so nothing re-folds whenever it
// applies; a DJ loop the target leaves goes with it. true = launched; "cancelled"; false = not taken (the caller's old path).
async function launchRelocateNow(i, { target = null, delta = null, kind }) {
  const ctx = deckCtx[i], d = decks[i], c = ctx && ctx.clip, orig = ctx && ctx.origClip, sig = (d && d.sigNum) || 4, bpms = (live.tempo || 120) / 60000, grid = quantGridBeats(sig);
  const lead = grid > 0 && Lx.stageLead({ g: grid, bpms });
  if (!launchable(i) || !orig || !lead || ctx.slipExit) return false;
  const lp = ctx.djLoop;
  if (lp && delta != null) return false;                                     // a jump inside a DJ loop is the slide
  const inLoop = !!(lp && target >= lp.inBeat - 1e-3 && target < lp.inBeat + lp.beats - 1e-3);   // a seek or a hot cue inside the loop: the marker moves, the loop stays
  const song = await posAndSong(posClip(c));
  if (deckCtx[i] !== ctx || ctx.clip !== c || !live.playing[i] || ctx.djLoop !== lp) return false;
  const { lo, hi } = trackSpan(d);
  for (let attempt = 0; attempt < 3; attempt++) {
    const line = Lx.pickLine({ song: songAtNow(song, bpms), g: grid, bpms });
    if (line == null) return false;
    const start = Math.max(lo, Math.min(hi - 0.25, target != null ? target : song.pos + (line - song.beats) + delta));
    const lo0 = Math.min(d.beat0 || 0, orig.loopStart ?? 0, start, song.pos) - sig, hi0 = Math.max(orig.loopEnd ?? 0, Number.isFinite(hi) ? hi : start, start, song.pos) + sig;
    const lineInMs = (line - songAtNow(song, bpms)) / bpms;
    if (attempt === 0) broadcast({ t: "arm", index: i, kind: "seek", jump: kind === "jump", landingBeat: +start.toFixed(3), fillMs: Math.round(lineInMs), mode: null });
    const stage = inLoop ? [["set", "start_marker", start]] : [["set", "looping", true], ["set", "loop_end", hi0], ["set", "loop_start", lo0], ["set", "start_marker", start], ["set", "looping", false]];
    const r = await launchSend(i, ctx, { line, bpms, song, pre: Lx.preSteps(0), stage, kind, stageMs: lead, still: () => ctx.djLoop === lp });
    if (r.ok) {
      if (lp && !inLoop) { loopStateReset(ctx, d); broadcastLoop(i); }          // the seek left the loop with the relaunch
      ctx.cueOffGrid = false;
      modeBoundaryProbe(i, start).then((at) => { if (at != null) modeScheduleAt(i, at, start); }).catch(() => {});   // WARP MODE PER CUE, as launchAt
      await launchUntilLine(song, line, bpms);
      return true;
    }
    if (r.why === "cancelled") { broadcast({ t: "cancelled", index: i }); return "cancelled"; }
    if (r.why !== "late" || deckCtx[i] !== ctx || !live.playing[i]) break;
  }
  broadcast({ t: "cancelled", index: i });
  return false;
}
// A CUE LOOP on a playing deck as ONE launch: the brace at the cue and the relaunch there, on the SNAP line (the relocate and the loop
// were two steps). A DJ loop already running gives way to it. false = not taken (the caller's relocate, then the loop once it lands).
async function launchCueLoopNow(i, beat, bars, fired = () => {}) {
  const ctx = deckCtx[i], d = decks[i], c = ctx && ctx.clip, sig = (d && d.sigNum) || 4, bpms = (live.tempo || 120) / 60000, grid = quantGridBeats(sig);
  const lead = grid > 0 && Lx.stageLead({ g: grid, bpms });
  if (!launchable(i) || !lead || ctx.slipExit) return false;
  const { lo, hi } = trackSpan(d), inB = Math.max(lo, beat), out = Math.min(hi, inB + bars * sig);
  if (!(out - inB > 1e-6)) return false;
  const lpOld = ctx.djLoop;
  const [song, cur] = await Promise.all([posAndSong(posClip(c)), loopBaseSnapshot(c)]);
  if (deckCtx[i] !== ctx || ctx.clip !== c || !live.playing[i] || ctx.djLoop !== lpOld || ctx.slipExit) return false;
  const saved = lpOld ? ctx.djLoopSaved : (ctx.markerMoved && ctx.origClip ? { looping: ctx.origClip.looping, loopStart: ctx.origClip.loopStart, loopEnd: ctx.origClip.loopEnd, startMarker: ctx.origClip.startMarker, members: ctx.origClip.members } : cur);
  const fromOut = Math.max(...[cur].concat(cur.members || []).map((m) => (Number.isFinite(m.loopEnd) ? m.loopEnd : -Infinity)), out);
  for (let attempt = 0; attempt < 3; attempt++) {
    const line = Lx.pickLine({ song: songAtNow(song, bpms), g: grid, bpms });
    if (line == null) return false;
    if (attempt === 0) broadcast({ t: "arm", index: i, kind: "seek", landingBeat: inB, fillMs: Math.round((line - songAtNow(song, bpms)) / bpms), mode: null });
    const r = await launchSend(i, ctx, { line, bpms, song, pre: Lx.preSteps(0), stage: Lx.braceSteps({ fromIn: inB, fromOut, inBeat: inB, outBeat: out, start: inB }), kind: "cue loop", stageMs: lead, still: () => ctx.djLoop === lpOld && !ctx.slipExit });
    if (r.ok) {
      ctx.djLoopSaved = saved; ctx.djLoopFromCue = true; ctx.cueLoopPending = null; ctx.slide = null;
      ctx.djLoop = { inBeat: inB, beats: out - inB, bars, slid: false, off: 0, launch: true };
      d.loop = { inBeat: inB, beats: out - inB, bars }; d.looping = false; broadcastLoop(i);
      ctx.cueOffGrid = false;
      modeBoundaryProbe(i, inB).then((at) => { if (at != null) modeScheduleAt(i, at, inB); }).catch(() => {});
      fired(true);                                                           // the press is answered; the chain holds until the line
      await launchUntilLine(song, line, bpms, 0);
      ctx.vh = null;                                                         // SLIP: the virtual head starts at the cue on the line
      if (deckCtx[i] === ctx && ctx.djLoop && slipOn(i)) ctx.vh = { beat: inB + Math.max(0, songAtNow(song, bpms) - line), t: tnow(), tempo: live.tempo || 120, forced: false };
      return true;
    }
    if (r.why === "cancelled") { broadcast({ t: "cancelled", index: i }); return true; }   // another relaunch took the deck: the press is spent
    if (r.why !== "late" || deckCtx[i] !== ctx || !live.playing[i]) break;
  }
  broadcast({ t: "cancelled", index: i });
  return false;
}
// BEAT JUMP presses on the launch path: they ACCUMULATE while one waits in Live (the press cancels it and the sum goes out again);
// one Live already staged lands, and what was pressed meanwhile is the next jump. ESC drops the lot (cancelDeck).
function launchJumpPress(i, delta) {
  const ctx = deckCtx[i];
  ctx.jumpAcc = (ctx.jumpAcc || 0) + delta;
  if (ctx.launchJob && ctx.launchJob.kind === "jump") { ctx.jumpReaim = true; launchCancel(ctx).catch(() => {}); return; }
  if (ctx.jumpOp) return;
  ctx.jumpOp = true;
  queueLoopOp(i, "beat jump", async () => {
    try {
      while (ctx.jumpAcc && deckCtx[i] === ctx && live.playing[i] && !ctx.djLoop) {
        const dl = ctx.jumpAcc; ctx.jumpAcc = 0; ctx.jumpReaim = false;
        const r = await launchRelocateNow(i, { delta: dl, kind: "jump" });
        if (r === "cancelled") { if (ctx.jumpReaim) { ctx.jumpAcc += dl; continue; } break; }   // re-aimed by a press, or dropped by another relaunch
        if (r === false) jumpDeck(i, dl, true);                              // not launched (refused, or off the launch path): the timed jump, on its line
      }
    } finally { ctx.jumpOp = false; ctx.jumpAcc = 0; ctx.jumpReaim = false; }
  });
}

// THE EXIT: slip lands on the virtual head, a plain exit plays on from the loop; both by relaunching the clip there. The job goes
// out now and waits in Live; a seek, ESC or another loop press cancels it until Live stages it (slipExitCancel). Not in the chain.
async function launchExitNow(i, forceOff, noSlip) {
  const ctx = deckCtx[i], d = decks[i], c = ctx.clip, lp = ctx.djLoop, sig = (d && d.sigNum) || 4;
  if (ctx.slipExit) return;
  const bpms = (live.tempo || 120) / 60000, grid = quantGridBeats(sig), slip = !noSlip && !!ctx.vh;
  const fine = !slip && Lx.lineSpacing({ cap: 1, bpms });              // a plain exit leaves on the finest line, within a beat (the relaunch is seamless; a Slip exit is a jump and rides SNAP)
  const sp = fine ? { g: fine, lq: Lx.LQ[fine] } : Lx.exitSpacing({ grid, beats: lp.beats, bpms, songLines: grid === quantGridBeats(live.sig || 4) }), g = sp && Lx.stageLead({ g: sp.g, bpms }) ? sp.g : null;   // a loop as long as the grid leaves on a SNAP line, a shorter one on its own length
  if (!g) return slip ? slipExitNow(i, forceOff) : clearLoopPlainNow(i, forceOff);
  const s = { launch: true, phase: "wait", forceOff: !!forceOff, slip, g, at: Date.now(), vh: ctx.vh, inBeat: lp.inBeat, beats: lp.beats, landing: null };
  ctx.slipExit = s;
  // Not launched (stopped, refused, a stop cancelled it): the exit still happens, as the plain one. ESC or a loop press took slipExit away.
  const fallback = () => { if (ctx.slipExit === s) { ctx.slipExit = null; if (deckCtx[i] === ctx && ctx.djLoop === lp) queueLoopOp(i, "loop clear", () => clearLoopPlainNow(i, forceOff)); } return false; };
  s.landing = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const song = await posAndSong(posClip(c));
      if (deckCtx[i] !== ctx || ctx.slipExit !== s || ctx.djLoop !== lp) return false;
      if (!live.playing[i]) return fallback();
      if (song.pos < lp.inBeat - 1e-3) { ctx.slipExit = null; queueLoopOp(i, "loop clear", () => (slip ? slipExitNow(i, forceOff) : clearLoopPlainNow(i, forceOff))); return false; }   // still playing into the loop: the timed exit
      const room = Lx.roomInLoop({ head: song.pos, song: song.beats, inBeat: lp.inBeat, beats: lp.beats });
      const line = Lx.pickLine({ song: songAtNow(song, bpms), g, bpms, room });
      if (line == null) return fallback();
      const lineInMs = (line - songAtNow(song, bpms)) / bpms, { lo, hi } = trackSpan(d);
      const start = Lx.exitStart({ slip, vhAtLine: slip && ctx.vh ? vhAt(ctx.vh, tnow() + lineInMs) : null, headAtLine: song.pos + (line - song.beats), inBeat: lp.inBeat, beats: lp.beats, off: lp.off || 0, lo, hi });
      s.line = line; s.landPos = +start.toFixed(4);
      if (attempt === 0) {
        if (d && d.loop) { d.loop = { ...d.loop, exit: true }; broadcastLoop(i); }   // the bracket fades: leaving on the line
        if (slip) broadcast({ t: "arm", index: i, kind: "slip", landingBeat: +start.toFixed(3), fillMs: Math.round(lineInMs), mode: null });   // a plain exit moves nothing: no fill, the faded bracket is the wait
      }
      const r = await launchSend(i, ctx, { line, bpms, song, pre: Lx.preSteps(sp.lq), stage: Lx.exitSteps({ inBeat: lp.inBeat, outBeat: lp.inBeat + lp.beats, start, sig }), kind: "exit", stageMs: Lx.stageLead({ g, bpms, roomBeats: room(line) }), still: () => ctx.slipExit === s && ctx.djLoop === lp });
      if (r.ok && deckCtx[i] === ctx && (ctx.djLoop === lp || !ctx.djLoop)) {   // FIRED = COMMITTED, even if ESC or a seek dropped the exit too late to cancel it: the loop is gone in Live
        if (ctx.slipExit == null) ctx.slipExit = s;                       // the loop is leaving: a relocate yields to the landing
        s.phase = "hold";
        const saved = ctx.djLoopSaved;
        loopStateReset(ctx, d);
        if ((s.forceOff || !(saved && saved.looping)) && ctx.origClip) ctx.origClip.looping = false;
        broadcastLoop(i, { inBeat: lp.inBeat, beats: lp.beats, lineTs: +(tnow() + Math.max(0, (line - songAtNow(song, bpms)) / bpms)).toFixed(1), lineMs: Math.round(Math.max(0, (line - songAtNow(song, bpms)) / bpms)) });   // the client folds the head until the line on the server clock (clksync): our message after it showed ~30 ms of the old loop
        ctx.lastSlip = { launch: true, at: s.at, line, g, landPos: s.landPos, lineMs: Math.round(lineInMs), slip, waitMs: Date.now() - s.at, k: 0 };
        await launchUntilLine(song, line, bpms);
        if (deckCtx[i] === ctx && !ctx.djLoop) broadcastLoop(i);           // the bracket goes ON the line: a landing inside the old brace never leaves it (the fill waited out its backstop)
        if (ctx.slipExit === s) ctx.slipExit = null;
        launchSettle(ctx, c);
        return true;
      }
      if (r.ok) launchUntilLine(song, line, bpms).then(() => launchSettle(ctx, c));
      if (ctx.slipExit !== s) return false;                                 // cancelled
      if (r.why !== "late" || !live.playing[i]) break;
    }
    return fallback();
  })().catch((e) => { console.error(`[launch] deck ${i + 1} exit:`, e.message); return fallback(); });
}

// AUTO LOOP-CLEAR at load: a full track with Loop on plays as an endless wrap. An APP load (gainWant) turns it off on its own copy.
// Real loops (isLoopClip, <= 32 bars) stay. `fresh` = {braceBeats} from a live re-read. Warp-enable never flips looping on.
function maybeAutoUnloop(i, fresh) {
  const ctx = deckCtx[i], d = decks[i];
  if (!ctx || !ctx.clip || !d || d.empty || d.noAudio || ctx.djLoop) return false;
  if (!ctx.gainWant || d.file !== ctx.gainWant) return false;          // only the app's own load, only this file
  if (d.warping === false || ctx.warping === false) return false;      // unwarped clips cannot loop (and looping writes are forbidden there)
  if (!fresh && !(ctx.origClip && ctx.origClip.looping)) return false; // the clip's own Loop switch (bind truth; d.looping is false when the brace renders as a bracket)
  const sig = d.sigNum || 4;
  const braceBeats = fresh ? fresh.braceBeats : (d.loop ? d.loop.beats : (d.lengthBeats || 0));   // bracket overlay, or the tiled whole-file view
  if (!(braceBeats > 32 * sig)) return false;                          // short enough to BE a loop -> it stays one
  d.looping = false; d.loop = null;
  if (ctx.origClip) ctx.origClip.looping = false;                      // HOME follows (clearLoop's rule): a later stop-restore completes the clear
  const c = ctx.clip, nm = d.name || "";
  (async () => {
    try {
      await c.set("looping", false);
      diag.event("info", "deck", `deck ${i + 1} "${nm}": full-track loop cleared on load`);
    } catch (e) { console.error(`auto unloop deck ${i}:`, e.message); }
  })();
  return true;
}

// ==================================================================================================================
// BEATGRID ENGINE: the app WRITES the clip's warp grid (docs/beatgrid.md). Rules:
//   - warp_markers carry a trailing SHADOW marker (can't move/delete); planning is shadow-aware (warp-writer.js).
//   - a marker edit on a playing clip shifts the AUDIO: the glide edits only ahead of the playhead.
//   - all beat-anchored state (cues, braces, markers, positions) is carried PINNED TO THE AUDIO through a change.
//   - grids.json is fingerprint-keyed: Live's .asd brings a re-dropped file back with its OLD grid.
//   - never change a grid without an explicit user action.
const gridsFile = openStore({ name: "grids.json" });                   // THE ONE WRITER (store.js)
const gridsStore = gridsFile.data;                                     // { fingerprint -> { markers:[[beat,sec]..], bpm?, anchorBeat?, anchorSec?, confirmedAt?, source?, path?, name?, prev:[{m,at,reason}..], proposal? } }
// BOOT SWEEP: drop proposals from an OLDER detector (Apply at launch must not land them). Confirmed grids untouched.
{
  let swept = 0;
  for (const r of Object.values(gridsStore))
    if (r && r.proposal && r.proposal.detVer !== DETECT_VER) { delete r.proposal; swept++; }
  if (swept) { gridsFile.save(); console.log(`grids.json: dropped ${swept} stale-engine proposal(s) (detector v${DETECT_VER})`); }
}
function saveGrids() { gridsFile.save(); }
gridsFile.onReload = () => { try { if (library) { library.invalidate(); library.dropRows(); } } catch {} };   // another computer's grids landed: the Library refolds its status dots on the next fetch
let liveVersion = null;                                              // { major, minor, bugfix } read at every connect (the create_audio_clip floor, disk-load.js diskRoute)
// Live's version and the script's, read on every connect: the create_audio_clip floor (disk-load.js liveVersionOk) and the diagnostics.
function readLiveVersion() {
  ableton.internal.get("version").then((v) => diag.setBridgeVersions({ plugin: v })).catch(() => {});   // AbletonJS Remote-Script version (informational; the bridge fix stays version-agnostic)
  ableton.application.get("version").then((v) => diag.setBridgeVersions({ live: typeof v === "string" ? v : (v && v.join ? v.join(".") : String(v)) })).catch(() => {});   // Live app version, best-effort (may be unavailable on some builds)
  Promise.all(["major_version", "minor_version", "bugfix_version"].map((k) => ableton.application.get(k))).then(([major, minor, bugfix]) => {   // the create_audio_clip version floor (disk-load.js liveVersionOk)
    liveVersion = LIVE_VERSION_OVERRIDE || { major: +major, minor: +minor, bugfix: +bugfix };
    if (LIVE_VERSION_OVERRIDE) console.log(`[disk] DEV OVERRIDE: Live is ${major}.${minor}.${bugfix}, pretending ${liveVersionStr(liveVersion)} (DJ_LIVE_VERSION)`);
    if (!liveVersionOk(liveVersion)) console.log(`[disk] Live ${liveVersionStr(liveVersion)} is below the create_audio_clip floor - disk loads take the browser route (Live's Places only)`);
    pushLiveCaps();
  }).catch(() => {});
}
// DEV ONLY: DJ_LIVE_VERSION=12.0.0 forces the below-the-floor route (docs/library.md 4).
const LIVE_VERSION_OVERRIDE = (() => { const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(process.env.DJ_LIVE_VERSION || ""); return m ? { major: +m[1], minor: +m[2], bugfix: +m[3] } : null; })();
// A bound clip's grid vs the stored one: ok / differs / proposed / null.
function gridStatusFor(fp, markers) {
  const r = fp && gridsStore[fp];
  if (!r) return null;
  if (r.confirmedAt && r.markers && r.markers.length) {
    let match;
    const g = analyzeGrid(markers || []);
    if (r.bpm && g.flat && g.bpm && g.anchor) {                        // flat vs flat: compare the LINE (bpm + anchor), not marker counts
      const secAtStored = g.anchor.sec + (r.markers[0][0] - g.anchor.beat) * (60 / g.bpm);
      match = Math.abs(g.bpm - r.bpm) / r.bpm < 5e-4 && Math.abs(secAtStored - r.markers[0][1]) < 0.002;
    } else {
      const real = realMarkers(markers || []);
      match = real.length === r.markers.length && real.every((m, k) =>
        Math.abs(m.beat_time - r.markers[k][0]) < 1e-3 && Math.abs(m.sample_time - r.markers[k][1]) < 0.002);
    }
    return { st: match ? "ok" : "differs", bpm: r.bpm || null };
  }
  if (r.proposal) return { st: "proposed", bpm: r.proposal.bpm || null, conf: r.proposal.conf };
  return null;
}

// Grid-store state for a FILE PATH: ok / differs / proposed / review / ignored / null. Without `markers`, confirmed claims "ok".
// Record lookup: this machine's fingerprint (fps.json) first, then the path. Returns [fp, record] or undefined.
function gridEntryFor(file, ok = () => true) {
  if (!file) return undefined;
  const fp = fpIndex[file], r = fp ? gridsStore[fp] : null;
  // a second LOCAL copy of the same audio keeps its own reading by path
  if (r && ok(r) && (!r.path || samePath(r.path, file) || !fs.existsSync(r.path))) return [fp, r];
  return Object.entries(gridsStore).find(([, x]) => x && x.path === file && ok(x));
}
function gridStateForPath(file, markers) {
  if (!file) return null;
  const hit = gridEntryFor(file);
  if (!hit) return null;
  const [fp, r] = hit;
  // A LIVE PROPOSAL OUTRANKS A CONFIRMATION (the current detector disagrees with a stale machine bless).
  // "proposed" = exactly what Apply would run (livePendingFix); an unusable confident proposal falls to "review".
  if (liveProposal(r)) return !livePendingFix(r)
    ? { st: "review", bpm: r.proposal.bpm || null, ramp: r.proposal.ramp ?? null,
        det: r.proposal.bpm > 0 && r.proposal.anchorSec != null ? +(+r.proposal.bpm).toFixed(2) : null }
    : { st: "proposed", bpm: r.proposal.bpm || null, conf: r.proposal.conf };
  if (r.confirmedAt && r.markers && r.markers.length) {
    const st = Array.isArray(markers) && markers.length ? gridStatusFor(fp, markers) : { st: "ok", bpm: r.bpm || null };
    // a weak drop-warp carries r.review: applied, but wants human ears
    if (st && st.st === "ok" && r.review) return { st: "review", bpm: st.bpm };
    return st;
  }
  // `det` = a usable low-confidence detection: "Fix at N" needs the number
  if (r.proposal) return { st: livePendingFix(r) ? "proposed" : "review", bpm: r.proposal.bpm || null,
    det: r.proposal.bpm > 0 && r.proposal.anchorSec != null ? +(+r.proposal.bpm).toFixed(2) : null };
  if (r.ignored) return { st: "ignored" };
  return null;
}

// The app's tempo for a FILE, for UNWARPED rows' BPM: confirmed grid, else a proposal's detection, else a dismissed fix's.
function gridBpmForPath(file) {
  if (!file) return null;
  const r = (gridEntryFor(file) || [])[1];
  if (!r) return null;
  if (r.confirmedAt && r.bpm > 0) return r.bpm;
  if (r.proposal && r.proposal.bpm > 0) return r.proposal.bpm;
  if (r.ignored && r.ignored.bpm > 0) return r.ignored.bpm;
  return null;
}

// The rows the Library lists now, as homes for grid work (one Map build per call).
function fixReach() { return reachIndex(library ? (library.get().tracks || []) : []); }
// THE reachability rule (grid-pending.js): a proposal with no row stays stored and uncounted.
function pendingFixList() { return pendingFixEntries(gridsStore, fixReach()); }
// "Fix N" in TRACKS, read off the row's pendingKind. `disk` = no set clip (slow); `cloud` = counted, never batched.
function pendingWorkDetail() {
  const entries = pendingFixList();
  let pro = 0;
  if (library) for (const t of (library.get().tracks || [])) if (t && t.status && t.status.pendingKind === "pro") pro++;
  const fixes = entries.filter(writableFix).length;
  const disk = entries.reduce((a, e) => a + (e.home === "disk" ? 1 : 0), 0);
  return { fixes, pro, disk, cloud: entries.length - fixes, total: fixes + pro };
}
function pendingWorkCount() { return pendingWorkDetail().total; }

// Push ONE file's re-folded Library row to every client after a grid write / classify / ignore.
function pushLibStatus(file, patch) {
  if (!library || !file) return;
  try { const u = library.refreshStatus(file, patch); if (u) broadcast({ t: "libstatus", ...u }); } catch {}
}

// Complex Pro for clips the APP warps (pref warpPro), TRACKS only (> 128 beats; unknown = track).
async function maybeSetPro(clip, lenBeats, mode = null) {   // mode: the clip's own, when already read (6 = nothing to write)
  if (!appPrefs.warpPro || mode === 6) return false;
  if (Number.isFinite(lenBeats) && lenBeats > 0 && lenBeats < 128) return false;
  try { await clip.set("warp_mode", 6); return true; } catch (e) { console.error(`warp_mode: ${e.message}`); return false; }
}

// Right-click "Warp in Complex Pro": explicit, so ignores the pref. Playing decks skipped (audible). Via the prep runner.
async function gridProMode(files) {
  if (!Array.isArray(files) || !files.length || !ableton) return;
  if (!(await yieldAutoAnalyze())) { broadcast({ t: "status", msg: "Analyze is running - try Complex Pro when it finishes", kind: "error" }); return; }
  prepClipList = null;                                                 // fresh clip resolution for a fresh batch
  const entries = files.map((f) => ({ kind: "pro", file: f, name: path.basename(f).replace(/\.[^.]+$/, "") }));
  const r = await prepRunner.enqueue({ kind: "promode", entries });
  if (r && r.busy) { broadcast({ t: "status", msg: "Track prep is already running - try again when it finishes", kind: "error" }); return; }
  const n = (r && r.summary && r.summary.pro) || 0;
  broadcast({ t: "status", msg: n ? `Complex Pro set on ${n} track${n === 1 ? "" : "s"}` : "Complex Pro: nothing to change", kind: "hint" });
  if (n) broadcast({ t: "gridscan", running: false, proposals: pendingWorkCount(), detail: pendingWorkDetail() });   // a promode run is otherwise quiet: refresh the ready count
}

// warp_probe exists only with our Clip.py patch on Live 11+; false hides the grid tool.
// ONE PASS PER VERB (docs/history/transport-cue.md 2026-10-02): live.batch = the installed script answers batch_js (probed on EVERY
// connect, reset on disconnect: the installer re-patches at start but Live runs the old script until its restart). DJ_BATCH=0 forces
// the chain. batchSteps(obj, steps) runs the steps in one of Live's passes and returns the results; it throws on a refused step
// (error.step names it) and on an old script, so a caller falls back to its chain on any throw. A fire NEVER rides in the write pass.
const BATCH_OFF = process.env.DJ_BATCH === "0";
let batchProbe = null, probeGen = 0, probeConnects = 0;   // the in-flight probe (the first connect fires both the connect event and start().then); a disconnect bumps the generation
function probeBatch() { return batchProbe || (batchProbe = probeBatchNow().finally(() => { batchProbe = null; })); }
async function probeBatchNow() {
  const gen = probeGen;
  if (BATCH_OFF) { live.batch = false; live.launch = false; console.log("bridge batch verbs: OFF (DJ_BATCH=0) - verbs chain"); return; }
  let ok = false;
  try { const r = await ableton.sendCommand({ ns: "internal", name: "batch_js", args: { steps: [["get", "ping"]] } }); ok = !!(r && r.error === null && r.results && r.results[0] === true); }
  catch {}
  if (gen !== probeGen) return;                                          // an old probe across a reconnect: the newer one decides
  live.batch = ok;
  console.log(`bridge batch verbs: ${live.batch ? "available" : "NOT available (Remote Script predates the step runner, or DJ_BATCH=0) - verbs chain"}`);
  await probeLaunch(gen);
  if (gen === probeGen) scriptNotice(++probeConnects > 1);
}
// "Restart Live" follows what Live RUNS: on while the installed script is current but Live answers as an older one; off once a
// reconnect (Live restarted, or the control surface reloaded) answers as this one.
function scriptNotice(reconnect) {
  const old = !LAUNCH_OFF && (!live.batch || !live.launch);
  let current = false; try { current = remoteScript.isInstalled() && !remoteScript.installedIsStale(); } catch {}
  if (old && current) { if (!remoteScriptPatchedNote) { remoteScriptPatchedNote = true; broadcast({ t: "status", msg: "Ableton bridge script updated - please restart Ableton Live to apply it.", kind: "hint" }); } }
  else if (!old && reconnect) remoteScriptPatchedNote = false;
}
async function batchSteps(obj, steps) {
  if (!live.batch) throw new Error("batch unavailable");
  if (obj.members) { if (!obj.batch) throw new Error("batch: no group runner"); return obj.batch(steps); }   // a STEM DECK: one batch per stem, all in one burst (stem-deck.js)
  return batchVerdict(steps, await obj.sendCommand("batch_js", { steps }));
}
async function probeGridWrite(ctx) {
  if (live.gridWrite != null || !ctx || !ctx.clip) return;
  live.gridWrite = false;                                             // claim the probe (only one deck runs it)
  try { const r = await ctx.clip.sendCommand("warp_probe"); live.gridWrite = !!(r && r.count >= 0); }
  catch (e) { live.gridWrite = false; diag.event("info", "grid", `warp_probe failed: ${e.message}`); }
  console.log(`beatgrid write: ${live.gridWrite ? "available" : "NOT available (Remote Script predates the grid patch, or Live < 11) - grid tool hidden"}`);
  broadcastTick();                                                    // the tick carries gw so the UI reveals/hides grid mode
}

// Serialize grid mutations per deck (marker ops must never interleave on one clip).
function gridChainRun(ctx, label, fn) {
  const run = (ctx.gridChain || Promise.resolve()).catch(() => {}).then(fn);
  ctx.gridChain = run.catch((e) => console.error(`grid ${label}:`, e.message));
  return run;
}

// Order-safe range writes (loop_start < loop_end must hold at every intermediate step).
async function setClipRange(clip, { loopStart, loopEnd, startMarker, endMarker }) {
  const pairs = [];
  if (loopStart != null && loopEnd != null && loopEnd > loopStart) { try { await writeBrace(clip, loopStart, loopEnd); } catch (e) { console.error("grid range brace:", e.message); } }
  if (endMarker != null) pairs.push(["end_marker", endMarker]);
  if (startMarker != null) pairs.push(["start_marker", startMarker]);
  for (const [k, v] of pairs) { try { await clip.set(k, v); } catch (e) { console.error(`grid range ${k}:`, e.message); } }
}

// The core regrid: `planner(freshMarkers) -> {ops}` against deck i's clip, carrying all beat-anchored state along the audio. Not chained (callers use gridChainRun).
// Returns { markers, applied, stored } or null; `applied` = the targetsLanded verify. setPro as in regridBareClip.
async function gridMutateBody(i, planner, { reason, storeIt = true, remapCues = true, propagate = true, oldOverride = null, pushPrev = true, setPro = "ifWarped" } = {}) {
  const ctx = deckCtx[i], d = decks[i];
  cueCancelPending(i);                                       // a pending cue commit's target beat just changed under it
  if (!ctx || !ctx.clip || !d || d.empty || d.noAudio) return null;
  const clip = ctx.clip;
  const spbF = 60 / (live.tempo || 120);
  const wasWarped = ctx.warping !== false;
  let old = await clip.get("warp_markers");
  if (!old || !old.length) return null;
  // capture everything beat-anchored as SECONDS through the OLD mapping (the audio is the invariant)
  const b2sOld = makeBeatToSec(old, spbF);
  const toSec = (b) => (Number.isFinite(b) ? (wasWarped ? b2sOld(b) : b) : null);   // an unwarped clip's ranges are already seconds
  const emB = await clip.get("end_marker").catch(() => null);
  const home = ctx.origClip || {};
  const paused0 = ctx.pausedBeat, armed0 = ctx.armedBeat;   // the user re-seeked while ops ran: their NEW position wins
  const sec = {
    homeSm: toSec(home.startMarker), homeLs: toSec(home.loopStart), homeLe: toSec(home.loopEnd), em: toSec(emB),
    paused: toSec(ctx.pausedBeat), armed: toSec(ctx.armedBeat), lastPos: toSec(ctx.lastPosBeat),
    tempCue: toSec(ctx.tempCueBeat), cueReturn: toSec(ctx.cueReturnBeat),   // the transport CUE's target and in-flight return are beat-anchored too
    djIn: ctx.djLoop ? toSec(ctx.djLoop.inBeat) : null,
    savedLs: ctx.djLoopSaved ? toSec(ctx.djLoopSaved.loopStart) : null,
    savedLe: ctx.djLoopSaved ? toSec(ctx.djLoopSaved.loopEnd) : null,
    savedSm: ctx.djLoopSaved ? toSec(ctx.djLoopSaved.startMarker) : null,
  };
  if (!wasWarped) {                                                   // grid writes need a warped clip; markers survive the toggle (probe-verified)
    // A never-warped file: the set() ACK can die behind Live's modal while the write lands; warpSettle reads the truth.
    const w = await warpQueued(async () => {                          // the app's one warp queue: never two warps in flight (docs/live-safety.md 1)
      try { await clip.set("warping", true); } catch (e) { console.error(`grid deck ${i}: warping write unacked (${e.message}) - settling`); }
      try { return { s: await bridgeHealth.warpSettle(clip, { budgetMs: 300000 }) }; } catch (e) { return { e }; }
    });
    if (w.e) { console.error(`grid deck ${i}: warping on failed: ${w.e.message}`); return { markers: null, applied: false, stored: false, reason: w.e.reason || "live-timeout" }; }
    ctx.warping = true; old = w.s.markers;
  }
  const oldForRemap = oldOverride || old;                             // glide normalize remaps from the PRE-GLIDE grid (the ramp was transient)
  const plan = planner(old);
  if (!plan || !plan.ops) return null;
  let now = old;
  if (plan.ops.length) {
    try { now = await applyOps(clip, plan.ops); }
    catch (e) {
      // A partial apply: re-plan against REALITY and retry once.
      console.error(`grid deck ${i} (${reason}): op failed: ${e.message} - replanning once`);
      try {
        const fresh = await clip.get("warp_markers");
        // ABSOLUTE replan when targets exist: a relative planner re-run double-shifts what already moved.
        const p2 = (plan.targets && plan.targets.length) ? planTargets(fresh, plan.targets) : planner(fresh);
        now = (p2 && p2.ops && p2.ops.length) ? await applyOps(clip, p2.ops) : fresh;
      } catch (e2) {
        console.error(`grid deck ${i} (${reason}): retry failed: ${e2.message}`);
        now = await clip.get("warp_markers").catch(() => old);        // the remaps below still pin the audio to reality
      }
    }
  }
  const s2bNew = makeSecToBeat(now, spbF);
  const toBeat = (s) => (Number.isFinite(s) ? s2bNew(s) : null);
  const g = analyzeGrid(now);
  // A partial apply is never blessed or propagated; the remaps still pin every position to what the clip holds now.
  const applied = targetsLanded(now, plan.targets);                   // the ONE landed-vs-planned rule (shared with regridBareClip)
  if (!applied) {
    console.error(`grid deck ${i} (${reason}): result does not match the plan targets - not storing/propagating`);
    broadcast({ t: "grid", index: i, error: "failed" });
  }
  // deck state rides the audio through the change
  if (ctx.origClip) {
    if (sec.homeSm != null) ctx.origClip.startMarker = toBeat(sec.homeSm);
    if (sec.homeLs != null) ctx.origClip.loopStart = toBeat(sec.homeLs);
    if (sec.homeLe != null) ctx.origClip.loopEnd = toBeat(sec.homeLe);
  }
  if (ctx.djLoopSaved) {
    if (sec.savedLs != null) ctx.djLoopSaved.loopStart = toBeat(sec.savedLs);
    if (sec.savedLe != null) ctx.djLoopSaved.loopEnd = toBeat(sec.savedLe);
    if (sec.savedSm != null) ctx.djLoopSaved.startMarker = toBeat(sec.savedSm);
  }
  if (ctx.djLoop && sec.djIn != null) ctx.djLoop.inBeat = toBeat(sec.djIn);   // length stays in BEATS - a 4-bar loop is 4 bars on any grid
  if (sec.paused != null && ctx.pausedBeat === paused0) { ctx.pausedBeat = toBeat(sec.paused); d.pausedBeat = ctx.pausedBeat; }
  if (sec.tempCue != null) ctx.tempCueBeat = toBeat(sec.tempCue);
  if (sec.cueReturn != null) ctx.cueReturnBeat = toBeat(sec.cueReturn);
  if (process.env.DJ_GRID_DIAG) console.log(`[grid diag] deck ${i} ${reason}: paused ${paused0} -> ${ctx.pausedBeat} (sec ${sec.paused}) armed ${armed0} -> ${ctx.armedBeat != null && sec.armed != null && ctx.armedBeat === armed0 ? toBeat(sec.armed) : ctx.armedBeat}`);
  if (sec.lastPos != null) ctx.lastPosBeat = toBeat(sec.lastPos);
  const brace = (ctx.djLoop && sec.djIn != null)
    ? { ls: ctx.djLoop.inBeat, le: ctx.djLoop.inBeat + ctx.djLoop.beats }     // active DJ loop owns the brace
    : { ls: sec.homeLs != null ? ctx.origClip.loopStart : null, le: sec.homeLe != null ? ctx.origClip.loopEnd : null };
  await setClipRange(clip, {
    loopStart: brace.ls, loopEnd: brace.le,
    endMarker: sec.em != null ? toBeat(sec.em) : null,
    startMarker: (!ctx.markerMoved && sec.homeSm != null) ? ctx.origClip.startMarker : null,   // a staged launchAt marker is re-armed below instead
  });
  if (ctx.armedBeat != null && sec.armed != null && ctx.armedBeat === armed0) armMarker(i, toBeat(sec.armed));   // re-stage the parked cue on the new grid (unless the user re-cued mid-write)
  // hot cues ride the audio too (user cues only; Serato slots recompute on rebuild)
  if (remapCues && ctx.cueFp && cuesStore[ctx.cueFp] && cuesStore[ctx.cueFp].cues) {
    const rec = cuesStore[ctx.cueFp], remap = makeRemap(oldForRemap, now, spbF);
    for (const [slot, v] of Object.entries(rec.cues)) {
      const b = cueBeatOf(v);
      if (Number.isFinite(b)) {
        rec.cues[slot] = userCueVal(remap(b), cueNameOf(v), cueColorOf(v), cueModeOf(v), cueLoopOf(v), cueAutoOf(v));
        if (process.env.DJ_GRID_DIAG) console.log(`[grid diag] deck ${i} cue${slot} ${b.toFixed(4)} -> ${remap(b).toFixed(4)}`);
      }
    }
    saveCues();
  }
  if (process.env.DJ_GRID_DIAG) {
    const fmt = (m) => realMarkers(m).map((x) => `${x.beat_time.toFixed(4)}@${x.sample_time.toFixed(4)}`).join(" ");
    console.log(`[grid diag] deck ${i} ${reason}: old[${fmt(oldForRemap)}] ops=${JSON.stringify(plan.ops.map((o) => o.op + "@" + (+o.beat.toFixed(3)) + (o.delta != null ? "d" + (+o.delta.toFixed(3)) : "")))} now[${fmt(now)}] bpm=${g.bpm && g.bpm.toFixed(3)}`);
  }
  if (storeIt && applied && ctx.cueFp) {                               // persisted under the FILE identity (fingerprint)
    const r = gridsStore[ctx.cueFp] || (gridsStore[ctx.cueFp] = {});
    if (pushPrev) {                                                    // reverts don't push (plain undo stack, no ping-pong)
      const gOld = analyzeGrid(oldForRemap);                           // a 1-real-marker grid's TEMPO lives in the shadow slope: store bpm or a revert can't rebuild it
      r.prev = [{ m: realMarkers(oldForRemap).map((m) => [m.beat_time, m.sample_time]), bpm: gOld.bpm || null, at: Date.now(), reason }, ...(r.prev || [])].slice(0, 5);
    }
    r.markers = realMarkers(now).map((m) => [m.beat_time, m.sample_time]);
    if (g.flat && g.bpm) { r.bpm = Math.round(g.bpm * 1e4) / 1e4; r.anchorBeat = g.anchor.beat; r.anchorSec = g.anchor.sec; }
    else { delete r.bpm; delete r.anchorBeat; delete r.anchorSec; }
    r.confirmedAt = Date.now(); r.source = reason; r.path = ctx.cuePath || r.path; r.name = ctx.cueName || r.name;
    if (reason === "proposal") r.detVer = DETECT_VER; else delete r.detVer;   // machine Apply carries the detector's version; a human edit is trusted by its SOURCE, not a version
    delete r.proposal; delete r.review;                                // a manual edit supersedes any analyzer proposal / review flag
    saveGrids();
  }
  // Complex Pro on a clip WE just warped, set after the plan applied. setPro "always" (prep) covers already-warped clips; interactive edits never change the mode.
  const proSet = (setPro === "always" || !wasWarped) && await maybeSetPro(clip, sec.em != null ? toBeat(sec.em) : d.lengthBeats);
  d.grid = gridStatusFor(ctx.cueFp, now);
  broadcast({ t: "grid", index: i, grid: d.grid, origBpm: g.bpm ? Math.round(g.bpm * 100) / 100 : null, anchor: g.anchor ? g.anchor.beat : null });
  // the Library row (Status dot + BPM column) follows the write live
  pushLibStatus(ctx.cuePath || d.file, { warping: true, ...(proSet ? { warpMode: 6 } : {}), warpArray: now, bpmWarp: g.bpm || undefined });
  diag.count("gridWrites");
  scheduleWarpRebuild(i);                                              // belt & braces: the warp_markers listener usually fires too; the debounce dedupes
  if (propagate && storeIt && applied && ctx.cuePath)
    schedulePropagate(i, ctx.cuePath, realMarkers(now).map((m) => ({ beat: m.beat_time, sec: m.sample_time })));
  return { markers: now, applied, stored: !!(storeIt && applied && ctx.cueFp) };
}
// Library-source + sibling propagation, debounced per deck (each walk ~1 s; only the last state matters).
function schedulePropagate(i, path, targets) {
  const ctx = deckCtx[i]; if (!ctx) return;
  ctx.propagateWant = { path, targets };
  clearTimeout(ctx.propagateTimer);
  ctx.propagateTimer = setTimeout(() => {
    const w = ctx.propagateWant; ctx.propagateWant = null;
    if (!w) return;
    // Runs even if the deck was re-bound meanwhile: the LIBRARY SOURCE clip still needs the fix (keyed by file path).
    propagateGrid(i, w.path, w.targets).catch((e) => console.error("grid propagate:", e.message));
  }, 1200);
}
function gridMutate(i, planner, opts) {
  const ctx = deckCtx[i];
  if (!live.gridWrite) { broadcast({ t: "grid", index: i, error: "unavailable" }); return Promise.resolve(null); }
  if (!ctx) return Promise.resolve(null);
  return gridChainRun(ctx, (opts && opts.reason) || "mutate", () => gridMutateBody(i, planner, opts));
}

// Fixes reach EVERY clip of this file, above all the library SOURCE (a load copies it).
async function propagateGrid(srcDeck, filePath, targets) {
  for (let j = 0; j < deckCtx.length; j++) {
    if (j === srcDeck) continue;
    const c = deckCtx[j];
    if (c && c.clip && c.cuePath === filePath && decks[j] && !decks[j].empty && !decks[j].noAudio)
      await gridChainRun(c, "sync", () => gridMutateBody(j, (old) => planTargets(old, targets), { reason: "sync", storeIt: false, remapCues: false, propagate: false }));
  }
  const list = await enumerateLibraryClips();                          // walks the set (~1s) - we're fire-and-forget off the user gesture
  const hit = list.find((e) => e.filePath === filePath);
  if (hit) await regridBareClip(hit.clip, targets, { file: filePath });
}

// WARP-ON on its own: WHEN it is issued decides its cost (docs/history/library.md 8a). Returns the settled markers.
// opts.quickVerify = one read instead of two. NEVER TWO WARPS IN FLIGHT (docs/live-safety.md 1).
let warpChain = Promise.resolve();
function warpQueued(fn) { const run = warpChain.catch(() => {}).then(fn); warpChain = run.catch(() => {}); return run; }
function warpOnClip(clip, opts) { return warpQueued(() => warpOnClipNow(clip, opts)); }
async function warpOnClipNow(clip, { file = null, hooks = null, quickVerify = false } = {}) {
  const onWait = hooks && hooks.onWait, isCancelled = hooks && hooks.isCancelled;
  if (hooks && hooks.onPhase) hooks.onPhase("warp");
  // (1) The looping side-door (looping=false clips only): snapshot, toggle, restore. Safe here: a bare source clip, no deck rides it.
  let fastPath = false;
  const loopingWas = await clip.get("looping").catch(() => null);
  if (loopingWas === false) {
    try {
      await clip.set("looping", true);
      fastPath = (await clip.get("warping").catch(() => null)) === true;
    } catch {}
    try { await clip.set("looping", false); } catch {}
  }
  // (2) FALLBACK: the plain property write. A throw = the ACK died behind the modal; the settle decides.
  if (!fastPath) { try { await clip.set("warping", true); } catch {} }
  // (4) LOOP-OFF VERIFY: the side-door restore can die behind Live's modal auto-warp, leaving the SOURCE looped (and every load copies it).
  // Warp-enable never flips looping on, so looping=true here is our dead restore: force it off and log.
  const loopOffVerify = async () => {
    if (loopingWas !== false) return;                                // arrived looping / unreadable -> not ours to touch
    if ((await clip.get("looping").catch(() => null)) !== true) return;
    try { await clip.set("looping", false); } catch {}
    const landed = (await clip.get("looping").catch(() => null)) === false;
    diag.event(landed ? "warn" : "error", "grid", `warp ${file ? path.basename(file) : "?"}: looping restore leaked${landed ? " - corrected post-settle" : " and the correction FAILED"}`);
  };
  // (3) ALWAYS: settle-verify (throws warp-cancelled / live-timeout / cancelled).
  let s = null;
  if (quickVerify) {                                                 // one read is proof for a warp inside the window; a miss falls through to the settle
    const [w1, m1] = await Promise.all([clip.get("warping").catch(() => null), clip.get("warp_markers").catch(() => null)]);
    if (w1 === true && Array.isArray(m1) && m1.length) s = { markers: m1, ms: 0, quick: true };
  }
  try { if (!s) s = await bridgeHealth.warpSettle(clip, { budgetMs: 300000, onWait, isCancelled }); }
  catch (e) { await loopOffVerify().catch(() => {}); throw e; }      // cancelled/failed prep must not strand a looped source either
  await loopOffVerify().catch(() => {});
  diag.event("info", "grid", `warp ${file ? path.basename(file) : "?"}: path=${fastPath ? "fast" : "slow"} ${s.quick ? "verify=one-read" : `settleMs=${Math.round(s.ms)}`}`);
  return s.markers;
}

// Regrid a clip bound to NO deck (library source). opts.fp carries its hot cues; opts.file re-folds the row; opts.hooks = prep-runner hooks.
// Failures THROW typed prepErrors (docs/library-prep.md); a verify mismatch throws verify-failed and the caller stores NOTHING.
// setPro: "ifWarped" (default) or "always" (prep paths). Returns { ok: true, proSet, markers }.
async function regridBareClip(clip, targets, { fp = null, file = null, setPro = "ifWarped", hooks = null, range = true } = {}) {   // range false: the caller writes the clip's markers itself right after (a song .als stem)
  const spbF = 60 / (live.tempo || 120);
  const onWait = hooks && hooks.onWait, isCancelled = hooks && hooks.isCancelled;
  const mustGet = async (prop) => {
    try { return await clip.get(prop); }
    catch (e) { throw prepError("live-timeout", `${prop} read failed: ${e.message}`); }
  };
  const warping = await mustGet("warping");
  let old = await mustGet("warp_markers");
  if (!old || !old.length) throw prepError("verify-failed", "clip reports no warp markers");
  const b2sOld = makeBeatToSec(old, spbF);
  const [smB, lsB, leB, emB] = await Promise.all([
    clip.get("start_marker").catch(() => null), clip.get("loop_start").catch(() => null),
    clip.get("loop_end").catch(() => null), clip.get("end_marker").catch(() => null),
  ]);
  const toSec = (b) => (Number.isFinite(b) ? (warping !== false ? b2sOld(b) : b) : null);
  const sec = { sm: toSec(smB), ls: toSec(lsB), le: toSec(leB), em: toSec(emB) };
  if (warping === false) old = await warpOnClip(clip, { file, hooks });
  const plan = planTargets(old, targets);
  let now = old;
  if (plan.ops.length) {
    try { now = await applyOps(clip, plan.ops, { batch: live.batch ? (steps) => batchSteps(clip, steps) : null }); }
    catch (e) {
      // A propagation can collide with a rapid follow-up edit ("warp marker doesn't exist"): replan from ABSOLUTE targets once.
      console.error(`regrid bare clip: op failed: ${e.message} - replanning once`);
      const fresh = await mustGet("warp_markers");
      const p2 = planTargets(fresh, targets);
      now = p2.ops.length ? await applyOps(clip, p2.ops) : fresh;
    }
  }
  const s2b = makeSecToBeat(now, spbF);
  if (range) await setClipRange(clip, {                                // ranges re-pin to the audio against REALITY (even if the verify below fails)
    loopStart: sec.ls != null ? s2b(sec.ls) : null, loopEnd: sec.le != null ? s2b(sec.le) : null,
    startMarker: sec.sm != null ? s2b(sec.sm) : null, endMarker: sec.em != null ? s2b(sec.em) : null,
  });
  if (fp && cuesStore[fp] && cuesStore[fp].cues) {                     // batch apply: this file's cues ride the audio too (old->now is reality-based either way)
    const rec = cuesStore[fp], remap = makeRemap(old, now, spbF);
    for (const [slot, v] of Object.entries(rec.cues)) {
      const b = cueBeatOf(v);
      if (Number.isFinite(b)) rec.cues[slot] = userCueVal(remap(b), cueNameOf(v), cueColorOf(v), cueModeOf(v), cueLoopOf(v), cueAutoOf(v));
    }
    saveCues();
  }
  const gNew = analyzeGrid(now);
  if (!targetsLanded(now, plan.targets)) {                             // the landed-vs-planned gate: mismatch = the caller stores NOTHING
    pushLibStatus(file, { warping: true, warpArray: now, bpmWarp: gNew.bpm || undefined });   // the row still re-folds to reality
    throw prepError("verify-failed", "landed markers do not match the plan targets");
  }
  const proSet = (setPro === "always" || warping === false) && await maybeSetPro(clip, sec.em != null ? s2b(sec.em) : null);   // pref-gated Complex Pro (tracks only)
  pushLibStatus(file, { warping: true, ...(proSet ? { warpMode: 6 } : {}), warpArray: now, bpmWarp: gNew.bpm || undefined });
  return { ok: true, proSet, markers: now };
}

// ---- user-facing grid ops (WS "grid.*"): PARKED-deck only (a mapping change jumps playing audio); the GLIDE is the playing path ----
function gridParkedOnly(i) {
  const ctx = deckCtx[i];
  if (ctx && ctx.warping === false) {                                  // grid EDITOR ops refuse unwarped decks; the explicit warp flows don't come through here
    broadcast({ t: "grid", index: i, error: "unwarped" });             // the EXPLICIT warp flows (gridApplyProposals -> gridMutate, warpGridSource) do not come through here
    return false;
  }
  if (!live.playing[i]) return true;
  broadcast({ t: "grid", index: i, error: "playing" });
  return false;
}
function gridEditMark(i) { const c = deckCtx[i]; if (c) c.gridEdits = (c.gridEdits || 0) + 1; }   // gates grid.cancel: a session with zero edits has nothing to restore
// Where deck i is parked in the server's CURRENT beat space. Grid ops resolve here, never from a client beat (it lags a rapid second edit).
function parkedBeatNow(i) {
  const ctx = deckCtx[i]; if (!ctx) return null;
  if (ctx.pausedBeat != null) return ctx.pausedBeat;
  if (ctx.markerMoved && ctx.armedBeat != null) return ctx.armedBeat;                       // staged cue = where the deck rests
  if (ctx.origClip && Number.isFinite(ctx.origClip.startMarker)) return ctx.origClip.startMarker;
  return decks[i] && decks[i].startBeat != null ? decks[i].startBeat : null;
}
// Shift plans use ABSOLUTE targets: idempotent retry, no stretched intermediate segment, verifiable.
function shiftTargetsPlan(old, delta) {
  const g = analyzeGrid(old);
  const t = realMarkers(old).map((m) => [m.beat_time + delta, m.sample_time]);
  return t.length ? planTargets(old, targetsFromStored(t, g.flat ? g.bpm : null)) : null;
}
function gridShift(i, delta) {                                         // slide the whole grid by `delta` beats (MIDI only)
  if (Number.isFinite(delta) && Math.abs(delta) > 1e-6 && Math.abs(delta) <= 64 && gridParkedOnly(i)) {
    gridEditMark(i);
    gridMutate(i, (old) => shiftTargetsPlan(old, delta), { reason: "shift" });
  }
}
function gridBpmSet(i, bpm) {                                          // BPM scrub commit / x2 / half / tag - pivots around BEAT 0 (the 1.1.1 downbeat),
  if (Number.isFinite(bpm) && bpm >= 40 && bpm <= 300 && gridParkedOnly(i)) {   // never the first marker: the user's downbeat must not move under a tempo change
    gridEditMark(i);
    const spbF = 60 / (live.tempo || 120);
    gridMutate(i, (old) => {
      const s0 = makeBeatToSec(old, spbF)(0);                          // the audio second the downbeat sits on
      if (s0 >= 0) return planFlatGrid(old, { anchorBeat: 0, anchorSec: s0, bpm });
      return planBpm(old, bpm);                                        // downbeat before the audio start (can't pin a marker there) -> old anchor-pivot fallback
    }, { reason: "bpm" });
  }
}
function gridOrigin(i) {                                               // "1.1.1 here": the parked position becomes beat 0 and the bars renumber from it
  if (!gridParkedOnly(i)) return;                                      // (fractional; earlier audio goes to negative beats)
  gridEditMark(i);
  gridMutate(i, (old) => {
    const b = parkedBeatNow(i);                                        // resolved INSIDE the chain: prior queued edits have already remapped it
    if (!Number.isFinite(b) || Math.abs(b) < 1e-6) return null;        // already the downbeat (or unknown) -> nothing to do
    if (Math.abs(b) > 1e5) { broadcast({ t: "grid", index: i, error: "range" }); return null; }   // a park 100k+ beats out = damaged ranges: refuse loudly
    return shiftTargetsPlan(old, -b);
  }, { reason: "origin" });
}
// TWO-POINT ALIGN (Shift-click 1.1.1): snap the parked kick to the nearest WHOLE beat from the downbeat and re-derive the BPM. Pivots on beat 0.
function gridAlign(i) {
  if (!gridParkedOnly(i)) return;
  gridEditMark(i);
  gridMutate(i, (old) => {
    const b = parkedBeatNow(i);
    if (!Number.isFinite(b)) return null;
    if (Math.abs(b) > 1e5) { broadcast({ t: "grid", index: i, error: "range" }); return null; }
    const g = analyzeGrid(old);
    if (!g.flat || !g.bpm) { broadcast({ t: "grid", index: i, error: "notflat" }); return null; }   // beats-from-downbeat only means one thing on a single-tempo line
    const spbF = 60 / (live.tempo || 120);
    const b2s = makeBeatToSec(old, spbF);
    const s0 = b2s(0), sP = b2s(b);                                    // the downbeat's and the parked kick's audio seconds (the two measurement points)
    const n = Math.round(b);                                           // the parked kick IS the n-th beat; the fractional rest is the drift being corrected
    const dt = sP - s0;
    if (Math.abs(n) < 1 || !Number.isFinite(dt) || Math.abs(dt) < 1e-3 || (n > 0) !== (dt > 0)) {
      broadcast({ t: "grid", index: i, error: "align" }); return null; // parked on/next to the downbeat - no distance to measure a tempo over
    }
    const bpm = 60 * n / dt;
    if (!(bpm >= 40 && bpm <= 300)) { broadcast({ t: "grid", index: i, error: "align" }); return null; }
    if (s0 >= 0) return planFlatGrid(old, { anchorBeat: 0, anchorSec: s0, bpm });
    return planFlatGrid(old, { anchorBeat: n, anchorSec: sP, bpm });   // downbeat maps before the audio start: pin at the aligned kick instead (same line by construction)
  }, { reason: "align" });
}
// Grid SESSION: grid.begin snapshots the Cancel baseline; grid.cancel restores it audio-pinned.
function gridBegin(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip) return;
  ctx.gridEdits = 0;
  ctx.gridSession = true;                                            // editor OPEN: hardware jog/nudge route to the glide. Cleared by grid.end / window disconnect, never left dangling
  gridChainRun(ctx, "begin", async () => {                            // CHAINED: an edit right after opening queues behind this snapshot, or Cancel restores the post-edit grid
    if (!ctx.clip) { ctx.gridBase = null; return; }
    try {
      const m = await ctx.clip.get("warp_markers");
      const g = analyzeGrid(m);
      ctx.gridBase = { fp: ctx.cueFp, m: realMarkers(m).map((x) => [x.beat_time, x.sample_time]), bpm: g.bpm || null };
    } catch { ctx.gridBase = null; }
  });
}
function gridCancel(i) {
  const ctx = deckCtx[i]; if (!ctx) return;
  const base = ctx.gridBase;
  if (!base || base.fp !== ctx.cueFp || !(ctx.gridEdits > 0) || !gridParkedOnly(i)) return;   // nothing edited this session (or wrong clip) -> nothing to restore
  const targets = targetsFromStored(base.m, base.bpm);
  if (!targets.length) return;
  ctx.gridEdits = 0;
  gridMutate(i, (old) => planTargets(old, targets), { reason: "cancel" });
}
// Stored markers -> write targets. A 1-real-marker entry gets a synthetic tempo pin (removing a pin keeps the current slope).
function targetsFromStored(markers, bpm) {
  const t = (markers || []).map(([b, s]) => ({ beat: b, sec: s }));
  if (t.length === 1 && bpm > 0) t.push({ beat: t[0].beat + 4, sec: t[0].sec + 4 * 60 / bpm });
  return t;
}
function gridRevert(i) {                                               // undo the last stored grid change for this FILE (plain undo stack: pop + apply)
  const ctx = deckCtx[i]; const r = ctx && ctx.cueFp && gridsStore[ctx.cueFp];
  if (!r || !r.prev || !r.prev.length || !gridParkedOnly(i)) return;
  const entry = r.prev[0];
  const targets = targetsFromStored(entry.m, entry.bpm);
  if (!targets.length) return;
  gridEditMark(i);
  gridMutate(i, (old) => planTargets(old, targets), { reason: "revert", pushPrev: false }).then((res) => {
    if (res && res.applied) { r.prev = r.prev.slice(1); saveGrids(); }   // only a LANDED revert consumes the undo entry
  });
}
function gridConfirm(i) {                                              // bless the CURRENT clip grid as this file's grid - no clip writes
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip || !ctx.cueFp) return;
  if (ctx.warping === false) { broadcast({ t: "grid", index: i, error: "unwarped" }); return; }   // an unwarped clip has no grid to bless
  ctx.clip.get("warp_markers").then((m) => {
    const g = analyzeGrid(m), r = gridsStore[ctx.cueFp] || (gridsStore[ctx.cueFp] = {});
    r.markers = realMarkers(m).map((x) => [x.beat_time, x.sample_time]);
    if (g.flat && g.bpm) { r.bpm = Math.round(g.bpm * 1e4) / 1e4; r.anchorBeat = g.anchor.beat; r.anchorSec = g.anchor.sec; }
    else { delete r.bpm; delete r.anchorBeat; delete r.anchorSec; }
    r.confirmedAt = Date.now(); r.source = "confirm"; r.path = ctx.cuePath || r.path; r.name = ctx.cueName || r.name;
    delete r.proposal; delete r.review; saveGrids();
    if (decks[i]) { decks[i].grid = gridStatusFor(ctx.cueFp, m); broadcast({ t: "grid", index: i, grid: decks[i].grid }); }
  }).catch(() => {});
}
// WARP pad, app's OWN deck copy, parked only. OFF = the Never auto-warp mark; ON clears it and re-applies the stored grid (else detects) via diskGridStep.
// ON never trusts existing markers: an overview-only .asd re-analyses and REPLACES them (docs/history/library.md 8).
async function deckWarp(i, on) {
  const ctx = deckCtx[i], d = decks[i];
  if (!ctx || !ctx.clip || !d || d.empty || d.noAudio || !d.file) return;
  if (live.playing[i]) { broadcast({ t: "grid", index: i, error: "playing" }); return; }
  if (!boundIsCopy(ctx)) { broadcast({ t: "grid", index: i, error: "notcopy" }); return; }
  if (ctx.warpBusy) return;
  const clip = ctx.clip, file = d.file, name = path.basename(file).replace(/\.[^.]+$/, "");
  ctx.warpBusy = true;
  try {
    if (!on) {
      if (ctx.pitchShift || (ctx.pitchBase && ctx.pitchCur && !samePitch(ctx.pitchCur, ctx.pitchBase))) { ctx.pitchShift = 0; pitchBroadcast(i); await pitchApply(i); if (ctx.pitchWriting) await ctx.pitchWriting.catch(() => {}); }   // KEY SHIFT: an unwarped clip resamples a transpose, so the shift goes home first
      if (ctx.warping !== false) await clip.set("warping", false);
      ctx.warping = false;
      if (library && library.setNoWarp) library.setNoWarp(file, true);
      broadcast({ t: "status", msg: "Plays unwarped from now on", kind: "hint", deck: i });
    } else {
      // Never refuse: the DJ asked for this one (docs/history/library.md 9).
      const liveHalf = liveHalfOf(file);
      if (library && library.setNoWarp) library.setNoWarp(file, false);
      const gridPath = await diskGridStep(clip, file, { liveHalf, veil: (n) => broadcast({ t: "deckLoading", index: i, note: n }), deck: i });
      if (gridPath === "unwarped") return;                                             // no tempo found: diskGridStep said so
      ctx.warping = true;
      const ac = appCopies.get(`${ctx.trackIdx}:${ctx.boundSlotIdx}`); if (ac && ac.asis) { delete ac.asis; saveDiskCopies(); }   // warped by hand: no longer the as-is copy
    }
  } catch (e) {
    broadcast({ t: "status", msg: `Warp failed - ${(PREP_REASON_MSG[e && e.reason] || (e && e.message) || "unknown error")}`, kind: "error", deck: i });
  } finally {
    ctx.warpBusy = false;
    scheduleWarpRebuild(i);                                                              // the deck resend: the client's warping === false branches (or the grid) take over
    pushLibStatus(file, {});                                                             // the row's As is / Ready word follows the pad
  }
}
function gridUseStored(i) {                                            // apply this file's stored grid to the bound clip (the stale re-drop case)
  const ctx = deckCtx[i]; const r = ctx && ctx.cueFp && gridsStore[ctx.cueFp];
  if (!r || !r.markers || !r.markers.length || !gridParkedOnly(i)) return;
  const targets = targetsFromStored(r.markers, r.bpm);
  gridMutate(i, (old) => planTargets(old, targets), { reason: "usestored", remapCues: false });   // cues were saved against the stored grid already
}

// ---- glide: playing-deck nudge ending as a grid correction: a warp RAMP ahead of the playhead, normalized once passed ----
const GLIDE = { guard: 0.5, ramp: 4, tail: 4, maxDelta: 1.0, flushMs: 70 };
function gridNudge(i, phase, delta) {
  const ctx = deckCtx[i], d = decks[i];
  if (!live.gridWrite || !ctx || !ctx.clip || !d || d.empty || d.noAudio || ctx.stems) return;
  if (ctx.warping === false) { if (phase === "start") broadcast({ t: "grid", index: i, error: "unwarped" }); return; }   // no grid to glide on an unwarped clip
  if (phase === "start") {
    if (!live.playing[i]) return;                                     // parked decks commit via grid.shift
    if (ctx.glide) {
      // CHAIN: a new gesture during a live glide CONTINUES from the current offset (restarting reconciled the grid back toward zero).
      ctx.glide.rebase = ctx.glide.state.delta;
      ctx.glide.ending = false;                                       // keep the position watcher from normalizing mid-gesture
      return;
    }
    if (ctx.djLoop) { broadcast({ t: "grid", index: i, error: "loop" }); return; }   // the ramp would cross the brace - exit the loop first
    gridChainRun(ctx, "glide-start", async () => {
      if (ctx.glide || !ctx.clip) return;
      const old = await ctx.clip.get("warp_markers");
      const g = analyzeGrid(old);
      if (!g.flat) { broadcast({ t: "grid", index: i, error: "notflat" }); return; }   // normalize messy grids from the pads first
      const { ops, state } = planGlideStart(old, live.beat[i] || 0, GLIDE);
      await applyOps(ctx.clip, ops);
      ctx.glide = { state, want: null, timer: null, ending: false, started: Date.now(), rebase: 0 };
      ctx.glideOrig = old;
    });
  } else if (phase === "adjust") {
    const gl = ctx.glide; if (!gl || !Number.isFinite(delta)) return;
    gl.want = (gl.rebase || 0) + delta;                               // ABSOLUTE accumulated offset since (chained) gesture start - a dropped/early message self-heals on the next one
    if (!gl.timer) gl.timer = setTimeout(() => { gl.timer = null; flushGlide(i); }, GLIDE.flushMs);   // throttle marker writes (and Live's undo spam)
  } else if (phase === "end") {
    const gl = ctx.glide; if (!gl) return;
    if (gl.timer) { clearTimeout(gl.timer); gl.timer = null; }
    flushGlide(i);
    gl.ending = true;                                                 // the position watcher normalizes once the playhead passes C
  }
}
function flushGlide(i) {
  const ctx = deckCtx[i]; const gl = ctx && ctx.glide; if (!gl) return;
  gridChainRun(ctx, "glide-adjust", async () => {
    const g2 = ctx.glide; if (!g2 || !ctx.clip || g2.want == null) return;
    const want = Math.max(-GLIDE.maxDelta, Math.min(GLIDE.maxDelta, g2.want));
    const step = want - g2.state.delta;                               // reconcile toward the ABSOLUTE target
    if (Math.abs(step) < 1e-6) return;
    const fresh = await ctx.clip.get("warp_markers");                 // B/C re-identified from reality (float noise on move)
    const { ops, state } = planGlideAdjust(g2.state, step, fresh);
    if (ops.length) { await applyOps(ctx.clip, ops); g2.state = state; }
  });
}
function glideWatch(i, pos) {                                          // called from the per-deck position listener
  const ctx = deckCtx[i]; const gl = ctx && ctx.glide; if (!gl) return;
  if ((gl.ending && pos > gl.state.C + 0.25) || Date.now() - gl.started > 60000) normalizeGlide(i, "passed");
}
function normalizeGlide(i, why) {
  const ctx = deckCtx[i]; const gl = ctx && ctx.glide; if (!gl) return;
  gridEditMark(i);                                                     // a glide commits a grid change - Cancel (once parked) restores the session baseline
  ctx.glide = null;                                                    // single-shot
  const orig = ctx.glideOrig; ctx.glideOrig = null;
  gridChainRun(ctx, "glide-normalize", async () => {
    if (!ctx.clip) return;
    const cur = await ctx.clip.get("warp_markers");
    let fin;
    try { fin = glideFinalGrid(cur, gl.state); }
    catch { const g = analyzeGrid(cur); if (!g.anchor || !g.bpm) return; fin = { anchorBeat: g.anchor.beat, anchorSec: g.anchor.sec, bpm: g.bpm }; }
    await gridMutateBody(i, (old) => planFlatGrid(old, fin), { reason: "glide", oldOverride: orig });   // cues remap across the WHOLE glide (pre-ramp -> final)
  });
}

// ---- library-wide grid ANALYZE + APPLY: consensus of detector, BPM tag and Live's grid -> bless / proposal / review; Apply writes confident ones via the prep runner ----
function flatTargets({ bpm, anchorSec, anchorBeat = 0 }) {
  const spb = 60 / bpm;
  return [{ beat: anchorBeat, sec: anchorSec }, { beat: anchorBeat + 4, sec: anchorSec + 4 * spb }];
}
// HUMAN grid sources: never second-guessed. Machine sources re-classify when the detector version moves.
const HUMAN_GRID_SOURCES = new Set(["origin", "align", "bpm", "shift", "glide", "confirm", "usestored"]);
const gridTrusted = (row) => !!row && (HUMAN_GRID_SOURCES.has(row.source) || row.detVer === DETECT_VER);
// Store-only mirror of classifyClipGrid's cheap skip: no decode warm needed for a trusted confirmed grid.
function gridConfirmedTrusted(filePath) {
  const prior = gridEntryFor(filePath);
  return !!(prior && prior[1].confirmedAt && gridTrusted(prior[1]));
}
// Classify ONE file's grid -> "ok" | "proposed" | "review" | "ignored". A trusted confirmed grid still matching Live skips the detector.
// `force` (Re-analyze) bypasses the cheap paths; the stored grid is never deleted. A kept disk-create's own grid is blessed first (W8).
function classifyKeptGrid(filePath, clip, { markers: given = null } = {}) {
  return (async () => {
    const markers = given || await clip.get("warp_markers");
    let fp = fpIndex[filePath];
    if (!fp) { const det = await runDetect({ filePath }).catch(() => null); fp = det && det.fp; if (fp) noteFp(filePath, fp); }   // a file cached before it was ever fingerprinted (the store is keyed by fingerprint)
    const prior = gridEntryFor(filePath);
    if (fp && !(prior && prior[1].confirmedAt && prior[1].markers && prior[1].markers.length)) {
      const g = analyzeGrid(markers);
      const r = gridsStore[fp] || (gridsStore[fp] = {});
      r.path = filePath; r.name = path.basename(filePath).replace(/\.[^.]+$/, "");
      r.markers = realMarkers(markers).map((m) => [m.beat_time, m.sample_time]);
      r.bpm = g.bpm > 0 ? Math.round(g.bpm * 1e4) / 1e4 : null; r.anchorBeat = g.anchor ? g.anchor.beat : null; r.anchorSec = g.anchor ? g.anchor.sec : null;
      r.confirmedAt = Date.now(); r.source = "live-arrival"; delete r.proposal; delete r.ignored; delete r.review;
      saveGrids();
      pushLibStatus(filePath, { warpArray: markers });
    }
    await classifyClipGrid(filePath, clip, false, { keepOnNoDet: true, markers });
  })().catch((e) => { if (!(e && e.reason === "no-tempo")) console.error(`[grid] ${path.basename(filePath)}: ${e && (e.code || e.message)}`); });
}
async function classifyClipGrid(filePath, clip, force = false, { keepOnNoDet = false, markers: given = null } = {}) {
  const markers = given || await clip.get("warp_markers");                            // given = a scratch clip's markers read before its delete (the prep runner's kept arrival)
  const prior = gridEntryFor(filePath);
  if (!force && prior && prior[1].confirmedAt && gridTrusted(prior[1])) {
    const st = gridStatusFor(prior[0], markers);
    // A review-flagged grid STAYS review until a human touches it.
    if (st && st.st === "ok") { pushLibStatus(filePath, { warpArray: markers }); return prior[1].review ? "review" : "ok"; }
  }
  const keyInfo = await readKey(filePath).catch(() => null);
  const tagBpm = (keyInfo && keyInfo.bpmTag) || null;
  const g = analyzeGrid(markers);
  const det = await runDetect({ filePath, tagBpm });
  const fp = det.fp;
  if (!fp) throw new Error("no fingerprint");
  noteFp(filePath, fp);
  const rel = (a, b) => (a && b ? Math.abs(a - b) / b : 1);
  const family = (a, b) => a && b && [b, b * 2, b / 2, b * 1.5, b / 1.5].some((x) => rel(a, x) < 0.012);
  const detOk = det.bpm && det.conf >= 0.35;
  const r = gridsStore[fp] || (gridsStore[fp] = {});
  r.path = filePath; r.name = path.basename(filePath).replace(/\.[^.]+$/, "");
  // An IGNORED fix stays dismissed until a materially different detection.
  const matchesIgnored = r.ignored && (
    r.ignored.bpm > 0
      ? (det.bpm > 0 && rel(det.bpm, r.ignored.bpm) < 0.005 && det.anchorSec != null && r.ignored.anchorSec != null && Math.abs(det.anchorSec - r.ignored.anchorSec) < 0.05)
      : (!(r.ignored.gridBpm > 0) || (g.bpm && Math.abs(g.bpm - r.ignored.gridBpm) < 0.01)));
  // PHASE check, not just BPM: the detected downbeat must land ON a grid line (mod one beat, 30 ms).
  const phaseOk = (() => {
    if (!detOk || det.anchorSec == null || !g.flat || !(g.bpm > 0)) return true;
    const spb = 60 / g.bpm;
    let d = (det.anchorSec - g.anchor.sec) % spb;
    if (d > spb / 2) d -= spb; if (d < -spb / 2) d += spb;
    return Math.abs(d) <= 0.030;
  })();
  // TEMPO RAMP blocks bless and confident proposal; a steppy curve (rampJ) is a splice, not a drift. docs/beatgrid.md 5b
  const rampPct = det.fit && det.fit.ramp != null ? det.fit.ramp : null;
  const ramps = rampPct != null && Math.abs(rampPct) > RAMP_OK_PCT && (det.fit.rampJ == null || det.fit.rampJ <= RAMP_STEP_J);
  let bucket;
  const already = force || !gridTrusted(r) ? null : gridStatusFor(fp, markers);      // force / stale detVer = a fresh verdict, no shortcut on the stored state
  if (already && already.st === "ok") { bucket = "ok"; }                             // confirmed earlier and still matching
  else if (g.flat && g.bpm && ((detOk && rel(g.bpm, det.bpm) < 0.005) || (tagBpm && rel(g.bpm, tagBpm) < 0.005)) && phaseOk && !ramps) {
    // Live's grid already agrees with the consensus -> bless it (store only, the clip is untouched)
    r.markers = realMarkers(markers).map((m) => [m.beat_time, m.sample_time]);
    r.bpm = Math.round(g.bpm * 1e4) / 1e4; r.anchorBeat = g.anchor.beat; r.anchorSec = g.anchor.sec;
    r.confirmedAt = Date.now(); r.source = "analyze-match"; r.detVer = DETECT_VER; delete r.proposal; delete r.ignored;
    // under force a review-flagged grid keeps its flag (the detector agreeing with itself is not a human check)
    if (!force || !r.review) { delete r.review; bucket = "ok"; } else bucket = "review";
  } else if (matchesIgnored) { bucket = "ignored"; }
  else if (detOk && det.anchorSec != null) {
    delete r.ignored;
    const confident = det.conf >= 0.55 && (!tagBpm || family(det.bpm, tagBpm)) && !ramps;
    r.proposal = { bpm: det.bpm, anchorSec: det.anchorSec, conf: det.conf, downConf: det.downConf, detVer: DETECT_VER,
                   tagBpm, gridBpm: g.bpm ? +g.bpm.toFixed(2) : null, review: !confident, at: Date.now(),
                   ...(ramps ? { ramp: +rampPct.toFixed(2) } : {}) };
    bucket = confident ? "proposed" : "review";
  } else if (keepOnNoDet && r.confirmedAt && r.markers && r.markers.length) {
    bucket = "ok";                                                                     // no usable detection: the grid Live made stands, the app has no opinion to raise
  } else {
    delete r.ignored;
    r.proposal = { review: true, bpm: det.bpm || null, conf: det.conf || 0, detVer: DETECT_VER, tagBpm, gridBpm: g.bpm ? +g.bpm.toFixed(2) : null, at: Date.now() };
    bucket = "review";
  }
  saveGrids();
  pushLibStatus(filePath, { warpArray: markers });                                   // the row's dot re-folds with the fresh store state
  return bucket;
}

// Re-cache the waveform after a bare-clip rewrite, inside the prep slot AFTER the settle. Failure = a ledger WARNING.
async function recacheFileAnalysis(clip, filePath) {
  if (!ANALYSIS_CACHE) return null;
  try {
    const geo = await clipAnalysisGeometry(clip);
    const st = await fs.promises.stat(geo.filePath);
    const key = analysisKeyFor({ filePath: geo.filePath, size: st.size, warpMarkers: geo.warpMarkers, beat0: geo.beat0, totalBeats: geo.totalBeats, warping: geo.warping });
    if (!key || (await hasAnalysis(key))) return null;
    const res = await runAnalysis({ filePath: geo.filePath, warpMarkers: geo.warpMarkers, beat0: geo.beat0, totalBeats: geo.totalBeats, opts: { ...analysisOpts(), warping: geo.warping } });
    await setAnalysis(key, { ...res.pab, fp: res.fp });
    if (res.fp) noteFp(geo.filePath, res.fp);
    const am = JSON.stringify({ t: "analyzed", file: filePath }); for (const ws of wsClients) { try { ws.send(am); } catch {} }
    pushLibStatus(filePath, { cached: true });
    return null;
  } catch (e) {
    console.error(`grid apply re-cache ${path.basename(filePath)}: ${e.message}`);
    return `waveform re-cache failed (${e.message}) - it will re-decode on next load`;
  }
}

// Dismiss proposals (all, or `files`): remembered so Analyze won't re-nag; rows re-fold.
function gridIgnoreProposals(files) {
  const want = Array.isArray(files) && files.length ? new Set(files) : null;
  const reach = want ? null : fixReach();   // unscoped Keep decides only what the panel counted (THE reachability rule)
  let n = 0, kept = 0;   // n = confident fixes dismissed; kept = review rows the user decided to leave alone
  for (const r of Object.values(gridsStore)) {
    if (!r || !r.proposal) continue;
    if (want ? !want.has(r.path) : !reach.has(r.path)) continue;
    if (r.proposal.review) kept++; else n++;
    r.ignored = { bpm: r.proposal.bpm || null, anchorSec: r.proposal.anchorSec ?? null, gridBpm: r.proposal.gridBpm || null, at: Date.now() };
    delete r.proposal;
    pushLibStatus(r.path, {});
  }
  // "Keep" on a drop-warp review row clears its flag. Scoped only: "Ignore all" never blesses unseen grids.
  if (want) for (const r of Object.values(gridsStore)) {
    if (!r || !want.has(r.path) || r.proposal || !r.review || !r.confirmedAt) continue;
    delete r.review; kept++;
    pushLibStatus(r.path, {});
  }
  // Ignore a NOT-PRO suggestion, recorded against the CURRENT warp_mode (a re-warp re-surfaces it).
  let nPro = 0;
  if (library) for (const t of (library.get().tracks || [])) {
    if (!t || !t.status || t.status.pendingKind !== "pro") continue;          // ONLY a genuine pro row, never a fix/review row that happens to be notPro
    if (want && !want.has(t.file)) continue;
    const mode = library.warpModeOf ? library.warpModeOf(t.file) : null;
    if (mode == null || mode === 6 || proIgnore[libKey(t.file, proIgnore)] === mode) continue;   // nothing to ignore (already Pro / unknown), or already ignored at this mode
    proIgnore[libKey(t.file, proIgnore)] = mode; nPro++;
    pushLibStatus(t.file, {});                                                 // notPro is suppressed now -> the row and pendingWorkCount refold
  }
  if (nPro) saveProIgnore();
  if (n + kept) saveGrids();
  broadcast({ t: "gridscan", running: false, ignored: n, kept, proIgnored: nPro, proposals: pendingWorkCount(), detail: pendingWorkDetail() });
  diag.event("info", "grid", `grid proposals ignored: ${n}, review rows kept: ${kept}, pro dismissed: ${nPro}`);
}

// "Fix at N": promote a low-confidence proposal into the Apply batch (store only).
function gridAcceptProposals(files) {
  const want = Array.isArray(files) && files.length ? new Set(files) : null;
  let n = 0;
  for (const r of Object.values(gridsStore)) {
    if (!r || !r.proposal || !r.proposal.review) continue;
    if (!(r.proposal.bpm > 0) || r.proposal.anchorSec == null) continue;   // nothing usable to apply - stays a review row
    if (want && !want.has(r.path)) continue;
    r.proposal.review = false; r.proposal.acceptedAt = Date.now(); n++;
    pushLibStatus(r.path, {});
  }
  if (n) saveGrids();
  broadcast({ t: "gridscan", running: false, accepted: n, proposals: pendingWorkCount(), detail: pendingWorkDetail() });
  diag.event("info", "grid", `review proposals accepted: ${n}`);
}

// ---- prep-runner executors (docs/library-prep.md): THROW typed prepErrors; grids.json flips only after a verified write ----
const PREP_REASON_MSG = {
  "live-timeout": "Live did not respond",
  "warp-cancelled": "Warp cancelled in Live",
  "verify-failed": "Grid write failed - nothing was saved",
  "clip-missing": "Clip not found - press Rescan",
  "deck-playing": "Skipped - deck is playing",
  "being-edited": "Skipped - grid editor is open",
  "no-tempo": "No tempo found - warp it in Live",
  "no-asd": "Live wrote no analysis file - load the track once, then Analyze again",
  "cancelled": "Cancelled",
};

// Run-scoped (filePath, clip) cache: one ~1 s walk per batch, one re-walk on a stale miss; reenumerate() clears it.
let prepClipList = null;
async function prepResolveClip(file) {
  // FAST PATH: verify the row's remembered cell before the full walk (only when no run cache exists).
  if (!prepClipList) {
    const clip = await libraryCellClip(file);
    if (clip) return clip;
  }
  if (!prepClipList) prepClipList = await enumerateLibraryClips();
  let hit = prepClipList.find((e) => e.filePath === file);
  if (!hit) { prepClipList = await enumerateLibraryClips(); hit = prepClipList.find((e) => e.filePath === file); }
  return hit ? hit.clip : null;
}
// ONE file's source clip from its row's cell, only if it still holds THIS file and is not an app copy; else null.
async function libraryCellClip(file) {
  try {
    if (!library) return null;
    const row = (library.get().tracks || []).find((t) => t && t.file === file);
    if (!row || !Number.isInteger(row.srcTrackIdx) || row.srcTrackIdx < 0 || !Number.isInteger(row.srcSceneIdx) || row.srcSceneIdx < 0) return null;
    if (appCopies.has(`${row.srcTrackIdx}:${row.srcSceneIdx}`)) return null;
    const tracks = songTracks && songTracks.length ? songTracks : await ableton.song.get("tracks");
    const track = tracks[row.srcTrackIdx]; if (!track) return null;
    const slots = await track.get("clip_slots");
    const slot = slots && slots[row.srcSceneIdx]; if (!slot || !(await slot.get("has_clip"))) return null;
    const clip = await slot.get("clip"); if (!clip) return null;
    const fp = await clip.get("file_path").catch(() => null);
    return fp === file ? clip : null;                        // moved/reshuffled in Live -> miss -> the walk self-heals
  } catch { return null; }
}

// Sync a landed fix to sibling decks + the LIBRARY SOURCE. Called INLINE in the file's slot (a debounced walk would race the next file). No fp: cues already remapped.
async function prepSyncSiblings(srcDeck, filePath, targets, hooks) {
  for (let j = 0; j < deckCtx.length; j++) {
    if (j === srcDeck) continue;
    const c = deckCtx[j];
    if (c && c.clip && c.cuePath === filePath && decks[j] && !decks[j].empty && !decks[j].noAudio)
      await gridChainRun(c, "sync", () => gridMutateBody(j, (old) => planTargets(old, targets), { reason: "sync", storeIt: false, remapCues: false, propagate: false }));
  }
  const clip = await prepResolveClip(filePath);
  if (clip) await regridBareClip(clip, targets, { file: filePath, setPro: "always", hooks });
}

// APPLY executor: deck-bound files via the deck path, bare clips via regridBareClip; store flips only after verify.
async function prepApplyFix(entry, hooks) {
  const fp = entry.fp, r = gridsStore[fp];
  if (!r || !r.proposal || r.proposal.review || !(r.proposal.bpm > 0) || r.proposal.anchorSec == null)
    return { outcome: "skipped", reason: "no-proposal" };              // vanished mid-run (ignored / superseded)
  const targets = flatTargets(r.proposal);
  const deckIdx = deckCtx.findIndex((c) => c && c.cueFp === fp && c.clip);
  if (deckIdx >= 0 && live.playing[deckIdx]) return { outcome: "skipped", reason: "deck-playing" };   // never rewrite a PLAYING deck's grid (audible jump)
  if (deckIdx >= 0 && deckCtx[deckIdx].gridSession) return { outcome: "skipped", reason: "being-edited" };   // a batch must never rewrite under the user's hands
  if (deckIdx >= 0 && decks[deckIdx] && !decks[deckIdx].empty) {
    const res = await gridMutate(deckIdx, (old) => planTargets(old, targets), { reason: "proposal", setPro: "always", propagate: false });
    if (!res || !res.markers) throw prepError((res && res.reason) || "verify-failed", "grid write did not run");
    if (!res.applied) throw prepError("verify-failed", "landed grid does not match the plan");
    await prepSyncSiblings(deckIdx, entry.file, targets, hooks);       // inline, inside this file's slot (see above)
    return { outcome: "applied" };
  }
  const clip = await prepResolveClip(entry.file);
  if (!clip) return { outcome: "skipped", reason: "clip-missing" };
  await regridBareClip(clip, targets, { fp, file: entry.file, setPro: "always", hooks });   // throws on any failure -> nothing stored
  r.prev = [{ m: r.markers || [], bpm: r.bpm || null, at: Date.now(), reason: "proposal" }, ...(r.prev || [])].slice(0, 5);
  r.markers = targets.map((t) => [t.beat, t.sec]);
  r.bpm = r.proposal.bpm; r.anchorBeat = targets[0].beat; r.anchorSec = targets[0].sec;
  r.confirmedAt = Date.now(); r.source = "proposal"; r.detVer = DETECT_VER; delete r.proposal; saveGrids();
  pushLibStatus(entry.file, {});                                       // proposal -> confirmed: re-fold now that the store flipped
  if (hooks && hooks.onPhase) hooks.onPhase("cache");
  const warn = await recacheFileAnalysis(clip, entry.file);            // next load of the fixed grid stays instant
  return { outcome: "applied", ...(warn ? { warn } : {}) };
}

// WARPLOAD executor ("Warp + beatgrid" drop): warp + flat-grid the SOURCE, re-cache; the load copies it after. Weak detection warps and flags review.
// Flat-grid targets: the stored proposal, else detection. Throws prepError("no-tempo"). Returns { targets, fp, bpm, confident, detConf }.
async function detectFlatTargets(file) {
  const prior = gridEntryFor(file);
  const prop = prior && prior[1].proposal;
  if (prop && prop.bpm > 0 && prop.anchorSec != null)                  // Analyze already detected this file - reuse it
    return { targets: flatTargets({ bpm: prop.bpm, anchorSec: prop.anchorSec }), fp: prior[0], bpm: prop.bpm, confident: !prop.review, detConf: prop.conf ?? null };
  return detectAhead(file);                                             // a detection started at drag start (or by select-to-warm) is awaited, never repeated; else detect now
}
// runDetect against the BPM tag -> flat targets + the drop-warp confidence rule. Throws no-tempo.
async function detectFileFlat(file) {
  const rel = (a, b) => (a && b ? Math.abs(a - b) / b : 1);
  const family = (a, b) => a && b && [b, b * 2, b / 2, b * 1.5, b / 1.5].some((x) => rel(a, x) < 0.012);
  const keyInfo = await readKey(file).catch(() => null);
  const tagBpm = (keyInfo && keyInfo.bpmTag) || null;
  const det = await runDetect({ filePath: file, tagBpm }).catch((e) => { console.error(`[warp+grid] detect ${path.basename(file)}: ${e.message}`); return null; });
  const detOk = det && det.bpm > 0 && det.conf >= 0.35;
  const bpm = detOk ? det.bpm : (tagBpm || (det && det.bpm) || null);
  if (!(bpm > 0)) throw prepError("no-tempo", "no tempo found (detection failed and the file has no BPM tag) - warp it in Live instead");
  const anchorSec = det && det.anchorSec != null ? det.anchorSec : 0;
  const confident = detOk && det.conf >= 0.55 && det.anchorSec != null && (!tagBpm || family(det.bpm, tagBpm));
  const fp = (det && det.fp) || null, detConf = det ? det.conf : null;
  if (fp) noteFp(file, fp);
  return { targets: flatTargets({ bpm, anchorSec }), fp, bpm, confident, detConf, liveFrames: det && det.liveFrames || null, frames: det && det.frames || null, sr: det && det.sr || null };
}
// DETECTION AHEAD OF THE DROP (docs/library.md 5): drag start / select runs detection keyed by path; the drop awaits the same promise.
// Memory only, expires after AHEAD_TTL_MS. Touches nothing in Live.
const AHEAD_TTL_MS = 10 * 60 * 1000;
const detectAheadMap = new Map();                                       // file -> { p: Promise<result>, at, res? }
function detectAhead(file) {
  const cur = detectAheadMap.get(file);
  if (cur && (cur.res ? Date.now() - cur.at < AHEAD_TTL_MS : true)) return cur.p;
  const ent = { at: Date.now(), res: null, p: null };
  const t0 = Date.now();
  ent.p = detectFileFlat(file).then((res) => { ent.res = res; ent.at = Date.now(); console.log(`[warm] detect-ahead "${path.basename(file)}": ${res.bpm} BPM${res.confident ? "" : " (review)"} in ${Date.now() - t0} ms`); return res; }, (e) => { detectAheadMap.delete(file); console.log(`[warm] detect-ahead "${path.basename(file)}" failed: ${e && e.message}`); throw e; });
  detectAheadMap.set(file, ent);
  if (detectAheadMap.size > 64) { const k = detectAheadMap.keys().next().value; detectAheadMap.delete(k); }   // bounded: the oldest entry goes
  return ent.p;
}
// select-to-warm: pull the PCM into the affinity worker's LRU; `detect` also starts detection when no trusted grid exists.
async function warmFile(file, detect = false) {
  if (!file || typeof file !== "string" || !path.isAbsolute(file)) return { ok: false };
  const st = statSafe(file);
  if (!st || !st.isFile() || st.size === 0) return { ok: false };      // a cloud placeholder (zero bytes) or a missing file: never read it
  if (detect && !gridConfirmedTrusted(file)) { detectAhead(file).catch(() => {}); return { ok: true, detect: true }; }   // detection decodes on its own (the same LRU)
  runWarm({ filePath: file }).catch(() => {});
  return { ok: true, warm: true };
}
// Record a flat grid the app just wrote (verified) in grids.json. No fingerprint = nothing stored.
function storeFlatGrid({ fp, file, targets, bpm, confident, reason }) {
  if (!fp) return;
  const r = gridsStore[fp] || (gridsStore[fp] = {});
  r.path = file; r.name = path.basename(file).replace(/\.[^.]+$/, "");
  r.prev = [{ m: r.markers || [], bpm: r.bpm || null, at: Date.now(), reason }, ...(r.prev || [])].slice(0, 5);
  r.markers = targets.map((t) => [t.beat, t.sec]);
  r.bpm = Math.round(bpm * 1e4) / 1e4; r.anchorBeat = targets[0].beat; r.anchorSec = targets[0].sec;
  r.confirmedAt = Date.now(); r.source = reason; r.detVer = DETECT_VER; delete r.proposal; delete r.ignored;
  if (confident) delete r.review; else r.review = true;
  saveGrids();
  pushLibStatus(file, {});
}
async function prepWarpAndGrid(entry, hooks) {
  const file = entry.file;
  // DECK VEIL HONESTY: a drop-warp can wait 30-60 s in Live's auto-warp; each note re-arms the client's 9 s failsafe.
  const veil = Number.isInteger(entry.deckIdx) ? (note) => broadcast({ t: "deckLoading", index: entry.deckIdx, note }) : () => {};
  const h = hooks ? {
    onPhase: (p) => { if (p === "warp") veil("Warping in Live"); else if (p === "cache") veil("Writing the beatgrid"); if (hooks.onPhase) hooks.onPhase(p); },
    onWait: (sec) => { veil(`Warping in Live - ${sec} s`); if (hooks.onWait) hooks.onWait(sec); },
    isCancelled: hooks.isCancelled,
  } : hooks;
  veil("Finding the tempo");
  const clip = await prepResolveClip(file);
  if (!clip) throw prepError("clip-missing", "source clip not found - try Rescan");
  const { targets, fp, bpm, confident, detConf } = await detectFlatTargets(file);   // throws no-tempo
  await regridBareClip(clip, targets, { fp, file, setPro: "always", hooks: h });   // throws on any failure -> nothing stored
  storeFlatGrid({ fp, file, targets, bpm, confident, reason: "drop-warp" });
  if (h && h.onPhase) h.onPhase("cache");
  const warn = await recacheFileAnalysis(clip, file);                  // the imminent deck build hits the cache (fast reveal)
  const nm = path.basename(file).replace(/\.[^.]+$/, "");
  if (!Number.isInteger(entry.deckIdx)) broadcast({ t: "status", msg: `Warped "${nm}" at ${(+bpm).toFixed(Math.abs(bpm % 1) > 1e-9 ? 2 : 0)} BPM${confident ? "" : " - grid marked for review (check it in the grid editor)"}`, kind: "hint" });   // a deck's warp says so on that deck's lane
  diag.event("info", "grid", `drop-warp ${nm}: bpm=${bpm} conf=${detConf ?? "n/a"} confident=${confident}`);
  return { outcome: confident ? "warped" : "review", review: !confident, ...(warn ? { warn } : {}) };
}

// PRO executor: one paced warp_mode write on the source clip (+ non-playing deck copies), row re-folded live.
async function prepSetPro(entry, hooks) {
  const clip = await prepResolveClip(entry.file);
  if (!clip) return { outcome: "skipped", reason: "clip-missing" };
  if ((await clip.get("warping").catch(() => null)) === false) return { outcome: "skipped", reason: "unwarped" };   // unwarped rows go through the drop choice / Apply instead
  try { await clip.set("warp_mode", 6); }
  catch (e) { throw prepError("live-timeout", `warp_mode write failed: ${e.message}`); }
  for (let j = 0; j < deckCtx.length; j++) {
    const c = deckCtx[j];
    if (c && c.clip && c.cuePath === entry.file && !live.playing[j] && !c.modeMoved) { try { await c.clip.set("warp_mode", 6); c.modeBase = 6; c.modeCur = 6; modeBroadcast(j); } catch {} }   // a deck a cue mode has moved keeps its map; the others follow the source and re-base
  }
  pushLibStatus(entry.file, { warpMode: 6 });
  return { outcome: "pro" };
}

// "Warp + beatgrid" drop: a priority warpload job, awaited. deckIdx drives the veil note.
async function warpGridSource(file, deckIdx = null) {
  if (analyzeRunning && !analyzeAuto) throw new Error("Analyze is running - try again when it finishes");
  // Re-arm the veil with a waiting note every 3 s until the runner reaches this file (its failsafe is 9 s).
  let waitTimer = null;
  if (Number.isInteger(deckIdx) && (analyzeRunning || prepRunner.busy())) {
    const note = () => {
      if (prepRunner.currentFile() !== file)
        broadcast({ t: "deckLoading", index: deckIdx, note: analyzeRunning ? "Waiting for Analyze" : "Waiting for track prep" });
    };
    note(); waitTimer = setInterval(note, 3000);
  }
  try {
    if (!(await yieldAutoAnalyze())) throw new Error("Analyze is running - try again when it finishes");
    if (!prepRunner.busy()) prepClipList = null;                       // fresh resolution for a standalone drop; a running batch keeps its cache
    return await prepRunner.enqueue({ kind: "warpload", entries: [{ kind: "warp", file, deckIdx, name: path.basename(file).replace(/\.[^.]+$/, "") }] });
  } catch (e) {
    throw new Error(PREP_REASON_MSG[e && e.reason] ? `${PREP_REASON_MSG[e.reason]}${e.message && e.message !== e.reason ? ` (${e.message})` : ""}` : (e && e.message) || "warp failed");
  } finally {
    if (waitTimer) clearInterval(waitTimer);
  }
}

// Apply CONFIDENT proposals via the prep runner; with warpPro on, not-Pro tracks join as warp_mode writes.
async function gridApplyProposals(files, ws = null) {
  if (!ableton || !liveConnected) { refuseRun("Live is not connected", ws); return; }
  if (!live.gridWrite) { refuseRun("Fix cannot write beatgrids with this Live: its AbletonJS Remote Script predates beatgrid writing", ws); return; }
  if (analyzeRunning && analyzeAuto) broadcast({ t: "status", msg: "Finishing the background Analyze - the fix run starts in a moment", kind: "hint" });
  if (!(await yieldAutoAnalyze())) { refuseRun("Analyze is running - press Fix when it finishes", ws); return; }
  if (prepRunner.busy()) { refuseRun("Track prep is already running - press Fix when it finishes", ws); return; }
  const want = Array.isArray(files) && files.length ? new Set(files) : null;
  // warped-ness for ordering comes from the cached scan; the executor re-reads truth
  const rowByFile = new Map();
  if (library) for (const t of (library.get().tracks || [])) if (t && t.file) rowByFile.set(t.file, t);
  // THE ONE LIST: what the panel counted and the rows showed. No clip in the set -> the disk conversion writes it.
  const entries = pendingFixList()
    .filter((e) => writableFix(e) && (!want || want.has(e.file)))
    .map((e) => {
      const row = rowByFile.get(e.file);
      const name = (row && row.title) || e.name || (e.file ? path.basename(e.file).replace(/\.[^.]+$/, "") : e.fp);
      return e.home === "disk"
        ? { kind: "disk", fix: true, keep: false, fp: e.fp, file: e.file, name }
        : { kind: "fix", fp: e.fp, file: e.file, name, unwarped: !!(row && row.status && row.status.unwarped) };
    });
  {
    const inBatch = new Set(entries.map((e) => e.file));
    for (const t of rowByFile.values()) {   // the pro bucket reads the ROW's own kind - the pref gate and the reachability test live in computeWarpStatus
      if (t.status && t.status.pendingKind === "pro" && !inBatch.has(t.file) && (!want || want.has(t.file)))
        entries.push({ kind: "pro", file: t.file, name: t.title || path.basename(t.file).replace(/\.[^.]+$/, "") });
    }
  }
  prepClipList = null;                                                 // fresh clip resolution for a fresh batch
  prepRunner.enqueue({ kind: "apply", entries });                      // fire-and-forget: progress + the final ledger ride the gridscan broadcasts
}

// ---------- transport ----------
function deckStartBeat(i) { return decks[i] && decks[i].startBeat != null ? decks[i].startBeat : 0; }
// Tell the UI a deck STOPPED: "pause" freezes at `atBeat`, else parks at the start marker. Sent BEFORE the not-playing tick.
function broadcastStopped(i, mode, atBeat) {
  if (deckCtx[i] && deckCtx[i].glide) normalizeGlide(i, "stopped");   // a stop mid-glide -> commit the correction silently (parked = inaudible)
  if (decks[i]) decks[i].pausedBeat = (mode === "pause") ? atBeat : null;
  const msg = JSON.stringify({ t: "stopped", index: i, mode: mode || null, atBeat });
  for (const ws of wsClients) { try { ws.send(msg); } catch {} }
}

// PLAY / RESUME. Paused -> clip.scrub at the frozen beat (fallback fire()); stopped -> fire() from the start marker.
// A scrub that snaps to a looping clip's loop END never starts: wrap that one case to the loop start.
function resumeScrubBeat(i, beat) {
  const ctx = deckCtx[i]; if (!ctx) return beat;
  let lo, hi;
  if (ctx.djLoop && ctx.djLoop.beats > 0) { lo = ctx.djLoop.inBeat; hi = lo + ctx.djLoop.beats; }                 // active DJ loop
  else if (ctx.origClip && ctx.origClip.looping && ctx.origClip.loopEnd > ctx.origClip.loopStart) {               // clip's own saved loop
    lo = ctx.origClip.loopStart; hi = ctx.origClip.loopEnd;
  } else return beat;                                                                                             // not looping -> scrub lands fine anywhere
  const sig = (decks[i] && decks[i].sigNum) || live.sig || 4, grid = quantGridBeats(sig);
  if (!(grid > 0)) return beat;                                                                                   // quant Off -> scrub is exact, no snap-to-end
  if (Math.round(beat / grid) * grid >= hi - 1e-6) return lo;                                                     // snaps to (or past) the loop end -> wrap to the loop start
  return beat;
}

async function playDeck(i, fromCuePress) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip) return;
  ctx.cueParkOnLand = null;                                  // an explicit Play (or a fresh preview) overrides a pending early-release park
  if (!fromCuePress && ctx.cueHold) {                        // Play during a hot-cue preview = the CUP latch; fromCuePress = the preview's own commit
    ctx.cueHold = holdLatch(ctx.cueHold);
    if (ctx.cuePendingFire) ctx.cuePendingFire.latched = true;   // latch during the commit wait: the scheduled fire must survive the pads releasing
    cueHoldSync(i);                                          // the clients drop the preview dressing: this deck is playing for real now
    cueLatchHint(i);
    return;
  }
  if (ctx.pendingRestore) { try { await ctx.pendingRestore; } catch {} }   // a marker restore may be in flight: never fire from a half-restored marker
  ctx.lastSelfFireAt = Date.now();                             // app-initiated: the fired_slot_index observer skips it
  try {
    if (ctx.pausedBeat != null) {                              // RESUME from where Pause froze it
      let beat = ctx.pausedBeat; ctx.pausedBeat = null; if (decks[i]) decks[i].pausedBeat = null;
      // A real LOOP (fire from loop start, grid-locked) = Loop ON and <= 32 bars; longer clips keep the position-preserving path.
      const sig = (decks[i] && decks[i].sigNum) || live.sig || 4;
      if (isLoopClip(i)) {                                                     // the SHARED definition (above armMarker) - the two must agree or we stage a marker this branch ignores
        if (fromCuePress && !ctx.cueHold && !ctx.cueCommitKeep) { cuePressAborted(i, ctx); return; }   // pad released while we prepared: no fire was issued, finish the park (cueCommitKeep = a latched commit)
        claimRelaunch(ctx);
        ctx.fireAt = Date.now();
        await ctx.clip.fire();
        if (!fromCuePress) armDeck(i, "launch", deckStartBeat(i));   // a preview commit's fill was broadcast at press time: re-arming restarts it as a sliver
      } else {
        // ONE-SHOT: marker PRE-STAGED (armMarker) -> a BARE fire() lands on the beat. Await any in-flight stage first.
        if (ctx.pendingArm) { try { await ctx.pendingArm; } catch {} }
        if (fromCuePress && !ctx.cueHold && !ctx.cueCommitKeep) { cuePressAborted(i, ctx); return; }   // released during the stage wait -> don't fire a preview nobody is holding; finish the park here
        claimRelaunch(ctx);
        if (ctx.armedBeat != null && Math.abs(ctx.armedBeat - beat) < 0.05) {
          ctx.fireAt = Date.now();
          await ctx.clip.fire();
        } else {
          // not pre-staged -> launchAt (~79 ms), else scrub.
          const ok = await launchAt(i, beat);                  // start_marker + fire (loop_start on unwarped); false -> scrub resume below
          if (!ok) {                                           // active djLoop on a one-shot / marker write didn't stick -> proven scrub resume
            if (ctx.warping === false) { try { await ctx.clip.fire(); } catch {} }   // unwarped: scrub is a no-op - fire from wherever the marker sits (degraded but audible)
            else {
              beat = resumeScrubBeat(i, beat);                 // scrub snaps to the launch quant; if that snap hits the loop END (unplayable) wrap to the loop START
              claimScrub(ctx);                                // claimRelaunch's window is boundary-capped, wrong for a scrub (~200 ms out): a cue return inside it is undone
              try { await ctx.clip.scrub(beat); await ctx.clip.stopScrub(); } catch { try { await ctx.clip.fire(); } catch {} }
            }
          }
        }
        if (!fromCuePress) armDeck(i, "launch", beat);         // RESUME -> the fill rises at the resume beat (a preview commit keeps its press-time fill)
      }
    } else {
      if (ctx.tempCueBeat == null) ctx.tempCueBeat = deckStartBeat(i);   // nothing ever cued this deck -> auto-cue at the start marker. Never overwrite a user's cue.
      claimRelaunch(ctx);
      ctx.fireAt = Date.now();
      await ctx.clip.fire();                                   // launch from the start marker
      if (!fromCuePress) armDeck(i, "launch", deckStartBeat(i));   // LAUNCH -> the fill rises, frozen at the start marker
    }
  } catch (e) { console.error(`play deck ${i}:`, e.message); }
}
// PAUSE and STOP both clip.stop() (Live defers it to the quant boundary); ctx.stopMode decides the park: "pause" freezes, "stop" returns to the start marker.
function deckClipStop(ctx) {
  if (ctx.launchJob || ctx.launchQueuedUntil > Date.now()) return (async () => {   // THE LAUNCH: a job not staged yet is dropped; one Live took is a queued trigger, which a clip stop lets fire
    const lj = ctx.launchJob, c = ctx.clip;
    if (lj && await launchCancel(ctx)) return c.stop();
    if (lj) await Promise.race([lj.done, sleepMs(250)]);                  // staged: its answer comes after its fire (stage to fire up to 80 ms at buffer 2048); the track stop then drops the trigger
    return ctx.track.sendCommand("stop_all_clips");
  })();
  return ctx.clip.stop();
}
async function pauseDeck(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip || !live.playing[i]) return;   // pause only applies to a playing deck
  if (ctx.cueHold && !ctx.cueHold.latched) {                 // the TOGGLE reads a previewing deck as playing: latch instead (a second press pauses)
    ctx.cueHold = holdLatch(ctx.cueHold);
    if (ctx.cuePendingFire) ctx.cuePendingFire.latched = true;
    cueHoldSync(i);
    return;
  }
  if (ctx.stopMode === "cue" && !ctx.stopStale) { noAction(i); return; }   // a return-to-cue stop is landing: "pause" would park at the boundary instead. stopStale = the watchdog gave up, the press wins
  ctx.stopMode = "pause"; ctx.lastSelfFireAt = Date.now();
  armStopWatch(i, "pause");
  try { await deckClipStop(ctx); armDeck(i, "stop", null, "pause"); } catch (e) { console.error(`pause deck ${i}:`, e.message); }   // red fill rises over the still-playing wave until the boundary
}
async function stopDeck(i) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.clip) return;
  ctx.cueHold = null; ctx.cueFirePending = false; ctx.cueParkOnLand = null; ctx.cueStopPre = 0; cueCancelPending(i); cueHoldSync(i);   // an explicit Stop overrides a pad preview - the release then means nothing, and a pending commit must never fire
  ctx.stopMode = "stop"; ctx.stopStale = false; ctx.cueRelaunchAt = 0; ctx.pausedBeat = null; if (decks[i]) decks[i].pausedBeat = null;
  if (live.playing[i]) { ctx.lastSelfFireAt = Date.now(); armStopWatch(i, "stop"); try { await deckClipStop(ctx); armDeck(i, "stop", null, "stop"); } catch (e) { console.error(`stop deck ${i}:`, e.message); } }
  else { ctx.stopMode = null;                                 // nothing in flight on a parked deck, and only playing->stopped clears stopMode: leaving "stop" here kills CUE for the session
    if (ctx.pendingArm) { try { await ctx.pendingArm; } catch {} } ctx.armedBeat = null; if (ctx.markerMoved) { markMoved(ctx, false); await restoreClip(ctx.clip, ctx.origClip); } if (ctx.pausedBeat == null) modeEvalAt(i, deckStartBeat(i)); broadcastStopped(i, "stop", deckStartBeat(i)); }   // already stopped: await any pre-stage, drop the arm, return a moved cue HOME, park at the start marker
}
// UNLOAD: stop if playing (quantized), drop the loaded slot + cue, set ctx.unloaded so pickClip keeps the lane empty until an explicit load.
async function unloadDeck(i) {
  const ctx = deckCtx[i]; if (!ctx) return;
  try {
    // Mark the eject BEFORE the awaited stop, or a playing_slot_index event during it re-binds the outgoing clip.
    ctx.unloaded = true;
    ctx.unloadedFromSlot = live.playing[i] ? ctx.playingSlotIdx : -1;
    ctx.loadedSlotIdx = -1; ctx.pausedBeat = null; ctx.armedBeat = null; ctx.cueRelaunchAt = 0;
    ctx.cueHold = null; ctx.cueReturnBeat = null; ctx.tempCueBeat = null; ctx.cueFirePending = false; ctx.cueParkOnLand = null; cueCancelPending(i); cueHoldSync(i);
    if (decks[i]) decks[i].pausedBeat = null;
    if (live.playing[i] && ctx.clip) {
      ctx.stopMode = "stop"; ctx.lastSelfFireAt = Date.now(); armStopWatch(i, "stop");   // an eject during a queued relaunch has its stop dropped by Live; a stale stopMode would refuse CUE on the next track
      ejectDefer(i, ctx);                                     // ...and the clip sounds on to the boundary: what it owes goes home when the stop LANDS, never under the head
      try { await deckClipStop(ctx); } catch {}
    }
    await bindDeck(i);                                        // pickClip now returns empty -> the lane rebuilds greyed
    broadcastTick();
    scheduleSweep();                                          // eject = the copy is spent -> sweep; if still playing, recomputePlaying reschedules the sweep when it stops
  } catch (e) { console.error(`unload deck ${i}:`, e.message); }
}
// has_clip for every slot of a deck track in ONE parallel batch.
async function slotsOccupancy(ctx) {
  const slots = ctx.slots || [];
  const has = await Promise.all(slots.map((s) => (s ? s.get("has_clip").catch(() => false) : false)));
  return has;
}
// Nearest occupied slot in `dir` from the shown clip, or -1 (no wrap). Pure.
function nearestClipSlot(ctx, occ, dir) {
  const n = occ.length;
  const from = ctx.boundSlotIdx >= 0 ? ctx.boundSlotIdx
             : (ctx.loadedSlotIdx >= 0 ? ctx.loadedSlotIdx : (dir > 0 ? -1 : n));
  for (let idx = from + dir; idx >= 0 && idx < n; idx += dir) if (occ[idx]) return idx;
  return -1;
}
// The next/prev clip to load, in `dir`. Shared by navDeck (what to fire/load) and bindDeck (whether to dim prev/next).
async function navTargetSlot(ctx, dir) {
  if (!ctx.slots) return -1;
  return nearestClipSlot(ctx, await slotsOccupancy(ctx), dir);
}
// NEXT / PREV: playing -> FIRE the adjacent clip (the listener rebinds); stopped -> load it parked. Decided from the real playing state.
async function navDeck(i, dir) {
  const ctx = deckCtx[i]; if (!ctx || !ctx.slots) return;
  try {
    const idx = await navTargetSlot(ctx, dir);
    if (idx < 0) return;
    ctx.unloaded = false;                                    // prev/next is an explicit load -> a previously unloaded deck takes a clip again
    if (live.playing[i]) {
      ctx.lastSelfFireAt = Date.now();
      await ctx.slots[idx].fire();                            // playing -> launch the next/prev track
      armDeck(i, "swap", null);                               // yellow countdown over the outgoing clip; the loading veil takes over at the boundary
    } else {
      ctx.loadedSlotIdx = idx; ctx.pausedBeat = null;         // stopped -> load it onto the deck, parked (no launch)
      await bindDeck(i);
      broadcastTick();
    }
  } catch (e) { console.error(`nav deck ${i}:`, e.message); }
}

// LIBRARY LOAD: DUPLICATE the clip into the deck's track (the only LOM way), ping-ponging 2 load slots. SERIALIZED per deck.
async function loadClipToDeck(args) {
  const ctx = deckCtx[args.deckIdx];
  if (!ctx || !ctx.track || !ctx.slots) throw new Error(`deck ${args.deckIdx + 1} is not available`);
  if (ctx.stems) throw new Error(`deck ${args.deckIdx + 1} plays stems - a single track does not load onto a stem deck`);
  if (rigChanging) throw new Error(RIG_CHANGING_MSG);
  const prev = ctx.loadGate || Promise.resolve();
  let release; ctx.loadGate = new Promise((r) => (release = r));
  ctx.loading = (ctx.loading || 0) + 1;                        // assignDeckTrack refuses to re-point a deck mid-load
  try { await prev.catch(() => {}); return await loadClipToDeckInner(ctx, args); }
  catch (e) {
    // A load that signalled deckLoading and then threw: clear the veil now (else the 9 s client failsafe).
    broadcast({ t: "deckLoading", index: args.deckIdx, done: true });
    throw e;
  }
  finally { ctx.loading--; release(); }
}
async function loadClipToDeckInner(ctx, { deckIdx, srcTrackIdx, srcSceneIdx, file = null, fire = true, freshCopy = false, noGrid = false }) {
  const __t0 = Date.now();                                   // load timing (diagnose slow / didn't-fire loads)
  // Windows: a disk drop can arrive with forward slashes; Live keys backslash paths, so normalise once here.
  if (file && srcTrackIdx < 0 && process.platform === "win32") file = path.normalize(file);
  const prevBoundSlot = ctx.boundSlotIdx;                    // the slot we are moving OFF (the claim's "stale re-report" slot)
  let healed = 0;                                            // 1 = the bind had to be forced, 2 = even the retry missed (both land in the [load] line)
  // LOAD GUARD: the prep runner is mid-rewrite on this file (server-side so MIDI/keyboard loads are covered).
  if (file && prepRunner.currentFile() === file) throw new Error("This track is being prepared - one moment");
  ctx.unloaded = false;                                      // a library drop is an explicit load -> clear any prior unload
  // Deck tracks are audio by construction: cache the probe on ctx (rebuilt on every rescan).
  if (ctx.isMidiTrack === undefined) ctx.isMidiTrack = await ctx.track.get("has_midi_input").catch(() => false);
  if (ctx.isMidiTrack) throw new Error(`deck ${deckIdx + 1} is a MIDI track`);
  // Auto-start only a ROLLING deck; captured before bindDeck rebinds.
  const wasPlaying = !!(live.playing && live.playing[deckIdx]);
  // An UNWARPED row must land as an UNWARPED copy: both paths verify the candidate's live warp state, else a fresh duplicate.
  const rowStatus = (file && library && ((library.get().tracks || []).find((r) => r.file === file) || {}).status) || null;
  const wantUnwarped = !!(file && !freshCopy && rowStatus && rowStatus.unwarped);
  // The mirror: an "as is" copy on the deck is replaced when the row's grid is CONFIRMED (docs/history/library.md 9).
  const warpsIt = !!(file && !noGrid && !wantUnwarped && rowStatus && rowStatus.grid === "ok");
  const wantWarped = warpsIt && ctx.warping === false;
  // The reuse scan asks the copy record (`asis`), not ctx.warping (the bound clip is another file there).
  const reuseIsAsIs = (slotIdx) => warpsIt && !!(appCopies.get(`${ctx.trackIdx}:${slotIdx}`) || {}).asis;
  // FAST PATH: the deck already has this track. Do NOTHING (re-firing a Toggle-launch clip STOPS it). freshCopy must not take it.
  if (file && !freshCopy && ctx.clip && (await ctx.clip.get("file_path").catch(() => null)) === file) {
    if (!wantWarped && !(wantUnwarped && (await ctx.clip.get("warping").catch(() => null)) !== false)) {
      // AUTO GAIN on the fast path too, fire-and-forget; the gainWant stamp is unconditional.
      const copy = boundIsCopy(ctx);                                    // the DJ's own clip bound in place: no gain, no loop clear (nothing is ever written on their clip)
      ctx.gainWant = copy ? file : null;
      if (copy && appPrefs.autoGain && ctx.gainDb == null) levelBoundDeck(deckIdx, ctx.clip, file, ctx);
      // A re-drop clears a full-track loop picked up since the build (read fresh; a short brace fails the 32-bar bound and stays).
      (async () => {
        const c2 = ctx.clip, d2 = decks[deckIdx];
        if (!copy || !c2 || !d2 || d2.empty) return;
        const [l, ls, le] = await Promise.all([
          c2.get("looping").catch(() => null), c2.get("loop_start").catch(() => null), c2.get("loop_end").catch(() => null),
        ]);
        if (l !== true || !(Number.isFinite(ls) && Number.isFinite(le) && le > ls)) return;
        if (maybeAutoUnloop(deckIdx, { braceBeats: le - ls })) broadcastLoop(deckIdx);
      })().catch(() => {});
      console.log(`[load] deck ${deckIdx + 1} "${String(file).split("/").pop()}" already loaded -> no-op (${Date.now() - __t0}ms)`);
      return { ok: true, deckIdx, target: ctx.boundSlotIdx, reused: true, alreadyBound: true, noop: true };
    }
    console.log(`[load] deck ${deckIdx + 1} "${String(file).split("/").pop()}" bound copy is ${wantWarped ? "UNWARPED but this load warps it" : "WARPED but the source is unwarped"} -> fresh copy`);
  }
  // EARLY LOADING SIGNAL, parked/stopped decks only: starts the client's veil clock at the drop (shown only past VEIL_DELAY_MS).
  // NEVER on a firing swap: the countdown owns that lane and a loadChip would suppress it.
  if (!(fire && wasPlaying)) broadcast({ t: "deckLoading", index: deckIdx });
  const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));  // cached list (refreshed on every (re)scan)
  // Resolve the SOURCE clip: the row's cell if it still holds `file`, else find the file anywhere in the set. Runs beside the reuse scan.
  const srcSlotP = (async () => {
    let s = null;
    // NEVER A DECK COPY AS THE SOURCE (docs/library.md 4): it carries its deck's marker, loop and key shift.
    const srcTrack = appCopies.has(`${srcTrackIdx}:${srcSceneIdx}`) ? null : tracks[srcTrackIdx];
    if (srcTrack) {
      const cand = (await srcTrack.get("clip_slots"))[srcSceneIdx];
      if (cand && (await cand.get("has_clip").catch(() => false))) {
        const clip = await cand.get("clip").catch(() => null);
        const fp = clip ? await clip.get("file_path").catch(() => null) : null;
        if (!file || !fp || fp === file) s = cand;           // row still valid (or we have no file to check against)
      }
    }
    // Row stale -> locate the file in the set (~1 s walk). A file the current scan does not list is a DISK drop: skip the walk.
    const lib = library && library.get();
    const rows = lib && Array.isArray(lib.tracks) && (lib.scannedAt || lib.tracks.length) ? lib.tracks : null;
    // A "disk" row is not in the set: only a set-held row (and not a deck-copy cell) earns the walk.
    const knownInSet = !rows || rows.some((r) => r.file === file && r.source !== "disk" && !appCopies.has(`${r.srcTrackIdx}:${r.srcSceneIdx}`));
    if (!s && file && knownInSet) s = await findClipInSet(file);
    return s;
  })();
  // REUSE, DON'T RE-COPY: this file on the deck already -> play that clip. freshCopy always duplicates the just-fixed source.
  const [srcSlot, targetR] = await Promise.all([srcSlotP, file && !freshCopy ? findClipSlotByFile(ctx, file) : -1]);
  const __tRes = Date.now();                                 // phase stamp: source/reuse RESOLVE done (bridge reads)
  if (!srcSlot && !file) throw new Error("source clip no longer exists — please rescan");   // a file path with no clip in the set takes the DISK branch below
  let target = targetR;
  if (target >= 0 && reuseIsAsIs(target)) {                    // an "as is" copy of this file: this load warps it, so it needs a fresh one
    console.log(`[load] deck ${deckIdx + 1} slot ${target} copy is UNWARPED but this load warps it -> fresh copy`);
    target = -1;
  }
  if (target >= 0 && wantUnwarped) {                          // reuse candidate must still BE unwarped (see wantUnwarped above)
    const cand = await ctx.slots[target].get("clip").catch(() => null);
    if (cand && (await cand.get("warping").catch(() => null)) !== false) {
      console.log(`[load] deck ${deckIdx + 1} slot ${target} copy is WARPED but the source is unwarped -> fresh copy`);
      target = -1;
    }
  }
  const reused = target >= 0;
  let disk = null;                                          // the DISK branch's timing/class, for the [load] line
  if (!reused && srcSlot) {                                 // genuinely new for this deck -> the ONLY place a set clip is copied
    target = await pickLoadSlot(ctx);                       // a slot GUARANTEED not the playing/visible clip (never overwrite live audio)
    await undoStep(() => srcSlot.duplicateClipTo(ctx.slots[target]));   // audio->audio copy (keeps warp/analysis)
    const copyFile = file || await ctx.slots[target].get("clip").then((c) => c && c.get("file_path")).catch(() => null);
    if (copyFile) appCopies.set(`${ctx.trackIdx}:${target}`, { file: copyFile, origin: "dup", at: Date.now() });   // remember OUR duplicate so the sweep reclaims it, and ONLY it. Keyed by LIVE TRACK index
  } else if (!reused) {
    // DROP ANY FILE (docs/library.md 4): not in the set -> create from disk, then the app's grid. Veil notes only on a non-firing load.
    disk = await diskLoadCreate(ctx, deckIdx, file, { noGrid, targetPlaying: fire && wasPlaying, veil: !(fire && wasPlaying) ? (note) => broadcast({ t: "deckLoading", index: deckIdx, note }) : null });
    target = disk.target;
  }
  const __tCopy = Date.now();                                // phase stamp: slot pick + duplicateClipTo done (~0 on reuse)
  ctx.loadedSlotIdx = target; ctx.pausedBeat = null; ctx.gainDb = null; ctx.gainFile = null; ctx.gainWant = file || null;
  // CLAIM the deck for this slot, only when this load does not fire.
  if (!(fire && wasPlaying)) { ctx.loadClaimSlot = target; ctx.loadClaimPrev = prevBoundSlot !== target ? prevBoundSlot : -1; ctx.loadClaimAt = Date.now(); }
  // AUTO GAIN off the critical path: a KNOWN file's gain write rides beside the fire (zero added latency); an unknown one is measured after the build.
  const loudP = file && appPrefs.autoGain ? freshLoud(file).catch(() => null) : null;
  const loadedClip = await ctx.slots[target].get("clip").catch(() => null);
  const gainP = loadedClip && file ? applyDeckGain(deckIdx, loadedClip, file, ctx, loudP) : null;
  // AUDIO FIRST: launch before the waveform decode. Read a property first: firing the instant duplicateClipTo resolves raced Live's clip creation.
  if (fire && wasPlaying) {
    ctx.lastSelfFireAt = Date.now();                         // dedup the fired_slot_index observer (this is an app-initiated launch)
    const newClip = loadedClip || await ctx.slots[target].get("clip").catch(() => null);
    if (newClip) {
      try { await newClip.get("length"); } catch {}          // barrier: force Live to finish materializing the duplicate
      try { await newClip.fire(); } catch (e) { console.error(`[load] deck ${deckIdx + 1} fire(clip):`, e.message); }
    } else {
      try { await ctx.slots[target].fire(); } catch (e) { console.error(`[load] deck ${deckIdx + 1} fire(slot):`, e.message); }
    }
    armDeck(deckIdx, "swap", null);                           // yellow countdown over the outgoing clip; the loading veil takes over at the boundary
  }
  // PLAYING deck: the playing_slot_index listener binds at the boundary. Binding here too races it (the new track then never appears).
  // Bind directly ONLY when we did not fire. Never wrap bindDeck in a per-deck lock (one slow build freezes the deck for good).
  if (!(fire && wasPlaying)) {                              // stopped/paused -> build + show the waveform parked now (gain settled first)
    if (gainP) await gainP.catch(() => {}); await bindDeck(deckIdx);
    // VERIFY-ELSE-SELF-HEAL: an explicit load must always take. Not on the slot we filled (stale playing_slot_index, unmaterialized duplicate) -> re-claim and bind once more.
    if (ctx.boundSlotIdx !== target) {
      healed = 1;
      console.log(`[load] deck ${deckIdx + 1} bind landed on slot ${ctx.boundSlotIdx}, not ${target} (playingSlot=${ctx.playingSlotIdx}) -> re-binding`);
      ctx.loadedSlotIdx = target; ctx.loadClaimSlot = target; ctx.loadClaimPrev = ctx.boundSlotIdx; ctx.loadClaimAt = Date.now();
      await bindDeck(deckIdx);
      if (ctx.boundSlotIdx !== target) healed = 2;
    }
  }
  broadcastTick();
  scheduleSweep();                                          // reclaim the clip this load just replaced (once it's no longer in use), keeping the project single-copy
  // Per-phase breakdown on the one [load] line: resolve, copy, then fire or bind.
  const __phase = `${Date.now() - __t0}ms: resolve=${__tRes - __t0} copy=${__tCopy - __tRes} ${fire && wasPlaying ? "fire" : "bind"}=${Date.now() - __tCopy}`;
  console.log(`[load] deck ${deckIdx + 1} "${file ? String(file).split("/").pop() : "?"}" wasPlaying=${wasPlaying} reused=${reused} willFire=${fire && wasPlaying} bound=${ctx.boundSlotIdx}/${target}${healed ? ` heal=${healed === 2 ? "MISS" : "1"}` : ""} (${__phase})${disk ? ` disk: live=${disk.liveHalf} route=${disk.route}${disk.route === "browser" ? ` walk=${disk.walkMs}ms` : ""} create=${disk.tCreate}ms grid=${disk.tGrid}ms ${disk.gridPath}` : ""}`);
  return { ok: true, deckIdx, target, fired: fire && wasPlaying, reused, ...(disk ? { disk: { liveHalf: disk.liveHalf, gridPath: disk.gridPath, warpedBpm: disk.warpedBpm, unsure: disk.unsure, firstWarp: disk.firstWarp, createMs: disk.tCreate, gridMs: disk.tGrid, warpMs: disk.warpMs, route: disk.route, walkMs: disk.walkMs } } : {}) };
}

// Clip colour written in the LIVE SET, on EVERY clip of this file. Live snaps the RGB to its palette; the snapped value is read back.
async function setClipColor({ file = null, color }) {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(String(color || ""));
  if (!m) throw new Error("bad colour");
  if (!file) throw new Error("no file for this track");
  const intColor = parseInt(m[1], 16);
  const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
  let applied = null, found = 0;
  await Promise.all(tracks.map(async (track) => {
    if (await track.get("is_foldable").catch(() => false)) return;          // group track -> no clips of its own
    const slots = await track.get("clip_slots").catch(() => []);
    await Promise.all(slots.map(async (slot) => {
      if (!(await slot.get("has_clip").catch(() => false))) return;
      const clip = await slot.get("clip").catch(() => null); if (!clip) return;
      if ((await clip.get("file_path").catch(() => null)) !== file) return;  // different track -> skip
      try { await clip.set("color", intColor); found++; if (applied == null) applied = await clip.get("color").catch(() => null); } catch {}
    }));
  }));
  if (!found) throw new Error("source clip no longer exists — please rescan");
  return { ok: true, color: applied != null ? colorToHex(applied) : "#" + m[1].toLowerCase() };
}

// LOAD SLOT for a duplicate. HARD INVARIANT: never the bound, playing (read fresh) or queued slot (duplicating over it stops the track).
// Two ping-pong slots are reused; then an empty slot, then a new scene.
async function pickLoadSlot(ctx) {
  // playing_slot_index + every has_clip in one parallel wave; a read error counts as occupied.
  const [playingNow, has] = await Promise.all([
    ctx.track.get("playing_slot_index").catch(() => ctx.playingSlotIdx),
    Promise.all((ctx.slots || []).map((s) => (s ? s.get("has_clip").catch(() => true) : true))),
  ]);
  const forbidden = new Set([ctx.boundSlotIdx, ctx.playingSlotIdx, ctx.loadedSlotIdx, playingNow].filter((i) => i != null && i >= 0));
  // ONLY an EMPTY slot: never overwrite a clip.
  for (let i = 0; i < ctx.slots.length; i++) {
    if (forbidden.has(i) || !ctx.slots[i]) continue;
    if (!has[i]) return i;
  }
  // none free -> append a scene (rare once the sweep is reclaiming slots)
  await undoStep(() => ableton.song.createScene(-1));
  ctx.slots = await ctx.track.get("clip_slots");
  return ctx.slots.length - 1;
}

// ============ STEM SONGS onto a stem deck, and THE POOL (docs/stems.md 4) ============
// Fastest route first: own row, the pool, set clips, else the direct load. Binds only when all N verified; else every clip made goes.
const STEM_GAIN_WANT = "stems:load";                                  // a stem load's AUTO GAIN claim until the bind knows the song's fingerprint
function songLabelOf(ctx, files) {
  const l = ctx && ctx.songLabel;
  return l && files && l.files.length === files.length && l.files.every((f, k) => (!f && !files[k]) || samePath(f, files[k])) ? l : null;   // null = a track the song has no stem for
}
function stemSpans() { return deckCtx.filter((c) => c && c.stems).map((c) => ({ tis: c.stems.map((s) => s.trackIdx), name: c.trackName })); }
// The measured key and the written grid of this song's load: the row shows both.
function songFacts(files) {
  const sfp = songFingerprint((files || []).map((f) => fpIndex[f] || null));
  const f = sfp ? loudIndex[sfp] : null;
  let bpm = null; for (const x of files || []) { bpm = gridBpmForPath(x); if (bpm) break; }
  return { key: f && f.key ? f.key : null, bpm: bpm || null };
}
// A stem deck's N slots read fresh (a scene was added); its SlotGroups are rebuilt on them.
async function stemReslot(ctx) {
  const fresh = await Promise.all(ctx.stems.map((s) => s.track.get("clip_slots")));
  ctx.stems.forEach((s, k) => { s.slots = fresh[k]; });
  const rows = Math.min(...fresh.map((x) => x.length)), slots = [];
  for (let r = 0; r < rows; r++) slots.push(makeSlotGroup(fresh.map((x) => x[r]), r, { clipOpts: stemGroupOpts, onGap: (row, miss) => (miss.length ? ctx.stemGaps.set(row, miss) : ctx.stemGaps.delete(row)) }));
  ctx.slots = slots;
}
// THE ROW a song lands in: empty on all N tracks, not the bound/playing row, and no set clip in it (a DJ's scene never fires app copies). Else a new scene.
async function stemTargetRow(ctx) {
  const st = ctx.stems;
  const playingNow = await ctx.track.get("playing_slot_index").catch(() => ctx.playingSlotIdx);
  const forbidden = new Set([ctx.boundSlotIdx, ctx.playingSlotIdx, ctx.loadedSlotIdx, playingNow].filter((r) => r != null && r >= 0));
  const occ = library && library.occupiedRows ? library.occupiedRows() : null;
  const rows = Math.min(...st.map((s) => s.slots.length));
  const empty = async (r) => !(await Promise.all(st.map((s) => s.slots[r].get("has_clip").catch(() => true)))).some(Boolean);
  for (let r = 0, tries = 0; r < rows && tries < 6; r++) { if (forbidden.has(r) || (occ && occ.has(r))) continue; tries++; if (await empty(r)) return r; }
  const has = await Promise.all(st.map((s) => Promise.all(s.slots.slice(0, rows).map((x) => x.get("has_clip").catch(() => true)))));
  for (let r = 0; r < rows; r++) if (!forbidden.has(r) && !(occ && occ.has(r)) && has.every((h) => !h[r])) return r;
  await undoStep(() => ableton.song.createScene(-1));
  await stemReslot(ctx);
  return Math.min(...ctx.stems.map((s) => s.slots.length)) - 1;
}
async function trackNamesNow() {
  const tracks = await ableton.song.get("tracks"); songTracks = tracks;
  return { tracks, names: (await Promise.all(tracks.map((t) => t.get("name").catch(() => "")))).map((x) => String(x || "")) };
}
let trackNamesAt = null;
// THE POOL'S TRACKS "DJ Waveforms Library 1..n" (Add to set for a song; "DJW stem pool n" before 2026-09-26), by NAME; `create` adds the missing ones deactivated. `cached` = names from the last rescan.
async function poolTracks(n, { create = false, cached = false } = {}) {
  let { tracks, names } = cached && trackNamesAt ? trackNamesAt : await trackNamesNow();
  const at = (k) => names.indexOf(POOL_TRACK_NAME(k));
  const missing = []; for (let k = 1; k <= n; k++) if (at(k) < 0) missing.push(k);
  if (missing.length) {
    if (!create) return null;
    for (const k of missing) {
      const t = await undoStep(async () => {
        const nt = await ableton.song.createAudioTrack(-1);
        try { await nt.set("name", POOL_TRACK_NAME(k)); } catch (e) { nt.nameErr = e; return nt; }
        await nt.set("mute", true).catch(() => {});
        await nt.set("arm", false).catch(() => {});                    // Live arms an inserted track
        return nt;
      });
      try { if (t.nameErr) throw t.nameErr; }
      catch (e) {                                                     // an unnamed track is nobody's: it goes at once, found by its id in a fresh list
        const fresh = await ableton.song.get("tracks").catch(() => []), at = fresh.findIndex((x) => x.raw && t.raw && x.raw.id === t.raw.id);
        if (at >= 0) await undoStep(() => ableton.song.deleteTrack(at)).catch(() => {});
        await rescanTracks();
        throw prepError("clip-missing", `the pool track could not be named (${e.message})`);
      }
      console.log(`[stems] pool track "${POOL_TRACK_NAME(k)}" added at the end of the set`);
    }
    await sleepMs(300);                                               // Live reports each new track on its own: their rescans queue first, this one waits them out
    await rescanTracks();
    for (let n = 0; n < 3; n++) {                                     // the names are read after the rescan settled (read before it, a fresh name was missed)
      ({ tracks, names } = await trackNamesNow());
      if (!missing.some((k) => at(k) < 0)) break;
      await sleepMs(200);
    }
    if (missing.some((k) => at(k) < 0)) throw prepError("clip-missing", "the pool tracks did not appear in the set");
  }
  return Array.from({ length: n }, (_, j) => { const idx = at(j + 1); return { k: j + 1, idx, track: tracks[idx] }; });
}
async function poolFreeRow(pool) {
  let per = await Promise.all(pool.map((p) => p.track.get("clip_slots")));
  const occ = library && library.occupiedRows ? library.occupiedRows() : null;
  const rows = Math.min(...per.map((s) => s.length));
  const has = await Promise.all(per.map((sl) => Promise.all(sl.slice(0, rows).map((s) => s.get("has_clip").catch(() => true)))));
  let row = -1;
  for (let r = 0; r < rows && row < 0; r++) if (has.every((h) => !h[r]) && !(occ && occ.has(r))) row = r;
  if (row < 0) { await undoStep(() => ableton.song.createScene(-1)); per = await Promise.all(pool.map((p) => p.track.get("clip_slots"))); row = Math.min(...per.map((s) => s.length)) - 1; }
  return { row, slots: per.map((s) => s[row]), trackIdxs: pool.map((p) => p.idx) };
}
// A prepared song's pool slots, verified in order (else a direct load). poolKnown = what this server prepared, before the next scan.
const poolKnown = new Map();
async function poolSourceSlots(song) {
  const at = song.pool || poolKnown.get(song.id);
  if (!at) return null;
  const pool = await poolTracks(song.n, { cached: true });
  if (!pool) return null;
  const slots = await Promise.all(pool.map((p) => p.track.get("clip_slots").then((s) => s[at.row] || null).catch(() => null)));
  if (slots.some((s) => !s)) return null;
  const files = await Promise.all(slots.map((s) => s.get("clip").then((c) => (c ? c.get("file_path") : null)).catch(() => null)));
  if (files.every((f, k) => samePath(f, song.files[k]))) return slots;
  poolKnown.delete(song.id);
  return null;
}
async function setSourceSlots(song) {
  const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
  const slots = await Promise.all(song.cells.map((c) => (tracks[c.ti] ? tracks[c.ti].get("clip_slots").then((s) => s[c.si] || null) : null)));
  const files = slots.some((s) => !s) ? [] : await Promise.all(slots.map((s) => s.get("clip").then((c) => (c ? c.get("file_path") : null)).catch(() => null)));
  if (files.length && files.every((f, k) => samePath(f, song.files[k]))) return slots;
  // Tracks inserted since the scan (a stem deck just made) shift the cells; the scene row stays, so find each file along it.
  const si = song.cells[0].si, fresh = await ableton.song.get("tracks"); songTracks = fresh;
  const row = await Promise.all(fresh.map((t, ti) => (appCopies.has(`${ti}:${si}`) ? null : t.get("clip_slots").then(async (s) => {
    const slot = s[si]; if (!slot) return null;
    const c = await slot.get("clip").catch(() => null), f = c ? await c.get("file_path").catch(() => null) : null;
    return f ? { slot, f } : null;
  }).catch(() => null))));
  const found = song.files.map((file) => { const k = row.findIndex((x) => x && samePath(x.f, file)); if (k < 0) return null; const s = row[k].slot; row[k] = null; return s; });
  return found.every(Boolean) ? found : null;
}
// Undo a partial load: every clip THIS load made goes (by id, never a cell alone), with its copy record.
async function stemUndo(made) {
  for (const m of made.slice().reverse()) {
    let gone = true;
    try { const c = await m.slot.get("clip").catch(() => null); if (c && c.raw && c.raw.id === m.id) await undoStep(() => m.slot.deleteClip()); }
    catch (e) { gone = false; console.error("[stems] undo:", e.message); }   // a delete Live refused (blocked mid-warp): the record stays, the sweep takes the clip later
    if (m.key && gone) appCopies.delete(m.key);
  }
  saveDiskCopies();
}
// THE SHOW LOAD: N duplicate_clip_to in one burst, then one read per copy (materialized + file check).
async function stemCopyTo(ctx, src, row, song, origin) {
  const dst = ctx.stems.map((s) => s.slots[row]);                     // src[k] = the source of deck track k, null = no stem for it (the fill copies one there)
  const t0 = performance.now();
  const [dup, srcIds] = await Promise.all([
    undoStep(() => Promise.allSettled(src.map((s, k) => (s ? s.duplicateClipTo(dst[k]) : null)))),   // a copy that failed must not strand the ones that landed: every copy is read, recorded and undone below
    origin === "dup" ? Promise.all(src.map((s) => (s ? s.get("clip").then((c) => (c && c.raw ? c.raw.id : null)).catch(() => null) : null))) : null,   // read beside the burst: which deck holds each source
  ]);
  const homes = srcIds ? srcIds.map(setClipHome) : null;
  const clips = await Promise.all(dst.map((s, k) => (src[k] ? s.get("clip").catch(() => null) : null)));
  const files = await Promise.all(clips.map((c) => (c ? c.get("file_path").catch(() => null) : null)));
  const made = [];
  ctx.stems.forEach((s, k) => { if (!clips[k]) return; const key = `${s.trackIdx}:${row}`; appCopies.set(key, { file: files[k] || song.files[k], origin, stem: true, at: Date.now(), clipId: clips[k].raw.id }); made.push({ slot: dst[k], id: clips[k].raw.id, key }); });
  saveDiskCopies();                                                   // every stem copy survives a restart as a disposable one (diskcopies.json), a set song's too
  const bad = files.findIndex((f, k) => src[k] && (dup[k].status === "rejected" || !samePath(f, song.files[k])));
  if (bad >= 0) { await stemUndo(made); throw new Error(`stem ${bad + 1} (${song.roles[bad]}) did not copy - nothing was loaded`); }
  const ms = performance.now() - t0;
  if (homes && homes.some(Boolean)) await Promise.all(clips.map((c, k) => (homes[k] ? sendCopyHome(c, homes[k]).catch((e) => console.error(`[stems] copy home stem ${k + 1}:`, e.message)) : null)));
  if (origin !== "dup" && appPrefs.warpPro) await burst(clips.filter(Boolean).map((c) => c.set("warp_mode", 6))).catch((e) => console.error("[stems] copy mode:", e.message));   // a pool copy is the app's clip: Complex Pro (pools made before the rule held Beats); a set copy keeps the DJ's mode
  return { ms };
}
// A set clip another deck holds carries that deck's staged marker / key shift / mode: send it HOME before copying. null = nothing moved.
function setClipHome(id) {
  for (const c of deckCtx) {
    if (!c || !c.clip || !c.origClip || id == null) continue;
    const k = c.clip.members ? c.clip.members.findIndex((m) => m.raw && m.raw.id === id) : (c.clip.raw && c.clip.raw.id === id ? 0 : -1);
    if (k < 0) continue;
    const g = c.clip.members ? c.clip : null, h = g && g.home;
    const orig = g ? c.origClip.members && c.origClip.members[k] : c.origClip;
    const out = {
      orig: c.markerMoved && orig ? orig : null,
      mode: c.modeMoved ? (h && h.warp_mode ? h.warp_mode[k] : c.modeBase) : null,
      pitch: c.pitchMoved && c.pitchBase ? (h && h.pitch_coarse ? { coarse: h.pitch_coarse[k], fine: h.pitch_fine[k] } : c.pitchBase) : null,
    };
    return out.orig || out.mode != null || out.pitch ? out : null;
  }
  return null;
}
async function sendCopyHome(clip, home) {
  if (home.orig) await restoreClip(clip, home.orig);
  if (home.mode != null) await clip.set("warp_mode", home.mode);
  if (home.pitch && Number.isFinite(home.pitch.coarse)) { await clip.set("pitch_coarse", home.pitch.coarse); await clip.set("pitch_fine", home.pitch.fine || 0); }
}
// A STEM'S WARP MODE: a stem is a full track, so Complex Pro under the warpPro pref (the client's song .als files carry Beats on
// every clip, which chops at any tempo but the file's own); with the pref off the .als clip's own mode. One rule for write and verify.
const stemModeFor = (c) => (appPrefs.warpPro ? 6 : c && c.warped && Number.isFinite(c.warpMode) ? c.warpMode : null);
// THE DIRECT LOAD's property burst, then looping and markers in an order Live accepts (a start past the end is refused).
async function stemClipProps(clip, song, k) {
  const c = song.stems ? song.stems[k].clip : null, role = song.roles[k], mode = stemModeFor(c);
  const w = [clip.set("launch_mode", 0), clip.set("name", (c && c.name) || role)];
  if (mode != null) w.push(clip.set("warp_mode", mode));
  if (c) {
    w.push(clip.set("gain", c.gainOff ? 0 : dbToClipGain(c.gainDb || 0)));
    if (c.pitchCoarse) w.push(clip.set("pitch_coarse", c.pitchCoarse));
    if (c.pitchFine) w.push(clip.set("pitch_fine", c.pitchFine));
    if (Number.isFinite(c.color)) w.push(clip.set("color_index", c.color).catch(() => {}));
  }
  await burst(w);
  if (!c || !(c.endMarker > c.startMarker)) return;
  const loopOn = !!c.loopOn && c.warped !== false;                    // looping ON warps an unwarped clip: an unwarped stem loads with its loop off
  await clip.set("looping", loopOn);
  let order;
  if (loopOn) { const ls0 = await clip.get("loop_start"); order = c.loopEnd > ls0 ? [["loop_end", c.loopEnd], ["loop_start", c.loopStart]] : [["loop_start", c.loopStart], ["loop_end", c.loopEnd]]; }
  else {                                                              // a fresh clip ignores a start_marker write (4 of 4); with looping off, loop_start moves it
    const em0 = await clip.get("end_marker");
    order = c.startMarker < em0 ? [["loop_start", c.startMarker], ["end_marker", c.endMarker]] : [["end_marker", c.endMarker], ["loop_start", c.startMarker]];
  }
  for (const [p, v] of order) await clip.set(p, v);
}
async function stemVerify(clip, song, k, warped, targets) {
  const c = song.stems ? song.stems[k].clip : null;
  const [fp, w, wm, sm, mode, gain, em] = await Promise.all(["file_path", "warping", "warp_markers", "start_marker", "warp_mode", "gain", "end_marker"].map((p) => clip.get(p).catch(() => null)));
  const bad = [];
  if (!samePath(fp, song.files[k])) bad.push("its file");
  if ((w === true) !== !!warped) bad.push(warped ? "the warp" : "unwarped");
  if (warped && targets && !targetsLanded(wm, targets)) bad.push("its beatgrid");
  if (c && !c.loopOn && c.endMarker > c.startMarker && !(Math.abs(sm - c.startMarker) < 0.01)) bad.push("its start marker");
  if (c && !c.loopOn && c.endMarker > c.startMarker && !(Math.abs(em - c.endMarker) < 0.01)) bad.push("its end marker");
  if (stemModeFor(c) != null && mode !== stemModeFor(c)) bad.push("its warp mode");
  if (c && !(Math.abs(gain - dbToClipGain(c.gainDb || 0)) < 1e-3)) bad.push("its gain");
  if (bad.length) throw prepError("verify-failed", `${song.roles[k]} did not take ${bad.join(", ")}`);
}
async function waitDecksIdle(hooks) {
  const t = Date.now(); let idled = false;
  while ((live.playing || []).some(Boolean)) {
    if (hooks && hooks.isCancelled && hooks.isCancelled()) throw prepError("cancelled");
    if (Date.now() - t > 60000) return false;
    if (!idled && hooks && hooks.onPhase) { idled = true; hooks.onPhase("idle"); }
    if (hooks && hooks.onWait) hooks.onWait(Math.round((Date.now() - t) / 1000));
    await sleepMs(2000);
  }
  return true;
}
// PREP RUNNER executor for a stem song: target "deck" (the DJ waits) or "pool" (Prepare, idle). One stem at a time; a failure undoes the song.
async function prepStemSong(entry, hooks) {
  const { song, target } = entry, n = song.n;
  const cancelled = () => !!(hooks && hooks.isCancelled && hooks.isCancelled());
  const step = (k) => {
    if (target.kind === "deck") broadcast({ t: "deckLoading", index: target.deckIdx, note: `Stem ${k} of ${n}` });
    if (hooks && hooks.onPhase) hooks.onPhase(`stems:${k}:${n}`);
  };
  if (target.kind === "pool") {
    if (!(await waitDecksIdle(hooks))) return { outcome: "skipped", reason: "deck-playing" };
    try { Object.assign(target, await poolFreeRow(await poolTracks(n, { create: true }))); }
    catch (e) { console.log(`[stems] "${song.title}" prepare failed before the first stem: ${e && e.message}`); await dropEmptyPool().catch(() => {}); throw e; }
    poolPendingSet({ set: liveSongFile, row: target.row, files: song.files.slice(0, n), title: song.title });
  } else {
    const has = await Promise.all(target.slots.map((s) => s.get("has_clip").catch(() => true)));
    if (has.some(Boolean)) throw prepError("clip-missing", "the deck's load row is no longer empty - load again");
  }
  // ONE GRID for a disk set, found BEFORE the first create (the cheap warp-on right after a create can't wait for detection).
  let shared = null, det = null, lead = null;
  if (!song.stems) {
    lead = song.files[Math.max(0, song.roles.indexOf("Drums"))];
    const prior = gridEntryFor(lead, (rr) => rr.confirmedAt && rr.markers && rr.markers.length);
    if (prior) shared = targetsFromStored(prior[1].markers, prior[1].bpm);
    else { det = await detectFlatTargets(lead); shared = det.targets; }
  }
  const made = [], t0 = Date.now(), phases = [];                    // per stem: create / warp-on / grid / properties / verify, ms
  const sub = hooks ? { onWait: hooks.onWait, isCancelled: hooks.isCancelled, onPhase: () => {} } : null;   // the line keeps "stem k of N"; a settle still counts its seconds
  try {
    for (let k = 0; k < n; k++) {
      if (cancelled()) throw prepError("cancelled");
      if (target.kind === "pool" && hooks && k > 0 && !(await waitDecksIdle(hooks))) throw prepError("cancelled");   // Add to set only: a deck started since the last stem. A deck load runs while others play (Live's warp block drops no audio)
      step(k + 1);
      const file = song.files[k], c = song.stems ? song.stems[k].clip : null;
      const chk = checkDropFile({ file, stat: statSafe(file), isAbsolute: path.isAbsolute(file || "") });
      if (!chk.ok) throw prepError("clip-missing", `${song.roles[k]}: ${chk.msg}`);
      const key = target.kind === "deck" ? `${target.trackIdxs[k]}:${target.row}` : null;
      if (key) { appCopies.set(key, { file, origin: "disk", at: Date.now() }); saveDiskCopies(); }   // ours from before the create: a half-landed clip is swept, never orphaned
      let clip; const tk = [Date.now()];
      try { clip = (await createDiskClip(target.slots[k], file)).clip; }
      catch (e) { if (key) { appCopies.delete(key); saveDiskCopies(); } throw prepError("clip-missing", e && e.message); }
      made.push({ slot: target.slots[k], id: clip.raw.id, key });
      if (key) { const ac = appCopies.get(key); if (ac) ac.clipId = clip.raw.id; }
      const warped = c ? c.warped : true, targets = c ? c.targets : shared;
      const arrived = await clip.get("warping").catch(() => null); tk.push(Date.now());
      if (warped) {
        if (arrived === false) await warpOnClip(clip, { file, hooks: sub, quickVerify: true });
        tk.push(Date.now());
        if (targets) await regridBareClip(clip, targets, { file, setPro: "never", hooks: sub, range: !(c && c.endMarker > c.startMarker) });
      } else { if (arrived) await clip.set("warping", false); tk.push(Date.now()); }
      tk.push(Date.now());
      await stemClipProps(clip, song, k); tk.push(Date.now());
      await stemVerify(clip, song, k, warped, targets); tk.push(Date.now());
      phases.push(tk.slice(1).map((t, j) => t - tk[j]).join("/"));
    }
  } catch (e) {
    await stemUndo(made);
    if (target.kind === "pool") { poolPendingSet(null); await dropEmptyPool().catch((x) => console.error("[stems] pool cleanup:", x.message)); }   // a first Prepare that failed leaves no empty pool tracks behind
    console.log(`[stems] "${song.title}" ${target.kind === "pool" ? "prepare" : "load"} failed after ${made.length} of ${n}: ${e && e.message} - undone`);
    throw e;
  }
  if (det && det.fp) storeFlatGrid({ fp: det.fp, file: lead, targets: shared, bpm: det.bpm, confident: det.confident, reason: "stems" });
  entry.out = { row: target.row, ms: Date.now() - t0 };
  if (target.kind === "pool") { poolKnown.set(song.id, { row: target.row }); poolPendingSet(null); }
  console.log(`[stems] "${song.title}" ${n} stems ${target.kind === "pool" ? `prepared into pool row ${target.row + 1}` : `loaded onto deck ${target.deckIdx + 1} row ${target.row + 1}`} in ${Date.now() - t0} ms (create/warp/grid/props/verify: ${phases.join(", ")})`);
  return { outcome: target.kind === "pool" ? "show" : "loaded" };
}
// The direct load jumps ahead of a running batch. ds = the song in deck order; only tracks with a stem load.
async function stemDirectLoad(ctx, i, ds, row) {
  const ks = ds.files.map((f, k) => (f ? k : -1)).filter((k) => k >= 0), at = (a) => (a ? ks.map((k) => a[k]) : a);
  const song = { ...ds, n: ks.length, files: at(ds.files), roles: at(ds.roles), stems: at(ds.stems) };
  const entry = { kind: "stems", file: song.id, name: song.title, song, target: { kind: "deck", deckIdx: i, row, slots: ks.map((k) => ctx.stems[k].slots[row]), trackIdxs: ks.map((k) => ctx.stems[k].trackIdx) } };
  let waitTimer = null;
  if (analyzeRunning || prepRunner.busy()) {
    const note = () => { if (prepRunner.currentFile() !== song.id) broadcast({ t: "deckLoading", index: i, note: analyzeRunning ? "Waiting for Analyze" : "Waiting for track prep" }); };
    note(); waitTimer = setInterval(note, 3000);
  }
  try {
    if (analyzeRunning && !analyzeAuto) throw new Error("Analyze is running - try again when it finishes");
    if (!(await yieldAutoAnalyze())) throw new Error("Analyze is running - try again when it finishes");
    await prepRunner.enqueue({ kind: "warpload", entries: [entry] });
  } catch (e) {
    throw new Error(`Stems not loaded - ${(e && e.message) || "the load failed"}; nothing was left in the set`);
  } finally { if (waitTimer) clearInterval(waitTimer); }
  return entry.out;
}
// POST /api/library/loadsong. Refusals answer { refused, error } (shown on the deck's lane).
// What a plain deck's track gives up as a stem deck's bus (Monitor In, Audio From No Input): its own clips (the DJ's, never the app's
// copies) and its input. Read at prompt time so the prompt can say it in its face.
async function stemCost(i) {
  const ctx = deckCtx[i];
  if (!ctx || !ctx.track) return {};
  if (ctx.stems) return { stems: ctx.stems.length, made: !!(ctx.unit && ctx.unit.def && ctx.unit.def.made), name: ctx.trackName };
  const sf = stemFaderOf(ctx.trackIdx); if (sf) return { refuse: stemOfSongMsg(ctx, sf), name: ctx.trackName };
  const [occ, input] = await Promise.all([slotsOccupancy(ctx), ctx.track.get("current_input_routing").catch(() => null)]);
  const clips = occ.filter((h, si) => h && !appCopies.has(`${ctx.trackIdx}:${si}`)).length;
  return { clips, input: input && input !== "No Input" ? String(input) : null, name: ctx.trackName };
}
// The mirrored answer: a single track onto a stem deck makes it a PLAIN deck first (the load's `plain`). Returns the deck's index after.
async function plainDeckForLoad(i) {
  const ctx = deckCtx[i | 0];
  if (!ctx || !ctx.stems) return i | 0;
  const busy = deckBusy(ctx, i | 0); if (busy) throw new Error(busy);
  const r = await setStemDeck(i | 0, 0, null, null);
  for (const c of wsClients) { try { c.send(JSON.stringify({ t: "reload" })); } catch {} }
  return r && r.deck >= 0 ? r.deck : i | 0;
}
// `stems` = the load prompt's answer: make the plain deck a stem deck of that many tracks (or resize the made deck) FIRST, then load.
async function loadSongToDeck({ song, deckIdx, fire = true, stems = null }) {
  let i = deckIdx | 0, ctx = deckCtx[i];
  if (!ctx || !ctx.track) return { refused: true, error: `Deck ${i + 1} is not available` };
  if (rigChanging) return { refused: true, error: RIG_CHANGING_MSG };
  const have = ctx.stems ? ctx.stems.length : 0, made = !!(ctx.unit && ctx.unit.def && ctx.unit.def.made);
  if (Number.isInteger(stems) && stems > 0 && stems !== have) {
    if (stems < song.n) return { refused: true, error: `"${song.title}" has ${song.n} stems - a stem deck of ${stems} cannot take it` };
    if (have && !made) return { refused: true, error: `Deck ${i + 1} plays tracks of yours - the app adds stem tracks only to a stem deck it made` };
    const busy = deckBusy(ctx, i); if (busy) return { refused: true, error: busy };
    if (song.missing && song.missing.length) return { refused: true, error: `"${song.title}": ${song.missing.length} stem file${song.missing.length === 1 ? "" : "s"} not found` };
    try { const r = await makeStemDeck(i, stems); if (r && r.deck >= 0) i = r.deck; }
    catch (e) { return { refused: true, error: e.message }; }
    for (const c of wsClients) { try { c.send(JSON.stringify({ t: "reload" })); } catch {} }   // every window refetches the decks (the deck's shape changed)
    ctx = deckCtx[i];
    if (!ctx || !ctx.stems) return { refused: true, error: `Deck ${i + 1} did not come back as a stem deck` };
  }
  const why = songLoadRefusal({ deckN: ctx.stems ? ctx.stems.length : 0, songN: song.n, deck: i });
  if (why) { console.log(`[load] deck ${i + 1} song "${song.title}" refused: ${why}`); return { refused: true, error: why, needStems: { deckN: have, songN: song.n, made, busy: deckBusy(ctx, i) } }; }   // needStems: the client's load prompt (make / grow the deck, then load again)
  if (song.missing && song.missing.length) return { refused: true, error: `"${song.title}": ${song.missing.length} stem file${song.missing.length === 1 ? "" : "s"} not found` };
  if (!ableton || !liveConnected) return { refused: true, error: "Live is not connected" };
  const prev = ctx.loadGate || Promise.resolve();
  let release; ctx.loadGate = new Promise((r) => (release = r));
  ctx.loading = (ctx.loading || 0) + 1;
  try { await prev.catch(() => {}); return await loadSongInner(ctx, i, song, fire); }
  catch (e) { broadcast({ t: "deckLoading", index: i, done: true }); throw e; }
  finally { ctx.loading--; release(); }
}
// A song in DECK order (perm from routeStems), null where it has no stem.
function deckOrderSong(song, perm) {
  const pick = (a) => (a ? perm.map((j) => (j >= 0 ? a[j] : null)) : a);
  return { ...song, files: pick(song.files), roles: pick(song.roles), stems: pick(song.stems), cells: pick(song.cells), perm };
}
// A track without a stem gets a SILENT copy (gain -inf, NO_STEM_NAME) so all N clips share one length and stay in lock-step.
async function stemFillEmpty(ctx, row, empty, ds) {
  const srcK = ds.files.findIndex(Boolean);
  if (srcK < 0 || !empty.length) return;
  const src = ctx.stems[srcK].slots[row], dst = empty.map((k) => ctx.stems[k].slots[row]);
  await undoStep(() => Promise.allSettled(dst.map((d) => src.duplicateClipTo(d))));
  const clips = await Promise.all(dst.map((d) => d.get("clip").catch(() => null)));
  const made = [];
  empty.forEach((k, q) => { if (!clips[q]) return; const key = `${ctx.stems[k].trackIdx}:${row}`; appCopies.set(key, { file: ds.files[srcK], origin: "dup", stem: true, fill: true, at: Date.now(), clipId: clips[q].raw.id }); made.push({ slot: dst[q], id: clips[q].raw.id, key }); });
  saveDiskCopies();
  try {
    if (clips.some((c) => !c)) throw new Error("a silent fill did not copy");
    await burst(clips.flatMap((c) => [c.set("gain", 0), c.set("name", NO_STEM_NAME)]));
    const g = await Promise.all(clips.map((c) => c.get("gain").catch(() => null)));
    if (g.some((v) => v !== 0)) throw new Error("a silent fill kept its gain");
  } catch (e) { await stemUndo(made); throw e; }
}
async function loadSongInner(ctx, i, song, fire) {
  const t0 = performance.now();
  const wasPlaying = !!(live.playing && live.playing[i]), prevBound = ctx.boundSlotIdx;
  const plan = routeStems(ctx.stems.map((s) => s.role), song.roles);
  if (plan.refused) throw new Error(`"${song.title}" has ${song.n} stems and deck ${i + 1} plays ${ctx.stems.length}`);
  const ds = deckOrderSong(song, plan.perm);
  const own = !!(song.cells && !plan.empty.length && ds.cells.every((c, k) => c && c.ti === ctx.stems[k].trackIdx && c.si === song.cells[0].si));
  if (own && ctx.boundSlotIdx === song.cells[0].si) {
    return { ok: true, deckIdx: i, route: "already", row: ctx.boundSlotIdx, noop: true };
  }
  ctx.unloaded = false;
  if (!(fire && wasPlaying)) broadcast({ t: "deckLoading", index: i });
  let route, row, copyMs = 0;
  if (own) { route = "in place"; row = song.cells[0].si; }
  else {
    const [r0, pooled] = await Promise.all([stemTargetRow(ctx), poolSourceSlots(song).catch(() => null)]);   // two independent read chains, overlapped
    row = r0;
    let src = pooled;
    route = src ? "pool" : null;
    if (!src && song.cells) { src = await setSourceSlots(song).catch(() => null); if (src) route = "set"; }
    if (src) copyMs = (await stemCopyTo(ctx, plan.perm.map((j) => (j >= 0 ? src[j] : null)), row, ds, route === "pool" ? "disk" : "dup")).ms;   // a pool copy is disposable (the files are its source); a copy of the DJ's set clips is a set duplicate
    else { route = "direct"; await stemDirectLoad(ctx, i, ds, row); }
    try { await stemFillEmpty(ctx, row, plan.empty, ds); }
    catch (e) {
      const made = ctx.stems.map((s, k) => ({ slot: s.slots[row], key: `${s.trackIdx}:${row}`, id: (appCopies.get(`${s.trackIdx}:${row}`) || {}).clipId })).filter((m) => m.id != null);
      await stemUndo(made);
      throw new Error(`Stems not loaded - ${e.message}; nothing was left in the set`);
    }
  }
  const landedMs = performance.now() - t0;
  ctx.songLabel = { files: ds.files.slice(), title: song.title || "", artist: song.artist || "", key: song.key || null };
  ctx.stemResetRow = null;
  if (appPrefs.stemsResetOnLoad && ctx.stems.some((s) => s.userMute || s.solo)) {
    if (wasPlaying) ctx.stemResetRow = row;                       // the old song keeps its mutes until the new row is the one playing (the track's playing slot says so)
    else stemResetMutes(i);
  }
  ctx.loadedSlotIdx = row; ctx.pausedBeat = null; ctx.gainDb = null; ctx.gainFile = null; ctx.gainWant = own ? null : STEM_GAIN_WANT + row;   // AUTO GAIN levels app copies only, on this row: a song played where it sits is the DJ's own clips
  if (!(fire && wasPlaying)) { ctx.loadClaimSlot = row; ctx.loadClaimPrev = prevBound !== row ? prevBound : -1; ctx.loadClaimAt = Date.now(); }
  if (fire && wasPlaying) {                                         // a rolling deck continues into the song: N fires in one burst, on the line
    ctx.lastSelfFireAt = Date.now();
    const g = await ctx.slots[row].get("clip").catch(() => null);
    if (g) await g.fire().catch((e) => console.error(`[load] deck ${i + 1} stems fire:`, e.message));
    armDeck(i, "swap", null);
  } else {
    await bindDeck(i);
    if (ctx.boundSlotIdx !== row) { ctx.loadedSlotIdx = row; ctx.loadClaimSlot = row; ctx.loadClaimPrev = ctx.boundSlotIdx; ctx.loadClaimAt = Date.now(); await bindDeck(i); }
  }
  broadcastTick();
  scheduleSweep();
  const ms = performance.now() - t0;
  console.log(`[load] deck ${i + 1} song "${song.title}" (${song.n} stems) route=${route} row=${row + 1} landed=${landedMs.toFixed(0)}ms${copyMs ? ` copy=${copyMs.toFixed(0)}ms` : ""} bound=${ctx.boundSlotIdx}/${row} total=${ms.toFixed(0)}ms`);
  return { ok: true, deckIdx: i, route, row, landedMs: Math.round(landedMs), copyMs: Math.round(copyMs), ms: Math.round(ms), bound: ctx.boundSlotIdx === row, fired: fire && wasPlaying };
}
// ADD TO SET for a song: the direct load into the pool, through the runner as one loud batch, while nothing plays.
async function prepareSongs(list) {
  if (!ableton || !liveConnected) return { refused: true, error: "Live is not connected" };
  if (!(await yieldAutoAnalyze())) return { refused: true, error: "Analyze is running - try again when it finishes" };
  if (prepRunner.busy()) return { refused: true, error: "Track prep is already running - try again when it finishes" };
  const entries = list.filter((s) => !s.pool && !(s.missing && s.missing.length)).map((song) => ({ kind: "stems", file: song.id, name: song.title, song, target: { kind: "pool" } }));
  if (!entries.length) return { refused: true, error: list.some((s) => s.missing && s.missing.length) ? "A stem file of this song is not on this computer" : "Already in the set" };
  prepRunner.enqueue({ kind: "show", scope: { total: entries.length, show: true }, entries })
    .then(() => { if (library) library.invalidate(); broadcast({ t: "libscan", phase: "done" }); })
    .catch((e) => console.error("[stems] prepare:", e && e.message));
  return { ok: true, queued: entries.length };
}
// REMOVE FROM SET for a song: pool clips go (verified by file); an empty pool's tracks are deleted by NAME, list re-read before each.
// AN ADD TO SET IN FLIGHT: its pool row and files, saved BEFORE the first create and cleared when it lands or is undone. A crash
// between left a partial row no song owns (Remove from set cannot reach it, and Add to set took a fresh row): the next start in
// that set deletes exactly those clips, the way the copy sweep takes the app's own copies.
function poolPendingSet(rec) {
  if (rec) appPrefs.stemPoolPending = rec; else if (appPrefs.stemPoolPending) delete appPrefs.stemPoolPending; else return;
  persistPrefs(); try { prefsStore.flush(); } catch {}                 // on disk now: the crash this guards against does not wait for a debounce
}
async function poolPendingSweep() {
  const rec = appPrefs.stemPoolPending;
  if (!rec || rec.set !== liveSongFile || !Array.isArray(rec.files) || prepRunner.busy()) return;
  const pool = await poolTracks(rec.files.length, { cached: false }).catch(() => null);
  let gone = 0;
  for (const p of pool || []) {
    const slot = (await p.track.get("clip_slots").catch(() => []))[rec.row]; if (!slot) continue;
    const c = await slot.get("clip").catch(() => null), f = c ? await c.get("file_path").catch(() => null) : null;
    if (f && samePath(f, rec.files[p.k - 1])) { await undoStep(() => slot.deleteClip()).then(() => { gone++; }).catch(() => {}); }
  }
  poolPendingSet(null);
  const dropped = await dropEmptyPool().catch(() => 0);
  if (gone || dropped) { console.log(`[stems] "${rec.title || "a song"}": an Add to set cut short last session - ${gone} of its clips removed${dropped ? `, the empty pool's ${dropped} tracks with them` : ""}`); if (library) library.invalidate(); }
}
async function unprepareSongs(list) {
  if (!ableton || !liveConnected) return { refused: true, error: "Live is not connected" };
  if (prepRunner.busy()) return { refused: true, error: "Track prep is running - try again when it finishes" };
  let removed = 0;
  for (const song of list) {
    const slots = await poolSourceSlots(song).catch(() => null);
    if (!slots) continue;
    await undoStep(async () => { for (const s of slots) await s.deleteClip().catch((e) => console.error("[stems] pool delete:", e.message)); });
    removed++;
    poolKnown.delete(song.id);
  }
  const dropped = await dropEmptyPool();
  if (library) library.invalidate();
  broadcast({ t: "libscan", phase: "done" });
  console.log(`[stems] removed ${removed} song${removed === 1 ? "" : "s"} from the pool${dropped ? `, the empty pool's ${dropped} tracks with them` : ""}`);
  return { ok: true, removed, dropped };
}
async function dropEmptyPool() {
  let dropped = 0;
  for (;;) {
    const { tracks, names } = await trackNamesNow();
    const idxs = names.map((nm, idx) => (POOL_TRACK_K(nm) ? idx : -1)).filter((x) => x >= 0);
    if (!idxs.length) break;
    const any = (await Promise.all(idxs.map((x) => tracks[x].get("clip_slots").then((sl) => Promise.all(sl.map((s) => s.get("has_clip").catch(() => true)))).catch(() => [true])))).some((h) => h.some(Boolean));
    if (any) break;
    await undoStep(() => ableton.song.deleteTrack(idxs[idxs.length - 1]));
    dropped++;
  }
  if (dropped) await rescanTracks();
  return dropped;
}
async function poolList() {
  if (!ableton || !liveConnected) return { tracks: [], rows: [] };
  const { tracks, names } = await trackNamesNow();
  const pool = names.map((nm, idx) => ({ k: POOL_TRACK_K(nm), idx, name: nm })).filter((p) => p.k);
  const rows = [];
  for (const p of pool) {
    const sl = await tracks[p.idx].get("clip_slots");
    const has = await Promise.all(sl.map((s) => s.get("has_clip").catch(() => false)));
    for (let si = 0; si < sl.length; si++) if (has[si]) { const c = await sl[si].get("clip").catch(() => null); rows.push({ track: p.name, k: p.k, row: si, file: c ? await c.get("file_path").catch(() => null) : null, name: c ? await c.get("name").catch(() => "") : "" }); }
  }
  return { tracks: pool.map((p) => p.name), rows };
}

// ============ PREPARE, the Live half (docs/library.md 5, 8a) ============
// Through the prep runner, never under a playing deck: create, warp (pays Live's analysis), write our grid, cache the waveform against the
// REAL clip, then delete (Prepare) or keep in the app's library track (Add to set).
const LIB_TRACK_NAME = "DJ Waveforms Library";
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function deckHostSlot() {                                       // Prepare's scratch cell: an empty slot on the LAST deck's track (its own clip is another slot)
  const ctx = [...deckCtx].reverse().find((c) => c && c.track && !c.stems && c.slots && c.slots.length);   // never a stem deck's row
  if (!ctx) throw prepError("clip-missing", "no deck track to prepare on");
  const i = await pickLoadSlot(ctx);
  return { trackIdx: ctx.trackIdx, slot: ctx.slots[i], slotIdx: i };
}
async function libraryTrackSlot() {                                   // Add to set's cell: the app's library track (created once, named, never a deck) + an empty slot on it
  let tracks = await ableton.song.get("tracks"); songTracks = tracks;
  const names = await Promise.all(tracks.map((t) => t.get("name").catch(() => "")));
  let idx = names.findIndex((n) => String(n) === LIB_TRACK_NAME), track = idx >= 0 ? tracks[idx] : null;
  if (!track) {
    track = await undoStep(async () => { const t = await ableton.song.createAudioTrack(-1); await t.set("name", LIB_TRACK_NAME); return t; });
    tracks = await ableton.song.get("tracks"); songTracks = tracks;
    idx = tracks.length - 1;
    console.log(`[prepare] created the library track "${LIB_TRACK_NAME}" (track ${idx})`);
    await rescanTracks();                                              // the "tracks" listener's rescan may have run before the name landed: settle the decks once
  }
  let slots = await track.get("clip_slots");
  const has = await Promise.all(slots.map((sl) => sl.get("has_clip").catch(() => true)));
  let si = has.findIndex((h) => !h);
  if (si < 0) { await undoStep(() => ableton.song.createScene(-1)); slots = await track.get("clip_slots"); si = slots.length - 1; }
  return { trackIdx: idx, slot: slots[si], slotIdx: si };
}
async function prepDisk(entry, hooks) {
  const file = entry.file, keep = !!entry.keep, nm = path.basename(file).replace(/\.[^.]+$/, "");
  // entry.fix = Fix on a row with no set clip: writes the PROPOSAL, and a warped arrival is regridded, not kept.
  const fix = !!entry.fix;
  if (fix) {                                                          // the set may have gained this file since the batch was planned
    const inSet = await prepResolveClip(file);
    if (inSet) return prepApplyFix(entry, hooks);                     // ...then write the clip, never a scratch copy of it
  }
  const chk = checkDropFile({ file, stat: statSafe(file), isAbsolute: path.isAbsolute(file) });
  if (!chk.ok) throw prepError("clip-missing", chk.msg);
  const route = diskRoute({ liveVersion, file, roots: liveVersionOk(liveVersion) ? [] : await liveBrowserRoots({ fresh: true }) });   // the same route as a load (docs/library.md 4): below the floor, Live's Places only
  if (route.route === "none") throw prepError("clip-missing", route.msg);
  // THE IDLE GATE: Live's analysis blocks its main thread for seconds, so never under a playing deck. Asked before and after the wait.
  const waitIdle = async () => {
    const t = Date.now();
    let idled = false;
    while ((live.playing || []).some(Boolean)) {
      if (hooks && hooks.isCancelled && hooks.isCancelled()) throw prepError("cancelled");
      if (Date.now() - t > 60000) return false;
      if (!idled && hooks && hooks.onPhase) { idled = true; hooks.onPhase("idle"); }   // named, so the activity line says "waiting for the decks to stop"
      if (hooks && hooks.onWait) hooks.onWait(Math.round((Date.now() - t) / 1000));
      await sleepMs(2000);
    }
    if (idled && hooks && hooks.onPhase) hooks.onPhase("warp");
    return true;
  };
  const t0 = Date.now();
  if (!(await waitIdle())) return { outcome: "skipped", reason: "deck-playing" };
  let liveHalf = liveHalfOf(file);
  const liveHalf0 = liveHalf;
  const host = keep ? await libraryTrackSlot() : await deckHostSlot();
  const key = `${host.trackIdx}:${host.slotIdx}`;
  const create = async () => {
    appCopies.set(key, { file, origin: "disk", at: Date.now() }); saveDiskCopies();   // ours: the sweep reclaims it if this run dies
    try { const c = (await createDiskClip(host.slot, file, { route })).clip; const ac = appCopies.get(key); if (ac && c && c.raw) ac.clipId = c.raw.id; return c; }
    catch (e) { appCopies.delete(key); saveDiskCopies(); throw prepError("clip-missing", e && e.message); }
  };
  const drop = async () => { try { await undoStep(() => host.slot.deleteClip()); } catch {} appCopies.delete(key); saveDiskCopies(); };
  const cancelled = () => !!(hooks && hooks.isCancelled && hooks.isCancelled());
  let clip = await create();
  if (cancelled()) { await drop(); throw prepError("cancelled"); }   // Cancel lands between steps, not after the whole file (a cold conversion is 20-45 s)
  const tCreate = Date.now();
  let asdWaitMs = 0;
  // THE CONVERSION (docs/history/library.md 8a): a file with no .asd is HELD until Live writes it, then warped on the same clip (pays the analysis once, for good).
  if (liveHalf === "none") {
    if (hooks && hooks.onPhase) hooks.onPhase("settle");
    const t1 = Date.now();
    while (!statSafe(file + ".asd") && Date.now() - t1 < 45000) {      // 45 s, not 20: Live's write is +6.6 s at 29 MB and +24.4 s at 109 MB
      if (hooks && hooks.isCancelled && hooks.isCancelled()) { await drop(); throw prepError("cancelled"); }
      if (hooks && hooks.onWait) hooks.onWait(Math.round((Date.now() - t1) / 1000));
      await sleepMs(500);
    }
    asdWaitMs = Date.now() - t1;
    if (!statSafe(file + ".asd")) { await drop(); return { outcome: "skipped", reason: "no-asd" }; }
    liveHalf = "pending";
    if (!(await waitIdle())) { await drop(); return { outcome: "skipped", reason: "deck-playing" }; }   // a deck started during the wait: the conversion is not worth stalling it
  }
  const [arrived, lenBeats, mode] = await Promise.all([clip.get("warping").catch(() => null), clip.get("length").catch(() => null), clip.get("warp_mode").catch(() => null)]);
  let warping = arrived;
  let plan = arrivalPlan({ warping, liveHalf: liveHalf0, lenBeats });   // the Live half BEFORE this run's create: a conversion's wait ends in Live's own auto-warp, which is not the DJ's
  if (plan === "keep" && confirmedGridDiffers(file, await clip.get("warp_markers").catch(() => null))) plan = "confirmed";
  let gridPath, tGrid0 = Date.now(), keptMarkers = null;
  try {
    if (!fix && plan === "keep") { gridPath = "kept"; keptMarkers = await clip.get("warp_markers").catch(() => null); if (await maybeSetPro(clip, lenBeats, mode)) gridPath = "kept+pro"; }   // Live's own grid: the row's grid once the cache has the fingerprint
    else {
      if (plan === "takeover") { await clip.set("warping", false); warping = false; }   // Live's auto-warp (Auto-Warp ON): the app's warp goes in its place
      gridPath = await diskGridStep(clip, file, { liveHalf, veil: null, hooks, warping, preferProposal: fix });
      if (gridPath === "unwarped") { await drop(); return { outcome: "skipped", reason: "no-tempo" }; }
    }
    if (cancelled()) throw prepError("cancelled");                     // the scratch clip goes; Live's analysis is banked in the .asd, so the retry is the cheap row
    if (hooks && hooks.onPhase) hooks.onPhase("cache");
    await recacheFileAnalysis(clip, file);                             // the real clip's key: what the next load looks up
  } catch (e) { await drop(); throw e; }
  const tGrid = Date.now() - tGrid0;
  if (keep) { appCopies.delete(key); saveDiskCopies(); if (library) library.invalidate(); }   // a user clip now: never swept; the next scan lists the row as a set row
  else await drop();
  if (keptMarkers) classifyKeptGrid(file, null, { markers: keptMarkers });          // off the runner's path: the bless and the detector's verdict push the row when they land
  pushLibStatus(file, { cached: true });
  const liveAfter = liveHalfOf(file);                                 // read back: the conversion either landed or it did not, and "analyzed" is the whole point of this run
  console.log(`[prepare] ${keep ? "added" : fix ? "fixed" : "prepared"} "${nm}": live=${liveHalf0}->${liveAfter} create=${tCreate - t0}ms${asdWaitMs ? ` asd-wait=${asdWaitMs}ms` : ""} grid+cache=${tGrid}ms ${gridPath}${keep ? ` -> "${LIB_TRACK_NAME}" slot ${host.slotIdx}` : ""}`);
  diag.event(liveAfter === "analyzed" ? "info" : "warn", "disk", `prepare ${nm}: ${keep ? "added" : "prepared"} live=${liveHalf0}->${liveAfter}${asdWaitMs ? ` asd-wait=${asdWaitMs}ms` : ""} grid+cache=${tGrid}ms ${gridPath}`);
  return { outcome: keep ? "added" : fix ? "applied" : "prepared" };
}
// "Prepare N" / "Add N to set": the Live half through the runner, then the app half through Analyze.
// A REFUSED run answers as the final of that run, so the Library panel says why in its own line (docs/history/library.md 9).
function refuseRun(msg, ws = null) {
  const m = { t: "gridscan", running: false, applying: true, refused: msg, proposals: pendingWorkCount(), detail: pendingWorkDetail() };
  if (ws) { try { ws.send(JSON.stringify(m)); } catch {} } else broadcast(m);   // only the window that asked
}
async function prepDiskFiles(files, keep = false, ws = null) {
  if (!ableton || !liveConnected) { refuseRun("Live is not connected", ws); return; }
  if (!(await yieldAutoAnalyze())) { refuseRun("Analyze is running - try again when it finishes", ws); return; }
  if (prepRunner.busy()) { refuseRun("Track prep is already running - try again when it finishes", ws); return; }
  const disk = new Set(diskRowsForAnalyze(files));
  const entries = (Array.isArray(files) ? files : []).filter((f) => disk.has(f)).map((f) => ({ kind: "disk", file: f, keep, name: path.basename(f).replace(/\.[^.]+$/, "") }));
  if (!entries.length) { refuseRun("Nothing to add - these tracks are already in the set", ws); return; }
  prepClipList = null;
  const r = await prepRunner.enqueue({ kind: "prepare", scope: { total: entries.length, add: keep }, entries });
  if (r && r.ok && !analyzeRunning) analyzeLibrary(entries.map((e) => e.file), { auto: true }).catch(() => {});   // the app half fills in key / loudness for what the recache did not
}

// ONE VERB (docs/history/library.md 9): Live half (THE CONVERSION, rows with needsLive, only while nothing plays), then the app half (analyzeLibrary).
const liveHalfDeferred = new Set();
let deferredLiveT = null;
function liveHalfNeeded(files) {
  if (!library || !library.diskRowFor) return [];
  return diskRowsForAnalyze(files).filter((f) => { const r = library.diskRowFor(f); return !!(r && r.status && r.status.needsLive); });
}
// opts.liveHalf false = app half only (the background pass must never convert a whole sample library). opts.auto = no toasts.
// ANALYZE NEVER DROPS A PRESS: while another run holds the app, its tracks WAIT and start when it ends.
const analyzeWaiting = { files: new Set(), all: false, force: false };
let analyzeWaitT = null, analyzeLiveHalfOn = false;
const analyzeQueued = () => analyzeWaiting.all || analyzeWaiting.files.size > 0;
function queueAnalyze(files, force) {
  if (Array.isArray(files) && files.length) { for (const f of files) analyzeWaiting.files.add(f); } else analyzeWaiting.all = true;
  if (force) analyzeWaiting.force = true;
  broadcast({ t: "analyze", phase: "queued", total: analyzeWaiting.all ? 0 : analyzeWaiting.files.size, running: true });
  clearTimeout(analyzeWaitT); analyzeWaitT = setTimeout(drainAnalyze, 1000);
}
function drainAnalyze() {
  analyzeWaitT = null;
  if (!analyzeQueued()) return;
  if (analyzeRunning || analyzeLiveHalfOn || prepRunner.busy()) { analyzeWaitT = setTimeout(drainAnalyze, 1000); return; }
  const files = analyzeWaiting.all ? null : [...analyzeWaiting.files], force = analyzeWaiting.force;
  analyzeWaiting.files.clear(); analyzeWaiting.all = false; analyzeWaiting.force = false;
  analyzeTracks(files, { force }).catch((e) => console.error("analyze (waiting):", e.message));
}
// ONE CANCEL STOPS EVERYTHING the Library is doing, incl. the background re-arm; a drop's own Warp + load is left alone.
function cancelAnalyze() {
  analyzeWaiting.files.clear(); analyzeWaiting.all = false; analyzeWaiting.force = false; clearTimeout(analyzeWaitT); analyzeWaitT = null;
  liveHalfDeferred.clear(); clearTimeout(deferredLiveT); deferredLiveT = null;
  autoAnalyzeWant = null; clearTimeout(autoAnalyzeTimer); autoAnalyzeTimer = null;
  if (analyzeRunning || analyzeLiveHalfOn) analyzeCancel = true;
  if (prepRunner.loudRun()) prepRunner.cancel();
  if (!analyzeRunning && !analyzeLiveHalfOn) broadcast({ t: "analyze", phase: "cancelled", done: 0, skipped: 0, failed: 0, total: 0, running: false });
}
async function analyzeTracks(files, { force = false, auto = false, liveHalf = true } = {}) {
  if (!auto && analyzeRunning && analyzeAuto) await yieldAutoAnalyze();   // a background pass gives way to the DJ's press
  if (analyzeRunning || analyzeLiveHalfOn || prepRunner.busy()) { if (!auto) queueAnalyze(files, force); return; }   // a background pass just skips: its own tick comes back
  const need = liveHalf ? liveHalfNeeded(files) : [];
  const playing = (live.playing || []).some(Boolean);
  let deferred = 0;
  if (need.length && ableton && liveConnected && !playing) {
    for (const f of need) liveHalfDeferred.delete(f);
    prepClipList = null;
    analyzeLiveHalfOn = true; analyzeCancel = false;
    const scope = { total: Array.isArray(files) && files.length ? files.length : (library ? (library.get().tracks || []).length : 0) };   // what the press covered, for the activity line
    try { await prepRunner.enqueue({ kind: "prepare", scope, entries: need.map((f) => ({ kind: "disk", file: f, keep: false, name: path.basename(f).replace(/\.[^.]+$/, "") })) }); }
    catch (e) { console.error("analyze (Live half):", e && e.message); }
    finally { analyzeLiveHalfOn = false; }
    // Cancel during the Live half ends the run (the app half must not start)
    if (analyzeCancel) { analyzeCancel = false; broadcast({ t: "analyze", phase: "cancelled", done: 0, skipped: 0, failed: 0, total: 0, running: false, ...(auto ? { auto: true } : {}) }); return; }
  } else if (need.length) { for (const f of need) liveHalfDeferred.add(f); deferred = need.length; armDeferredLiveHalf(); }
  // the wait has two reasons and the panel says the true one: decks playing, or Live not connected
  if (!analyzeRunning && !prepRunner.busy()) await analyzeLibrary(files, { force, auto, liveDeferred: deferred, liveDeferredWhy: deferred ? (ableton && liveConnected ? "playing" : "live") : "" });
  else if (!auto) queueAnalyze(files, force);                       // the runner was taken between the Live half and here: wait for it
}
// THE DEFERRED SET DRAINS ON MORE THAN ONE SIGNAL (last deck stops, runner frees up), re-arming until it runs.
function armDeferredLiveHalf(ms = 5000) {
  if (!liveHalfDeferred.size) return;
  clearTimeout(deferredLiveT);
  deferredLiveT = setTimeout(runDeferredLiveHalf, ms);
}
function runDeferredLiveHalf() {
  deferredLiveT = null;
  if (!liveHalfDeferred.size) return;
  if (!ableton || !liveConnected) return;                          // Live is away: the connect handler re-arms
  if ((live.playing || []).some(Boolean)) return;                  // recomputePlaying re-arms when the last deck stops
  if (prepRunner.busy() || analyzeRunning || analyzeLiveHalfOn || analyzeQueued()) { armDeferredLiveHalf(15000); return; }   // busy is not done: ask again rather than forget
  const files = [...liveHalfDeferred]; liveHalfDeferred.clear();
  analyzeTracks(files, { auto: true }).catch((e) => {             // auto: narrates in the activity line, no toast
    for (const f of files) liveHalfDeferred.add(f); armDeferredLiveHalf(15000);
    console.error("analyze (deferred):", e.message);
  });
}

// ============ DROP ANY FILE: the disk branch of the load (docs/library.md 4, 8a) ============
// create_audio_clip in the load slot (15-30 ms). A never-warped file's warp runs Live's analysis inline; accepted, never refused.
// Never writes or deletes an .asd (reads 13 bytes). Returns { target, liveHalf, gridPath, tCreate, tGrid, warpMs } for the [load] line.
async function diskLoadCreate(ctx, deckIdx, file, { targetPlaying = false, veil = null, noGrid = false } = {}) {
  const chk = checkDropFile({ file, stat: statSafe(file), isAbsolute: path.isAbsolute(file) });
  if (!chk.ok) throw new Error(chk.msg);
  const liveHalf = liveHalfOf(file);
  const t0 = Date.now();
  const route = diskRoute({ liveVersion, file, roots: liveVersionOk(liveVersion) ? [] : await liveBrowserRoots() });   // resolved BEFORE the slot pick so a refusal costs no slot reads
  const target = await pickLoadSlot(ctx);                   // empty by construction, which both primitives require
  const slot = ctx.slots[target];
  const key = `${ctx.trackIdx}:${target}`;
  appCopies.set(key, { file, origin: "disk", at: Date.now() });   // OURS, disposable even as the last copy; tracked BEFORE the create so a half-landed clip is swept
  saveDiskCopies();
  let made;
  try { made = await createDiskClip(slot, file, { route }); }
  catch (e) { appCopies.delete(key); saveDiskCopies(); throw e; }
  const { clip } = made;
  { const ac = appCopies.get(key); if (ac && clip && clip.raw) ac.clipId = clip.raw.id; }   // the copy's own clip, known at birth: nothing later can mistake another clip in this cell for it
  const tCreate = Date.now() - t0;
  const [arrived, markers, lenBeats, mode] = await Promise.all([clip.get("warping").catch(() => null), clip.get("warp_markers").catch(() => null), clip.get("length").catch(() => null), clip.get("warp_mode").catch(() => null)]);
  let warping = arrived;
  const t1 = Date.now();
  let gridPath;
  const stamps = {};
  let plan = noGrid ? null : arrivalPlan({ warping, liveHalf, lenBeats });
  if (plan === "keep" && confirmedGridDiffers(file, markers)) plan = "confirmed";   // the confirmed grid is written on the warped clip (no warp toggle)
  if (plan === "takeover") { await clip.set("warping", false).catch((e) => { throw new Error(`warp off failed: ${e && e.message}`); }); warping = false; }   // Live's auto-warp in progress drops the launch: the app's warp goes in its place
  if (noGrid) {
    // Play as it is (Shift+Enter): no detection, no grid; Live's own auto-warp is undone on the app's copy.
    gridPath = "unwarped(asis)";
    const ac = appCopies.get(key); if (ac) { ac.asis = true; saveDiskCopies(); }   // deliberately unwarped: the reuse scan reads this instead of asking Live
    if (warping) {
      await clip.set("warping", false).catch((e) => { throw new Error(`warp off failed: ${e && e.message}`); });
      gridPath = "unwarped(asis, Live warp off)";
    }
  } else if (plan === "keep") {
    // Arrived warped from an analysed .asd (a saved default clip or Live's own grid) or a short loop: kept; its markers reach grids.json via the GRID bind hook.
    const pro = await maybeSetPro(clip, lenBeats, mode);                    // the Setting's mode on the app's copy (tracks only)
    gridPath = `kept(${Array.isArray(markers) ? markers.length : "?"})${pro ? "+pro" : ""}`;
    // The slot listener often builds the deck first: a built deck classifies now, an unbuilt one in its bind hook. Never both.
    if (ctx.gridBuiltFile === file) classifyKeptGrid(file, clip); else ctx.gridClassifyWant = file;
  } else {
    try { gridPath = await diskGridStep(clip, file, { liveHalf, veil, warping, stamps, deck: deckIdx }); }
    catch (e) { throw new Error(PREP_REASON_MSG[e && e.reason] ? `${PREP_REASON_MSG[e.reason]}${e.message && e.message !== e.reason ? ` (${e.message})` : ""}` : (e && e.message) || "grid write failed"); }
    if (plan === "takeover" || plan === "confirmed") gridPath = `${plan} ${gridPath}`;
  }
  const tGrid = Date.now() - t1;
  diag.event("info", "disk", `load ${path.basename(file)}: live=${liveHalf} route=${made.route}${made.route === "browser" ? ` walk=${made.walkMs}ms` : ""} create=${tCreate}ms grid=${tGrid}ms${stamps.warpMs != null ? ` warp=${stamps.warpMs}ms` : ""} ${gridPath}`);
  pushLibStatus(file, {});   // the row follows the load NOW: its grid and Live half
  // the client's signals ride the RESPONSE: a first load's detection happens inside it.
  const dm = /detected\(([\d.]+)( review)?\)/.exec(gridPath || "");
  return { target, liveHalf, gridPath, tCreate, tGrid, warpMs: stamps.warpMs, route: made.route, walkMs: made.walkMs, warpedBpm: dm ? Number(dm[1]) : null, unsure: !!(dm && dm[2]), firstWarp: !!dm };   // firstWarp: this load DETECTED and wrote the grid (the once-per-file Grid pulse)
}
// A kept arrival whose markers are not the file's CONFIRMED grid: under Auto-Warp ON Live saves its own auto-warp grid in the .asd after the first load.
function confirmedGridDiffers(file, markers) {
  const prior = gridEntryFor(file, (rr) => rr.confirmedAt && rr.markers && rr.markers.length);
  const st = prior && gridStatusFor(prior[0], markers);
  return !!st && st.st === "differs";
}
// The app's grid on an UNWARPED disk arrival: warp-on FIRST, then stored grid or detection, written through regridBareClip.
// No tempo: stays unwarped. `preferProposal` = a FIX run, so the stored grid being replaced must not win.
async function diskGridStep(clip, file, { liveHalf = "none", veil, hooks: rh = null, warping = false, stamps = null, preferProposal = false, deck = null }) {   // deck: the lane a message belongs on (null for the prep runner)
  const hooks = veil ? { onPhase: (p) => { if (p === "warp") veil(liveHalf === "pending" ? "Live is analysing the file" : "Warping in Live"); }, onWait: (sec) => veil(`Live is analysing the file - ${sec} s`) } : rh;   // rh = the prep runner's hooks (Prepare narrates through the PREP panel, not a deck veil)
  // THE WARP GOES FIRST (docs/history/library.md 8a): Live's cheap warp-on window can be 201 ms; detection takes 245-1076 ms.
  const warpedHere = warping === false;
  if (warpedHere) {
    const tw = Date.now();
    await warpOnClip(clip, { file, hooks, quickVerify: true });
    if (stamps) stamps.warpMs = Date.now() - tw;                     // the field log's window reading: tens of ms open, seconds closed
  }
  const prior = preferProposal ? null : gridEntryFor(file, (rr) => rr.confirmedAt && rr.markers && rr.markers.length);
  let targets, det = null;
  if (prior) targets = targetsFromStored(prior[1].markers, prior[1].bpm);
  else {
    if (veil) veil("Finding the tempo");
    try { det = await detectFlatTargets(file); targets = det.targets; }
    catch (e) {
      if (e && e.reason === "no-tempo") {
        if (warpedHere) await clip.set("warping", false).catch(() => {});   // no grid to write: put the clip back the way it arrived
        broadcast({ t: "status", msg: "No tempo found - plays unwarped", kind: "hint", ...(Number.isInteger(deck) ? { deck } : {}) });
        return "unwarped";
      }
      throw e;
    }
  }
  await regridBareClip(clip, targets, { file, setPro: "always", hooks });
  if (det) storeFlatGrid({ fp: det.fp, file, targets, bpm: det.bpm, confident: det.confident, reason: "drop-warp" });
  return prior ? `stored(${targets.length})` : `detected(${det.bpm}${det.confident ? "" : " review"})`;
}

// Every slot on a deck track holding an AUDIO clip, with its file (parallel batches).
async function scanTrackClips(ctx) {
  const slots = ctx.slots || [];
  const has = await Promise.all(slots.map((s) => (s ? s.get("has_clip").catch(() => false) : false)));
  const idxs = []; for (let i = 0; i < slots.length; i++) if (has[i]) idxs.push(i);
  const clips = await Promise.all(idxs.map((i) => slots[i].get("clip").catch(() => null)));
  const fps = await Promise.all(clips.map((c) => (c ? c.get("file_path").catch(() => null) : null)));
  return idxs.map((idx, k) => ({ idx, file: fps[k] })).filter((e) => e.file);
}

// This file's slot on the deck (bound/playing/loaded first), else -1.
async function findClipSlotByFile(ctx, file) {
  const matches = (await scanTrackClips(ctx)).filter((e) => e.file === file && appCopies.has(`${ctx.trackIdx}:${e.idx}`)).map((e) => e.idx);   // only OUR copies are reused: the DJ's own clip of the file on this track is duplicated like any set clip (a reuse took its gain, loop clear and markers, with no restore)
  if (!matches.length) return -1;
  const active = matches.find((i) => i === ctx.boundSlotIdx || i === ctx.playingSlotIdx || i === ctx.loadedSlotIdx);
  return active != null ? active : matches[0];
}

// ANY slot in the set holding this file (lowest first), never an app deck copy. Self-heals a stale row.
async function findClipInSet(file) {
  const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
  for (const [ti, t] of tracks.entries()) {
    if (await t.get("is_foldable").catch(() => false)) continue;
    const slots = await t.get("clip_slots").catch(() => []);
    const has = await Promise.all(slots.map((s) => (s ? s.get("has_clip").catch(() => false) : false)));
    for (let si = 0; si < slots.length; si++) {
      if (!has[si] || appCopies.has(`${ti}:${si}`)) continue;
      const clip = await slots[si].get("clip").catch(() => null);
      if (clip && (await clip.get("file_path").catch(() => null)) === file) return slots[si];
    }
  }
  return null;
}

// Clips THIS session created via a load: "trackIdx:sceneIdx" -> file. The sweep deletes ONLY these.
const appCopies = new Map();
// The deck's bound clip is one of OURS: its cell holds a copy record and, once the record knows its clip, that very clip.
// Gain, the loop clear, a reuse and the WARP pad write only here; the DJ's own clip bound in place is read, never written.
function boundIsCopy(ctx) {
  if (!ctx || !(ctx.boundSlotIdx >= 0)) return false;
  const ac = appCopies.get(`${ctx.trackIdx}:${ctx.boundSlotIdx}`); if (!ac) return false;
  const c = ctx.clip && ctx.clip.leader ? ctx.clip.leader : ctx.clip, id = c && c.raw ? c.raw.id : null;
  return !(ac.clipId && id != null && ac.clipId !== id);
}
// DISK COPIES SURVIVE A RESTART in diskcopies.json and re-enter appCopies after the build (the sweep still verifies the file).
const diskCopiesFile = openStore({ name: "diskcopies.json", layer: "local" });   // LOCAL: keyed by this set's slots
function saveDiskCopies() {
  const o = diskCopiesFile.data;
  for (const k of Object.keys(o)) delete o[k];
  for (const [k, v] of appCopies) if (v && (v.origin === "disk" || v.stem)) o[k] = { file: v.file, origin: v.origin || "disk", ...(v.stem ? { stem: true } : {}), ...(v.fill ? { fill: true } : {}), ...(v.asis ? { asis: true } : {}) };   // the verdict's inputs survive too: a set song's stem copy stays a set duplicate (kept as the last copy), a fill a fill
  o["~set"] = liveSongFile || "";                                    // WHICH SET: two sets sharing a track name at one index used to share the record
  if (trackNamesAt) o["~tracks"] = trackNamesAt.names.slice();       // and where in it: a moved track's cell is never a copy of ours
  diskCopiesFile.save();
}
function rehydrateDiskCopies() {
  const o = diskCopiesFile.data, names = Array.isArray(o["~tracks"]) ? o["~tracks"] : null, now = trackNamesAt ? trackNamesAt.names : null;
  const savedSet = typeof o["~set"] === "string" ? o["~set"] : null;
  let n = 0, dropped = 0;
  for (const [k, v] of Object.entries(o)) {
    const rec = typeof v === "string" ? { file: v, origin: "disk" } : v && typeof v === "object" && typeof v.file === "string" ? v : null;   // a file alone = a record from before
    if (!rec || appCopies.has(k) || !/^\d+:\d+$/.test(k)) continue;
    const ti = Number(k.split(":")[0]);
    if (!copyBelongsHere({ savedSet, setNow: liveSongFile, savedNames: names, namesNow: now, trackIdx: ti })) { dropped++; continue; }   // another set, or a moved track sits at that cell now: not ours to sweep
    appCopies.set(k, { file: rec.file, origin: rec.origin === "dup" ? "dup" : "disk", ...(rec.stem ? { stem: true } : {}), ...(rec.fill ? { fill: true } : {}), ...(rec.asis ? { asis: true } : {}), at: 0 }); n++;
  }
  if (dropped) { console.log(`[disk] ${dropped} disk cop${dropped === 1 ? "y belongs" : "ies belong"} to another set or another cell - forgotten`); saveDiskCopies(); }
  if (n) { console.log(`[disk] ${n} disk cop${n === 1 ? "y" : "ies"} from the last session re-tracked for the sweep`); scheduleSweep(3000); }
}
// Live's Places (the browser's user folders): uri "userfolder:/abs/path" percent-encoded -> { name, root }.
async function liveBrowserFolders() {
  if (!ableton || !liveConnected) return [];
  const v = await ableton.application.browser.get("user_folders").catch(() => []);
  const out = [];
  for (const it of Array.isArray(v) ? v : []) {
    const x = (it && it.raw) || it || {};
    const m = /^userfolder:(.*)$/.exec(String(x.uri || ""));
    if (!m) continue;
    let root = m[1]; try { root = decodeURIComponent(root); } catch {}
    root = root.split("#")[0];
    if (process.platform === "win32" && /^\/[A-Za-z]:/.test(root)) root = root.slice(1);
    out.push({ name: x.name || path.basename(root), root });
  }
  return out;
}
// ============ THE ROUTE BELOW THE FLOOR: Browser.load_item (docs/library.md 4) ============
// Live < 11.3.25 / 12.0.5: load_item into highlighted_clip_slot. The file must sit under a Place, the User Library or the project folder.
let liveProjectDir;                                                   // dirname of Song.file_path, read once per connect (undefined = not read yet)
let liveSongFile = "";                                                // Song.file_path itself, re-read by every setup(); "" = the set was never saved
let browserRootsCache = { at: 0, roots: [], json: "" };
async function liveBrowserRoots({ fresh = false } = {}) {
  if (!ableton || !liveConnected) return [];
  if (!fresh && Date.now() - browserRootsCache.at < 10000) return browserRootsCache.roots;
  const roots = (await liveBrowserFolders()).map((f) => ({ prop: "user_folders", name: f.name, root: f.root }));
  const lib = detectUserLibrary(); if (lib && lib.dir && lib.exists) roots.push({ prop: "user_library", name: lib.name || "User Library", root: lib.dir });
  if (liveProjectDir === undefined) { const fp = await ableton.song.get("file_path").catch(() => null); liveProjectDir = typeof fp === "string" && fp ? path.dirname(fp) : null; }
  if (liveProjectDir) roots.push({ prop: "current_project", name: "Current Project", root: liveProjectDir });
  const json = JSON.stringify(roots), changed = json !== browserRootsCache.json;
  browserRootsCache = { at: Date.now(), roots, json };
  if (changed) pushLiveCaps();                                         // a Place added in Live while the app runs reaches the Library's greying
  return roots;
}
function liveVersionStr(v) { return v && Number.isFinite(v.major) ? `${v.major}.${v.minor || 0}.${v.bugfix || 0}` : null; }
// What THIS Live can do with a disk file (WS "livecaps", GET /api/livecaps); roots travel only below the floor.
async function liveCaps() {
  const createClip = liveVersionOk(liveVersion);
  return { version: liveVersion, versionStr: liveVersionStr(liveVersion), createClip, roots: createClip ? [] : await liveBrowserRoots(), msg: createClip ? null : noRouteMsg(liveVersion), ci: pathCaseInsensitive(), pretend: !!LIVE_VERSION_OVERRIDE };
}
function pushLiveCaps(ws = null) { liveCaps().then((c) => { const msg = JSON.stringify({ t: "livecaps", ...c }); if (ws) { try { ws.send(msg); } catch {} } else for (const w of wsClients) { try { w.send(msg); } catch {} } }).catch(() => {}); }
// FOLDER items cached by path; the FILE level is read fresh and verified by file_path, so a stale handle only costs a re-walk.
const browserFolderCache = new Map();                                 // absolute folder path (samePath-normalized) -> BrowserItem
const folderCacheKey = (p) => (process.platform === "win32" || process.platform === "darwin" ? String(p).replace(/\\/g, "/").toLowerCase() : String(p));
function placeRootOf(it) { const x = (it && it.raw) || it || {}; const m = /^userfolder:(.*)$/.exec(String(x.uri || "")); if (!m) return null; let r = m[1]; try { r = decodeURIComponent(r); } catch {} r = r.split("#")[0]; if (process.platform === "win32" && /^\/[A-Za-z]:/.test(r)) r = r.slice(1); return r; }
async function browserFindFile(route) {
  const folders = route.segments.slice(0, -1), fileName = route.segments[route.segments.length - 1];
  const folderPath = (n) => path.join(route.root, ...folders.slice(0, n));
  // Windows only: an m4a message names the conversion as well as the indexer (docs/audio-formats.md 8).
  const m4aOnWindows = (name) => process.platform === "win32" && /\.(m4a|mp4)$/i.test(name);
  const notFound = (name, where) => new Error(`Live's browser does not list "${name}" under ${where} - `
    + (m4aOnWindows(name) ? "a Live that cannot import m4a/mp4 does not show those files at all, so converting it to wav, aiff or flac is the way in; otherwise Live may still be indexing it"
      : "Live may still be indexing it, or the Place is not the folder the Library uses"));
  const walk = async (useCache) => {
    let items = null, n = folders.length, usedCache = false;
    if (useCache) for (; n >= 0; n--) {                              // the deepest cached ancestor (n = 0 is the Place item itself)
      const it = browserFolderCache.get(folderCacheKey(folderPath(n)));
      if (!it) continue;
      try { items = await it.get("children"); usedCache = true; break; } catch { browserFolderCache.delete(folderCacheKey(folderPath(n))); }
    }
    if (!items) {
      n = 0;
      let top = await ableton.application.browser.get(route.prop); top = Array.isArray(top) ? top : [top];
      if (route.prop === "user_folders") {                           // the Place item is level 0; the User Library and the project ARE the listing
        const place = top.find((it) => samePath(placeRootOf(it), route.root));
        if (!place) throw new Error(`Live's browser has no Place at ${route.root}`);
        browserFolderCache.set(folderCacheKey(route.root), place);
        items = await place.get("children");
      } else items = top;
    }
    for (let k = n; k < folders.length; k++) {
      const it = matchChild(items, folders[k]);
      if (!it) throw Object.assign(notFound(folders[k], folderPath(k)), { usedCache });
      browserFolderCache.set(folderCacheKey(folderPath(k + 1)), it);
      items = await it.get("children");
    }
    const file = matchChild(items, fileName);
    if (!file) throw Object.assign(notFound(fileName, folderPath(folders.length)), { usedCache });
    return file;
  };
  try { return await walk(true); }
  catch (e) {
    if (!e.usedCache) throw e;
    for (const k of [...browserFolderCache.keys()]) if (k.startsWith(folderCacheKey(route.root))) browserFolderCache.delete(k);   // stale under this root: once more, fresh
    return walk(false);
  }
}
// THE ONE CREATE for every disk file (load, Prepare, Add to set); the browser route verifies file_path so a stale walk never lands another file.
async function createDiskClip(slot, file, { route = null } = {}) {
  if (!route || route.route === "none") {
    route = diskRoute({ liveVersion, file, roots: liveVersionOk(liveVersion) ? [] : await liveBrowserRoots() });
    if (route.route === "none") route = diskRoute({ liveVersion, file, roots: await liveBrowserRoots({ fresh: true }) });   // a Place added in Live since the cache: one fresh read before refusing
    if (route.route === "none") throw new Error(route.msg);
  }
  const t0 = performance.now();
  let walkMs = 0;
  if (route.route === "create") {
    try { await undoStep(() => slot.sendCommand("create_audio_clip", [file])); } catch (e) { throw new Error(createErrorMsg(e && e.message, file)); }
  } else {
    const [item, prev] = await Promise.all([browserFindFile(route), ableton.song.view.get("highlighted_clip_slot").catch(() => null)]);
    walkMs = Math.round(performance.now() - t0);
    const prevId = prev && prev.raw && prev.raw.id;
    await ableton.song.view.set("highlighted_clip_slot", slot.raw.id);
    try { await undoStep(() => ableton.application.browser.loadItem(item)); }
    catch (e) { throw new Error(createErrorMsg(e && e.message, file)); }
    finally { if (prevId && prevId !== slot.raw.id) ableton.song.view.set("highlighted_clip_slot", prevId).catch(() => {}); }
  }
  const clip = await slot.get("clip").catch(() => null);
  if (!clip) throw new Error(`Live created no clip for ${path.basename(file)}`);
  if (route.route === "browser") {
    const got = await clip.get("file_path").catch(() => null);
    if (!samePath(got, file)) {                                        // a stale browser handle landed another file: undo, forget the cache, say so
      try { await undoStep(() => slot.deleteClip()); } catch {}
      for (const k of [...browserFolderCache.keys()]) if (k.startsWith(folderCacheKey(route.root))) browserFolderCache.delete(k);
      throw new Error(`Live's browser loaded a different file (${path.basename(String(got || "?"))}) - try again`);
    }
  } else { try { await clip.get("length"); } catch {} }               // barrier: the clip is materialized before anything reads its grid
  return { clip, route: route.route, walkMs, ms: Math.round(performance.now() - t0) };
}

// DJ_SWEEP_DRYRUN=1: the sweep logs what it would delete and deletes nothing.
const SWEEP_DRYRUN = process.env.DJ_SWEEP_DRYRUN === "1";
// A disk-created clip is not deleted this soon: Live writes the .asd 4-11 s later and a delete then blocks Live up to 0.9 s (docs/history/library.md 8).
const SWEEP_DISK_MIN_AGE_MS = 15000;
let sweepTimer = null;
// Debounced: a flurry of loads coalesces into one (idempotent) sweep.
function scheduleSweep(delay = 700) {
  clearTimeout(sweepTimer);
  sweepTimer = setTimeout(() => { sweepTimer = null; sweepLeftovers().catch((e) => console.error("sweep:", e.message)); }, delay);
}

// Every occupied cell: count = file -> clips holding it; clipAt = "ti:si" -> { file, slot, id }. Shared with reindexCopies.
async function walkSetCells(tracks) {
  const count = new Map(), clipAt = new Map();
  await Promise.all(tracks.map(async (t, ti) => {
    if (await t.get("is_foldable").catch(() => false)) return;
    const slots = await t.get("clip_slots").catch(() => []);
    const has = await Promise.all(slots.map((s) => (s ? s.get("has_clip").catch(() => false) : false)));
    const idxs = []; for (let si = 0; si < slots.length; si++) if (has[si]) idxs.push(si);
    const clips = await Promise.all(idxs.map((si) => slots[si].get("clip").catch(() => null)));
    const fps = await Promise.all(clips.map((c) => (c ? c.get("file_path").catch(() => null) : null)));
    idxs.forEach((si, k) => { const file = fps[k]; if (!file) return; count.set(file, (count.get(file) || 0) + 1); clipAt.set(`${ti}:${si}`, { file, slot: slots[si], id: (clips[k] && clips[k].raw && clips[k].raw.id) || null }); });
  }));
  return { count, clipAt };
}
// A COPY IS FOLLOWED BY ITS CLIP, not its cell: a scene/track move in Live shifts cells (docs/library.md 4). Returns records moved.
let copiesShiftedAt = 0;   // when Live last reported a track or scene change: a record made before it cannot learn its clip from its cell
function followCopies(clipAt) {
  const byId = new Map();
  for (const [k, c] of clipAt) if (c.id) byId.set(c.id, k);
  // Planned, then applied at once (one-at-a-time moves blocked on neighbours). A non-disk copy learns its clip from its cell only before any track/scene change.
  const next = new Map();
  let moved = 0, dropped = 0;
  for (const [key, rec] of appCopies) {
    let at = key;
    if (rec && typeof rec === "object") {
      if (rec.clipId) { const k = byId.get(rec.clipId); if (k) at = k; else { dropped++; continue; } }   // our clip is gone (deleted by hand): the record goes with it, never downgraded to "whatever sits in that cell"
      else if ((rec.at || 0) >= copiesShiftedAt) { const cur = clipAt.get(key); if (cur && cur.id && cur.file === rec.file) rec.clipId = cur.id; }   // >=: a record from the last session (at 0) learns its clip on the first walk
    }
    if (next.has(at)) { const held = next.get(at), idAt = (clipAt.get(at) || {}).id; if (held && held.clipId && held.clipId === idAt) continue; }   // two records for one cell: the one whose clip is there keeps it
    if (at !== key) moved++;
    next.set(at, rec);
  }
  appCopies.clear();
  for (const [k, r] of next) appCopies.set(k, r);
  if (moved) console.log("[sweep] " + moved + " app cop" + (moved === 1 ? "y" : "ies") + " followed to a new cell (a scene or track moved in Live)");
  if (dropped) console.log(`[sweep] ${dropped} app cop${dropped === 1 ? "y" : "ies"} deleted by hand - forgotten`);
  if (moved || dropped) saveDiskCopies();
  return moved;
}
// A scene or track change shifts cells without a load: re-file the copies now (a walk, never a delete).
async function reindexCopies() {
  if (!appCopies.size || !ableton || !liveConnected) return 0;
  const { clipAt } = await walkSetCells(await ableton.song.get("tracks"));
  const moved = followCopies(clipAt);
  if (moved && library) library.invalidate();
  return moved;
}
let reindexT = null;
function reindexCopiesSoon(ms = 600) { clearTimeout(reindexT); reindexT = setTimeout(() => { reindexT = null; reindexCopies().catch((e) => console.error("copies reindex:", e.message)); }, ms); }

// THE CLEAN-UP HALF of the load model: delete ONLY clips the app created (appCopies), never a user's clip. Removed only when not active, the cell still holds that exact file, and it is not the last copy. Idempotent.
async function sweepLeftovers() {
  if (!appCopies.size) return 0;                            // we created nothing this session -> nothing of OURS to clean
  if (deckCtx.some((c) => c && c.loading)) { scheduleSweep(); return 0; }   // a load writes copies into these cells now: never judge them from a snapshot taken under it
  if (rescanKeep) { scheduleSweep(); return 0; }              // a rebuild runs: its decks are half there, and what they hold is not known yet
  const t0 = Date.now();
  const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
  const { count, clipAt } = await walkSetCells(tracks);
  followCopies(clipAt);                                     // a copy a scene or track move shifted is filed under its cell now, before any verdict
  // active = on a deck; keyed by LIVE TRACK index (ctx.trackIdx), never deck index.
  const active = new Map();                                 // cell -> "stem" | "plain": a plain deck that kept a dissolved stem deck's row holds its fill, never plays it
  for (let d = 0; d < deckCtx.length; d++) {
    const ctx = deckCtx[d]; if (!ctx || !ctx.track) continue;
    const playingNow = await ctx.track.get("playing_slot_index").catch(() => ctx.playingSlotIdx);
    for (const ti of deckTrackIdxs(ctx)) for (const si of [ctx.boundSlotIdx, ctx.playingSlotIdx, ctx.loadedSlotIdx, playingNow]) if (si != null && si >= 0) active.set(`${ti}:${si}`, ctx.stems ? "stem" : "plain");
  }
  for (const [key, rec] of appCopies) if (rec && rec.fill && clipAt.get(key) && clipAt.get(key).file === rec.file) count.set(rec.file, (count.get(rec.file) || 1) - 1);   // a silent fill is no copy of the song: "the last copy" counts without it
  let removed = 0, young = false;
  for (const [key, rec] of [...appCopies]) {                // snapshot the entries: we mutate appCopies inside the loop
    if (appCopies.get(key) !== rec || (rec && rec.at >= t0)) continue;   // filed after the cells were read (a load ran beside the sweep): the snapshot knows nothing of it
    if (deckCtx.some((c) => c && c.loading)) { scheduleSweep(); break; }
    const recFile = typeof rec === "string" ? rec : rec.file;
    const cur = clipAt.get(key);
    if (!cur || cur.file !== recFile) { appCopies.delete(key); if (rec && rec.origin === "disk") saveDiskCopies(); continue; }   // slot emptied / now holds a different clip -> not ours anymore
    if (rec && rec.clipId && cur.id && cur.id !== rec.clipId) continue;   // the cell holds ANOTHER clip of this file (ours moved and could not be re-filed): never delete on a cell alone
    // Verdict in disk-load.js sweepVerdict: a set duplicate that is the last copy stays; a disk copy is disposable (the file is the source).
    const v = sweepVerdict({ origin: typeof rec === "string" ? "dup" : rec.origin, active: active.get(key) || false, count: count.get(recFile) || 0, ageMs: rec && rec.at ? Date.now() - rec.at : Infinity, minDiskAgeMs: SWEEP_DISK_MIN_AGE_MS, fill: !!(rec && rec.fill) });
    if (v === "keep-young") { young = true; continue; }
    if (v !== "remove") continue;
    if (SWEEP_DRYRUN) { console.log(`[sweep DRY] would remove ${recFile.split("/").pop()} @ ${key}`); removed++; continue; }
    const now = await cur.slot.get("clip").catch(() => null);   // the cell read FRESH: a load may have put a new clip there since the walk
    if (!now || (cur.id && now.raw && now.raw.id !== cur.id) || appCopies.get(key) !== rec) continue;
    try { await undoStep(() => cur.slot.deleteClip()); appCopies.delete(key); count.set(recFile, count.get(recFile) - 1); removed++; if (rec && rec.origin === "disk") saveDiskCopies(); }
    catch (e) { console.error(`[sweep] ${key}:`, e.message); }
  }
  if (removed) { console.log(`[sweep] ${SWEEP_DRYRUN ? "DRY-RUN would remove" : "removed"} ${removed} spent performance copy/copies`); if (!SWEEP_DRYRUN && library) library.invalidate(); }
  if (young) scheduleSweep(SWEEP_DISK_MIN_AGE_MS + 300);   // a disk copy still inside Live's analysis window: come back for it
  return removed;
}

// ============ Pre-analyze library (ADDITIVE: reads only, never touches the load/transport path) ============
// Caches each source clip's waveform under the EXACT key buildDeck computes, so a load is a cache hit. Sequential, per-file try/catch.
let analyzeRunning = false;       // guard against concurrent runs
let analyzeCancel = false;        // set by the WS "analyze.cancel"; checked before each track
let analyzeAuto = false;          // the current run is the BACKGROUND auto-analyze (it yields to user gestures)

// A user gesture (drop-warp, Apply, Complex Pro, Re-analyze) cancels the background auto-analyze and waits one file; a MANUAL Analyze is never yielded. Returns "may I proceed".
async function yieldAutoAnalyze() {
  if (!analyzeRunning) return true;
  if (!analyzeAuto) return false;
  analyzeCancel = true;
  const t0 = Date.now();
  while (analyzeRunning && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 250));
  if (!analyzeRunning && library) maybeAutoAnalyze(library.get().tracks || []);
  return !analyzeRunning;
}

// (filePath, sourceClip) for every loadable audio clip, the same clips the Library lists; SKIPS appCopies (a deck copy can carry a moved start_marker).
async function enumerateLibraryClips() {
  const tracks = await ableton.song.get("tracks");
  // Parallel walk (tracks fan out, cells chain); dedup order track-major, scene-minor.
  const perTrack = await Promise.all(tracks.map(async (t, ti) => {
    if (await t.get("is_foldable").catch(() => false)) return null;
    const slots = await t.get("clip_slots").catch(() => []);
    const has = await Promise.all(slots.map((s) => (s ? s.get("has_clip").catch(() => false) : false)));
    const cells = [];
    for (let si = 0; si < slots.length; si++) {
      if (!has[si]) continue;
      if (appCopies.has(`${ti}:${si}`)) continue;            // our own performance duplicate -> skip; the source is keyed instead
      cells.push((async () => {
        const clip = await slots[si].get("clip").catch(() => null);
        if (!clip || !(await clip.get("is_audio_clip").catch(() => false))) return null;
        const file = await clip.get("file_path").catch(() => null);
        return file ? { file, clip } : null;
      })());
    }
    return Promise.all(cells);
  }));
  const byFile = new Map();                                  // filePath -> first SOURCE clip seen (dedup)
  for (const cells of perTrack) {
    if (!cells) continue;
    for (const c of cells) { if (c && !byFile.has(c.file)) byFile.set(c.file, c.clip); }
  }
  return [...byFile.entries()].map(([filePath, clip]) => ({ filePath, clip }));
}

// ONE source clip's {warpMarkers, beat0, totalBeats} through the SHARED renderGeometry, so the key never drifts from buildDeck's.
async function clipAnalysisGeometry(clip, pre = {}) {
  // `pre`: props the caller already read from this clip (warp_markers is the biggest read); only missing ones are fetched.
  const has = (k) => pre[k] !== undefined;
  const [filePath, lengthBeats, startMarkerR, loopStartR, loopEndR, endMarkerR, sigNumR, loopingR, warpRaw, warpingR, sampleLenR, sampleRateR] = await Promise.all([
    has("filePath") ? pre.filePath : clip.get("file_path"),
    has("lengthBeats") ? pre.lengthBeats : clip.get("length"),
    clip.get("start_marker").catch(() => null),
    clip.get("loop_start").catch(() => null),
    clip.get("loop_end").catch(() => null),
    clip.get("end_marker").catch(() => null),
    clip.get("signature_numerator").catch(() => 4),
    clip.get("looping").catch(() => true),
    has("warpMarkers") ? pre.warpMarkers : clip.get("warp_markers").catch(() => []),
    has("warping") ? pre.warping : clip.get("warping").catch(() => null),
    clip.get("sample_length").catch(() => null),                                // same audio-end input buildDeck feeds renderGeometry, or the key drifts on a stale end_marker
    clip.get("sample_rate").catch(() => null),
  ]);
  // Resolve the raw fields as a fresh buildDeck does, then derive the range through renderGeometry.
  const startMarker = startMarkerR != null ? startMarkerR : 0;
  const loopStart = loopStartR != null ? loopStartR : 0;
  const loopEnd = loopEndR != null ? loopEndR : ((loopStart || 0) + (lengthBeats || 1));
  const endMarker = endMarkerR != null ? endMarkerR : loopEnd;
  const sigNum = sigNumR, looping = loopingR;
  const warpMarkers = warpRaw || [];
  const { beat0, totalBeats } = renderGeometry({
    startMarker, loopStart, loopEnd, endMarker, lengthBeats, sigNum, looping,
    dj: null,                                               // a source clip carries no active DJ loop (djLoop lives on deckCtx, not the clip)
    warpMarkers, warping: warpingR, spbFallback: 60 / (live.tempo || 120),   // same full-range pin as buildDeck - the analysis key must not drift between the two callers
    sampleSecs: (sampleLenR > 0 && sampleRateR > 0) ? sampleLenR / sampleRateR : null,
  });
  return { filePath, warpMarkers, beat0, totalBeats, warping: warpingR };
}

// Status-dot probe: is THIS clip's CURRENT warp cached (exact analysisKey, so a re-warp greys the dot)? Any failure -> false.
async function isWarpAnalyzed(clip, pre) {
  if (!ANALYSIS_CACHE || !clip) return false;
  try {
    const geo = await clipAnalysisGeometry(clip, pre);
    const st = await fs.promises.stat(geo.filePath);
    const key = analysisKeyFor({ filePath: geo.filePath, size: st.size, warpMarkers: geo.warpMarkers, beat0: geo.beat0, totalBeats: geo.totalBeats, warping: geo.warping });
    return !!(key && await hasAnalysis(key));
  } catch { return false; }
}

// ONE file's cache-ensure (in-order pass and 1-ahead prefetch): same key bundle as buildDeck, so a hit here is a hit on load.
async function ensureFileCached({ filePath, clip }, force) {
  const geo = await clipAnalysisGeometry(clip);
  const st = await fs.promises.stat(geo.filePath);
  const key = analysisKeyFor({ filePath: geo.filePath, size: st.size, warpMarkers: geo.warpMarkers, beat0: geo.beat0, totalBeats: geo.totalBeats, warping: geo.warping });
  if (!force && key && await hasAnalysis(key)) { diag.recordAnalysis({ file: geo.filePath, source: "library", cached: true }); return { state: "skipped" }; }   // cheap existence check; a corrupt entry self-heals on the next real load
  const res = await runAnalysis({ filePath: geo.filePath, warpMarkers: geo.warpMarkers, beat0: geo.beat0, totalBeats: geo.totalBeats, opts: { ...analysisOpts(), warping: geo.warping } });   // worker thread (off the event loop)
  noteFp(geo.filePath, res.fp);
  diag.recordAnalysis({ file: geo.filePath, source: "library", cached: false, worker: res.workerMs != null, workerMs: res.workerMs, ...(res.t || {}) });
  if (key) await setAnalysis(key, { ...res.pab, fp: res.fp });
  return { state: "done" };
}

// KEY DETECTION (pref keyDetect): fills only blank keys (tags and edits win), stored per file mtime-keyed incl. null results. `force` = Re-analyze. docs/key-detect.md
async function maybeDetectKey(filePath, force = false) {
  if (!appPrefs.keyDetect || !library || !filePath) return null;
  let mtime = 0; try { mtime = (await fs.promises.stat(filePath)).mtimeMs; } catch {}
  // The tag check reads readKey's cache first (saves a ~20-80 ms metadata parse per keyless load); cold callers fall back to readFileMeta.
  const kc = keyCache.get(filePath);
  const hasTagKey = kc && kc.mtime === mtime ? !!(kc.info && kc.info.key) : !!(await readFileMeta(filePath)).key;
  if (hasTagKey) return null;                                 // the file's own tag key wins - nothing to detect
  if (!library.keyAutoNeeded(filePath, mtime, force)) return null;
  const r = await runKey({ filePath });
  if (r && r.fp) noteFp(filePath, r.fp);
  library.setKeyAuto(filePath, { cam: (r && r.camelot) || null, conf: (r && r.conf) || 0, mtime });
  pushLibStatus(filePath, {});                                // re-fold + broadcast -> the Key cell fills in live
  return r && r.camelot ? r : null;
}

// LOUDNESS step (pref autoGain): measure off the warm decode; a bound NON-playing deck gets the correction too.
async function maybeMeasureLoud(filePath, force = false) {
  if (!appPrefs.autoGain || !filePath) return null;
  if (!force && await freshLoud(filePath)) return null;
  // Applies only to an app-loaded (gainWant), non-playing deck, tested at MEASURE-LANDING time (the op may land seconds after firing).
  const p = ensureLoudness(filePath, null);
  return p.then((entry) => {
    if (!entry || entry.lufs == null) return entry;
    const bound = decks.findIndex((d, i) => d && !d.empty && d.file === filePath && !(live.playing && live.playing[i]) && deckCtx[i] && deckCtx[i].gainWant === filePath);
    if (bound >= 0 && deckCtx[bound].clip) applyDeckGain(bound, deckCtx[bound].clip, filePath, deckCtx[bound]).catch(() => {});
    return entry;
  });
}

// ANALYZE OVER DISK ROWS (docs/library.md 5): grid from store or detection recorded as CONFIRMED, waveform cached against the PREDICTED created-clip geometry. Returns { state, grid }.
function diskRowsForAnalyze(files) {
  const lib = library && library.get(); const rows = lib && Array.isArray(lib.tracks) ? lib.tracks : [];
  const want = Array.isArray(files) && files.length ? new Set(files) : null;
  const ok = (r) => r && r.source === "disk" && r.file && r.avail === "ok" && !(r.status && r.status.missing);
  const out = rows.filter((r) => ok(r) && (!want || want.has(r.file))).map((r) => r.file);
  // a SAMPLE or any file not in the merged list resolves through its catalog (library.diskRowFor)
  if (want && library && library.diskRowFor) { const have = new Set(out); for (const f of want) if (!have.has(f)) { const r = library.diskRowFor(f); if (ok(r)) out.push(f); } }
  return out;
}
async function diskLength(file) {                                      // Live's sample length + rate off the warm decode (a tiny worker ack; main-thread only when the pool is off)
  const w = await runWarm({ filePath: file }) || await (await import("./decode-analyze.js")).warmFileDecode({ filePath: file });
  return w && w.liveFrames > 0 && w.sr > 0 ? { liveFrames: w.liveFrames, sr: w.sr } : null;
}
async function ensureDiskCached(file, force) {
  let targets, bucket, lf = null;
  const prior = gridEntryFor(file);
  if (!force && prior && prior[1].confirmedAt && prior[1].markers && prior[1].markers.length && gridTrusted(prior[1])) {
    targets = targetsFromStored(prior[1].markers, prior[1].bpm);
    bucket = prior[1].review ? "review" : "ok";
  } else {
    let det;
    try { det = force ? await detectFileFlat(file) : await detectAhead(file); }
    catch (e) {
      if (e && e.reason === "no-tempo") { console.log(`[analyze] ${path.basename(file)}: no tempo found - the load plays it unwarped`); return { state: "failed", grid: "failed", err: e }; }
      throw e;
    }
    targets = det.targets;
    if (det.fp) storeFlatGrid({ fp: det.fp, file, targets, bpm: det.bpm, confident: det.confident, reason: "analyze" });
    bucket = det.confident ? "ok" : "review";
    if (det.liveFrames > 0 && det.sr > 0) lf = { liveFrames: det.liveFrames, sr: det.sr };
  }
  if (!lf) lf = await diskLength(file);
  if (!lf) return { state: "failed", grid: bucket, err: new Error("no decode") };
  const g = predictCreatedClipGeometry({ sampleSecs: lf.liveFrames / lf.sr, targets, spbFallback: 60 / (live.tempo || 120) });
  if (!g) return { state: "failed", grid: bucket, err: new Error("no geometry") };
  const st = await fs.promises.stat(file);
  const key = analysisKeyFor({ filePath: file, size: st.size, warpMarkers: g.warpMarkers, beat0: g.beat0, totalBeats: g.totalBeats, warping: true });
  if (!force && key && await hasAnalysis(key)) { diag.recordAnalysis({ file, source: "library-disk", cached: true }); return { state: "skipped", grid: bucket }; }
  const res = await runAnalysis({ filePath: file, warpMarkers: g.warpMarkers, beat0: g.beat0, totalBeats: g.totalBeats, opts: { ...analysisOpts(), warping: true } });
  noteFp(file, res.fp);
  diag.recordAnalysis({ file, source: "library-disk", cached: false, worker: res.workerMs != null, workerMs: res.workerMs, ...(res.t || {}) });
  if (key) await setAnalysis(key, { ...res.pab, fp: res.fp });
  return { state: "done", grid: bucket };
}

// ONE Analyze = decode + cache the waveform, then classify the beatgrid (shared decode). `files` scopes; opts.force = Re-analyze; opts.auto = background run.
async function analyzeLibrary(files, { force = false, auto = false, liveDeferred = 0, liveDeferredWhy = "" } = {}) {
  if (analyzeRunning || prepRunner.busy()) return;           // already running (or a prep run is mid-flight) -> ignore
  analyzeRunning = true; analyzeCancel = false; analyzeAuto = !!auto;
  let done = 0, skipped = 0, failed = 0, total = 0, kd = 0;   // kd = keys detected this run (log-only tally)
  const g = { ok: 0, fix: 0, review: 0, ignored: 0, failed: 0 };   // beatgrid classification tally
  const az = { ...(auto ? { auto: true } : {}), ...(liveDeferred ? { liveDeferred, liveDeferredWhy } : {}) };   // liveDeferred = rows whose Live half waits (why: "playing" | "live"; the activity line says so)
  try {
    let pairs = [];
    try { pairs = await enumerateLibraryClips(); } catch (e) { if (liveConnected) throw e; }   // Live down: the set half is empty, the disk half still runs
    if (Array.isArray(files) && files.length) { const want = new Set(files); pairs = pairs.filter((p) => want.has(p.filePath)); }
    const diskFiles = diskRowsForAnalyze(files);           // rows in a Place with no clip in the set (docs/library.md 5)
    total = pairs.length + diskFiles.length;
    broadcast({ t: "analyze", phase: "start", done, skipped, failed, total, running: true, ...az });
    let ahead = null;                                        // { file, p } - the NEXT file's cache-ensure, already running
    const pendingOps = [];                                   // fired key/loud worker ops, collected after the loop
    for (let k = 0; k < pairs.length; k++) {
      const { filePath, clip } = pairs[k];
      if (analyzeCancel) break;
      const base = filePath ? path.basename(filePath) : "?";
      // Live dropped or wedged mid-run: wait ("waiting") instead of failing every remaining file.
      if (!liveConnected || !(await bridgeHealth.bridgePing())) {
        const w = await bridgeHealth.waitForBridge({ budgetMs: 120000, isCancelled: () => analyzeCancel,
          onWait: (sec) => broadcast({ t: "analyze", phase: "progress", done, skipped, failed, total, current: base, state: "waiting", waitSec: sec, running: true, ...az }) });
        if (!w.ok) break;                                    // cancelled or Live never came back -> end the run (the final broadcast below reports the truth)
      }
      let cached = false;                                    // is this file's waveform cached after this iteration? (skipped or freshly done)
      if (ANALYSIS_CACHE) {
        const prefetched = ahead && ahead.file === filePath ? ahead.p : null;
        ahead = null;
        // 1-AHEAD PREFETCH: the next file's decode overlaps this file's classify (~halves a cold Analyze).
        if (!analyzeCancel && k + 1 < pairs.length) {
          const nf = pairs[k + 1].filePath;
          ahead = { file: nf, p: ensureFileCached(pairs[k + 1], force)
            // A cache-skipped next file whose grid detector will still run: warm its decode on its affinity worker.
            .then((r) => { if (r && r.state === "skipped" && !gridConfirmedTrusted(nf)) runWarm({ filePath: nf }).catch(() => {}); return r; })
            .catch((e) => ({ state: "failed", err: e })) };
        }
        let r = prefetched ? await prefetched : await ensureFileCached(pairs[k], force).catch((e) => ({ state: "failed", err: e }));
        if (r.state === "failed" && prefetched) r = await ensureFileCached(pairs[k], force).catch((e) => ({ state: "failed", err: e }));   // a prefetch that died on a bridge blip gets one in-order retry
        if (r.state === "failed") {
          failed++; console.error(`[analyze] ${base}: ${r.err && (r.err.code || r.err.message)}`);   // bad / missing / undecodable file -> count + keep going
          if (r.err && r.err.code === "ENOENT") pushLibStatus(filePath, { missing: true });   // moved/deleted -> the row says "File not found" instead of a generic failure
        }
        else { if (r.state === "skipped") skipped++; else done++; cached = true; }
      }
      let gridBucket = null;                                 // beatgrid classify (read-only; skips the detector when the stored grid still matches, unless force)
      // skip once cancelling (a drop-warp's yield must not wait out a detector run)
      if (!analyzeCancel) {
        try {
          gridBucket = await classifyClipGrid(filePath, clip, force);
          g[gridBucket === "proposed" ? "fix" : gridBucket] = (g[gridBucket === "proposed" ? "fix" : gridBucket] || 0) + 1;
        } catch (e) {
          g.failed++;
          console.error(`[analyze] grid ${base}: ${e && (e.code || e.message)}`);
        }
      }
      // key + loudness: FIRED into the pool, collected after the loop, never awaited in this file's slot.
      if (!analyzeCancel) {
        pendingOps.push(maybeDetectKey(filePath, force).then((r) => { if (r) kd++; })
          .catch((e) => console.error(`[analyze] key ${base}: ${e && (e.code || e.message)}`)));
        pendingOps.push(maybeMeasureLoud(filePath, force)
          .catch((e) => console.error(`[analyze] loudness ${base}: ${e && (e.code || e.message)}`)));
      }
      // `file` + `cached` flip just this row's dot live; `grid` = classify bucket; `hash` = the Library's path-hash.
      broadcast({ t: "analyze", phase: "progress", done, skipped, failed, total, current: base, file: filePath || null, cached, grid: gridBucket, g, hash: cached && filePath ? pathHashOf(filePath) : null, running: true, ...az });
    }
    // THE DISK HALF, after the set rows so the bridge-gated part goes first.
    for (const filePath of diskFiles) {
      if (analyzeCancel) break;
      const base = path.basename(filePath);
      let cached = false, gridBucket = null;
      try {
        const r = await ensureDiskCached(filePath, force);
        if (r.state === "failed") { failed++; console.error(`[analyze] ${base}: ${r.err && (r.err.code || r.err.message)}`); if (r.err && r.err.code === "ENOENT") pushLibStatus(filePath, { missing: true }); }
        else { if (r.state === "skipped") skipped++; else done++; cached = true; }
        gridBucket = r.grid;
        if (gridBucket) g[gridBucket] = (g[gridBucket] || 0) + 1;
        if (cached) pushLibStatus(filePath, { cached: true });   // the disk row re-folds: analyzed + the grid it now holds
      } catch (e) {
        failed++; g.failed++; console.error(`[analyze] ${base}: ${e && (e.code || e.message)}`);
      }
      if (!analyzeCancel) {
        pendingOps.push(maybeDetectKey(filePath, force).then((r) => { if (r) kd++; }).catch((e) => console.error(`[analyze] key ${base}: ${e && (e.code || e.message)}`)));
        pendingOps.push(maybeMeasureLoud(filePath, force).catch((e) => console.error(`[analyze] loudness ${base}: ${e && (e.code || e.message)}`)));
      }
      broadcast({ t: "analyze", phase: "progress", done, skipped, failed, total, current: base, file: filePath, cached, grid: gridBucket, g, hash: cached ? pathHashOf(filePath) : null, running: true, ...az });
    }
    // Collect fired key/loud ops before the final tally; a CANCELLED run does not wait (stragglers store their own results).
    if (pendingOps.length && !analyzeCancel) await Promise.all(pendingOps);
    // THE RUN RECONCILES WHAT IT WAS ASKED FOR (docs/library.md 5): scoped rows re-fold into the final message.
    const rows = library && library.reconcile ? library.reconcile(files) : [];
    const stuck = rows.filter((u) => u.status && u.status.needsPrep && !liveHalfDeferred.has(u.file));
    if (stuck.length) console.log(`[analyze] still not ready after the run: ${stuck.length} - ${stuck.slice(0, 3).map((u) => `"${path.basename(u.file)}" (${u.status.analyzed ? "waveform cached" : "no waveform"}, live=${u.status.liveHalf || "?"})`).join(", ")}${stuck.length > 3 ? ", ..." : ""}`);
    const proposals = pendingWorkCount();
    broadcast({ t: "analyze", phase: analyzeCancel ? "cancelled" : "done", done, skipped, failed, total, g, proposals, detail: pendingWorkDetail(), ...(rows.length ? { rows, stuck: stuck.length } : {}), running: false, ...az });
    console.log(`[analyze] ${analyzeCancel ? "cancelled" : "done"}: ${done} analyzed, ${skipped} already cached, ${failed} failed of ${total}; grids: ${JSON.stringify(g)}, ${proposals} fix(es) pending${kd ? `, ${kd} key(s) detected` : ""}`);
    diag.event("info", "grid", `library analyze: ${JSON.stringify(g)}, proposals=${proposals}`);
    for (let i = 0; i < decks.length; i++) {                 // refresh deck pads' grid status chips (a classify may have blessed/proposed a loaded file)
      const ctx = deckCtx[i];
      if (ctx && ctx.cueFp && decks[i] && !decks[i].empty && ctx.clip) {
        try { const mm = await ctx.clip.get("warp_markers"); decks[i].grid = gridStatusFor(ctx.cueFp, mm); broadcast({ t: "grid", index: i, grid: decks[i].grid }); } catch {}
      }
    }
  } catch (e) {
    console.error("[analyze] run failed:", e && e.message);
    broadcast({ t: "analyze", phase: "done", done, skipped, failed, total, g, running: false, ...az });   // never leave the UI stuck on "running"
  } finally {
    analyzeRunning = false; analyzeCancel = false; analyzeAuto = false;
  }
}

// Re-analyze (row right-click): purge cache entries, drop sticky ignores, force-Analyze. Stored grids are never deleted.
async function analyzeFresh(files, ws = null) {
  if (!Array.isArray(files) || !files.length) return;
  if (prepRunner.busy() || analyzeLiveHalfOn || !(await yieldAutoAnalyze())) { const m = { t: "analyze", phase: "refused", msg: "A run is already in progress - re-analyze when it finishes", running: false }; if (ws) { try { ws.send(JSON.stringify(m)); } catch {} } else broadcast(m); return; }   // the Library's own line: the press already set its Analyze button running
  let proForgot = false;
  for (const f of files) {
    try { await clearAnalysisForFile(f); } catch {}
    for (const [k, r] of Object.entries(gridsStore)) if (r && (r.path === f || k === fpIndex[f]) && r.ignored) delete r.ignored;
    const pk = libKey(f, proIgnore); if (proIgnore[pk] != null) { delete proIgnore[pk]; proForgot = true; }   // a fresh look forgets a dismissed Pro suggestion too
    pushLibStatus(f, { cached: false });                     // the dot goes honest-grey until the fresh pass lands
  }
  saveGrids();
  if (proForgot) saveProIgnore();
  await analyzeTracks(files, { force: true });                     // Re-analyze is the REPAIR verb, so it owes the Live half too
  // Also rebuild any LOADED deck on these files: its in-memory geometry can be stale after a grid edit.
  const bound = new Set(files);
  for (let i = 0; i < deckCtx.length; i++) {
    const ctx = deckCtx[i];
    if (ctx && ctx.cuePath && bound.has(ctx.cuePath) && decks[i] && !decks[i].empty && !ctx.gridSession)   // never re-broadcast a lane whose grid editor is OPEN (would stomp the live preview)
      try { await rebuildDeck(i); } catch (e) { console.error(`re-analyze deck ${i} rebuild: ${e.message}`); }
  }
  // One-file case: say what the fresh look concluded (an unchanged verdict otherwise reads as "nothing happened").
  if (files.length === 1) {
    const r = (gridEntryFor(files[0]) || [])[1] || {};
    const name = r.name || path.basename(files[0]).replace(/\.[^.]+$/, "");
    const fb = (b) => String(Math.round(b * 100) / 100);
    const p = r.proposal;
    let msg;
    if (p && !p.review && p.bpm > 0) msg = "grid fix found at " + fb(p.bpm) + " BPM - Apply writes it";
    else if (p && p.review && p.bpm > 0) msg = "detection is unsure (best guess " + fb(p.bpm) + " BPM) - check it by ear; the grid is unchanged";
    else if (p && p.review) msg = "tempo detection failed - the grid is unchanged; set it by ear in the grid editor";
    else if (r.confirmedAt) msg = "the grid checks out" + (r.bpm ? " at " + fb(r.bpm) + " BPM" : "") + " - if it still sounds off, edit the grid on a deck";
    else msg = "done - see the track's status dot";
    broadcast({ t: "status", msg: "Re-analyzed \"" + name + "\": " + msg, kind: "hint" });
  }
}

// ---- auto-analyze new tracks (pref autoAnalyze): never-seen rows after a scan; deferred while a deck plays, Live is down or a run is active ----
let autoAnalyzeTimer = null, autoAnalyzeWant = null;
function maybeAutoAnalyze(tracks) {
  if (!appPrefs.autoAnalyze || !ANALYSIS_CACHE) return;
  const want = (tracks || []).filter((t) => t && t.file && t.status && (!t.status.analyzed || !t.status.grid)).map((t) => t.file);   // OR, not AND: a row whose waveform landed but whose grid did not left the candidate set for good
  if (!want.length) { autoAnalyzeWant = null; return; }
  autoAnalyzeWant = want;
  if (!autoAnalyzeTimer) autoAnalyzeTimer = setTimeout(autoAnalyzeTick, 5000);   // a beat after the scan, never during it
}
function autoAnalyzeTick() {
  autoAnalyzeTimer = null;
  const want = autoAnalyzeWant;
  if (!want || !want.length || !appPrefs.autoAnalyze) { autoAnalyzeWant = null; return; }
  if (!liveConnected || analyzeRunning || prepRunner.busy() || (live.playing || []).some(Boolean)) {
    autoAnalyzeTimer = setTimeout(autoAnalyzeTick, 15000);   // busy / playing / Live down -> check again shortly
    return;
  }
  autoAnalyzeWant = null;
  analyzeTracks(want, { auto: true, liveHalf: false });            // the app half alone - see analyzeTracks: this set is every scanned row
}

// ---------- HTTP + WS ----------
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const server = http.createServer((req, res) => {
  // DNS-rebinding guard: reject a non-loopback Host header (empty Host allowed).
  const hostName = (req.headers.host || "").split(":")[0];
  if (hostName && !LOOPBACK_HOSTS.has(hostName)) { res.writeHead(403); res.end(); return; }
  if (req.url === "/api/whoami") {
    // Identity + health probe: the instance lock confirms a recorded PID is really our server.
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ app: "dj-waveforms", pid: process.pid, version: VERSION, bridge: liveConnected, port: PORT }));
    return;
  }
  if (req.url.split("?")[0] === "/api/diagnostics") {
    // Diagnostics report. `?text=1` = copy-paste block, `?census=1` adds the process/temp-file census.
    const q = req.url.includes("?") ? req.url.split("?")[1] : "";
    const wantText = /(?:^|&)text=1/.test(q), wantCensus = wantText || /(?:^|&)census=1/.test(q);
    (async () => {   // self-contained async: keep the top-level request handler synchronous (it isn't async)
      try {
        if (liveConnected) {   // skip the probe when we already know Live is down (it would just burn the timeout)
          let pingMs = null, ok = false;
          try { const t0 = performance.now(); await Promise.race([ableton.internal.get("ping"), new Promise((_, rej) => setTimeout(() => rej(new Error("probe timeout")), 2500))]); pingMs = +(performance.now() - t0).toFixed(1); ok = true; } catch { ok = false; }
          diag.setProbe(pingMs, ok);
        }
        diag.setAnalysisWorker(workerStatus());   // fresh worker health (alive / given-up-to-sync) for the report + findings
        let censusData = null; if (wantCensus) { try { censusData = await diag.census(); } catch {} }
        const liveSnap = { isPlaying: live.isPlaying };
        if (wantText) { res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }); res.end(diag.sanitize(diag.textReport(liveSnap, censusData))); return; }   // sanitize: this text is copied + shared by the user, so strip account name / paths / hostname
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ ...diag.report(liveSnap, censusData), census: censusData }));
      } catch (e) { try { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: String((e && e.message) || e) })); } catch {} }
    })();
    return;
  }
  if (req.url.split("?")[0] === "/api/diagnostics/log") {
    // Download the full append-only JSONL log (the report carries only the in-memory ring).
    fs.promises.readFile(dataPath("diagnostics.log"), "utf8")
      .then((txt) => { res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-disposition": "attachment; filename=djwaveforms-diagnostics.log" }); res.end(diag.sanitize(txt)); })   // sanitize: the user saves + shares this, so strip account name / paths / hostname
      .catch(() => { res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" }); res.end("no diagnostics log yet"); });
    return;
  }
  if (req.method === "POST" && req.url.split("?")[0] === "/api/analysis-cache/clear") {
    // "Clear analysis cache": wipe peaks/bands (cues + library untouched), rescan, grey the dots.
    clearAnalysisCache().then((removed) => {
      diag.event("info", "cache", `analysis cache cleared: ${removed} entries removed`);
      if (library) { try { library.invalidate(); library.scan().catch(() => {}); } catch {} }
      const msg = JSON.stringify({ t: "analyzed-reset" }); for (const ws of wsClients) { try { ws.send(msg); } catch {} }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ ok: true, removed }));
    }).catch((e) => { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) })); });
    return;
  }
  if (req.method === "POST" && req.url.split("?")[0] === "/api/graceful-exit") {
    // Electron calls this right before it kills the server (Windows can't catch SIGTERM): graceful shutdown, no exit.
    // GATED on DJWF_EXIT_TOKEN in a custom header (forces a CORS preflight); closed when the token is unset.
    if (!EXIT_TOKEN || req.headers["x-djwf-exit"] !== EXIT_TOKEN) { res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ ok: false, error: "forbidden" })); return; }
    doGracefulShutdown("graceful-exit").finally(() => { try { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ ok: true })); } catch {} });
    return;
  }
  if (req.url === "/api/decks") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    // decks[] is structural; live transport state is live.playing / live.beat, exposed alongside.
    res.end(JSON.stringify({ version: VERSION, decks: decks.map((d, i) => ({ ...d, ...deckLive(i) })), tempo: live.tempo, trackCount, cueMode, playing: live.playing, beat: live.beat, isPlaying: live.isPlaying }));
    return;
  }
  if (req.url === "/api/livecaps") {                                   // what this Live can do with a file on disk (docs/library.md 4): the harness picks its mode from it
    liveCaps().then((c) => { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(c)); });
    return;
  }
  if (req.url.startsWith("/api/stemcost?")) {                            // the load prompt's consequence lines: what making this deck a stem deck silences (docs/stems.md 1g)
    const i = Number(new URL(req.url, "http://x").searchParams.get("deck")) | 0;
    stemCost(i).catch(() => ({})).then((c) => { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(c)); });
    return;
  }
  if (req.url === "/api/tracks") {
    // the deck's right-click "Live track" menu: every audio track of the set + which deck slot holds it (-1 = none)
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ tracks: liveTrackList(), faders: faderList() }));
    refreshFaderInfo().catch(() => {});                                  // behind the answer: the menu opens at once, a routing change lands for the next open
    return;
  }
  if (req.method === "POST" && req.url === "/api/winbounds") {
    // the app window reports its on-screen position + size; persist it so dev.mjs can restore the window on next launch
    let body = "";
    req.on("data", (d) => { body += d; if (body.length > 1e4) req.destroy(); });
    req.on("end", () => {
      try {
        const b = JSON.parse(body);
        if (["x", "y", "w", "h"].every((k) => typeof b[k] === "number" && isFinite(b[k])) && b.w > 200 && b.h > 200) {
          const runDir = path.join(__dirname, ".run");
          fs.mkdirSync(runDir, { recursive: true });
          fs.writeFileSync(path.join(runDir, "winbounds.json"), JSON.stringify({ x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) }));
        }
      } catch {}
      res.writeHead(204); res.end();
    });
    return;
  }
  if (req.method === "POST" && req.url.split("?")[0] === "/api/reset-settings") {
    // "Reset all settings": UI settings only. cues.json, grids and library.json are KEPT.
    const removed = [];
    const rm = (abs) => { let hit = false; for (const f of [abs, abs + ".bak", abs + ".tmp"]) { try { if (fs.existsSync(f)) { fs.unlinkSync(f); hit = true; } } catch {} } if (hit) removed.push(path.basename(abs)); };
    rm(path.join(__dirname, ".run", "winbounds.json"));   // dev `--app` window position/size (restored by dev.mjs)
    rm(dataPath("window.json"));                           // packaged Electron window settings (also reset live via IPC)
    for (const k of Object.keys(uiStore.data)) delete uiStore.data[k];           // the UI settings (styles, toggles, columns) and this screen's layout
    for (const k of Object.keys(uiLocal.data)) if (k !== "_imported") delete uiLocal.data[k];
    uiStore.save(); uiLocal.save(); removed.push("ui.json", "ui-local.json");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, removed }));
    return;
  }
  if (req.url.split("?")[0] === "/api/colorbands") {
    // colour customizer: set the 3-band crossovers + normalize percentile, recompute the analysis, rebroadcast
    const u = new URL(req.url, "http://localhost");
    const lo = +u.searchParams.get("lo"), mid = +u.searchParams.get("mid"), hi = +u.searchParams.get("hi"), pct = +u.searchParams.get("pct");
    const nLo = lo > 0 ? lo : BAND_LO_HZ, nMid = mid > 0 ? mid : BAND_MID_HZ, nHi = hi > 0 ? hi : BAND_HI_HZ;
    const nPct = pct > 0 ? Math.max(0.5, Math.min(1, pct / 100)) : NORM_PCT;
    const changed = nLo !== BAND_LO_HZ || nMid !== BAND_MID_HZ || nHi !== BAND_HI_HZ || nPct !== NORM_PCT;
    BAND_LO_HZ = nLo; BAND_MID_HZ = nMid; BAND_HI_HZ = nHi; NORM_PCT = nPct;
    if (changed) recomputeAllBands();   // colors.js re-POSTs the same values on every page load: skip the ~0.6-1.8 s/deck recompute when nothing changed
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true, BAND_LO_HZ, BAND_MID_HZ, BAND_HI_HZ, NORM_PCT }));
    return;
  }
  if (req.url.split("?")[0] === "/api/rescan") {
    // re-read Live's track list, rebuild decks, and tell every client to refetch
    (async () => {
      try {
        await rescanTracks();
        for (const ws of wsClients) { try { ws.send(JSON.stringify({ t: "reload" })); } catch {} }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ version: VERSION, trackCount, numDecks: decks.length }));
      } catch (e) { res.writeHead(500); res.end(String(e.message || e)); }
    })();
    return;
  }
  if (req.url.split("?")[0] === "/api/remote-script/status") {
    // is the AbletonJS Remote Script installed/working? (connected => yes, skip the filesystem probe)
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(remoteScript.status(liveConnected)));
    return;
  }
  if (req.method === "POST" && req.url.split("?")[0] === "/api/remote-script/install") {
    // copy the script into Live's Remote Scripts folder; the UI then tells the user to enable it in Live's Preferences
    try {
      const r = remoteScript.installScript();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(r));
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: String(e.message || e) }));
    }
    return;
  }
  // ---- server prefs (the Settings "Warp in Complex Pro" toggle) ----
  if (req.method === "POST" && (req.url.split("?")[0] === "/api/ui" || req.url.split("?")[0] === "/api/ui/import")) {
    const isImport = req.url.split("?")[0] === "/api/ui/import";
    let body = "";
    req.on("data", (d) => { body += d; if (body.length > 2e6) req.destroy(); });
    req.on("end", () => {
      try {
        const m = JSON.parse(body || "{}");
        if (isImport) { uiApply(m, { onlyIfAbsent: true }); uiLocal.data._imported = true; uiLocal.save(); console.log(`[ui] imported ${Object.keys(m).length} browser settings (one-time)`); }
        else { uiApply(m); broadcast({ t: "uiprefs", changes: m }); }
      } catch {}
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end("{}");
    });
    return;
  }
  if (req.url.split("?")[0] === "/api/prefs") {
    if (req.method === "POST") {
      let body = "";
      req.on("data", (d) => { body += d; if (body.length > 1e4) req.destroy(); });
      req.on("end", () => {
        try {
          const m = JSON.parse(body || "{}");
          let dirty = false;
          if (typeof m.warpPro === "boolean") { appPrefs.warpPro = m.warpPro; dirty = true; }
          if (typeof m.autoAnalyze === "boolean") { appPrefs.autoAnalyze = m.autoAnalyze; dirty = true; }
          if (Number.isFinite(m.analysisCacheGB) && m.analysisCacheGB > 0) { appPrefs.analysisCacheGB = Math.min(256, Math.max(0.25, m.analysisCacheGB)); dirty = true; applyCacheBudget(); }
          if (typeof m.cueImmediate === "boolean") { appPrefs.cueImmediate = m.cueImmediate; dirty = true; }
          if (typeof m.stemsResetOnLoad === "boolean") { appPrefs.stemsResetOnLoad = m.stemsResetOnLoad; dirty = true; }
          if (typeof m.autoGain === "boolean" && m.autoGain !== appPrefs.autoGain) {
            appPrefs.autoGain = m.autoGain; dirty = true;
            autoGainPrefFlip(m.autoGain).catch(() => {});   // ON -> level the loaded decks now; OFF -> restore their copies' original gain
          }
          if (dirty) persistPrefs();
        } catch {}
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(appPrefs));
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(appPrefs));
    return;
  }
  // ---- DATA FOLDER (docs/library.md 7): POST copies the stores and RESTARTS (exit 75, not a crash). Refused while a deck plays. Custom header = no cross-origin restart.
  if (req.url.split("?")[0] === "/api/data-folder") {
    if (req.method === "POST") {
      if (req.headers["x-djwf-app"] !== "1") { res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ ok: false, error: "forbidden" })); return; }
      let body = "";
      req.on("data", (d) => { body += d; if (body.length > 1e4) req.destroy(); });
      req.on("end", () => {
        let out;
        try {
          const m = JSON.parse(body || "{}");
          if (live.playing.some(Boolean)) out = { ok: false, error: "Stop every deck first - changing the data folder restarts the app's connection to Live" };
          else out = switchDataFolder(typeof m.dir === "string" && m.dir.trim() ? m.dir.trim() : null, m.mode || null);
        } catch (e) { out = { ok: false, error: e.message || String(e) }; }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(out));
        if (out.ok) {
          diag.event("info", "datafolder", `data folder -> ${out.dir} (${out.adopted ? "adopted" : out.copied.length + " copied"}); restarting`, out);
          setTimeout(() => doGracefulShutdown("datafolder").finally(() => process.exit(DATAFOLDER_RESTART_CODE)), 150);   // let the response leave first
        }
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ ...dataFolderInfo(), stores: storesInfo() }));
    return;
  }
  // BACK UP / RESTORE (docs/history/library.md 9)
  const backupRoute = req.url.split("?")[0];
  if (req.method === "POST" && (backupRoute === "/api/data-backup" || backupRoute === "/api/data-restore")) {
    const send = (code, o) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(o)); };
    if (req.headers["x-djwf-app"] !== "1") return send(403, { ok: false, error: "forbidden" });
    let body = "";
    req.on("data", (d) => { body += d; if (body.length > 1e4) req.destroy(); });
    req.on("end", () => {
      try {
        const m = JSON.parse(body || "{}");
        if (backupRoute === "/api/data-backup") return send(200, { ok: true, ...writeBackup(String(m.dir || "")) });
        const file = resolveBackup(typeof m.file === "string" && m.file ? m.file : typeof m.dir === "string" ? m.dir : "");   // a file, or a folder (its newest backup)
        if (!file) return send(200, { ok: false, error: "No DJ Waveforms backup in that folder" });
        const entries = readBackup(file), stores = entries.map((e) => e.name);
        if (m.dry) return send(200, { ok: true, file, stores });
        if (live.playing.some(Boolean)) return send(200, { ok: false, error: "Stop every deck first - restoring a backup restarts the app's connection to Live" });
        send(200, { ok: true, file, stores });
        diag.event("info", "datafolder", `restore from ${file} (${stores.join(", ")}); restarting`);
        setTimeout(() => doGracefulShutdown("restore").finally(() => { try { applyBackup(entries); } catch (e) { console.error("restore:", e.message); } process.exit(DATAFOLDER_RESTART_CODE); }), 150);
      } catch (e) { send(200, { ok: false, error: e.message || String(e) }); }
    });
    return;
  }
  // ---- DEV-ONLY probe (env DJ_PROBE=1): raw Live access for measuring semantics. Absent in normal runs. ----
  if (process.env.DJ_PROBE === "1" && req.method === "POST" && req.url.split("?")[0] === "/api/probe") {
    let body = "";
    req.on("data", (d) => { body += d; if (body.length > 1e5) req.destroy(); });
    req.on("end", async () => {
      const out = (code, obj) => {                                       // answers ONCE; a result that cannot serialize (a Live object) answers as an error
        if (res.headersSent) return;
        let txt; try { txt = JSON.stringify(obj); } catch (e) { code = 500; txt = JSON.stringify({ ok: false, error: `result not serializable: ${e.message}` }); }
        res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(txt);
      };
      try {
        const m = JSON.parse(body || "{}");
        const ctx = deckCtx[m.deck | 0], c = ctx && ctx.clip;
        if (!c && !["setsrc", "scenefire", "setat", "slotprop", "delslot", "songget", "songset", "slothas", "slotcreate", "slotget", "slotset", "slotdump", "geokey", "appget", "dialog", "pressdialog", "browserget", "browserwalk", "browserload", "viewget", "songcmd", "pingn", "slotregrid", "slotdup", "trackget", "trackset", "stemdefs", "bindrow", "setcells", "stemclips", "sweep", "copies", "slipstat", "rec", "brload", "brparam", "brdel", "brrack", "looper", "windows", "select"].includes(m.op)) return out(400, { error: "no clip on that deck" });   // by-file / by-cell / slot / song ops don't need a bound clip
        let r = null;
        if (m.op === "slotdup") {                                             // TIMED duplicate_clip_to slot m.slot -> EMPTY slot m.to of deck m.toDeck, then the load path's length barrier
          const s = ctx && ctx.slots && ctx.slots[m.slot], tctx = deckCtx[m.toDeck | 0], d = tctx && tctx.slots && tctx.slots[m.to];
          if (!s || !d || m.to === tctx.boundSlotIdx || (await d.get("has_clip").catch(() => true))) return out(400, { error: "bad slot" });
          const t0 = performance.now(); let err = null;
          try { await undoStep(() => s.duplicateClipTo(d)); } catch (e) { err = e.message; }
          const ms = performance.now() - t0, t1 = performance.now();
          const dc = await d.get("clip").catch(() => null), len = dc ? await dc.get("length").catch(() => null) : null;
          r = { ms: +ms.toFixed(1), barrierMs: +(performance.now() - t1).toFixed(1), at: Date.now(), err, len };
        }
        else if (m.op === "get") r = await c.get(m.prop);
        else if (m.op === "set") { await c.set(m.prop, m.val); r = await c.get(m.prop).catch(() => null); }
        else if (m.op === "tset") { const t0 = performance.now(); await c.set(m.prop, m.val); const ms = performance.now() - t0; r = { ms: +ms.toFixed(1), at: Date.now(), val: await c.get(m.prop).catch(() => null) }; }   // TIMED set: the bridge ACK alone, then a read-back
        else if (m.op === "tget") { const t0 = performance.now(); const v = await c.get(m.prop); r = { ms: +(performance.now() - t0).toFixed(1), at: Date.now(), val: v }; }
        else if (m.op === "sample") {                                        // N sequential gets of one prop, server-stamped: position continuity at the bridge's own rate
          const n = Math.min(400, m.n | 0 || 60), rows = [];
          for (let k = 0; k < n; k++) { const t0 = Date.now(); const v = await c.get(m.prop || "playing_position").catch(() => null); rows.push([t0, Date.now(), v]); }
          r = rows;
        }
        else if (m.op === "listen") {                                        // attach a raw listener on the bound clip; events buffer server-stamped until "events" drains them
          ctx._probeEv = ctx._probeEv || [];
          const prop = String(m.prop);
          await c.addListener(prop, (v) => { ctx._probeEv.push({ t: Date.now(), prop, v }); });
          r = "listening";
        }
        else if (m.op === "events") { r = ctx._probeEv || []; ctx._probeEv = []; }
        else if (m.op === "scrub") { await c.scrub(m.val); r = "scrubbed"; }
        else if (m.op === "stopscrub") { await c.stopScrub(); r = "ok"; }
        else if (m.op === "mpp") { await c.movePlayingPos(m.val); r = "ok"; }
        else if (m.op === "fire") { ctx.lastSelfFireAt = Date.now(); await c.fire(); r = "fired"; }
        else if (m.op === "roll") { await rollDeck(m.deck | 0, m.bars, m.on); r = "ok"; }   // a LOOP ROLL press / release, as a controller sends it
        else if (m.op === "stop") { await c.stop(); r = "stopped"; }
        else if (m.op === "slotfire") { const s = ctx.slots && ctx.slots[m.slot]; if (!s) return out(400, { error: "bad slot" }); await s.fire(); r = "slot fired"; }        // fire a clip_slot directly (incl. an EMPTY one = Live's track Stop-button gesture)
        else if (m.op === "slotstop") { const s = ctx.slots && ctx.slots[m.slot]; if (!s) return out(400, { error: "bad slot" }); await s.stop(); r = "slot stopped"; }
        else if (m.op === "orphan") { const di = m.deck | 0; probeOrphan = { di, track: ctx.unit && ctx.unit.stems ? ctx.unit.track : ctx.track, idx: ctx.trackIdx, unit: ctx.unit }; const run = rescanChain.catch(() => {}).then(() => rebuildSlots([[di, null]])); rescanChain = run.catch(() => {}); await run; r = { owed: ejectOwed.size }; }
        else if (m.op === "adopt") { const o = probeOrphan; if (!o) return out(400, { error: "nothing orphaned" }); const run = rescanChain.catch(() => {}).then(() => rebuildSlots([[o.di, o.track, o.idx, o.unit]])); rescanChain = run.catch(() => {}); await run; recomputePlaying(o.di); probeOrphan = null; r = { owed: ejectOwed.size }; }   // the orphaned slot holds its track again   // this deck's slot rebuilt EMPTY: its clip does not bind again (a track that stops being a deck)
        else if (m.op === "trackstop") { await ctx.track.sendCommand("stop_all_clips"); r = "track stopped"; }   // LOM track.stop_all_clips() via the generic Interface.py fallback
        else if (m.op === "songget") r = await ableton.song.get(m.prop);
        else if (m.op === "viewget") {                                       // Song.View.highlighted_clip_slot (the load_item target): its object id, and which of THIS deck's slots it is (-1 = elsewhere)
          const hs = await ableton.song.view.get("highlighted_clip_slot").catch(() => null);
          const id = hs && hs.raw ? hs.raw.id : null;
          r = { id, deckSlot: id ? (ctx.slots || []).findIndex((s) => s && s.raw && s.raw.id === id) : -1 };
        }
        else if (m.op === "select") {                                        // Live's selected track (a number = that track, else read only): a deck previews the selected cell
          if (Number.isInteger(m.track) && songTracks[m.track]) { await ableton.song.view.set("selected_track", songTracks[m.track].raw.id); await sleepMs(200); }
          if (Number.isInteger(m.track) && Number.isInteger(m.scene) && songTracks[m.track]) { const sl = (await songTracks[m.track].get("clip_slots"))[m.scene]; if (sl) { await ableton.song.view.set("highlighted_clip_slot", sl.raw.id); await sleepMs(200); } }   // m.scene: that cell too
          r = { track: songTracks.findIndex((x) => x && x.raw && x.raw.id === selectedTrackId) };   // the listener's value: ableton-js caches a get of selected_track
        }
        else if (m.op === "songset") { await ableton.song.set(m.prop, m.val); r = await ableton.song.get(m.prop).catch(() => null); }
        else if (m.op === "quiet") { const di = m.deck | 0; takeLaunchOrig(ctx); markMoved(ctx, false); ctx.stopMode = null; ctx.stopStale = false; ctx.armedBeat = null; ctx.armWant = null; clearTimeout(ctx.stopWatch); ctx.cueHold = null; ctx.cueStopPre = 0; ctx.cueRelaunchAt = 0; ctx.cueFirePending = false; ctx.cueParkOnLand = null; cueCancelPending(di); cueHoldSync(di); r = "quiet"; }   // neutralize app-side pause-land/restore writes so probes observe LIVE, not the app
        else if (m.op === "flags") r = { home: ctx.origClip ? { start_marker: ctx.origClip.startMarker, loop_start: ctx.origClip.loopStart, loop_end: ctx.origClip.loopEnd, looping: ctx.origClip.looping } : null, gridSession: !!ctx.gridSession, glide: !!ctx.glide, glideDelta: ctx.glide ? ctx.glide.state.delta : null, warping: ctx.warping, boundId: ctx.boundId ?? null, pausedBeat: ctx.pausedBeat, playing: !!live.playing[m.deck | 0], gw: !!live.gridWrite,
                                        stopMode: ctx.stopMode, stopStale: !!ctx.stopStale, cueHold: ctx.cueHold ? { n: ctx.cueHold.n, beat: ctx.cueHold.beat, latched: !!ctx.cueHold.latched } : null, cuePending: ctx.cuePendingFire ? ctx.cuePendingFire.kind : null, cueStopPre: !!ctx.cueStopPre, cueOffGrid: !!ctx.cueOffGrid, armedBeat: ctx.armedBeat ?? null, tempCue: ctx.tempCueBeat ?? null,
                                        modeBase: ctx.modeBase ?? null, modeCur: ctx.modeCur ?? null, modeMoved: !!ctx.modeMoved, modeSection: ctx.modeSection ?? null, modeLastErr: ctx.modeLastErr ?? null, modeLead: +modeLeadMs.toFixed(1), slipMoveApplyMs: SLIP_MOVE_APPLY_MS, slideApplyMs: SLIDE_APPLY_MS,
                                        pitchBase: ctx.pitchBase ?? null, pitchCur: ctx.pitchCur ?? null, pitchShift: ctx.pitchShift || 0, pitchMoved: !!ctx.pitchMoved, pitchLog: ctx.pitchLog || [], fireAt: ctx.fireAt || 0, launchSentAt: ctx.launchSentAt || 0, now: Date.now(), djLoop: ctx.djLoop ? { inBeat: ctx.djLoop.inBeat, beats: ctx.djLoop.beats } : null, slipExit: ctx.slipExit ? ctx.slipExit.phase || "on" : null, launchJob: ctx.launchJob ? ctx.launchJob.kind : null, markerMoved: !!ctx.markerMoved,
                                        ...(ctx.stems ? { stems: ctx.stems.map((st) => ({ k: st.k, mute: st.mute, userMute: st.userMute, solo: st.solo, vol: st.vol })), heal: (c && c.lastHeal) || null, songFp: ctx.cueFp || null, gainDb: ctx.gainDb ?? null } : {}) };   // deck-ctx state snapshot (a STUCK stopMode is what makes play/pause and CUE go dead)
        else if (m.op === "teardown") {                                     // one deck's real teardown + rebuild on its track (assignDeckTrack's per-slot path, no prefs write)
          const di = m.deck | 0, tr = ctx.track, ti = ctx.trackIdx;
          const run = rescanChain.catch(() => {}).then(async () => {
            await rebuildSlots([[di, ctx.unit && ctx.unit.stems ? ctx.unit.track : tr, ti, ctx.unit]]); recomputePlaying(di);
            if (mixer) await mixer.wire().catch(() => {});
          });
          rescanChain = run.catch(() => {});
          await run; r = "rebuilt";
        }
        else if (m.op === "delslot") {                                       // delete the clip in slot m.slot of this deck's track (NEVER the bound slot); m.stem = one stem track's slot
          if (!ctx || !Number.isInteger(m.slot) || !ctx.slots || !ctx.slots[m.slot] || m.slot === ctx.boundSlotIdx) return out(400, { error: "bad slot" });
          const g = ctx.slots[m.slot], s = g.isGroup && Number.isInteger(m.stem) ? g.members[m.stem] : g;
          await undoStep(() => s.deleteClip()); r = "deleted";
        }
        else if (m.op === "setsrc") {                                        // get/set a property on the clip found by FILE anywhere in the set (repairing a library source clip)
          const slot = await findClipInSet(String(m.file || ""));
          if (!slot) return out(400, { error: "file not found in set" });
          const sc = await slot.get("clip");
          if (m.prop && m.val !== undefined) await sc.set(m.prop, m.val);
          r = m.prop ? await sc.get(m.prop).catch(() => null) : "found";
        }
        else if (m.op === "cmd") {                                           // invoke a Clip.py self-defined handler (sample_probe / set_sample_prop_js / warp_probe ...)
          r = await c.sendCommand(String(m.name || ""), m.args);
        }
        else if (m.op === "geo") {                                           // the RENDER RANGE the app computes for the clip at (track, scene), through renderGeometry
          const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
          const tr = tracks[m.track | 0]; if (!tr) return out(400, { error: "no track" });
          const slot = (await tr.get("clip_slots"))[m.scene | 0];
          if (!slot || !(await slot.get("has_clip").catch(() => false))) return out(400, { error: "no clip there" });
          const sc = await slot.get("clip");
          const geo = await clipAnalysisGeometry(sc);
          r = { ...geo, warpMarkers: geo.warpMarkers.length };                // marker COUNT, not the array (hundreds of entries on an auto-warped track)
        }
        else if (m.op === "geokey") {                                        // THE REAL ANALYSIS KEY buildDeck will look up for the clip at (track, scene), with its parts
          const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
          const tr = tracks[m.track | 0]; if (!tr) return out(400, { error: "no track" });
          const slot = (await tr.get("clip_slots"))[m.scene | 0];
          if (!slot || !(await slot.get("has_clip").catch(() => false))) return out(400, { error: "no clip there" });
          const sc = await slot.get("clip");
          const geo = await clipAnalysisGeometry(sc);
          const [sampleLength, sampleRate, endMarker, loopEnd, lengthBeats] = await Promise.all(["sample_length", "sample_rate", "end_marker", "loop_end", "length"].map((k) => sc.get(k).catch(() => null)));
          const st = statSafe(geo.filePath);
          const key = st ? analysisKeyFor({ filePath: geo.filePath, size: st.size, warpMarkers: geo.warpMarkers, beat0: geo.beat0, totalBeats: geo.totalBeats, warping: geo.warping }) : null;
          r = { key, filePath: geo.filePath, size: st ? st.size : null, warpMarkers: geo.warpMarkers, beat0: geo.beat0, totalBeats: geo.totalBeats, warping: geo.warping, sampleLength, sampleRate, endMarker, loopEnd, lengthBeats, tempo: live.tempo, bins: BINS_PER_BEAT, bands: [BAND_LO_HZ, BAND_MID_HZ, BAND_HI_HZ, NORM_PCT] };
        }
        else if (m.op === "slotprop") {                                      // one property of the SLOT at (track, scene), clip or no clip (has_stop_button, has_clip)
          const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
          const tr = tracks[m.track | 0]; if (!tr) return out(400, { error: "no track" });
          const slot = (await tr.get("clip_slots"))[m.scene | 0]; if (!slot) return out(400, { error: "no slot" });
          r = await slot.get(String(m.prop || "has_clip"));
        }
        else if (m.op === "setat") {                                         // get/set a property on the clip at (track, scene) - exact addressing when a file exists in several cells
          const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
          const tr = tracks[m.track | 0]; if (!tr) return out(400, { error: "no track" });
          const slot = (await tr.get("clip_slots"))[m.scene | 0];
          if (!slot || !(await slot.get("has_clip").catch(() => false))) return out(400, { error: "no clip there" });
          const sc = await slot.get("clip");
          if (m.prop && m.val !== undefined) await sc.set(m.prop, m.val);
          r = m.prop ? await sc.get(m.prop).catch(() => null) : await sc.get("file_path").catch(() => null);
        }
        else if (m.op === "dump") {
          const props = ["warping", "looping", "start_marker", "end_marker", "loop_start", "loop_end",
                         "launch_mode", "launch_quantization", "playing_position", "is_playing", "length", "warp_mode", "file_path"];
          r = {};
          for (const p of props) r[p] = await c.get(p).catch((e) => `ERR:${e.message}`);
        }
        // ---- LIBRARY-FROM-DISK probe ops (docs/library.md): create_audio_clip, dialog state, browser tree, latency. Dev-only. ----
        else if (m.op === "slothas") {                                       // every slot's has_clip on this deck's track + the deck's own slot bookkeeping (pick an EMPTY, unbound slot)
          const has = await Promise.all((ctx.slots || []).map((s) => (s ? s.get("has_clip").catch(() => null) : null)));
          r = { playing: ctx.playingSlotIdx, bound: ctx.boundSlotIdx, loaded: ctx.loadedSlotIdx, trackIdx: ctx.trackIdx, has };
        }
        else if (m.op === "slotcreate") {                                    // TIMED ClipSlot.create_audio_clip(path) on slot m.slot - never the bound slot; m.stem = one stem track's slot of a stem deck
          const g = ctx.slots && ctx.slots[m.slot], s = g && g.isGroup && Number.isInteger(m.stem) ? g.members[m.stem] : g;
          if (!s || m.slot === ctx.boundSlotIdx) return out(400, { error: "bad slot" });
          const t0 = performance.now(); let err = null;
          try { await undoStep(() => s.sendCommand("create_audio_clip", [String(m.path)])); } catch (e) { err = e.message; }
          const ms = performance.now() - t0;
          const has = await s.get("has_clip").catch((e) => `ERR:${e.message}`);
          r = { ms: +ms.toFixed(1), at: Date.now(), err, has };
        }
        else if (m.op === "slotget" || m.op === "slotset") {                 // one prop of the clip in slot m.slot (timed); set writes first
          const s = ctx.slots && ctx.slots[m.slot]; if (!s) return out(400, { error: "bad slot" });
          const sc = await s.get("clip"); if (!sc) return out(400, { error: "no clip there" });
          const t0 = performance.now();
          if (m.op === "slotset") await sc.set(m.prop, m.val);
          const v = await sc.get(m.prop);
          r = { ms: +(performance.now() - t0).toFixed(1), val: Array.isArray(v) && m.prop === "warp_markers" ? { n: v.length, first: v.slice(0, 2), last: v[v.length - 1] } : v };
        }
        else if (m.op === "slotdump") {                                      // the dump op for slot m.slot's clip (not the bound one), timed as a whole
          const s = ctx.slots && ctx.slots[m.slot]; if (!s) return out(400, { error: "bad slot" });
          const sc = await s.get("clip"); if (!sc) return out(400, { error: "no clip there" });
          const t0 = performance.now();
          const props = ["name", "file_path", "warping", "warp_mode", "looping", "start_marker", "end_marker", "loop_start", "loop_end", "length", "sample_length", "sample_rate", "launch_mode", "launch_quantization", "gain", "is_audio_clip", "color", "is_playing"];
          r = {};
          for (const p of props) r[p] = await sc.get(p).catch((e) => `ERR:${e.message}`);
          const wm = await sc.get("warp_markers").catch((e) => `ERR:${e.message}`);
          r.warp_markers = Array.isArray(wm) ? wm.length : wm;
          r.warp_first = Array.isArray(wm) && wm.length ? wm.slice(0, 2) : null;
          r.warp_last = Array.isArray(wm) && wm.length ? wm[wm.length - 1] : null;
          r.ms = +(performance.now() - t0).toFixed(1);
        }
        else if (m.op === "appget") { const t0 = performance.now(); const v = await ableton.application.get(m.prop); r = { ms: +(performance.now() - t0).toFixed(1), val: v }; }
        else if (m.op === "dialog") {                                        // Live's open-dialog state: an analysis / "cannot be read" modal shows up here
          const [open, msg, buttons] = await Promise.all([ableton.application.get("open_dialog_count").catch((e) => `ERR:${e.message}`), ableton.application.get("current_dialog_message").catch(() => null), ableton.application.get("current_dialog_button_count").catch(() => null)]);
          r = { open, msg, buttons };
        }
        else if (m.op === "pressdialog") { await ableton.application.pressCurrentDialogButton(m.index | 0); r = "pressed"; }
        else if (m.op === "browserget" || m.op === "browserwalk") {          // a browser property (timed), summarized: name/uri/flags + child counts, depth-limited; walk = descend by names
          const t0 = performance.now();
          let v = await ableton.application.browser.get(m.prop || "user_folders");
          const steps = [{ prop: m.prop || "user_folders", ms: +(performance.now() - t0).toFixed(1), n: Array.isArray(v) ? v.length : 1 }];
          let items = Array.isArray(v) ? v : [v];
          for (const name of (m.op === "browserwalk" && Array.isArray(m.path) ? m.path : [])) {   // descend: find the child by name, then read ITS children (a fresh bridge read per level)
            const it = items.find((x) => (x.raw ? x.raw.name : x.name) === name);
            if (!it) { steps.push({ step: name, err: "not found" }); items = []; break; }
            const t1 = performance.now();
            const kids = typeof it.get === "function" ? await it.get("children") : (it.raw ? it.raw.children : it.children) || [];
            steps.push({ step: name, ms: +(performance.now() - t1).toFixed(1), n: kids.length, uri: it.raw ? it.raw.uri : it.uri });
            items = kids;
          }
          const raw = (it) => (it && it.raw) || it || {};
          const summ = (it, depth) => { const x = raw(it); const kids = x.children || []; return { name: x.name, uri: x.uri, folder: x.is_folder, loadable: x.is_loadable, device: x.is_device, source: x.source, nkids: kids.length, ...(depth > 0 ? { kids: kids.slice(0, m.limit || 25).map((k) => summ(k, depth - 1)) } : {}) }; };
          r = { steps, n: items.length, items: items.slice(0, m.limit || 25).map((it) => summ(it, m.depth | 0)) };
        }
        else if (m.op === "browserload") {                                 // the PRE-12.0.5 route: Browser.load_item into the highlighted slot. m.path = names from user_folders; m.slot = an EMPTY slot
          const s = ctx.slots && ctx.slots[m.slot];
          if (!s || m.slot === ctx.boundSlotIdx) return out(400, { error: "bad slot" });
          const t0 = performance.now();
          let items = await ableton.application.browser.get(m.prop || "user_folders"); items = Array.isArray(items) ? items : [items];
          let it = null;
          for (const name of (Array.isArray(m.path) ? m.path : [])) {
            it = items.find((x) => (x.raw ? x.raw.name : x.name) === name);
            if (!it) return out(400, { error: `browser item not found: ${name}` });
            items = typeof it.get === "function" ? await it.get("children") : (it.raw ? it.raw.children : it.children) || [];
          }
          if (!it) return out(400, { error: "empty path" });
          const tWalk = performance.now() - t0;
          const before = await s.get("has_clip").catch(() => null);
          const t1 = performance.now(); let err = null;
          const prevHi = await ableton.song.view.get("highlighted_clip_slot").catch(() => null);   // probe etiquette: this op moves the user's Session selection, so it puts it back
          try {
            await ableton.song.view.set("highlighted_clip_slot", s.raw.id);   // load_item targets the highlighted slot (the browser double-click target); the remote script resolves the object by id
            await ableton.application.browser.loadItem(it);
          } catch (e) { err = e.message; }
          finally { if (prevHi && prevHi.raw && prevHi.raw.id !== s.raw.id) await ableton.song.view.set("highlighted_clip_slot", prevHi.raw.id).catch(() => {}); }
          const ms = performance.now() - t1;
          const has = await s.get("has_clip").catch((e) => `ERR:${e.message}`);
          let clip = null;
          if (has === true) { const c = await s.get("clip").catch(() => null); if (c) clip = { file_path: await c.get("file_path").catch(() => null), warping: await c.get("warping").catch(() => null), length: await c.get("length").catch(() => null), name: await c.get("name").catch(() => null) }; }
          r = { walkMs: +tWalk.toFixed(1), ms: +ms.toFixed(1), err, before, has, uri: it.raw ? it.raw.uri : it.uri, loadable: it.raw ? it.raw.is_loadable : it.is_loadable, clip };
        }
        else if (m.op === "slotregrid") {                                  // THE APP'S OWN GRID STEP on slot m.slot's clip, timed: regridBareClip as the prep runner calls it, no store
          const s = ctx.slots && ctx.slots[m.slot]; if (!s) return out(400, { error: "bad slot" });
          const sc = await s.get("clip"); if (!sc) return out(400, { error: "no clip there" });
          const t0 = performance.now(); let err = null, res = null;
          try { res = await regridBareClip(sc, flatTargets({ bpm: +m.bpm || 128, anchorSec: Number.isFinite(+m.anchorSec) ? +m.anchorSec : 0.1 }), { setPro: "always" }); }
          catch (e) { err = `${e.reason || "error"}: ${e.message}`; }
          const [w, mode, wm] = await Promise.all([sc.get("warping").catch(() => null), sc.get("warp_mode").catch(() => null), sc.get("warp_markers").catch(() => null)]);
          r = { ms: +(performance.now() - t0).toFixed(1), err, proSet: res ? !!res.proSet : null, warping: w, warpMode: mode, markers: Array.isArray(wm) ? wm.length : wm, first: Array.isArray(wm) ? wm.slice(0, 3) : null };
        }
        else if (m.op === "songcmd") { r = await ableton.song.sendCommand(String(m.name || ""), m.args); }   // e.g. undo / redo through the generic fallback
        else if (m.op === "stempos") {                                        // a stem deck's N playing positions read in ONE burst, their spread (beats + ms) and the last heal
          if (!c.members) return out(400, { error: "not a stem deck" });
          const t0 = performance.now(), pos = await c.positions(), sp = Math.max(...pos) - Math.min(...pos);
          r = { pos, spread: +sp.toFixed(4), spreadMs: +(sp * 60000 / (live.tempo || 120)).toFixed(2), ms: +(performance.now() - t0).toFixed(1), heal: c.lastHeal, at: Date.now() };
        }
        else if (m.op === "stemnudge") {                                      // push ONE stem off by m.delta beats (the harness's deliberate laggard), or m.heal = run the group's heal now
          if (!c.members) return out(400, { error: "not a stem deck" });
          if (m.heal) r = await c.heal("probe");
          else { await c.members[m.k | 0].movePlayingPos(+m.delta || 0); r = "moved"; }
        }
        else if (m.op === "scenefire") {                                      // launch scene row m.row the way Live's own scene button does (the pool must not play)
          const sc = (await ableton.song.get("scenes"))[m.row | 0]; if (!sc) return out(400, { error: "no such scene" });
          await sc.fire(); r = "fired";
        }
        else if (m.op === "stemset") {                                        // ONE stem's clip property (m.k, m.prop, m.val): a deactivated stem clip (`muted`) and the like
          if (!c.members) return out(400, { error: "not a stem deck" });
          await c.members[m.k | 0].set(m.prop, m.val); r = "set";
        }
        else if (m.op === "stemread") {                                       // every stem read fresh from Live: track mute / solo / volume and clip markers, loop, mode, pitch, gain
          if (!ctx.stems) return out(400, { error: "not a stem deck" });
          const CP = ["start_marker", "loop_start", "loop_end", "looping", "launch_mode", "launch_quantization", "legato", "warp_mode", "pitch_coarse", "pitch_fine", "gain", "playing_position"];
          r = await Promise.all(ctx.stems.map(async (st) => {
            const [mute, solo, vol, ...cv] = await Promise.all([st.track.get("mute").catch(() => null), st.track.get("solo").catch(() => null), st.volParam ? st.volParam.get("value").catch(() => null) : null, ...CP.map((p) => (st.clip ? st.clip.get(p).catch(() => null) : null))]);
            const o = { k: st.k, trackIdx: st.trackIdx, name: st.label, app: { mute: st.mute, userMute: st.userMute, solo: st.solo, vol: st.vol }, mute, solo, vol };
            CP.forEach((p, k) => { o[p] = cv[k]; });
            return o;
          }));
        }
        else if (m.op === "stemgain") {                                       // AUTO GAIN on a stem deck: apply the summed-loudness delta (m.lufs overrides), or m.off = restore
          if (!ctx.stems) return out(400, { error: "not a stem deck" });
          const f = ctx.cueFp ? loudIndex[ctx.cueFp] : null;
          r = m.off ? await restoreStemGain(m.deck | 0) : await applyStemGain(m.deck | 0, Number.isFinite(m.lufs) ? m.lufs : f ? f.lufs : NaN);
        }
        else if (m.op === "bindrow") {                                        // load scene row m.slot of this deck's track(s) onto the deck, parked (nav's stopped-deck path, by row)
          if (!ctx || !ctx.slots || !ctx.slots[m.slot | 0] || live.playing[m.deck | 0]) return out(400, { error: "bad row, or the deck is playing" });
          ctx.unloaded = false; ctx.loadedSlotIdx = m.slot | 0; ctx.pausedBeat = null;
          await bindDeck(m.deck | 0); broadcastTick();
          r = { bound: ctx.boundSlotIdx, empty: !decks[m.deck | 0] || !!decks[m.deck | 0].empty, reason: decks[m.deck | 0] ? decks[m.deck | 0].reason || null : null };
        }
        else if (m.op === "pos") { const t0 = Date.now(); const [pos, looping] = await Promise.all([c.get("playing_position"), c.get("looping").catch(() => null)]); const t1 = Date.now(); r = { pos, looping, at: (t0 + t1) / 2, ms: t1 - t0 }; }   // the deck's head (a stem deck's leader) with the read's midpoint: press-to-sound timing
        else if (m.op === "windows") r = { windows: [...wsClients].filter((w) => w.uiClient).length };   // app windows connected (stem-e2e refuses to run with one: a window parks and stages every fresh deck)
        else if (m.op === "stemdefs") r = { stemDecks: appPrefs.stemDecks, deckTracks: appPrefs.deckTracks || null, units: liveTrackList() };
        else if (m.op === "sweep") r = { removed: await sweepLeftovers(), copies: [...appCopies.keys()] };   // the app's copy sweep, now (the harness's cleanup)
        else if (m.op === "copies") r = { live: [...appCopies].map(([k, v]) => ({ key: k, origin: v && v.origin })), persisted: Object.keys(diskCopiesFile.data) };   // the app's copies in memory, and the disposable ones a restart will still know
        else if (m.op === "setcells") {                                       // every occupied cell of the set ("ti:si" -> file) + every track's name: the harness's "nothing left behind"
          const { tracks, names } = await trackNamesNow();
          const { clipAt } = await walkSetCells(tracks);
          r = { names, scenes: (await ableton.song.get("scenes").catch(() => [])).length, cells: Object.fromEntries([...clipAt].map(([k, v]) => [k, v.file])) };
        }
        else if (m.op === "stemclips") {                                      // a stem deck's N clips at its bound row (or m.row): file, warp, REAL markers, markers, loop, gain, mode, name
          if (!ctx || !ctx.stems) return out(400, { error: "not a stem deck" });
          const row = Number.isInteger(m.row) ? m.row : ctx.boundSlotIdx;
          r = { row, clips: await Promise.all(ctx.stems.map(async (st) => {
            const cl = st.slots[row] ? await st.slots[row].get("clip").catch(() => null) : null;
            if (!cl) return null;
            const P = ["file_path", "warping", "warp_markers", "start_marker", "end_marker", "loop_start", "loop_end", "looping", "gain", "warp_mode", "name", "launch_mode"];
            if (m.set && st.trackIdx === m.set.trackIdx) for (const [p, val] of m.set.writes) { try { await cl.set(p, val); } catch (e) { console.error(`probe stemclips set ${p}:`, e.message); } }   // m.set = { trackIdx, writes: [[prop, val], ...] } on ONE stem first
            const v = await Promise.all(P.map((p) => cl.get(p).catch(() => null)));
            const o = { trackIdx: st.trackIdx }; P.forEach((p, k) => { o[p] = p === "warp_markers" ? realMarkers(v[k] || []).map((w) => ({ beat: w.beat_time, sec: w.sample_time })) : v[k]; });
            return o;
          })) };
        }
        else if (m.op === "trackget" || m.op === "trackset") {                // props of the track at index m.track ("all" = every track); trackset writes m.prop = m.val first
          const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
          const idxs = m.track === "all" ? tracks.map((_, k) => k) : [m.track | 0];
          const MIX = ["volume", "panning", "left_split_stereo", "right_split_stereo"];
          const rd = async (t, p) => { if (MIX.includes(p)) { const md = await t.get("mixer_device"); return (await md.get(p)).get("value"); } if (p === "panning_mode") return (await t.get("mixer_device")).get(p); if (p === "devices") return (await t.get("devices")).map((d) => `${d.raw.name} (${d.raw.class_name})`); if (p === "devon") return Promise.all((await t.get("devices")).map(async (d) => (await d.get("parameters"))[0].get("value"))); const v = await t.get(p); return v && v.raw ? v.raw : v; };
          if (m.op === "trackset") { const t = tracks[m.track | 0]; if (!t) return out(400, { error: "no track" }); if (MIX.includes(m.prop)) { const md = await t.get("mixer_device"); await (await md.get(m.prop)).set("value", m.val); } else if (m.prop === "panning_mode") await (await t.get("mixer_device")).set(m.prop, m.val); else if (m.prop === "devon") { const ds = await t.get("devices"); for (const [k, d] of ds.entries()) { const v = Array.isArray(m.val) ? m.val[k] : m.val; if (v != null) await (await d.get("parameters"))[0].set("value", v); } } else await t.set(m.prop, m.val); }
          r = await Promise.all(idxs.map(async (k) => { const t = tracks[k]; if (!t) return null; const o = { idx: k }; for (const p of (m.props || [m.prop || "name"])) o[p] = await rd(t, p).catch((e) => `ERR:${e.message}`); return o; }));
        }
        else if (m.op === "rec") {                                            // AUDIO HARNESS (tools/audio-sync.mjs): Live records its own output on a temporary track, input Resampling
          const fresh = async () => (await ableton.song.get("tracks"));
          if (m.act === "start") {
            if (probeRec) return out(400, { error: "already recording" });
            const t = await undoStep(async () => {
              const nt = await ableton.song.createAudioTrack(-1);
              await nt.set("name", "slip-rec (harness)");
              await nt.set("current_input_routing", "Resampling");
              await nt.set("current_monitoring_state", 2);                    // Off: the input is never played back into what it records
              await nt.set("mute", true).catch(() => {});
              await nt.set("arm", true);
              return nt;
            });
            probeRec = { id: t.raw.id, track: t };
            probeRec.slot = (await t.get("clip_slots"))[0];
            await new Promise((res) => setTimeout(res, 300));
            await probeRec.slot.fire();
            r = { id: probeRec.id, at: Date.now() };
          } else if (!probeRec) return out(400, { error: "not recording" });
          else if (m.act === "stop") {
            await probeRec.track.set("arm", false).catch(() => {});
            await probeRec.slot.stop();
            let clip = null; for (let n = 0; n < 40 && !clip; n++) { await new Promise((res) => setTimeout(res, 100)); if (await probeRec.slot.get("has_clip")) clip = await probeRec.slot.get("clip"); }
            await new Promise((res) => setTimeout(res, 1500));                  // Live finishes writing the file after the stop
            r = { file: clip ? await clip.get("file_path") : null };
          } else if (m.act === "del") {
            const tr = await fresh(), at = tr.findIndex((x) => x.raw && x.raw.id === probeRec.id);
            if (at >= 0) await undoStep(() => ableton.song.deleteTrack(at));
            probeRec = null; songTracks = []; r = { deleted: at };
          } else return out(400, { error: "unknown act" });
        }
        else if (m.op === "twin") {                                           // SLIP harness: a REFERENCE clip of the deck's file on track m.track, row m.row, that plays on unlooped
          const tracks = songTracks.length ? songTracks : (songTracks = await ableton.song.get("tracks"));
          if (m.act === "track") {                                              // a scratch audio track for the reference when the set has no spare one (deleted with act "deltrack")
            const nt = await undoStep(async () => { const t = await ableton.song.createAudioTrack(-1); await t.set("name", "twin (harness)"); return t; });
            songTracks = await ableton.song.get("tracks"); r = { track: songTracks.findIndex((t) => t.raw.id === nt.raw.id) };
          }
          else if (m.act === "deltrack") {
            const fresh = await ableton.song.get("tracks"), k = fresh.findIndex((t) => t.raw.name === "twin (harness)");
            if (k >= 0) await undoStep(() => ableton.song.deleteTrack(k));
            songTracks = await ableton.song.get("tracks"); r = { deleted: k >= 0 };
          }
          else if (m.act === "copy" || m.act === "uncopy") {                    // a stem RIG for the harness: the deck's clip copied into an EMPTY cell (track, row = the deck's row), removed again only if it is that file
            const row = m.row != null ? m.row | 0 : ctx.boundSlotIdx, tr = tracks[m.track | 0], dst = tr ? (await tr.get("clip_slots"))[row] : null;
            const src = ctx.slots && ctx.slots[ctx.boundSlotIdx];
            if (!dst || !src) return out(400, { error: "no such cell or no bound clip" });
            const has = await dst.get("has_clip").catch(() => true);
            if (m.act === "copy") {
              if (has) return out(400, { error: "cell not empty" });
              await undoStep(() => src.duplicateClipTo(dst)); r = { track: m.track | 0, row };
            } else {
              const want = await (await src.get("clip")).get("file_path"), got = has ? await (await dst.get("clip")).get("file_path").catch(() => null) : null;
              if (!has || got !== want) return out(400, { error: "not the harness's copy", got });
              await undoStep(() => dst.deleteClip()); r = { track: m.track | 0, row, deleted: true };
            }
          }
          else if (m.act === "make") {
            const src = (ctx.stems ? ctx.stems[Math.min(ctx.stems.length - 1, m.stem | 0)].slots : ctx.slots)[ctx.boundSlotIdx], tr = tracks[m.track | 0];   // m.stem: the reference is a copy of that stem
            const dst = tr ? (await tr.get("clip_slots"))[m.row | 0] : null;
            if (!src || !dst || (await dst.get("has_clip").catch(() => true))) return out(400, { error: "bad twin slot" });
            await undoStep(() => src.duplicateClipTo(dst));
            const tc = await dst.get("clip");
            await tc.set("launch_mode", 0); await tc.set("launch_quantization", 0).catch(() => {}); await tc.set("legato", false).catch(() => {});
            await tc.set("looping", false);
            if (Number.isFinite(m.start)) { await tc.set("start_marker", m.start).catch(() => {}); if (Math.abs((await tc.get("start_marker")) - m.start) > 0.01) await tc.set("loop_start", m.start).catch(() => {}); }
            probeTwin = { slot: dst, clip: tc, track: m.track | 0, row: m.row | 0 };
            r = { start: await tc.get("start_marker"), looping: await tc.get("looping"), file: await tc.get("file_path") };
          } else if (!probeTwin) return out(400, { error: "no twin" });
          else if (m.act === "fire") { await probeTwin.slot.fire(); r = { at: Date.now() }; }
          else if (m.act === "stop") { await probeTwin.slot.stop(); r = "stopped"; }
          else if (m.act === "pos") {
            const t0 = tnow();
            const [dp, tp, sp] = await Promise.all([c.get("playing_position"), probeTwin.clip.get("playing_position"), c.positions ? c.positions() : null]);
            const t1 = tnow();
            r = { deck: dp, twin: tp, stems: sp, ms: +(t1 - t0).toFixed(1), at: Date.now(), vh: ctx.vh ? +vhAt(ctx.vh, (t0 + t1) / 2).toFixed(4) : null };   // vh at the read's midpoint: the ghost vs the reference
          } else if (m.act === "del") {
            await probeTwin.slot.stop().catch(() => {}); await new Promise((res) => setTimeout(res, 300));
            await undoStep(() => probeTwin.slot.deleteClip()); probeTwin = null; r = "deleted";
          } else return out(400, { error: "unknown act" });
        }
        else if (m.op === "slipstat") {                                      // SLIP: the deck's switch, its virtual head now, an exit in flight, the last exit's record
          r = { slip: slipOn(m.deck | 0), vh: ctx.vh ? +vhAt(ctx.vh, tnow()).toFixed(4) : null, exiting: !!ctx.slipExit, phase: ctx.slipExit ? ctx.slipExit.phase : null, last: ctx.lastSlip || null, engage: ctx.lastEngage || null, head: +headNow(m.deck | 0).toFixed(4), loop: ctx.djLoop || null,
                br: ctx.brWatch ? { count: ctx.brWatch.count, state: ctx.brWatch.state } : null };
        }
        else if (m.op === "brrack") {                                         // BEAT REPEAT harness, racks: "empty" = rack with one empty chain; "mute" = chain m.chain's activator; "insert" = Beat Repeat into it
          const ti = ctx.stems ? ctx.stems[Math.min(ctx.stems.length - 1, m.stem | 0)].trackIdx : ctx.trackIdx;
          const tr = (await ableton.song.get("tracks", false))[ti]; if (!tr) return out(400, { error: "no track" });
          const devs = await tr.get("devices", false);
          if (m.act === "empty") { await tr.sendCommand("insert_device", { device_name: "Audio Effect Rack", target_index: devs.length }); const rk = (await tr.get("devices", false))[devs.length]; await rk.sendCommand("insert_chain", {}); r = { index: devs.length, cls: rk.raw.class_name }; }
          else {
            const rk = devs[m.dev | 0]; if (!rk || !/GroupDevice$/.test(rk.raw.class_name)) return out(400, { error: "no rack at that index" });
            const ch = ((await rk.sendCommand("chains_js", {})) || [])[m.chain | 0]; if (!ch || ch.id == null) return out(400, { error: "no chain id (Remote Script older than the rack walk with chain ids)" });
            const h = new LiveDevice(ableton, { id: ch.id, name: ch.name, class_name: "Chain" });
            if (m.act === "mute") { await h.set("mute", !!m.val); r = { mute: !!m.val }; }
            else if (m.act === "insert") { await h.sendCommand("insert_device", ["Beat Repeat", 0]); r = { n: ((await rk.sendCommand("chains_js", {}))[m.chain | 0].devices || []).length }; }
            else return out(400, { error: "act: empty | mute | insert" });
          }
        }
        else if (m.op === "looper") {                                         // LOOPER harness: act "add" (at the end of the deck's / stem's track), "set" (m.name = m.val), "call" (m.fn), "get", "del"; m.dev = its index
          const ti = m.parent ? null : ctx.stems ? ctx.stems[Math.min(ctx.stems.length - 1, m.stem | 0)].trackIdx : ctx.trackIdx;   // m.parent = the stem deck's strip
          const tr = ti == null ? ctx.mixerTrack : (await ableton.song.get("tracks", false))[ti]; if (!tr) return out(400, { error: "no track" });
          const devs = await tr.get("devices", false);
          if (m.act === "add") { await tr.sendCommand("insert_device", { device_name: "Looper", target_index: devs.length }); r = { index: devs.length, cls: ((await tr.get("devices", false))[devs.length] || {}).raw?.class_name }; }
          else {
            const dv = devs[m.dev | 0]; if (!dv || dv.raw.class_name !== "Looper") return out(400, { error: "no Looper at that index" });
            if (m.act === "del") { await tr.deleteDevice(m.dev | 0); r = { n: (await tr.get("devices", false)).length }; }
            else if (m.act === "call") { const t0 = tnow(); await dv.sendCommand(String(m.fn)); r = { ms: +(tnow() - t0).toFixed(1) }; }
            else if (m.act === "get") { const ps = await dv.get("parameters"); r = { loop_length: await dv.get("loop_length"), ...Object.fromEntries(ps.map((p) => [p.raw.name, p.raw.value])) }; }
            else if (m.act === "set") { const p = (await dv.get("parameters")).find((x) => x.raw.name === m.name); if (!p) return out(400, { error: "no such parameter" }); await p.set("value", m.val); r = { at: tnow() }; }
            else return out(400, { error: "act: add | set | call | get | del" });
          }
        }
        else if (m.op === "brload" || m.op === "brparam" || m.op === "brdel") {   // BEAT REPEAT harness: load one onto the deck's track, set a parameter, delete it by index
          const ti = ctx.stems ? ctx.stems[Math.min(ctx.stems.length - 1, m.stem | 0)].trackIdx : ctx.trackIdx;   // m.stem = which stem's track (default the leader)
          const tracks = await ableton.song.get("tracks", false); const tr = tracks[ti];
          if (!tr) return out(400, { error: "no track" });
          const devs = await tr.get("devices", false);
          if (m.op === "brload") {
            let items = await ableton.application.browser.get("audio_effects"); const nm = (x) => x && x.raw && x.raw.name; let it = Array.isArray(m.path) ? null : items.find((x) => nm(x) === "Beat Repeat");
            for (const name of Array.isArray(m.path) ? m.path : []) { it = items.find((x) => nm(x) === name); if (!it) break; items = await it.get("children").catch(() => []); }   // m.path = a rack preset by names under audio_effects
            if (!it && !Array.isArray(m.path)) for (const f of items) { const kids = await f.get("children").catch(() => []); it = kids.find((x) => nm(x) === "Beat Repeat"); if (it) break; }
            if (!it) return out(400, { error: "Beat Repeat not in the browser" });
            const [selT, hiS] = await Promise.all([ableton.song.view.get("selected_track").catch(() => null), ableton.song.view.get("highlighted_clip_slot").catch(() => null)]);
            const css = await tr.get("clip_slots"), slot = css[Number.isInteger(m.slot) ? m.slot : Math.min(27, css.length - 1)];
            await ableton.song.view.set("selected_track", tr.raw.id); await ableton.song.view.set("highlighted_clip_slot", slot.raw.id);   // load_item does nothing without a highlighted slot
            const n0 = devs.length; await ableton.application.browser.loadItem(it);
            let now = devs; for (let k = 0; k < 100 && now.length <= n0; k++) { await new Promise((res) => setTimeout(res, 50)); now = await tr.get("devices", false); }
            if (selT && selT.raw) await ableton.song.view.set("selected_track", selT.raw.id).catch(() => {});
            if (hiS && hiS.raw) await ableton.song.view.set("highlighted_clip_slot", hiS.raw.id).catch(() => {});
            r = { index: now.length - 1, n: now.length, cls: now.length ? now[now.length - 1].raw.class_name : null };
          } else {
            let dv = devs[m.dev | 0];
            if (dv && m.op === "brparam" && m.rack && /GroupDevice$/.test(dv.raw.class_name)) { const ps = await dv.get("parameters"); if (m.name === "?") return out(200, { ok: true, result: ps.map((p) => p.raw.name) }); const p = ps.find((x) => x.raw.name === m.name); if (!p) return out(400, { error: "no such macro" }); const t0 = Date.now(); await p.set("value", m.val); return out(200, { ok: true, result: { sentAt: t0, ackAt: Date.now() } }); }   // m.rack: the rack's own macro
            if (dv && m.op === "brparam" && /GroupDevice$/.test(dv.raw.class_name)) {   // a rack: its first Beat Repeat, one level down
              const chs = await dv.sendCommand("chains_js", {}).catch(() => []); const raw = (chs || []).flatMap((c) => c.devices || []).find((d) => d.class_name === "BeatRepeat");
              dv = raw ? new LiveDevice(ableton, raw) : null;
            }
            if (!dv || !(dv.raw.class_name === "BeatRepeat" || (m.op === "brdel" && /GroupDevice$/.test(dv.raw.class_name)))) return out(400, { error: "no Beat Repeat at that index" });
            if (m.op === "brdel") { await tr.deleteDevice(m.dev | 0); r = { n: (await (await ableton.song.get("tracks", false))[ti].get("devices", false)).length }; }
            else { const ps = await dv.get("parameters"); const p = ps.find((x) => x.raw.name === m.name); if (!p) return out(400, { error: "no such parameter" }); const t0 = Date.now(); await p.set("value", m.val); r = { sentAt: t0, ackAt: Date.now() }; }
          }
        }
        else if (m.op === "pingn") {                                          // N sequential song reads, each timed: run beside a create to see whether Live's main thread blocks
          const n = Math.min(600, m.n | 0 || 40), rows = [];
          for (let k = 0; k < n; k++) { const t0 = Date.now(); await ableton.song.get("current_song_time").catch(() => null); rows.push([t0, Date.now() - t0]); if (m.gapMs) await new Promise((res) => setTimeout(res, m.gapMs)); }
          r = rows;
        }
        else return out(400, { error: "unknown op" });
        out(200, { ok: true, result: r });
      } catch (e) { out(200, { ok: false, error: e.message }); }
    });
    return;
  }
  // ---- licensing (LICENSING-SPEC 4). App-level failures keep HTTP 200 with {ok:false,error}; the UI reads `ok`. ----
  if (req.url.split("?")[0] === "/api/license/status") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(license.getState()));   // never the full key - getState() masks to the last 4
    return;
  }
  // Activate and deactivate need the app's own header: a page in the user's browser must not free their slot (same guard as /api/data-folder).
  if (req.method === "POST" && /^\/api\/license\/(activate|deactivate)$/.test(req.url.split("?")[0]) && req.headers["x-djwf-app"] !== "1") {
    res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ ok: false, error: "forbidden" })); return;
  }
  if (req.method === "POST" && req.url.split("?")[0] === "/api/license/activate") {
    let body = "";
    req.on("data", (d) => { body += d; if (body.length > 1e4) req.destroy(); });
    req.on("end", async () => {
      let key = ""; try { key = String(JSON.parse(body).key || ""); } catch {}
      const r = await license.activate(key);   // a success flips state + broadcasts {t:license} via onChange; we also echo the state here
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(r.ok ? { ok: true, state: license.getState() } : { ok: false, error: r.error }));
    });
    return;
  }
  if (req.method === "POST" && req.url.split("?")[0] === "/api/license/deactivate") {
    (async () => {
      const r = await license.deactivate();   // best-effort LS deactivate + delete the file -> back to trial (onChange broadcasts)
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(r.ok ? { ok: true, freed: !!r.freed, state: license.getState() } : { ok: false, error: r.error, state: license.getState() }));
    })();
    return;
  }
  // Manual update check (Settings > Updates "Check now"); a found update also broadcasts {t:update}.
  if (req.method === "POST" && req.url.split("?")[0] === "/api/update/check") {
    (async () => {
      const r = await updateCheck.check();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ...r, update: clientUpdate() }));
    })();
    return;
  }
  if (midi && req.url.split("?")[0].startsWith("/api/midi")) { midi.handleHttp(req, res); return; }   // [midi seam]
  if (library && req.url.split("?")[0].startsWith("/api/library")) { library.handleHttp(req, res); return; }
  let p = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  if (p === "/manual" || p.startsWith("/manual/")) {   // the bundled manual: resources/manual when packaged, website/ in a checkout
    if (p === "/manual") { res.writeHead(301, { location: "/manual/" }); res.end(); return; }
    const rel = p === "/manual/" ? "manual.html" : p.slice("/manual/".length);
    if (!/^(manual\.html|img\/(logo|favicon|favicon-32|apple-touch-icon)\.png)$/.test(rel)) { res.writeHead(404); res.end("not found"); return; }   // exactly the files package.json bundles
    const packed = process.env.DJWF_RESOURCES && path.join(process.env.DJWF_RESOURCES, "manual");   // dev Electron sets DJWF_RESOURCES too, to its own dist
    const manDir = packed && fs.existsSync(path.join(packed, "manual.html")) ? packed : path.join(__dirname, "..", "website");
    fs.readFile(path.join(manDir, rel), (err, data) => {
      if (err && rel === "manual.html") { res.writeHead(302, { location: "https://djwaveforms.com/manual.html" }); res.end(); return; }   // a build without the copy still reaches the online manual
      if (err) { res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "content-type": MIME[path.extname(rel)], "cache-control": "no-store" });
      res.end(data);
    });
    return;
  }
  const uiDir = path.join(__dirname, "ui");
  const file = path.join(uiDir, p);
  if (!file.startsWith(uiDir + path.sep)) { res.writeHead(403); res.end(); return; }  // confine to ui/ (trailing sep => no sibling-dir escape)
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end("not found"); return; }
    if (p === "/index.html") {
      let html = data.toString();
      // Build version + feature flags, injected into <head> so the app scripts can read them synchronously.
      const head = `<script>window.__VERSION__=${JSON.stringify(VERSION)};window.FEATURES=${JSON.stringify({ ...FEATURES, midi: !!midi })};window.LICENSE=${JSON.stringify(license.getState())};window.UPDATE=${JSON.stringify(clientUpdate())};window.LINKS=${JSON.stringify(storeLinks())};window.__UI__=${JSON.stringify(uiPayload())};</script>`;   // midi = the ACTUAL module state; LICENSE/UPDATE give the right first paint (never the full key)
      html = html.includes("</head>") ? html.replace("</head>", head + "\n</head>") : head + html;
      // Optional Library module, kept out of the static HTML so a Lite build ships nothing.
      if (FEATURES.library) {
        const lib = `<link rel="stylesheet" href="library.css">\n<script src="library.js" defer></script>`;
        html = html.includes("</body>") ? html.replace("</body>", lib + "\n</body>") : html + lib;
      }
      // Optional Control Surface (mixer), same pattern.
      if (FEATURES.mixer) {
        const mx = `<link rel="stylesheet" href="mixer.css">\n<script src="mixer.js" defer></script>`;
        html = html.includes("</body>") ? html.replace("</body>", mx + "\n</body>") : html + mx;
      }
      // Optional MIDI module, injected only when it loaded. [midi seam]
      if (midi) {
        const md = `<link rel="stylesheet" href="midi.css">\n<script src="midi.js" defer></script>`;
        html = html.includes("</body>") ? html.replace("</body>", md + "\n</body>") : html + md;
      }
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      res.end(html);
      return;
    }
    // localhost desktop app: never cache UI assets, so a reload always runs current code (no ?v= cache-buster needed).
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server, verifyClient: (info) => {
  // reject WebSocket upgrades from a foreign page (Origin present and not loopback); allow non-browser clients (no Origin).
  const o = info.origin;
  if (!o) return true;
  try { return LOOPBACK_HOSTS.has(new URL(o).hostname); } catch { return false; }
} });
wss.on("error", () => {});   // ws re-emits the HTTP server's error and THROWS with no listener, so a failed bind never reached the exit below and the server lived on with no port
// client->server messages that carry a deck index in m.index (validated at the switch before dispatch)
const DECK_INDEX_MSGS = new Set(["seek", "cancel", "setpause", "nudge", "jump", "play", "pause", "stop", "nav", "unload", "stemdeck", "stem", "stemrole", "slip",
  "loop", "cue", "cuedown", "cueup", "setcue", "clearcue", "setcuefill", "setcuecolor", "setcuename", "setcuemode", "setcueloop", "setcueauto", "resetcues", "keyshift", "keysync", "keyreset"]);
wss.on("connection", (ws) => {
  wsClients.add(ws);
  try { ws.send(JSON.stringify({ t: "health", bridge: liveConnected })); } catch {}   // bridge state FIRST, before the greeting tick: the LIVE pill must know the real state before any tick could imply one
  ws.send(JSON.stringify({ t: "tick", beat: live.beat, playing: live.playing, tempo: live.tempo, isPlaying: live.isPlaying, q: live.quantization, record: live.record, version: VERSION, ...(live.gridWrite != null ? { gw: live.gridWrite ? 1 : 0 } : {}) }));  // version on the first tick: a stale tab surfaces the mismatch; gw = beatgrid-write capability
  if (evictedPeerNote) { evictedPeerNote = false; try { ws.send(JSON.stringify({ t: "status", msg: "Closed a leftover server that was blocking the Live link.", kind: "hint" })); } catch {} }  // tell the user we self-healed a duplicate-server collision
  if (remoteScriptPatchedNote) { try { ws.send(JSON.stringify({ t: "status", msg: "Ableton bridge script updated - please restart Ableton Live to apply it.", kind: "hint" })); } catch {} }  // Windows reconnect-stall fix installed; needs a Live restart
  ws.on("message", (data) => {
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    if (m.t === "hello") { ws.uiClient = !!m.ui; if (ws.uiClient) { cueHoldHello(ws); pushLiveCaps(ws); while (storeNoticeWait.length) { try { ws.send(JSON.stringify(storeNoticeWait.shift())); } catch {} } } return; }                          // ui=true = a full app window (mixer/midi panels open bare sockets)
    // VALIDATE deck-index messages ONCE: a non-integer index ("__proto__") pollutes prototypes, a non-finite number poisons the launch math.
    if (DECK_INDEX_MSGS.has(m.t) && !(Number.isInteger(m.index) && m.index >= 0 && m.index < decks.length)) return;
    if ((m.t === "setpause" && !Number.isFinite(m.beat)) || ((m.t === "nudge" || m.t === "jump") && !Number.isFinite(m.delta)) || (m.t === "seek" && !Number.isFinite(m.frac)) || (m.t === "keyshift" && !Number.isFinite(m.cents))) return;
    if (((typeof m.t === "string" && m.t.startsWith("grid.") && m.t !== "grid.end" && Number.isInteger(m.index)) || m.t === "deck.warp") && stemRefuse(m.index, m.t === "deck.warp" ? "warp" : "grid")) return;   // STEM DECK: one grid for N files - the editor and warp verbs refuse, on the deck's lane
    if (m.t === "seek") seekDeck(m.index, m.frac, m.quantize !== false);             // playing deck, GRAB/minimap/cue: quantized scrub to `frac` of the clip (song-grid aligned)
    else if (m.t === "cancel") cancelDeck(m.index);                                  // ESC: cancel a pending quantized action (clean for moves, best-effort for pause/stop)
    else if (m.t === "setpause") setPauseBeat(m.index, m.beat);                      // non-playing deck: drag/minimap/jump/cue -> set the transient cue (pausedBeat); no Live write, Play resumes here
    else if (m.t === "nudge") nudgeDeck(m.index, m.delta);                          // playing deck, NUDGE mode: platter-style phase shift
    else if (m.t === "jump") jumpDeck(m.index, m.delta);                            // playing deck, beat-jump pad: instant phase-locked relative move (movePlayingPos)
    else if (m.t === "loopmove") moveLoop(m.index, m.delta);                        // the lit loop pad's arrows: the brace by `delta` beats, the head plays on
    else if (m.t === "settempo") setTempo(m.bpm);                                    // header BPM scrub: set Live's project tempo
    else if (m.t === "decktrack") {                                                  // deck right-click menu: point deck `index` at Live audio track `track` (swap if another deck holds it)
      assignDeckTrack(m.index, m.track)
        .then((r) => { if (r && r.changed) for (const c of wsClients) { try { c.send(JSON.stringify({ t: "reload" })); } catch {} } })   // deck set changed -> every window refetches decks (+ library tint)
        .catch((e) => { try { ws.send(JSON.stringify({ t: "status", msg: `Could not change the deck's track: ${e.message}`, kind: "error" })); } catch {} });
    }
    else if (m.t === "stemdeck") {                                                   // deck menu / Settings: make deck `index` a stem deck of n tracks from its own (n 0 = a plain deck again)
      (m.make ? makeStemDeck(m.index, m.n) : setStemDeck(m.index, m.n, typeof m.parent === "string" ? m.parent : null, Number.isInteger(m.first) ? m.first : null))   // make = new stem tracks routed into this deck's track (1g); else the next n tracks / a fader
        .then((r) => { if (r && r.changed) for (const c of wsClients) { try { c.send(JSON.stringify({ t: "reload" })); } catch {} } })
        .catch((e) => { try { ws.send(JSON.stringify({ t: "status", msg: `Could not change the stem deck: ${e.message}`, kind: "error", deck: m.index })); } catch {} });
    }
    else if (m.t === "stemrole") setStemRole(m.index, m.k, typeof m.role === "string" ? m.role : null);   // a stem track's role, picked on its pad
    else if (m.t === "stem") { if (m.preset === "acap" || m.preset === "inst") stemPreset(m.index | 0, m.preset); else stemSet(m.index, m.k, m); }   // stem k: {mute} / {solo} (app-side) / {vol} (track volume 0..1); {preset} = Acapella / Instrumental
    else if (m.t === "setquant") setQuant(m.q);                                      // header SNAP scrub: set Live's global clip-launch quantization
    else if (m.t === "setrecord") setRecord(!!m.on);                                 // header REC: arm/disarm Live's Arrangement recording (+ Automation Arm on arm)
    else if (m.t === "perf") diag.recordClientPerf(m);                               // renderer health summary from the UI (frame cadence, quality level, GPU probe) -> lands in the diagnostics report
    else if (m.t === "clksync") { if (Number.isFinite(m.t0)) { try { ws.send(JSON.stringify({ t: "clksync", t0: m.t0, ts: tnow() })); } catch {} } }   // NTP-style clock-offset probe: echo the client's t0 with our clock at once (min-RTT wins client-side)
    else if (m.t === "play") playDeck(m.index);                                     // rail transport: play / resume (fire or scrub-to-paused)
    else if (m.t === "pause") pauseDeck(m.index);                                   // rail transport: pause (quantized stop, freeze in place)
    else if (m.t === "stop") stopDeck(m.index);                                     // rail transport: stop (quantized stop, return to start marker)
    else if (m.t === "nav") navDeck(m.index, m.dir);                               // rail transport: prev/next (launch if playing, else load parked)
    else if (m.t === "unload") unloadDeck(m.index);                                // rail transport: unload (clear the deck back to empty; stops it first if playing)
    else if (m.t === "loop") { if (m.bars > 0) setLoop(m.index, m.bars); else clearLoop(m.index, !!m.clear); }
    else if (m.t === "slip") setSlip(m.index, m.on === "toggle" ? "toggle" : !!m.on);   // SLIP LOOP on/off   // pad Loop: set/resize (bars>0), exit (bars 0), CLEAR (Shift, kills the clip's own loop too)
    else if (m.t === "cue") cueDeck(m.index, m.on);                                 // headphones: route this deck to the cue/PFL output (track.solo)
    else if (m.t === "cuedown") {                                                   // hot cue pad (slot) or transport CUE (no slot) PRESSED - hold-to-play semantics
      if (m.slot != null) {
        const d = decks[m.index], ctx = deckCtx[m.index];
        if (d && ctx && (!m.key || !ctx.cueFp || m.key === ctx.cueFp)) {            // same identity guard as setcue: a stale press after a rebind must not jump the wrong track
          const e = d.hotCues && d.hotCues[m.slot];
          if (e && Number.isFinite(e.beat)) cuePress(m.index, e.beat, false, e.loop).catch((e2) => console.error(`cuedown deck ${m.index}:`, e2.message));
        }
      } else cueTransport(m.index, true).catch((e2) => console.error(`cue deck ${m.index}:`, e2.message));
    }
    else if (m.t === "cueup") cueRelease(m.index, !!m.latch).catch((e2) => console.error(`cueup deck ${m.index}:`, e2.message));   // pad / CUE released: return to cue unless latched (released over Play = CUP, keeps playing)
    else if (m.t === "setcue") setCue(m.index, m.slot, m.beat, m.key);              // hot cue: store a numbered jump point (grid-snapped playhead); key verifies the bound track
    else if (m.t === "clearcue") clearCue(m.index, m.slot, m.key);                  // hot cue: delete a numbered jump point (shift-click)
    else if (m.t === "setcuefill") setCueFill(m.index, m.slot, m.on, m.key);        // hot cue: toggle the cue-section background tint (shift-click the cue pad's left half)
    else if (m.t === "setcuecolor") setCueColor(m.index, m.slot, m.color, m.key);
    else if (m.t === "setcuemode") setCueMode(m.index, m.slot, m.mode, m.key);      // hot cue: set/clear the per-cue warp mode (right-click menu)   // hot cue: set/reset a per-cue colour override (right-click menu swatch)
    else if (m.t === "setcueloop") setCueLoop(m.index, m.slot, m.bars, m.key);     // hot cue: set/clear the per-cue LOOP length (right-click menu)
    else if (m.t === "setcueauto") setCueAutoLoop(m.index, m.slot, !!m.on, m.key);  // hot cue: LOOP WHEN REACHED on/off (right-click menu)
    else if (m.t === "keyshift") pitchShiftTo(m.index, m.cents, { ws, echo: true });  // KEY SHIFT: the key chip's drag / menu (absolute cents)
    else if (m.t === "keysync") pitchSync(m.index, { ws, toggle: !!m.toggle });        // KEY SHIFT: double-click (toggle = reset when already synced)
    else if (m.t === "keyreset") pitchShiftTo(m.index, 0, { ws, echo: true });         // KEY SHIFT: back to the clip's own pitch
    else if (m.t === "setcuename") setCueName(m.index, m.slot, m.name, m.key);      // hot cue: rename (double-click its on-wave chip)
    else if (m.t === "resetcues") resetCues(m.index, m.key);                        // shift-click the Cue pill: clear user cues + restore hidden Serato cues
    else if (m.t === "grid.shift") gridShift(m.index, m.delta);                      // grid mode: slide the beatgrid by `delta` beats (MIDI only)
    else if (m.t === "grid.bpm") gridBpmSet(m.index, m.bpm);                         // grid mode: set the clip grid BPM (pivots around the anchor)
    else if (m.t === "grid.origin") gridOrigin(m.index);                             // grid mode: "1.1.1 here" - the SERVER's parked position becomes the downbeat
    else if (m.t === "grid.align") gridAlign(m.index);                               // grid mode: two-point align (Shift-click 1.1.1) - snap to the nearest whole beat, re-derive the BPM
    else if (m.t === "grid.begin") gridBegin(m.index);                               // grid editor opened -> snapshot the Cancel baseline
    else if (m.t === "grid.end") { const c = deckCtx[m.index]; if (c) c.gridSession = false; }   // grid editor closed (any route incl. Cancel) -> hardware jog/nudge return to the plain bend
    else if (m.t === "grid.cancel") gridCancel(m.index);                             // grid editor Cancel -> restore the session baseline
    else if (m.t === "grid.nudge") gridNudge(m.index, m.phase, m.delta);             // grid mode, PLAYING deck: glide ramp (start/adjust/end) - beatmatch that commits to the grid
    else if (m.t === "grid.revert") gridRevert(m.index);                             // grid mode: restore this file's previous grid
    else if (m.t === "deck.warp") deckWarp(m.index, m.on !== false).catch((e) => console.error(`deck.warp: ${e.message}`));   // grid mode: the WARP pad - warp the deck copy on the stored grid, or play unwarped (remembered on the row)
    else if (m.t === "grid.confirm") gridConfirm(m.index);                           // grid mode: bless the current grid as this file's grid (store only)
    else if (m.t === "grid.usestored") gridUseStored(m.index);                       // grid mode: re-apply this file's stored grid (stale re-drop)
    else if (m.t === "grid.analyze") analyzeTracks(m.files);                         // legacy alias: grid scan is part of Analyze now, and Analyze is the ONE verb
    else if (m.t === "grid.analyze.cancel") cancelAnalyze();                        // Library: the one Cancel - every run and every re-arm (a prep settle-wait aborts honestly)
    else if (m.t === "grid.apply") gridApplyProposals(m.files, ws).catch((e) => console.error("grid apply:", e.message));   // Library: rewrite CONFIDENT proposals' grids via the prep runner (m.files scopes; omitted = all)
    else if (m.t === "grid.applyall") gridApplyProposals(null, ws).catch((e) => console.error("grid apply:", e.message));       // legacy alias of grid.apply without files
    else if (m.t === "grid.ignore") gridIgnoreProposals(m.files);                    // Library: dismiss pending proposals; scoped = also the review "Keep" (clears a drop-warp review flag)
    else if (m.t === "grid.accept") gridAcceptProposals(m.files);                    // Library review "Fix at N": promote a low-confidence proposal into the Apply batch
    else if (m.t === "prep.disk") prepDiskFiles(m.files, !!m.keep, ws).catch((e) => console.error("prepare:", e.message));   // Library: Prepare (analysis + grid, clip deleted) / Add to set (clip kept) for disk rows
    else if (m.t === "grid.promode") gridProMode(m.files).catch((e) => console.error("promode:", e.message));   // Library right-click: set Complex Pro on warped-but-not-Pro tracks (runner promode job)
    else if (m.t === "analyze.tracks" || m.t === "analyze.start") analyzeTracks(m.files, { force: !!m.force }).catch((e) => console.error("analyze:", e.message));   // Library "Analyze", the ONE verb: the Live half while nothing plays, then the app half
    else if (m.t === "analyze.fresh") analyzeFresh(m.files, ws);                         // Library right-click "Re-analyze": purge the files' cache entries + drop sticky ignores + force-Analyze them
    else if (m.t === "analyze.cancel") cancelAnalyze();                             // Library "Cancel": the same one verb as grid.analyze.cancel
    else if (m.t === "prep.status") { try { ws.send(JSON.stringify({ t: "prep.status", ...prepRunner.status(), analyzing: analyzeRunning || analyzeLiveHalfOn || analyzeQueued(), proposals: pendingWorkCount(), detail: pendingWorkDetail() })); } catch {} }   // UI resync after reconnect/reload: runner snapshot, is Analyze still going, pending-fix detail
    else if (mixer && typeof m.t === "string" && m.t.startsWith("mixer.")) mixer.handleMessage(m, ws);   // control surface: subscribe / set / reset / map / colour / cfg (own namespace)
    else if (midi && typeof m.t === "string" && m.t.startsWith("midi.")) midi.handleMessage(m, ws);      // [midi seam] MIDI manager: hello / enable / assign / learn / bind (own namespace)
  });
  ws.on("close", () => { wsClients.delete(ws); if (ws.uiClient) for (const c of deckCtx) if (c) c.gridSession = false;   // a window died mid-session (no grid.end): the flag must not dangle, it reroutes hardware jogs to grid corrections
    if (ws.uiClient && ![...wsClients].some((c) => c.uiClient)) releaseOrphanCueHolds();   // same for a cue hold: a dangling hold makes the next Play LATCH and the next CUE release-all
    if (mixer) mixer.onClientDisconnect(ws); if (midi) midi.onClientDisconnect(ws); });
});

// ableton-js clears every listener on disconnect and never re-subscribes: each reconnect re-runs the full wiring. Disconnect freezes the playheads.
let firstConnect = true;
function wireConnectionEvents() {
  ableton.on("disconnect", () => {
    liveConnected = false; rigReady = false;
    live.batch = null; live.launch = false; batchProbe = null; probeGen++;             // the next connect re-probes the script (it may be newer, or older, than this one)
    launchDropAll();                                                                   // THE LAUNCH: no job answers across a disconnect
    diag.setConnected(false); diag.count("disconnects"); diag.event("warn", "bridge", "disconnect (Live closed / control surface off)");
    console.error("⚠  Lost connection to Live (control surface disabled or Live closed). Waiting for reconnect…");
    live.isPlaying = false; live.playing = live.playing.map(() => false);
    flushTick();                                                   // freeze playheads immediately
    broadcastHealth();                                             // grey the LIVE pill with a real reason ("Live not connected")
    broadcast({ t: "status", msg: "Lost connection to Ableton Live - waiting for it to come back.", kind: "hint" });
  });
  ableton.on("error", (e) => { diag.count("bridgeErrors"); diag.event("error", "bridge", String(e?.message || e)); console.error("ableton-js:", e?.message || e); });
  ableton.on("connect", () => {
    liveConnected = true;
    if (!firstConnect) readLiveVersion();                          // a reconnect can be a different Live (12 quit, 11 opened)
    if (!firstConnect) probeBatch();                               // every reconnect: the script behind this session decides (the first connect probes from start().then, under the runtime timeout) decides
    diag.setConnected(true, firstConnect ? "start" : "reconnect");   // records connectMs into the session on the FIRST connect
    broadcastHealth();                                             // bridge is back -> let the pill go live even before the first tick
    armDeferredLiveHalf();                                         // an Analyze whose Live half waited for Live goes now
    if (firstConnect) { firstConnect = false; return; }            // initial connect handled by main()'s start().then
    diag.count("reconnects"); diag.event("info", "bridge", "reconnected -> rebuilding decks");
    liveProjectDir = undefined; browserFolderCache.clear(); browserRootsCache = { at: 0, roots: [], json: browserRootsCache.json };   // a new session of Live: its browser tree and project are read again
    broadcast({ t: "status", msg: "Reconnected to Ableton Live.", kind: "hint" });
    const p = rewireGate();                                        // a connect during a running rewire queues ONE more after it (bridge-health.js)
    if (p) p.catch((e) => console.error("reconnect rewire:", e.message));
  });
}
let reconnectSig = null;
const rewireGate = createRewireGate(async () => {
    if (!liveConnected) return;
    console.log("✅ Reconnected to Live — rebuilding decks + listeners…");
    const prevSig = reconnectSig ?? trackSig();                    // snapshot the pre-reconnect track set (songTracks survives teardownDecks; setup->buildAllDecks refreshes it)
    reconnectSig = prevSig;
    rescanChain = rescanChain.catch(() => {}).then(async () => {
      await rebuildKeepingLoads(setup);                            // setup re-reads transport/selection + re-adds every listener (incl. a fresh "tracks" listener); parked loads and a playing clip's state ride through a same-set reconnect
      // Rescan the Library only when the track-id signature changed (a different set); a same-set reconnect scanning every time cascaded into bridge timeouts.
      if (trackSig() !== prevSig) {                                // another set (or Live restarted): nothing the app remembers by clip or cell belongs here
        appCopies.clear(); agOrigByClip.clear(); pitchOrigByClip.clear();
        rehydrateDiskCopies();                                     // this set's own records come back by track name; another set's are forgotten
        poolPendingSweep().catch((e) => console.error("[stems] pool sweep:", e.message));
        if (library) { library.invalidate(); library.scan().catch(() => {}); }
      }
      for (const ws of wsClients) { try { ws.send(JSON.stringify({ t: "reload" })); } catch {} }
      reconnectSig = null;
    });
    await rescanChain;
});

let evictedPeerNote = false;   // true once at boot if we had to stop a leftover server -> surfaced to the first client (status bar)
let remoteScriptPatchedNote = false;   // true once at boot if we auto-updated the installed Remote Script -> "restart Live" hint
async function main() {
  console.log(`DJ Waveforms server v${VERSION}`);
  console.log(`  data dir: ${appDataDir()}`);
  // SINGLETON, FIRST THING: evict any prior server before opening the bridge (two clients on Live's one port = "No Signal").
  let _claim = { evicted: false, pid: 0 };
  try {
    _claim = await claimInstance(PORT);
    if (_claim.evicted) { evictedPeerNote = true; console.log(`🧹 Stopped a leftover server (pid ${_claim.pid}) that was holding the Live bridge.`); }
  } catch (e) { console.error("instance claim:", e.message); }
  // Diagnostics session now: gap since the previous launch, eviction, boot timeline.
  diag.ingestBootTrace(process.env.DJWF_BOOT_TRACE);   // Electron main.js's pre-spawn timings (reclaim/evict window the server clock can't see)
  if (process.env.DJWF_RESTART_INDEX != null) diag.setRestartInfo({ index: parseInt(process.env.DJWF_RESTART_INDEX || "0", 10) || 0, max: parseInt(process.env.DJWF_MAX_RESTARTS || "3", 10) || 3 });
  diag.startSession({ version: VERSION, port: PORT, platform: `${process.platform}/${process.arch}`,
    runtime: process.versions.electron ? `electron ${process.versions.electron}` : `node ${process.versions.node}`,
    flags: process.execArgv, evicted: _claim.evicted, evictedPid: _claim.pid });
  guardParent();   // app child only: self-exit a few seconds after Electron dies, even on force-quit/kill -9 (no-op for a plain dev server)
  // Re-install a Remote Script that is not this build's (remote-script.js installedIsStale), once per change.
  try {
    if (remoteScript.installedIsStale()) {
      const r = remoteScript.installScript();
      remoteScriptPatchedNote = true;
      console.log(`🔧 Re-installed the AbletonJS Remote Script -> ${r.dest}. Restart Ableton Live to apply.`);
      diag.event("info", "remote-script", "auto-reinstalled the Remote Script (restart Live to apply)");
      broadcast({ t: "status", msg: "Ableton bridge script updated - please restart Ableton Live to apply it.", kind: "hint" });
    }
  } catch (e) { console.error("remote-script auto-patch:", e && e.message); }
  // Serve UI + API BEFORE Live connects: the window and "Install Remote Script" must work with Live not running.
  server.on("error", (e) => { console.error("HTTP server error:", e?.message || e); process.exit(1); });   // e.g. EADDRINUSE -> exit cleanly (the desktop wrapper restarts us) instead of an uncaught crash
  server.listen(PORT, "127.0.0.1", () => { diag.mark("http-listen", { port: PORT }); console.log(`\n🎚  DJ Waveforms:  http://localhost:${PORT}\n`); });
  // Data folder reachability poll (store.js): back = reconcile, gone = local mirror; the Settings row is told.
  const pushDataFolder = () => broadcast({ t: "datafolder", ...dataFolderInfo(), stores: storesInfo() });
  startStorePoll({ onOnline: pushDataFolder, onOffline: pushDataFolder });
  onStoreNotice((n) => { const m = { t: "status", msg: n.msg, kind: "warn" }; if ([...wsClients].some((w) => w.uiClient)) broadcast(m); else storeNoticeWait.push(m); });
  startOwnerHeartbeat();   // advisory: names this computer in the chosen folder's owner.json so the other one is told (data-store.js)
  wireConnectionEvents();
  // License + update loops start AFTER listen; silent on failure (offline stays licensed).
  license.startBackground();
  updateCheck.start();
  warmupAnalysis().then((r) => { if (r) diag.event("info", "warmup", `analysis worker pre-JIT: ${r.ms}ms (small = JIT engaged; multiple seconds = still interpreted)`); }).catch(() => {});   // pre-JIT the decode worker now (overlaps the bridge connect) so the first track isn't the cold one
  // BRIDGE HEALTH SAMPLER: a ping every 15 s while connected; on healthy->stale, capture a census for the report.
  let _wasStale = false;
  setInterval(async () => {
    diag.setAnalysisWorker(workerStatus());
    if (!liveConnected) { _wasStale = false; return; }
    let ms = null, ok = false;
    try { const t0 = performance.now(); await Promise.race([ableton.internal.get("ping"), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000))]); ms = +(performance.now() - t0).toFixed(1); ok = true; } catch { ok = false; }
    diag.setProbe(ms, ok);
    const stale = diag.isStale({ isPlaying: live.isPlaying });
    if (stale && !_wasStale) { diag.event("warn", "stale", `bridge went STALE (ping ${ok ? ms + "ms" : "FAILED"}, playing=${live.isPlaying})`); diag.census().then((c) => diag.event("warn", "stale", "census at stale onset", { appProcessCount: c.appProcessCount, orphanCount: c.orphanCount })).catch(() => {}); }
    _wasStale = stale;
  }, 15000).unref();
  // ableton.start() resolves on Live's first connect (never rejects when Live is absent); setup runs once via .then.
  // DJ_LIVE=0 (dev): bridge off, so a second server never fights for Live's single client port.
  if (process.env.DJ_LIVE === "0") { console.log("[dev] DJ_LIVE=0: the Live bridge is off - the Library serves without it"); return; }
  console.log("Connecting to Live (select 'AbletonJS' as a Control Surface)...");
  diag.mark("bridge-start-called");   // t=now; the gap to "bridge-connected" below IS the connect latency that grows on rapid restarts
  ableton.start().then(() => {
    liveConnected = true;
    probeBatch();
    diag.mark("bridge-connected", { sinceStartMs: diag.sinceBoot() });
    readLiveVersion();
    console.log("✅ Connected to Live.");
    // Serialize the initial setup on rescanChain so a reconnect during it can't run a second concurrent setup.
    rescanChain = rescanChain.catch(() => {}).then(async () => {
      await setup();
      diag.markDecksBuilt();                                          // end of the cold-start critical path: decks built + listeners wired
      rehydrateDiskCopies();                                          // last session's disk-created clips re-enter the sweep's care
      poolPendingSweep().catch((e) => console.error("[stems] pool sweep:", e.message));
      if (library) library.scan().catch(() => {});                   // warm the library cache in the background
      for (const ws of wsClients) { try { ws.send(JSON.stringify({ t: "reload" })); } catch {} }   // a client that loaded pre-connect now refetches decks
    }).catch((e) => console.error("initial setup:", e?.message || e));   // a timed-out tempo get must NOT become an unhandled rejection (= process death); reconnect re-runs setup
  }).catch((e) => console.error("Live connection error:", e?.message || e));
}
main().catch((e) => { console.error("❌ Fatal:", e.message || e); process.exit(1); });
