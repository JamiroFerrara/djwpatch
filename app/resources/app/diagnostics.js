// diagnostics.js - always-on, zero-config recorder for the bridge + startup lifecycle.
//
// WHY: the app's real pain is not slow analysis but the LIVE BRIDGE: slow connects, a "LIVE" that goes stale, leftover
// server processes. server.log is TRUNCATED every launch, so the across-restart pattern needs its own record. This module
// captures the bridge's connect / disconnect events, a boot timeline, a process census and a per-session summary
// persisted across launches, so the fast/slow pattern and its cause show up at a glance and the user can Copy one report.
//
// PURE OBSERVATION: it never changes bridge/transport behaviour and never throws into a caller. Cheap: events are
// infrequent (handshake, connect, deck build); ticks are summarised as a rate, never logged per-tick.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { appDataDir, dataPath, writeJsonAtomic, readJsonSafe, dataFolderInfo } from "./data-store.js";

const PERF0 = performance.now();        // monotonic origin (this module loads near process start)
const BOOT_WALL = Date.now();           // wall clock at boot, for gap-since-last-shutdown math
export const sinceBoot = () => Math.round(performance.now() - PERF0);   // ms since this process started
const isoTime = (ms = Date.now()) => new Date(ms).toISOString();

const LOG = dataPath("diagnostics.log");        // append-only JSONL, NOT truncated per launch (rotated by size at boot)
const STATE = dataPath("diag-state.json");      // { lastSeenAt, pid } - last process's heartbeat, read by the NEXT launch
const HISTORY = dataPath("diag-history.json");  // [ per-session summary ] capped - reveals the across-restart pattern
const RING_MAX = 1000;                           // recent events held in memory for the API/report
const HISTORY_MAX = 40;

const ring = [];                 // recent events { t, level, tag, msg, data }
const timeline = [];             // boot milestones { t, phase, detail }
const counters = { loopBlocks: 0, disconnects: 0, reconnects: 0, heartbeatFails: 0, decksBuilt: 0, analyses: 0, bridgeErrors: 0, bridgeTimeouts: 0, bridgeLog: 0 };
const bridgePorts = { client: null, server: null };   // last ports seen in the ableton-js handshake (the "new port every time")
const bridgeLatency = [];        // periodic ping samples { t, ms, ok } - catches INTERMITTENT staleness (latency creeping up, then failing)
let loopLag = { count: 0, maxMs: 0, totalMs: 0 };     // event-loop blocks (>150ms): the Electron-42 GC stall that ages ticks + can drop the bridge
let session = null;              // the current session summary (also written to history so a hard-kill still leaves a record)
let prevState = null;            // previous process's diag-state (for gap-since-shutdown)
let analysisWorker = null;       // { enabled, alive, givenUp, failures } from analysis-runner (is decode off-loop or SYNC-blocking the bridge?)
let bootTrace = null;            // PRE-SPAWN phase timings handed off by main.js (electron-ready -> pickPort/reclaim -> spawn) - invisible to the server clock otherwise
let restartInfo = null;          // { index, max } - which server (re)start of this app session we are (main.js auto-restarts a crashed child)
let logFd = -1;
let firstConnectStamped = false;

const health = {
  connected: false, connectedVia: null, connectedAt: null,
  lastTickAt: null, lastProbeMs: null, lastProbeOk: null, lastProbeAt: null, lastGoodAt: null,
};

// ---- low-level recording ------------------------------------------------------------------------------------
function openLog() {
  if (logFd >= 0) return;
  try {
    // rotate once at boot if the log got big, so it never grows without bound but we keep one prior file
    try { const st = fs.statSync(LOG); if (st.size > 3 * 1024 * 1024) fs.renameSync(LOG, LOG + ".1"); } catch {}
    logFd = fs.openSync(LOG, "a");
  } catch { logFd = -1; }
}
function appendLog(rec) {
  if (logFd < 0) return;
  try { fs.write(logFd, JSON.stringify(rec) + "\n", () => {}); } catch {}   // async, fire-and-forget; never block a caller
}

// Record one event into the in-memory ring (+ the JSONL file for everything except high-volume debug).
export function event(level, tag, msg, data) {
  const rec = { t: sinceBoot(), at: isoTime(), level, tag, msg };
  if (data !== undefined) rec.data = data;
  ring.push(rec); if (ring.length > RING_MAX) ring.shift();
  if (level !== "debug") appendLog(rec);
  return rec;
}

// A boot milestone (boot -> listen -> start -> connect -> decks). Ordered, cheap, shown at the top of the report.
export function mark(phase, detail) {
  const m = { t: sinceBoot(), at: isoTime(), phase };
  if (detail !== undefined) m.detail = detail;
  timeline.push(m);
  appendLog({ t: m.t, at: m.at, level: "mark", tag: "timeline", msg: phase, data: detail });
  return m;
}

