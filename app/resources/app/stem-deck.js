// stem-deck.js - STEM DECKS (docs/stems.md 1): one deck slot bound to N consecutive audio tracks, one song, one clip per
// track in the same scene row. The transport core in server.js never learns about stems: it talks to the deck's clip,
// slot and track objects, and for a stem deck those are the GROUPS below, with the surface of a Live clip / clip slot /
// track. Reads and listeners come from the LEADER (stem 0); every write, fire, stop, scrub and nudge goes to all N in ONE
// burst per step, so the per-clip write ORDER of launchAt / restoreClip / the loop verbs is kept on every stem. A write
// that fails on any stem fails the step (after the whole burst settled, so a restore never overlaps a write).
// Pure except for the group factories, which only call the handles they are given.

import crypto from "node:crypto";
import { stemRole, trackRole } from "./stem-roles.js";
import { batchVerdict } from "./batch-steps.js";

export const STEM_MIN = 2, STEM_MAX = 8;
export const POOL_TRACK_RE = /^(?:DJ Waveforms Library|DJW stem pool) \d+$/;                    // app-owned pool tracks (M3): never a deck, never in the picker
export const AGREE_PROPS = new Set(["start_marker", "loop_start", "loop_end"]);   // a group read of these = the leader's value only while every stem agrees (the launch verify must see a stem that did not land)
export const HOME_PROPS = ["warp_mode", "pitch_coarse", "pitch_fine"];          // a write of the leader's own bind value sends each stem to ITS own (the restores write the leader's base)
const AGREE_TOL = 0.01;

// ---- discovery ----------------------------------------------------------------------------------------------------
// defs = the saved stem decks [{ first: trackName, firstIdx, n, parent? }]; audio = the set's audio tracks in Live order
// [{ idx, name }]. A def resolves by name AND index first (the client's sets name two decks' tracks 1-4 twice), then by
// name alone, then by index when the def's other track names (`names`) still sit there (ONE renamed track), each pass over
// the defs still unresolved, and never onto a track another stem deck already holds. Never by index alone: prefs are
// global, and an unrelated set opened next would get a stem deck on whatever tracks sit at those indices.
// Returns [{ start (position in audio), n, def }].
export function resolveStemDecks(audio, defs) {
  const list = Array.isArray(audio) ? audio : [];
  const want = (Array.isArray(defs) ? defs : []).map((def) => ({ def, n: def && Number.isInteger(def.n) ? def.n : 0 }))
    .filter((w) => w.def && typeof w.def.first === "string" && w.n >= STEM_MIN && w.n <= STEM_MAX);
  const used = new Set(), out = new Map();
  const free = (p, n) => { if (p < 0 || p + n > list.length) return false; for (let k = p; k < p + n; k++) if (used.has(k)) return false; return true; };
  const take = (w, p) => { for (let k = p; k < p + w.n; k++) used.add(k); out.set(w, { start: p, n: w.n, def: w.def }); };
  // The saved track names must still sit there, at most one of them renamed: a track inserted or deleted inside the span, or a
  // stranger set, resolves nothing (a def saved without names, from before, is taken on its first track alone once).
  const fits = (w, p) => {
    const names = w.def.names;
    if (!Array.isArray(names) || names.length !== w.n) return "nonames";
    let off = 0; for (let k = 0; k < w.n; k++) if (!list[p + k] || list[p + k].name !== names[k]) off++;
    return off <= (w.n >= 3 ? 1 : 0);                                   // two tracks: both names, or the leader's name alone would fit anything
  };
  const passes = [
    (w) => { const p = list.findIndex((a) => a.name === w.def.first && a.idx === w.def.firstIdx); return p >= 0 && fits(w, p) ? p : -1; },
    (w) => { let best = -1; list.forEach((a, p) => { if (a.name === w.def.first && free(p, w.n) && fits(w, p) && (best < 0 || Math.abs(a.idx - w.def.firstIdx) < Math.abs(list[best].idx - w.def.firstIdx))) best = p; }); return best; },
    (w) => { const p = list.findIndex((a) => a.idx === w.def.firstIdx); return p >= 0 && fits(w, p) === true ? p : -1; },
  ];
  for (const pass of passes) for (const w of want) { if (out.has(w)) continue; const p = pass(w); if (p >= 0 && free(p, w.n)) take(w, p); }
  return want.filter((w) => out.has(w)).map((w) => out.get(w));
}

