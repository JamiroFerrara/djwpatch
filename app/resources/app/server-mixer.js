// server-mixer.js - optional Control Surface (mixer) module (server side), reached only via the injected `core` API.
// Live data for the strips + master: knobs (default: the first audio-effect rack's macros; any device control by right-click), volume, sends,
// master volume/cue/crossfader, stereo VU meters.
//  - Meters and value changes RIDE the ~30 Hz broadcastTick (tickPayload), never a second firehose.
//  - All Live OBSERVATION and structure resolution are LAZY (first mixer client); zero bridge cost when never opened.
//  - Writes are optimistic on the client and COALESCED here (~16 ms). The load/animation path is never touched.
//  - Mappings are re-resolving descriptors (param name, then index) keyed by TRACK INDEX in mixer.json, sparse overrides.

import { openStore } from "./store.js";   // THE ONE WRITER for mixer.json   // userPath = the relocatable data folder

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const norm = (v, min, max) => (max > min ? clamp01((v - min) / (max - min)) : 0);
const denorm = (n, min, max) => min + clamp01(n) * (max - min);
// polarity from the macro's default: mid-range = bipolar (centre notch), at an end = unipolar.
const polarityOf = (def, min, max) => { const nd = norm(def, min, max); return nd > 0.3 && nd < 0.7 ? "bi" : "uni"; };
// A deck's STRIP track: its own, or a stem deck's parent (group or bus); no parent = no strip (docs/stems.md 1).
const stripTrack = (ctx) => (!ctx ? null : ctx.stems ? ctx.mixerTrack || null : ctx.track);

// ---- re-resolving a saved mapping onto the devices that are there NOW (docs/mixer.md 3) ----
// listDevices keeps each device's LIVE index in `d` and drops the non-audio-effects, so the pool is SPARSE: a saved
// index is looked up by identity, never by position.
const deviceAt = (devs, d) => (d >= 0 ? (devs || []).find((v) => v.d === d) || null : null);
// A saved DEVICE { d, name } for a knob that wants the parameter `paramName`: the saved index while its name still
// matches, else the first device carrying that name, else the index ONLY while it still holds that parameter. A device
// renamed in place keeps its parameters; the device that took a deleted one's slot does not, and used to hand the knob
// an unrelated parameter. No saved name = a record from before names: the index alone.
export function pickDevice(devs, ref, paramName) {
  if (!ref || !devs || !devs.length) return null;
  const at = deviceAt(devs, ref.d);
  if (!ref.name) return at;
  if (at && at.name === ref.name) return at;
  const byName = devs.find((v) => v.name === ref.name);
  if (byName) return byName;
  return at && paramName && (at.params || []).some((p) => p.name === paramName) ? at : null;
}
// A strip's SOURCE DEVICE ("all knobs from this device"): its knobs come by POSITION, so there is no parameter name to
// verify - name, then the index.
export function pickSource(devs, ref) {
  if (!ref || !devs || !devs.length) return null;
  const at = deviceAt(devs, ref.d);
  if (at && ref.name && at.name === ref.name) return at;
  if (ref.name) { const byName = devs.find((v) => v.name === ref.name); if (byName) return byName; }
  return at;
}
// re-resolve a param in a pool: the saved NAME, else the saved index; null if gone.
export function pick(pool, i, name) { if (name) { const byName = pool.find((p) => p.name === name); if (byName) return byName; } return pool[i] || null; }
// sends re-resolve by their RETURN-track name (the send param's A-/B- prefix shifts on reorder), then index.
export function pickSend(pool, i, name) { if (name) { const byName = pool.find((p) => p.returnName === name); if (byName) return byName; } return pool[i] || null; }
// A slot whose override no longer resolves (its device is gone) follows AUTO, the k-th control of the source device,
// unless another slot already drives that control (two knobs on one control read as a broken mapping). The override
// stays saved, so the knob takes it back when the device returns. want[k] = { p } | other | null; stale[k] = true.
export function fillStale(want, stale, autoAt) {
  const taken = new Set(want.filter((w, k) => w && w.p && !stale[k]).map((w) => w.p));
  return want.map((w, k) => {
    if (!stale[k]) return w;
    const a = autoAt(k);
    return a && a.p && !taken.has(a.p) ? a : null;
  });
}

