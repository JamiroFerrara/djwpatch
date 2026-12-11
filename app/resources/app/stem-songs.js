// stem-songs.js - STEM SONGS for the Library (docs/stems.md 4): what one song of N stems is, wherever it comes from. A song
// .als in any shape (N plain audio tracks, Live's Separate Stems group, a group plus its deactivated source, 2 to 8 stems,
// any order, any names), N clips of one scene row already in the set, or N files on disk named by a separation tool's
// convention. Pure: text and plain data in, plain data out. The I/O is server-library.js, the loads are server.js.

import { STEM_MIN, STEM_MAX } from "./stem-deck.js";
import { keyToCamelot } from "./musical-key.js";
import { ROLE_ORDER, fileRole, stemRole } from "./stem-roles.js";

export const POOL_TRACK_NAME = (k) => `DJ Waveforms Library ${k}`;   // the same family as the single-track "DJ Waveforms Library" (Add to set); "DJW stem pool N" is the pre-2026-09-26 name, still recognised
export const POOL_TRACK_K = (name) => { const m = /^(?:DJ Waveforms Library|DJW stem pool) (\d+)$/.exec(String(name || "")); return m ? Number(m[1]) : 0; };
export const SONG_DUR_TOL = 0.5;   // seconds: stems of one song are one recording's length (Live's, MVSEP's and Demucs' all measured equal)