// FADERS (docs/stems.md 1e): a GROUP, or an audio track other tracks send their output to (a BUS). A bus is never a deck
// and never takes clips; a fader with 2-8 audio feeders can be a stem deck's strip. infos = every track of the set in Live
// order [{ idx, id, name, foldable, midi, groupId, out }]. Live keeps a STALE routing name after a rename (measured: three
// of four feeders read "DECK A", a name no track has): a stale name neither makes a bus nor breaks a run, so a bus's
// feeders are the run of neighbouring audio tracks routed to it or to a stale name, around the ones that name it.
// -> { buses: Set(idx), faders: [{ idx, name, kind, members: [idx] }] }
const RESERVED_OUT = /^(main|master|group|sends only|none|ext\. out)$/i;
export function setFaders(infos) {
  const all = Array.isArray(infos) ? infos : [];
  const byName = new Map(); for (const t of all) byName.set(t.name, byName.has(t.name) ? null : t);
  const target = (t) => { const o = String(t.out || ""); if (!o || RESERVED_OUT.test(o)) return null; const b = byName.get(o); return b === undefined ? "stale" : b && b.idx !== t.idx && !b.foldable && !b.midi ? b : null; };
  const buses = new Set();
  for (const t of all) { const b = target(t); if (b && b !== "stale") buses.add(b.idx); }
  const L = all.filter((t) => !t.midi && !t.foldable && !buses.has(t.idx) && !POOL_TRACK_RE.test(t.name || ""));
  const faders = [];
  for (const g of all.filter((t) => t.foldable)) faders.push({ idx: g.idx, name: g.name, kind: "group", members: L.filter((t) => t.groupId != null && t.groupId === g.id).map((t) => t.idx) });
  // Runs are walked in LIVE'S OWN ORDER and stop at a bus, a group, a MIDI track or a track routed anywhere else. A block
  // of neighbours carrying one stale name joins the run it touches when the bus's name ends like it (Live's stale name is
  // the bus's OLD name: "DECK A" -> "FADERDECK A"); touching two, the one that ends most like it, a tie to the run before.
  const plain = (t) => t && !t.midi && !t.foldable && !buses.has(t.idx) && !POOL_TRACK_RE.test(t.name || "") && t.groupId == null;
  const staleName = (t) => (plain(t) && target(t) === "stale" ? String(t.out) : null);
  const runs = [];
  for (const bi of buses) {
    const b = all.find((t) => t.idx === bi), named = all.map((t, p) => (plain(t) && target(t) === b ? p : -1)).filter((p) => p >= 0);
    if (!named.length) continue;
    const lo = named[0], hi = named[named.length - 1], mid = all.slice(lo, hi + 1).map(staleName).filter(Boolean);
    if (!all.slice(lo, hi + 1).every((t) => plain(t) && (target(t) === b || staleName(t))) || new Set(mid).size > 1) continue;   // a track routed elsewhere sits between them: not one run
    runs.push({ b, lo, hi });
  }
  const tail = (a, b) => { a = a.toLowerCase(); b = b.toLowerCase(); let n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++; return n; };
  for (let p = 0; p < all.length; p++) {
    const n = staleName(all[p]); if (!n || runs.some((r) => p >= r.lo && p <= r.hi)) continue;
    let q = p; while (q + 1 < all.length && staleName(all[q + 1]) === n && !runs.some((r) => q + 1 >= r.lo && q + 1 <= r.hi)) q++;
    const like = (r) => r && tail(n, r.b.name) >= 2;                   // an unrelated unknown name (a localized "Sends Only") never joins
    const before = runs.find((r) => r.hi === p - 1 && like(r)), after = runs.find((r) => r.lo === q + 1 && like(r));
    const to = before && after ? (tail(n, after.b.name) > tail(n, before.b.name) ? after : before) : before || after;
    if (to) { if (to === before) to.hi = q; else to.lo = p; }
    p = q;
  }
  for (const r of runs) faders.push({ idx: r.b.idx, name: r.b.name, kind: "bus", members: all.slice(r.lo, r.hi + 1).map((t) => t.idx) });
  return { buses, faders: faders.filter((f) => f.members.length >= STEM_MIN && f.members.length <= STEM_MAX) };
}