export function createMixer(core) {
  const { ableton, getDeckContexts, colorToHex, requestTick, liveUp } = core;
  const isDeckPlaying = core.isDeckPlaying || (() => true);   // fallback: if the core didn't supply per-deck play state, observe all decks (old behaviour)

  // ---- persisted store (sparse): cfg + per-track-index knob overrides/colours/polarity + master ----
  // validate: a JSON PRIMITIVE parses but then crashes boot (strict-mode property write); non-objects fall back to the default.
  const mixerFile = openStore({ name: "mixer.json", kind: "doc" });   // THE ONE WRITER (store.js); a non-object file loads as an empty doc
  const store = mixerFile.data;
  store.cfg = { deckKnobs: 6, masterKnobs: 8, faderCurve: "smooth", faderMax: 6, snapMaster: true, ...(store.cfg || {}) };   // deckKnobs = macros per deck (rows x cols, default 6); faderCurve/faderMax shared by UI + MIDI (Smooth default); snapMaster = snapshots include master knobs (default ON)
  store.decks = store.decks || {}; store.master = store.master || {};
  function saveStore() { mixerFile.save(); }
  // Flush a pending debounced save synchronously on graceful shutdown.
  function flushSave() { mixerFile.flush(); }

  // ---- live state ----
  const clients = new Set();          // mixer clients that want the structure/state (connected, incl. PREWARMED-but-hidden)
  const observers = new Set();        // SUBSET of clients that want live meters/values (i.e. the mixer is actually VISIBLE) -
  let strips = [];                    // resolved per-deck: { idx, name, color, knobs:[...], hasVol }
  let master = null;                  // resolved master: { knobs, hasVol, hasCue, hasXfade, returns }
  let masterTrack = null;            // Live master Track handle (for meters)
  const paramRefs = new Map();        // key ("d0.k3" | "d0.vol" | "m.vol" | "m.cue" | "m.xf" | "m.k2") -> { param, min, max, def }
  const valCache = new Map();         // key -> last normalized value (0..1)
  const dirtyVals = new Set();        // keys whose value changed since the last tick (rides the tick)
  let meters = [];                    // per-deck { l, r } (0..1), index-aligned to decks
  let masterMeter = { l: 0, r: 0 };
  let removers = [];                  // observer removers (meters + mapped-param values)
  let observing = false, resolved = false;
  // [midi seam] headless METER consumer (MIDI ring meters): meters with the mixer hidden; metersOnly = no device/param listeners, MONO, one listener per PLAYING deck.
  let meterHold = false, metersOnly = false;
  let obsGen = 0;                      // bumped on every start/stop: obs() abandons an attach whose gen went stale (else a freshly attached listener lands in a reset removers[])
  const meterState = new Map();        // deck idx -> { sig:"mono"|"stereo", removers }: meter listeners, only while that deck plays
  let masterMeterState = null;         // { removers } while the MASTER meter is attached; reconciled on the heartbeat (a one-shot attach died on a bridge hiccup)
  let masterSyncing = false;           // re-entrancy guard for syncMasterMeter (async attach vs the 200ms heartbeat)
  let masterRefetchAt = 0;             // throttle for re-fetching a null masterTrack (a failed master_track read during resolve)
  let masterMeterFails = 0, masterMeterWarned = false;   // one-shot diagnostics: log when the master meter is stuck detached, and when it recovers
  let wantStereoMeters = true;         // deck-VU mode: stereo = 2 listeners/deck, mono = 1 (mirrored). Master always stereo
  let meterSyncing = false;            // re-entrancy guard for syncDeckMeters
  let reresolveTimer = null;          // debounces re-resolve when a track's DEVICE LIST changes
  let heartbeat = null;               // while observing, a steady ~30 Hz tick request so meters flow with the transport stopped
  let resolveChain = Promise.resolve();   // structure resolves run one-at-a-time; the newest always reads the latest deckCtx
  const pendingWrites = new Map();    // key -> raw value to write (coalesced)
  const extraParams = new Map();      // key -> a param written through the same coalescing that is not a strip knob (stem levels)
  let writeTimer = null;
  const DBG = process.env.DJ_MIXER_DEBUG === "1"; let _rr = 0, _rrTrig = 0, _mtr = 0;   // DJ_MIXER_DEBUG=1 -> log meter rate + reresolve counts ~1/s

  // ---- Live reads: name/value/is_quantized come off the raw snapshot; min/max/default need a round trip (read once). default_value arrives as a string: coerce, else min ----
  async function readParamInfo(param) {
    const [min, max, def] = await Promise.all([
      param.get("min").catch(() => 0), param.get("max").catch(() => 1), param.get("default_value").catch(() => null),
    ]);
    const dn = def == null ? min : (isFinite(+def) ? +def : min);
    return { param, name: param.raw?.name || "", value: +(param.raw?.value ?? 0), min, max, def: dn, quant: !!param.raw?.is_quantized };
  }
  // EVERY top-level audio-effect device on a track with its param NAMES, one round trip per device; min/max/default only for resolved params.
  // Racks by class_name (*GroupDevice); a rack's params are its macros. Index 0 (Device On) skipped.
  async function listDevices(track) {
    const devices = await track.get("devices").catch(() => []);
    const pool = await Promise.all((devices || []).map(async (dev, d) => {
      const raw = dev.raw || {};
      if (raw.type && raw.type !== "audio_effect") return null;
      const params = await dev.get("parameters").catch(() => []);
      const rack = /GroupDevice/.test(raw.class_name || "");
      const name = String(raw.name || raw.class_display_name || raw.class_name || "").trim() || `Device ${d + 1}`;
      return { d, name, rack, params: (params || []).slice(1).map((p, i) => ({ i, name: p.raw?.name || "", param: p })) };
    }));
    return pool.filter(Boolean);
  }
  const firstRack = (devs) => (devs || []).find((v) => v.rack) || null;
  // the client-facing shape of a device list (names only, no handles)
  const devsView = (devs) => (devs || []).map((v) => ({ d: v.d, name: v.name, rack: v.rack, params: v.params.map((q) => ({ i: q.i, name: q.name })) }));
  // Live BAKES the return letter into the name ("A-REVERB"): strip THAT return's own letter prefix, keyed by index.
  function cleanReturnName(name, idx) {
    const s = String(name || "");
    const letter = idx >= 0 && idx < 26 ? String.fromCharCode(65 + idx) : null;
    const re = letter ? new RegExp("^" + letter + "\\s*(?:-\\s*|\\s+)", "i") : /^[A-Za-z]\s*(?:-\s*|\s+)/;
    return s.replace(re, "") || s;   // keep the original if stripping would leave nothing
  }

  // ---- structure resolution (lazy; re-run on remap / cfg change / rebuild while watched) ----
  // SERIALIZED on a chain: each resolve() reads getDeckContexts() when IT runs (a shared in-flight promise latched an empty mid-rescan surface forever).
  function resolve() {
    // Live DOWN -> read nothing: ableton-js's sendRaw().finally() carries no catch, so a command sent before start()
    // resolves lands as an unhandledRejection in the fault log. wire() re-resolves on connect.
    if (liveUp && !liveUp()) return resolveChain;
    resolveChain = resolveChain.catch(() => {}).then(async () => {
      snapResetAll();                                        // paramRefs are about to be rebuilt: drop transient glides/holds/morphs
      paramRefs.clear(); valCache.clear();
      const ctxs = getDeckContexts() || [];
      const deckKnobs = store.cfg.deckKnobs || 8, masterKnobs = store.cfg.masterKnobs || 8;
      // return tracks + names read ONCE here (send labels; resolveMaster reuses the handles).
      const returns = await ableton.song.get("return_tracks").catch(() => []);
      const returnNames = await Promise.all((returns || []).map((rt) => rt.get("name").catch(() => "")));
      [strips, master] = await Promise.all([                               // decks and master are independent -> resolve concurrently
        Promise.all(ctxs.map((ctx, i) => resolveDeck(ctx, i, deckKnobs, returnNames))),
        resolveMaster(masterKnobs, returns, returnNames),
      ]);
      meters = ctxs.map(() => ({ l: 0, r: 0 }));
      masterMeter = { l: 0, r: 0 };
      resolved = true;
    });
    return resolveChain;
  }
  // one knob: resolve its target (override or `auto`), register it, return the client descriptor.
  function buildKnob(key, slot, target, ov) {
    if (!target || !target.info) return { slot, mapped: false };
    const { info } = target;
    // INVERT mirrors the knob's whole value space (only the Live write/read flips). A custom DEFAULT is stored in DISPLAY space.
    const inv = !!((ov.invert || {})[slot]);
    const dispOf = (n) => (inv ? 1 - n : n);
    const defOv = (ov.defaults || {})[slot];
    const defN = (defOv != null && isFinite(+defOv)) ? clamp01(+defOv) : dispOf(norm(info.def, info.min, info.max));
    paramRefs.set(key, { param: info.param, min: info.min, max: info.max, def: info.def, inv, defN });
    const v = dispOf(norm(info.value, info.min, info.max));
    valCache.set(key, v);
    const polOv = (ov.polarity || {})[slot];
    // Auto polarity: a CUSTOM default = bipolar at that default. An explicit polarity override wins.
    const bi = polOv ? polOv === "bi" : (defOv != null || polarityOf(info.def, info.min, info.max) === "bi");
    return { slot, mapped: true, label: target.name || info.name || target.label || "", value: v, def: defN, customDef: defOv != null, inv, bi, color: (ov.colors || {})[slot] || null,
             from: target.from || null, auto: !!target.auto };   // from = WHICH control this knob resolved to (the menu marks it); auto = no per-slot override
  }
  async function resolveDeck(ctx, i, deckKnobs, returnNames) {
    const track = stripTrack(ctx);
    if (!track && ctx && ctx.stems) return resolveStemLevels(ctx, i, returnNames);
    if (!track) return { idx: i, empty: true, knobs: [], hasVol: false };
    const [name, colorRaw, devs, mixerDev] = await Promise.all([
      track.get("name").catch(() => `Deck ${i + 1}`), track.get("color").catch(() => null),
      listDevices(track), track.get("mixer_device").catch(() => null),
    ]);
    // volume / sends read CONCURRENTLY
    const [volP, sendPs] = await Promise.all([
      mixerDev ? mixerDev.get("volume").catch(() => null) : null,                          // mixer-device props are NAMESPACED -> .get(), not direct fields
      mixerDev ? mixerDev.get("sends").catch(() => []) : [],
    ]);
    const sends = await Promise.all((sendPs || []).map(readParamInfo));
    // a send's label = its RETURN track's name (never Live's A-/B- prefix); index i <-> return i.
    sends.forEach((s, k) => { s.returnName = cleanReturnName((returnNames && returnNames[k]) || s.name, k); });
    let hasVol = false;
    if (volP) { const info = await readParamInfo(volP); paramRefs.set(`d${i}.vol`, { param: info.param, min: info.min, max: info.max, def: info.def, inv: false, defN: norm(info.def, info.min, info.max) }); valCache.set(`d${i}.vol`, norm(info.value, info.min, info.max)); hasVol = true; }
    const ov = store.decks[i] || {};
    const { knobs, srcDev } = await resolveSlots(`d${i}`, deckKnobs, devs, sends, hasVol, ov);
    const stemRows = ctx.stems ? await resolveStemRows(ctx, i, returnNames) : undefined;
    return { idx: i, name, color: colorToHex(colorRaw), knobs, hasVol, ...(stemRows ? { stemRows } : {}),
      targets: { devices: devsView(devs), sends: sends.map((s, k) => ({ i: k, name: s.returnName })), hasVol,
                 src: srcDev ? { d: srcDev.d, name: srcDev.name } : null, srcUser: !!(ov.src && pickSource(devs, ov.src)) } };
  }
  // THE SLOTS of one strip (a deck or a stem track): override, else the k-th control of the SOURCE DEVICE (user pick, else first rack); min/max/default
  // in ONE parallel wave. prefix = "d<i>" / "d<i>.s<k>".
  async function resolveSlots(prefix, count, devs, sends, hasVol, ov) {
    const srcDev = (ov.src && pickSource(devs, ov.src)) || firstRack(devs);
    const autoAt = (k) => { const q = srcDev ? srcDev.params[k] : null; return q ? { p: q, from: { kind: "param", d: srcDev.d, dname: srcDev.name, i: q.i, name: q.name }, auto: true } : null; };
    let want = [];
    const stale = [];
    for (let k = 0; k < count; k++) {
      const o = (ov.knobs || {})[k];
      let w = null;
      if (o && o.kind === "none") w = null;
      else if (o && o.kind === "send") { const info = pickSend(sends, o.i, o.name); w = info ? { info, name: info.returnName, from: { kind: "send", i: sends.indexOf(info), name: info.returnName } } : null; }
      else if (o && o.kind === "volume") w = hasVol ? { info: { ...paramFromRef(`${prefix}.vol`), name: "Volume" }, label: "Volume", from: { kind: "volume" } } : null;
      else if (o && (o.kind === "param" || o.kind === "macro")) {   // "macro" = the pre-device-picker override: always the first rack's macro
        const dev = o.kind === "macro" ? firstRack(devs) : pickDevice(devs, { d: o.d, name: o.dname }, o.name);
        const q = dev ? pick(dev.params, o.i, o.name) : null;
        w = q ? { p: q, from: { kind: "param", d: dev.d, dname: dev.name, i: q.i, name: q.name } } : null;
      }
      else w = autoAt(k);   // auto: the k-th control of the source device
      stale[k] = !w && !!o && o.kind !== "none";
      want.push(w);
    }
    want = fillStale(want, stale, autoAt);
    const infos = await Promise.all(want.map((w) => (w && w.p ? readParamInfo(w.p.param) : null)));
    return { knobs: want.map((w, k) => buildKnob(`${prefix}.k${k}`, k, w ? { ...w, info: w.info || infos[k] } : null, ov)), srcDev };
  }
  // STEM ROWS (docs/stems.md 1e): per stem track its level (d<i>.s<k>.vol, as the deck controls and MIDI write it) and knobs from its OWN devices;
  // overrides in store.decks[i].stems[k]. The controls belong to the TRACK, so a new song keeps them.
  const STEM_KNOBS = 6;   // the deck grid's widest (ui/mixer.js lCols); the row shows as many as the deck has columns
  async function resolveStemRows(ctx, i, returnNames) {
    const count = STEM_KNOBS;
    return Promise.all(ctx.stems.map(async (s) => {
      const prefix = `d${i}.s${s.k}`;
      let vol = null;
      if (s.volParam) {
        const info = await readParamInfo(s.volParam).catch(() => null);
        if (info) { paramRefs.set(`${prefix}.vol`, { param: info.param, min: info.min, max: info.max, def: info.def, inv: false, defN: norm(info.def, info.min, info.max) }); valCache.set(`${prefix}.vol`, norm(info.value, info.min, info.max)); vol = `${prefix}.vol`; }
      }
      if (!count) return { k: s.k, name: s.label || s.trackName || `Stem ${s.k + 1}`, vol, knobs: [] };
      const [devs, md] = await Promise.all([listDevices(s.track), s.track.get("mixer_device").catch(() => null)]);
      const sendPs = md ? await md.get("sends").catch(() => []) : [];
      const sends = await Promise.all((sendPs || []).map(readParamInfo));
      sends.forEach((x, q) => { x.returnName = cleanReturnName((returnNames && returnNames[q]) || x.name, q); });
      const ov = ((store.decks[i] || {}).stems || {})[s.k] || {};
      const { knobs, srcDev } = await resolveSlots(prefix, count, devs, sends, !!vol, ov);
      return { k: s.k, name: s.label || s.trackName || `Stem ${s.k + 1}`, vol, knobs,
        targets: { devices: devsView(devs), sends: sends.map((x, q) => ({ i: q, name: x.returnName })), hasVol: !!vol,
                   src: srcDev ? { d: srcDev.d, name: srcDev.name } : null, srcUser: !!(ov.src && pickSource(devs, ov.src)) } };
    }));
  }
  // A stem deck with no parent: no strip of its own (stemLevels marks it); its stem rows carry the levels.
  async function resolveStemLevels(ctx, i, returnNames) {
    return { idx: i, name: ctx.name, knobs: [], hasVol: false, stemLevels: [], stemRows: await resolveStemRows(ctx, i, returnNames) };
  }

  function paramFromRef(key) { const r = paramRefs.get(key); return r ? { param: r.param, min: r.min, max: r.max, def: r.def, value: denorm(valCache.get(key) ?? 0, r.min, r.max) } : null; }

  async function resolveMaster(masterKnobs, returns, returnNames) {
    const song = ableton.song;
    const mt = await song.get("master_track").catch(() => null);   // returns (+ names) are passed in from resolve() - read once, shared with the decks' send labels
    masterTrack = mt;
    let masterDevs = [], hasVol = false, hasCue = false, hasXfade = false;
    if (mt) {
      const [devs, mixerDev] = await Promise.all([listDevices(mt), mt.get("mixer_device").catch(() => null)]);
      masterDevs = devs;
      // the three mixer params read concurrently
      await Promise.all(mixerDev ? [["volume", "m.vol"], ["cue_volume", "m.cue"], ["crossfader", "m.xf"]].map(async ([prop, key]) => {
        const par = await mixerDev.get(prop).catch(() => null); if (!par) return;       // namespaced -> .get()
        const info = await readParamInfo(par);
        paramRefs.set(key, { param: info.param, min: info.min, max: info.max, def: info.def, inv: false, defN: norm(info.def, info.min, info.max) });
        valCache.set(key, norm(info.value, info.min, info.max));
        if (key === "m.vol") hasVol = true; else if (key === "m.cue") hasCue = true; else hasXfade = true;
      }) : []);
    }
    // every return track's devices = remap targets + the auto fallback when the master has no rack
    const returnPools = await Promise.all((returns || []).map(async (rt, ri) => ({ r: ri, name: cleanReturnName((returnNames && returnNames[ri]) || "", ri), devs: await listDevices(rt) })));
    const ov = store.master || {};
    // pools by "r": -1 = master, ri = return ri. A return's default device: its first rack, else its first device.
    const poolOf = (r) => (r < 0 ? masterDevs : ((returnPools[r] || {}).devs || []));
    const poolLabel = (r) => (r < 0 ? "" : ((returnPools[r] || {}).name || `Return ${r + 1}`));
    const returnDefault = (rp) => firstRack(rp.devs) || rp.devs[0] || null;
    // Master bar SOURCE DEVICE: the user's pick, else the master's first rack, else the first return with a device.
    let srcR = -1, srcDev = null;
    if (ov.src && pickSource(poolOf(ov.src.r | 0), ov.src)) { srcR = ov.src.r | 0; srcDev = pickSource(poolOf(srcR), ov.src); }
    else if (firstRack(masterDevs)) srcDev = firstRack(masterDevs);
    else { const rp = returnPools.find((x) => x.devs.length); if (rp) { srcR = rp.r; srcDev = returnDefault(rp); } }
    const autoAt = (k) => { const q = srcDev ? srcDev.params[k] : null; return q ? { p: q, label: poolLabel(srcR), from: { kind: "param", r: srcR, d: srcDev.d, dname: srcDev.name, i: q.i, name: q.name }, auto: true } : null; };
    let want = [];
    const stale = [];
    for (let k = 0; k < masterKnobs; k++) {
      const o = (ov.knobs || {})[k];
      let w = null;
      if (o && o.kind === "none") w = null;
      else if (o && o.kind === "mparam") {
        const r = o.r == null ? -1 : o.r | 0, dev = pickDevice(poolOf(r), { d: o.d, name: o.dname }, o.name);
        const q = dev ? pick(dev.params, o.i, o.name) : null;
        w = q ? { p: q, label: poolLabel(r), from: { kind: "param", r, d: dev.d, dname: dev.name, i: q.i, name: q.name } } : null;
      }
      else if (o && o.kind === "masterMacro") { const dev = firstRack(masterDevs), q = dev ? pick(dev.params, o.i, o.name) : null; w = q ? { p: q, from: { kind: "param", r: -1, d: dev.d, dname: dev.name, i: q.i, name: q.name } } : null; }   // legacy: the master's first rack
      else if (o && o.kind === "returnMacro") { const rp = returnPools[o.r | 0], dev = rp ? returnDefault(rp) : null, q = dev ? pick(dev.params, o.i, o.name) : null; w = q ? { p: q, label: rp.name, from: { kind: "param", r: rp.r, d: dev.d, dname: dev.name, i: q.i, name: q.name } } : null; }   // legacy: return r's default device
      else w = autoAt(k);   // AUTO: the k-th control of the source device
      stale[k] = !w && !!o && o.kind !== "none";
      want.push(w);
    }
    want = fillStale(want, stale, autoAt);
    const infos = await Promise.all(want.map((w) => (w && w.p ? readParamInfo(w.p.param) : null)));
    const knobs = want.map((w, k) => buildKnob(`m.k${k}`, k, w ? { ...w, info: infos[k] } : null, ov));
    return {
      knobs, hasVol, hasCue, hasXfade,
      targets: {
        master: { devices: devsView(masterDevs) },
        returns: returnPools.map((rp) => ({ r: rp.r, name: rp.name, devices: devsView(rp.devs) })),
        src: srcDev ? { r: srcR, d: srcDev.d, name: srcDev.name } : null, srcUser: !!(ov.src && pickSource(poolOf(ov.src.r | 0), ov.src)),
        hasVol, hasCue, hasXfade,
      },
    };
  }

  // ---- observers (lazy; ride the tick) ----
  // Attach one listener with RETRIES on a transient bridge failure (one dropped meter listener left a VU empty until re-resolve).
  async function obs(p, prop, fn, tries = 4) {
    const gen = obsGen;                                       // this attach belongs to the CURRENT observer generation
    for (let t = 0; t < tries; t++) {
      if (!observing || gen !== obsGen) return;               // torn down / superseded before we even asked
      let rem;
      try { rem = await p.addListener(prop, fn); }
      catch { await new Promise((r) => setTimeout(r, 120)); continue; }
      if (!observing || gen !== obsGen) { try { await rem(); } catch {} return; }   // a stop/reresolve landed during the round trip: remove what we just attached
      removers.push(rem); return;
    }
  }
  // like obs() but RETURNS the remover (the per-deck meter listeners are tracked in meterState, not the shared removers[]).
  async function obsRet(p, prop, fn, tries = 4) {
    for (let t = 0; t < tries; t++) {
      if (!observing) return null;
      try { return await p.addListener(prop, fn); }
      catch { await new Promise((r) => setTimeout(r, 120)); }
    }
    return null;
  }
  // Desired meter listeners per deck: none if stopped; 1 ("mono": output_meter_left, mirrored; output_meter_level hangs in ableton-js) or 2 ("stereo").
  // metersOnly (only controller rings watch) -> mono.
  const deckMeterSig = (i) => (isDeckPlaying(i) ? (wantStereoMeters && !metersOnly ? "stereo" : "mono") : null);
  // Reconcile per-deck meter listeners against play state + mode; touches the bridge only for decks whose config changed. Driven by the heartbeat.
  async function syncDeckMeters() {
    if (!observing || meterSyncing || (liveUp && !liveUp())) return;   // Live down = no bridge command (see resolve())
    const ctxs = getDeckContexts() || [];
    const want = new Map();
    ctxs.forEach((ctx, i) => { if (stripTrack(ctx)) { const sig = deckMeterSig(i); if (sig) want.set(i, sig); } });
    const changed = [];
    for (const [i, sig] of want) { const cur = meterState.get(i); if (!cur || cur.sig !== sig) changed.push(i); }
    for (const i of meterState.keys()) if (!want.has(i)) changed.push(i);   // decks that stopped (or mode/teardown) -> drop
    if (!changed.length) return;
    meterSyncing = true;
    try {
      for (const i of changed) {
        const cur = meterState.get(i);
        if (cur) { meterState.delete(i); if (meters[i]) { meters[i].l = 0; meters[i].r = 0; } await Promise.all(cur.removers.map((r) => Promise.resolve().then(r).catch(() => null))); }
        const sig = want.get(i); if (!sig || !observing) continue;
        const tr = stripTrack(ctxs[i]); if (!tr) continue;
        const rs = [];
        if (sig === "stereo") {
          const rl = await obsRet(tr, "output_meter_left", (v) => { if (DBG) _mtr++; if (meters[i]) meters[i].l = v; });
          const rr = await obsRet(tr, "output_meter_right", (v) => { if (DBG) _mtr++; if (meters[i]) meters[i].r = v; });
          if (rl) rs.push(rl); if (rr) rs.push(rr);
        } else {   // mono: one listener mirrored into both channels
          const rl = await obsRet(tr, "output_meter_left", (v) => { if (DBG) _mtr++; if (meters[i]) { meters[i].l = v; meters[i].r = v; } });
          if (rl) rs.push(rl);
        }
        if (observing) meterState.set(i, { sig, removers: rs }); else await Promise.all(rs.map((r) => Promise.resolve().then(r).catch(() => null)));   // stopped observing mid-add -> undo
      }
    } finally { meterSyncing = false; }
  }
  // Reconcile the MASTER meter on the heartbeat (no-op while attached): retries a failed attach; a null masterTrack is re-fetched (throttled) and
  // heals via scheduleReresolve.
  async function syncMasterMeter() {
    if (!observing || masterSyncing || masterMeterState || (liveUp && !liveUp())) return;   // Live down = no bridge command (see resolve())
    masterSyncing = true;
    try {
      if (!masterTrack) {
        const now = Date.now();
        if (now - masterRefetchAt < 2000) return;            // throttle the bridge probe while Live stays unreachable
        masterRefetchAt = now;
        const mt = await ableton.song.get("master_track").catch(() => null);
        if (mt && observing) scheduleReresolve("m.recovered");
        else noteMasterMeterFail();
        return;
      }
      const gen = obsGen;                                    // a stop/reresolve during the attach round-trips supersedes us
      const rl = await obsRet(masterTrack, "output_meter_left", (v) => { if (DBG) _mtr++; masterMeter.l = v; }, 1);
      const rr = await obsRet(masterTrack, "output_meter_right", (v) => { if (DBG) _mtr++; masterMeter.r = v; }, 1);
      if (!observing || gen !== obsGen || !(rl && rr)) {     // superseded, or a channel failed -> undo and let the next pass retry BOTH
        await Promise.all([rl, rr].filter(Boolean).map((r) => Promise.resolve().then(r).catch(() => null)));
        if (observing && gen === obsGen) noteMasterMeterFail();
        return;
      }
      masterMeterState = { removers: [rl, rr] };
      if (masterMeterWarned) console.error(`[mixer] master VU listeners recovered after ${masterMeterFails} failed attempts`);
      masterMeterFails = 0; masterMeterWarned = false;
    } finally { masterSyncing = false; }
  }
  function noteMasterMeterFail() {
    if (++masterMeterFails === 10 && !masterMeterWarned) { masterMeterWarned = true; console.error("[mixer] master VU listeners not attached (bridge busy or master track unavailable) - retrying in the background"); }
  }
  let startPromise = null;             // in-flight addListener batch (so stopObservers can wait it out before capturing removers)
  // A track's DEVICE LIST changed -> debounced re-resolve while watched (listeners fire on change only, never on subscribe).
  function scheduleReresolve(reason) {
    if (DBG) console.error("[mx] trig#" + (++_rrTrig), reason || "", "pending=" + !!reresolveTimer);
    if (reresolveTimer || !observing) return;
    reresolveTimer = setTimeout(() => { reresolveTimer = null; if (observing) reresolve().catch(() => {}); }, 350);
  }
  function startObservers(opts) {
    if (observing) return; observing = true; ++obsGen;   // new generation: this batch's obs() calls tag themselves with it
    metersOnly = !!(opts && opts.metersOnly);   // headless ring meters: meters ONLY, none of the listeners below
    const adds = [], ctxs = metersOnly ? [] : (getDeckContexts() || []);
    ctxs.forEach((ctx, i) => { const tr = stripTrack(ctx); if (!tr) return;
      // deck METERS are attached per-deck by syncDeckMeters (PLAYING decks only, 1 mono / 2 stereo per the client) - NOT here
      adds.push(obs(tr, "devices", () => scheduleReresolve("d" + i + ".devices")));   // rack added/removed/swapped on this deck -> rebuild its knobs
    });
    ctxs.forEach((ctx, i) => { if (ctx && ctx.stems) for (const st of ctx.stems) adds.push(obs(st.track, "devices", () => scheduleReresolve("d" + i + ".s" + st.k + ".devices"))); });   // a stem track's rack changed -> its stem knobs
    if (masterTrack && !metersOnly) {
      // master METERS are attached by syncMasterMeter (reconciled on the heartbeat, self-healing) - NOT here
      adds.push(obs(masterTrack, "devices", () => scheduleReresolve("m.devices")));   // master rack changed -> rebuild master knobs
    }
    // A mapped param changing in Live schedules a coalesced tick (so knobs update with the transport stopped). Meters never drive ticks.
    for (const [key, ref] of (metersOnly ? [] : paramRefs)) {
      adds.push(obs(ref.param, "value", (v) => { const n = norm(v, ref.min, ref.max); valCache.set(key, ref.inv ? 1 - n : n); dirtyVals.add(key); if (requestTick) requestTick(); }));
      // a KNOB's macro/send renamed in Live -> relabel via the debounced re-resolve (faders have no name listener).
      if (/\.k\d+$/.test(key)) adds.push(obs(ref.param, "name", () => scheduleReresolve(key + ".name")));
    }
    startPromise = Promise.all(adds).finally(() => { startPromise = null; });
    startHeartbeat();
    syncDeckMeters().catch(() => {});   // attach meters for whatever is playing right now (playing-decks-only)
    syncMasterMeter().catch(() => {});  // attach the master meter now; the heartbeat keeps retrying if this attempt fails
  }
  // Heartbeat while meters are observed: one coalesced tick per TICK_MS, no Live reads (else meters freeze with the transport idle).
  function startHeartbeat() {
    if (heartbeat || !requestTick) return;
    let _hb = 0;
    heartbeat = setInterval(() => {
      if (observing && observers.size && (!liveUp || liveUp())) requestTick();
      if (++_hb % 6 === 0 && observing && (!liveUp || liveUp())) { syncDeckMeters().catch(() => {}); syncMasterMeter().catch(() => {}); }   // ~200ms: follow play-state so meters stream for PLAYING decks only; heal a detached master meter
      if (DBG && _hb % 30 === 0) { console.error("[mx] meters/s≈" + _mtr + " obsDecks=" + meterState.size + " stereo=" + wantStereoMeters + " reresolves=" + _rr); _mtr = 0; }
    }, 33);   // ~30Hz: meters ride the shared app tick; the heartbeat just keeps them flowing when no deck is playing to drive it
  }
  function stopHeartbeat() { if (heartbeat) { clearInterval(heartbeat); heartbeat = null; } }
  async function stopObservers() {
    observing = false; ++obsGen; dirtyVals.clear(); stopHeartbeat();   // bump so an in-flight startObservers batch abandons its attach
    if (reresolveTimer) { clearTimeout(reresolveTimer); reresolveTimer = null; }   // no stray auto-reresolve after the mixer is hidden/torn down
    if (startPromise) await startPromise;   // let in-flight addListener round trips land their removers, so none leak
    const ms = [...meterState.values()]; meterState.clear();   // the per-deck meter listeners too
    const mm = masterMeterState ? masterMeterState.removers : []; masterMeterState = null; masterMeter.l = 0; masterMeter.r = 0;   // and the reconciled master meter listeners
    const rs = removers.concat(ms.flatMap((m) => m.removers), mm); removers = [];
    // r() returns a round trip that REJECTS on timeout: catch the promise, not just a sync throw (else stopObservers rejects unhandled).
    await Promise.all(rs.map((r) => Promise.resolve().then(r).catch(() => null)));
  }

  // ONE place decides the observer set: a client upgrades metersOnly to full; the last client leaving with ring meters on downgrades to metersOnly.
  async function reobserve() {
    const want = observers.size ? false : (meterHold ? true : null);   // false = full, true = metersOnly, null = none
    if (want === null) { if (observing) await stopObservers(); return; }
    if (observing && metersOnly === want) return;
    if (observing) await stopObservers();
    startObservers({ metersOnly: want });
  }
  // [midi seam] the MIDI ring meters ask for meters without a screen. Idempotent; safe before Live resolves.
  async function holdMeters(on) {
    meterHold = !!on;
    if (meterHold && !resolved) await ensureResolved().catch(() => {});   // masterTrack comes from resolve()
    await reobserve();
  }
  const getMeters = () => ({ decks: meters, master: masterMeter });

  // ---- the tick payload (server.js spreads this into the existing ~30Hz tick) ----
  function tickPayload() {
    if (!observers.size || !observing) return {};
    const out = { mxMeters: meters, mxMaster: masterMeter };   // meters ride the shared ~30Hz app tick (coalesced, one stream - never a second firehose)
    if (dirtyVals.size) { const vals = {}; for (const k of dirtyVals) vals[k] = valCache.get(k); dirtyVals.clear(); out.mxVals = vals; }
    return out;
  }

  // ---- coalesced writes (a drag can't flood the bridge) ----
  // A WRITE LIVE REFUSED MUST NOT LEAVE THE CONTROL SHOWING IT (docs/mixer.md 4b): the error used to be swallowed, so a
  // knob or fader sat at a value Live never took, and no listener could correct it (nothing changed in Live, so nothing
  // fires). The key is remembered, and once the write BURST HAS SETTLED - the only "let go" this side can see, and the
  // same one for a MIDI turn, a snapshot glide and MORPH - Live's own value is re-read and pushed as a HEAL. A client
  // applies a heal at once, or holds it until its drag ends: nothing springs back under the DJ's finger.
  const badWrites = new Set();          // keys whose LAST write to Live did not land
  const FAIL_KEYS = new Set((process.env.DJ_MIXER_FAIL || "").split(",").map((s) => s.trim()).filter(Boolean));   // dev only: keys whose write is dropped as refused (how the heal is driven against a real Live)
  let healTimer = null;
  const WRITE_HEAL_MS = 250;            // quiet after the last write: a drag, a MIDI turn and a glide all write every ~16 ms
  const dispOf = (ref, raw) => { const n = clamp01(norm(raw, ref.min, ref.max)); return ref.inv ? 1 - n : n; };
  function flushWrites() {
    writeTimer = null;
    const batch = [...pendingWrites]; pendingWrites.clear();
    for (const [key, raw] of batch) {
      const ref = paramRefs.get(key), p = ref ? ref.param : extraParams.get(key);
      if (!p) continue;
      if (FAIL_KEYS.has(key)) { badWrites.add(key); armHeal(); continue; }
      Promise.resolve(p.set("value", raw)).then(() => { badWrites.delete(key); }, (e) => {
        badWrites.add(key); armHeal();
        console.warn(`[mixer] ${key}: Live refused the write (${(e && e.message) || e})`);
      });
    }
  }
  function armHeal() { clearTimeout(healTimer); healTimer = setTimeout(() => { healTimer = null; healWrites().catch((e) => console.error("mixer heal:", e && e.message)); }, WRITE_HEAL_MS); }
  async function healWrites() {
    if (!badWrites.size) return;
    if (writeTimer || pendingWrites.size) return armHeal();               // the burst is still running: the gesture has not ended
    if (liveUp && !liveUp()) { badWrites.clear(); return; }               // Live down: wire() re-resolves and rebroadcasts the truth
    const keys = [...badWrites]; badWrites.clear();
    for (const key of keys) {
      const ref = paramRefs.get(key), p = ref ? ref.param : extraParams.get(key);
      if (!p) continue;
      let raw; try { raw = await p.get("value"); } catch { continue; }    // unreadable too: leave it, the next write or re-resolve settles it
      if (!isFinite(raw)) continue;
      const v = ref ? dispOf(ref, raw) : raw;
      if (Math.abs((valCache.get(key) ?? v) - v) < 1e-4) continue;        // it took after all (a later write, or Live moved it back itself)
      valCache.set(key, v);
      const msg = JSON.stringify({ t: "mixer.heal", key, value: v });
      for (const ws of clients) { try { ws.send(msg); } catch {} }
      if (core.onWriteHealed) { try { core.onWriteHealed(key, raw); } catch {} }   // a stem level's own fader lives on the deck, not in the mixer
      console.warn(`[mixer] ${key}: showing Live's value ${v.toFixed(3)} instead`);
      if (requestTick) requestTick();
    }
  }
  function queueWrite(key, raw) { pendingWrites.set(key, raw); if (!writeTimer) writeTimer = setTimeout(flushWrites, 16); }
  function queueParamWrite(key, param, raw) { if (!param || !isFinite(raw)) return; extraParams.set(key, param); queueWrite(key, raw); }   // a stem level: raw = Live's own parameter value
  function writeControl(m) { const ref = paramRefs.get(m.key); if (!ref || !isFinite(m.value)) return; snapUserTouched(m.key); const v = clamp01(m.value); valCache.set(m.key, v); queueWrite(m.key, denorm(ref.inv ? 1 - v : v, ref.min, ref.max)); }   // valCache holds the DISPLAY value; only the Live write flips for an inverted knob
  function resetControl(m) { const ref = paramRefs.get(m.key); if (!ref) return; snapUserTouched(m.key); const d = ref.defN != null ? ref.defN : norm(ref.def, ref.min, ref.max); valCache.set(m.key, d); queueWrite(m.key, denorm(ref.inv ? 1 - d : d, ref.min, ref.max)); }   // defN = display-space default (custom override or Live's)

  // ---- SNAPSHOTS (per-deck knob presets; pad row + MORPH knob) ----
  // A snapshot = DISPLAY-space values of every resolved deck knob by slot (store.decks[i].snaps); with cfg.snapMaster also master-bar knobs (m.k*).
  // Never volume/cue/crossfader. Per snapshot: hold (release restores), quant (fires on the launch boundary), glide (N beats).
  // MORPH (store.decks[i].morphSlot): leaving 0 captures a base, the throw interpolates to the snapshot, 0 restores it.
  // All writes via snapWrite (the 16 ms coalesced batch); server-side so MIDI fires headless and timing never depends on a throttled tab.
  const SNAP_SLOTS = 8;
  const snapGlides = new Map();       // deck idx -> { keys: Map(key -> {from,to}), t0, dur, slot, timer }
  const snapHolds = new Map();        // deck idx -> { base: {key: v}, slot } (pre-press display values by FULL key)
  const snapArmed = new Map();        // "i.slot" -> { timer, kind: "apply"|"restore" }  (quantized fire pending)
  const morphState = new Map();       // deck idx -> { base: {key: v} }  (engaged morph; full keys, like snapHolds)
  const snapOf = (i, slot) => { const d = store.decks[i]; return (d && d.snaps && d.snaps[slot]) || null; };
  function snapBucket(i) { const b = store.decks[i] = store.decks[i] || {}; b.snaps = b.snaps || {}; return b; }
  // like queueWrite but WITHOUT the user-touch hook (engine writes) and WITH dirtyVals (clients see knobs move)
  function snapWrite(key, v) { const ref = paramRefs.get(key); if (!ref) return; v = clamp01(v); valCache.set(key, v); dirtyVals.add(key); queueWrite(key, denorm(ref.inv ? 1 - v : v, ref.min, ref.max)); }
  function snapKeyVals(i) {           // current display values of every resolved knob on deck i (visible AND hidden slots)
    const out = {};
    for (let k = 0; k < (store.cfg.deckKnobs || 8); k++) { const key = `d${i}.k${k}`; if (paramRefs.has(key)) out[k] = valCache.get(key) ?? 0; }
    return out;
  }
  function snapLabels(i) { const out = {}; for (const kn of ((strips[i] && strips[i].knobs) || [])) if (kn.mapped) out[kn.slot] = kn.label || ""; return out; }
  // STEM KNOBS ride the deck's snapshot ("k.slot"); stem LEVELS never do (a snapshot is knobs only).
  function stemKeyVals(i) { const out = {}; for (const r of ((strips[i] && strips[i].stemRows) || [])) for (const kn of r.knobs || []) { const key = `d${i}.s${r.k}.k${kn.slot}`; if (kn.mapped && paramRefs.has(key)) out[`${r.k}.${kn.slot}`] = valCache.get(key) ?? 0; } return out; }
  function stemLabels(i) { const out = {}; for (const r of ((strips[i] && strips[i].stemRows) || [])) for (const kn of r.knobs || []) if (kn.mapped) out[`${r.k}.${kn.slot}`] = kn.label || ""; return out; }
  // master-bar siblings of the two above (assignable m.k* knobs only - never volume/cue/crossfader)
  const snapMasterOn = () => store.cfg.snapMaster !== false;
  function masterKeyVals() {
    const out = {};
    for (let k = 0; k < (store.cfg.masterKnobs || 8); k++) { const key = `m.k${k}`; if (paramRefs.has(key)) out[k] = valCache.get(key) ?? 0; }
    return out;
  }
  function masterLabels() { const out = {}; for (const kn of ((master && master.knobs) || [])) if (kn.mapped) out[kn.slot] = kn.label || ""; return out; }
  // Snapshot values apply BY SLOT, skipping a slot whose LABEL changed (rack swapped) or is unmapped. mvals only with snapMaster.
  function snapTargets(i, s) {
    const labels = snapLabels(i), out = {};
    for (const k in (s.vals || {})) {
      const key = `d${i}.k${k}`; if (!paramRefs.has(key)) continue;
      if (s.labels && s.labels[k] != null && labels[k] != null && s.labels[k] !== labels[k]) continue;
      const v = +s.vals[k]; if (isFinite(v)) out[key] = clamp01(v);
    }
    if (s.svals) {
      const sl = stemLabels(i);
      for (const ks in s.svals) {
        const [k, j] = ks.split("."), key = `d${i}.s${k}.k${j}`; if (!paramRefs.has(key)) continue;
        if (s.slabels && s.slabels[ks] != null && sl[ks] != null && s.slabels[ks] !== sl[ks]) continue;
        const v = +s.svals[ks]; if (isFinite(v)) out[key] = clamp01(v);
      }
    }
    if (snapMasterOn() && s.mvals) {
      const ml = masterLabels();
      for (const k in s.mvals) {
        const key = `m.k${k}`; if (!paramRefs.has(key)) continue;
        if (s.mlabels && s.mlabels[k] != null && ml[k] != null && s.mlabels[k] !== ml[k]) continue;
        const v = +s.mvals[k]; if (isFinite(v)) out[key] = clamp01(v);
      }
    }
    return out;
  }
  function broadcastSnap(i, slot, st) { const msg = JSON.stringify({ t: "mixer.snapstate", idx: i, slot, ...st }); for (const ws of clients) { try { ws.send(msg); } catch {} } }
  const heldHere = (i, slot) => { const h = snapHolds.get(i); return !!(h && h.slot === slot); };
  // A UI/MIDI write to a knob mid-glide/morph takes it back from the engine at once; a master knob is freed from every engaged glide/morph.
  function snapUserTouched(key) {
    const dm = /^d(\d+)\.(?:s\d+\.)?k\d+$/.exec(key);   // a deck knob or one of its stem knobs
    if (dm) {
      const i = +dm[1], g = snapGlides.get(i);
      if (g) { g.keys.delete(key); if (!g.keys.size) cancelGlide(i); }
      const mo = morphState.get(i); if (mo) delete mo.base[key];
    } else if (/^m\.k\d+$/.test(key)) {
      for (const [i, g] of [...snapGlides]) { g.keys.delete(key); if (!g.keys.size) cancelGlide(i); }
      for (const mo of morphState.values()) delete mo.base[key];
    }
  }
  function cancelGlide(i) { const g = snapGlides.get(i); if (!g) return; clearInterval(g.timer); snapGlides.delete(i); broadcastSnap(i, g.slot, { held: heldHere(i, g.slot) }); }
  // dir "in" (fill grows) or "out" (hold-glide restore reverses). A HELD pad stays full on completion; trigger/restore completion clears.
  function startGlide(i, slot, targets, ms, dir) {
    const old = snapGlides.get(i);
    if (old) { clearInterval(old.timer); snapGlides.delete(i);
      if (old.slot !== slot) broadcastSnap(i, old.slot, { held: heldHere(i, old.slot) }); }   // a DIFFERENT pad takes over: clear the old pad's fill
    const keys = new Map();
    for (const key in targets) { const from = valCache.get(key) ?? 0; if (Math.abs(from - targets[key]) > 1e-4) keys.set(key, { from, to: targets[key] }); }
    if (!keys.size) { broadcastSnap(i, slot, { held: heldHere(i, slot), filled: heldHere(i, slot) }); return; }
    const g = { keys, t0: Date.now(), dur: Math.max(60, ms), slot, timer: null };
    g.timer = setInterval(() => {                            // ~30Hz ramp; each step rides the coalesced write batch
      const p = Math.min(1, (Date.now() - g.t0) / g.dur);
      for (const [key, kv] of g.keys) snapWrite(key, kv.from + (kv.to - kv.from) * p);
      if (requestTick) requestTick();
      if (p >= 1) { clearInterval(g.timer); snapGlides.delete(i); broadcastSnap(i, slot, { held: heldHere(i, slot), filled: heldHere(i, slot) }); }
    }, 30);
    snapGlides.set(i, g);
    broadcastSnap(i, slot, { glide: g.dur, glideDir: dir || "in", held: heldHere(i, slot) });
  }
  function disarm(i, slot) { const id = i + "." + slot; const a = snapArmed.get(id); if (!a) return; clearTimeout(a.timer); snapArmed.delete(id); }
  // quant gate: now, or the launch boundary (core.snapQuantWaitMs; stopped / None = instant).
  async function scheduleSnap(i, slot, s, kind, fn) {
    let wait = 0;
    if (s.quant && core.snapQuantWaitMs) { try { wait = await core.snapQuantWaitMs(); } catch { wait = 0; } }
    if (wait > 40) {
      disarm(i, slot);
      const timer = setTimeout(() => { snapArmed.delete(i + "." + slot); fn(); }, wait);
      snapArmed.set(i + "." + slot, { timer, kind });
      broadcastSnap(i, slot, { armed: kind, armMs: Math.round(wait), held: heldHere(i, slot) });
    } else fn();
  }
  function applySnap(i, slot, s) {
    endMorph(i, false);                                      // firing a pad disengages the morph; values land where the snapshot puts them
    const targets = snapTargets(i, s);
    const tempo = core.getTempo ? core.getTempo() : 120;
    const ms = s.glide > 0 ? s.glide * 60000 / Math.max(20, tempo) : 0;
    if (ms > 60) startGlide(i, slot, targets, ms, "in");
    else {
      cancelGlide(i);
      for (const key in targets) snapWrite(key, targets[key]);
      if (requestTick) requestTick();
      broadcastSnap(i, slot, { held: heldHere(i, slot) });   // settle the pad's look (clears any armed/glide); no fired flash - snapshots click like cues now
    }
  }
  function restoreHold(i, slot, s) {
    const h = snapHolds.get(i); if (!h) return;
    snapHolds.delete(i);
    const targets = {};
    for (const key in h.base) { if (paramRefs.has(key)) targets[key] = clamp01(+h.base[key]); }
    const tempo = core.getTempo ? core.getTempo() : 120;
    // the RESTORE glides only with holdGlide; default hold = instant snap back on release.
    const ms = s && s.holdGlide && s.glide > 0 ? s.glide * 60000 / Math.max(20, tempo) : 0;
    if (ms > 60) startGlide(i, slot, targets, ms, "out");
    else { cancelGlide(i); for (const key in targets) snapWrite(key, targets[key]); if (requestTick) requestTick(); broadcastSnap(i, slot, {}); }
  }
  async function snapPress(i, slot) {
    const s = snapOf(i, slot); if (!s) return;
    const id = i + "." + slot;
    if (snapArmed.has(id)) {                                 // pressing an armed pad CANCELS the pending fire
      const wasApply = snapArmed.get(id).kind === "apply";
      disarm(i, slot);
      if (wasApply && heldHere(i, slot)) snapHolds.delete(i);   // hold that never fired -> nothing to restore
      broadcastSnap(i, slot, { held: heldHere(i, slot) });      // cancelling a pending RESTORE leaves the hold active -> pad stays held
      return;
    }
    if (s.hold) {
      let h = snapHolds.get(i);
      if (!h) { h = { base: {}, slot }; snapHolds.set(i, h); }
      // capture the pre-press value of exactly the keys this snapshot writes; an overlapping hold keeps the ORIGINAL base.
      const targets = snapTargets(i, s);
      for (const key in targets) { if (h.base[key] == null) { const cur = valCache.get(key); if (cur != null) h.base[key] = cur; } }
      h.slot = slot;
      broadcastSnap(i, slot, { held: true });
    }
    await scheduleSnap(i, slot, s, "apply", () => applySnap(i, slot, s));
  }
  async function snapRelease(i, slot) {
    const s = snapOf(i, slot); if (!s || !s.hold) return;
    const a = snapArmed.get(i + "." + slot);
    if (a && a.kind === "apply") { disarm(i, slot); snapHolds.delete(i); broadcastSnap(i, slot, {}); return; }   // released before the quantized apply landed -> nothing happened
    if (!heldHere(i, slot)) return;
    await scheduleSnap(i, slot, s, "restore", () => restoreHold(i, slot, s));
  }
  // one-edge trigger (MIDI momentary / keyboard): a hold-snapshot TOGGLES (press applies, next press restores).
  function snapTap(i, slot) {
    const s = snapOf(i, slot); if (!s) return;
    const a = snapArmed.get(i + "." + slot);
    if (s.hold && (heldHere(i, slot) || (a && a.kind === "apply"))) snapRelease(i, slot);
    else snapPress(i, slot);
  }
  // release a deck's hold WITHOUT quant/glide (delete / assign changes / teardown) so no filter is ever left stuck.
  function endHoldNow(i) {
    const h = snapHolds.get(i); if (!h) return;
    snapHolds.delete(i);
    for (const key in h.base) { if (paramRefs.has(key)) snapWrite(key, clamp01(+h.base[key])); }
    if (requestTick) requestTick();
    broadcastSnap(i, h.slot, {});
  }
  // ---- MORPH: manual base->snapshot interpolation on one knob ----
  function endMorph(i, restore) {
    const mo = morphState.get(i); if (!mo) return;
    morphState.delete(i);
    if (restore) { for (const key in mo.base) snapWrite(key, clamp01(+mo.base[key])); }
    valCache.set(`d${i}.morph`, 0); dirtyVals.add(`d${i}.morph`);
    // engine-driven reset must reach the RAIL knob even with the mixer hidden: push to every client.
    const msg = JSON.stringify({ t: "mixer.snapmorph", idx: i, value: 0 });
    for (const ws of clients) { try { ws.send(msg); } catch {} }
    if (requestTick) requestTick();
  }
  function snapMorph(i, v) {
    v = clamp01(isFinite(+v) ? +v : 0);
    const d = store.decks[i] || {}, slot = d.morphSlot;
    const s = slot != null ? snapOf(i, slot) : null; if (!s) return;
    let mo = morphState.get(i);
    if (!mo) {
      if (v <= 0.004) { valCache.set(`d${i}.morph`, 0); return; }   // parked at 0 -> nothing to do
      cancelGlide(i);                                        // engaging the morph takes over from any running glide
      mo = { base: {} };                                     // leaving 0 captures the CURRENT state of the snapshot's keys as the base
      const t0 = snapTargets(i, s);
      for (const key in t0) { const cur = valCache.get(key); if (cur != null) mo.base[key] = cur; }
      morphState.set(i, mo);
    }
    valCache.set(`d${i}.morph`, v); dirtyVals.add(`d${i}.morph`);
    const targets = snapTargets(i, s);
    for (const key in targets) { const b = mo.base[key]; if (b == null) continue; snapWrite(key, (+b) + (targets[key] - (+b)) * v); }
    if (requestTick) requestTick();
    if (v <= 0.004) endMorph(i, true);                       // back at 0 -> restore the base EXACTLY, disengage
  }
  // ---- CRUD (persist in mixer.json; broadcastState pushes the new snaps view to every window) ----
  function snapCapture(i, slot, keepMeta) {
    const vals = snapKeyVals(i), sv = stemKeyVals(i); if (!Object.keys(vals).length && !Object.keys(sv).length) return;   // no mapped knobs on this deck -> nothing to capture
    const old = keepMeta ? snapOf(i, slot) : null;
    const mv = snapMasterOn() ? masterKeyVals() : {};        // master bar rides along only while the setting is on
    snapBucket(i).snaps[slot] = { vals, labels: snapLabels(i), ...(Object.keys(sv).length ? { svals: sv, slabels: stemLabels(i) } : {}),
      ...(Object.keys(mv).length ? { mvals: mv, mlabels: masterLabels() } : {}),
      name: old ? old.name : "", color: old ? old.color : null,   // fresh capture rests at the clean default "Neutral blue" (no random colour)
      hold: old ? !!old.hold : false, holdGlide: old ? !!old.holdGlide : false, quant: old ? !!old.quant : false, glide: old ? (old.glide || 0) : 0 };
    saveStore(); broadcastState();
  }
  function snapDelete(i, slot) {
    const b = store.decks[i]; if (!b || !b.snaps || !b.snaps[slot]) return;
    disarm(i, slot);
    if (heldHere(i, slot)) endHoldNow(i);
    if (b.morphSlot === slot) { endMorph(i, true); delete b.morphSlot; }
    delete b.snaps[slot];
    broadcastSnap(i, slot, {});                                // clear any armed-blink/glide look on every client (disarm itself doesn't broadcast)
    saveStore(); broadcastState();
  }
  function snapPatch(i, slot, patch) {
    const s = snapOf(i, slot); if (!s) return;
    if (patch.name != null) s.name = String(patch.name).slice(0, 24);
    if (patch.color !== undefined) s.color = patch.color || null;
    if (patch.hold != null) { s.hold = !!patch.hold; if (!s.hold && heldHere(i, slot)) endHoldNow(i); }
    if (patch.holdGlide != null) s.holdGlide = !!patch.holdGlide;
    if (patch.quant != null) s.quant = !!patch.quant;
    if (patch.glide != null) { const g = +patch.glide; s.glide = (isFinite(g) && g > 0) ? Math.min(64, g) : 0; }
    saveStore(); broadcastState();
  }
  function snapDup(i, slot) {
    const s = snapOf(i, slot); if (!s) return;
    for (let t = 0; t < SNAP_SLOTS; t++) if (!snapOf(i, t)) { snapBucket(i).snaps[t] = JSON.parse(JSON.stringify(s)); saveStore(); broadcastState(); return; }
  }
  function snapCopyAll(i, slot) {                            // same slot on every OTHER deck, by slot position (decks share rack layouts)
    const s = snapOf(i, slot); if (!s) return;
    const n = (getDeckContexts() || []).length;
    for (let j = 0; j < n; j++) { if (j === i) continue; disarm(j, slot); broadcastSnap(j, slot, { held: heldHere(j, slot) }); snapBucket(j).snaps[slot] = JSON.parse(JSON.stringify(s)); }
    saveStore(); broadcastState();
  }
  function snapAssignMorph(i, slot) {
    const b = store.decks[i] = store.decks[i] || {};
    endMorph(i, true);                                       // re-assign mid-morph -> settle back to the base first
    if (slot == null || !snapOf(i, slot)) delete b.morphSlot; else b.morphSlot = slot | 0;
    saveStore(); broadcastState();
  }
  // clear every transient (glides/holds/armed/morph) - paramRefs are about to be rebuilt or dropped, so no restores.
  function snapResetAll() {
    for (const g of snapGlides.values()) clearInterval(g.timer);
    for (const a of snapArmed.values()) clearTimeout(a.timer);
    snapGlides.clear(); snapHolds.clear(); snapArmed.clear(); morphState.clear();
  }
  // per-deck snaps view for the client (no values - the server owns those): pad meta + the morph assignment.
  function snapsView() {
    return strips.map((st, i) => {
      const d = store.decks[i] || {}, out = {};
      for (const sl in (d.snaps || {})) { const s = d.snaps[sl]; out[sl] = { name: s.name || "", color: s.color || null, hold: !!s.hold, holdGlide: !!s.holdGlide, quant: !!s.quant, glide: s.glide || 0 }; }
      return { slots: out, morph: (d.morphSlot != null && d.snaps && d.snaps[d.morphSlot]) ? d.morphSlot : null };
    });
  }
  // LED feedback for the MIDI module: blink while a quantized fire is pending, lit while held/gliding or simply saved.
  function snapLed(i, slot) {
    if (snapArmed.has(i + "." + slot)) return "blink";
    if (heldHere(i, slot)) return true;
    const g = snapGlides.get(i); if (g && g.slot === slot) return true;
    return !!snapOf(i, slot);
  }

  // ---- remap / colour / polarity / cfg (persist + re-resolve + rebroadcast) ----
  // m.stem = k: a knob on stem k's row (store.decks[idx].stems[k], keys d<i>.s<k>.k<slot>)
  const isStem = (m) => m.scope !== "master" && Number.isInteger(m.stem) && m.stem >= 0 && m.stem < 8;
  function bucketFor(m) {
    if (m.scope === "master") return store.master;
    const d = store.decks[m.idx] = store.decks[m.idx] || {};
    if (!isStem(m)) return d;
    d.stems = d.stems || {}; return (d.stems[m.stem] = d.stems[m.stem] || {});
  }
  const knobKey = (m) => (m.scope === "master" ? `m.k${m.slot}` : isStem(m) ? `d${m.idx}.s${m.stem}.k${m.slot}` : `d${m.idx}.k${m.slot}`);
  function knobList(m) {
    if (m.scope === "master") return master && master.knobs;
    const st = strips[m.idx]; if (!st) return null;
    if (!isStem(m)) return st.knobs;
    const row = (st.stemRows || []).find((r) => r.k === m.stem); return row && row.knobs;
  }
  async function remap(m) {                                  // m: { scope:"deck"|"master", idx, slot, target }
    const bucket = bucketFor(m);
    bucket.knobs = bucket.knobs || {};
    if (m.target && m.target.kind) bucket.knobs[m.slot] = m.target; else delete bucket.knobs[m.slot];
    saveStore(); await reresolve();
  }
  // The strip's SOURCE DEVICE ("All knobs from this device"): m.src = { d, name } / { r, d, name }; null = the first rack. Re-resolves by name, then index.
  async function setSource(m) {                              // m: { scope, idx, src }
    const bucket = bucketFor(m);
    if (m.src && typeof m.src === "object" && m.src.d >= 0) bucket.src = m.scope === "master" ? { r: m.src.r == null ? -1 : m.src.r | 0, d: m.src.d | 0, name: String(m.src.name || "") } : { d: m.src.d | 0, name: String(m.src.name || "") };
    else delete bucket.src;
    saveStore(); await reresolve();
  }
  function setColor(m) {                                     // m: { scope, idx, slot, color }
    const bucket = bucketFor(m);
    bucket.colors = bucket.colors || {};
    if (m.color) bucket.colors[m.slot] = m.color; else delete bucket.colors[m.slot];
    saveStore();
    // light touch: just re-tag the resolved descriptor + rebroadcast (no Live re-read needed)
    const list = knobList(m);
    const kn = list && list.find((k) => k.slot === m.slot); if (kn) kn.color = m.color || null;
    broadcastState();
  }
  async function setInvert(m) {                              // m: { scope, idx, slot, invert }
    const bucket = bucketFor(m);
    bucket.invert = bucket.invert || {};
    if (m.invert) bucket.invert[m.slot] = true; else delete bucket.invert[m.slot];
    saveStore(); await reresolve();                          // the value space mirrors: re-read so every value is in the new orientation
  }
  function setDefault(m) {                                   // m: { scope, idx, slot, value } - value = DISPLAY-space 0..1, null = back to Live's default
    const bucket = bucketFor(m);
    bucket.defaults = bucket.defaults || {};
    if (m.value != null && isFinite(+m.value)) bucket.defaults[m.slot] = clamp01(+m.value); else delete bucket.defaults[m.slot];
    saveStore();
    // light touch (like setColor): refresh the resolved ref + descriptor and rebroadcast - no Live re-read needed
    const defOv = bucket.defaults[m.slot];
    const key = knobKey(m);
    const ref = paramRefs.get(key);
    if (ref) ref.defN = defOv != null ? defOv : (ref.inv ? 1 - norm(ref.def, ref.min, ref.max) : norm(ref.def, ref.min, ref.max));
    const list = knobList(m);
    const kn = list && list.find((k) => k.slot === m.slot);
    if (kn) {
      if (ref) kn.def = ref.defN; else if (defOv != null) kn.def = defOv; kn.customDef = defOv != null;
      // keep auto polarity in step with buildKnob on this broadcast; an explicit override is untouched.
      const polOv = (bucket.polarity || {})[m.slot];
      if (!polOv) kn.bi = defOv != null || (ref ? polarityOf(ref.def, ref.min, ref.max) === "bi" : kn.bi);
    }
    broadcastState();
  }
  function setPolarity(m) {                                  // m: { scope, idx, slot, polarity }
    const bucket = bucketFor(m);
    bucket.polarity = bucket.polarity || {};
    if (m.polarity === "bi" || m.polarity === "uni") bucket.polarity[m.slot] = m.polarity; else delete bucket.polarity[m.slot];
    saveStore();
    const list = knobList(m);
    const kn = list && list.find((k) => k.slot === m.slot); if (kn) kn.bi = m.polarity === "bi";
    broadcastState();
  }
  async function setCfg(m) {
    if (m.snapMaster != null) store.cfg.snapMaster = !!m.snapMaster;   // gate only - no Live re-read needed
    const knobCounts = m.deckKnobs >= 0 || m.masterKnobs >= 0;
    if (m.deckKnobs >= 0) store.cfg.deckKnobs = Math.max(0, Math.min(16, m.deckKnobs | 0));
    if (m.masterKnobs >= 0) store.cfg.masterKnobs = Math.max(0, Math.min(16, m.masterKnobs | 0));
    saveStore();
    if (knobCounts) await reresolve(); else broadcastState();
  }
  // fader curve + max: persist + rebroadcast only (no Live re-read).
  function setFaderCfg(m) {
    if (["live", "smooth", "linear", "fast"].includes(m.curve)) store.cfg.faderCurve = m.curve;
    if (m.max === 0 || m.max === 6) store.cfg.faderMax = m.max;
    saveStore(); broadcastState();
  }
  // re-resolve while observers are live: drop them, re-read structure, re-attach, rebroadcast.
  async function reresolve() {
    if (DBG) console.error("[mx] RERESOLVE#" + (++_rr));
    const wasObserving = observing;
    if (wasObserving) await stopObservers();
    resolved = false; await resolve();
    if (wasObserving) startObservers();
    broadcastState();
  }

  // ---- client snapshot ----
  function stateMsg() { const vals = {}; for (const [k, v] of valCache) vals[k] = v; return JSON.stringify({ t: "mixer.state", decks: strips, master, cfg: store.cfg, vals, snaps: snapsView() }); }
  function sendState(ws) { try { ws.send(stateMsg()); } catch {} }
  function broadcastState() { const msg = stateMsg(); for (const ws of clients) { try { ws.send(msg); } catch {} } }

  // ---- public API (server.js seams) ----
  async function handleMessage(m, ws) {
    try {
      switch (m.t) {
        // hello = resolve + send the structure (no meters). Every client sends it at startup, so the surface is PREWARMED.
        case "mixer.hello": clients.add(ws); if (m.stereo != null) wantStereoMeters = !!m.stereo; if (!resolved) await resolve().catch(() => {}); sendState(ws); if (m.observe) { observers.add(ws); await reobserve(); } break;
        // observe/unobserve = the mixer became VISIBLE / hidden. Live meters + value listeners attach only while ≥1 client watches.
        case "mixer.observe": clients.add(ws); observers.add(ws); if (m.stereo != null) wantStereoMeters = !!m.stereo; if (!resolved) await resolve().catch(() => {}); await reobserve(); syncDeckMeters().catch(() => {}); break;
        case "mixer.unobserve": observers.delete(ws); await reobserve(); break;
        case "mixer.metermode": if (m.stereo != null) { wantStereoMeters = !!m.stereo; if (observing) syncDeckMeters().catch(() => {}); } break;   // deck VU switched mono<->stereo on the client -> 1 vs 2 meter listeners/deck
        case "mixer.set": writeControl(m); break;
        case "mixer.reset": resetControl(m); break;
        case "mixer.map": await remap(m); break;
        case "mixer.src": await setSource(m); break;
        case "mixer.color": setColor(m); break;
        case "mixer.polarity": setPolarity(m); break;
        case "mixer.invert": await setInvert(m); break;
        case "mixer.setdef": setDefault(m); break;
        case "mixer.cfg": await setCfg(m); break;
        case "mixer.fader": setFaderCfg(m); break;
        // ---- snapshots (idx = deck, slot = 0..7; all validated + no-op when out of range/missing) ----
        case "mixer.snap.capture": if (snapIdxOk(m)) snapCapture(m.idx | 0, m.slot | 0, false); break;
        case "mixer.snap.update": if (snapIdxOk(m)) snapCapture(m.idx | 0, m.slot | 0, true); break;
        case "mixer.snap.press": if (snapIdxOk(m)) await snapPress(m.idx | 0, m.slot | 0); break;
        case "mixer.snap.release": if (snapIdxOk(m)) await snapRelease(m.idx | 0, m.slot | 0); break;
        case "mixer.snap.delete": if (snapIdxOk(m)) snapDelete(m.idx | 0, m.slot | 0); break;
        case "mixer.snap.set": if (snapIdxOk(m)) snapPatch(m.idx | 0, m.slot | 0, m); break;
        case "mixer.snap.dup": if (snapIdxOk(m)) snapDup(m.idx | 0, m.slot | 0); break;
        case "mixer.snap.copyall": if (snapIdxOk(m)) snapCopyAll(m.idx | 0, m.slot | 0); break;
        case "mixer.snap.morphmap": if (m.idx >= 0 && m.idx < 16) snapAssignMorph(m.idx | 0, m.slot == null ? null : m.slot | 0); break;
        case "mixer.snap.morph": if (m.idx >= 0 && m.idx < 16) snapMorph(m.idx | 0, m.value); break;
      }
    } catch (e) { console.error("mixer message:", m && m.t, e && e.message); }   // a remap/cfg/resolve hiccup must never crash the WS handler or wedge the surface
  }
  function onClientDisconnect(ws) { clients.delete(ws); observers.delete(ws); reobserve().catch(() => {}); }   // floating: a timed-out listener removal must not become an unhandled rejection
  // decks rebuilt: invalidate, re-resolve for connected clients, re-attach meters only if watched (headless ring meters need masterTrack too).
  async function wire() { resolved = false; if (observing) await stopObservers(); if (clients.size) { await resolve(); broadcastState(); } else if (meterHold) await ensureResolved().catch(() => {}); await reobserve(); }
  async function teardown() { snapResetAll(); await stopObservers(); resolved = false; strips = []; master = null; masterTrack = null; paramRefs.clear(); valCache.clear(); extraParams.clear(); }
  const snapIdxOk = (m) => m && m.idx >= 0 && m.idx < 16 && m.slot >= 0 && m.slot < SNAP_SLOTS;

  // MIDI seam: read/write mapped params by key; setNorm reuses writeControl (coalesced, bridge-safe). ensureResolved prewarms HEADLESS.
  function getValue(key) { return valCache.get(key); }
  function setNorm(key, value) { writeControl({ key, value }); }
  function isResolved() { return resolved; }
  // the volume-fader curve config, read by server-midi so a hardware fader lands exactly where the on-screen fader would
  function faderCfg() { return { curve: store.cfg.faderCurve || "smooth", max: store.cfg.faderMax === 0 ? 0 : 6 }; }
  let ensuring = null;   // dedupe concurrent ensureResolved calls (failure stays unresolved -> retried)
  function ensureResolved() {
    if (!resolved && !ensuring) ensuring = resolve().catch(() => {}).then(() => { ensuring = null; });
    return resolveChain;
  }

  return { handleMessage, onClientDisconnect, tickPayload, wire, teardown, getValue, setNorm, isResolved, ensureResolved, faderCfg, flushSave, queueParamWrite,
    holdMeters, getMeters,   // [midi seam] headless deck/master levels for the controller ring meters (midi-meters.js)
    // snapshot seams (server-midi): fire/hold pads headless + the MORPH knob as a continuous control
    snapTap, snapPress, snapRelease, snapMorph, snapLed,
    snapMorphValue: (i) => valCache.get(`d${i}.morph`) || 0 };
}
