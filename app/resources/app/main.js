// main.js - Electron main process (ESM). Spawns server.js as a separate Node child and opens a window at http://127.0.0.1:<port>.
// The server owns everything; this file owns only the WINDOW (chrome mode, always-on-top, port, killing the server). window.json lives in the
// server's data dir (data-store.js). docs/packaging.md

import { app, BrowserWindow, ipcMain, clipboard, dialog, shell, screen, session } from "electron";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataPath, writeJsonAtomic, readJsonSafe, appDataDir } from "./data-store.js";
import { reclaimPort } from "./instance-lock.js";   // reclaim port 8721 from our own leftover server before spawning a new one
import { WAVES_MIN, toRect, toSaved, evaporateRect, clampToArea } from "./window-modes.js";   // "Waveforms only" window geometry (pure, tested)

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS_FILE = dataPath("window.json");
const DEFAULT_PORT = 8721;
// Shared secret for /api/graceful-exit (it tears down the bridge): sent to the child via env and as a header on the one legitimate call.
const EXIT_TOKEN = crypto.randomBytes(18).toString("hex");
// 'borderless' = DEFAULT: no title bar; macOS traffic lights, Windows/Linux titleBarOverlay buttons. 'framed' = fallback only (window.json).
// wavesOnly = "Waveforms only"; each mode remembers its own window (bounds / wavesBounds). See window-modes.js.
const DEFAULTS = { alwaysOnTop: false, chrome: "borderless", bounds: null, wavesOnly: false, wavesBounds: null, wavesSquare: false };   // wavesSquare: square-cornered lanes window (creation-time: built frame:false, toggling recreates)

let cfg = { ...DEFAULTS, ...readJsonSafe(SETTINGS_FILE, {}) };
if (!["framed", "borderless"].includes(cfg.chrome)) cfg.chrome = "borderless";   // coerce a stale 'overlay' from an older build
let win = null;
let server = null;          // the spawned server.js child
let port = DEFAULT_PORT;
let quitting = false;       // true once the app is genuinely shutting down (so a server exit doesn't double-quit)
let recreating = false;     // true while swapping the window for a chrome-mode change (so window-all-closed doesn't quit)
let winFrameless = false;   // the CURRENT window was built frame:false: it cannot flip back in place, it must be recreated
let boundsTimer = null;
let serverRestarts = 0;     // bounded auto-restart count for the server child (a transient crash shouldn't kill the app)
const MAX_SERVER_RESTARTS = 3;

// Pre-spawn boot timeline (reclaim/evict before the server exists), handed to the server as DJWF_BOOT_TRACE for diagnostics.
const MAIN_START = Date.now();
const bootPhases = [];
const bootMark = (phase, detail) => { try { bootPhases.push({ t: Date.now() - MAIN_START, phase, ...(detail ? { detail } : {}) }); } catch {} };

function publicCfg() {
  return { isElectron: true, platform: process.platform, alwaysOnTop: cfg.alwaysOnTop, chrome: cfg.chrome, wavesOnly: !!cfg.wavesOnly, wavesSquare: !!cfg.wavesSquare };
}
function saveCfg() { writeJsonAtomic(SETTINGS_FILE, cfg); }