// STEM-SHAPED (docs/stems.md 1e): 2-8 tracks that each name a stem role, no role twice ("Vocals Maoh", "Drums Maoh", ... from
// Live's Separate Stems). TRACK A-D, "1"-"4" or "7-Audio" never are.
export function stemShaped(names) {
  const n = Array.isArray(names) ? names.length : 0;
  if (n < STEM_MIN || n > STEM_MAX) return false;
  const roles = names.map(trackRole);
  return roles.every(Boolean) && new Set(roles).size === n;
}
// AUTO STEM DECKS: a GROUP holding only stem-shaped audio tracks, in a row, plays as one stem deck. Not one the DJ made plain
// (`off` = member-name keys), none on a track a stem deck already holds. audio = the rig's audio tracks [{ idx, name }];
// infos / faders = setFaders' input and output; held = track indices already in a stem deck. -> [{ group, names, key, firstIdx }]
export const autoKey = (names) => names.join("\n");
export function autoStemGroups(audio, infos, faders, held = new Set(), off = []) {
  const pos = new Map((audio || []).map((a, p) => [a.idx, p])), no = new Set(off || []), out = [];
  for (const f of faders || []) {
    if (f.kind !== "group") continue;
    const g = (infos || []).find((t) => t.idx === f.idx);
    const kids = (infos || []).filter((t) => g && g.id != null && t.groupId === g.id);
    if (kids.length !== f.members.length || f.members.some((m) => held.has(m) || !pos.has(m))) continue;   // a MIDI track or a nested group inside: not a song's stems
    if (f.members.some((m, q) => q > 0 && pos.get(m) !== pos.get(f.members[0]) + q)) continue;
    const names = f.members.map((m) => audio[pos.get(m)].name), key = autoKey(names);
    if (stemShaped(names) && !no.has(key)) out.push({ group: f.name, names, key, firstIdx: f.members[0] });
  }
  return out;
}

// The deck UNITS in Live order: a plain audio track, or a stem deck (its leader carries the N stems). Absorbed stem tracks,
// the stem decks' parent buses and app-owned pool tracks never take a slot. `hidden` = absolute track indices to drop.
export function stemUnits(audio, resolved, hidden = new Set()) {
  const list = Array.isArray(audio) ? audio : [];
  const at = new Map((resolved || []).map((r) => [r.start, r]));
  const out = [];
  for (let p = 0; p < list.length; p++) {
    const r = at.get(p);
    if (r) { out.push({ ...list[p], stems: list.slice(p, p + r.n), def: r.def }); p += r.n - 1; continue; }
    if (hidden.has(list[p].idx) || POOL_TRACK_RE.test(list[p].name || "")) continue;
    out.push({ ...list[p], stems: null });
  }
  return out;
}

// THE MIXER PARENT of a stem deck: the group whose children are exactly these N tracks, or the one audio track all N route
// to when no other track routes there (routing is a hint: Live has reported stale target names). The user's own choice
// (def.parent, a track name) wins. stems / all = [{ idx, id, name, groupId, out, foldable }]. Returns the parent's idx or -1.
export function stemParent(stems, all, def) {
  const tracks = Array.isArray(all) ? all : [];
  const mine = new Set((stems || []).map((s) => s.idx));
  if (def && typeof def.parent === "string" && def.parent) {
    const p = tracks.find((t) => t.name === def.parent && !mine.has(t.idx));
    if (p) return p.idx;
  }
  if (!stems || !stems.length) return -1;
  const g = stems[0].groupId;
  if (g != null && stems.every((s) => s.groupId === g)) {
    const kids = tracks.filter((t) => t.groupId === g);
    const grp = tracks.find((t) => t.id === g);
    if (grp && kids.length === stems.length && kids.every((t) => mine.has(t.idx))) return grp.idx;
    return -1;
  }
  // A routing name that names no track is stale (the client's set: "FADERDECK A" on track 1, "DECK A" on tracks 2-4 of one
  // bus, which the .als routes as one): it neither votes nor vetoes. Every name that resolves must name the same track.
  const reserved = (x) => /^(main|master|group|sends only|none|ext\. out)$/i.test(x);
  const outs = stems.map((s) => String(s.out || ""));
  if (outs.some((x) => !x || reserved(x))) return -1;
  const known = outs.filter((x) => tracks.some((t) => t.name === x));
  const o = known[0];
  if (!o || !known.every((x) => x === o)) return -1;
  const bus = tracks.filter((t) => t.name === o && !t.foldable && !mine.has(t.idx));
  if (bus.length !== 1) return -1;
  if (tracks.some((t) => !mine.has(t.idx) && !t.midi && t.out === o)) return -1;   // another AUDIO track routes there too: not this deck's own strip (an instrument playing into the deck's bus is fine)
  return bus[0].idx;
}

// ---- identity + names ---------------------------------------------------------------------------------------------
// One record per SONG (cues, loops, gain): a fingerprint of its files' PCM fingerprints in any order (the tracks a stem
// lands on depend on the deck's roles). Null when any stem has none (its audio could not be read): nothing is stored
// against a song half read.
export function songFingerprint(fps) {
  if (!Array.isArray(fps) || fps.length < 1 || fps.some((f) => !f)) return null;
  return "stems:" + crypto.createHash("sha1").update(fps.slice().sort().join("|")).digest("hex").slice(0, 24);
}

