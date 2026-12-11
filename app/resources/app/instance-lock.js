// instance-lock.js - exactly ONE server owns the Live bridge. Two servers fight over Live's single registered client port and one goes "No Signal".
// The singleton is the BRIDGE, not the HTTP port: a lock file in the shared data dir; on startup the NEWEST server evicts any prior instance.
// Layer 1 = evict-on-start; layer 2 = guardParent() (an app child dies with Electron).

import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import { execFile } from "node:child_process";
import { dataPath, writeJsonAtomic, readJsonSafe } from "./data-store.js";

const LOCK = dataPath("server.lock");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// kill(pid, 0) probe: ESRCH = gone; EPERM = alive, not ours to signal.
export function alive(pid) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// Identity check #1: /api/whoami answers app:"dj-waveforms" (immune to PID reuse; false negative if its loop is wedged).
function isOurServer(port) {
  return new Promise((res) => {
    if (!port) return res(false);
    const req = http.get({ host: "127.0.0.1", port, path: "/api/whoami", timeout: 700 }, (r) => {
      let b = ""; r.on("data", (d) => (b += d));
      r.on("end", () => { try { res(JSON.parse(b).app === "dj-waveforms"); } catch { res(false); } });
    });
    req.on("error", () => res(false));
    req.on("timeout", () => { req.destroy(); res(false); });
  });
}

// Identity check #2: the OS process command line (catches a wedged orphan). Windows tasklist shows only the image name.
function looksLikeOurServer(pid) {
  return new Promise((res) => {
    const done = (s) => { const c = String(s || "").toLowerCase(); res(c.includes("server.js") || c.includes("dj waveforms") || c.includes("djwaveforms")); };
    try {
      if (process.platform === "win32") execFile("tasklist", ["/fi", `PID eq ${pid}`, "/fo", "csv", "/nh"], { timeout: 1500 }, (e, o) => done(e ? "" : o));
      else execFile("ps", ["-o", "command=", "-p", String(pid)], { timeout: 1500 }, (e, o) => done(e ? "" : o));
    } catch { res(false); }
  });
}

// Stop a confirmed prior instance: SIGTERM (it flushes + restores markers), poll, then SIGKILL. Windows always hard-terminates.
async function evict(pid) {
  try { process.kill(pid, "SIGTERM"); } catch {}
  for (let i = 0; i < 24; i++) { if (!alive(pid)) return true; await sleep(125); }   // up to ~3s grace
  try { process.kill(pid, "SIGKILL"); } catch {}
  for (let i = 0; i < 8; i++) { if (!alive(pid)) return true; await sleep(125); }     // up to ~1s more
  return !alive(pid);
}

// --- Port reclaim: the newest launch owns 8721 deterministically. Our own leftover is killed; an unrelated holder -> the caller picks an ephemeral port. ---

function portFree(port) {
  return new Promise((res) => {
    const s = net.createServer();
    s.once("error", () => res(false));
    s.once("listening", () => s.close(() => res(true)));
    s.listen(port, "127.0.0.1");
  });
}

// PIDs LISTENing on `port` (netstat on Windows, lsof on POSIX). Best-effort: [] if the tool is missing/fails.
function pidsOnPort(port) {
  return new Promise((res) => {
    const parse = (out) => {
      const pids = new Set();
      for (const line of String(out || "").split(/\r?\n/)) {
        if (process.platform === "win32") { const m = line.match(/:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i); if (m && Number(m[1]) === port) pids.add(Number(m[2])); }
        else { const p = Number(line.trim()); if (p) pids.add(p); }
      }
      res([...pids].filter((n) => n > 0 && n !== process.pid));
    };
    try {
      if (process.platform === "win32") execFile("netstat", ["-ano", "-p", "tcp"], { timeout: 4000, maxBuffer: 1 << 22 }, (e, o) => parse(e ? "" : o));
      else execFile("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeout: 4000 }, (e, o) => parse(e ? "" : o));
    } catch { res([]); }
  });
}

// True if `port` is ours to bind (free, or freed by evicting our leftover); false only for an unconfirmed holder.
export async function reclaimPort(port) {
  if (await portFree(port)) return true;
  const holders = await pidsOnPort(port);
  if (!holders.length) return await portFree(port);             // raced free, or the lookup tool failed
  const lock = readJsonSafe(LOCK, null);
  const portAnswersAsOurs = await isOurServer(port);            // one HTTP probe of whoever is listening
  let killed = 0;
  for (const pid of holders) {
    const ours = portAnswersAsOurs
      || (lock && lock.pid === pid && lock.port === port)       // our own singleton lock names this exact holder
      || (await looksLikeOurServer(pid));                       // the OS process image looks like our server
    if (ours) { console.log(`reclaiming port ${port} from our leftover server (pid ${pid})`); await evict(pid); killed++; }
    else console.log(`port ${port} held by an unrelated process (pid ${pid}) - falling back to another port`);
  }
  if (!killed) return false;
  for (let i = 0; i < 16; i++) { if (await portFree(port)) return true; await sleep(125); }   // ~2s for the OS to release the socket
  return await portFree(port);
}

// Claim the Live bridge: evict any prior instance, record ourselves. Returns { evicted, pid }. `port` = our HTTP port.
export async function claimInstance(port) {
  let evicted = false, evictedPid = 0;
  try {
    const prev = readJsonSafe(LOCK, null);
    if (prev && prev.pid && prev.pid !== process.pid && alive(prev.pid)) {
      const ours = (await isOurServer(prev.port)) || (await looksLikeOurServer(prev.pid));
      if (ours) { evictedPid = prev.pid; evicted = await evict(prev.pid); }
      // not ours (a PID reused by something unrelated) => leave it be, just take the lock over
    }
  } catch (e) { console.error("instance-lock claim:", e.message); }
  writeJsonAtomic(LOCK, { pid: process.pid, port: port || 0, startedAt: Date.now() });
  return { evicted, pid: evictedPid };
}

// Remove our lock on clean exit, only if still OURS.
export function releaseInstance() {
  try { const cur = readJsonSafe(LOCK, null); if (cur && cur.pid === process.pid) fs.rmSync(LOCK, { force: true }); }
  catch {}
}

// Layer 2: poll DJWF_PARENT_PID and self-exit when Electron is gone. No-op for the dev server.
export function guardParent(onDie) {
  const ppid = Number(process.env.DJWF_PARENT_PID || 0);
  if (!ppid) return;
  // Orphaned = the parent pid is gone, or (POSIX) we were reparented to pid 1 (immune to PID reuse).
  const orphaned = () => !alive(ppid) || (process.platform !== "win32" && process.ppid === 1);
  const t = setInterval(() => {
    if (orphaned()) { try { clearInterval(t); } catch {} (onDie || (() => process.exit(0)))(); }
  }, 2000);
  t.unref?.();   // this poll must never be the reason the process stays alive
}