// ---- free port: reclaim 8721 from OUR OWN leftover servers (never a stranger's) so a launch takes over (two servers on Live's bridge = "No Signal").
// Only when 8721 is held by an unrelated app, an ephemeral port. ----
async function pickPort() {
  if (await reclaimPort(DEFAULT_PORT)) return DEFAULT_PORT;
  return await new Promise((res) => {
    const s = net.createServer();
    s.once("error", () => res(DEFAULT_PORT));   // listen(0) shouldn't fail, but never hang boot if it does
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

// ---- the server child: its logs go to server.log in the data dir (truncated per launch, reused on restarts); "inherit" if unopenable ----
let serverLogFd = null;
function serverLogTarget() {
  if (serverLogFd != null) return serverLogFd;
  try { serverLogFd = fs.openSync(dataPath("server.log"), "w"); } catch { serverLogFd = -1; }
  return serverLogFd >= 0 ? serverLogFd : "inherit";
}
// V8 flags for the server child, now only for the Electron-as-node FALLBACK (the server runs under real Node, below).
// Runtime-overridable: v8flags.txt in the data dir or DJWF_V8_FLAGS_OVERRIDE (`--` tokens only); the startup banner logs the live set.
// Electron 31 and earlier get no flags (they don't recognise --no-minor-ms). docs/packaging.md
const ELECTRON_MAJOR = parseInt(process.versions.electron || "0", 10);
const NEEDS_GC_FLAGS = ELECTRON_MAJOR >= 32;
const DEFAULT_V8_FLAGS = [];   // vanilla V8: MinorMS defaults to false in every V8, so --no-minor-ms was a no-op. Re-add flags only if measured jitter says so
// Seeded (all commented) on first run so Windows can be tuned by uncommenting a line + relaunching.
const V8_FLAGS_TEMPLATE = [
  "# v8flags.txt - V8 GC flags for the DJ Waveforms server (Windows playback-stall tuning).",
  "# HOW: uncomment exactly ONE line below (remove its leading #), then fully QUIT and relaunch the app.",
  "# CHECK server.log (this same folder) after ~30s of playback:",
  "#   [startup] line  -> confirms your flags are VERIFIED active",
  "#   'LOOP BLOCKED'  -> the stall; count them over 30s (goal = zero / a few tiny ones)",
  "#   '[gc]'          -> GC churn per 2s (high total-ms = allocation pressure)",
  "# The current default (fixes Mac, NOT Windows) is: --no-minor-ms --max-semi-space-size=2",
  "# Try these IN ORDER, comparing LOOP BLOCKED counts. Most likely winners are first:",
  "",
  "# --no-minor-ms",
  "# --no-minor-ms --max-semi-space-size=16",
  "# --no-minor-ms --max-semi-space-size=64",
  "# --no-minor-ms --max-semi-space-size=128",
  "# --max-semi-space-size=64",
  "# --single-threaded-gc --no-minor-ms",
  "",
].join("\n");
function resolveServerV8Flags() {
  if (!NEEDS_GC_FLAGS) return { flags: [], source: `electron ${ELECTRON_MAJOR} (pre-MinorMS, no GC flags needed)` };
  const parse = (s) => String(s || "").split(/\s+/).map((t) => t.trim()).filter((t) => t.startsWith("--"));
  const fromEnv = parse(process.env.DJWF_V8_FLAGS_OVERRIDE);
  if (fromEnv.length) return { flags: fromEnv, source: "env:DJWF_V8_FLAGS_OVERRIDE" };
  const file = dataPath("v8flags.txt");
  try {
    const line = fs.readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
    const fromFile = parse(line);
    if (fromFile.length) return { flags: fromFile, source: "v8flags.txt" };
  } catch {
    try { fs.writeFileSync(file, V8_FLAGS_TEMPLATE); } catch {}   // seed an editable template on first run (file missing)
  }
  return { flags: DEFAULT_V8_FLAGS, source: "default" };
}
const { flags: SERVER_V8_FLAGS, source: V8_FLAGS_SOURCE } = resolveServerV8Flags();
// Do NOT add process-wide V8 JIT flags (--always-sparkplug / --maglev): measured on Windows they slowed the bridge handshake 45 ms -> 3.7 s and the biquads.
function startServer() {
  const serverPath = path.join(app.getAppPath(), "server.js");
  const log = serverLogTarget();
  // RUN THE SERVER UNDER REAL NODE, not Electron: measured on Windows, Electron-hosted = ~185 s of loop stalls and disconnects; Node = none.
  // Resolution: explicit override -> bundled node -> system node -> last-resort Electron-as-node (DJWF_V8_FLAGS / ELECTRON_RUN_AS_NODE only there).
  const nodeExe = process.platform === "win32" ? "node.exe" : "node";
  // System-node locations: a Finder/Explorer launch has a MINIMAL PATH (no nvm/homebrew), so probe absolute paths too; bundled vendor/node is the real path.
  const sysNodePaths = process.platform === "win32"
    ? ["C:\\Program Files\\nodejs\\node.exe", "C:\\Program Files (x86)\\nodejs\\node.exe"]
    : ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];   // arm64 Homebrew, Intel Homebrew, system
  const pathNodes = (process.env.PATH || "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, nodeExe));
  let nodeBin, viaNode;
  if (process.env.DJWF_NODE_BIN) {
    // An explicit override is AUTHORITATIVE (a missing one forces the Electron fallback: the perf A/B switch).
    const ok = (() => { try { return fs.existsSync(process.env.DJWF_NODE_BIN); } catch { return false; } })();
    nodeBin = ok ? process.env.DJWF_NODE_BIN : process.execPath;
    viaNode = ok;
  } else {
    // bundled node at <appDir>/vendor/node[.exe] (packaged: resources/app/vendor, asar:false); then other plausible spots, system paths, PATH, Electron.
    const nodeCandidates = [
      path.join(app.getAppPath(), "vendor", nodeExe),
      path.join(process.resourcesPath || "", nodeExe),
      path.join(process.resourcesPath || "", "vendor", nodeExe),
      ...sysNodePaths,
      ...pathNodes,
    ].filter(Boolean);
    nodeBin = nodeCandidates.find((c) => { try { return fs.existsSync(c); } catch { return false; } }) || null;
    viaNode = !!nodeBin;
    if (!viaNode) nodeBin = process.execPath;
  }
  console.log(`[startup] server runtime: ${viaNode ? "NODE (" + nodeBin + ")" : "electron-as-node FALLBACK (no node found - expect stalls under load)"}`);
  server = spawn(nodeBin, viaNode ? [serverPath] : [...SERVER_V8_FLAGS, serverPath], {
    cwd: app.getAppPath(),
    // DJWF_PARENT_PID: the child self-exits if we die, so it never orphans holding the bridge (instance-lock.guardParent).
    env: { ...process.env, ...(viaNode ? {} : { ELECTRON_RUN_AS_NODE: "1" }), DJWF_PORT: String(port), DJWF_RESOURCES: process.resourcesPath || "", DJWF_PARENT_PID: String(process.pid), DJWF_V8_FLAGS: viaNode ? "" : SERVER_V8_FLAGS.join(" "), DJWF_V8_FLAGS_SOURCE: viaNode ? ("node:" + nodeBin) : V8_FLAGS_SOURCE,
      DJWF_BOOT_TRACE: JSON.stringify({ startedAt: MAIN_START, phases: bootPhases }), DJWF_RESTART_INDEX: String(serverRestarts), DJWF_MAX_RESTARTS: String(MAX_SERVER_RESTARTS), DJWF_EXIT_TOKEN: EXIT_TOKEN },   // hand the pre-spawn timeline + which (re)start this is to the diagnostics + the graceful-exit shared secret
    stdio: ["ignore", log, log],
    // windowsHide: node.exe is a CONSOLE binary and would pop a black window; its output already goes to the log.
    windowsHide: true,
  });
  // Restart the server on a transient crash (a few times, then quit). Shared by `exit` AND `error` (a failed spawn without an error listener
  // crashes main); `handled` makes one death = at most one restart.
  let handled = false;
  const serverGone = (why) => {
    if (handled) return; handled = true;
    server = null;
    if (quitting) return;
    if (why === "exited (75/null)") { console.log("server asked for a restart (data folder changed)"); startServer(); waitForServer().then((ok) => { if (ok && win && !win.isDestroyed()) win.webContents.reloadIgnoringCache(); }); return; }   // DATAFOLDER_RESTART_CODE in server.js: deliberate, never a crash
    if (serverRestarts < MAX_SERVER_RESTARTS) {
      serverRestarts++;
      console.error(`server ${why} - restarting (${serverRestarts}/${MAX_SERVER_RESTARTS})`);
      startServer();
      waitForServer().then((ok) => { if (ok && win && !win.isDestroyed()) win.webContents.reloadIgnoringCache(); });
    } else {
      console.error(`server ${why} and exceeded ${MAX_SERVER_RESTARTS} restarts - quitting`);
      app.quit();
    }
  };
  server.on("exit", (code, sig) => serverGone(`exited (${code}/${sig})`));
  server.on("error", (err) => serverGone(`spawn error (${err && err.message})`));
}
// Kill the child: SIGTERM (flush + restore markers), then a SIGKILL backstop.
function killServer() {
  const s = server; server = null;
  if (!s) return;
  const pid = s.pid;
  try { s.kill("SIGTERM"); } catch {}
  setTimeout(() => { try { if (pid) { process.kill(pid, 0); s.kill("SIGKILL"); } } catch {} }, 2500);   // process.kill(pid,0) throws if already gone -> skip the hard kill
}

function ping() {
  return new Promise((res) => {
    const req = http.get(`http://127.0.0.1:${port}/api/decks`, (r) => { r.resume(); res(true); });
    req.on("error", () => res(false));
    req.setTimeout(500, () => { req.destroy(); res(false); });
  });
}
// Ask the server to clear the Live bridge BEFORE killing it: the only way on Windows (kill is uncatchable), else the next launch's handshake stalls. Timeboxed.
function requestGracefulBridgeExit(timeoutMs) {
  return new Promise((resolve) => {
    let done = false; const finish = () => { if (done) return; done = true; resolve(); };
    try {
      const req = http.request({ host: "127.0.0.1", port, path: "/api/graceful-exit", method: "POST", timeout: timeoutMs, headers: { "x-djwf-exit": EXIT_TOKEN } }, (r) => { r.resume(); r.on("end", finish); r.on("close", finish); });
      req.on("error", finish);
      req.on("timeout", () => { try { req.destroy(); } catch {} finish(); });
      req.end();
    } catch { finish(); }
  });
}
async function waitForServer() {
  // 100 ms poll grid (the server answers at ~105 ms; 250 ms added up to 250 ms to first paint). ~20 s budget.
  for (let i = 0; i < 200; i++) { if (await ping()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return false;
}

// ---- the window ----
// macOS traffic-light offset, measured to centre on the header text (y:12). ONE source; re-applied after fullscreen (macOS forgets it).
const TRAFFIC_LIGHT_POS = { x: 16, y: 12 };
function windowOptions() {
  const waves = !!cfg.wavesOnly;
  const b = (waves ? cfg.wavesBounds : cfg.bounds) || {};
  // Default size: fits 3 decks with pads + ~7 library rows, never larger than the work area. A saved size wins, clamped to the CURRENT screen.
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const maxW = Math.max(340, wa.width);          // clamp to the FULL work area: a window sized to fill the screen restores that way
  const maxH = Math.max(160, wa.height);
  const o = {
    width: Math.min(b.w || 1500, maxW), height: Math.min(b.h || 980, maxH),
    x: Number.isFinite(b.x) ? b.x : undefined, y: Number.isFinite(b.y) ? b.y : undefined,
    minWidth: waves ? WAVES_MIN.w : 340, minHeight: waves ? WAVES_MIN.h : 160,   // keep it tiny-friendly: header + (optional) status bar + a thin waveform still fit; waveforms-only goes smaller still
    backgroundColor: "#0c0e14", title: "DJ Waveforms", show: false,
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  };
  if (waves && (process.platform !== "darwin" || cfg.wavesSquare)) {
    // Waveforms only on Windows/Linux: a FRAMELESS window (titleBarOverlay can't be hidden at runtime, so the toggle recreates). Square corners use
    // the same frameless window everywhere (roundedCorners is creation-time, frame:false only).
    o.frame = false;
    o.roundedCorners = !cfg.wavesSquare;
  } else if (cfg.chrome === "borderless" || waves) {
    o.titleBarStyle = "hidden";                                          // hide the title bar, KEEP native controls (waveforms-only on macOS hides them after creation)
    if (process.platform === "darwin")
      o.trafficLightPosition = TRAFFIC_LIGHT_POS;                        // custom offset (see TRAFFIC_LIGHT_POS); re-applied after fullscreen below
    else
      o.titleBarOverlay = { color: "#11131b", symbolColor: "#cdd5e6", height: 40 };  // Windows/Linux: native min/max/close overlaid top-right -> borderless look, still controllable
  } // 'framed' => default OS frame
  return o;
}

// Always-on-top: macOS "floating"; Windows/Linux "screen-saver" (above other topmost windows, e.g. screen recorders).
const AOT_LEVEL = process.platform === "darwin" ? "floating" : "screen-saver";

function createWindow() {
  const opts = windowOptions();
  winFrameless = opts.frame === false;
  win = new BrowserWindow(opts);
  applyAlwaysOnTop();
  if (cfg.wavesOnly && process.platform === "darwin") { try { win.setWindowButtonVisibility(false); } catch {} }   // waveforms only: no traffic lights (a live macOS call; the toggle flips it in place, no recreate)
  // Security: deny popups and block navigation away from our localhost UI; external links open in the OS browser.
  win.webContents.setWindowOpenHandler(({ url }) => { try { if (/^(https?|mailto):/i.test(url)) shell.openExternal(url); } catch {} return { action: "deny" }; });   // mailto: the Settings > Diagnostics feedback link opens the user's mail client
  const sameApp = (url) => { try { const u = new URL(url); return u.hostname === "127.0.0.1" && u.port === String(port); } catch { return false; } };
  win.webContents.on("will-navigate", (e, url) => { if (!sameApp(url)) { e.preventDefault(); try { if (/^mailto:/i.test(url)) shell.openExternal(url); } catch {} } });   // plain mailto anchors (no target=_blank) arrive here, not in setWindowOpenHandler
  win.webContents.on("will-redirect", (e, url) => { if (!sameApp(url)) e.preventDefault(); });
  // Reveal + clear `recreating` on success OR failure (no invisible zombie window); retry once on failure.
  const reveal = () => {
    if (win && !win.isDestroyed()) win.show();
    recreating = false;
    // A recreate keeps the OLD window up until this one is ready.
    if (swapOld) { const o = swapOld; swapOld = null; try { if (!o.isDestroyed()) o.destroy(); } catch {} }
  };
  win.once("ready-to-show", reveal);
  win.webContents.on("did-fail-load", (e, code, desc, url, isMainFrame) => {
    if (!isMainFrame) return;
    reveal();
    setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.reloadIgnoringCache(); }, 700);
  });
  win.loadURL(`http://127.0.0.1:${port}/`).catch(() => {});   // swallow the rejected-navigation promise on a failed load
  win.on("resize", scheduleBoundsSave);
  win.on("move", scheduleBoundsSave);
  // Fullscreen truth -> renderer on every transition and each load (F11, the green button, OS gestures bypass the renderer).
  // The state comes from WHICH EVENT fired, never isFullScreen() in the handler (on Windows it still reports the state being left). Load snapshot may read it.
  const sendFullScreen = (on) => { try { if (win && !win.isDestroyed()) win.webContents.send("dj-fullscreen", !!on); } catch {} };
  win.on("enter-full-screen", () => sendFullScreen(true));
  win.on("leave-full-screen", () => sendFullScreen(false));
  win.webContents.on("did-finish-load", () => { try { sendFullScreen(win.isFullScreen()); sendWavesOnly(!!cfg.wavesOnly); } catch {} });
  // macOS FORGETS the custom traffic-light position leaving fullscreen: re-apply once settled (mac + borderless only).
  if (process.platform === "darwin") {
    win.on("leave-full-screen", () => setTimeout(() => {
      try { if (win && !win.isDestroyed() && cfg.chrome === "borderless" && win.setWindowButtonPosition) win.setWindowButtonPosition(TRAFFIC_LIGHT_POS); } catch {}
    }, 0));
  }
  // 'resized' fires ONCE at the end of a user resize drag: the renderer snaps to a deck-size stop only then. Skipped maximized/fullscreen.
  win.on("resized", () => { try { if (win && !win.isDestroyed() && !win.isMaximized() && !win.isFullScreen()) win.webContents.send("dj-resize-ended"); } catch {} });
  win.on("close", () => { captureBounds(); saveCfg(); });
}

function captureBounds() {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
  const b = win.getBounds();
  const saved = { x: b.x, y: b.y, w: b.width, h: b.height };
  if (cfg.wavesOnly) cfg.wavesBounds = saved; else cfg.bounds = saved;   // each mode remembers its own window
}
function scheduleBoundsSave() {
  if (boundsTimer) clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => { captureBounds(); saveCfg(); }, 400);
}

// Chrome mode is fixed at creation, so a change recreates the window (bounds/always-on-top carry over; the old window stays until ready).
let swapOld = null;
// capture=false for a MODE switch: dj-set-waves-only already captured into the mode it left (capturing here wrote the wrong slot).
function recreateWindow(capture = true) {
  recreating = true;
  if (capture) captureBounds();
  const old = win; win = null;
  if (old && !old.isDestroyed()) { old.removeAllListeners("close"); swapOld = old; }
  createWindow();
}
// The "Waveforms only" truth, pushed on every toggle and once per load.
function sendWavesOnly(on) { try { if (win && !win.isDestroyed()) win.webContents.send("dj-waves-only", !!on); } catch {} }

// Always-on-top is set once per toggle, never re-asserted (a moveTop() keeper stole focus from Live).
function applyAlwaysOnTop() {
  if (!win || win.isDestroyed()) return;
  win.setAlwaysOnTop(cfg.alwaysOnTop, AOT_LEVEL);
}

// ---- IPC (from preload.cjs) ------------------------------------------------------------------------------------
ipcMain.on("dj-config-sync", (e) => { e.returnValue = publicCfg(); });           // synchronous initial read at preload time
ipcMain.handle("dj-read-clipboard", () => { try { return clipboard.readText(); } catch { return ""; } });
ipcMain.handle("dj-pick-folder", async (e, opts) => {              // the Library's Add folder / Relocate (docs/library.md 6)
  try {
    const o = opts || {};
    if (o.file) { const r = await dialog.showOpenDialog(win || undefined, { properties: ["openFile"], filters: o.filters || [], title: o.title || "Choose a file" }); return r.canceled ? [] : r.filePaths; }   // Restore from backup: one file
    const r = await dialog.showOpenDialog(win || undefined, { properties: ["openDirectory", ...(o.single ? [] : ["multiSelections"])], title: o.title || (o.single ? "Choose the folder's new location" : "Add music folders") });
    return r.canceled ? [] : r.filePaths;
  } catch { return []; }
});
ipcMain.handle("dj-reveal", (e, p) => { try { if (p) shell.showItemInFolder(p); } catch {} return true; });   // renderer's custom right-click Paste (Electron has no native input menu)
// The real cursor relative to the window, and whether inside: the page gets NO mouse events over the drag-region strip (macOS too), so the renderer polls this.
ipcMain.handle("dj-cursor", () => {
  try {
    if (!win || win.isDestroyed()) return null;
    const p = screen.getCursorScreenPoint(), b = win.getContentBounds();
    return { x: p.x - b.x, y: p.y - b.y, inside: p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height };
  } catch { return null; }
});
ipcMain.handle("dj-set-always-on-top", (e, v) => { cfg.alwaysOnTop = !!v; applyAlwaysOnTop(); saveCfg(); return publicCfg(); });
// Square / rounded lanes-window corners: creation-time, so inside the view the window is rebuilt; outside it waits for the next entry.
ipcMain.handle("dj-set-waves-square", (e, v) => {
  v = !!v; if (v === !!cfg.wavesSquare) return publicCfg();
  cfg.wavesSquare = v; saveCfg();
  if (cfg.wavesOnly && win && !win.isDestroyed()) recreateWindow();
  return publicCfg();
});
ipcMain.handle("dj-set-chrome", (e, v) => { if (["framed", "borderless"].includes(v)) { cfg.chrome = v; saveCfg(); recreateWindow(); } return publicCfg(); });
// GPU status for diagnostics (featureStatus: GPU or software raster; basic info names the adapter).
ipcMain.handle("dj-gpu-status", async () => {
  const out = {};
  try { out.features = app.getGPUFeatureStatus(); } catch (e) { out.error = e.message; }
  try { const gi = await app.getGPUInfo("basic"); const g = gi && gi.gpuDevice && gi.gpuDevice[0]; if (g) out.device = { vendorId: g.vendorId, deviceId: g.deviceId }; } catch {}
  return out;
});
// "Reset all settings" (window part): window prefs to DEFAULTS and rebuild without capturing bounds. User data is never involved.
ipcMain.handle("dj-reset-window", () => {
  cfg = { ...DEFAULTS };
  saveCfg();
  recreating = true;
  const old = win; win = null;
  if (old && !old.isDestroyed()) { old.removeAllListeners("close"); old.destroy(); }   // skip captureBounds: we WANT the default size back
  createWindow();
  return publicCfg();
});
// Renderer-driven window height: an OS height FLOOR (content never clipped) + a snap target. maxH <= 0 = NO ceiling (setMaximumSize broke
// Windows maximize and macOS zoom). Library closed: min = the smallest deck-size hug; open: min = decks + library floor. Args are CONTENT px;
// the frame is added and the work area clamps. Width free (340+). Ignored while maximized/fullscreen.
const WIN_MIN_W = 340, WIN_NO_LIMIT = 100000;
ipcMain.handle("dj-set-window-height", (e, minH, maxH, targetH) => {
  if (!win || win.isDestroyed() || win.isFullScreen() || win.isMaximized() || cfg.wavesOnly) return;   // waveforms only: the window is free, no content floor or snap
  const r = (v) => Math.round(Number(v) || 0);
  minH = r(minH); maxH = r(maxH); targetH = r(targetH);
  if (!(minH > 0)) return;
  const wa = screen.getDisplayNearestPoint(win.getBounds()).workAreaSize;
  const frame = win.getSize()[1] - win.getContentSize()[1];          // window chrome (title bar) height, if any (0 borderless)
  const maxContent = Math.max(120, wa.height - frame);               // the full work area - the window may fill the screen
  const hasMax = maxH > 0;
  if (hasMax) maxH = Math.min(Math.max(maxH, minH), maxContent);
  minH = Math.max(120, Math.min(minH, maxContent));
  targetH = Math.max(minH, Math.min(targetH || minH, hasMax ? maxH : maxContent));
  const winMin = minH + frame;
  const [cw] = win.getContentSize();
  // Relax both limits, snap to the target, re-clamp (setMinimumSize would otherwise move a too-small window).
  win.setMinimumSize(WIN_MIN_W, 0);
  win.setMaximumSize(WIN_NO_LIMIT, WIN_NO_LIMIT);
  if (Math.abs(win.getContentSize()[1] - targetH) > 1) win.setContentSize(cw, targetH);
  win.setMinimumSize(WIN_MIN_W, winMin);
  if (hasMax) win.setMaximumSize(WIN_NO_LIMIT, maxH + frame);        // rare, explicit ceiling only; never set by the current renderer
});
// "Waveforms only" toggle. `stage` (the lanes' rect, CSS px) sizes the FIRST entry so the lanes stay put; later entries/exit restore remembered windows.
// macOS flips in place (no reload); Windows/Linux recreate (the overlay can't be hidden). In fullscreen only the chrome swaps.
ipcMain.handle("dj-set-waves-only", (e, on, stage) => {
  on = !!on;
  if (!win || win.isDestroyed() || on === !!cfg.wavesOnly) return publicCfg();
  captureBounds();                                             // the mode we are LEAVING remembers this window
  let target = null;
  if (!win.isFullScreen()) {
    const area = screen.getDisplayMatching(win.getBounds()).workArea;
    const minW = on ? WAVES_MIN.w : WIN_MIN_W, minH = on ? WAVES_MIN.h : 160;
    const saved = on ? cfg.wavesBounds : cfg.bounds;
    if (saved) target = clampToArea(toRect(saved), area, minW, minH);
    else if (on && stage) target = clampToArea(evaporateRect(win.getContentBounds(), stage), area, minW, minH);
  }
  cfg.wavesOnly = on;
  if (target) { if (on) cfg.wavesBounds = toSaved(target); else cfg.bounds = toSaved(target); }
  saveCfg();
  // macOS flips in place UNLESS the lanes window is (entry) or was (exit) the frameless square-corners build.
  const inPlace = process.platform === "darwin" && cfg.chrome === "borderless" && !(on ? cfg.wavesSquare : winFrameless);
  if (inPlace) {
    if (on) sendWavesOnly(true);                               // ENTRY: the class flips BEFORE the small size lands (never fit decks to a lanes-only window)
    try { win.setWindowButtonVisibility(!on); } catch {}
    win.setMinimumSize(on ? WAVES_MIN.w : WIN_MIN_W, on ? WAVES_MIN.h : 160);   // floor first: a tighter floor would otherwise clamp the smaller bounds below
    if (target) { try { if (win.isMaximized()) win.unmaximize(); } catch {} win.setBounds(target); }
    if (!on) sendWavesOnly(false);                             // EXIT: the class flips AFTER the full size is back
  } else {
    recreateWindow(false);                                     // built from cfg: frameless + the mode's bounds; the renderer reads wavesOnly from its preload snapshot
  }
  return publicCfg();
});
// Native fullscreen toggle (renderer F11); Windows has no OS affordance on a borderless window.
ipcMain.handle("dj-toggle-fullscreen", () => {
  if (win && !win.isDestroyed()) win.setFullScreen(!win.isFullScreen());
});

// ---- lifecycle -------------------------------------------------------------------------------------------------
async function boot() {
  app.setName("DJ Waveforms");
  bootMark("electron-ready");
  // Deny every renderer permission request (none are needed).
  try { session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false)); } catch {}
  const _pp = Date.now();
  port = await pickPort();   // includes reclaimPort: netstat/lsof + evict any leftover server + wait for the port to free
  bootMark("port-picked", { port, pickMs: Date.now() - _pp, reclaimed: port === DEFAULT_PORT });
  startServer();
  bootMark("server-spawned");
  const up = await waitForServer();
  bootMark("server-answered", { up });
  if (!up) {
    dialog.showErrorBox("DJ Waveforms", "The audio server did not start. Try relaunching the app.");
    app.quit(); return;
  }
  createWindow();
}

// Electron's userData -> the SAME data dir as the server (else a second dir). Must run before the lock and before ready.
app.setPath("userData", appDataDir());

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); if (!win.isVisible()) win.show(); win.focus(); } });
  app.whenReady().then(boot);
  app.on("activate", () => { if (!win && !recreating) createWindow(); });   // macOS dock re-click
  app.on("window-all-closed", () => { if (!recreating) app.quit(); });
  // On quit, FIRST clear the Live bridge (the Windows dead-port fix), then quit -> will-quit -> killServer (async-quit pattern; always resolves).
  let gracefulRequested = false;
  app.on("before-quit", (e) => {
    quitting = true;
    if (gracefulRequested || !server) return;
    gracefulRequested = true;
    e.preventDefault();
    requestGracefulBridgeExit(1500).then(() => { try { app.quit(); } catch {} });
  });
  app.on("will-quit", () => { killServer(); });
  process.on("exit", () => { try { server?.kill("SIGKILL"); } catch {} });   // last-resort SYNC backstop on a path that skips will-quit (the child's parent-death guard covers a hard crash)
}
