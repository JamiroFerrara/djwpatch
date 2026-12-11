// warp-writer.js - beatgrid WRITE planning + a thin executor (pure planning, no deck state). Live 12's warp-marker model (docs/beatgrid.md):
//   - warp_markers reads include ONE "shadow" marker after the last real one (+1/32 beat, the segment tempo): never moved or removed.
//     A flat DJ grid = 2 REAL markers (anchor + tempo pin), read back as 3.
//   - move_warp_marker(beat, delta) moves a real marker's BEAT, sample pinned; remove_warp_marker(beat); add needs our add_warp_marker_js handler.
//   - An edit on a PLAYING clip shifts the AUDIO; edits strictly ahead of the playhead are inaudible until reached (the glide uses this).

import { makeBeatToSec, makeSecToBeat } from "./warp-grid.js";

export const SHADOW_GAP = 0.03125;    // the shadow marker sits exactly 1/32 beat after the last real marker
const EPS_BEAT = 1e-6;
const EPS_SEC = 1e-9;

// ---- reading ----------------------------------------------------------------------------------------------

// Live's warp_markers read = real markers + one trailing shadow. Callers that EDIT must only touch the reals.
export function realMarkers(markers) {
  const m = (markers || []).slice().sort((a, b) => a.beat_time - b.beat_time);
  return m.length >= 2 ? m.slice(0, -1) : m;
}

// Did a write LAND: real markers match the targets within 1e-3 beat / 2 ms. THE gate before anything is stored or propagated (gridMutateBody and
// regridBareClip both use it). No targets = trivially landed.
export function targetsLanded(markers, targets) {
  if (!targets || !targets.length) return true;
  const T = targets.slice().sort((a, b) => a.beat - b.beat);
  const real = realMarkers(markers);
  return real.length === T.length && T.every((t, k) =>
    Math.abs(real[k].beat_time - t.beat) < 1e-3 && Math.abs(real[k].sample_time - t.sec) < 0.002);
}

// Segment tempo (BPM) between two markers.
function segBpm(a, b) {
  const db = b.beat_time - a.beat_time, ds = b.sample_time - a.sample_time;
  return db > 0 && ds > 0 ? 60 * db / ds : null;
}

// Describe a clip's grid: real markers, flat?, BPM (over the full span to the shadow) and anchor.
export function analyzeGrid(markers) {
  const all = (markers || []).slice().sort((a, b) => a.beat_time - b.beat_time);
  const real = realMarkers(all);
  if (!all.length) return { real: [], flat: false, bpm: null, anchor: null };
  const bpm = all.length >= 2 ? segBpm(all[0], all[all.length - 1]) : null;
  let flat = true;
  for (let k = 1; k < all.length; k++) {
    const s = segBpm(all[k - 1], all[k]);
    if (s == null || (bpm != null && Math.abs(s - bpm) / bpm > 5e-4)) { flat = false; break; }
  }
  const anchor = real.length ? { beat: real[0].beat_time, sec: real[0].sample_time } : null;
  return { real, flat, bpm, anchor };
}

// ---- planning: an ordered op list {op:"add", beat, sec} | {op:"move", beat, delta} | {op:"remove", beat}; never zero real markers ----

