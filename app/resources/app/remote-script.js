// remote-script.js - detect + install the AbletonJS Remote Script into "<User Library>/Remote Scripts/AbletonJS". The user still selects it as a
// Control Surface in Live (no API), which the UI instructs. Source: live-script/ (vendored), or $DJWF_RESOURCES/AbletonJS-script packaged. docs/packaging.md

import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectUserLibrary } from "./live-prefs.js";   // the User Library location from Live's own preferences

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_NAME = "AbletonJS";            // the folder name Live looks for under Remote Scripts
const ENTRY = "AbletonJS.py";               // a file that must exist for the script to count as "installed"

// The .py source: packaged -> resources/AbletonJS-script (outside the asar); dev -> live-script/.
export function scriptSourceDir() {
  if (process.env.DJWF_RESOURCES) {
    const p = path.join(process.env.DJWF_RESOURCES, "AbletonJS-script");
    if (fs.existsSync(path.join(p, ENTRY))) return p;
  }
  return path.join(__dirname, "live-script");
}

// The target folder comes from LIVE'S OWN PREFERENCES (live-prefs.js), never a guessed OS default (a moved User Library never saw the script).
// The OS default only when Live has never run. DJWF_REMOTE_SCRIPTS_DIR overrides. { dir, source: "env" | "live" | "default", exists, userLibrary?, liveVersion? }
// exists:false from "live" = an unmounted drive: the installer refuses.
export function resolveRemoteScripts() {
  if (process.env.DJWF_REMOTE_SCRIPTS_DIR) {
    const dir = process.env.DJWF_REMOTE_SCRIPTS_DIR;
    return { dir, source: "env", exists: fs.existsSync(dir) };
  }
  const lib = detectUserLibrary();
  if (lib) {
    const dir = path.join(lib.dir, "Remote Scripts");
    return { dir, source: "live", exists: lib.exists, userLibrary: lib.dir, liveVersion: lib.version, evidence: lib.source };
  }
  const home = os.homedir();
  const rel = ["Ableton", "User Library", "Remote Scripts"];
  let cands;
  if (process.platform === "darwin") {
    cands = [path.join(home, "Music", ...rel)];
  } else if (process.platform === "win32") {
    cands = [];
    for (const v of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) {  // Documents is often redirected into OneDrive
      if (process.env[v]) cands.push(path.join(process.env[v], "Documents", ...rel));
    }
    cands.push(path.join(process.env.USERPROFILE || home, "Documents", ...rel));
  } else {
    cands = [path.join(home, "Music", ...rel)]; // Linux (Wine) — best-effort default
  }
  let dir = cands[0];
  for (const c of cands) if (fs.existsSync(path.dirname(c))) { dir = c; break; }                    // ".../User Library" exists
  if (dir === cands[0]) for (const c of cands) if (fs.existsSync(path.dirname(path.dirname(c)))) { dir = c; break; }   // ".../Ableton" exists
  return { dir, source: "default", exists: fs.existsSync(path.dirname(dir)) };
}
export function remoteScriptsDir() { return resolveRemoteScripts().dir; }

function destDir() { return path.join(remoteScriptsDir(), SCRIPT_NAME); }

// THE SCRIPT IS VENDORED (live-script/): ableton-js 5.0.3's Live script with the app's changes as plain edits, each marked
// "djwf" (the main-thread read, the Origin refusal, batch_js, chains_js, the beatgrid and sample handlers). docs/packaging.md
// An install is current iff its .py files equal the source's byte for byte; anything else (the 4.1 UDP fork, an older
// vendored copy, a stock ableton-js) is re-installed at start, and Live needs a restart to load it.
function pyFiles(dir, rel = "") {
  let out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.name === "__pycache__") continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out = out.concat(pyFiles(dir, r));
    else if (e.name.endsWith(".py")) out.push(r);
  }
  return out.sort();
}
export function scriptDigest(dir) {
  const h = crypto.createHash("sha256");
  for (const r of pyFiles(dir)) { h.update(r + "\0"); h.update(fs.readFileSync(path.join(dir, r))); h.update("\0"); }
  return h.digest("hex");
}
export function installedIsStale() {
  try {
    if (!isInstalled()) return false;
    const src = scriptSourceDir();
    if (!fs.existsSync(path.join(src, ENTRY))) return false;
    return scriptDigest(destDir()) !== scriptDigest(src);
  } catch { return false; }
}

