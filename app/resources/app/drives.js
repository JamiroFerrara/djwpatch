// DRIVES (docs/history/library.md 9): the mounted volumes and where a Place root would sit on another one. Pure over an
// injected fs / platform / env; DJ_VOLUMES names a folder whose children stand in for the volumes (the harness).
import path from "node:path";

const pathFor = (platform) => (platform === "win32" ? path.win32 : path.posix);
const bases = (platform, env) => (env.DJ_VOLUMES ? [env.DJ_VOLUMES] : platform === "darwin" ? ["/Volumes"] : platform === "win32" ? [] : ["/media", "/mnt"]);

// [{ root, name }]: macOS /Volumes/* whose real path is not "/", Windows C:..Z: that stat minus %SystemDrive% (a system on D: still lists C:), Linux /media/*, /mnt/*
export function listVolumes({ fs, platform = process.platform, env = process.env } = {}) {
  const out = [];
  if (platform === "win32" && !env.DJ_VOLUMES) {
    const sys = String(env.SystemDrive || "C:").toUpperCase();
    for (let c = 67; c <= 90; c++) {
      const letter = String.fromCharCode(c) + ":";
      if (letter === sys) continue;
      try { fs.statSync(letter + "\\"); out.push({ root: letter + "\\", name: letter }); } catch {}
    }
    return out;
  }
  const p = pathFor(platform);
  for (const base of bases(platform, env)) {
    let names = [];
    try { names = fs.readdirSync(base); } catch { continue; }
    for (const name of [...names].sort()) {
      if (name.startsWith(".")) continue;
      const root = p.join(base, name);
      try {
        if (!fs.statSync(root).isDirectory()) continue;
        if (platform !== "win32" && fs.realpathSync(root) === "/") continue;
      } catch { continue; }
      out.push({ root, name });
    }
  }
  return out;
}

// the root's volume and the path below it (/Volumes/DJTEST/Music -> tail "Music"; E:\Music -> "Music"), null when on no volume
export function volumeTail(root, { platform = process.platform, env = process.env } = {}) {
  if (!root) return null;
  const p = pathFor(platform);
  if (platform === "win32" && !env.DJ_VOLUMES) {
    const m = /^([A-Za-z]:)[\\/]*(.*)$/.exec(root);
    return m ? { volume: m[1].toUpperCase() + "\\", tail: m[2].replace(/\//g, "\\").replace(/\\+$/, "") } : null;
  }
  for (const base of bases(platform, env)) {
    const rel = p.relative(base, root);
    if (!rel || rel.startsWith("..") || p.isAbsolute(rel)) continue;
    const parts = rel.split(p.sep);
    return { volume: p.join(base, parts[0]), tail: parts.slice(1).join(p.sep) };
  }
  return null;
}

// every other mounted volume joined with the root's tail: where a drive that came back under another name would hold it
export function relocateCandidates(root, volumes, opts = {}) {
  const t = volumeTail(root, opts);
  if (!t) return [];
  const p = pathFor(opts.platform || process.platform);
  const fold = (x) => (opts.platform === "win32" ? x.toLowerCase() : x);
  return (volumes || []).filter((v) => fold(v.root) !== fold(t.volume)).map((v) => (t.tail ? p.join(v.root, t.tail) : v.root));
}

// The same list over fs.promises (readdir, stat, realpath), for the mount poll: a stale network share can hold a stat for
// seconds, and the poll runs beside the tick loop, so it never stats on the loop.
export async function listVolumesAsync({ fsp, platform = process.platform, env = process.env } = {}) {
  const out = [];
  if (platform === "win32" && !env.DJ_VOLUMES) {
    const sys = String(env.SystemDrive || "C:").toUpperCase();
    for (let c = 67; c <= 90; c++) {
      const letter = String.fromCharCode(c) + ":";
      if (letter === sys) continue;
      try { await fsp.stat(letter + "\\"); out.push({ root: letter + "\\", name: letter }); } catch {}
    }
    return out;
  }
  const p = pathFor(platform);
  for (const base of bases(platform, env)) {
    let names = [];
    try { names = await fsp.readdir(base); } catch { continue; }
    for (const name of [...names].sort()) {
      if (name.startsWith(".")) continue;
      const root = p.join(base, name);
      try {
        if (!(await fsp.stat(root)).isDirectory()) continue;
        if (platform !== "win32" && (await fsp.realpath(root)) === "/") continue;
      } catch { continue; }
      out.push({ root, name });
    }
  }
  return out;
}
