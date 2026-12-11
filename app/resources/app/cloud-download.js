// cloud-download.js - DOWNLOAD FOR CLOUD PLACEHOLDERS, the pure half (docs/library.md 7, 3, 9).
//
// Two placeholder kinds, two answers, kept apart here and in the manual:
//   - DATALESS (size > 0, blocks 0): macOS File Provider clouds (iCloud Drive, Google Drive, OneDrive, the new Dropbox
//     client under ~/Library/CloudStorage) and Windows Cloud Files (Dropbox, OneDrive). The OS request IS a read - or,
//     under iCloud Drive on macOS, `brctl download <path>`, the documented request that needs no read of our own.
//   - STUB (size 0 under a Dropbox classic root): a read fetches nothing and Dropbox documents no request other than
//     opening the file. No Download; the truthful path is Reveal in Finder + "Make available offline".
// MEASURED 2026-09-08 on iCloud Drive (a 36.5 MB FLAC, brctl evict between runs): `brctl download` returns in 253 ms
// and hydrates ASYNCHRONOUSLY (blocks 0 -> the full count at once, seen at 756 ms on a 250 ms poll); a streaming read
// delivers its FIRST byte only after the whole file is local (457 ms, blocks already full) - so there is no byte
// progress from a read either; a read destroyed at 122 ms with 0 bytes received still left the file fully hydrated
// 500 ms later (the OS finishes what was asked; nothing partial is ever left behind); a read in a worker thread
// leaves the main thread at 2.1 ms worst lag while the same read on the main thread stalls it 425 ms. Hence:
// progress is "Downloading" + elapsed + size, never a bar; the signal that it landed is `blocks > 0`.

const ICLOUD_SEG = "/Library/Mobile Documents/";

// THE ONE PLACEHOLDER TEST, so its four readers cannot drift: logical size with ZERO allocated blocks.
// ON WIN32 ONLY it carries a floor, because NTFS keeps a small file's data inside its own MFT RECORD (1 KB by default)
// and Node then reports it as zero blocks - measured 2026-09-11: 70 B reads blocks 0, 600 B reads 1, 800 B reads 8. So
// on Windows a file under about 700 bytes wears a placeholder's shape, and a real one misread that way is refused, left
// untagged, skipped by Analyze, or queued for a download that can never land. The floor is the MFT record, not the
// cluster, and it is NOT applied elsewhere: a macOS placeholder READ CAN FAIL (a Windows one hydrates instead), and
// judging a small evicted file present there would let an empty document be written over it.
export const MFT_RESIDENT_MAX = 1024;
export function looksEvicted({ size, blocks, platform = process.platform }) {
  return blocks === 0 && size > (platform === "win32" ? MFT_RESIDENT_MAX : 0);
}

// THE CLOUD ROOTS (docs/history/library.md 9): the only folders where zero allocated blocks means a placeholder. A NAS, an
// rclone or Mountain Duck mount or a sparse file reports zero blocks too, and read as online a whole folder went dimmed,
// unloadable, and offered a Download that timed out after twenty minutes. No read ever confirms a placeholder: a read of
// one from an unknown cloud blocks until the whole file is down.
export function cloudRoots({ platform = process.platform, home = "", env = {}, dropboxRoots = [] } = {}) {
  const out = [], add = (p) => { if (p && !out.includes(p)) out.push(p); };
  if (platform === "darwin" && home) { const h = String(home).replace(/\/+$/, ""); add(h + "/Library/CloudStorage"); add(h + "/Library/Mobile Documents"); }
  if (platform === "win32") for (const k of ["OneDrive", "OneDriveCommercial", "OneDriveConsumer"]) add(env[k]);
  if (platform === "darwin" || platform === "win32") for (const d of dropboxRoots || []) add(d);
  return out;
}
// The machine's roots, registered once by the Library, so the catalog, the drop check and the download queue take one
// answer. Unregistered (a unit test, a module used alone) = every file may be a placeholder, the rule before the roots.
let registeredRoots = null;
export function setCloudRoots(roots) { registeredRoots = Array.isArray(roots) ? roots.slice() : null; }
export function underCloud(file, platform = process.platform) {
  if (!registeredRoots) return true;
  const fold = (p) => { let s = String(p || "").replace(/\\/g, "/").replace(/\/+$/, ""); if (platform === "win32") s = s.toLowerCase(); return s; };
  const f = fold(file);
  return registeredRoots.some((r) => { const x = fold(r); return !!x && (f === x || f.startsWith(x + "/")); });
}

export function placeholderKind({ size, blocks, avail }) {
  if (avail !== "online") return null;
  return size === 0 ? "stub" : "dataless";
}
export function isDataless(st) { return !!st && (typeof st.isFile !== "function" || st.isFile()) && looksEvicted(st); }   // a directory also reads size > 0 / blocks 0
// Which OS request brings the file down: iCloud Drive on macOS has a documented asynchronous one; every other
// dataless cloud (and Windows) hydrates on a read, which must run in the analysis worker, never on the main thread.
export function downloadRequest({ file, platform = process.platform, home = "" }) {
  const f = String(file || "").replace(/\\/g, "/");
  if (platform === "darwin" && home && f.startsWith(String(home).replace(/\/+$/, "") + ICLOUD_SEG)) return { kind: "brctl", args: ["download", file] };
  return { kind: "read" };
}
export function fmtBytes(n) {
  if (!(n >= 0)) return "";
  if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + " GB";
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + " MB";
  return Math.max(1, Math.round(n / 1e3)) + " KB";
}
// The placeholders under a folder of a catalog (rel "" = the whole Place): the ones a Download can bring down, with
// the total size the confirm names. Stubs are counted apart so the confirm can say what it cannot fetch.
export function folderPlaceholders(files, rel) {
  const pre = rel ? rel + "/" : "";
  const out = { files: [], bytes: 0, stubs: 0 };
  for (const [k, e] of Object.entries(files || {})) {
    if (pre && !k.startsWith(pre)) continue;
    if (!e || e.avail !== "online") continue;
    if (e.size > 0) { out.files.push(k); out.bytes += e.size; } else out.stubs++;
  }
  return out;
}