const STEM_WORD = /(vocals?|vox|acapella|drums?|percussion|bass|others?|melody|instrumental|music|guitar|piano|keys|synth)/i;
const baseOf = (file) => String(file || "").split(/[\\/]/).pop().replace(/\.[^.]+$/, "");
// A stem's label on the deck: THE recogniser (stem-roles.js), the same the Library's song rows use.
export function stemLabel(file, clipName, trackName) { return stemRole(clipName, trackName, file); }
function cleanSongBase(file) {
  return baseOf(file)
    .replace(/\[[^\]]*\]/g, " ")                                              // [mvsep.com], [2026-08-13 032948]
    .replace(/\(([^)]*)\)/g, (m, x) => (STEM_WORD.test(x) ? " " : m))
    .replace(/_mvsep_.*$/i, "")
    .replace(/^(\d{8,}-[0-9a-f]{6,}-)+/i, "")
    .replace(/[_\s]+/g, " ").trim();
}
// The song's name for the deck when no tag names it: the common start of the stems' cleaned file names.
export function songName(files, fallback) {
  const names = (files || []).map(cleanSongBase).filter(Boolean);
  if (!names.length) return String(fallback || "").trim();
  let p = names[0];
  for (const n of names.slice(1)) { let k = 0; while (k < p.length && k < n.length && p[k] === n[k]) k++; p = p.slice(0, k); }
  p = p.replace(/[\s._-]+$/, "").trim();
  const out = p.length >= 3 ? p : names[0];
  return /^[\w.]+(-[\w.]+){2,}$/.test(out) ? out.replace(/-/g, " ") : out;
}

// ---- sync ---------------------------------------------------------------------------------------------------------
// After an unquantized move the N positions can sit one audio buffer apart (docs/stems.md 5: 10.67 ms in 2 of 9 fires).
// The reference is the value most stems agree on (the leader breaks a tie); a stem off by more than `tol` beats but less
// than `max` is moved by one relative movePlayingPos (exact, arrival time does not matter). A bigger gap is STRUCTURAL
// (stems looping their own regions, a stem that never started): reported, never touched.
export function healPlan(pos, { tol = 0.004, max = 0.5 } = {}) {
  const P = (pos || []).map((v) => (Number.isFinite(v) ? v : NaN));
  if (P.length < 2 || P.some((v) => Number.isNaN(v))) return { ref: null, spread: null, moves: [], structural: false };
  let ref = P[0], best = -1;
  for (let k = 0; k < P.length; k++) { const n = P.filter((v) => Math.abs(v - P[k]) <= tol).length; if (n > best) { best = n; ref = P[k]; } }
  const spread = Math.max(...P) - Math.min(...P);
  const moves = [];
  let structural = false;
  P.forEach((v, k) => { const d = ref - v; if (Math.abs(d) > max) structural = true; else if (Math.abs(d) > tol) moves.push({ k, delta: d }); });
  return { ref, spread, moves: structural ? [] : moves, structural };
}

// Stem MUTE = the track's own mute; SOLO is app-side (Live's solo is the deck's headphone cue): a soloed stem mutes
// every stem that is not soloed. stems = [{ userMute, solo }] -> the mute each track should read.
export function stemMutes(stems) {
  const any = (stems || []).some((s) => s && s.solo);
  return (stems || []).map((s) => !!(s && (s.userMute || (any && !s.solo))));
}

// ACAPELLA / INSTRUMENTAL: mute presets over the stems' own mutes, read from the stem NAMES (a vocal word). The client's copy
// is ui/app.js stemPreset. names[k] = stem k's label. State: "acap" / "inst" while the audible set is exactly that, else null.
export const isVocalName = (name) => /vocal|vox|voice|acapella/i.test(String(name || ""));
// A name of null = a track with no stem of this song (a silent fill): the presets leave it as it is.
export function stemPresetState(stems, names) {
  const nm = names || [], voc = nm.map(isVocalName), eff = stemMutes(stems), ks = nm.map((x, k) => (x == null ? -1 : k)).filter((k) => k >= 0);
  if (voc.length !== eff.length || !ks.some((k) => voc[k]) || ks.every((k) => voc[k])) return null;
  if (ks.every((k) => eff[k] === !voc[k])) return "acap";
  if (ks.every((k) => eff[k] === voc[k])) return "inst";
  return null;
}
// The writes of one press: [{ k, mute?, solo? }] per stem that changes (pressing the preset that is on = every stem back on);
// null = no stem is named as vocals, so neither preset means anything.
export function stemPresetPlan(stems, names, which) {
  const voc = (names || []).map(isVocalName);
  if (!voc.some(Boolean) || !(which === "acap" || which === "inst")) return null;
  const back = stemPresetState(stems, names) === which;
  const out = [];
  (stems || []).forEach((s, k) => {
    if ((names || [])[k] == null) return;
    const m = back ? false : which === "acap" ? !voc[k] : !!voc[k], o = { k };
    if (!!s.userMute !== m) o.mute = m;
    if (s.solo) o.solo = false;
    if (o.mute !== undefined || o.solo !== undefined) out.push(o);
  });
  return out;
}