// Replace the grid with EXACTLY `targets`. Live validates EVERY intermediate state (strictly increasing beat AND sample), so the order is legal by construction:
//   1. remove every real marker but the first;
//   2. place the ANCHOR: add at its SEC on the current slope, remove the survivor, MOVE the new marker to the anchor BEAT;
//   3. add the remaining targets left to right;
//   4. STAMP the extrapolation tempo with a temp marker past the last target, then remove it (the shadow doesn't re-adopt a new slope on its own).
export function planTargets(markers, targets) {
  if (!targets || !targets.length || targets.some((t) => !isFinite(t.beat) || !isFinite(t.sec))) throw new Error("planTargets: bad targets");
  const T = targets.slice().sort((a, b) => a.beat - b.beat);
  for (let k = 1; k < T.length; k++) if (T[k].sec <= T[k - 1].sec || T[k].beat <= T[k - 1].beat) throw new Error("planTargets: targets not monotonic");
  const real = realMarkers(markers);
  if (!real.length) throw new Error("planTargets: clip has no real warp markers");
  const all = (markers || []).slice().sort((a, b) => a.beat_time - b.beat_time);
  const satisfied = real.length === T.length && T.every((t, k) =>
    Math.abs(real[k].beat_time - t.beat) < EPS_BEAT && Math.abs(real[k].sample_time - t.sec) < 1e-7);
  if (satisfied) return { ops: [], targets: T };
  const ops = [];
  for (const m of real.slice(1)) ops.push({ op: "remove", beat: m.beat_time });   // 1. reduce to the first real marker (the >=1 invariant holder)
  const M = { beat: real[0].beat_time, sec: real[0].sample_time };
  // 2. M's SEC matches a target -> M becomes it (a move); else PARK M sec-order-consistent with every target.
  const eq = T.findIndex((t) => Math.abs(t.sec - M.sec) < 1e-9);
  let parkBeat = null;
  if (eq >= 0) {
    if (Math.abs(T[eq].beat - M.beat) > EPS_BEAT) ops.push({ op: "move", beat: M.beat, delta: T[eq].beat - M.beat });
  } else {
    // Park M ON THE TARGET GRID'S LINE at its own sec: a fixed park made absurd-tempo segments that Live's WarpMarker constructor refuses ("Segment length
    // out of range"; moves are exempt).
    const g0 = analyzeGrid(markers);
    const line = makeSecToBeat(T.map((t) => ({ beat_time: t.beat, sample_time: t.sec })), g0.bpm ? 60 / g0.bpm : 0.5);
    parkBeat = line(M.sec);
    for (const t of T) if (Math.abs(parkBeat - t.beat) < 1e-4) parkBeat += (M.sec > t.sec ? 1e-3 : -1e-3);   // never collide with a target beat (the nudge keeps sec-order)
    if (Math.abs(parkBeat - M.beat) > EPS_BEAT) ops.push({ op: "move", beat: M.beat, delta: parkBeat - M.beat });
    else parkBeat = M.beat;
  }
  // 3. add every target ascending (mutually monotonic; consistent with M/park by construction)
  for (let k = 0; k < T.length; k++) { if (k === eq) continue; ops.push({ op: "add", beat: T[k].beat, sec: T[k].sec }); }
  if (parkBeat != null) ops.push({ op: "remove", beat: parkBeat });               // the targets hold the >=1 invariant now
  // 4. tempo stamp
  if (T.length >= 2) {
    const a = T[T.length - 2], b = T[T.length - 1];
    const s = (b.sec - a.sec) / ((b.beat - a.beat) || 1e-9);
    const sb = T[T.length - 1].beat + 4;
    ops.push({ op: "add", beat: sb, sec: b.sec + (sb - b.beat) * s });
    ops.push({ op: "remove", beat: sb });
  }
  return { ops, targets: T };
}

// Flat DJ grid = anchor + a tempo pin `pinBeats` later.
export function planFlatGrid(markers, { anchorBeat, anchorSec, bpm, pinBeats = 4 }) {
  if (!(isFinite(anchorBeat) && isFinite(anchorSec) && bpm > 0)) throw new Error("planFlatGrid: bad target");
  const spb = 60 / bpm;
  return planTargets(markers, [
    { beat: anchorBeat, sec: anchorSec },
    { beat: anchorBeat + pinBeats, sec: anchorSec + pinBeats * spb },
  ]);
}

// Slide the WHOLE grid by deltaBeat (samples pinned), moving markers in collision-free order.
export function planShift(markers, deltaBeat) {
  const real = realMarkers(markers);
  const order = deltaBeat > 0 ? real.slice().sort((a, b) => b.beat_time - a.beat_time)
                              : real.slice().sort((a, b) => a.beat_time - b.beat_time);
  return { ops: order.map((m) => ({ op: "move", beat: m.beat_time, delta: deltaBeat })) };
}

// Change the BPM pivoting on the anchor. Flat grids only.
export function planBpm(markers, bpm, pinBeats = 4) {
  const g = analyzeGrid(markers);
  if (!g.anchor) throw new Error("planBpm: clip has no warp markers");
  return planFlatGrid(markers, { anchorBeat: g.anchor.beat, anchorSec: g.anchor.sec, bpm, pinBeats });
}

// ---- beat remapping (cues / loops / start markers ride the AUDIO through a grid change) -------------------

export function makeRemap(oldMarkers, newMarkers, fallbackSecPerBeat) {
  const spb = fallbackSecPerBeat || 60 / 120;
  const b2s = makeBeatToSec(oldMarkers, spb);
  const s2b = makeSecToBeat(newMarkers, spb);
  return (beat) => (Number.isFinite(beat) ? s2b(b2s(beat)) : beat);
}

// ---- glide ramp (a playing-deck nudge that ENDS as a grid correction). A = playhead + guard pins the mapping; B = A + ramp is the bend target;
// C = B + tail re-pins the tempo. B and C move by the accumulated delta (A->B is the audible bend). After the playhead passes C, normalize to the
// canonical flat grid (only played audio remaps, inaudible). FLAT grids only. ----