export function count(name, by = 1) { if (name in counters) counters[name] += by; }

// ---- analysis timing (per-track: where the seconds actually go) ---------------------------------------------
// Records every decode+peaks/bands run so the report shows how long analysis takes and WHICH stage owns it -
// read (I/O: cloud/AV/disk), decode (WASM), or compute (the biquad pass). A disk-cache or LRU hit logs near-0.
const baseName = (p) => String(p || "").split(/[\\/]/).pop();
const analysis = { runs: 0, cacheHits: 0, totalMs: 0, maxMs: 0, slowest: null, sumRead: 0, sumDecode: 0, sumCompute: 0, recent: [] };
export function recordAnalysis(rec = {}) {
  count("analyses");
  const e = { at: isoTime(), t: sinceBoot(), file: baseName(rec.file), source: rec.source || "?", ...rec };
  e.file = baseName(rec.file);
  if (rec.cached) { analysis.cacheHits++; }
  else {
    analysis.runs++;
    const tot = rec.totalMs || 0;
    analysis.totalMs += tot; analysis.sumRead += rec.readMs || 0; analysis.sumDecode += rec.decodeMs || 0; analysis.sumCompute += rec.computeMs || 0;
    if (tot > analysis.maxMs) { analysis.maxMs = tot; analysis.slowest = { file: baseName(rec.file), totalMs: Math.round(tot), readMs: Math.round(rec.readMs || 0), decodeMs: Math.round(rec.decodeMs || 0), computeMs: Math.round(rec.computeMs || 0), durSec: rec.durSec || null }; }
  }
  analysis.recent.push(e); if (analysis.recent.length > 60) analysis.recent.shift();
  const stage = rec.cached ? "cache-hit" : `${Math.round(rec.totalMs || 0)}ms (read ${Math.round(rec.readMs || 0)} / decode ${Math.round(rec.decodeMs || 0)} / compute ${Math.round(rec.computeMs || 0)}${rec.workerMs != null ? ` / worker ${Math.round(rec.workerMs)}` : ""})${rec.decode ? ` decode=${rec.decode}` : ""}${rec.wasm ? ` compute=${rec.wasm}` : ""}`;
  event(rec.cached ? "debug" : "info", "analysis", `${baseName(rec.file)}  ${stage}${rec.durSec ? `  [${rec.durSec}s audio]` : ""}`);
  // Persist only when the persisted field actually changed: cache hits don't bump analysis.runs, and each
  // persist is a sync fsync'd ~40KB history rewrite ON the event loop - six of them used to land mid-deck-build
  // at every boot for nothing. Cache-hit tallies still reach the history via session.counters at shutdown.
  if (session && session.analyses !== analysis.runs) { session.analyses = analysis.runs; persistSession(); }
}
// ---- client renderer health (pushed by ui/app.js over WS as a {t:"perf"} summary every ~10s) -----------------
// The render loop runs in the BROWSER, which this recorder can't see - so the UI measures itself (painted-frame
// interval p50/p95, paint duration, texture builds, the quality-governor level, and a GPU probe that names
// SwiftShader when Chromium fell back to software rasterization) and pushes the numbers here. A weak-laptop report
// then shows the render story next to the bridge story.
let clientPerf = null, clientPerfPeak = null, softwareGpuLogged = false;
export function recordClientPerf(m = {}) {
  clientPerf = { ...m, at: isoTime() }; delete clientPerf.t;
  if (m.p95 != null && (!clientPerfPeak || m.p95 > clientPerfPeak.p95)) clientPerfPeak = { p95: m.p95, level: m.level, fps: m.fps, at: isoTime() };
  if (m.gpu && m.gpu.software && !softwareGpuLogged) { softwareGpuLogged = true; event("warn", "renderer", `GPU acceleration OFF - software rasterization (${m.gpu.webgl})`); }
}
function analysisSummary() {
  const n = analysis.runs || 0;
  return { runs: n, cacheHits: analysis.cacheHits, avgMs: n ? Math.round(analysis.totalMs / n) : null, maxMs: Math.round(analysis.maxMs),
    avgReadMs: n ? Math.round(analysis.sumRead / n) : null, avgDecodeMs: n ? Math.round(analysis.sumDecode / n) : null, avgComputeMs: n ? Math.round(analysis.sumCompute / n) : null,
    slowest: analysis.slowest, recent: analysis.recent.slice(-20) };
}