// A first look at the MIX before the worker's true sum lands: the stems' normalised peaks and band energies added per bin
// and normalised again (peaks to full scale, bands at the same percentile as peaks-bands.js). Each stem was normalised on
// its own, so a quiet stem weighs as much as a loud one - the sum of the PCM replaces this as soon as it is measured.
export function sumPab(pabs, normPct = 0.925) {
  const ok = (pabs || []).filter((p) => p && p.peaksMax);
  if (!ok.length) return null;
  const dec = (b64, T) => { const b = Buffer.from(b64 || "", "base64"); return new T(b.buffer, b.byteOffset, b.byteLength / T.BYTES_PER_ELEMENT); };
  const n = Math.min(...ok.map((p) => dec(p.peaksMax, Int8Array).length));
  const mx = new Float64Array(n), mn = new Float64Array(n), B = { bandLow: new Float64Array(n), bandMid: new Float64Array(n), bandHigh: new Float64Array(n) };
  for (const p of ok) {
    const a = dec(p.peaksMax, Int8Array), b = dec(p.peaksMin, Int8Array);
    for (let i = 0; i < n; i++) { mx[i] += a[i]; mn[i] += b[i]; }
    for (const k of Object.keys(B)) { const u = dec(p[k], Uint8Array); for (let i = 0; i < n && i < u.length; i++) B[k][i] += u[i]; }
  }
  let pk = 0; for (let i = 0; i < n; i++) pk = Math.max(pk, mx[i], -mn[i]);
  const f = pk > 0 ? 127 / pk : 0, pMax = new Int8Array(n), pMin = new Int8Array(n);
  for (let i = 0; i < n; i++) { pMax[i] = Math.round(mx[i] * f); pMin[i] = Math.round(mn[i] * f); }
  const out = { peaksMin: Buffer.from(pMin.buffer).toString("base64"), peaksMax: Buffer.from(pMax.buffer).toString("base64") };
  for (const k of Object.keys(B)) {
    const v = B[k], p = Float64Array.from(v).sort()[Math.min(n - 1, Math.floor(n * normPct))] || 1, o = new Uint8Array(n);
    for (let i = 0; i < n; i++) { const x = (v[i] * 255) / p; o[i] = x > 255 ? 255 : x; }
    out[k] = Buffer.from(o.buffer).toString("base64");
  }
  return out;
}

// ---- the groups ---------------------------------------------------------------------------------------------------
// Settle every member's promise, THEN throw the first failure: a verb's catch runs restoreClip on all N, and a restore
// racing a still-in-flight write on the same clip is the concurrent-set drop this bridge is known for.
export async function burst(promises) {
  const rs = await Promise.allSettled(promises);
  const bad = rs.find((r) => r.status === "rejected");
  if (bad) throw bad.reason;
  return rs.map((r) => r.value);
}
const near = (a, b) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-6 : a === b);

// A ClipGroup fronts the N clips of one scene row. opts: quantized() = does a fire land on a launch line right now
// (false under SNAP None, withNoQuant's momentary drop, or a stopped transport); boundaryMs() = ms to that line;
// ONE LOOP CONFIG: cfg = [loop_start[], loop_end[], looping[]] per stem. Stems that all loop the same brace, or that none
// loop, share one config. A clip that does not loop plays whatever its hidden brace says (the client's stems differ there),
// so the brace only counts while a stem loops; stems that loop their own regions (a loop scene launched by hand) do not agree.
export function loopConfigAgree(cfg) {
  const same = (vs) => vs.every((v) => (typeof v === "number" ? Math.abs(v - vs[0]) <= AGREE_TOL : v === vs[0] && v != null));
  const [ls, le, lp] = cfg;
  return same(lp) && (lp[0] === false || (same(ls) && same(le)));
}