export function planGlideStart(markers, playheadBeat, { guard = 0.5, ramp = 4, tail = 4 } = {}) {
  const g = analyzeGrid(markers);
  if (!g.flat || !g.bpm) throw new Error("glide needs a flat grid");
  const spb = 60 / g.bpm;
  const b2s = makeBeatToSec(markers, spb);
  const A = playheadBeat + guard, B = A + ramp, C = B + tail;
  const ops = [
    { op: "add", beat: A, sec: b2s(A) },   // all three land ON the current line = mapping no-ops until B/C move
    { op: "add", beat: B, sec: b2s(B) },
    { op: "add", beat: C, sec: b2s(C) },
  ];
  // clear REAL markers inside the ramp (they'd fight the bend), after the on-line adds
  for (const m of realMarkers(markers)) {
    if (m.beat_time > A + 1e-6 && m.beat_time < C + 1e-6 &&
        Math.abs(m.beat_time - A) > 1e-6 && Math.abs(m.beat_time - B) > 1e-6 && Math.abs(m.beat_time - C) > 1e-6)
      ops.push({ op: "remove", beat: m.beat_time });
  }
  return { ops, state: { A, B, C, delta: 0, bpm: g.bpm } };
}

// One held-nudge step: move B and C by d, B clamped inside (A, C). Pass FRESH markers: B and C are re-identified from reality every time (~1e-7 float noise
// makes tracked beats miss: "The specified warp marker doesn't exist").
export function planGlideAdjust(state, d, markers) {
  if (!d) return { ops: [], state };
  const minGap = 0.25;
  let bB = state.B, bC = state.C;
  if (markers) {
    const real = realMarkers(markers);
    if (real.length >= 2) { bC = real[real.length - 1].beat_time; bB = real[real.length - 2].beat_time; }
  }
  if (bB + d <= state.A + minGap) return { ops: [], state };          // refuse to fold the ramp flat
  const ops = d > 0
    ? [{ op: "move", beat: bC, delta: d }, { op: "move", beat: bB, delta: d }]
    : [{ op: "move", beat: bB, delta: d }, { op: "move", beat: bC, delta: d }];
  return { ops, state: { ...state, B: bB + d, C: bC + d, delta: state.delta + d } };
}

// The canonical grid equal to the post-ramp mapping: original tempo, phase carried by C, extended back to the first 4-beat line still inside the audio.
export function glideFinalGrid(markers, state) {
  const all = (markers || []).slice().sort((a, b) => a.beat_time - b.beat_time);
  const spb = 60 / state.bpm;
  const C = all.find((m) => Math.abs(m.beat_time - state.C) < 1e-4);
  if (!C) throw new Error("glide C marker not found on clip");
  const secAt0 = C.sample_time - C.beat_time * spb;
  const k = secAt0 >= 0 ? 0 : Math.ceil(-secAt0 / (4 * spb));
  return { anchorBeat: 4 * k, anchorSec: secAt0 + 4 * k * spb, bpm: state.bpm };
}

// ---- executor ---------------------------------------------------------------------------------------------

// Run a plan against a Live clip, SEQUENTIALLY (order keeps >= 1 real marker). Returns the markers after.
// batch(steps): one Live pass for the plan's leading removes (Live's own auto-warp grid is hundreds: one ~10 ms hop each otherwise).
export async function applyOps(clip, ops, { batch = null } = {}) {
  let i = 0;
  if (batch) { while (i < ops.length && ops[i].op === "remove") i++; if (i > 1) await batch(ops.slice(0, i).map((o) => ["call", "remove_warp_marker", [o.beat]])); else i = 0; }
  for (const o of ops.slice(i)) {
    if (o.op === "add") await clip.sendCommand("add_warp_marker_js", { beat_time: o.beat, sample_time: o.sec });
    else if (o.op === "move") await clip.sendCommand("move_warp_marker", [o.beat, o.delta]);
    else if (o.op === "remove") await clip.sendCommand("remove_warp_marker", [o.beat]);
    else throw new Error(`unknown op ${o.op}`);
  }
  return clip.get("warp_markers");
}

// Post-write sanity: the clip's grid is flat at `bpm` anchored at (anchorBeat, anchorSec) within tolerance.
export function verifyFlat(markers, { anchorBeat, anchorSec, bpm }, tolBeat = 1e-4) {
  const g = analyzeGrid(markers);
  if (!g.flat || !g.bpm || !g.anchor) return false;
  if (Math.abs(g.bpm - bpm) / bpm > 2e-4) return false;
  const spb = 60 / bpm;
  // the anchor may have normalized to a different beat: compare the LINE (sample at the written anchorBeat)
  const secAt = g.anchor.sec + (anchorBeat - g.anchor.beat) * spb;
  return Math.abs(secAt - anchorSec) < tolBeat * spb + EPS_SEC * 10;
}