// ---- roles: the ONE recogniser lives in stem-roles.js ------------------------------------------------------------------
export { ROLE_ORDER, roleWord, fileRole } from "./stem-roles.js";
export const alsRole = (clipName, trackName, file) => stemRole(clipName, trackName, file);
// The name a stem file shares with its siblings: the role, bracket tags and a separator's leftovers gone.
export function cleanStemBase(base) {
  return String(base || "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/[\s_.-]+$/, "")
    .replace(/(?:^|[\s_.-])\(?(?:no[ _-]?)?[A-Za-z]+\)?$/, "")
    .replace(/[\s_.-]+$/, "")
    .trim();
}

// ---- the song .als ------------------------------------------------------------------------------------------------------
const unxml = (s) => String(s).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const attr = (body, tag) => { const m = new RegExp(`<${tag} Value="([^"]*)"`).exec(body); return m ? unxml(m[1]) : undefined; };
const num = (body, tag) => { const v = attr(body, tag); return v == null || v === "" ? NaN : Number(v); };

// Live stores its SHADOW marker (the last real one + 1/32 beat) in the set too: the real markers are the rest. One real
// marker carries its tempo in the shadow's slope, so it is pinned 4 beats on (the app's flat grid shape, warp-writer.js).
export function songTargets(markers) {
  const m = (markers || []).filter((x) => x && Number.isFinite(x.beat) && Number.isFinite(x.sec)).sort((a, b) => a.beat - b.beat);
  if (m.length < 2) return null;
  const last = m[m.length - 1], prev = m[m.length - 2];
  const shadow = Math.abs(last.beat - prev.beat - 0.03125) < 1e-6;
  const real = shadow ? m.slice(0, -1) : m;
  if (real.length >= 2) return real.map((x) => ({ beat: x.beat, sec: x.sec }));
  const spb = (last.sec - prev.sec) / (last.beat - prev.beat);
  if (!(spb > 0)) return null;
  return [{ beat: real[0].beat, sec: real[0].sec }, { beat: real[0].beat + 4, sec: real[0].sec + 4 * spb }];
}
export function gridBpm(targets) {
  if (!targets || targets.length < 2) return null;
  const a = targets[0], b = targets[targets.length - 1], bpm = (60 * (b.beat - a.beat)) / (b.sec - a.sec);
  return bpm > 0 ? Math.round(bpm * 10) / 10 : null;
}

function parseClip(cb) {
  const loop = (/<Loop>([\s\S]*?)<\/Loop>/.exec(cb) || [])[1] || "";
  const loopOn = attr(loop, "LoopOn") === "true";
  const ls = num(loop, "LoopStart"), le = num(loop, "LoopEnd"), hs = num(loop, "HiddenLoopStart"), he = num(loop, "HiddenLoopEnd");
  // loop OFF: LoopStart / LoopEnd ARE the start and end markers and the Hidden pair keeps the brace; loop ON the other way round
  const startMarker = loopOn ? hs : ls, endMarker = loopOn ? he : le;
  const fr = (/<FileRef>([\s\S]*?)<\/FileRef>/.exec(cb) || [])[1] || "";
  const markers = [...cb.matchAll(/<WarpMarker Id="\d+" SecTime="([^"]+)" BeatTime="([^"]+)"/g)].map((w) => ({ sec: Number(w[1]), beat: Number(w[2]) }));
  const vol = num(cb, "SampleVolume");
  return {
    name: attr(cb, "Name") || "", color: num(cb, "Color"),
    disabled: attr(cb, "Disabled") === "true",
    warped: attr(cb, "IsWarped") !== "false", warpMode: num(cb, "WarpMode"),
    gainDb: vol > 0 ? Math.round(2000 * Math.log10(vol)) / 100 : 0, gainOff: vol === 0,   // gainOff = the clip's gain at -inf: the stem is silenced in the song
    pitchCoarse: num(cb, "PitchCoarse") || 0, pitchFine: num(cb, "PitchFine") || 0,
    loopOn, loopStart: loopOn ? ls : hs, loopEnd: loopOn ? le : he, startMarker, endMarker,
    len: le - ls,                                                   // the play length (loop off) or the brace (loop on)
    rel: attr(fr, "RelativePath") || "", path: attr(fr, "Path") || "",
    sampleLen: num(cb, "DefaultDuration"), sr: num(cb, "DefaultSampleRate"),
    markers,
  };
}

// A song .als -> { ok, reason?, tempo, stems: [{ k, role, trackName, groupName, file, want, missing, clip }] }. Every
// AudioTrack that holds an enabled clip, in Live order (a GroupTrack only names its children; a deactivated clip is not in
// the song); every stem's clip from ONE FULL-PLAY scene row (a loop scene is a Live trick, not a song position).
// The file: RelativePath against the .als folder first, then the absolute Path.
// N = what is found; a set whose clips are not one recording's length (a DJ set, two songs) is not a song.
export function parseSongAls(xml, { alsDir = "", join = (a, b) => `${String(a).replace(/[\\/]+$/, "")}/${b}`, exists = () => true } = {}) {
  const text = String(xml || "");
  if (!/<Ableton\b/.test(text)) return { ok: false, reason: "not a Live set" };
  const tempo = Number((/<Tempo>[\s\S]*?<Manual Value="([^"]+)"/.exec(text) || [])[1]) || null;
  const groups = new Map();
  for (const m of text.matchAll(/<GroupTrack Id="(\d+)"[^>]*>([\s\S]*?)<\/GroupTrack>/g)) groups.set(m[1], attr(m[2], "EffectiveName") || "");
  const found = [];
  for (const m of text.matchAll(/<AudioTrack Id="(\d+)"[^>]*>([\s\S]*?)<\/AudioTrack>/g)) {
    const body = m[2];
    const trackName = attr(body, "EffectiveName") || "";
    const sp = /<Speaker>\s*<LomId Value="\d+" \/>\s*<Manual Value="(true|false)"/.exec(body);   // a deactivated track stays a stem (the client's own song has one): the row says so
    const list = (/<ClipSlotList>([\s\S]*?)<\/ClipSlotList>/.exec(body) || [])[1] || "";   // the first list is the Session's (the second is the freeze sequencer's)
    const clips = [];
    for (const s of list.matchAll(/<ClipSlot Id="(\d+)">([\s\S]*?)<\/ClipSlot>/g)) {
      const c = /<AudioClip Id="\d+"[^>]*>([\s\S]*?)<\/AudioClip>/.exec(s[2]);
      if (!c) continue;
      const clip = parseClip(c[1]);
      if (clip.disabled) continue;
      clips.push({ ...clip, slot: Number(s[1]) });
    }
    if (!clips.length) continue;
    const gid = attr(body, "TrackGroupId");
    found.push({ trackName, active: !(sp && sp[1] === "false"), groupName: gid && gid !== "-1" ? groups.get(gid) || "" : "", clips });
  }
  const n = found.length;
  if (n < STEM_MIN) return { ok: false, reason: n ? "one audio track with a clip - a song has 2 to 8 stems" : "no audio clips" };
  if (n > STEM_MAX) return { ok: false, reason: `${n} audio tracks with clips - a stem deck plays up to ${STEM_MAX}` };
  // ONE scene row for every stem (its gain, mode and markers differ per scene): the longest row where each stem track holds
  // a non-looping clip, else a clip; full rows with no file in common are two songs (a DJ set stacked by scene).
  const at = (t, r) => t.clips.find((c) => c.slot === r);
  const rows = [...new Set(found.flatMap((t) => t.clips.map((c) => c.slot)))].sort((a, b) => a - b);
  const full = rows.filter((r) => found.every((t) => at(t, r)));
  const plain = full.filter((r) => found.every((t) => !at(t, r).loopOn));
  const cand = plain.length ? plain : full;
  if (!cand.length) return { ok: false, reason: "no scene row holds a clip on every track - not one song" };
  const fileId = (c) => String(c.rel || c.path || c.name || "").replace(/\\/g, "/").toLowerCase();
  const filesAt = (r) => new Set(found.map((t) => fileId(at(t, r))));
  if (cand.some((r, i) => cand.slice(i + 1).some((q) => { const a = filesAt(r); return ![...filesAt(q)].some((f) => a.has(f)); }))) return { ok: false, reason: "scene rows play different recordings - several songs in one set" };
  const lenAt = (r) => found.reduce((s, t) => s + (Number.isFinite(at(t, r).len) ? at(t, r).len : 0), 0);
  const row = cand.reduce((a, r) => (lenAt(r) > lenAt(a) ? r : a));
  const stems = found.map(({ clips, ...t }) => {
    const clip = at({ clips }, row);
    const cands = [clip.rel ? join(alsDir, clip.rel.replace(/\\/g, "/")) : null, clip.path || null].filter(Boolean);
    const file = cands.find((f) => exists(f)) || null;
    return { ...t, file, want: cands[0] || null, missing: !file, clip: { ...clip, targets: clip.warped ? songTargets(clip.markers) : null } };
  });
  if (new Set(stems.map((s) => String(s.want || s.clip.name || "").toLowerCase())).size !== n) return { ok: false, reason: "the same file on several tracks - a song's stems are different recordings" };   // a production set's one sample on two tracks (seen: the owner's German Techno sets)
  const secs = stems.map((s) => (s.clip.sampleLen > 0 && s.clip.sr > 0 ? s.clip.sampleLen / s.clip.sr : NaN)).filter(Number.isFinite);
  if (secs.length >= 2 && Math.max(...secs) - Math.min(...secs) > SONG_DUR_TOL) return { ok: false, reason: "the tracks hold recordings of different lengths - not one song" };
  if (stems.some((s) => s.clip.warped) && stems.some((s) => !s.clip.warped)) return { ok: false, reason: "some stems are warped and some are not" };
  stems.forEach((s, k) => { s.k = k; s.role = alsRole(s.clip.name, s.trackName, s.want); });
  const g = stems[0].groupName;
  return { ok: true, tempo, n, stems, groupName: g && stems.every((s) => s.groupName === g) ? g : "", durationSec: secs.length ? Math.round(secs[0]) : null };
}

// ---- names ----------------------------------------------------------------------------------------------------------------
const KEY_TOKEN = /^([A-G][#b♯♭]?\s?(m|min|minor|maj|major)?|(1[0-2]|[1-9])[AB])$/i;
// "121 - CHEMICAL BROTHERS - CHEMICAL BEATS - Gm - STEMS" -> { artist, title, bpm: 121, key: "6A" }: a DJ's folder
// convention, read loosely (a part that is a tempo, a part that is a key, the word STEMS; artist - title from the rest).
// A refused .als the user NAMED as a song (a tempo, a key or the word STEMS in its name) lists with its reason; any
// other .als (a production project, a DJ set) stays out of the Library.
export function songLikeName(base) { const m = songMeta(base); return !!(m.bpm || m.key || /\bstems?\b/i.test(String(base || ""))); }
export function songMeta(base) {
  let s = String(base || "").replace(/\.als$/i, "").replace(/\s*\[[^\]]*\]\s*/g, " ").trim();
  for (let k = 0; k < 3; k++) s = s.replace(/[\s_-]*\b(stems?|project|multitracks?)\s*$/i, "").trim();
  const parts = s.split(/\s+-\s+/).map((x) => x.trim()).filter(Boolean);
  let bpm = null, key = null;
  const rest = [];
  for (const p of parts) {
    if (bpm == null && /^\d{2,3}(\.\d+)?$/.test(p) && +p >= 60 && +p <= 200) { bpm = +p; continue; }
    if (key == null && KEY_TOKEN.test(p)) { const c = keyToCamelot(p); if (c) { key = c; continue; } }
    if (/^stems?$/i.test(p)) continue;
    rest.push(p);
  }
  return { title: rest.length > 1 ? rest.slice(1).join(" - ") : rest[0] || s, artist: rest.length > 1 ? rest[0] : "", bpm, key };
}

// ---- disk stem sets ---------------------------------------------------------------------------------------------------
// files = [{ file, dir, base, dur, title? }] -> [{ dir, files, roles, name, dur }]: per folder, stem-named files of one
// length (within SONG_DUR_TOL) with distinct roles and one shared name (Demucs' bare names share the folder's); 2 to 8.
// Stems in canonical order (Vocals, Drums, Bass, Other, ...): a disk set has no track order of its own.
export function diskStemSets(files) {
  const byDir = new Map();
  for (const f of files || []) {
    const role = fileRole(f.base);
    if (!role) continue;
    const e = { ...f, role, clean: cleanStemBase(f.base).toLowerCase() };
    const a = byDir.get(f.dir); if (a) a.push(e); else byDir.set(f.dir, [e]);
  }
  const out = [];
  const accept = (grp) => {
    if (grp.length < STEM_MIN || grp.length > STEM_MAX) return false;
    if (new Set(grp.map((e) => e.role)).size !== grp.length) return false;
    const bare = grp.every((e) => !e.clean);
    if (!bare) { let p = grp[0].clean; for (const e of grp.slice(1)) { let k = 0; while (k < p.length && k < e.clean.length && p[k] === e.clean[k]) k++; p = p.slice(0, k); } if (p.length < 4) return false; }
    const sorted = grp.slice().sort((a, b) => ((ROLE_ORDER.indexOf(a.role) + 1 || 99) - (ROLE_ORDER.indexOf(b.role) + 1 || 99)) || a.base.localeCompare(b.base));
    out.push({ dir: grp[0].dir, files: sorted.map((e) => e.file), roles: sorted.map((e) => e.role), bare, titles: sorted.map((e) => e.title || ""), dur: grp[0].dur ?? null });
    return true;
  };
  for (const list of byDir.values()) {
    const timed = list.filter((e) => Number.isFinite(e.dur)).sort((a, b) => a.dur - b.dur);
    const clusters = [];
    for (const e of timed) { const c = clusters[clusters.length - 1]; if (c && e.dur - c[c.length - 1].dur <= SONG_DUR_TOL) c.push(e); else clusters.push([e]); }
    const untimed = new Map();
    for (const e of list.filter((x) => !Number.isFinite(x.dur))) { const a = untimed.get(e.clean); if (a) a.push(e); else untimed.set(e.clean, [e]); }
    for (const c of [...clusters, ...untimed.values()]) {
      if (accept(c)) continue;
      const by = new Map(); for (const e of c) { const a = by.get(e.clean); if (a) a.push(e); else by.set(e.clean, [e]); }   // two songs of one length in one folder: split by name
      if (by.size > 1) for (const g of by.values()) accept(g);
    }
  }
  return out;
}

// ---- stems already in the set -----------------------------------------------------------------------------------------
// spans = [{ tis: [track index...], name }] (a stem deck's tracks, a group's audio children); cell(ti, si) -> { file, len,
// looping, muted, name } | null. Per span, the rows where every track holds an audible clip, grouped by their files: one
// song per file tuple, at its FULL-PLAY row (every clip non-looping, the longest); a tuple found only in loop rows is not
// a song. -> [{ name, tis, row, files, clipNames }]
export function setStemSongs(spans, cell, rows) {
  const out = [];
  for (const sp of spans || []) {
    const n = (sp.tis || []).length;
    if (n < STEM_MIN || n > STEM_MAX) continue;
    const best = new Map();
    for (let si = 0; si < rows; si++) {
      const cs = sp.tis.map((ti) => cell(ti, si));
      if (cs.some((c) => !c || !c.file || c.muted)) continue;
      if (cs.some((c) => c.looping)) continue;
      if (new Set(cs.map((c) => String(c.file).toLowerCase())).size !== n) continue;   // one file on several tracks is not N stems
      const key = cs.map((c) => c.file).join("\n");
      const len = Number(cs[0].len) || 0, cur = best.get(key);
      if (!cur || len > cur.len) best.set(key, { row: si, len, cs });
    }
    for (const b of best.values()) out.push({ name: sp.name || "", tis: sp.tis.slice(), row: b.row, files: b.cs.map((c) => c.file), clipNames: b.cs.map((c) => c.name || "") });
  }
  return out;
}

// THE POOL's rows: pool cells [{ k (1-based pool track), si, file }] -> Map(files key -> { row, n }). A row holds a song of
// n stems when pool tracks 1..n hold clips there (and track n+1 does not).
export function poolIndex(cells, foldKey = (f) => String(f).toLowerCase()) {
  const byRow = new Map();
  for (const c of cells || []) { if (!(c.k >= 1) || !c.file) continue; const r = byRow.get(c.si) || new Map(); r.set(c.k, c.file); byRow.set(c.si, r); }
  const out = new Map();
  for (const [si, r] of byRow) {
    const files = []; for (let k = 1; r.has(k); k++) files.push(r.get(k));
    if (files.length >= STEM_MIN) out.set(files.map(foldKey).join("\n"), { row: si, n: files.length, files });
  }
  return out;
}
export const filesKey = (files, foldKey = (f) => String(f).toLowerCase()) => (files || []).map(foldKey).join("\n");

// A stem load onto a deck: refused on a plain deck, and where the song has more stems than the deck has tracks. Fewer is
// fine: each stem goes to its role's track and the rest play nothing (stem-roles.js routeStems).
export function songLoadRefusal({ deckN = 0, songN = 0, deck = 0 } = {}) {
  if (!deckN) return `Deck ${deck + 1} is a plain deck - a stem song needs a stem deck`;
  if (songN > deckN) return `This song has ${songN} stems and deck ${deck + 1} has ${deckN} stem tracks`;
  return null;
}