// ---- ableton-js logger bridge (the key hook) ----------------------------------------------------------------
// Replaces the `quiet` logger so the bridge's lifecycle shows up ("Connecting to Live", "Got connection!", "Heartbeat
// failed", "Live disconnected"). Debug lines (one per flushed command batch) are counted, never kept: they would push
// the events that matter out of the ring.
export function makeBridgeLogger(passthroughError = console.error) {
  const handle = (level, args) => {
    count("bridgeLog");
    if (level === "debug") return;
    const msg = String(args[0] ?? "");
    if (/^Reconnecting to Live/.test(msg)) { count("reconnectAttempts"); return; }   // one per 0.25-2 s while Live is closed
    const data = args.length > 1 ? args[1] : undefined;
    const port = data && typeof data === "object" ? (data.port ?? null) : null;
    if (port != null) { if (/client/i.test(msg) || /bound/i.test(msg)) bridgePorts.client = port; else if (/server/i.test(msg)) bridgePorts.server = port; }
    if (/heartbeat failed/i.test(msg)) count("heartbeatFails");
    event(level, "bridge", msg, data);
  };
  return {
    debug: (...a) => handle("debug", a),
    info: (...a) => handle("info", a),
    warn: (...a) => handle("warn", a),
    error: (...a) => { handle("error", a); try { passthroughError(...a); } catch {} },
  };
}

// ---- health (passive freshness + on-demand round-trip) ------------------------------------------------------
export function setConnected(connected, via) {
  health.connected = !!connected;
  if (connected) { health.connectedVia = via || "start"; health.connectedAt = Date.now();
    if (session && !firstConnectStamped) { firstConnectStamped = true; session.connectMs = sinceBoot(); session.clientPort = bridgePorts.client; persistSession(); } }
}
export function noteTick() { health.lastTickAt = Date.now(); }        // passive: realtime events are flowing
export function setProbe(ms, ok) { health.lastProbeMs = ms; health.lastProbeOk = ok; health.lastProbeAt = Date.now(); if (ok) health.lastGoodAt = Date.now();
  bridgeLatency.push({ t: sinceBoot(), ms, ok }); if (bridgeLatency.length > 300) bridgeLatency.shift(); }

// PRE-SPAWN timeline from main.js (Electron ready -> pickPort/reclaim -> spawn): on Windows the reclaim/evict of a
// leftover server runs BEFORE this process exists, so without this handoff the slowest part of a bad startup is invisible.
export function ingestBootTrace(trace) { try { bootTrace = typeof trace === "string" ? JSON.parse(trace) : (trace || null); } catch { bootTrace = null; } }
export function setRestartInfo(info) { restartInfo = info || null; }
// analysis-runner's worker health: if it has GIVEN UP, every track decodes on the main thread (SYNC) and blocks the bridge.
export function setAnalysisWorker(s) { analysisWorker = s || null; }
// event-loop block (>150ms). Tracked as count + max + total so the report shows the SEVERITY, not just that it happened.
export function noteLoopBlock(ms) { loopLag.count++; loopLag.totalMs += ms; if (ms > loopLag.maxMs) loopLag.maxMs = ms; }
// periodic bridge ping sample (server runs it ~every 15s while connected). Same store as setProbe.

// Snapshot of the machine - cores (worker-pool sizing + whether "one core busy" = 100/cores), memory pressure, load.
export function system() {
  const cpus = os.cpus() || [];
  const mu = process.memoryUsage();
  return {
    platform: `${process.platform}/${process.arch}`, cores: cpus.length, cpu: (cpus[0] && cpus[0].model) || null,
    loadavg: typeof os.loadavg === "function" ? os.loadavg().map((n) => +n.toFixed(2)) : null,
    totalMemMB: Math.round(os.totalmem() / 1048576), freeMemMB: Math.round(os.freemem() / 1048576),
    rssMB: Math.round(mu.rss / 1048576), heapUsedMB: Math.round(mu.heapUsed / 1048576),
  };
}

// AbletonJS Remote-Script (plugin) + Live versions - informational. The Remote Script governs how the bridge cleans
// up a dropped client, so knowing it helps judge whether updating Live/the script would help; the app should still be
// robust on any version. Captured once on connect.
const versions = { plugin: null, live: null };
export function setBridgeVersions(v = {}) { if (v.plugin != null) versions.plugin = v.plugin; if (v.live != null) versions.live = v.live;
  if (session) { session.bridgeVersions = { ...versions }; persistSession(); } event("info", "bridge", `versions: plugin=${versions.plugin ?? "?"} live=${versions.live ?? "?"}`); }

// stale = the "green pill but not really talking to Live" state: connected, yet no fresh realtime events while
// playing, or the on-demand ping round-trip failed/was slow. Computed from a small live snapshot passed by the server.
function staleness(live) {
  if (!health.connected) return { stale: false, reason: null };
  const now = Date.now();
  const tickAge = health.lastTickAt ? now - health.lastTickAt : null;
  if (live && live.isPlaying && tickAge != null && tickAge > 4000) return { stale: true, reason: `playing but no realtime tick for ${(tickAge / 1000).toFixed(1)}s` };
  if (health.lastProbeOk === false) return { stale: true, reason: "bridge ping round-trip failed" };
  if (health.lastProbeMs != null && health.lastProbeMs > 3000) return { stale: true, reason: `bridge ping slow (${health.lastProbeMs}ms)` };
  return { stale: false, reason: null };
}

