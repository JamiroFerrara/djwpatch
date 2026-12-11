// server-midi.js - optional MIDI module (server side): mapping store, dispatch, learn, LED sync. docs/midi.md
// Only through the injected `core` seam; deleting it (free edition) removes MIDI with zero effect.
//  - Actions dispatch through the SAME core functions the UI calls, so the launch/seek model is reused.
//  - Mapping files (djwf-midi-1 JSON, one object per physical control) are hand-edit safe: unknown keys kept, order kept.
//  - LEDs are STATE-DRIVEN on their own timer, diffed per address, send-on-change; a full snapshot on (re)connect.
//  - No enabled devices = no open ports, no per-tick work.

import fs from "fs";
import path from "path";
import { userPath } from "./data-store.js";   // userPath = the relocatable data folder (docs/library.md 7)
import { openStore } from "./store.js";   // THE ONE WRITER for midi.json
import { createMidiEngine } from "./midi-engine.js";
import { buildRegistry, buildCatalog, volPosToValue, volValueToPos, applyRange, clampBars } from "./midi-actions.js";
import { VIRTUAL_PORT, VIRTUAL_MAP, createDeviceLatch, rebindId, deckForTrack } from "./djw-device.js";

const MAPS_DIR = userPath("midi-maps");
const FORMAT = "djwf-midi-1";
const MAX_DECKS = 16;
const DEFAULT_PEEK_MS = 800;   // must match midi-meters.js DEFAULT_PEEK_MS (that file is optional, so this cannot import it)
// A TEST INSTRUMENT, not a setting: drives every metered ring from a synthetic sweep (no Live needed).
const METERS_DEMO = process.env.DJ_MIDI_METERS_DEMO === "1";
// The KEYBOARD is a virtual device: a reserved "port" id, key.* chords from the focused window, no MIDI lib needed.
const KB_PORT = "@keyboard";
const KB_BUILTIN = "builtin:keyboard-default.json";
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
// LED diff pass, 60 ms: a pad follows its press within ~60 ms, and a 250 ms blink half-period is never sampled at Nyquist. ~44 cheap reads per device per pass.
const LED_MS = 60, BLINK_MS = 250;

// Input addresses: MIDI "ch{1-16}.{note|cc}.{0-127}", keyboard "key.[ctrl+][alt+][shift+][meta+]<KeyboardEvent.code>".
// Chords are canonicalized (modifier order-free, cmd/win/super = meta, option = alt, control = ctrl), lowercase; codes are PHYSICAL US-layout positions.
const KEY_MODS = ["ctrl", "alt", "shift", "meta"];
const KEY_MOD_ALIAS = { control: "ctrl", ctl: "ctrl", cmd: "meta", command: "meta", win: "meta", super: "meta", option: "alt", opt: "alt" };
export const parseIn = (s) => {
  const str = String(s || "").trim();
  if (/^key\./i.test(str)) {
    const parts = str.slice(4).split("+").map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return null;
    const code = parts.pop().toLowerCase();
    if (!/^[a-z0-9]{1,32}$/.test(code)) return null;
    if (code === "escape") return null;                                  // reserved: cancel (app-wide)
    if (/^(shift|control|ctrl|alt|option|opt|meta|cmd|command|win|super|os)(left|right)?$/.test(code)) return null;   // bare modifiers are not bindable
    const mods = { ctrl: false, alt: false, shift: false, meta: false };
    for (let x of parts) { x = KEY_MOD_ALIAS[x.toLowerCase()] || x.toLowerCase(); if (!KEY_MODS.includes(x) || mods[x]) return null; mods[x] = true; }
    if ((code === "delete" || code === "backspace") && !KEY_MODS.some((k) => mods[k])) return null;   // bare Delete/Backspace = "clear binding" in learn
    const key = KEY_MODS.filter((k) => mods[k]).map((k) => k + "+").join("") + code;
    return { kind: "key", key };
  }
  const m = /^ch(\d{1,2})\.(note|cc)\.(\d{1,3})$/.exec(str.toLowerCase());
  if (!m) return null;
  const ch = +m[1], num = +m[3];
  if (ch < 1 || ch > 16 || num < 0 || num > 127) return null;
  return { ch, kind: m[2], num };
};
const inKey = (p) => (p.kind === "key" ? `key.${p.key}` : `${p.ch}.${p.kind}.${p.num}`);
const fmtIn = (p) => (p.kind === "key" ? `Key ${p.key}` : `CH${p.ch} ${p.kind === "note" ? "Note" : "CC"} ${p.num}`);
const KEY_KNOB_MODES = ["step+", "step-", "set", "toggle"];

// relative encoder decodings (ticks signed)
export function decodeRel(mode, val) {
  if (mode === "rel.offset") return val - 64;
  if (mode === "rel.signed") return (val & 0x40) ? -(val & 0x3f) : (val & 0x3f);
  return val < 64 ? val : val - 128; // rel.twos (default)
}

