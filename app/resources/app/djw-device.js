// djw-device.js - DJWCues devices as a virtual MIDI controller (option B). Server side, via ableton-js.
//  - Every device named DJWCues on a deck's track is one controller, and its track gives the deck.
//  - Parameter i (0-based, Device On excluded) is CC i of the virtual port, value scaled to 0-127.
//  - LED writes come back as parameter sets; a write is remembered so its own listener echo is dropped.
//  - Track and device changes are picked up by a periodic rescan (cheap: one get per track).

export const VIRTUAL_PORT = "DJWDevice";
export const DEVICE_NAME = "DJWCues";
export const VIRTUAL_MAP = "builtin:djw-device.json";
const RESCAN_MS = 1500;
const MAX_PARAMS = 128;

// "deck3.play" on a device whose track is deck 5 -> "deck5.play". Non-deck ids pass through.
export function rebindId(id, deck) {
  return String(id).replace(/^deck\d+\./, `deck${deck}.`);
}

// Raw parameter value -> 0..127. A zero-span parameter reads as a button: above its minimum = pressed.
export function toCc(v, min, max) {
  const span = max - min;
  if (!(span > 0)) return v > min ? 127 : 0;
  return Math.max(0, Math.min(127, Math.round(((v - min) / span) * 127)));
}

// Deck slot (1-based) whose Live track is trackIdx, or null when no deck shows that track.
export function deckForTrack(deckCtx, trackIdx) {
  const i = (deckCtx || []).findIndex((c) => c && c.trackIdx === trackIdx);
  return i >= 0 ? i + 1 : null;
}

export function createDeviceLatch({ ableton, deckOf, onInput }) {
  const bound = new Map();     // "trackIdx|devIdx" -> { deck, params: [{ cc, param, min, max, remove, expect }] }
  let timer = null;
  let busy = false;
  let generation = 0;   // bumps on every bind/unbind: a lamp cache keyed to the old bindings is stale

  async function bind(trackIdx, devIdx, dev, deck) {
    const params = (await dev.get("parameters")).slice(1, 1 + MAX_PARAMS);
    const entry = { deck, params: [] };
    for (let cc = 0; cc < params.length; cc++) {
      const param = params[cc];
      const [min, max] = await Promise.all([param.get("min"), param.get("max")]);
      const slot = { cc, param, min, max, remove: null, expect: null };
      slot.remove = await param.addListener("value", (v) => {
        if (slot.expect != null && Math.abs(v - slot.expect) < 1e-9) { slot.expect = null; return; }   // our own LED write
        slot.expect = null;
        onInput({ deck: entry.deck, cc, val: toCc(v, slot.min, slot.max) });
      });
      entry.params.push(slot);
    }
    bound.set(`${trackIdx}|${devIdx}`, entry);
    generation++;
  }

  function unbind(key) {
    const entry = bound.get(key);
    if (!entry) return;
    for (const s of entry.params) { try { s.remove && s.remove(); } catch {} }
    bound.delete(key);
    generation++;
  }

  async function rescan(deckCtx) {
    if (busy) return;
    busy = true;
    try {
      const tracks = await ableton.song.get("tracks");
      const live = new Set();
      for (let t = 0; t < tracks.length; t++) {
        const deck = deckOf(deckCtx, t);
        const devices = await tracks[t].get("devices").catch(() => []);
        for (let d = 0; d < devices.length; d++) {
          const name = await devices[d].get("name").catch(() => "");
          if (name !== DEVICE_NAME) continue;
          const key = `${t}|${d}`;
          live.add(key);
          const cur = bound.get(key);
          if (cur && cur.deck === deck) continue;
          unbind(key);
          if (deck) await bind(t, d, devices[d], deck);
        }
      }
      for (const key of [...bound.keys()]) if (!live.has(key)) unbind(key);
    } catch (e) {
      console.error("djw-device rescan:", e.message);
    } finally {
      busy = false;
    }
  }

  return {
    start(getDeckCtx) {
      const tick = () => rescan(getDeckCtx());
      tick();
      timer = setInterval(tick, RESCAN_MS);
      if (timer.unref) timer.unref();
    },
    // Live parameter for this virtual CC on this deck, or null.
    slot(deck, cc) {
      for (const e of bound.values()) if (e.deck === deck) return e.params[cc] || null;
      return null;
    },
    version() { return generation; },
    decks() {
      return [...new Set([...bound.values()].map((e) => e.deck))];
    },
    // LED write: on -> max, off -> min. Remembered so the listener drops its echo.
    setLed(deck, cc, on) {
      const s = this.slot(deck, cc);
      if (!s) return;
      const target = on ? s.max : s.min;
      if (s.param.raw && s.param.raw.value === target) return;
      s.expect = target;
      s.param.set("value", target).catch(() => { s.expect = null; });
    },
    stop() {
      clearInterval(timer);
      timer = null;
      for (const key of [...bound.keys()]) unbind(key);
    },
  };
}