export function isStale(live) { return staleness(live).stale; }   // for the server's background sampler / stale auto-capture

// ---- process census -----------------------------------------------------------------------------------------

// Enumerate node/electron/DJ-Waveforms processes with parent + start time so ACCUMULATING ORPHANS are visible
// (the leftover-server theory behind the growing connect delay). Best-effort, async, off the hot path.
function listProcesses() {
  return new Promise((res) => {
    const want = /(node|electron|dj\s?waveforms|djwaveforms|server\.js)/i;
    const finish = (procs) => res(procs.filter((p) => want.test(p.name || p.cmd || "")).slice(0, 60));
    try {
      if (process.platform === "win32") {
        // PowerShell gives PPID + creation time + name (tasklist/wmic don't, or are being removed) - the data orphan-hunting needs.
        const ps = `Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'node|electron|DJ' } | Select-Object ProcessId,ParentProcessId,CreationDate,Name | ConvertTo-Json -Compress`;
        execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 6000, maxBuffer: 1 << 22 }, (e, o) => {
          if (e) return res([]);
          try { let j = JSON.parse(o); if (!Array.isArray(j)) j = [j];
            finish(j.map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, started: String(p.CreationDate || "") }))); }
          catch { res([]); }
        });
      } else {
        execFile("ps", ["-axo", "pid=,ppid=,lstart=,command="], { timeout: 4000, maxBuffer: 1 << 22 }, (e, o) => {
          if (e) return res([]);
          const procs = String(o).split(/\r?\n/).map((line) => {
            const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.{24})\s+(.*)$/);
            if (!m) return null;
            return { pid: Number(m[1]), ppid: Number(m[2]), started: m[3].trim(), name: m[4], cmd: m[4] };
          }).filter(Boolean);
          finish(procs);
        });
      }
    } catch { res([]); }
  });
}

// Our app-data dir + any SIBLING dirs that look like ours (the "DJWaveforms vs dj-waveforms" duplicate). Two data dirs
// = fragmented state: our singleton server.lock, cues, and these diagnostics could split across them, so a second build
// reading a different dir won't see (and can't evict) the first -> two servers fighting Live's bridge. Flags duplicates.
function dataDirInfo() {
  const dir = appDataDir();
  const info = { dir, siblings: [], dataFolder: dataFolderInfo() };   // dataFolder = where the precious stores live (a chosen folder, or this dir), with any unreachable pointer / conflicted copies
  try {
    const parent = path.dirname(dir);
    for (const name of fs.readdirSync(parent)) {
      if (!/dj[-_ ]?waveforms/i.test(name)) continue;
      const full = path.join(parent, name);
      let mtime = null; try { const st = fs.statSync(full); if (!st.isDirectory()) continue; mtime = st.mtimeMs; } catch { continue; }
      const keyFiles = [];
      for (const f of ["server.lock", "diag-state.json", "diagnostics.log", "cues.json", "library.json", "window.json", "v8flags.txt"]) { try { fs.accessSync(path.join(full, f)); keyFiles.push(f); } catch {} }
      info.siblings.push({ name, isOurs: full === dir, ageMs: mtime ? Date.now() - mtime : null, keyFiles });
    }
  } catch {}
  info.duplicate = info.siblings.length > 1;
  return info;
}

export async function census() {
  const [processes] = await Promise.all([listProcesses()]);
  // ORPHAN detection by PARENT pid, not name: on Windows Electron's OWN helpers (renderer/GPU/utility/network) are ALL
  // named "DJ Waveforms.exe" and are children of our Electron main (= our ppid), so a name match alone hugely over-counts.
  // A real leftover server is parented to a DIFFERENT (old/dead) Electron - so: server-like, not us, parent != our parent,
  // parent != us. ELECTRON_RUN_AS_NODE means our server child is also "DJ Waveforms.exe"; the ppid test is what separates them.
  const serverLike = (p) => /server\.js|dj[-_ ]?waveforms/i.test(p.name || p.cmd || "");
  // exclude: us (pid), our Electron MAIN (== our ppid; it's "DJ Waveforms.exe" but parented to the launcher, not an orphan),
  // our siblings (Electron's helpers, ppid == our ppid), and our own children. What's left = server-like + parented to a
  // DIFFERENT (old/dead) Electron = a genuine leftover.
  const orphans = processes.filter((p) => serverLike(p) && p.pid !== process.pid && p.pid !== process.ppid && p.ppid !== process.ppid && p.ppid !== process.pid);
  return {
    self: { pid: process.pid, ppid: process.ppid },
    tmpDir: os.tmpdir(),
    dataDirs: dataDirInfo(),
    processes,
    appProcessCount: processes.filter(serverLike).length,   // all app-named processes (incl. Electron's own helpers - NOT orphans)
    orphans: orphans.map((p) => ({ pid: p.pid, ppid: p.ppid })),
    orphanCount: orphans.length,                            // server-like processes parented elsewhere = genuine leftovers
  };
}

