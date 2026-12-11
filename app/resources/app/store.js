// store.js - THE ONE WRITER for every JSON store (docs/library.md 7). Nothing precious is persisted any other way.
//
// A store is a plain object the app mutates freely (`store.data`), saved on a debounce (`save()`) or at once
// (`flush()`). Two KINDS: "map" (data = { key -> record }, the fingerprint and track stores) and "doc" (data = a
// document whose top-level fields are the units; `maps` names the fields that are themselves key -> record maps,
// library.json's `tracks`). On disk every store is the ENVELOPE { schemaVersion, updatedAt, ...body } (a map store's
// body is { entries }), through data-store's atomic writer, so every file has a schema, a .bak and a durable rename.
//
// The four rules, each a hole this closed (2026-09-08):
//   SCHEMA GUARD   a file whose schemaVersion is NEWER than the code is loaded read-only: usable, never written. An
//                  older app used to fall to the .bak or an empty store and overwrite the newer file on its first edit.
//   STALENESS      before a write, the file is stat'ed; if it changed under us (another computer's sync landed), it is
//                  re-read and only OUR dirty units (what changed since we last agreed with the file) are applied over
//                  it. A whole in-memory map used to overwrite days of another machine's edits as a "normal newer
//                  version" - no conflicted copy, no report. Same-unit edits on two machines are last writer wins.
//   MIRROR         with a chosen data folder every write also lands in the local dir (the mirror), and the local
//                  `sync-base/` copy records the last version the folder and we agreed on. An unreachable folder (a
//                  drive away, a sync client's evicted file, offline) runs the session from the mirror; the 30 s poll
//                  sees the folder return and reconciles: folder version + our dirty units since the base, written back.
//                  The folder used to fall back silently to a copy frozen at switch time, hiding every edit made since.
//   IN PLACE       a merge mutates the existing objects (records are assigned into, never swapped), so a deck holding a
//                  record reference keeps seeing the live one. `onReload` tells a store's owner that outside changes
//                  arrived, so it can refold and broadcast.
//   LISTS          a `lists` field (library.json's places and crates) merges per element id plus its order, in place,
//                  so two computers that each add a Place keep both (2026-09-13); as one unit the second writer's list
//                  replaced the first's and a Place vanished with no tombstone.
// Zero cost on the tick path: one stat plus one extra small write per debounced flush.

import fs from "node:fs";
import path from "node:path";
import { dataPath, dataFolderState, setDataFolderReachable, folderReachable, writeJsonAtomic, readJsonSafe, userPath, PRECIOUS_FILES, PRECIOUS_DIRS } from "./data-store.js";
import { liftLegacy } from "./migrations.js";

const BASE_DIR = "sync-base";
const POLL_MS = 30_000;
const stores = [];

// NOTICES (docs/history/library.md 9): a store read-only for a newer version, one that did not read, and a save that failed each
// say so ONCE per store and reason. Only Settings and the log said it before. A listener registered after the boot hears
// what was already said.
const notices = [], noticeListeners = [];
const NOTICE_MSG = {
  newer: (n) => `${n} is read-only: it was saved by a newer version of DJ Waveforms`,
  unreadable: (n) => `${n} did not read in the data folder - running read-only from this computer's copy`,
  write: (n) => `${n} could not be saved (disk full or folder gone) - changes stay in memory until a save lands`,
};
function notice(name, why) {
  if (notices.some((x) => x.name === name && x.why === why)) return;
  const n = { name, why, msg: NOTICE_MSG[why](name) };
  notices.push(n);
  for (const fn of noticeListeners) { try { fn(n); } catch {} }
}
export function onStoreNotice(fn) { noticeListeners.push(fn); for (const n of notices) { try { fn(n); } catch {} } }

