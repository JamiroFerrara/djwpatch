// loop-guard.js - the LOOP ESCAPE decisions, PURE (docs/transport-cue.md 7c). Escape = the server believes a DJ loop is active while Live plays on
// past the brace (the engage race). Detectable from playing_position: past the out-point by more than a wrap overshoot, and growing.
// Margin + streak because positions are sampled. server.js turns verdicts into transport primitives.

export const LOOP_ESCAPE_MARGIN = 1;          // beats past the out-point before "escaped" (a wrap overshoot is < ~0.3 beats even at 174 BPM)
export const LOOP_ESCAPE_STREAK = 2;          // consecutive escaped position events required - one event can be stale
export const LOOP_RECAPTURE_COOLDOWN_MS = 1500;   // let each recovery land (movePlayingPos applies ~250 ms out) before judging it
export const LOOP_RECAPTURE_MAX_ATTEMPTS = 4;     // then drop the loop state so the screen matches the audio

export function escaped(lp, pos, margin = LOOP_ESCAPE_MARGIN) {
  return !!(lp && lp.beats > 0 && pos > lp.inBeat + lp.beats + margin);
}

// where the audio BELONGS given where it actually is: the same musical phase, folded into the loop
export function wrapIntoLoop(lp, pos) {
  return lp.inBeat + loopPhase(lp, pos);
}
// a beat's place in the loop, [0, lp.beats)
export function loopPhase(lp, x) {
  return (((x - lp.inBeat) % lp.beats) + lp.beats) % lp.beats;
}

// whole loop periods overrun: a relative pull-back of exactly this keeps musical phase whenever it applies
export function periodsPast(lp, pos) {
  return Math.max(1, Math.floor((pos - lp.inBeat) / lp.beats));
}

// One position event -> verdict. state = { streak, attempts, lastAt }. busy (a loop op in flight) FREEZES attempts, never resets them.
// Returns { state, recapture: null | { attempt } }; attempts reset once the head reads inside.
export function escapeTick(state, lp, pos, { playing, busy, now }) {
  const s = state || { streak: 0, attempts: 0, lastAt: 0 };
  if (!lp || !playing) return { state: { streak: 0, attempts: 0, lastAt: 0 }, recapture: null };
  if (busy) return { state: { ...s, streak: 0 }, recapture: null };
  if (!escaped(lp, pos)) return { state: { streak: 0, attempts: 0, lastAt: s.lastAt }, recapture: null };
  const streak = s.streak + 1;
  if (streak < LOOP_ESCAPE_STREAK) return { state: { ...s, streak }, recapture: null };
  if (now - s.lastAt < LOOP_RECAPTURE_COOLDOWN_MS) return { state: { ...s, streak }, recapture: null };
  if (s.attempts >= LOOP_RECAPTURE_MAX_ATTEMPTS) return { state: { ...s, streak }, recapture: null };
  const attempts = s.attempts + 1;
  return { state: { streak, attempts, lastAt: now }, recapture: { attempt: attempts } };
}

// ---- LOOP ENGAGE on a playing deck: which loop-sized cell, and when the writes go out (docs/transport-cue.md 7d). Live applies the brace
// applyMin..applyMax ms after the writes start; landing behind the head it folds late and off phase, so the brace must land with the head inside it,
// `guard` ms clear of either edge. phaseMs = the head's place in its cell, cellMs = the loop's length. Returns { cells, waitMs }: 0 = the head's
// own cell, 1 = the next... A loop too short to hold the window goes out now for the first cell its brace reaches before the head
// LEAVES it: it lands ahead of the head (harmless, the head plays into it) or inside the cell, never behind (`ahead`). ----
export function engagePlan({ phaseMs, cellMs, applyMin, applyMax, guard }) {
  if (!(cellMs > 0)) return null;
  for (let k = 0; k <= 16; k++) {
    const waitMs = k === 0 ? 0 : Math.max(0, k * cellMs - phaseMs + guard - applyMin);
    if (waitMs + applyMax <= (k + 1) * cellMs - phaseMs - guard) return { cells: k, waitMs };
  }
  return { cells: Math.max(0, Math.ceil((phaseMs + applyMax + guard) / cellMs) - 1), waitMs: 0, ahead: true };
}