// ---- session + cross-launch history (the fast/slow pattern) -------------------------------------------------
function loadHistory() { const h = readJsonSafe(HISTORY, []); return Array.isArray(h) ? h : []; }
function persistSession() {
  if (!session) return;
  try { const h = loadHistory(); h[h.length - 1] && h[h.length - 1]._id === session._id ? (h[h.length - 1] = session) : h.push(session);
    while (h.length > HISTORY_MAX) h.shift(); writeJsonAtomic(HISTORY, h); } catch {}
}

// Called once at boot from the server. Reads the PREVIOUS process's last-seen heartbeat to compute how long the
// app was idle before THIS launch (the variable that flips fast<->slow), then opens a new session record.
export function startSession({ version, port, platform, runtime, flags, evicted, evictedPid } = {}) {
  openLog();
  prevState = readJsonSafe(STATE, null);
  const gap = prevState && prevState.lastSeenAt ? BOOT_WALL - prevState.lastSeenAt : null;
  session = {
    _id: `${process.pid}-${BOOT_WALL}`,
    at: isoTime(BOOT_WALL), pid: process.pid, ppid: process.ppid,
    version: version || null, port: port || null, platform: platform || process.platform, runtime: runtime || null, flags: flags || null,
    gapSincePrevShutdownMs: gap, prevPid: prevState ? prevState.pid : null,
    evicted: !!evicted, evictedPid: evictedPid || null,
    restart: restartInfo, bootTrace, system: system(),
    connectMs: null, clientPort: null, decksBuiltMs: null, orphanCount: null,
    counters: null, status: "running",
  };
  const h = loadHistory(); h.push(session); while (h.length > HISTORY_MAX) h.shift(); writeJsonAtomic(HISTORY, h);
  mark("boot", { version, port, gapSincePrevShutdownMs: gap, evicted: !!evicted, evictedPid: evictedPid || undefined });
  writeState();
  if (heartbeatTimer == null) heartbeatTimer = setInterval(writeState, 10000).unref?.() ?? setInterval(writeState, 10000);
  // census shortly after boot so leftover/orphan processes around launch are captured in the record
  setTimeout(() => { census().then((c) => { if (session) { session.orphanCount = c.orphanCount; session.appProcessCount = c.appProcessCount; persistSession(); } event("info", "census", "boot process census", { appProcessCount: c.appProcessCount, orphanCount: c.orphanCount, orphans: c.orphans }); }).catch(() => {}); }, 1500);
  return session;
}

// last-seen heartbeat: the next launch reads this to know how long we were gone (survives a hard kill to within ~10s).
let heartbeatTimer = null;
function writeState() { try { writeJsonAtomic(STATE, { lastSeenAt: Date.now(), pid: process.pid, connected: health.connected }); } catch {} }

export function markDecksBuilt() { if (session && session.decksBuiltMs == null) { session.decksBuiltMs = sinceBoot(); persistSession(); } mark("decks-built", { ms: sinceBoot() }); }

// Called on a clean exit; also safe if it never runs (the running record already holds connectMs etc.).
export function finalizeSession(reason) {
  if (!session) return;
  session.status = reason || "exit"; session.uptimeMs = sinceBoot(); session.counters = { ...counters };
  session.loopLag = { ...loopLag }; session.analyses = analysis.runs;
  persistSession(); writeState();
}