// DAILY SNAPSHOTS (docs/history/library.md 9): the first write of a precious store on a new day copies the file as it stood to
// snapshots/<name>.<YYYY-MM-DD>.json, seven kept per store, so a corrupt .bak is no longer the one copy left.
const SNAP_KEEP = 7;
const localDay = (t = new Date()) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
function snapshot(name, file) {
  const dir = dataPath("snapshots"), dest = path.join(dir, `${name}.${localDay()}.json`);
  if (!file || fs.existsSync(dest) || !fs.existsSync(file)) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(file, dest);
    const mine = fs.readdirSync(dir).filter((f) => f.startsWith(name + ".") && /^\d{4}-\d{2}-\d{2}\.json$/.test(f.slice(name.length + 1))).sort();
    for (const f of mine.slice(0, Math.max(0, mine.length - SNAP_KEEP))) fs.rmSync(path.join(dir, f), { force: true });
  } catch (e) { console.warn(`${name}: daily snapshot failed - ${e.message}`); }
}
const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const statSig = (p) => { try { const st = fs.statSync(p); return `${st.mtimeMs}:${st.size}`; } catch { return null; } };
const SEP = "\u0000";   // field + key -> one unit id; a field name never contains it

// Replace `target`'s content with `src`'s without changing its identity.
function assignInPlace(target, src) {
  for (const k of Object.keys(target)) if (!(k in src)) delete target[k];
  for (const k of Object.keys(src)) target[k] = src[k];
}

