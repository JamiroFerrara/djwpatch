// midi-engine.js - hardware MIDI I/O for the MIDI mapping system.
// Owns ports only: enumeration, hot-plug polling, open/close, byte parsing, send.
// Mapping/dispatch/LED logic live in server-midi.js; this file never touches Live.
// @julusian/midi is loaded lazily so a missing native prebuild degrades to
// "MIDI unavailable" instead of crashing the server (it is the app's only native dep).

let midiLib = null;
let midiLibError = null;
let midiLibTried = false;

export async function loadMidiLib() {
  if (midiLibTried) return midiLib;
  midiLibTried = true;
  try {
    const mod = await import("@julusian/midi");
    midiLib = mod.default || mod;
  } catch (e) {
    midiLibError = e && e.message ? e.message : String(e);
    midiLib = null;
  }
  return midiLib;
}

export function midiUnavailableReason() {
  return midiLib ? null : (midiLibError || "not loaded");
}

const POLL_FAST_MS = 2000;
const POLL_IDLE_MS = 10000;

export function createMidiEngine(opts = {}) {
  const debug = !!process.env.DJ_MIDI_DEBUG || !!opts.debug;
  const log = (...a) => { if (debug) console.log("[midi]", ...a); };
  const onEvent = opts.onEvent || (() => {});
  const onPortsChanged = opts.onPortsChanged || (() => {});
  const onDeviceUp = opts.onDeviceUp || (() => {});     // input opened (device ready) -> LED snapshot etc.
  const onDeviceDown = opts.onDeviceDown || (() => {});
  // The MIDI backend: normally the lazily-loaded @julusian/midi (set in init()), but a caller can INJECT one
  // (opts.midiLib) - the unit tests pass a fake Input/Output so the whole parse -> onEvent -> send pipeline runs
  // with no hardware. When injected it's live immediately (available before init()).
  let lib = opts.midiLib || null;

  // portName -> { name, wantOpen, input, output, inOpen, outOpen, error, lastInAt, lastOutAt }
  const devices = new Map();
  let lastPorts = { inputs: [], outputs: [] };   // last enumeration (tick cadence) - cheap reads between polls
  let lastPortsKey = "";
  let pollTimer = null;
  let pollMs = POLL_IDLE_MS;
  let fastMode = false;      // manager open -> poll even with nothing enabled (the device list must be live)
  let scannedOnce = false;   // has listPorts run at least once? distinguishes a REAL empty result from "never scanned"
  let shutdownFlag = false;

  // destroy() (not just closePort) disposes the native RtMidi client; without it the throwaway
  // probes below linger until GC on an otherwise-idle server (CoreMIDI/WinMM handle churn).
  function dispose(p) { if (!p) return; try { p.destroy ? p.destroy() : p.closePort(); } catch {} }

  // CoreMIDI clients only see ports that existed when the client was created,
  // so enumeration must use throwaway probe instances every scan.
  function listPorts() {
    if (!lib) return { inputs: [], outputs: [] };
    const inputs = [], outputs = [];
    let pi = null, po = null;
    try {
      pi = new lib.Input();
      for (let i = 0; i < pi.getPortCount(); i++) inputs.push(pi.getPortName(i));
      po = new lib.Output();
      for (let i = 0; i < po.getPortCount(); i++) outputs.push(po.getPortName(i));
    } catch (e) {
      log("listPorts failed:", e.message);
    }
    dispose(pi); dispose(po);
    scannedOnce = true;
    lastPorts = { inputs, outputs };   // cache EVERY probe so status() (which trusts the cache after the first probe) never returns a stale-empty list when tick() hasn't run (nothing enabled). tick() still owns lastPortsKey/onPortsChanged.
    return lastPorts;
  }

  function dev(name) {
    let d = devices.get(name);
    if (!d) {
      d = { name, wantOpen: false, input: null, output: null, inOpen: false, outOpen: false, error: null, lastInAt: 0, lastOutAt: 0 };
      devices.set(name, d);
    }
    return d;
  }

  function parseBytes(bytes) {
    if (!bytes || bytes.length < 2) return null;
    const st = bytes[0] & 0xf0;
    const ch = (bytes[0] & 0x0f) + 1;
    if (st === 0x90) {
      const vel = bytes[2] || 0;
      return { kind: "note", ch, num: bytes[1], val: vel, down: vel > 0 };
    }
    if (st === 0x80) return { kind: "note", ch, num: bytes[1], val: 0, down: false };
    if (st === 0xb0) return { kind: "cc", ch, num: bytes[1], val: bytes[2] || 0 };
    // Pitch bend / aftertouch / program change / sysex are dropped ON PURPOSE, not pending. Surveyed the
    // DJ hardware (Pioneer DDJ/XDJ, Denon MC, Numark, Reloop, Traktor Kontrol) against their official MIDI
    // charts + Mixxx's mappings: none of it sends pitch bend. High-resolution DJ controls are 14-bit CC
    // PAIRS instead (Pioneer runs every fader/EQ/jog-adjacent analog control that way) - see `lsb` in
    // server-midi.js. The only pitch-bend DJ gear found was a modded Vestax VCI-100 firmware. If a device
    // ever needs it, add it here - the value domain downstream is already a normalized float.
    return null;
  }

  function openDevice(d, ports) {
    if (!lib || d.inOpen) return;
    const inIdx = ports.inputs.indexOf(d.name);
    if (inIdx < 0) return; // not present right now; poll will retry
    let input = null;
    try {
      input = new lib.Input();
      input.on("message", (_delta, msg) => {
        try {
          d.lastInAt = Date.now();
          const evt = parseBytes(msg);
          if (!evt) return;
          evt.port = d.name;
          if (debug) log("in ", d.name, evt.kind, "ch" + evt.ch, evt.num, "=", evt.val);
          onEvent(evt);
        } catch (e) {
          log("event handler error:", e.message);
        }
      });
      input.openPort(inIdx);
      d.input = input;
      d.inOpen = true;
      d.error = null;
      log("opened input:", d.name);
      try { onDeviceUp(d.name); } catch {}
    } catch (e) {
      d.error = "open failed: " + (e.message || e) + " (in use by another app?)";
      d.inOpen = false;
      dispose(input);
      d.input = null;
      log("open input failed:", d.name, e.message);
    }
    // Same-named output = the device's LED/feedback port; open when available.
    openOutput(d, ports);
  }

  // Separate from openDevice so tick() can (re)try a late-appearing LED port while the input stays open.
  function openOutput(d, ports) {
    if (!lib || !d.inOpen || d.outOpen) return;
    const outIdx = ports.outputs.indexOf(d.name);
    if (outIdx < 0) return;
    let output = null;
    try {
      output = new lib.Output();
      output.openPort(outIdx);
      d.output = output;
      d.outOpen = true;
      log("opened output:", d.name);
    } catch (e) {
      dispose(output);
      d.output = null;
      d.outOpen = false;
      log("open output failed:", d.name, e.message);
    }
  }

  function closeDevice(d, reason) {
    dispose(d.input);
    dispose(d.output);
    d.input = null; d.output = null;
    const was = d.inOpen || d.outOpen;
    d.inOpen = false; d.outOpen = false;
    if (reason) d.error = reason;
    if (was) { log("closed:", d.name, reason || ""); try { onDeviceDown(d.name); } catch {} }
  }

  function tick() {
    if (shutdownFlag || !lib) return;
    // true zero-cost idle: nothing enabled and no manager open -> no probe clients, no native churn
    let anyWanted = false;
    for (const d of devices.values()) if (d.wantOpen) { anyWanted = true; break; }
    if (!anyWanted && !fastMode) return;
    const ports = listPorts();
    lastPorts = ports;
    const key = ports.inputs.join("\n") + "|" + ports.outputs.join("\n");
    for (const d of devices.values()) {
      if (!d.wantOpen) continue;
      if (d.inOpen && !ports.inputs.includes(d.name)) closeDevice(d, "disconnected");
      if (!d.inOpen) openDevice(d, ports);
      else if (!d.outOpen) openOutput(d, ports);   // input alive but LED port not yet (e.g. output appeared after replug)
    }
    if (key !== lastPortsKey) {
      lastPortsKey = key;
      try { onPortsChanged(ports); } catch {}
    }
  }

  function schedule() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(tick, pollMs);
    if (pollTimer.unref) pollTimer.unref();
  }

  return {
    get available() { return !!lib; },
    get reason() { return lib ? null : midiUnavailableReason(); },

    async init() {
      lib = opts.midiLib || await loadMidiLib();   // injected backend wins; else the real @julusian/midi
      if (lib) { tick(); schedule(); }
      return !!lib;
    },

    listPorts,

    setEnabled(name, on) {
      const d = dev(name);
      d.wantOpen = !!on;
      if (on) { d.error = null; tick(); }
      else closeDevice(d, null);
      return d;
    },

    setPollFast(fast) {
      fastMode = !!fast;
      const ms = fast ? POLL_FAST_MS : POLL_IDLE_MS;
      if (ms !== pollMs) { pollMs = ms; schedule(); }
    },

    rescan() { tick(); },

    send(name, bytes) {
      const d = devices.get(name);
      if (!d || !d.outOpen || !d.output) return false;
      try {
        d.output.sendMessage(bytes);
        d.lastOutAt = Date.now();
        if (debug) log("out", name, bytes.map(b => b.toString(16)).join(" "));
        return true;
      } catch (e) {
        log("send failed:", name, e.message);
        return false;
      }
    },

    outOpen(name) { const d = devices.get(name); return !!(d && d.outOpen); },
    inOpen(name) { const d = devices.get(name); return !!(d && d.inOpen); },

    status(fresh) {
      // Use the cached enumeration once we've probed at least once - even when it's EMPTY. The old `length ? cached : probe`
      // fell back to a fresh listPorts() on every call for a 0-port machine, re-probing CoreMIDI on each broadcastState.
      // lastPorts stays current while the manager is open (rescan on subscribe + the 2s fast poll), so cached is safe.
      const ports = (fresh || !scannedOnce) ? listPorts() : lastPorts;
      const out = [];
      const seen = new Set();
      for (const name of ports.inputs) {
        const d = devices.get(name);
        seen.add(name);
        out.push({
          name, present: true,
          enabled: !!(d && d.wantOpen),
          inOpen: !!(d && d.inOpen),
          outOpen: !!(d && d.outOpen),
          hasOut: ports.outputs.includes(name),
          error: d ? d.error : null,
          lastInAt: d ? d.lastInAt : 0,
          lastOutAt: d ? d.lastOutAt : 0,
        });
      }
      // enabled devices that are currently unplugged still show (so the user can disable them)
      for (const d of devices.values()) {
        if (d.wantOpen && !seen.has(d.name)) {
          out.push({ name: d.name, present: false, enabled: true, inOpen: false, outOpen: false, hasOut: false, error: d.error || "disconnected", lastInAt: d.lastInAt, lastOutAt: d.lastOutAt });
        }
      }
      return out;
    },

    shutdown() {
      shutdownFlag = true;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      for (const d of devices.values()) closeDevice(d, null);
      devices.clear();
    },
  };
}