// ---- auto-diagnosis: turn the raw signals into a few actionable findings (the report's headline) -----------
function computeFindings(rep, censusData) {
  const f = []; const add = (sev, msg) => f.push({ sev, msg });
  const hist = rep.history || [];
  // bridge connect time growing across RAPID restarts (small gap) = the stale-bridge signature
  const rapid = hist.filter((h) => h.gapMs != null && h.gapMs < 90000 && h.connectMs != null);
  if (rapid.length >= 2) { const first = rapid[0].connectMs, last = rapid[rapid.length - 1].connectMs;
    if (last > Math.max(2500, first * 1.8)) add("warn", `Bridge connect time GROWS on rapid restarts (${first}ms -> ${last}ms) - check the process census for a leftover server.`); }
  if (rep.session && rep.session.connectMs > 4000) add("warn", `This launch took ${rep.session.connectMs}ms to reach the bridge${rep.session.gapSincePrevShutdownMs != null && rep.session.gapSincePrevShutdownMs < 90000 ? ` (only ${Math.round(rep.session.gapSincePrevShutdownMs / 1000)}s after the last shutdown = stale state from the previous run)` : ""}.`);
  if (rep.bridge && rep.bridge.stale) add("warn", `Bridge is STALE right now: ${rep.bridge.reason}. Green pill, but realtime data is not flowing.`);
  if (rep.analysisWorker && rep.analysisWorker.enabled && rep.analysisWorker.givenUp) add("warn", "Analysis worker has GIVEN UP - tracks now decode on the MAIN thread (sync), which blocks the Live bridge for seconds per track and can trigger disconnects.");
  const a = rep.analysis;
  if (a && a.runs >= 2) {
    if (a.avgReadMs != null && a.avgReadMs > 3000) add("warn", `Analysis is READ-bound (avg ${a.avgReadMs}ms just reading the file) - points at disk / antivirus / cloud-sync I/O, not our math.`);
    else if (a.avgComputeMs != null && a.avgComputeMs > 4000) add("info", `Analysis is COMPUTE-bound (avg ${a.avgComputeMs}ms in the biquad pass) - a worker pool + inlined filters would speed it up.`);
    else if (a.avgDecodeMs != null && a.avgDecodeMs > 4000) add("info", `Analysis is DECODE-bound (avg ${a.avgDecodeMs}ms WASM decode).`);
  }
  if (loopLag.maxMs > 1000) add("warn", `Event loop blocked up to ${(loopLag.maxMs / 1000).toFixed(1)}s (${loopLag.count} blocks, ${(loopLag.totalMs / 1000).toFixed(1)}s total) - the Electron-42 GC stall; ages ticks/meters and can drop the bridge.`);
  if (rep.counters.bridgeTimeouts > 3) add("warn", `${rep.counters.bridgeTimeouts} bridge command timeouts - Live is slow to answer (busy / overloaded bridge socket).`);
  if (rep.counters.reconnects > 2) add("warn", `${rep.counters.reconnects} bridge reconnects this session - each one tears down + rebuilds every deck (churn).`);
  if (rep.session && rep.session.evicted) add("info", `Evicted a leftover server (pid ${rep.session.evictedPid}) on boot - an orphan was holding the bridge.`);
  if (rep.session && rep.session.orphanCount > 0) add("warn", `${rep.session.orphanCount} leftover server process(es) parented to a dead Electron seen at boot - orphan(s) that may compete for Live's bridge.`);
  if (censusData && censusData.dataDirs && censusData.dataDirs.duplicate) { const locks = censusData.dataDirs.siblings.filter((s) => s.keyFiles.includes("server.lock")); add(locks.length > 1 ? "warn" : "info", `${censusData.dataDirs.siblings.length} app-data folders (${censusData.dataDirs.siblings.map((s) => s.name).join(", ")})${locks.length > 1 ? " - and MORE THAN ONE holds server.lock = the singleton guard is FRAGMENTED (two servers can coexist + fight Live)." : " - likely benign (Electron renderer dir vs our state dir); only one holds the lock."}`); }
  const sys = rep.system; if (sys && sys.freeMemMB != null && sys.freeMemMB < 600) add("warn", `Low free memory (${sys.freeMemMB}MB of ${sys.totalMemMB}MB) - decode of large tracks can thrash / GC-stall.`);   // absolute floor: macOS reports cache as "used" so a ratio false-positives there
  const rd = rep.renderer;
  if (rd && rd.gpu && rd.gpu.software) add("warn", `GPU acceleration is OFF (software rasterization: ${rd.gpu.webgl}) - the canvas renders on the CPU; the app auto-reduces render quality to stay smooth.`);
  if (rd && rd.stepDowns > 0) add("info", `Render quality auto-stepped down ${rd.stepDowns}x (frame drops detected) - now L${rd.level} @ ${rd.fps}fps, frame p95 ${rd.p95}ms.`);
  if (!f.length) add("ok", "No obvious problems detected in this session's data.");
  return f;
}

// ---- report (for /api/diagnostics + the Copy button) --------------------------------------------------------
// Strip personally-identifying data from any text the USER exports/shares (the copied report + the saved log). The
// diagnostics are packed with absolute paths - home dir, %TEMP% rendezvous files, the AppData data dir - all of which
// embed the Windows/macOS account name, plus the machine hostname. Replace the home dir with ~ (catches every path
// under it), the bare account name in any other \user\ path, and the hostname. Best-effort + never throws, so a
// redaction hiccup can never block a copy/save. NOT applied to the in-memory JSON report (never shows paths in the UI).
export function sanitize(text) {
  if (text == null) return text;
  let s = String(text);
  try {
    const esc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const home = os.homedir();
    if (home && home.length >= 3) s = s.split(home).join("~");                                     // C:\Users\<name>\... -> ~\...
    const user = (os.userInfo && os.userInfo().username) || "";
    if (user && user.length >= 3) s = s.replace(new RegExp("([\\\\/])" + esc(user) + "(?=[\\\\/]|$)", "gi"), "$1<user>");   // any other \<name>\ path
    const host = os.hostname && os.hostname();
    if (host && host.length >= 3) s = s.split(host).join("<host>");
  } catch {}
  return s;
}