// ---- LOOP GROW without Slip (docs/transport-cue.md 7e). A longer brace written over a running loop re-derives the head from the clip's own
// clock: after an odd number of passes it lands a whole loop ahead, and 192 samples late until the next wrap. Looping off first resets that
// clock to the head, so the grow is looping off (no wrap inside its apply), then a fresh engage once it has applied. pMs = the head's place
// in the loop, mMs / nMs = the old and new lengths, offApply = looping-off's apply. Returns { waitMs } before the off write, or null when the
// head would run past the new out-point before the engage lands (a loop that short keeps the plain write). ----
export function growPlan({ pMs, mMs, nMs, offApply, applyMax, guard }) {
  if (!(mMs > 0) || !(nMs > mMs) || !(pMs >= 0)) return null;
  const waitMs = pMs + offApply + guard > mMs ? mMs - pMs + guard : 0;
  const from = waitMs ? guard : pMs;
  return from + offApply + applyMax + 2 * guard < nMs ? { waitMs } : null;
}

// ---- LOOP SLIDE: which launch line carries the jump (docs/transport-cue.md 7e). The ONE rule: the next line far enough for the write to reach.
// Late landings are phase-continuous too (Live folds the head into the brace). In beats from now:
//   toLine  beats to the next line (0 with SNAP None)
//   grid    beats between lines (0 = SNAP None)
//   lead    how far ahead the write goes out so Live's apply lands ON the line; a press inside it rides the next line ----
export function slidePlan({ toLine, grid, lead }) {
  if (!(grid > 0)) return { atBeats: 0 };
  let at = toLine;
  while (at < lead) at += grid;
  return { atBeats: at };
}

// A KEEP-OFFSET slide (|delta| < the loop) goes EARLY when its line sends the head out of the old brace: Complex Pro drops a relative
// move landing out there within ~400 ms of the brace write (13 of 13 gaps, 120-270 ms), and is clean from ~550 ms (15 of 15). So the
// brace goes first, while the head is in both braces (inaudible), and the move lands just after the line. A forward jump on the
// loop's own wrap goes early too: its move lands just past the old out-point, so the brace must have applied before the wrap.
// Walks lines from the first one the plain write reaches; a line whose head stays in the old brace takes the plain slide.
// Returns { atBeats, early: null | "out" | "wrap" }. In beats: phase = the head's offset in the loop now, beats = the loop,
// outLead / wrapLead = the early write's lead per kind, applyMin = the brace write's earliest apply, late = how far past the line the move lands.
export function slideEarlyPlan({ toLine, grid, lead, phase, beats, delta, outLead, wrapLead, applyMin, late = 0 }) {
  const TOL = 0.05;                                                              // the head's phase is an estimate: a line this close to an edge is ON it
  const first = slidePlan({ toLine, grid, lead }).atBeats;
  if (!(grid > 0) || !(beats > 0) || !(Math.abs(delta) < beats) || !Number.isFinite(phase)) return { atBeats: first, early: null };
  for (let at = first, n = 0; n <= Math.ceil(beats / grid); n++, at += grid) {
    let p = (((phase + at) % beats) + beats) % beats; if (p < TOL || p > beats - TOL) p = beats;   // the head's place on the line; a wrap reads as the loop's end
    const wrap = p === beats && delta > 0, out = p + delta > beats + TOL || p + delta < -TOL;
    if (!wrap && !out) return { atBeats: at, early: null };
    const need = wrap ? wrapLead : outLead, q = p - (need - applyMin);           // the head's place at the brace's earliest apply: in both braces
    if (at >= need && q >= Math.max(0, delta) && q < Math.min(beats, beats + delta) && p + late < beats + delta) return { atBeats: at, early: wrap ? "wrap" : "out" };   // and short of the new out-point when the move lands
  }
  return { atBeats: first, early: null };
}

// ---- LOOP WHEN REACHED: engage when the head enters the first stretch of a cue's loop (at most half) from outside it, never on a seek landing deeper,
// an exit mid-loop or a repeated sample. hotCues = { slot -> { beat, loop (bars), auto } } ----
export const AUTO_LOOP_REACH = 1;   // beats
export function autoLoopCue(hotCues, prev, pos, beatsPerBar = 4) {
  let best = null;
  for (const k in hotCues) {
    const c = hotCues[k];
    if (!c || !c.auto || !(c.loop > 0) || !Number.isFinite(c.beat)) continue;
    if (pos < c.beat || pos >= c.beat + Math.min(AUTO_LOOP_REACH, c.loop * beatsPerBar / 2)) continue;
    if (Number.isFinite(prev) && prev >= c.beat && prev <= pos) continue;
    if (!best || c.beat > best.beat) best = c;
  }
  return best;
}