export function createMidi(core) {
  const registry = buildRegistry(MAX_DECKS);
  // DJWCues virtual controller: a binding written for deck N follows the device's deck (its track) at dispatch and LED time.
  function rebindBinding(b, deck) {
    if (!b || !b.def || !b.def.id) return b;
    const id = rebindId(b.def.id, deck);
    if (id === b.def.id) return b;
    const def = registry.get(id);
    return def ? { ...b, def } : null;
  }
  function rebindEntry(e, deck) {
    if (!e) return e;
    return { ...e, base: rebindBinding(e.base, deck), shifted: rebindBinding(e.shifted, deck) };
  }
  const djwDevices = createDeviceLatch({
    ableton: core.ableton,
    deckOf: deckForTrack,
    onInput: (e) => onEvent({ port: VIRTUAL_PORT, kind: "cc", ch: 1, num: e.cc, val: e.val, deck: e.deck }),
  });
  const virtLed = new Map();   // "deck|address" -> last byte sent
  let virtVersion = -1;
  function syncVirtualLeds() {
    const version = djwDevices.version();
    if (version !== virtVersion) { virtLed.clear(); virtVersion = version; }   // a rebind changes which parameter a lamp writes
    const compiled = deviceCompiled(VIRTUAL_PORT);
    if (!compiled || !compiled.leds.size) return;
    for (const deck of djwDevices.decks()) {
      for (const [okey, t] of compiled.leds) {
        const byte = ledByteFor(rebindEntry(t, deck));
        const k = `${deck}|${okey}`;
        if (virtLed.get(k) === byte) continue;
        virtLed.set(k, byte);
        djwDevices.setLed(deck, t.out.num, byte === t.on);
      }
    }
  }
  function darkVirtual() {
    const compiled = deviceCompiled(VIRTUAL_PORT);
    if (compiled) for (const deck of djwDevices.decks()) for (const t of compiled.leds.values()) djwDevices.setLed(deck, t.out.num, false);
  }
  const debug = process.env.DJ_MIDI_DEBUG === "1";
  const log = (...a) => { if (debug) console.log("[midi]", ...a); };

  try { fs.mkdirSync(MAPS_DIR, { recursive: true }); } catch {}

  // ---- persisted store: which devices are enabled + which mapping file each uses ----
  const midiFile = openStore({ name: "midi.json", kind: "doc" });   // THE ONE WRITER (store.js)
  const store = midiFile.data;
  store.devices = store.devices || {};
  const saveStore = () => midiFile.save();
  const flushSave = () => midiFile.flush();

  // ---- mapping files: user maps in MAPS_DIR; built-ins in <app>/midi-maps, read-only (duplicate to edit) ----
  const builtinDir = path.join(core.appDir, "midi-maps");
  const isBuiltin = (file) => String(file).startsWith("builtin:");
  const safeBase = (file) => {
    const b = path.basename(String(file || ""));
    return /^[\w][\w .()-]*\.json$/.test(b) ? b : null;   // basename only, sane charset, .json
  };
  function mapAbsPath(file) {
    if (isBuiltin(file)) { const b = safeBase(file.slice(8)); return b ? path.join(builtinDir, b) : null; }
    const b = safeBase(file); return b ? path.join(MAPS_DIR, b) : null;
  }
  function listMaps() {
    const out = [];
    const scan = (dir, builtin) => {
      let names = []; try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")); } catch {}
      for (const n of names) {
        const file = builtin ? "builtin:" + n : n;
        let name = n.replace(/\.json$/, ""), error = null;
        try { const j = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); if (j && j.name) name = String(j.name); if (j && j.format !== FORMAT) error = "unknown format"; }
        catch (e) { error = "invalid JSON"; }
        out.push({ file, name, builtin, error });
      }
    };
    scan(MAPS_DIR, false);
    scan(builtinDir, true);
    return out;
  }
  function readMap(file) {
    const abs = mapAbsPath(file); if (!abs) return { error: "bad file name" };
    try {
      const raw = JSON.parse(fs.readFileSync(abs, "utf8"));
      if (!raw || typeof raw !== "object") return { error: "not an object" };
      if (raw.format !== FORMAT) return { error: `unknown format (want ${FORMAT})` };
      // A MISSING controls key = an empty map; a PRESENT non-array is a READ ERROR (coercing it let a save eat a hand-edited map).
      if (raw.controls === undefined) raw.controls = [];
      else if (!Array.isArray(raw.controls)) return { error: "controls is not an array" };
      return { raw };
    } catch (e) { return { error: e.code === "ENOENT" ? "not found" : "invalid JSON: " + e.message }; }
  }
  function writeMap(file, raw) {
    if (isBuiltin(file)) throw new Error("built-in mappings are read-only");
    const abs = mapAbsPath(file); if (!abs) throw new Error("bad file name");
    const data = JSON.stringify(raw, null, 2) + "\n";   // stable 2-space layout, key order preserved as-is
    const tmp = abs + ".tmp";
    try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, abs); }        // atomic swap - a crash mid-save can't corrupt the user's map
    catch { try { fs.unlinkSync(tmp); } catch {} fs.writeFileSync(abs, data); }   // exotic fs blocks rename -> direct write (old behavior)
    noteMapWritten(file);   // OUR write: the watcher must not read it as an external edit
  }
  function slugFile(name) {
    let base = String(name || "mapping").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "mapping";
    let file = base + ".json", n = 2;
    while (fs.existsSync(path.join(MAPS_DIR, file))) file = `${base}-${n++}.json`;
    return file;
  }

  // ---- compile: raw mapping -> { byInput: Map<inKey, {base, shifted}>, leds: Map<outKey, {out, on, off, base, shifted}>, warnings, usesMixer, count } ----
  function compileBinding(c, p, warnings) {
    const doId = String(c.do || "").trim();
    if (doId === "none") return { def: null, none: true, raw: c };
    if (doId === "shift") return { def: registry.get("shift"), isShift: true, mode: "hold", raw: c };
    const def = registry.get(doId);
    if (!def) { warnings.push(`unknown action "${doId}"`); return null; }
    const b = {
      def, raw: c, mode: String(c.mode || "").toLowerCase() || null,
      pickup: !!c.pickup, invert: !!c.invert,
      bars: c.bars, step: c.step, min: c.min, max: c.max, fire: c.fire, q: c.q, to: c.to, alt: c.alt,
      ticksPerRev: c.ticksPerRev, rpm: c.rpm, sens: c.sens, lock: c.lock,
    };
    if (p && p.kind === "key") {
      // keyboard chords are momentary: they drive a knob target by STEPPING or SETTING it, never by position.
      if (def.kind === "button") {
        if (def.repeat) b.mode = "hold";                      // repeat actions are inherently held
        else b.mode = (b.mode === "hold" && def.holdable) ? "hold" : "press";
      } else if (def.kind === "knob") {
        if (!KEY_KNOB_MODES.includes(b.mode)) b.mode = "step+";
      } else {   // relative (encoder) target on a key: each press = one signed tick (step+/step-); holding repeats
        b.mode = b.mode === "step-" ? "step-" : "step+";
      }
      return b;
    }
    if (def.kind === "button") {
      // "press" = fire on note-on; "latching" = fire on EVERY edge (toggle hardware sends on/off on alternate presses); "hold" = state follows the button.
      if (def.repeat) b.mode = "hold";                        // repeat actions are inherently held
      else if (b.mode === "latching") b.mode = "latching";
      else b.mode = (b.mode === "hold" && def.holdable) ? "hold" : "press";
    } else if (def.kind === "relative") {
      // The encoding is a property of the HARDWARE, not the CC number (a DDJ-400's jog is binary-offset, its browse encoder 2's complement).
      // The rel.twos fallback stays for old maps, but it WARNS (it read a Pioneer jog's 0x41 as -63).
      if (!/^rel\./.test(b.mode || "")) {
        if (p && p.kind !== "key") warnings.push(`${fmtIn(p)}: "${def.id}" has no encoder type - assuming rel.twos. Set mode to rel.twos / rel.offset / rel.signed (jog wheels are almost always rel.offset).`);
        b.mode = "rel.twos";
      }
    } else if (def.kind === "knob") {
      if (!/^rel\./.test(b.mode || "")) b.mode = "abs";
    }
    return b;
  }
  // `led` is a HAND-EDIT surface, so every fault is NAMED: out-of-range bytes, a keyboard chord in `out`, on === off. Only STRICT false disables it.
  const LED_OFF_SCALAR = new Set([false, 0, "0", "off", "false", "no"]);
  function ledCfgOf(c, parsedIn, b, warnings) {
    if (!b || !b.def || !b.def.led) return null;
    const raw = c.led;
    if (raw != null && typeof raw !== "object" && LED_OFF_SCALAR.has(typeof raw === "string" ? raw.trim().toLowerCase() : raw)) return null;
    const cfg = (raw && typeof raw === "object") ? raw : {};
    const warn = (m) => { if (warnings) warnings.push(`${fmtIn(parsedIn)}: ${m}`); };
    const out = cfg.out ? parseIn(cfg.out) : parsedIn;   // default: echo to the input address
    if (!out) { warn(`led.out "${cfg.out}" is not a MIDI address - no LED for this control`); return null; }
    if (out.kind === "key") { warn("led.out is a keyboard chord - LEDs are MIDI only, no LED for this control"); return null; }
    const byte = (v, dflt, name) => {
      if (v === undefined || v === null || v === "") return dflt;
      const n = +v;
      if (!Number.isInteger(n) || n < 0 || n > 127) { warn(`led.${name} "${v}" is not a 0-127 byte - using ${dflt}`); return dflt; }
      return n;
    };
    const on = byte(cfg.on, 127, "on"), off = byte(cfg.off, 0, "off");
    if (on === off) warn(`led.on and led.off are both ${on} - this LED can never change state`);
    return { out, on, off, explicitOut: !!cfg.out };
  }
  // `meter` (midi-meters.js): "deck1" / "master" / false on a control's LED ring. A property of the PHYSICAL CONTROL (survives rebinding and shift).
  // Validated HERE so a map still compiles and warns without midi-meters.js (detachability). Document `"meters": false` kills all; `{ "peek": ms }`.
  function meterCfgOf(c, parsedIn, doc, warnings) {
    const warn = (m) => { if (warnings) warnings.push(`${fmtIn(parsedIn)}: ${m}`); };
    if (c.meters !== undefined) warn('"meters" is the document-level key - a control takes "meter" (singular)');
    const raw = c.meter;
    if (raw === undefined || raw === null || raw === "") return null;
    if (typeof raw !== "string") {
      if (LED_OFF_SCALAR.has(raw)) return null;
      warn(`meter "${raw}" is not a target - use "deck1".."deck${MAX_DECKS}" or "master"`);
      return null;
    }
    const target = raw.trim().toLowerCase();
    if (LED_OFF_SCALAR.has(target)) return null;
    if (doc.off) return null;                    // "meters": false at the top of the file
    if (parsedIn.kind === "key") { warn("meters are MIDI only - a keyboard chord has no LED ring"); return null; }
    if (parsedIn.kind !== "cc") { warn(`meter needs a CC address (the ring's own), got a ${parsedIn.kind}`); return null; }
    const m = /^deck(\d+)$/.exec(target);
    if (target !== "master" && !(m && +m[1] >= 1 && +m[1] <= MAX_DECKS)) {
      warn(`meter "${raw}" is not a target - use "deck1".."deck${MAX_DECKS}" or "master"`);
      return null;
    }
    return { target, peekMs: doc.peekMs };
  }
  // The document-level `meters` block, read ONCE per compile.
  function meterDocOf(raw, warnings) {
    const v = raw.meters;
    if (v === undefined || v === null) return { off: false, peekMs: undefined };
    if (typeof v !== "object") return { off: LED_OFF_SCALAR.has(typeof v === "string" ? v.trim().toLowerCase() : v), peekMs: undefined };
    let peekMs;
    if (v.peek !== undefined) {
      const n = +v.peek;
      if (!Number.isFinite(n) || n < 0 || n > 10000) warnings.push(`meters.peek "${v.peek}" is not 0-10000 ms - using ${DEFAULT_PEEK_MS}`);
      else peekMs = n;
    }
    return { off: v.enabled === false, peekMs };
  }
  // Document `clock` (midi-clock.js): true = clock + bar-anchored Start/Stop; `{ "transport": false }` = tempo only. Validated HERE (detachability).
  function clockDocOf(raw, warnings) {
    const v = raw.clock;
    if (v === undefined || v === null) return null;
    if (typeof v === "object") return v.enabled === false ? null : { transport: v.transport !== false };
    if (v === true) return { transport: true };
    if (!LED_OFF_SCALAR.has(typeof v === "string" ? v.trim().toLowerCase() : v))
      warnings.push('"clock" must be true, false or { "transport": false } - ignoring');
    return null;
  }
  function compileMap(raw) {
    const byInput = new Map(), byLsb = new Map(), leds = new Map(), meters = new Map(), warnings = [];
    const meterDoc = meterDocOf(raw, warnings);
    const clockDoc = clockDocOf(raw, warnings);
    let usesMixer = false, count = 0, shiftLayers = 0, hasShiftCtl = false;
    for (const c of raw.controls || []) {
      if (!c || typeof c !== "object") continue;
      const p = parseIn(c.in);
      if (!p) { if (c.in != null) warnings.push(`bad input "${c.in}"`); continue; }
      const key = inKey(p);
      if (c.clock !== undefined) warnings.push(`${fmtIn(p)}: "clock" is a document-level key - put it at the top of the file`);
      // METERS FIRST, independent of the binding: `{ "in": "ch1.cc.26", "meter": "deck1" }` is a complete entry for an unbound ring.
      const meter = meterCfgOf(c, p, meterDoc, warnings);
      if (meter) {
        if (meters.has(key)) warnings.push(`${fmtIn(p)} is metered by more than one control (last wins)`);
        meters.set(key, { out: p, target: meter.target, peekMs: meter.peekMs });
      }
      const base = compileBinding(meter && c.do === undefined ? { ...c, do: "none" } : c, p, warnings);
      if (base && base.isShift) hasShiftCtl = true;
      let shifted = null;
      if (c.shift && typeof c.shift === "object") {
        // key chords carry their modifiers IN the chord - the MIDI shift layer does not apply
        if (p.kind === "key") warnings.push(`${fmtIn(p)}: key bindings have no shift layer (put shift in the chord itself)`);
        else { shifted = compileBinding({ ...c, ...c.shift, shift: undefined }, p, warnings); if (shifted && !shifted.none) shiftLayers++; }
      }
      if (!base && !shifted) continue;
      // type check: knob/relative actions need CC input; buttons accept notes or CC (threshold); keys checked in compileBinding
      for (const bb of [base, shifted]) {
        if (bb && bb.def && bb.def.kind !== "button" && p.kind !== "cc" && p.kind !== "key") { warnings.push(`${fmtIn(p)}: "${bb.def.id}" needs a knob/encoder (CC), got a note`); }
        if (bb && bb.def && (bb.def.mixerKey || bb.def.usesMixer)) usesMixer = true;   // usesMixer: snapshot pads + MORPH need the mixer's param refs prewarmed too
      }
      // 14-bit absolute is OPT-IN per control: `lsb` names the low-7-bit CC (`in` is the MSB). Never inferred (see byLsb dispatch).
      let lsb = null;
      if (c.lsb != null && c.lsb !== false) {
        const n = +c.lsb;
        if (p.kind !== "cc") warnings.push(`${fmtIn(p)}: "lsb" only applies to a CC control`);
        else if (!Number.isInteger(n) || n < 0 || n > 127) warnings.push(`${fmtIn(p)}: bad lsb "${c.lsb}"`);
        else if (n === p.num) warnings.push(`${fmtIn(p)}: lsb must be a different CC from the MSB`);
        else if (![base, shifted].some((bb) => bb && bb.def && bb.def.kind === "knob"))
          warnings.push(`${fmtIn(p)}: "lsb" only applies to an absolute knob action - the paired CC would be swallowed for nothing`);   // 14-bit assembly is knob-only; on a jog/encoder the byLsb route would eat the partner CC
        else lsb = n;
      }
      if (byInput.has(key)) warnings.push(`${fmtIn(p)} is bound more than once (last wins)`);
      byInput.set(key, { in: p, base, shifted, raw: c, lsb });
      if (lsb != null) byLsb.set(`${p.ch}.cc.${lsb}`, key);
      count++;
      if (p.kind === "key") continue;   // keys have no LEDs
      // LED targets (base + shift share the address by default; shown layer follows the shift state)
      const baseLed = base && !base.none ? ledCfgOf(c, p, base, warnings) : null;
      const shiftLed = shifted && !shifted.none ? ledCfgOf(shifted.raw, p, shifted, warnings) : null;
      const target = baseLed || shiftLed;
      if (target) {
        const okey = inKey(target.out);
        // Duplicate LED OUTPUTS warn (last-wins made a pad report another control's state).
        if (leds.has(okey)) warnings.push(`${fmtIn(target.out)} is driven as an LED by more than one control (last wins)`);
        leds.set(okey, { out: target.out, on: target.on, off: target.off, self: inKey(p), explicitOut: target.explicitOut,
          base: baseLed ? base : null, shifted: shiftLed ? shifted : null });
      }
    }
    // An LSB is half of a control, not a control: warn rather than let the two readings fight.
    for (const k of byLsb.keys()) if (byInput.has(k)) warnings.push(`${fmtIn(byInput.get(k).in)} is both bound directly and used as the LSB of ${byLsb.get(k)} - the LSB pairing wins`);
    // An led.out aimed at ANOTHER control's input: on a Thru-capable port it reads back as a press.
    for (const t of leds.values())
      if (t.explicitOut && byInput.has(inKey(t.out)) && inKey(t.out) !== t.self)
        warnings.push(`${fmtIn(t.out)} is used as an LED output and is also a bound input - lighting it can read back as a press`);
    // A shift LAYER with no shift CONTROL: every shifted binding in the file is unreachable. Silent until now.
    if (shiftLayers && !hasShiftCtl) warnings.push(`${shiftLayers} shift-layer binding${shiftLayers === 1 ? "" : "s"} but no control is bound to "Shift" - none of them can ever fire`);
    // A shift layer inherits its base keys: collapse repeated led warnings.
    return { byInput, byLsb, leds, meters, clock: clockDoc, warnings: [...new Set(warnings)], usesMixer, count };
  }

  const compiledMaps = new Map();   // file -> compiled (shared when two devices use one file)
  const FRESH_MS = 1500;            // hand-edit hot-reload: re-stat a cached map at most this often
  const mapMtime = (file) => { try { return fs.statSync(mapAbsPath(file)).mtimeMs; } catch { return 0; } };
  function compiledFor(file) {
    if (!file) return null;
    const now = Date.now();
    const cached = compiledMaps.get(file);
    if (cached) {
      // hand-edited maps hot-reload (throttled stat); the editor's own writes invalidate via invalidateMap
      if (now - cached.checkedAt < FRESH_MS) return cached;
      cached.checkedAt = now;
      if (mapMtime(file) === cached.mtimeMs) return cached;
      compiledMaps.delete(file);
      forgetRuntimeWarnings(file);   // a HAND edit lands here rather than through invalidateMap - same retirement
    }
    const { raw, error } = readMap(file);
    const compiled = error ? { error, byInput: new Map(), leds: new Map(), meters: new Map(), clock: null, warnings: [error], usesMixer: false, count: 0 } : compileMap(raw);
    compiled.file = file; compiled.raw = raw || null;
    compiled.checkedAt = now; compiled.mtimeMs = mapMtime(file);
    compiledMaps.set(file, compiled);
    if (compiled.usesMixer && core.mixer && core.mixer.ensureResolved) core.mixer.ensureResolved();   // prewarm param refs so headless knob writes land
    return compiled;
  }
  function invalidateMap(file) { compiledMaps.delete(file); forgetRuntimeWarnings(file); }
  function deviceCompiled(port) {
    if (port === VIRTUAL_PORT) return compiledFor(VIRTUAL_MAP);
    const d = store.devices[port];
    return d && d.enabled && d.mapping ? compiledFor(d.mapping) : null;
  }

  // ---- keyboard (virtual device): first run seeds an EDITABLE copy of the built-in default and enables it; the store entry = "already seeded" ----
  function seedKbMap() {
    const src = readMap(KB_BUILTIN);
    if (src.error) return null;
    try {
      const file = slugFile("Keyboard shortcuts");
      writeMap(file, { ...src.raw, name: "Keyboard shortcuts" });
      return file;
    } catch { return null; }
  }
  // ONE-TIME TOP-UP: factory bindings added after an install are appended once, only where the key AND the action are both free. Store-marked, never repeated.
  function kbTopUp(marker, adds) {
    if (store[marker]) return;
    try {
      const d = store.devices[KB_PORT];
      const m = d && d.mapping ? readMap(d.mapping) : { error: "none" };
      if (!m.error) {
        const taken = new Set(m.raw.controls.flatMap((c) => c ? [String(c.in || "").toLowerCase(), c.do] : []));
        const fresh = adds.filter(([k, a]) => !taken.has(k.toLowerCase()) && !taken.has(a));
        if (fresh.length) writeMap(d.mapping, { ...m.raw, controls: [...m.raw.controls, ...fresh.map(([k, a]) => ({ in: k, do: a }))] });
      }
    } catch {}
    store[marker] = true; saveStore();
  }
  if (!store.devices[KB_PORT]) {
    // Fresh install: the seeded copy already has every tranche; mark them done.
    store.devices[KB_PORT] = { enabled: true, mapping: seedKbMap() };
    store.kbCueSeeded = true; store.kbZoomSeeded = true; store.kbCrateSeeded = true; store.kbUndoSeeded = true;
    saveStore();
  } else {
    kbTopUp("kbCueSeeded", [["key.KeyQ", "deck1.cue"], ["key.KeyA", "deck2.cue"], ["key.KeyZ", "deck3.cue"]]);
    // `taken` is a snapshot of the EXISTING map, so the numpad pair isn't blocked by the +/- pair added in the same pass.
    kbTopUp("kbZoomSeeded", [["key.Equal", "ui.zoom.in"], ["key.Minus", "ui.zoom.out"],
      ["key.NumpadAdd", "ui.zoom.in"], ["key.NumpadSubtract", "ui.zoom.out"]]);
    // Both chords, as the factory map has them: ctrl on Windows and Linux, cmd (meta) on a Mac.
    kbTopUp("kbCrateSeeded", [["key.ctrl+KeyD", "library.crate.add"], ["key.meta+KeyD", "library.crate.add"]]);
    kbTopUp("kbUndoSeeded", [["key.ctrl+KeyZ", "grid.undo"], ["key.meta+KeyZ", "grid.undo"]]);
  }
  let kbLastInAt = 0;
  const kbClients = new Set();   // every app window's midi socket (registered via midi.kbhello); gets the bound-chord set pushed
  let lastKeysJson = null;
  function kbKeysMsg() {
    const d = store.devices[KB_PORT];
    const compiled = d && d.enabled && d.mapping ? compiledFor(d.mapping) : null;
    const chords = compiled ? [...compiled.byInput.keys()].filter((k) => k.startsWith("key.")) : [];
    return { t: "midi.keys", on: !!(d && d.enabled), chords };
  }
  // Push the bound-chord set to every app window (what its capture handler intercepts). Change-detected.
  function pushKeys() {
    if (!kbClients.size) return;
    const msg = JSON.stringify(kbKeysMsg());
    if (msg === lastKeysJson) return;
    lastKeysJson = msg;
    for (const ws of kbClients) { try { ws.send(msg); } catch {} }
  }

  // ---- runtime state ---------------------------------------------------------------------------
  let shiftHeld = false, shiftOwner = null;   // shiftOwner = `${port}|${inKey}` holding shift (so a disconnect can release it)
  const pendingLaunch = new Map();      // deck i -> ts (MIDI-initiated launch pending => blink)
  const ccButtonLast = new Map();       // `${port}|${inKey}` -> last cc value (threshold edge detect)
  const pickupState = new Map();        // `${port}|${inKey}|${layer}` -> { engaged, lastSent }
  const relAccum = new Map();           // `${port}|${inKey}|${layer}` -> { ticks, timer, b, port }
  const activeHolds = new Map();        // `${port}|${inKey}` -> { b, timer } (hold/repeat routing survives shift release)
  const hiRes = new Map();              // `${port}|${msbKey}` -> { msb, timer } (14-bit pair assembly)
  const HIRES_MS = 20;                  // no LSB within this of its MSB -> the pair is not really 14-bit; write 7-bit
  const ledCache = new Map();           // port -> Map<outKey, byte>
  let pendingTempo = null, tempoTimer = null, lastTempoSent = null, lastTempoAt = 0;
  let leadWarnAt = 0;
  // MIDI clock runtime handle lives HERE: the action context `A` closes over it and `let` doesn't hoist into that closure.
  let clock = null;                     // the running runtime, or null
  let clockBusy = false;                // start/stop is async (dynamic import) - one at a time
  let clockCache = { src: [], targets: [] };
  let clockNow = [];                    // the target list the RUNNING clock drives - the pulse path reads only this
  let clockStopByte = 0;                // midi-clock's MSG_STOP, learned when the module loads (detachable: 0 until then)
  let midiDown = false;                 // shutdown() has run - nothing may bring the clock back up behind it

  function relayUI(obj) {
    // target the newest FULL APP WINDOW (ws.uiClient); module panels open bare sockets; one lead client, or loads double-execute.
    const clients = [...core.getClients()].filter((ws) => ws.readyState === 1 && ws.uiClient);
    const lead = clients[clients.length - 1];
    if (!lead) { const now = Date.now(); if (now - leadWarnAt > 60000) { leadWarnAt = now; console.log("[midi] library action ignored - no app window connected"); } return; }
    try { lead.send(JSON.stringify({ t: "midi.ui", ...obj })); } catch {}
  }
  function setTempoCoalesced(bpm) {
    bpm = Math.max(20, Math.min(999, +bpm || 120));   // Live's tempo range
    pendingTempo = bpm; lastTempoSent = bpm; lastTempoAt = Date.now();
    if (!tempoTimer) tempoTimer = setTimeout(() => { tempoTimer = null; const v = pendingTempo; pendingTempo = null; core.setTempo(v); }, 30);
  }
  // The tempo the NEXT pulse should see: repeat pulses stack on the value just sent, not the lagging bridge snapshot.
  const tempoNow = () => (lastTempoSent != null && Date.now() - lastTempoAt < 1500 ? lastTempoSent : (core.getLive().tempo || 120));
  const A = { core, relayUI, setTempoCoalesced, tempoNow, pendingLaunch, shiftHeld: () => shiftHeld,
    clockResync: () => { if (clock) clock.resync(); }, clockPending: () => !!(clock && clock.pending()) };

  const mixerValue = (key) => (core.mixer && core.mixer.getValue) ? core.mixer.getValue(key) : undefined;
  const faderFc = () => (core.mixer && core.mixer.faderCfg) ? core.mixer.faderCfg() : undefined;   // the user's volume-fader curve (mixer.json cfg): hardware faders ride the on-screen curve
  function mixerWrite(key, param01) {
    if (!core.mixer) return;
    if (core.mixer.isResolved && !core.mixer.isResolved()) { core.mixer.ensureResolved && core.mixer.ensureResolved(); return; }   // first touch wakes the mixer; next event lands
    core.mixer.setNorm(key, clamp01(param01));   // writeControl coalesces per key (~16ms), bridge-safe
  }
  function knobCurrent(b) {
    if (b.def.knob) { try { return b.def.knob.current(A, b); } catch { return undefined; } }
    return mixerValue(b.def.mixerKey);
  }
  function knobWrite(b, param01) {
    if (b.def.knob) { try { b.def.knob.write(A, b, param01); } catch (e) { log("knob write:", e.message); } return; }
    mixerWrite(b.def.mixerKey, param01);
  }

  // ---- learn: a SINGLE global arm; `id` is the arming window's token, so a window tells "still armed" from "expired" from "taken" ----
  let learn = null;   // { id, port, buffer: [], timer, until, expire }
  function armLearn(port, id) {
    cancelLearn();
    quiesceDispatch();   // dispatch is muted from here (see dispatchMuted) - release anything held so it can't stick ON
    const L = learn = { id: id || null, port: port || null, buffer: [], timer: null, until: Date.now() + 60000, ch: null, num: null, others: null };
    L.expire = setTimeout(() => { if (learn === L) { cancelLearn(); broadcastState(); } }, 60000);   // hard expiry even if no MIDI ever arrives
    broadcastState();
  }
  function cancelLearn() {
    if (learn && learn.timer) clearTimeout(learn.timer);
    if (learn && learn.expire) clearTimeout(learn.expire);
    learn = null;
  }
  // Classify ONE control's captured stream by where it LIVES: relative controls have a rest value they never cross, absolute ones sweep to an end stop.
  // `ambiguous` makes the UI ask rather than mis-bind (a DDJ-400 jog spun fast reaches 70..100 and was bound abs, decoding +1 as -63).
  function analyzeCC(values) {
    const uniq = [...new Set(values)], n = values.length;
    // A 2's-complement encoder turned only LEFT = a burst of identical 127s: outranks the cc-button test (a real button releases to 0 in the window).
    if (uniq.length === 1 && uniq[0] === 127 && n >= 3) return { kind: "rel", mode: "rel.twos" };
    if (uniq.every((v) => v === 0 || v === 127)) return { kind: "cc-button" };            // a switch: only ever fully off/on
    const band = (lo, hi) => values.filter((v) => v >= lo && v <= hi).length;
    const min = Math.min(...values), max = Math.max(...values);
    // 2's complement: +d as 1..63, -d as 127..65, rest 0. Ticks stay near the ENDS, never mid-range.
    if (!band(32, 96) && band(1, 31) + band(97, 127) >= n - 1) return { kind: "rel", mode: "rel.twos" };
    // signed bit: magnitude in the low 6 bits, 0x40 = the sign -> +d in 1..31 AND -d in 65..95, nothing between.
    if (band(1, 31) && band(65, 95) && !band(32, 64) && band(1, 31) + band(65, 95) >= n - 1) return { kind: "rel", mode: "rel.signed" };
    // absolute: a hand sweeping a fader moves MONOTONICALLY across a wide span and reaches an end stop.
    let mono = 0; for (let i = 1; i < n; i++) mono += Math.sign(values[i] - values[i - 1]);
    if (max - min >= 32 && Math.abs(mono) >= n - 3 && (min <= 8 || max >= 119)) return { kind: "abs" };
    // Binary offset CONFIDENT only on the true jog signature: 64 +/- a hand-speed delta (band 24) with few DISTINCT values (a fader sweep hugs 64 too).
    const moving = values.filter((v) => v !== 64).length;
    const hugging = values.filter((v) => v !== 64 && Math.abs(v - 64) <= 24).length;
    if (moving >= 3 && hugging >= moving - 1 && uniq.length <= 6) return { kind: "rel", mode: "rel.offset" };
    // Wide and monotonic but short of an end stop: a partial fader sweep, abs guessed (an observed 14-bit partner upgrades it to confident abs14).
    if (max - min >= 24 && Math.abs(mono) >= n - 3) return { kind: "abs", ambiguous: true, relGuess: "rel.offset" };
    // Neither signature (a jog to the rails, an EQ around its detent): guess and SAY so.
    const centred = values.filter((v) => v !== 64 && Math.abs(v - 64) <= 47).length;
    return { kind: "abs", relGuess: centred >= n / 2 ? "rel.offset" : "rel.twos", ambiguous: true };
  }
  // 14-bit pairing only from an OBSERVED pair, never n/n+32 (Pioneer's jog CCs 33/34/35 sit in the LSB range).
  function analyzeLearn(L) {
    const s = analyzeCC(L.buffer);
    // Message RATE: a platter streams hundreds/s, an encoder tens; the UI warns on a jog-rate stream bound to a non-jog action.
    const rate = L.buffer.length > 1 ? Math.round((L.buffer.length - 1) / (Math.max(1, L.tLast - L.t0) / 1000)) : null;
    if ((s.kind === "abs" || s.kind === "cc-button") && L.others && L.others.size === 1) {
      const [k, count] = [...L.others.entries()][0];
      const [ch, num] = k.split(".").map(Number);
      const msb = Math.min(L.num, num), lsb = Math.max(L.num, num);
      if (ch === L.ch && count >= 3 && lsb === msb + 32 && msb <= 31) return { kind: "abs14", msb, lsb, ch, rate };
    }
    if (rate != null) s.rate = rate;
    return s;
  }
  function feedLearn(evt) {
    if (evt.kind === "note") {
      if (!evt.down) return true;   // wait for the press
      finishLearn(evt, { kind: "button" });
      return true;
    }
    const L = learn;
    // LOCK onto the FIRST CC seen: on a DDJ-400 every fader/knob is a 14-bit MSB+LSB pair, and MIDI 1.0 sends the MSB first (binding the LSB sawtooths).
    if (L.num == null) { L.num = evt.num; L.ch = evt.ch; L.t0 = Date.now(); }
    if (evt.num !== L.num || evt.ch !== L.ch) {
      // A second CC moving too: remember only THAT it moved (pair detection); never in the stream, never bound.
      const o = L.others || (L.others = new Map()), ok = `${evt.ch}.${evt.num}`;
      o.set(ok, (o.get(ok) || 0) + 1);
      return true;
    }
    L.buffer.push(evt.val);
    L.tLast = Date.now();                     // time of the last LOCKED-stream message (partner CCs must not stretch the rate window)
    L.lastEvt = evt;
    if (L.buffer.length >= 12) { if (L.timer) clearTimeout(L.timer); finishLearn(evt, analyzeLearn(L)); return true; }
    if (!L.timer) L.timer = setTimeout(() => { if (learn === L && L.buffer.length) finishLearn(L.lastEvt, analyzeLearn(L)); }, 260);
    return true;
  }
  function finishLearn(evt, suggest) {
    // A 14-bit pair reports its MSB's address.
    const ch = suggest && suggest.ch != null ? suggest.ch : evt.ch;
    const num = suggest && suggest.kind === "abs14" ? suggest.msb : evt.num;
    const p = { ch, kind: evt.kind, num };
    const msg = { t: "midi.learned", id: learn ? learn.id : null, port: evt.port, in: `ch${ch}.${evt.kind}.${num}`, label: fmtIn(p), suggest };
    cancelLearn();
    core.broadcast(msg);
    broadcastState();
  }

  // ---- encoder sanity watcher: classify what actually arrives (the learn analyzer) and name the encoding the hardware really sends ----
  // A wrong relative mode turns one detent into -63 (both wrong modes "work", badly). Warned ONCE per control per mode; ambiguous streams left alone.
  const encWatch = new Map();       // `${port}|${inKey}` -> { vals, mode, warned }
  const encMismatch = new Map();    // `${port}|${inKey}` -> warning text (surfaced in the manager's device row)
  // A RECOMPILED MAP RETIRES ITS RUNTIME WARNINGS (hardware is muted while the manager is open, so they could never clear there).
  // Keyed by port; every port on the edited FILE is cleared.
  function forgetRuntimeWarnings(file) {
    if (!file) return;
    for (const [port, d] of Object.entries(store.devices || {})) {
      if (!d || d.mapping !== file) continue;
      const pre = port + "|";
      for (const k of [...encWatch.keys()]) if (k.startsWith(pre)) encWatch.delete(k);
      for (const k of [...encMismatch.keys()]) if (k.startsWith(pre)) encMismatch.delete(k);
    }
  }
  const ENC_MIN = 10, ENC_KEEP = 24;
  const MODE_NAME = { "rel.twos": "2's complement", "rel.offset": "binary offset", "rel.signed": "signed bit" };
  function noteEncoder(port, key, p, val, b) {
    const wk = `${port}|${key}`;
    let w = encWatch.get(wk);
    if (!w || w.mode !== b.mode) { w = { vals: [], mode: b.mode, warned: false }; encWatch.set(wk, w); encMismatch.delete(wk); }
    if (w.warned) return;
    w.vals.push(val);
    if (w.vals.length > ENC_KEEP) w.vals.shift();
    if (w.vals.length < ENC_MIN) return;
    const s = analyzeCC(w.vals);
    if (s.ambiguous) return;                       // a jog rocked around its rest value is genuinely undecidable - do not nag
    let msg = null;
    if (s.kind === "abs") {
      // ABSOLUTE data on a RELATIVE binding (an encoder in absolute/DAW mode, e.g. Neuzeit's DROP by default): both relative decodes look alike and too fast.
      msg = `${fmtIn(p)} ("${b.def.id}") is set to ${MODE_NAME[b.mode] || b.mode}, but the control is sending ABSOLUTE positions, not relative ticks. Switch the encoder to a relative mode on the controller, or map it to an absolute action instead.`;
    } else if (s.kind === "rel" && s.mode !== b.mode) {
      msg = `${fmtIn(p)} ("${b.def.id}") is set to ${MODE_NAME[b.mode] || b.mode} but the hardware is sending ${MODE_NAME[s.mode] || s.mode} - set Encoder type to ${MODE_NAME[s.mode] || s.mode}.`;
    }
    if (!msg) return;
    w.warned = true;
    encMismatch.set(wk, msg);
    console.log("[midi]", msg);
    core.broadcast({ t: "status", msg: `Controller: ${msg}`, kind: "hint" });   // the user is playing, not watching the manager
    broadcastState();
  }

  // ---- dispatch ----
  // MAPPING IS A MODAL SURFACE: hardware is MUTED while one is open (monitored and learnable, never dispatched), matching on-screen learnIntercept.
  // LEDs and the monitor feed keep flowing; only the ACTION is withheld, and the UI says so.
  const dispatchMuted = () => !!learn || managerClients.size > 0;
  // Entering mute releases held/latched controls (their up-edge would be muted too).
  function quiesceDispatch() {
    for (const k of [...activeHolds.keys()]) endHold(k, true);   // deliver the release so nothing stays ON
    if (shiftHeld) { shiftHeld = false; shiftOwner = null; }
  }
  function onEvent(evt) {
    try {
      if (managerClients.size) queueMonitor(evt);
      if (ledSent.size) noteEcho(evt);   // is this our own LED byte coming back? (never swallows the event)
      // Touching a metered encoder: the device reclaims its ring, so the meters pause (told here so it works unbound and muted).
      if (meters) meters.noteInput(evt);
      if (learn) {
        if (Date.now() > learn.until) cancelLearn();
        else if ((!learn.port || learn.port === evt.port) && feedLearn(evt)) return;   // learning consumes the armed device's events
      }
      if (dispatchMuted()) return;   // mapping surface open / learn armed: monitored above, deliberately not dispatched
      const compiled = deviceCompiled(evt.port);
      if (!compiled) return;
      const base = `${evt.ch}.${evt.kind}.${evt.num}`;
      const key = evt.deck ? `${base}#${evt.deck}` : base;   // per-deck state for the virtual controller (holds, pickup, encoders)
      // A 14-bit LSB belongs to its MSB's binding: resolved BEFORE the address lookup. Pairing only via explicit `lsb`.
      if (evt.kind === "cc" && compiled.byLsb && compiled.byLsb.has(base)) { hiResLsb(evt, compiled, compiled.byLsb.get(base)); return; }
      const entry = evt.deck ? rebindEntry(compiled.byInput.get(base), evt.deck) : compiled.byInput.get(base);
      if (!entry) return;

      // resolve press/release for buttons (note edge, or CC threshold edge)
      let edge = null;   // "down" | "up" | null
      if (evt.kind === "note") edge = evt.down ? "down" : "up";
      else {
        const ck = `${evt.port}|${key}`;
        const last = ccButtonLast.get(ck) ?? 0;
        ccButtonLast.set(ck, evt.val);
        if (evt.val >= 64 && last < 64) edge = "down";
        else if (evt.val < 64 && last >= 64) edge = "up";
      }

      // a hold/repeat routes its release to the binding that took the press, whatever the shift state
      const holdKey = `${evt.port}|${key}`;
      if (edge === "up" && activeHolds.has(holdKey)) { endHold(holdKey, true); return; }

      // The shift control's OWN release always drops shift, routed by OWNER before the layer resolver (else shift stuck ON).
      if (edge === "up" && shiftOwner === holdKey) { shiftHeld = false; shiftOwner = null; return; }

      const b = (shiftHeld && entry.shifted) ? entry.shifted : entry.base;
      if (!b || b.none) return;

      if (b.isShift) {
        if (edge === "down") { shiftHeld = true; shiftOwner = holdKey; }
        else if (edge === "up") { shiftHeld = false; shiftOwner = null; }
        return;
      }
      const def = b.def;
      if (def.kind === "button") {
        // latching button: EVERY edge is one press; def.up actions alternate press/release instead.
        if (b.mode === "latching") { if (edge === "down" || edge === "up") runButton(b, def.up ? edge === "down" : true); return; }
        if (edge === "down") {
          if (b.mode === "hold" || def.up) beginHold(holdKey, b);   // def.up (hotcues/cue): stateful press+release - the note-off must reach the action in EVERY mode
          else runButton(b, true);
        }
        return;
      }
      if (evt.kind !== "cc") return;   // knob/relative need CC data
      if (def.kind === "relative" || /^rel\./.test(b.mode)) {
        noteEncoder(evt.port, key, entry.in, evt.val, b);   // is the declared encoding what the hardware sends?
        const ticks = decodeRel(/^rel\./.test(b.mode) ? b.mode : "rel.twos", evt.val) * (b.invert ? -1 : 1);
        if (!ticks) return;
        accumulateRel(evt.port, key, b, ticks);
        return;
      }
      // absolute knob; with `lsb` this is the MSB: cache it and wait for the partner. No partner -> fall back to 7-bit (a bad 14-bit guess costs resolution, not the control).
      if (entry.lsb != null) {
        const hk = `${evt.port}|${key}`;
        let st = hiRes.get(hk); if (!st) { st = { msb: 0, timer: null }; hiRes.set(hk, st); }
        st.msb = evt.val;
        if (st.timer) clearTimeout(st.timer);
        st.timer = setTimeout(() => { st.timer = null; knobApply(evt.port, key, entry, b, clamp01(st.msb / 127)); }, HIRES_MS);
        return;
      }
      knobApply(evt.port, key, entry, b, clamp01(evt.val / 127));
    } catch (e) { console.error("midi dispatch:", e.message); }
  }
  // The LSB half of a 14-bit pair completes its MSB's value; it is never a control of its own.
  function hiResLsb(evt, compiled, msbKey) {
    const entry = compiled.byInput.get(msbKey);
    if (!entry) return;
    const b = (shiftHeld && entry.shifted) ? entry.shifted : entry.base;
    if (!b || b.none || !b.def || b.def.kind !== "knob") return;
    const st = hiRes.get(`${evt.port}|${msbKey}`);
    if (!st) return;                                             // an LSB before any MSB has nothing to complete
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    knobApply(evt.port, msbKey, entry, b, clamp01((((st.msb & 0x7f) << 7) | (evt.val & 0x7f)) / 16383));
  }
  // Shared tail of the absolute path: 7-bit and 14-bit differ only in how `pos` (0..1) was derived.
  function knobApply(port, key, entry, b, pos) {
    const def = b.def;
    if (b.invert) pos = 1 - pos;
    if (def.mixerKey) pos = applyRange(pos, b.min, b.max);   // Live-style Min/Max (% of the throw); Min > Max inverts. tempo.set handles its own min/max (BPM).
    const param = def.curve === "vol" ? volPosToValue(pos, faderFc()) : pos;
    if (b.pickup) {
      const pk = `${port}|${key}|${b === entry.shifted ? "s" : "b"}`;
      let st = pickupState.get(pk);
      if (!st) { st = { engaged: false, lastSent: null }; pickupState.set(pk, st); }
      const cur = knobCurrent(b);
      if (st.engaged && st.lastSent != null && cur != null && Math.abs(cur - st.lastSent) > 0.06) { st.engaged = false; st.lastIn = null; }   // moved elsewhere -> re-pickup (drop the stale crossing reference)
      if (!st.engaged) {
        if (cur == null || !isFinite(cur)) st.engaged = true;                      // nothing to pick up against
        else if (Math.abs(param - cur) <= 0.04) st.engaged = true;                 // reached the app value
        else if (st.lastIn != null && (st.lastIn - cur) * (param - cur) < 0) st.engaged = true;   // crossed it
        st.lastIn = param;
        if (!st.engaged) return;
      }
      st.lastSent = param;
    }
    knobWrite(b, param);
  }
  function runButton(b, on) {
    try { if (b.def.run) b.def.run(A, b, { on }); } catch (e) { console.error("midi action", b.def.id + ":", e.message); }
  }
  function endHold(holdKey, deliverUp) {
    const h = activeHolds.get(holdKey);
    if (!h) return;
    activeHolds.delete(holdKey);
    if (h.timer) clearInterval(h.timer);
    if (deliverUp && !h.b.def.repeat) runButton(h.b, false);   // repeat actions fire per-pulse; plain holds get the release
  }
  // Register a hold-mode press (MIDI and keyboard): endHold FIRST (no orphaned interval); the runaway watchdog clears ITS OWN interval, never endHold.
  function beginHold(holdKey, b) {
    endHold(holdKey, false);
    const def = b.def, h = { b, timer: null, at: Date.now() };
    runButton(b, true);
    if (def.repeat) h.timer = setInterval(() => {
      if (Date.now() - h.at > 60000) { clearInterval(h.timer); if (activeHolds.get(holdKey) === h) activeHolds.delete(holdKey); }   // a CC/key that never sends a release -> cap the runaway, but only retire THIS hold
      else runButton(b, true);
    }, def.repeat);
    activeHolds.set(holdKey, h);
  }
  function runRel(b, t) {
    if (!t) return;
    const def = b.def;
    try {
      if (def.kind === "relative") def.run(A, b, { ticks: t });
      else {   // endless encoder driving an absolute knob target
        const cur = knobCurrent(b);
        const step = isFinite(+b.step) && +b.step > 0 ? +b.step : 0.02;
        knobWrite(b, clamp01((cur != null && isFinite(cur) ? cur : 0.5) + t * step));
      }
    } catch (e) { console.error("midi rel action", def.id + ":", e.message); }
  }
  function accumulateRel(port, key, b, ticks) {
    const rk = `${port}|${key}|${b.mode}`;
    let acc = relAccum.get(rk);
    if (!acc) { acc = { ticks: 0, dir: 0, timer: null, b }; relAccum.set(rk, acc); }
    // A REVERSAL WINS (`lead` actions only): drop the window's stale same-way ticks so a direction change never takes one more step the old way.
    // Right for a cursor, wrong for transport (there the sum is real platter travel).
    if (b.def.lead && acc.dir && (ticks > 0) !== (acc.dir > 0)) {
      acc.ticks = 0;
      if (acc.timer) { clearTimeout(acc.timer); acc.timer = null; }   // ... and let the new direction lead below
    }
    acc.ticks += ticks; acc.b = b;
    // LEADING EDGE (`def.lead`, only for actions that relay to a window, NEVER ones that reach Live): fire the first tick now; the trailing flush still coalesces.
    if (b.def.lead && !acc.timer) { const t = acc.ticks; acc.ticks = 0; if (t) acc.dir = t > 0 ? 1 : -1; runRel(acc.b, t); }
    if (!acc.timer) acc.timer = setTimeout(() => {
      relAccum.delete(rk);
      runRel(acc.b, acc.ticks);
    }, 20);   // coalesce encoder bursts; latest sum wins, bridge stays calm
  }

  // ---- keyboard dispatch: {t:"midi.key", in, down, repeat} from the FOCUSED window (already filtered to bound chords). OS repeat only for keyRepeat actions and knob steps ----
  function onKeyEvent(m) {
    try {
      const p = parseIn(m.in);
      if (!p || p.kind !== "key") return;
      const d = store.devices[KB_PORT];
      if (!d || !d.enabled) return;
      kbLastInAt = Date.now();
      if (managerClients.size) queueMonitor({ port: KB_PORT, kind: "key", ch: 0, num: 0, val: m.down ? 1 : 0, down: !!m.down, key: p.key });
      if (dispatchMuted()) return;   // same rule as hardware: a mapping surface is open (the sending window may not be the one mapping)
      const compiled = deviceCompiled(KB_PORT);
      if (!compiled) return;
      const key = inKey(p), holdKey = `${KB_PORT}|${key}`;
      if (!m.down) { endHold(holdKey, true); return; }   // release: holds get their off; plain presses no-op
      const entry = compiled.byInput.get(key);
      const b = entry && entry.base;
      if (!b || b.none || b.isShift || !b.def) return;
      const def = b.def;
      if (def.kind === "button") {
        if (m.repeat) { if (def.keyRepeat && !activeHolds.has(holdKey)) runButton(b, true); return; }
        if (b.mode === "hold" || def.up) beginHold(holdKey, b);   // def.up (hotcues/cue): the keyup reaches the action; OS auto-repeat stays swallowed
        else runButton(b, true);
        return;
      }
      if (def.kind === "knob") { keyKnob(b, !!m.repeat); return; }
      // relative target on a key: one signed tick per press, repeat keeps stepping; `step` scales it.
      if (def.kind === "relative") {
        const t = (b.mode === "step-" ? -1 : 1) * (b.invert ? -1 : 1);
        try { def.run(A, b, { ticks: t }); } catch (e) { console.error("key rel action", def.id + ":", e.message); }
      }
    } catch (e) { console.error("key dispatch:", e.message); }
  }
  // A key on a knob/fader: values are % OF THE ON-SCREEN CONTROL'S TRAVEL, in position space (on a volume fader "91" is 0 dB).
  function keyKnob(b, isRepeat) {
    const mode = b.mode;
    if (isRepeat && mode !== "step+" && mode !== "step-") return;   // holds repeat steps only; set/toggle fire once per press
    const toPos = (v) => (b.def.curve === "vol" ? volValueToPos(v, faderFc()) : clamp01(v));
    const toVal = (p2) => (b.def.curve === "vol" ? volPosToValue(p2, faderFc()) : p2);
    const pct = (v, dflt) => clamp01((isFinite(+v) ? +v : dflt) / 100);
    if (mode === "set") { knobWrite(b, toVal(pct(b.to, 100))); return; }
    if (mode === "toggle") {
      const a = pct(b.to, 100), a2 = pct(b.alt, 0);
      const cur = knobCurrent(b);
      const curPos = cur != null && isFinite(cur) ? toPos(cur) : null;
      knobWrite(b, toVal(curPos != null && Math.abs(curPos - a) < 0.03 ? a2 : a));   // stateless: at A -> go B, else -> A
      return;
    }
    const step = (isFinite(+b.step) && +b.step > 0 ? +b.step : 2) / 100;
    const dir = mode === "step-" ? -1 : 1;
    const cur = knobCurrent(b);
    const curPos = cur != null && isFinite(cur) ? toPos(cur) : 0.5;
    knobWrite(b, toVal(clamp01(curPos + dir * step)));
  }

  // ---- LED sync (its OWN 8Hz diff pass - installed in init(), NOT the app tick, which stalls when Live idles) ----
  function ledByteFor(t) {
    // Bridge down: LEDs go dark (the snapshot would keep asserting stale state).
    if (core.isLiveConnected && !core.isLiveConnected()) return t.off;
    // Resolve the SHOWN layer strictly by shift state (a `t.base || t.shifted` fallback lit shift-only bindings permanently).
    const b = shiftHeld ? (t.shifted || t.base) : t.base;
    if (!b) return t.off;
    let s = null;
    try { s = b.def.led(A, b); } catch (e) { log("led", b.def.id + ":", e.message); }
    // Blink phase from the wall clock (every address in step); 16 Hz sampling of a 3 Hz blink.
    if (s === "blink") return (Math.floor(Date.now() / BLINK_MS) % 2) ? t.on : t.off;
    return s ? t.on : t.off;
  }
  // ---- LED loopback guard: a port that is both input and output (IAC, loopMIDI, Thru) can echo our LED bytes back as presses = a transport oscillation.
  // Input is never swallowed; the trigger needs THREE DIFFERENT addresses echoing within 2 s (a drum roll can't, a looped snapshot does at once). ----
  const ledSent = new Map();       // `${port}|${ch}.{kind}.{num}` -> { byte, at }
  const ledEcho = new Map();       // port -> { addrs:Set, at }
  const ledLoopback = new Set();   // ports whose LED output is disabled
  const ECHO_MS = 300, ECHO_ADDRS = 3, ECHO_WINDOW_MS = 2000;
  function noteEcho(evt) {
    const key = `${evt.port}|${evt.ch}.${evt.kind}.${evt.num}`;
    const s = ledSent.get(key);
    const now = Date.now();
    if (!s || evt.val !== s.byte || now - s.at > ECHO_MS) return;
    let e = ledEcho.get(evt.port);
    if (!e || now - e.at > ECHO_WINDOW_MS) { e = { addrs: new Set(), at: now }; ledEcho.set(evt.port, e); }
    e.addrs.add(key);
    if (e.addrs.size < ECHO_ADDRS || ledLoopback.has(evt.port)) return;
    ledLoopback.add(evt.port);
    try { ledsOff(evt.port); } catch {}
    console.log(`[midi] "${evt.port}" echoes our LED output back as input (MIDI Thru or a loopback bus) - LED feedback disabled for it`);
    broadcastState();
  }

  function onTick() {
    // The ring meters' on/off decision rides this pass (already runs with MIDI up and re-stats maps). Floating: a failed bridge call must not become an unhandled rejection.
    syncMeters().catch(() => {});
    syncClock().catch(() => {});
    syncVirtualLeds();
    if (pendingLaunch.size) {
      const live = core.getLive();
      for (const [i, ts] of pendingLaunch) if ((live.playing && live.playing[i]) || Date.now() - ts > pendingLaunchMs()) pendingLaunch.delete(i);
    }
    for (const port of Object.keys(store.devices)) {
      const d = store.devices[port];
      if (!d || !d.enabled || !engine.outOpen(port) || ledLoopback.has(port)) continue;
      const compiled = deviceCompiled(port);
      if (!compiled) continue;
      let cache = ledCache.get(port);
      if (!cache) { if (!compiled.leds.size) continue; cache = new Map(); ledCache.set(port, cache); }
      // Darken cached LED addresses the CURRENT compile no longer binds (an in-place unbind never calls ledsOff).
      for (const [okey, ent] of cache) {
        if (compiled.leds.has(okey)) continue;
        if (engine.send(port, [ent.status, ent.num, ent.off])) cache.delete(okey);
      }
      for (const [okey, t] of compiled.leds) {
        const byte = ledByteFor(t);
        const ent = cache.get(okey);
        if (ent && ent.byte === byte) continue;
        const status = (t.out.kind === "note" ? 0x90 : 0xb0) | (t.out.ch - 1);
        if (engine.send(port, [status, t.out.num, byte])) {
          cache.set(okey, { byte, status, num: t.out.num, off: t.off });
          ledSent.set(`${port}|${t.out.ch}.${t.out.kind}.${t.out.num}`, { byte, at: Date.now() });   // loopback guard reference
        }
      }
    }
  }
  // How long a MIDI launch may blink "pending": derived from the grid (SNAP 8 bars at 128 BPM is 15 s).
  function pendingLaunchMs() {
    const live = core.getLive();
    const g = core.quantGridBeats(live.sig || 4);
    return Math.max(5000, (g > 0 ? g * 60000 / (live.tempo || 120) : 0) + 2000);
  }
  function ledsOff(port) {
    // best-effort dark-out; works regardless of the store's enabled flag (called mid-disable/reassign)
    const d = store.devices[port];
    const compiled = d && d.mapping ? compiledFor(d.mapping) : null;
    if (compiled && engine.outOpen(port)) {
      for (const t of compiled.leds.values()) {
        const status = (t.out.kind === "note" ? 0x90 : 0xb0) | (t.out.ch - 1);
        engine.send(port, [status, t.out.num, t.off]);
      }
    }
    ledCache.delete(port);
  }

  // ---- engine ------------------------------------------------------------------------------------
  const engine = createMidiEngine({
    onEvent,
    onPortsChanged: () => broadcastState(),
    onDeviceUp: (name) => { ledCache.delete(name); broadcastState(); },   // fresh snapshot on (re)connect
    onDeviceDown: (name) => { clearDeviceState(name); broadcastState(); },
    midiLib: core.midiLib,   // undefined in production (engine loads @julusian/midi); tests inject a fake Input/Output backend
  });
  function clearDeviceState(port) {
    ledCache.delete(port);
    ledLoopback.delete(port); ledEcho.delete(port);              // re-arm the loopback guard: a replug/reassign deserves a fresh try
    for (const k of [...ledSent.keys()]) if (k.startsWith(port + "|")) ledSent.delete(k);
    for (const k of [...relAccum.keys()]) if (k.startsWith(port + "|")) { const a = relAccum.get(k); if (a && a.timer) clearTimeout(a.timer); relAccum.delete(k); }   // a half-accumulated encoder burst must not flush into the NEW map
    // the encoder watcher's samples and verdict are cleared together
    for (const k of [...encWatch.keys()]) if (k.startsWith(port + "|")) encWatch.delete(k);
    for (const k of [...encMismatch.keys()]) if (k.startsWith(port + "|")) encMismatch.delete(k);
    for (const k of [...activeHolds.keys()]) if (k.startsWith(port + "|")) endHold(k, false);
    for (const k of [...ccButtonLast.keys()]) if (k.startsWith(port + "|")) ccButtonLast.delete(k);
    for (const k of [...pickupState.keys()]) if (k.startsWith(port + "|")) pickupState.delete(k);
    if (shiftOwner && shiftOwner.startsWith(port + "|")) { shiftHeld = false; shiftOwner = null; }   // shift can't stick when its device goes away
  }

  // ---- manager clients / monitor -----------------------------------------------------------------
  const managerClients = new Set();
  // HAND EDITS REACH AN OPEN MANAGER: broadcast when a map file changed under us (only while a manager is open).
  let mapWatch = null; const mapSeen = new Map();
  const mapsInPlay = () => new Set(Object.values(store.devices).filter((d) => d && d.mapping && !isBuiltin(d.mapping)).map((d) => d.mapping));
  function startMapWatch() {
    if (mapWatch) return;
    mapSeen.clear();
    for (const f of mapsInPlay()) mapSeen.set(f, mapMtime(f));
    mapWatch = setInterval(() => {
      let moved = false;
      const now = mapsInPlay();
      for (const f of now) {
        const mt = mapMtime(f);
        if (mapSeen.get(f) !== mt) { mapSeen.set(f, mt); invalidateMap(f); moved = true; }   // explicit: compiledFor's re-stat is throttled
      }
      for (const f of [...mapSeen.keys()]) if (!now.has(f)) { mapSeen.delete(f); moved = true; }
      if (moved) broadcastState();
    }, FRESH_MS);
    mapWatch.unref?.();
  }
  function stopMapWatch() { if (mapWatch) { clearInterval(mapWatch); mapWatch = null; } mapSeen.clear(); }
  // A HOISTED DECLARATION: writeMap far above calls it before this line runs (a const would be in TDZ).
  function noteMapWritten(file) { if (mapWatch && mapSeen.has(file)) mapSeen.set(file, mapMtime(file)); }
  let monitorBuf = [], monitorTimer = null;
  function queueMonitor(evt) {
    monitorBuf.push({ port: evt.port, kind: evt.kind, ch: evt.ch, num: evt.num, val: evt.val, down: evt.down, key: evt.key });
    if (monitorBuf.length > 40) monitorBuf = monitorBuf.slice(-40);
    if (!monitorTimer) monitorTimer = setTimeout(() => {
      monitorTimer = null;
      const batch = monitorBuf; monitorBuf = [];
      const msg = JSON.stringify({ t: "midi.event", events: batch });
      for (const ws of managerClients) { try { ws.send(msg); } catch {} }
    }, 100);
  }

  // Runtime warnings (encoder type, LED loop) come from what the hardware did; listed first.
  function runtimeWarnings(port) {
    const out = [];
    if (ledLoopback.has(port)) out.push("This port echoes our LED output back as input (MIDI Thru or a loopback bus) - LED feedback is switched off for it to stop a feedback loop.");
    for (const [k, msg] of encMismatch) if (k.startsWith(port + "|")) out.push(msg);
    return out;
  }
  function stateObj() {
    const devices = engine.status().map((s) => {
      const d = store.devices[s.name] || {};
      const compiled = d.enabled && d.mapping ? compiledFor(d.mapping) : null;
      return { ...s, enabled: !!d.enabled, mapping: d.mapping || null,
        mapMtime: d.mapping ? mapMtime(d.mapping) : 0,   // an OPEN manager refetches when this moves
        mapName: compiled && compiled.raw ? compiled.raw.name : null,
        mapError: compiled ? compiled.error || null : null,
        bound: compiled ? compiled.count : 0,
        warnings: [...runtimeWarnings(s.name), ...(compiled ? compiled.warnings : [])].slice(0, 12) };
    });
    // the Keyboard device rides the list LAST, present even without the native MIDI lib
    const kd = store.devices[KB_PORT] || {};
    const kc = kd.enabled && kd.mapping ? compiledFor(kd.mapping) : null;
    devices.push({ name: KB_PORT, virtual: true, present: true, inOpen: !!kd.enabled, outOpen: false,
      error: null, lastInAt: kbLastInAt, lastOutAt: 0,
      enabled: !!kd.enabled, mapping: kd.mapping || null,
      mapMtime: kd.mapping ? mapMtime(kd.mapping) : 0,
      mapName: kc && kc.raw ? kc.raw.name : null,
      mapError: kc ? kc.error || null : null,
      bound: kc ? kc.count : 0,
      warnings: kc ? kc.warnings.slice(0, 12) : [] });
    return { t: "midi.state", available: engine.available, reason: engine.available ? null : engine.reason,
      devices, maps: listMaps(), learning: !!learn, learnId: learn ? learn.id : null, shift: shiftHeld,
      muted: dispatchMuted() };   // hardware + keys are monitored but not dispatched while a mapping surface is open
  }
  function broadcastState() {
    if (managerClients.size) {
      const msg = JSON.stringify(stateObj());
      for (const ws of managerClients) { try { ws.send(msg); } catch {} }
    }
    pushKeys();   // every state change is a chance the keyboard chord set changed (bind/assign/enable/...)
  }

  // ---- mapping edits (bind/unbind keep unknown keys + file order intact) --------------------------
  function editMap(file, fn) {
    if (isBuiltin(file)) throw new Error("built-in mappings are read-only - duplicate it first");
    const { raw, error } = readMap(file);
    if (error) throw new Error(error);
    fn(raw);
    writeMap(file, raw);
    invalidateMap(file);
    broadcastState();
  }
  const KNOWN_OPT_KEYS = ["mode", "pickup", "invert", "bars", "step", "min", "max", "fire", "q", "led", "to", "alt",
    "lsb",                                  // 14-bit absolute: the CC carrying the low 7 bits (this control's `in` is the MSB)
    "ticksPerRev", "rpm", "sens", "lock",   // jog wheels (ticksPerRev/rpm/sens) + seek (lock = the needle-lock gate)
    "accel", "bend"];                       // nudge: encoder acceleration (opt-in) + the hold buttons' % bend
  function applyOpts(target, m) {
    for (const k of KNOWN_OPT_KEYS) {
      if (m[k] === undefined) continue;
      if (m[k] === null) delete target[k]; else target[k] = m[k];
    }
  }
  // Actions with a "bars" param can be bound several times; identity = (action, bars), so learning a 2-bar pad never steals the 1-bar one.
  const barsIdentity = (doId) => { const d = registry.get(doId); return !!(d && (d.params || []).includes("bars")); };
  const barsKey = (v, doId) => clampBars(v, (registry.get(doId) || {}).barsDefault || 4);   // an unset `bars` = the action's default, as at runtime
  function bindAction(m) {
    // m: { file, in, do, shift?, ...opts }. Moves the action if it was bound elsewhere on the same layer.
    const p = parseIn(m.in); if (!p) throw new Error("bad input " + m.in);
    const doId = String(m.do || ""); if (doId !== "none" && doId !== "shift" && !registry.has(doId)) throw new Error("unknown action " + doId);
    const byBars = barsIdentity(doId);
    editMap(m.file, (raw) => {
      const layerShift = !!m.shift;
      // MOVE vs EDIT: binding to a NEW control moves the action off its old one; if this exact address already carries it on this layer, it is an EDIT: touch nothing else
      // (else a Sensitivity tweak swept the DDJ-400's other jog bindings out of the file).
      const already = raw.controls.some((c2) => {
        if (!c2 || typeof c2 !== "object") return false;
        const cp = parseIn(c2.in);
        if (!cp || inKey(cp) !== inKey(p)) return false;
        return layerShift ? !!(c2.shift && c2.shift.do === doId) : c2.do === doId;
      });
      for (let idx = already ? -1 : raw.controls.length - 1; idx >= 0; idx--) {   // unbind this action (same layer, same bars-identity) from its previous control
        const c = raw.controls[idx];
        if (!c || typeof c !== "object") continue;
        const cp = parseIn(c.in);
        const sameIn = !!cp && inKey(cp) === inKey(p);
        if (!layerShift && c.do === doId && !sameIn && (!byBars || barsKey(c.bars, doId) === barsKey(m.bars, doId))) {
          if (c.shift || c.meter != null) { c.do = "none"; KNOWN_OPT_KEYS.forEach((k) => delete c[k]); } else raw.controls.splice(idx, 1);
        } else if (layerShift && c.shift && c.shift.do === doId && !sameIn && (!byBars || barsKey(c.shift.bars !== undefined ? c.shift.bars : c.bars, doId) === barsKey(m.bars, doId))) {
          delete c.shift;
          if (c.do === "none" && c.meter == null) raw.controls.splice(idx, 1);
        }
      }
      let c = raw.controls.find((c2) => c2 && typeof c2 === "object" && parseIn(c2.in) && inKey(parseIn(c2.in)) === inKey(p));
      if (!c) { c = { in: p.kind === "key" ? String(m.in) : `ch${p.ch}.${p.kind}.${p.num}` }; if (layerShift) c.do = "none"; raw.controls.push(c); }   // keys keep the client's pretty form (key.shift+KeyW)
      if (layerShift) { c.shift = (c.shift && typeof c.shift === "object") ? c.shift : {}; c.shift.do = doId; applyOpts(c.shift, m); }
      else { c.do = doId; applyOpts(c, m); }
    });
  }
  function unbindAction(m) {
    // m: { file, do, shift?, bars?, in? }: remove this action's binding(s) on that layer; `bars` = that size only; `in` = only that control (per-chip "x").
    const byBars = m.bars !== undefined && barsIdentity(String(m.do || ""));
    const only = m.in ? parseIn(m.in) : null;
    editMap(m.file, (raw) => {
      for (let idx = raw.controls.length - 1; idx >= 0; idx--) {
        const c = raw.controls[idx];
        if (!c || typeof c !== "object") continue;
        if (only) { const cp = parseIn(c.in); if (!cp || inKey(cp) !== inKey(only)) continue; }
        if (!m.shift && c.do === m.do && (!byBars || barsKey(c.bars, m.do) === barsKey(m.bars, m.do))) {
          if (c.shift || c.meter != null) { c.do = "none"; KNOWN_OPT_KEYS.forEach((k) => delete c[k]); } else raw.controls.splice(idx, 1);
        } else if (m.shift && c.shift && c.shift.do === m.do && (!byBars || barsKey(c.shift.bars !== undefined ? c.shift.bars : c.bars, m.do) === barsKey(m.bars, m.do))) {
          delete c.shift;
          if (c.do === "none" && !c.shift && c.meter == null) raw.controls.splice(idx, 1);
        }
      }
    });
  }

  // ---- WS + HTTP handlers --------------------------------------------------------------------------
  async function handleMessage(m, ws) {
    try {
      switch (m.t) {
        case "midi.hello": {
          const wasOpen = managerClients.size > 0;
          managerClients.add(ws);
          if (!wasOpen) quiesceDispatch();   // dispatch is now muted (mapping surface open) - nothing may stay engaged across it
          startMapWatch();
          engine.setPollFast(true); engine.rescan();
          try { ws.send(JSON.stringify(stateObj())); } catch {}
          break;
        }
        case "midi.bye": managerClients.delete(ws); if (!managerClients.size) { engine.setPollFast(false); cancelLearn(); stopMapWatch(); } break;
        case "midi.refresh": engine.rescan(); broadcastState(); break;
        case "midi.enable": setDeviceEnabled(String(m.port || ""), !!m.on); break;
        case "midi.assign": {
          const port = String(m.port || ""); if (!store.devices[port]) store.devices[port] = {};
          ledsOff(port);          // dark out the OLD map's LEDs before switching (their addresses may not exist in the new one)
          clearDeviceState(port); // holds / pickup reference points / CC edges belong to the old map
          store.devices[port].mapping = m.file ? String(m.file) : null;
          saveStore(); broadcastState(); break;
        }
        case "midi.learn": if (m.arm) armLearn(m.port ? String(m.port) : null, m.id ? String(m.id) : null); else cancelLearn(); broadcastState(); break;
        case "midi.bind": bindAction(m); break;
        case "midi.unbind": unbindAction(m); break;
        case "midi.kbhello": kbClients.add(ws); try { ws.send(JSON.stringify(kbKeysMsg())); } catch {} break;   // app window registers for chord-set pushes
        case "midi.key": onKeyEvent(m); break;                                                                  // a key chord from the focused window
      }
    } catch (e) {
      console.error("midi message:", m && m.t, e.message);
      try { ws.send(JSON.stringify({ t: "midi.error", msg: e.message })); } catch {}
    }
  }
  function setDeviceEnabled(port, on) {
    if (!port) return;
    if (learn && learn.port === port && !on) { cancelLearn(); }   // disabling the armed device kills the learn - say so, do not leave the panel waiting forever
    if (port === KB_PORT) {
      // the keyboard shortcuts on/off toggle: no hardware to open/close, no LEDs to dark out
      const k = store.devices[KB_PORT] = store.devices[KB_PORT] || {};
      k.enabled = on;
      if (on && !k.mapping) k.mapping = seedKbMap();   // map was deleted -> re-seed the defaults
      if (!on) for (const hk of [...activeHolds.keys()]) if (hk.startsWith(KB_PORT + "|")) endHold(hk, false);
      saveStore();
      broadcastState();
      return;
    }
    const d = store.devices[port] = store.devices[port] || {};
    d.enabled = on;
    if (on && !d.mapping) {
      // first enable: prefer a map whose device.match matches this port, else start a fresh one named after it
      let pick = null;
      for (const mm of listMaps()) {
        if (mm.error) continue;
        const { raw } = readMap(mm.file);
        const match = raw && raw.device && raw.device.match;
        if (match && port.toLowerCase().includes(String(match).toLowerCase())) { pick = mm.file; break; }
      }
      // A MATCHED BUILT-IN IS COPIED, NOT ASSIGNED (built-ins are read-only): seed an editable copy like seedKbMap.
      if (pick && isBuiltin(pick)) {
        const src = readMap(pick);
        if (!src.error) { const file = slugFile(port); writeMap(file, { ...src.raw, name: port }); pick = file; }
        else pick = null;
      }
      if (!pick) {
        const file = slugFile(port);
        writeMap(file, { format: FORMAT, name: port, author: "", device: { match: port }, controls: [] });
        pick = file;
      }
      d.mapping = pick;
    }
    saveStore();
    if (on) engine.setEnabled(port, true);
    else { ledsOff(port); clockStopPort(port); engine.setEnabled(port, false); clearDeviceState(port); }
    broadcastState();
  }

  function readBody(req, cb) {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on("end", () => cb(body));
  }
  const sendJson = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };
  function handleHttp(req, res) {
    const u = new URL(req.url, "http://localhost");
    const route = u.pathname;
    try {
      if (route === "/api/midi/state") return sendJson(res, 200, stateObj());
      if (route === "/api/midi/actions") return sendJson(res, 200, { actions: buildCatalog(MAX_DECKS), maxDecks: MAX_DECKS });
      if (route === "/api/midi/map" && req.method === "GET") {
        const file = u.searchParams.get("file") || "";
        const { raw, error } = readMap(file);
        return error ? sendJson(res, 404, { error }) : sendJson(res, 200, { file, map: raw, mtime: mapMtime(file), compiled: summarize(file) });
      }
      if (route === "/api/midi/map" && (req.method === "PUT" || req.method === "POST")) {
        const file = u.searchParams.get("file") || "";
        return readBody(req, (body) => {
          try {
            const raw = JSON.parse(body);
            if (raw.format !== FORMAT) return sendJson(res, 400, { error: `format must be "${FORMAT}"` });
            if (!Array.isArray(raw.controls)) return sendJson(res, 400, { error: "controls must be an array" });
            writeMap(file, raw); invalidateMap(file); broadcastState();
            sendJson(res, 200, { ok: true, compiled: summarize(file) });
          } catch (e) { sendJson(res, 400, { error: e.message }); }
        });
      }
      if (route === "/api/midi/map/new" && req.method === "POST") {
        return readBody(req, (body) => {
          try {
            const m = body ? JSON.parse(body) : {};
            let raw = { format: FORMAT, name: String(m.name || "New mapping"), author: "", device: { match: "" }, controls: [] };
            if (m.from) { const src = readMap(String(m.from)); if (src.error) return sendJson(res, 404, { error: src.error }); raw = src.raw; raw.name = String(m.name || raw.name + " copy"); }
            const file = slugFile(raw.name);
            writeMap(file, raw); broadcastState();
            sendJson(res, 200, { ok: true, file });
          } catch (e) { sendJson(res, 400, { error: e.message }); }
        });
      }
      if (route === "/api/midi/map/delete" && req.method === "POST") {
        return readBody(req, (body) => {
          try {
            const m = JSON.parse(body || "{}"), file = String(m.file || "");
            if (isBuiltin(file)) return sendJson(res, 400, { error: "built-in mappings cannot be deleted" });
            const abs = mapAbsPath(file); if (!abs) return sendJson(res, 400, { error: "bad file name" });
            try { fs.unlinkSync(abs); } catch {}
            invalidateMap(file);
            // Dark out BEFORE dropping the assignment (with mapping null the diff pass bails before its darken sweep).
            for (const port of Object.keys(store.devices)) {
              const d = store.devices[port];
              if (!d || d.mapping !== file) continue;
              try { ledsOff(port); } catch {}
              d.mapping = null;
            }
            saveStore(); broadcastState();
            sendJson(res, 200, { ok: true });
          } catch (e) { sendJson(res, 400, { error: e.message }); }
        });
      }
      if (route === "/api/midi/map/export") {
        const file = u.searchParams.get("file") || "";
        const { raw, error } = readMap(file);
        if (error) return sendJson(res, 404, { error });
        const dl = (safeBase(isBuiltin(file) ? file.slice(8) : file) || "mapping.json").replace(/\.json$/, "") + ".djwf-midi.json";
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "content-disposition": `attachment; filename="${dl}"` });
        return res.end(JSON.stringify(raw, null, 2));
      }
      if (route === "/api/midi/import" && req.method === "POST") {
        return readBody(req, (body) => {
          try {
            const raw = JSON.parse(body);
            if (raw.format !== FORMAT) return sendJson(res, 400, { error: `not a ${FORMAT} mapping file` });
            if (!Array.isArray(raw.controls)) return sendJson(res, 400, { error: "controls must be an array" });
            const file = slugFile(raw.name || "imported");
            writeMap(file, raw); broadcastState();
            sendJson(res, 200, { ok: true, file, name: raw.name || file });
          } catch (e) { sendJson(res, 400, { error: "invalid mapping: " + e.message }); }
        });
      }
      sendJson(res, 404, { error: "unknown midi endpoint" });
    } catch (e) { sendJson(res, 500, { error: e.message }); }
  }
  function summarize(file) {
    const c = compiledFor(file);
    return c ? { count: c.count, meters: c.meters ? c.meters.size : 0, clock: c.clock || null, warnings: c.warnings, error: c.error || null } : null;
  }

  // ---- lifecycle -----------------------------------------------------------------------------------
  let ledTimer = null, kbTimer = null;

  // ---- OPTIONAL ring level meters (midi-meters.js): SELF-ACTIVATING when an enabled device's map declares a `meter`; dynamically imported, fully guarded.
  // Own timer and send path, kept OUT of `ledSent` (a stream would trip the loopback guard). ----
  let meters = null;                    // the running runtime, or null
  let metersBusy = false;               // start/stop is async (holdMeters awaits the bridge) - one at a time
  let meterCache = { src: [], targets: [] };
  // Every metered address across enabled devices, cached on COMPILE IDENTITY.
  function meterTargets() {
    const src = [];
    for (const port of Object.keys(store.devices)) {
      if (port === KB_PORT) continue;
      const c = deviceCompiled(port);
      if (c && c.meters && c.meters.size) src.push(port, c);
    }
    if (src.length === meterCache.src.length && src.every((v, i) => meterCache.src[i] === v)) return meterCache.targets;
    const targets = [];
    for (let i = 0; i < src.length; i += 2)
      for (const m of src[i + 1].meters.values())
        targets.push({ port: src[i], ch: m.out.ch, cc: m.out.num, target: m.target, peekMs: m.peekMs != null ? m.peekMs : DEFAULT_PEEK_MS });
    meterCache = { src, targets };
    return targets;
  }
  // Bring the runtime up or down to match; called from the LED pass and every state change.
  async function syncMeters() {
    if (metersBusy) return;
    // The demo drives the map's own metered rings from a synthetic level; no meter declared = nothing to demo.
    const want = meterTargets().length > 0;
    if (want === !!meters) return;
    metersBusy = true;
    try {
      const mx = core.mixer;
      if (want) {
        if (!METERS_DEMO && !(mx && mx.holdMeters)) { console.log("[midi-meters] the mixer module is off - no levels to show (DJ_MIXER=0?)"); return; }
        const mod = await import("./midi-meters.js");
        meters = mod.createMeters({
          getTargets: meterTargets,
          getMeters: () => (mx && mx.getMeters ? mx.getMeters() : null),
          isLiveUp: () => (core.isLiveConnected ? core.isLiveConnected() : true),
          send: (port, bytes) => engine.send(port, bytes),
          canSend: (port) => engine.outOpen(port) && !ledLoopback.has(port),
          log: (...a) => console.log("[midi-meters]", ...a),
          demo: METERS_DEMO,
        });
        if (!METERS_DEMO) await mx.holdMeters(true).catch(() => {});   // attach output_meter_* headlessly (mono, playing decks only)
        meters.start();
        console.log(`[midi-meters] on:${METERS_DEMO ? " [DEMO]" : ""} ${meterTargets().map((t) => `"${t.port}" ch${t.ch}.cc${t.cc}=${t.target}`).join(" ")}`);
      } else {
        try { meters.stop(); } catch {}                                // darks every ring it was driving
        meters = null;
        if (mx && mx.holdMeters) await mx.holdMeters(false).catch(() => {});   // release the headless bridge listeners
        console.log("[midi-meters] off (no mapping declares a meter)");
      }
    } catch (e) { meters = null; console.error("[midi-meters] disabled:", e && e.message); }
    finally { metersBusy = false; }
  }

  // ---- OPTIONAL MIDI clock out (midi-clock.js): self-activating like the meters; RESTARTED on a target-set change (a fresh bar anchor). State lives above for `A`. ----
  function clockTargets() {
    const src = [];
    for (const port of Object.keys(store.devices)) {
      if (port === KB_PORT) continue;
      const d = store.devices[port];
      if (!d || !d.enabled) continue;
      const c = deviceCompiled(port);
      if (c && c.clock) src.push(port, c);
    }
    if (src.length === clockCache.src.length && src.every((v, i) => clockCache.src[i] === v)) return clockCache.targets;
    const targets = [];
    for (let i = 0; i < src.length; i += 2) targets.push({ port: src[i], transport: !!src[i + 1].clock.transport });
    clockCache = { src, targets };
    return targets;
  }
  // A device on its way OUT gets its Stop while the port is still OPEN (setDeviceEnabled closes it on the same line).
  function clockStopPort(port) {
    if (!clock || !clockStopByte) return;
    // Only Stop a transport WE started (a free-running slave may run its own sequencer).
    if (clock.mode() !== "locked" && !clock.pending()) return;
    const t = clockNow.find((x) => x.port === port);
    if (t && t.transport && engine.outOpen(port)) engine.send(port, [clockStopByte]);
  }
  async function syncClock() {
    if (clockBusy || midiDown) return;
    const targets = clockTargets();
    const want = targets.length > 0;
    const key = targets.map((t) => `${t.port}|${t.transport ? 1 : 0}`).join("\n");
    if (want === !!clock && (!clock || clock._key === key)) return;
    clockBusy = true;
    try {
      // STOP FIRST while `clockNow` still names the OLD targets, so a device that just left gets its Stop.
      if (clock) { try { clock.stop(); } catch {} clock = null; console.log("[midi-clock] off"); }
      clockNow = targets;
      if (want) {
        const mod = await import("./midi-clock.js");
        if (midiDown) { clockNow = []; return; }   // shutdown landed while the import was in flight
        clockStopByte = mod.MSG_STOP;
        clock = mod.createClock({
          // The pulse path reads THIS ARRAY only (never store.devices / compiledFor: no stat or compile inside a sub-ms wake). syncClock refreshes it.
          getTargets: () => clockNow,
          getLive: () => core.getLive(),
          isLiveUp: () => (core.isLiveConnected ? core.isLiveConnected() : true),
          getSongTime: () => core.getSongTime(),
          send: (port, bytes) => engine.send(port, bytes),
          // ledLoopback ports not excluded: 0xF8 parses to null in parseBytes, so a looped clock byte dispatches nothing.
          canSend: (port) => engine.outOpen(port),
          log: (...a) => console.log("[midi-clock]", ...a),
        });
        clock._key = key;
        clock.start();
        console.log(`[midi-clock] on: ${targets.map((t) => `"${t.port}"${t.transport ? "" : " (no transport)"}`).join(" ")}`);
      }
    } catch (e) { clock = null; console.error("[midi-clock] disabled:", e && e.message); }
    finally { clockBusy = false; }
  }
  async function init() {
    djwDevices.start(() => core.getDeckCtx());
    // keyboard watcher runs regardless of MIDI hardware (hand edits hot-reload in ~2 s)
    kbTimer = setInterval(pushKeys, 2000);
    if (kbTimer.unref) kbTimer.unref();
    const ok = await engine.init();
    if (!ok) { console.log("[midi] hardware unavailable:", engine.reason, "- keyboard shortcuts still active"); return; }
    let enabled = 0;
    for (const [port, d] of Object.entries(store.devices)) if (d && d.enabled && port !== KB_PORT) { engine.setEnabled(port, true); enabled++; if (d.mapping) compiledFor(d.mapping); }
    // LED sync on its OWN cadence (the app tick only flows while Live feeds positions).
    ledTimer = setInterval(onTick, LED_MS);
    if (ledTimer.unref) ledTimer.unref();
    console.log(`[midi] engine up (${enabled} device${enabled === 1 ? "" : "s"} enabled)`);
    await syncMeters();
    await syncClock();
  }
  function onClientDisconnect(ws) {
    managerClients.delete(ws);
    kbClients.delete(ws);
    // A window can vanish WITHOUT a keyup (Cmd+R keeps OS focus): release every keyboard hold. MIDI holds are left alone.
    for (const hk of [...activeHolds.keys()]) if (hk.startsWith(KB_PORT + "|")) endHold(hk, true);
    if (!managerClients.size) { engine.setPollFast(false); cancelLearn(); stopMapWatch(); }
  }
  function shutdown() {
    midiDown = true;   // an in-flight syncClock must not start a runtime behind us, onto ports about to close
    flushSave();   // a bind/enable edit in the last 250 ms before quit
    if (ledTimer) { clearInterval(ledTimer); ledTimer = null; }
    if (kbTimer) { clearInterval(kbTimer); kbTimer = null; }
    stopMapWatch();
    if (meters) { try { meters.stop(); } catch {} meters = null; }   // dark the rings BEFORE the ports close: a frozen meter reads as a hung app
    if (clock) { try { clock.stop(); } catch {} clock = null; }   // leave the slave STOPPED, never orphaned mid-play, before the ports close
    // .enabled read INSIDE the try: a null entry used to throw before engine.shutdown(), leaving LEDs lit and ports open.
    for (const port of Object.keys(store.devices)) { try { if (store.devices[port] && store.devices[port].enabled && port !== KB_PORT) ledsOff(port); } catch {} }
    for (const k of [...activeHolds.keys()]) endHold(k, false);
    darkVirtual();
    djwDevices.stop();
    engine.shutdown();
  }

  return { handleMessage, handleHttp, onClientDisconnect, init, shutdown, onTick };   // onTick = the LED-sync diff pass (self-scheduled in init(); exposed so it's drivable in tests)
}