export function openStore({ name, layer = "user", schema = 1, kind = "map", maps = [], lists = [], migrate = null, debounceMs = 250 }) {
  if (kind === "map") maps = ["entries"];
  const S = { name, layer, schema, kind, maps, readOnly: false, readOnlyWhy: null, version: schema, loadedFrom: null, onReload: null };
  let doc = null, base = new Map(), lastSeen = null, timer = null, warned = false, snapDay = null;
  const user = layer === "user";

  // Where the file is, right now. A local-layer store or a Default data folder has ONE home. A chosen folder has the
  // folder file, the mirror (this machine's copy, the local dir) and the base (the last agreed version).
  const paths = () => {
    const st = dataFolderState();
    if (!user || !st.custom) return { file: dataPath(name), mirror: null, basef: null, online: true };
    return { file: path.join(st.pointer, name), mirror: dataPath(name), basef: dataPath(path.join(BASE_DIR, name)), online: st.reachable };
  };

  // raw file -> { version, body }; the schema guard and the migration chain live here.
  function normalize(raw) {
    let version, body;
    if (raw == null || !isObj(raw)) { version = schema; body = kind === "map" ? { entries: {} } : {}; }
    else if (typeof raw.schemaVersion !== "number") ({ version, data: body } = liftLegacy(raw, kind));
    else { version = raw.schemaVersion; body = { ...raw }; delete body.schemaVersion; delete body.updatedAt; }
    if (version > schema) return { version, body, newer: true };
    if (version < schema && migrate) { body = migrate(body, version) || body; delete body.schemaVersion; delete body.updatedAt; }
    for (const f of maps) if (!isObj(body[f])) body[f] = {};
    return { version: schema, body, newer: false, migrated: version < schema && raw != null };
  }
  // A LIST field (`lists`, library.json's places and crates) is one unit PER ELEMENT id plus one for the order, so two
  // computers that each add a Place (or a crate) keep both. As a single unit the second writer's list replaced the
  // first's, and a Place vanished from the shared file with no tombstone. An element without a string id (the app never
  // writes one) is not a unit: it cannot be matched across computers, and a whole-list fallback beside per-element units
  // could delete the entire list in a merge.
  const listed = (b, f) => lists.includes(f) && Array.isArray(b[f]);
  const hasId = (el) => isObj(el) && typeof el.id === "string";
  const units = (b) => {
    const m = new Map();
    for (const f of Object.keys(b)) {
      if (maps.includes(f)) { for (const k of Object.keys(b[f])) if (b[f][k] !== undefined) m.set(f + SEP + k, JSON.stringify(b[f][k])); }
      else if (listed(b, f)) { const els = b[f].filter(hasId); for (const el of els) m.set(f + SEP + "#" + el.id, JSON.stringify(el)); m.set(f + SEP + "#", JSON.stringify(els.map((el) => el.id))); }
      else if (b[f] !== undefined) m.set(f, JSON.stringify(b[f]));
    }
    return m;
  };
  const envelope = (b) => ({ ...b, schemaVersion: schema, updatedAt: Date.now() });   // the envelope fields win over any the body carries
  // Our changes since the base: units added or changed (value) and units removed (null).
  function dirtyUnits() {
    const cur = units(doc), out = new Map();
    for (const [u, v] of cur) if (base.get(u) !== v) out.set(u, v);
    for (const u of base.keys()) if (!cur.has(u)) out.set(u, null);
    return out;
  }
  const applyUnit = (b, u, v) => {
    const i = u.indexOf(SEP);
    if (i < 0) { if (v === null) delete b[u]; else b[u] = JSON.parse(v); return; }
    const f = u.slice(0, i), k = u.slice(i + 1);
    if (lists.includes(f) && k.startsWith("#")) {                        // a list element ("#" + id) or the list's order ("#")
      if (!Array.isArray(b[f])) b[f] = [];
      const arr = b[f];
      if (k === "#") {                                                   // our order over the ids we know; an element only the file holds keeps its place after them
        if (v === null) return;
        const pos = new Map(JSON.parse(v).map((id, n) => [id, n]));
        const at = (el) => (isObj(el) && pos.has(el.id) ? pos.get(el.id) : pos.size);
        arr.sort((a, z) => at(a) - at(z));                              // stable: the file's own extras keep their relative order
        return;
      }
      const id = k.slice(1), n = arr.findIndex((el) => isObj(el) && el.id === id);
      if (v === null) { if (n >= 0) arr.splice(n, 1); }
      else if (n >= 0) arr[n] = JSON.parse(v); else arr.push(JSON.parse(v));
      return;
    }
    if (!isObj(b[f])) b[f] = {};
    if (v === null) delete b[f][k]; else b[f][k] = JSON.parse(v);
  };
  // Bring `doc` to `result` in place. Returns how many units changed from what memory held.
  function adopt(result) {
    const before = units(doc), after = units(result);
    let changed = 0;
    for (const f of new Set([...Object.keys(doc), ...Object.keys(result)])) {
      if (maps.includes(f)) {
        const cur = doc[f] || (doc[f] = {}), nx = result[f] || {};
        for (const k of Object.keys(cur)) if (!(k in nx)) { delete cur[k]; changed++; }
        for (const k of Object.keys(nx)) {
          if (before.get(f + SEP + k) === after.get(f + SEP + k)) continue;
          changed++;
          if (isObj(cur[k]) && isObj(nx[k])) assignInPlace(cur[k], nx[k]); else cur[k] = nx[k];
        }
      } else if (listed(doc, f) || listed(result, f)) {
        const pre = f + SEP;
        if (![...new Set([...before.keys(), ...after.keys()])].some((u) => u.startsWith(pre) && before.get(u) !== after.get(u))) continue;
        changed++;
        // IN PLACE like a map: an element this memory already holds is assigned into, so a Place or crate object a running
        // scan or bind holds stays the live one
        const cur = Array.isArray(doc[f]) ? doc[f] : (doc[f] = []);
        const mine = new Map(cur.filter(isObj).map((el) => [el.id, el]));
        const nx = (Array.isArray(result[f]) ? result[f] : []).map((el) => { const o = isObj(el) && mine.get(el.id); if (o) { assignInPlace(o, el); return o; } return el; });
        cur.splice(0, cur.length, ...nx);
      } else if (before.get(f) !== after.get(f)) { changed++; if (!(f in result)) delete doc[f]; else doc[f] = result[f]; }
    }
    return changed;
  }

  // The file changed under us (or we were away): folder version + our dirty units, adopted in memory. Returns true when
  // there is something of ours to write; false when the folder already holds everything.
  function merge(file) {
    const raw = readJsonSafe(file, null);
    const n = normalize(raw);
    if (n.newer) { S.readOnly = true; S.readOnlyWhy = "newer"; S.version = n.version; notice(name, "newer"); return false; }
    const ours = dirtyUnits();
    base = units(n.body);                                              // what the FOLDER holds, BEFORE our units go on (n.body is mutated below)
    const result = n.body;
    for (const [u, v] of ours) applyUnit(result, u, v);
    const changed = adopt(result);
    if (changed && S.onReload) { try { S.onReload(); } catch (e) { console.error(`${name} onReload:`, e.message); } }
    return ours.size > 0;
  }

  // Edits made while the folder was AWAY live in the mirror, dirty against the base. The poll carries them over when the
  // folder returns mid-session; a boot with the folder already back used to read the folder file and drop them (a gig
  // played from the mirror, the drive plugged in at home, every cue of the night gone). Same rule as merge(): the folder
  // version plus the mirror's units since the base. Returns true when something was carried (the caller writes).
  function carryOffline(p) {
    let mb, bb; try { mb = fs.readFileSync(p.mirror); bb = fs.readFileSync(p.basef); } catch { return false; }
    if (mb.equals(bb)) return false;                                   // every online write lands the same bytes in both: the common boot costs one compare
    const m = normalize(readJsonSafe(p.mirror, null)), b = normalize(readJsonSafe(p.basef, null));
    if (m.newer || b.newer) return false;
    const mu = units(m.body), bu = units(b.body), ours = new Map();
    for (const [u, v] of mu) if (bu.get(u) !== v) ours.set(u, v);
    for (const u of bu.keys()) if (!mu.has(u)) ours.set(u, null);
    if (!ours.size) return false;
    for (const [u, v] of ours) applyUnit(doc, u, v);
    console.log(`${name}: ${ours.size} change(s) made while the data folder was away carried onto it`);
    return true;
  }

  function load() {
    const p = paths();
    const from = p.online ? p.file : p.mirror;
    const raw = readJsonSafe(from, null);
    // A FILE THAT IS THERE BUT DID NOT READ IS NEVER OVERWRITTEN. A failed read yields the empty document below, and the
    // first save would then write that over the real file - `lastSeen` matches, so no merge fires to save it. The folder
    // being judged unreachable used to be the only thing standing between an offline cloud placeholder and that write;
    // this is the guard itself, so no reachability rule can ever cost a store. Read-only, so the session runs from the
    // mirror and the poll adopts the file when it reads again.
    if (raw === null && p.online && p.mirror && fs.existsSync(p.file)) {
      S.readOnly = true; S.readOnlyWhy = "unreadable"; notice(name, "unreadable");
      console.warn(`${name}: the file in the data folder did not read (offline placeholder?) - running read-only from the local copy`);
      const m = normalize(readJsonSafe(p.mirror, null));
      doc = m.body; S.version = m.version; S.loadedFrom = "mirror"; base = units(doc);
      return;
    }
    const n = normalize(raw);
    doc = n.body; S.version = n.version;
    if (n.newer) { S.readOnly = true; S.readOnlyWhy = "newer"; notice(name, "newer"); }
    S.loadedFrom = p.online ? "file" : "mirror";
    if (p.online) { base = units(doc); lastSeen = statSig(p.file); if (!S.readOnly && carryOffline(p)) { write(); return; } }
    else { const b = readJsonSafe(p.basef, null); base = b ? units(normalize(b).body) : units(doc); }
    // A migrated store is written back at once so the file carries the schema the code runs (the atomic writer keeps
    // the previous shape as the .bak). Read-only stores are never written.
    if (n.migrated && !S.readOnly) write();
  }

  function write() {
    if (S.readOnly) { if (!warned) { warned = true; console.warn(`${name}: not saved - the file was written by a newer version of DJ Waveforms`); } return false; }
    const p = paths();
    if (user && snapDay !== localDay()) { snapDay = localDay(); snapshot(name, p.online ? p.file : null); }
    if (!p.mirror) { const ok = writeJsonAtomic(p.file, envelope(doc)); if (ok) { base = units(doc); lastSeen = statSig(p.file); } else notice(name, "write"); return ok; }
    if (!p.online) { writeJsonAtomic(p.mirror, envelope(doc)); return false; }    // away: the mirror carries the session; the base stays
    const sig = statSig(p.file);
    if (sig !== lastSeen && sig !== null) { merge(p.file); if (S.readOnly) { writeJsonAtomic(p.mirror, envelope(doc)); return false; } }
    const out = envelope(doc);
    if (!writeJsonAtomic(p.file, out)) {                               // the folder went away mid-session
      notice(name, "write");
      if (setDataFolderReachable(false)) console.warn(`${name}: the data folder is not reachable - running from the local copy`);
      writeJsonAtomic(p.mirror, out);
      return false;
    }
    lastSeen = statSig(p.file);
    base = units(doc);
    writeJsonAtomic(p.mirror, out);
    writeJsonAtomic(p.basef, out);
    return true;
  }

  // The poll's per-store step, online: pick up a change that landed under us (no write unless we hold dirty units).
  function sync() {
    const p = paths();
    if (!p.mirror || !p.online || S.readOnly) return;
    const sig = statSig(p.file);
    if (sig === lastSeen) return;
    if (merge(p.file)) write(); else { lastSeen = sig; const out = envelope(doc); writeJsonAtomic(p.mirror, out); writeJsonAtomic(p.basef, out); }   // ONE object: the mirror and the base stay byte-equal (carryOffline's fast path)
  }

  S.save = () => { clearTimeout(timer); timer = setTimeout(() => { timer = null; write(); }, debounceMs); };
  S.flush = () => { if (!timer) return; clearTimeout(timer); timer = null; write(); };
  S.sync = sync;
  Object.defineProperty(S, "data", { get: () => (kind === "map" ? doc.entries : doc) });
  S.info = () => ({ name, readOnly: S.readOnly, why: S.readOnlyWhy, version: S.version, loadedFrom: S.loadedFrom, pending: dirtyUnits().size });
  load();
  stores.push(S);
  return S;
}