export function report(live, censusData) {
  const s = staleness(live);
  const history = loadHistory();
  const rep = {
    now: isoTime(), sinceBootMs: sinceBoot(),
    session, system: system(), restart: restartInfo, bootTrace,
    bridge: { ...health, ...s, clientPort: bridgePorts.client, serverPort: bridgePorts.server, versions: { ...versions } },
    bridgeLatency: bridgeLatency.slice(-80),
    loopLag: { ...loopLag },
    analysisWorker,
    renderer: clientPerf ? { ...clientPerf, peak: clientPerfPeak } : null,
    counters: { ...counters },
    analysis: analysisSummary(),
    timeline,
    history: history.map((h) => ({ at: h.at, gapMs: h.gapSincePrevShutdownMs, connectMs: h.connectMs, clientPort: h.clientPort, evictedPid: h.evictedPid, orphanCount: h.orphanCount, loopBlocks: h.counters ? h.counters.loopBlocks : (h.status === "running" ? counters.loopBlocks : null), status: h.status })),
    events: ring.slice(-200),
  };
  rep.findings = computeFindings(rep, censusData);
  return rep;
}

// Human-readable block for the clipboard (so a slow-start cycle can be pasted back verbatim).
export function textReport(live, censusData) {
  const r = report(live, censusData);
  const L = [];
  L.push(`DJ Waveforms diagnostics  -  ${r.now}`);
  if (r.session) L.push(`session: v${r.session.version}  ${r.session.platform}  ${r.session.runtime || ""}  pid ${r.session.pid}  port ${r.session.port}  flags [${(r.session.flags || []).join(" ")}]${r.restart ? `  (server start ${r.restart.index + 1}/${r.restart.max + 1})` : ""}`);
  const sys = r.system; if (sys) L.push(`system: ${sys.cores} cores  ${sys.cpu || "?"}  mem ${sys.freeMemMB}/${sys.totalMemMB}MB free  rss ${sys.rssMB}MB${sys.loadavg ? `  load ${sys.loadavg.join("/")}` : ""}`);
  L.push("");
  L.push("FINDINGS (auto):");
  for (const fd of r.findings) L.push(`  [${fd.sev.toUpperCase()}] ${fd.msg}`);
  L.push("");
  L.push(`bridge: ${r.bridge.connected ? "CONNECTED" : "not connected"}${r.bridge.stale ? "  STALE (" + r.bridge.reason + ")" : ""}  via=${r.bridge.connectedVia || "-"}  clientPort=${r.bridge.clientPort ?? "-"}  serverPort=${r.bridge.serverPort ?? "-"}  ping=${r.bridge.lastProbeMs ?? "-"}ms  plugin=${r.bridge.versions?.plugin ?? "?"}  live=${r.bridge.versions?.live ?? "?"}`);
  if (r.bridgeLatency && r.bridgeLatency.length) { const oks = r.bridgeLatency.filter((x) => x.ok), fails = r.bridgeLatency.length - oks.length, mx = oks.reduce((m, x) => Math.max(m, x.ms), 0); L.push(`bridge pings: ${r.bridgeLatency.length} samples, ${fails} failed, max ${Math.round(mx)}ms`); }
  L.push(`counters: ${Object.entries(r.counters).map(([k, v]) => `${k}=${v}`).join("  ")}  loopLag(max ${Math.round(r.loopLag.maxMs)}ms/total ${Math.round(r.loopLag.totalMs)}ms)`);
  if (r.analysisWorker) L.push(`analysis worker: ${r.analysisWorker.enabled ? (r.analysisWorker.givenUp ? "GIVEN UP -> sync on main thread" : (r.analysisWorker.alive ? `alive (off-loop, ${r.analysisWorker.workersAlive}/${r.analysisWorker.pool} workers)` : "idle")) : "disabled"}  failures=${r.analysisWorker.failures}`);
  const a = r.analysis;
  L.push(`analysis: ${a.runs} runs (${a.cacheHits} cache-hits)  avg=${a.avgMs ?? "-"}ms  max=${a.maxMs ?? "-"}ms  avg-split read=${a.avgReadMs ?? "-"} decode=${a.avgDecodeMs ?? "-"} compute=${a.avgComputeMs ?? "-"}${a.slowest ? `  slowest=${a.slowest.file} ${a.slowest.totalMs}ms (read ${a.slowest.readMs}/decode ${a.slowest.decodeMs}/compute ${a.slowest.computeMs})` : ""}`);
  const rd = r.renderer;
  if (rd) {
    L.push(`renderer: target ${rd.fps}fps  dpr ${rd.dpr}/${rd.devDpr}  quality L${rd.level} (${rd.mode})  frame p50/p95 ${rd.p50}/${rd.p95}ms  paint p95 ${rd.durP95}ms  drops ${rd.drops}/${rd.frames}  builds ${rd.builds} (${rd.buildMs}ms total, max ${rd.buildMax}ms)  stepDown/Up ${rd.stepDowns}/${rd.stepUps}${rd.peak && rd.peak.p95 !== rd.p95 ? `  peak p95 ${rd.peak.p95}ms@L${rd.peak.level}` : ""}  [${rd.at}]`);
    const g = rd.gpu;
    if (g) L.push(`gpu: ${g.webgl || "?"}${g.software ? "  *** SOFTWARE RASTERIZATION - no GPU acceleration ***" : ""}${g.feature && g.feature.features ? `  [2d_canvas:${g.feature.features["2d_canvas"] || "?"}  compositing:${g.feature.features.gpu_compositing || "?"}]` : ""}`);
  }
  if (a.recent.length) { L.push("recent analyses:"); for (const e of a.recent) L.push(`  ${e.file}  ${e.cached ? "cache-hit" : `${Math.round(e.totalMs || 0)}ms (read ${Math.round(e.readMs || 0)}/decode ${Math.round(e.decodeMs || 0)}/compute ${Math.round(e.computeMs || 0)})`}  [${e.source}]`.slice(0, 160)); }
  L.push("");
  if (r.bootTrace && Array.isArray(r.bootTrace.phases)) {
    L.push("PRE-SPAWN (Electron main.js, ms since Electron ready - the reclaim/evict window the server clock can't see):");
    for (const p of r.bootTrace.phases) L.push(`  ${String(Math.round(p.t)).padStart(6)}ms  ${p.phase}${p.detail ? "  " + JSON.stringify(p.detail) : ""}`);
    L.push("");
  }
  L.push("STARTUP TIMELINE (ms since SERVER process start):");
  for (const m of r.timeline) L.push(`  ${String(m.t).padStart(6)}ms  ${m.phase}${m.detail ? "  " + JSON.stringify(m.detail) : ""}`);
  L.push("");
  L.push("LAUNCH HISTORY (newest last)  gap=idle before launch, connect=ms to bridge:");
  for (const h of r.history) L.push(`  ${h.at}  gap=${fmtGap(h.gapMs)}  connect=${h.connectMs ?? "-"}ms  port=${h.clientPort ?? "-"}  orphans=${h.orphanCount ?? "-"}  evicted=${h.evictedPid ?? "-"}  loopBlocks=${h.loopBlocks ?? "-"}  [${h.status}]`);
  if (censusData) {
    L.push("");
    L.push(`PROCESS CENSUS (${censusData.appProcessCount} app-named, ${censusData.orphanCount} true orphan${censusData.orphanCount === 1 ? "" : "s"}; Electron's own renderer/GPU/utility share the app name):`);
    for (const p of censusData.processes) L.push(`  pid ${p.pid}  ppid ${p.ppid}  ${p.name || p.cmd || ""}  ${p.started || ""}`.slice(0, 160));
    const dd = censusData.dataDirs;
    if (dd) {
      L.push(`data dir (ours): ${dd.dir}`);
      if (dd.dataFolder) L.push(`data folder (precious stores): ${dd.dataFolder.custom ? dd.dataFolder.dir : "default"}${dd.dataFolder.unreachable ? `  *** POINTER NOT REACHABLE (${dd.dataFolder.pointer}) - running on the local copies ***` : ""}${dd.dataFolder.conflicted.length ? `  conflicted copies: ${dd.dataFolder.conflicted.join(", ")}` : ""}`);
      if (dd.duplicate) L.push(`  *** DUPLICATE APP-DATA DIRS - state is fragmented across ${dd.siblings.length} folders: ***`);
      for (const s of dd.siblings) L.push(`  ${s.isOurs ? "->" : "  "} ${s.name}  age=${s.ageMs != null ? (s.ageMs / 1000).toFixed(0) + "s" : "?"}  files=[${s.keyFiles.join(",")}]`);
    }
  }
  L.push("");
  L.push("RECENT EVENTS:");
  for (const e of r.events.slice(-60)) L.push(`  ${String(e.t).padStart(6)}ms  ${e.level.padEnd(5)} ${e.tag}: ${e.msg}${e.data !== undefined ? "  " + JSON.stringify(e.data) : ""}`.slice(0, 200));
  return L.join("\n");
}
function fmtGap(ms) { if (ms == null) return "?"; if (ms < 1000) return ms + "ms"; if (ms < 60000) return (ms / 1000).toFixed(1) + "s"; return (ms / 60000).toFixed(1) + "min"; }