export function isInstalled() {
  try { return fs.existsSync(path.join(destDir(), ENTRY)); } catch { return false; }
}

// Copy the script into Remote Scripts (clean reinstall). Throws with a real message.
export function installScript({ src = scriptSourceDir() } = {}) {
  if (!fs.existsSync(path.join(src, ENTRY))) throw new Error(`Remote Script source not found at ${src}`);
  const where = resolveRemoteScripts();
  if (where.source === "live" && !where.exists) {
    // Live records a User Library not on disk now: refuse (mkdir under an unmounted volume creates a stray tree Live never sees) and say where Live looks.
    throw new Error(`Live's User Library is at "${where.userLibrary}" (from ${where.liveVersion}'s preferences), but that folder is not reachable right now. Mount the drive or restore the folder, then try again.`);
  }
  const dir = where.dir;
  const dest = path.join(dir, SCRIPT_NAME);
  fs.mkdirSync(dir, { recursive: true });
  // STAGED: the copy lands beside the script and is swapped in whole, so a copy that fails part-way (disk full, a held file)
  // leaves the installed script as it was, never half a script or none.
  const stage = `${dest}.installing`, old = `${dest}.old`;
  fs.rmSync(stage, { recursive: true, force: true }); fs.rmSync(old, { recursive: true, force: true });
  try { fs.cpSync(src, stage, { recursive: true, filter: (f) => path.basename(f) !== "__pycache__" }); }
  catch (e) { fs.rmSync(stage, { recursive: true, force: true }); throw e; }
  if (fs.existsSync(dest)) fs.renameSync(dest, old);
  try { fs.renameSync(stage, dest); } catch (e) { if (fs.existsSync(old)) fs.renameSync(old, dest); throw e; }
  fs.rmSync(old, { recursive: true, force: true });
  return { ok: true, dest, remoteScriptsDir: dir, source: where.source, userLibrary: where.userLibrary || null, liveVersion: where.liveVersion || null };
}

// A LIVE STILL RUNNING THE 4.1 UDP SCRIPT holds the port that script wrote to os.tmpdir()/ableton-js-server.port; nothing else
// binds it, so a refused bind says "restart Live to load the new script". Async, so status() reads the last answer (one poll late).
let legacy = false, legacyAt = 0;
// The 4.1 script never deleted its port files: once the 5.x script has answered, they only name ports other programs may reuse.
function dropLegacyFiles() {
  legacy = null;
  for (const f of ["ableton-js-server.port", "ableton-js-client.port"]) { try { fs.unlinkSync(path.join(os.tmpdir(), f)); } catch {} }
}
function checkLegacy() {
  if (legacy === null || Date.now() - legacyAt < 2000) return;
  legacyAt = Date.now();
  let port = 0;
  try { port = parseInt(fs.readFileSync(path.join(os.tmpdir(), "ableton-js-server.port"), "utf8"), 10); } catch {}
  if (!(port > 0 && port < 65536)) { legacy = false; return; }
  const sock = dgram.createSocket("udp4");
  sock.once("error", (e) => { legacy = e && e.code === "EADDRINUSE"; try { sock.close(); } catch {} });
  try { sock.bind(port, "127.0.0.1", () => { legacy = false; sock.close(); }); } catch { legacy = false; }
}

// Status: connected = installed + enabled + working (no filesystem probe); only when disconnected stat the folder.
export function status(connected) {
  const where = resolveRemoteScripts();   // a few stats: live-prefs.js caches the file reads on their mtimes
  const dir = where.dir;
  const dest = path.join(dir, SCRIPT_NAME);
  const loc = { remoteScriptsDir: dir, dest, source: where.source, userLibrary: where.userLibrary || null, liveVersion: where.liveVersion || null, unreachable: where.source === "live" && !where.exists };
  if (connected) { if (legacy !== null) dropLegacyFiles(); return { connected: true, installed: true, ...loc }; }
  checkLegacy();
  return {
    legacy: !!legacy,
    connected: false,
    installed: isInstalled(),
    ...loc,
    sourceFound: fs.existsSync(path.join(scriptSourceDir(), ENTRY)),
    platform: process.platform,
  };
}