// BRACE ORDER: Live refuses a loop_start at or past the clip's loop_end ("Cannot set LoopStart behind LoopEnd", the bridge
// throws), so a brace goes in two writes whose order depends on the clip's CURRENT brace: end first when the new end clears
// the current start, else start first (the new start then sits under the current end, since ls < le <= curStart < curEnd).
// curStarts = each stem's loop_start read with looping ON (off, Live reports the markers instead); a failed read = end first.
export function bracePlan(curStarts, loopStart, loopEnd) {
  return curStarts.map((cs) => (typeof cs === "number" && loopEnd <= cs ? [["loop_start", loopStart], ["loop_end", loopEnd]] : [["loop_end", loopEnd], ["loop_start", loopStart]]));
}

// onHeal(rec) = a heal ran (diagnostics). home = per-stem bind values of HOME_PROPS, set once by the build.
export function makeClipGroup(clips, opts = {}) {
  const members = clips.slice(), leader = members[0];
  // THE PULSE: the member the deck's listeners and plain reads ride. The leader, unless its clip is deactivated: Live ignores its
  // fire and the deck read stopped while the other stems played. Geometry and tie-breaks stay the leader's.
  const pulse = members.find((c) => !(c.raw && c.raw.muted)) || leader;
  const active = members.map((c, k) => (c.raw && c.raw.muted ? -1 : k)).filter((k) => k >= 0);   // a deactivated clip never plays: its position is no stem's
  const planOn = (pos) => { if (active.length === members.length || !active.length) return healPlan(pos); const p = healPlan(active.map((k) => pos[k])); return { ...p, moves: p.moves.map((m) => ({ ...m, k: active[m.k] })) }; };
  const quantized = opts.quantized || (() => true), boundaryMs = opts.boundaryMs || (async () => 0);
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const g = {
    isGroup: true, members, leader, pulse, home: null, lastHeal: null, moveSeq: 0,
    raw: { ...(leader.raw || {}), id: "stems:" + members.map((c) => (c.raw && c.raw.id) ?? "?").join(",") },
    async get(prop) {
      if (!AGREE_PROPS.has(prop)) return pulse.get(prop);
      const vs = await Promise.all(members.map((c) => c.get(prop).catch(() => null)));
      const lead = vs[0];
      if (typeof lead !== "number") return lead;
      return vs.every((v) => typeof v === "number" && Math.abs(v - lead) <= AGREE_TOL) ? lead : null;
    },
    set(prop, v) {
      const hv = g.home && g.home[prop];
      if (hv && near(v, hv[0]) && hv.some((x) => !near(x, hv[0]))) return burst(members.map((c, k) => c.set(prop, hv[k])));
      return burst(members.map((c) => c.set(prop, v)));
    },
    fire() { const q = quantized(); const p = burst(members.map((c) => c.fire())); after(p, q ? "fire" : "fire-unq", q); return p; },
    stop() { return burst(members.map((c) => c.stop())); },
    scrub(beat) { const q = quantized(); const p = burst(members.map((c) => c.scrub(beat))); after(p, "scrub", false, q); return p; },
    stopScrub() { return burst(members.map((c) => c.stopScrub())); },
    movePlayingPos(d) { return burst(members.map((c) => c.movePlayingPos(d))); },
    addListener(prop, fn) { return pulse.addListener(prop, fn); },
    async sendCommand(name, args) { return (await burst(members.map((c) => c.sendCommand(name, args))))[0]; },
    // ONE PASS PER VERB (transport-cue.md 8g): the steps as one batch_js per stem, all N in one burst, so every stem runs the whole
    // sequence inside one Live pass. A stem's HOME value rides a step the way set() maps it. A stem refusing a step fails the step
    // (e.step, e.stem) after the whole burst settled; the results returned are the pulse's (reads come from the leader).
    async batch(steps) {
      const per = (k) => steps.map((st) => { if (st[0] !== "set") return st; const hv = g.home && g.home[st[1]]; return hv && near(st[2], hv[0]) && hv.some((x) => !near(x, hv[0])) ? ["set", st[1], hv[k]] : st; });
      const all = await burst(members.map((c, k) => c.sendCommand("batch_js", { steps: per(k) })));
      const res = all.map((r, k) => { try { return batchVerdict(per(k), r); } catch (e) { e.stem = k; e.message = `stem ${k}: ${e.message}`; throw e; } });
      const out = res[members.indexOf(pulse)]; out.all = res; return out;
    },
    // ONE BRACE on every stem in ONE pass: looping on, the brace end-first; a stem whose end sits behind its current start answers
    // with step 1 and gets start-first in a second pass (bracePlan's rule without its read). Any other refusal throws (e.step, e.stem).
    async batchBrace(loopStart, loopEnd) {
      const first = [["set", "looping", true], ["set", "loop_end", loopEnd], ["set", "loop_start", loopStart]], second = [["set", "loop_start", loopStart], ["set", "loop_end", loopEnd]];
      const verdict = (steps, r, k) => { try { batchVerdict(steps, r); return null; } catch (e) { e.stem = k; e.message = `stem ${k}: ${e.message}`; return e; } };
      const all = await burst(members.map((c) => c.sendCommand("batch_js", { steps: first })));
      const retry = [];
      all.forEach((r, k) => { const e = verdict(first, r, k); if (e) { if (e.step === 1) retry.push(k); else throw e; } });
      if (!retry.length) return;
      const again = await burst(retry.map((k) => members[k].sendCommand("batch_js", { steps: second })));
      again.forEach((r, i) => { const e = verdict(second, r, retry[i]); if (e) throw e; });
    },
    positions() { return Promise.all(members.map((c) => c.get("playing_position"))); },
    async loopsAgree() { return loopConfigAgree(await Promise.all(["loop_start", "loop_end", "looping"].map((p) => Promise.all(members.map((c) => c.get(p).catch(() => null)))))); },   // the loop pads: one brace can be written over stems that share a loop config
    // ONE BRACE on every stem, looping already on: each stem's write order from ITS current brace (bracePlan), two bursts
    async setBrace(loopStart, loopEnd) {
      const plan = bracePlan(await Promise.all(members.map((c) => c.get("loop_start").catch(() => null))), loopStart, loopEnd);
      for (const step of [0, 1]) await burst(members.map((c, k) => c.set(plan[k][step][0], plan[k][step][1])));
    },
    // per-stem snapshot of the props restoreClip / normalizeLaunch put back (one burst of reads)
    async snapshot() {
      const P = ["start_marker", "loop_start", "loop_end", "looping", "launch_mode", "launch_quantization", "legato", "warping", ...HOME_PROPS];
      return Promise.all(members.map(async (c) => { const vs = await Promise.all(P.map((p) => c.get(p).catch(() => null))); const o = {}; P.forEach((p, k) => { o[p] = vs[k]; }); return o; }));
    },
    heal,
  };
  // THE HEAL: after a move the N positions are read in one burst and a laggard gets one relative move. A quantized fire
  // is checked just after its line (it lands at 0.000 spread; the check costs reads only), an unquantized fire at once,
  // a scrub after Live's ~200 ms apply. A newer move cancels a pending check.
  function after(p, reason, quant, scrubQuant) {
    const seq = ++g.moveSeq;
    p.then(async () => {
      let wait = 60;
      if (reason === "fire" && quant) wait = (await boundaryMs().catch(() => 0)) + 120;
      else if (reason === "scrub") wait = 240 + (scrubQuant ? (await boundaryMs().catch(() => 0)) : 0);
      await sleep(wait);
      if (seq !== g.moveSeq) return;
      await heal(reason, seq);
    }).catch(() => {});
  }
  async function heal(reason, seq = g.moveSeq, tries = 3) {
    const t0 = Date.now();
    for (let n = 0; n < tries; n++) {
      if (seq !== g.moveSeq) return g.lastHeal;
      const pos = await g.positions().catch(() => null);
      if (!pos) return null;
      const plan = planOn(pos);
      if (plan.spread != null && plan.spread <= 0.004) { g.lastHeal = { reason, at: t0, spread: plan.spread, moves: [], ms: Date.now() - t0 }; if (opts.onHeal) opts.onHeal(g.lastHeal, g); return g.lastHeal; }
      if (plan.structural) { await sleep(120); continue; }       // a scrub still applying on some stems, or a real structural gap: look again, then leave it
      if (!plan.moves.length) break;
      if (seq !== g.moveSeq) return g.lastHeal;
      await Promise.all(plan.moves.map((m) => members[m.k].movePlayingPos(m.delta).catch(() => {})));
      g.lastHeal = { reason, at: t0, spread: plan.spread, moves: plan.moves, ms: Date.now() - t0 };
      if (opts.onHeal) opts.onHeal(g.lastHeal, g);
      return g.lastHeal;
    }
    const pos = await g.positions().catch(() => null), plan = pos ? planOn(pos) : null;
    if (plan && plan.structural && seq === g.moveSeq) {
      // Still apart after three looks. Stems that share one loop config and all play are the deck's own clips out of place
      // (a move one stem missed): the whole gap goes in one relative move each. Stems looping their own regions (a loop
      // scene launched in Live) or a stem that does not play (stopped in Live) are the DJ's: left alone and reported.
      const [cfg, playing] = await Promise.all([
        Promise.all(["loop_start", "loop_end", "looping"].map((p) => Promise.all(members.map((c) => c.get(p).catch(() => null))))),
        Promise.all(members.map((c) => c.get("is_playing").catch(() => null))),
      ]);
      const agree = loopConfigAgree(cfg);
      const idle = playing.map((p, k) => (p === true ? -1 : k)).filter((k) => k >= 0 && active.includes(k));
      const moves = pos.map((v, k) => ({ k, delta: plan.ref - v })).filter((m) => active.includes(m.k) && Math.abs(m.delta) > 0.004);
      if (agree && !idle.length && moves.length && seq === g.moveSeq) {
        await Promise.all(moves.map((m) => members[m.k].movePlayingPos(m.delta).catch(() => {})));
        g.lastHeal = { reason, at: t0, spread: plan.spread, moves, structural: true, ms: Date.now() - t0 };
        if (opts.onHeal) opts.onHeal(g.lastHeal, g);
        return g.lastHeal;
      }
      g.lastHeal = { reason, at: t0, spread: plan.spread, moves: [], structural: true, idle, ownLoops: !agree, ms: Date.now() - t0 };
      if (opts.onHeal) opts.onHeal(g.lastHeal, g);
      return g.lastHeal;
    }
    g.lastHeal = { reason, at: t0, spread: plan ? plan.spread : null, moves: [], structural: !!(plan && plan.structural), ms: Date.now() - t0 };
    if (opts.onHeal) opts.onHeal(g.lastHeal, g);
    return g.lastHeal;
  }
  return g;
}

