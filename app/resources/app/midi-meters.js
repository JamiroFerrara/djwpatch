// midi-meters.js - OPTIONAL: a deck's live level on a controller's LED rings as a VU. DETACHABLE (dynamically imported). Never touches dispatch,
// the LED diff pass or `ledSent` (a stream would trip the loopback guard). NO CONFIG: ON when a map declares `"meter"` on a ring (docs/midi.md).
// THE DEVICE DRAWS THE METER, we send a level (on the DROP: the ring's MidiLevel style). REJECTED, do not bring back: driving it via Midi Col
// (it tints over the knob's position) and a latching peak hold. We read the TRACK's post-fader output_meter_left/right.
// MEASURED on the DROP: MIDI In drives the ring DISPLAY only (the encoder stays absolute). 13 LEDs, one per bucket: send a BUCKET CENTRE
// round((n - 0.5) * 127 / 13) (1 LED = 5, 13 = 122); 0 = dark. Touching the encoder reclaims the ring: we stop writing for the peek window.

// ---- the on-screen VU's truth, mirrored from ui/mixer.js: KEEP IN SYNC (scale and ballistics). output_meter_* is linear in dB (-60..+6), so the
// value IS the fill; 0 dB = 0.909 = the top of LED 12 (the 13th lights only when over). The scale is deliberately not configurable. ----
const VU_ATK = 0.85, VU_REL = 0.22, VU_EPS = 0.001;
const RING_LEDS = 13;

export const DEFAULT_PEEK_MS = 800;   // how long a touched ring is left showing the ENCODER's own value
export const METER_HZ = 50;           // send cadence; the diff pass means a settled meter still sends nothing

// One displayed level -> the byte that lights that many LEDs. Silence sends 0 (the ring goes dark).
export function encode(v) {
  if (!(v >= VU_EPS)) return 0;   // the strip's own silence floor: drawVU snaps anything BELOW VU_EPS to zero
  const leds = Math.max(1, Math.min(RING_LEDS, Math.ceil(v * RING_LEDS)));
  return Math.round(((leds - 0.5) * 127) / RING_LEDS);
}

// The one number a target wants out of the mixer's meter snapshot. Mono, because a ring is ONE arc.
export function levelOf(m, target) {
  if (!m) return 0;
  const src = target === "master" ? m.master : (m.decks || [])[+String(target).slice(4) - 1];
  return src ? Math.max(src.l || 0, src.r || 0) : 0;
}

// ---- runtime seams (injected): getTargets() -> [{ port, ch, cc, target, peekMs }] (may change any time), getMeters() -> { decks, master },
// isLiveUp(), send(port, bytes), canSend(port) ----
export function createMeters({ getTargets, getMeters, isLiveUp, send, canSend, log, demo = false, now = () => Date.now() }) {
  const state = new Map();          // "port|ch.cc" -> { v, byte, peekUntil, peekMs, port, status, cc }
  const warnedClosed = new Set();   // ports we have already complained about (one line per outage, not per tick)
  let timer = null;
  const DBG = process.env.DJ_MIDI_DEBUG === "1";   // same switch the rest of the MIDI module uses; zero cost when off
  let dbgSent = 0, dbgAt = 0;

  const addrKey = (port, ch, cc) => `${port}|${ch}.${cc}`;

  // DJ_MIDI_METERS_DEMO=1 (dev only, a test instrument): a slow phase-staggered triangle per target.
  const demoLevel = (t, i) => { const p = (t / 3000 + (i + 2) * 0.17) % 1; return p < 0.5 ? p * 2 : (1 - p) * 2; };

  function tick() {
    const t = now();
    const targets = (getTargets ? getTargets() : null) || [];
    const up = isLiveUp ? isLiveUp() : true;
    // A level we can't vouch for goes DARK (bridge down).
    const m = demo ? null : (up && getMeters ? getMeters() : null);
    const seen = new Set();
    const openPorts = new Map();
    const isOpen = (port) => {
      let ok = openPorts.get(port);
      if (ok !== undefined) return ok;
      ok = canSend ? !!canSend(port) : true;
      openPorts.set(port, ok);
      if (ok) warnedClosed.delete(port);
      else if (!warnedClosed.has(port)) { warnedClosed.add(port); if (log) log(`no output open on "${port}" - enable that device in the MIDI manager`); }
      return ok;
    };

    for (let i = 0; i < targets.length; i++) {
      const tg = targets[i];
      const key = addrKey(tg.port, tg.ch, tg.cc);
      seen.add(key);
      let st = state.get(key);
      if (!st) { st = { v: 0, byte: null, peekUntil: 0, port: tg.port, status: 0xb0 | (tg.ch - 1), cc: tg.cc }; state.set(key, st); }
      st.peekMs = tg.peekMs != null ? tg.peekMs : DEFAULT_PEEK_MS;
      // FORGET every cached byte while the port is shut, so a device coming back gets a full resend.
      if (!isOpen(tg.port)) { st.byte = null; continue; }
      const raw = demo ? demoLevel(t, i) : levelOf(m, tg.target);
      // the on-screen VU's ballistics: fast attack so transients snap up, readable release so it dances
      st.v += (raw - st.v) * (raw > st.v ? VU_ATK : VU_REL);
      if (st.v < VU_EPS) st.v = 0;
      // HANDS OFF while the user turns that encoder (the device shows its own value); forget the byte so the level returns after the peek.
      if (st.peekUntil > t) { st.byte = null; continue; }
      const byte = encode(st.v);
      if (st.byte === byte) continue;
      if (send(tg.port, [st.status, tg.cc, byte])) { st.byte = byte; if (DBG) dbgSent++; }
    }

    // An address the CURRENT targets no longer meter goes DARK and is forgotten (else a removed `meter` froze the ring).
    for (const [key, st] of state) {
      if (seen.has(key)) continue;
      if (isOpen(st.port) && st.byte !== 0 && !send(st.port, [st.status, st.cc, 0])) continue;   // send failed: try again next tick
      state.delete(key);
    }

    // DJ_MIDI_DEBUG=1: log the path and traffic (a settled meter sends nothing).
    if (DBG) { if (!dbgAt) dbgAt = t; else if (t - dbgAt >= 5000) { log && log(`${(dbgSent / ((t - dbgAt) / 1000)).toFixed(1)} msg/s`); dbgSent = 0; dbgAt = t; } }
  }

  // Any input on an address WE drive = the user touching it -> a peek window (the DROP's push arrives on the same address).
  function noteInput(evt) {
    if (!evt || evt.kind !== "cc") return;
    const st = state.get(addrKey(evt.port, evt.ch, evt.num));
    if (st) st.peekUntil = now() + (st.peekMs != null ? st.peekMs : DEFAULT_PEEK_MS);
  }

  function darkAll() {
    for (const [key, st] of state) { if (send(st.port, [st.status, st.cc, 0])) state.delete(key); else st.byte = null; }
  }

  function start() { if (!timer) { timer = setInterval(tick, Math.round(1000 / METER_HZ)); if (timer.unref) timer.unref(); } }
  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    try { darkAll(); } catch {}   // never leave a frozen meter lit: it reads as a hung app
  }

  return { start, stop, tick, noteInput, darkAll, _state: state };
}
