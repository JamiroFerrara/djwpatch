import fs from "fs";
import { buildRegistry } from "/mnt/c/Users/jferrara/Downloads/DJ Waveforms 1.47.34/tmp/app/resources/app/midi-actions.js";
import { createDeviceLatch, rebindId, toCc, deckForTrack, VIRTUAL_MAP } from "/mnt/c/Users/jferrara/Downloads/DJ Waveforms 1.47.34/tmp/app/resources/app/djw-device.js";
import assert from "assert";

// 1. every id in the built-in map exists in the registry
const reg = buildRegistry(16);
const map = JSON.parse(fs.readFileSync("/mnt/c/Users/jferrara/Downloads/DJ Waveforms 1.47.34/tmp/app/resources/app/midi-maps/djw-device.json", "utf8"));
for (const c of map.controls) {
  const id = c.do.replace(/^deck1\./, "deck1.");
  assert.ok(reg.has(id), "missing action " + id);
}
console.log("map ids ok:", map.controls.length);

// 2. pure helpers
assert.equal(rebindId("deck1.play", 3), "deck3.play");
assert.equal(rebindId("master.volume", 3), "master.volume");
assert.equal(toCc(0, 0, 1), 0); assert.equal(toCc(1, 0, 1), 127);
assert.equal(toCc(5, 5, 5), 0); assert.equal(toCc(6, 5, 5), 127);
assert.equal(deckForTrack([{ trackIdx: 4 }, null, { trackIdx: 2 }], 2), 3);
assert.equal(deckForTrack([{ trackIdx: 4 }], 9), null);
console.log("helpers ok");

// 3. latch with a fake Live client
function fakeParam(name, min, max, value) {
  const listeners = new Set();
  const p = {
    raw: { value },
    get: async (k) => ({ min, max }[k]),
    addListener: async (_k, cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    set: async (_k, v) => { p.raw.value = v; for (const cb of [...listeners]) cb(v); },
    fire: (v) => { p.raw.value = v; for (const cb of [...listeners]) cb(v); },
  };
  return p;
}
const params = [fakeParam("On", 0, 1, 1), fakeParam("Play", 0, 1, 0), fakeParam("Cue", 0, 1, 0)];
const device = { get: async (k) => (k === "name" ? "DJWCues" : params) };
const tracks = [{ get: async () => [] }, { get: async () => [device] }];
const ableton = { song: { get: async () => tracks } };
const seen = [];
const latch = createDeviceLatch({ ableton, deckOf: (ctx, t) => (t === 1 ? 2 : null), onInput: (e) => seen.push(e) });
latch.start(() => []);
await new Promise((r) => setTimeout(r, 50));
assert.deepEqual(latch.decks(), [2]);
params[1].fire(1);                       // user presses Play on the device
assert.deepEqual(seen.at(-1), { deck: 2, cc: 0, val: 127 });
const v0 = latch.version();
latch.setLed(2, 0, true);                // LED write: must not echo back as input
assert.equal(seen.length, 1, "LED echo leaked as input");
latch.setLed(2, 0, false);
params[1].fire(0);
assert.deepEqual(seen.at(-1), { deck: 2, cc: 0, val: 0 });
assert.equal(latch.version(), v0);
latch.stop();
assert.equal(params[1].raw.value, 0);
console.log("latch ok, events:", seen.length);