// A SlotGroup = the N clip slots of one scene row. has_clip is true only when EVERY stem has a clip there (a row with a
// gap binds nothing; onGap names the stems that are missing, [] once the row is whole); clip = a ClipGroup of the N. Creating or copying INTO a
// stem row is not a slot verb here: those refuse.
export function makeSlotGroup(slots, row, { clipOpts = {}, onGap = null } = {}) {
  const members = slots.slice(), leader = members[0];
  const refuse = () => Promise.reject(new Error("a stem deck's row is not a load target"));
  return {
    isGroup: true, members, leader, row, raw: leader.raw,
    async get(prop) {
      if (prop === "has_clip") {
        const has = await Promise.all(members.map((s) => s.get("has_clip").catch(() => false)));
        if (has[0] && onGap) onGap(row, has.map((h, k) => (h ? -1 : k)).filter((k) => k >= 0));   // [] = the row is complete (again)
        return has.every(Boolean);
      }
      if (prop === "clip") {
        const cs = await Promise.all(members.map((s) => s.get("clip").catch(() => null)));
        if (cs.some((c) => !c)) return null;
        return makeClipGroup(cs, clipOpts);
      }
      return leader.get(prop);
    },
    set(prop, v) { return burst(members.map((s) => s.set(prop, v))); },
    fire() { return burst(members.map((s) => s.fire())); },
    stop() { return burst(members.map((s) => s.stop())); },
    addListener(prop, fn) { return leader.addListener(prop, fn); },
    sendCommand(name, args) { return name === "create_audio_clip" ? refuse() : burst(members.map((s) => s.sendCommand(name, args))).then((r) => r[0]); },
    deleteClip: refuse, duplicateClipTo: refuse, createClip: refuse,
  };
}