export function flushAllStores() { for (const s of stores) s.flush(); }

// ---- BACK UP / RESTORE (docs/history/library.md 9): the precious stores in one zip of stored entries (small JSON, no deflate) ----
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export function zipFiles(entries, date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const parts = [], central = [];
  let off = 0;
  for (const { name, data } of entries) {
    const nm = Buffer.from(name, "utf8"), crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(time, 10); lh.writeUInt16LE(day, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(time, 12); ch.writeUInt16LE(day, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    parts.push(lh, nm, data); central.push(ch, nm);
    off += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}
export function unzipFiles(buf) {
  const bad = () => { throw new Error("That file is not a DJ Waveforms backup"); };
  if (!Buffer.isBuffer(buf) || buf.length < 22) bad();
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) bad();
  const out = [], n = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  for (let k = 0; k < n; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) bad();
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), size = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), lo = buf.readUInt32LE(p + 42);
    if (method !== 0 || lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) bad();
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28), data = buf.subarray(start, start + size);
    if (data.length !== size || crc32(data) !== crc) bad();
    out.push({ name: buf.toString("utf8", p + 46, p + 46 + nl), data });
    p += 46 + nl + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}
// The zip holds the precious stores and the user's MIDI maps (`midi-maps/<name>.json`, what the data-folder switch copies too).
const isDirAt = (p) => { try { return !!p && fs.statSync(p).isDirectory(); } catch { return false; } };
const MAP_ENTRY = /^midi-maps\/[^/\\]+\.json$/;
const BACKUP_RE = /^DJ Waveforms backup (\d{4}-\d{2}-\d{2})(?: \((\d+)\))?\.zip$/i;
const backupName = (d = new Date(), n = 1) => `DJ Waveforms backup ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}${n > 1 ? ` (${n})` : ""}.zip`;
export function writeBackup(dir) {
  if (!isDirAt(dir)) throw new Error("That folder does not exist");
  flushAllStores();
  const entries = [];
  for (const f of PRECIOUS_FILES) { try { entries.push({ name: f, data: fs.readFileSync(userPath(f)) }); } catch {} }
  for (const d of PRECIOUS_DIRS) { let names = []; try { names = fs.readdirSync(userPath(d)).filter((f) => f.endsWith(".json")).sort(); } catch {} for (const f of names) { try { entries.push({ name: `${d}/${f}`, data: fs.readFileSync(userPath(path.join(d, f))) }); } catch {} } }
  if (!entries.length) throw new Error("There is no data to back up yet");
  let file, n = 0;
  do { file = path.join(dir, backupName(new Date(), ++n)); } while (fs.existsSync(file));   // a second backup the same day is " (2)", never a silent overwrite
  fs.writeFileSync(file, zipFiles(entries));
  return { file, stores: entries.map((x) => x.name) };
}
// the newest backup in a folder by its NAME (the date, then the same-day counter), so a copied zip's mtime never decides
export function newestBackup(dir) {
  let names = []; try { names = fs.readdirSync(dir).filter((f) => BACKUP_RE.test(f)); } catch {}
  const rank = (f) => { const m = BACKUP_RE.exec(f); return m[1] + String(m[2] ? +m[2] : 1).padStart(6, "0"); };
  return names.length ? path.join(dir, names.sort((a, b) => (rank(a) < rank(b) ? 1 : -1))[0]) : null;
}
export const resolveBackup = (p) => (isDirAt(p) ? newestBackup(p) : p || null);   // a folder means its newest backup; a file is itself
export function readBackup(file) {
  let buf; try { buf = fs.readFileSync(file); } catch { throw new Error("That backup could not be read"); }
  const entries = unzipFiles(buf).filter((x) => PRECIOUS_FILES.includes(x.name) || MAP_ENTRY.test(x.name));
  if (!entries.some((x) => x.name === "library.json")) throw new Error("That file is not a DJ Waveforms backup");
  for (const x of entries) { try { JSON.parse(x.data.toString("utf8")); } catch { throw new Error(`${x.name} in that backup does not read`); } }
  return entries;
}
// runs after every store has flushed on the way to the restart, so nothing in memory writes over what it restores; with a
// chosen data folder the mirror and the base take the same bytes, or the next boot would merge this machine's old units back
export function applyBackup(entries) {
  const st = dataFolderState();
  for (const { name, data } of entries) {
    const cur = userPath(name), store = PRECIOUS_FILES.includes(name);
    try { if (fs.existsSync(cur)) fs.renameSync(cur, cur.replace(/\.json$/, ".replaced.json")); } catch {}
    const targets = [cur, ...(st.custom ? [dataPath(name), ...(store ? [dataPath(path.join(BASE_DIR, name))] : [])] : [])];
    for (const t of targets) { try { fs.mkdirSync(path.dirname(t), { recursive: true }); fs.writeFileSync(t + ".restore.tmp", data); fs.renameSync(t + ".restore.tmp", t); } catch (e) { if (t === cur) throw e; } }
  }
  return entries.map((x) => x.name);
}
export function storesInfo() { return stores.map((s) => s.info()); }

// The reachability poll: every 30 s, does the chosen folder stat and hold no evicted file? A return reconciles every
// store (folder version + this machine's dirty units since the base); a departure flips the session to the mirror.
// Online, each store also picks up a change that landed under it (another computer's sync).
let pollT = null;
export function startStorePoll({ onOnline = null, onOffline = null, ms = POLL_MS } = {}) {
  if (pollT) return;
  pollT = setInterval(() => {
    const st = dataFolderState();
    if (!st.custom) return;
    const now = folderReachable(st.pointer);
    if (now !== st.reachable) {
      setDataFolderReachable(now);
      if (now) { console.log("data folder: reachable again - reconciling"); for (const s of stores) { try { s.sync(); } catch (e) { console.error(`${s.name} sync:`, e.message); } } if (onOnline) onOnline(); }
      else { console.warn("data folder: not reachable - running from the local copy"); if (onOffline) onOffline(); }
      return;
    }
    if (now) for (const s of stores) { try { s.sync(); } catch (e) { console.error(`${s.name} sync:`, e.message); } }
  }, ms);
  if (pollT.unref) pollT.unref();
}
export function stopStorePoll() { clearInterval(pollT); pollT = null; }