// A TrackGroup = the N stem tracks: reads and listeners from the leader (its playing slot drives the deck), writes and
// commands to all N (Solo = the deck's headphone cue; stop_all_clips cancels a queued trigger on every stem).
// The playing and fired slot come from the PULSE stem (`pulseK`, set by each bind from its ClipGroup): every stem reports, that one
// speaks, so a deactivated leader clip cannot hold the deck stopped while the others play.
export const PULSE_PROPS = new Set(["playing_slot_index", "fired_slot_index"]);
export function makeTrackGroup(tracks) {
  const members = tracks.slice(), leader = members[0];
  const g = {
    isGroup: true, members, leader, raw: leader.raw, pulseK: 0,
    get(prop) { return (PULSE_PROPS.has(prop) ? members[g.pulseK] || leader : leader).get(prop); },
    set(prop, v) { return burst(members.map((t) => t.set(prop, v))); },
    addListener(prop, fn) {
      if (!PULSE_PROPS.has(prop)) return leader.addListener(prop, fn);
      return Promise.all(members.map((t, k) => t.addListener(prop, (v) => { if (k === g.pulseK) fn(v); })))
        .then((rs) => () => Promise.all(rs.map((r) => (typeof r === "function" ? r() : null))));
    },
    async sendCommand(name, args) { return (await burst(members.map((t) => t.sendCommand(name, args))))[0]; },
  };
  return g;
}
