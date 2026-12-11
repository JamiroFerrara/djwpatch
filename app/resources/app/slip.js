// slip.js - SLIP LOOP (docs/stems.md 8, docs/transport-cue.md 7f): while a loop plays, a VIRTUAL HEAD runs on as if the
// deck had never looped, and the exit lands the audio on it. Pure: the head's clock, the exit plan, the verify.

// The virtual head is an anchor { beat, t, tempo } that advances with the song tempo (a warped clip moves with the song).
export function vhAt(vh, t) { return vh.beat + ((t - vh.t) * vh.tempo) / 60000; }
export function vhRetempo(vh, t, tempo) { return { ...vh, beat: vhAt(vh, t), t, tempo }; }

const mod = (a, n) => ((a % n) + n) % n;

// Live keeps a looping clip's head at the song clock folded into the loop, so the virtual head and the loop head share
// their phase: V - H is whole loops. A small residue is clock noise (the anchor's stamp) and is taken out a quarter at a
// time; a big one is a real move (a nudge or keep-offset slide) and is left for the exit's verify.
export const VH_LOCK_WINDOW = 0.08, VH_LOCK_GAIN = 0.25;
export function vhLock(vh, pos, t, beats) {
  if (!vh || !(beats > 0) || !Number.isFinite(pos)) return vh;
  const e = vhAt(vh, t) - pos, r = e - Math.round(e / beats) * beats;
  if (Math.abs(r) > VH_LOCK_WINDOW || Math.abs(r) < 1e-6) return vh;
  return { ...vh, beat: vh.beat - r * VH_LOCK_GAIN };
}

// THE RESIDUE: what whole loops cannot carry between the head and the virtual head (a slide shorter than the loop, a nudge).
// Clock noise sits inside VH_LOCK_WINDOW and is 0 here. Only a relative move can land it, so the exit takes the MOVE exit for it.
export function slipResidue(v, head, beats) {
  if (!(beats > 0) || !Number.isFinite(v) || !Number.isFinite(head)) return 0;
  const r = (v - head) - Math.round((v - head) / beats) * beats;
  return Math.abs(r) > VH_LOCK_WINDOW ? r : 0;
}
// A keep-offset slide carries the head `delta` past the clip's clock: the loop remembers -delta, folded to within half a loop.
export function slipOffAfterSlide(off, delta, beats) {
  const o = (off || 0) - delta;
  return beats > 0 ? o - Math.round(o / beats) * beats : o;
}
// THE MOVE EXIT's distance: whole loops, plus the slide offset the loop knows EXACTLY (a measured one carries the head's ~10 ms of
// timing noise onto the landing), plus a measured residue only where something else moved the head (a nudge).
export function slipMoveDistance({ v, head, beats, off = 0 }) {
  const r = off + slipResidue(v - off, head, beats);
  const k = Math.max(0, Math.round((v - r - head) / beats));
  return { k, r, move: k * beats + r };
}

// THE EXIT PLAN: `position` += k loop lengths moves the brace and carries the head at its phase (the fold law), then
// looping goes off. head = the loop head now (unfolded continuation is fine), v = the virtual head now, lead = the position
// write's apply latency in beats. Both run on for `lead` before Live applies the write; the head folds, the virtual head
// does not, so k counts the whole loops between them AT THE APPLY MOMENT - a head closer to the out-point than the lead has
// wrapped by then (the measured one-loop-behind trap). resid = what a whole-loop move cannot fix.
export function slipExitPlan({ inBeat, beats, head, v, lead = 0 }) {
  if (!(beats > 0) || !Number.isFinite(head) || !Number.isFinite(v)) return { k: 0, resid: 0, entered: false };
  if (head < inBeat - 1e-3) return { k: 0, resid: v - head, entered: false };   // still playing INTO the loop: nothing wrapped yet
  const hA = inBeat + mod(head + lead - inBeat, beats), vA = v + lead;
  const k = Math.round((vA - hA) / beats);
  return { k, resid: vA - hA - k * beats, entered: true };
}

// WHEN to write. The position write lands `lead` later (the fold law's apply, +-60 ms), and the looping-off write that
// follows the landing takes effect as of its own write moment but is applied `offApply` later: a head that reaches the
// new brace's end before then wraps and is pulled back by Live itself (a stutter), and a landing within `guard` of a wrap
// is a coin toss between k and k+1. So a landing that would fall in [L - offApply, L + guard) waits for the wrap and
// lands `guard` after it. Returns the beats to wait (0 = write now). Loops too short to hold that window never wait.
export function slipWriteDelay({ phase, beats, lead, offApply, guard }) {
  if (!(beats > offApply + 2 * guard) || !Number.isFinite(phase)) return 0;
  const land = mod(phase + lead, beats);
  if (land > beats - offApply) return beats - land + guard;
  if (land < guard) return guard - land;
  return 0;
}

// WHICH LINE carries the exit. A landing mid-beat is heard as a cut wherever the press fell, so the exit rides a line the way a
// beat jump does: the SNAP line, or the loop's own wrap when the loop is shorter than the SNAP grid (a bar loop leaves at its end,
// a quarter-bar roll releases within a beat). Returns the beats to wait before the position write goes out (0 = write now).
//   phase   the head's place in the loop     beats  the loop length     grid  the SNAP grid (0 = None: the exit is instant)
//   toLine  beats to the next SNAP line      lead   the write's apply latency in beats (a line inside it rides the next one)
//   guard   a line that IS the wrap lands this much after it (slipWriteDelay's window: a landing on the wrap is a coin toss)
//   minBeats  a loop this short cannot hold the write window (slipWriteDelay): its exit is instant, the wrap is that close anyway
export function slipExitLine({ phase, beats, grid, toLine, lead, guard = 0, minBeats = 0 }) {
  if (!(grid > 0) || !(beats > 0) || !(beats > minBeats)) return 0;
  const own = beats <= grid + 1e-6, step = own ? beats : grid;
  let at = own ? mod(-phase, beats) + guard : Math.max(0, toLine || 0);
  while (at < lead) at += step;
  return Math.max(0, at - lead);
}

// THE WIDEN EXIT's line. Live applies a loop_end write on the first song 16th line at least its floor after the write (70 of 70
// exits), so a write `lead` before a wrap lands ON it: the loop plays whole, then the virtual head, with no fragment of the loop's start.
// Returns the beats to wait until `lead` before the next wrap that is at least `lead` away (0 = write now).
export function slipWidenLine({ phase, beats, lead }) {
  if (!(beats > 0) || !Number.isFinite(phase)) return 0;
  let at = mod(-phase, beats);
  while (at < lead) at += beats;
  return at - lead;
}

// THE MOVE EXIT, for a loop long enough to hold looping-off's apply: looping goes off EARLY in the last pass, with no wrap inside its
// apply window (a wrap there is trap 2's stutter) nor before the line (the head would leave the brace), and one relative movePlayingPos of whole loops lands on the line. Nothing wraps at
// the line, so nothing of the loop is heard past it. Returns { off, line } in beats from now (off = when looping-off goes out), or
// null when the loop cannot hold the window (the position exit then runs).
//   offLead  how long before the line looping-off goes out    offApply  Live's apply of it    guard  a wrap this near the window counts
//   tol      a wrap this close before the line IS the line (the head's phase and the song's line are two clocks, a few ms apart)
export function slipMoveLine({ phase, beats, grid, toLine, offLead, offApply, guard = 0, tol = 0 }) {
  if (!(grid > 0) || !(beats > 0) || !(beats > offLead + guard) || !Number.isFinite(phase)) return null;
  const own = beats <= grid + 1e-6, step = own ? beats : grid, wrap0 = mod(-phase, beats);
  let at = own ? wrap0 : Math.max(0, toLine || 0);
  for (let n = 0; n < 64; n++, at += step) {
    const off = at - offLead;
    if (off < 0) continue;
    let w = wrap0; while (w <= off - guard) w += beats;                          // the first wrap from just before the off write on
    if (w < at - tol - 1e-6) continue;                                                 // a wrap before the line: with looping off the head would run out of the brace
    if (!(offLead > offApply + guard)) return null;
    return { off, line: at };
  }
  return null;
}

// Does the POSITION exit planned to write in `w` beats land in trap 2's window (it then waits for the wrap and lands just after it:
// the loop's start heard again, then the cut)? landing phase within offApply before a wrap, or within guard after one.
export function slipStutters({ phase, w, beats, lead, offApply, guard }) {
  if (!(beats > offApply + 2 * guard) || !Number.isFinite(phase)) return false;   // a loop too short for the window never waits (its own residue)
  const land = mod(phase + w + lead, beats);
  return land > beats - offApply || land <= guard + 1e-6;
}

// THE EXIT CHOICE (docs/transport-cue.md 7f): the MOVE exit where its window fits the position exit's line; a press too late for it
// keeps that line on the position exit, unless that landing would stutter or a residue needs a relative move, then the move takes the
// next BEAT it can reach. A loop too short for the move (offLead + offGuard), or SNAP None / a loop too short for the position exit's
// window with nothing to wait for, takes the WIDEN exit, landing on a wrap with SNAP on; never after a slide (`slid`).
// All times in ms, positions in beats, bpms = beats per ms. toLine = beats to the next SNAP line (read only for a loop longer than
// the grid). Returns { move: null | { off, line, offLeadMs }, widen, w }: w = beats to wait before the write (move: before looping-off).
export function slipExitChoice({ head, inBeat, beats, slid = false, off = 0, grid, toLine = 0, bpms, vhNow,
                                 applyMs, wrapGuardMs, offApplyMs, offLeadMs, offGuardMs, widenFloorMs, sixteenth = 0.25, tolMs = 20 }) {
  let w = 0, move = null, widen = false;
  if (head >= inBeat - 1e-3 && grid > 0) {
    const phase = mod(head - inBeat, beats);
    w = slipExitLine({ phase, beats, grid, toLine, lead: applyMs * bpms, guard: wrapGuardMs * bpms, minBeats: (offApplyMs + 2 * wrapGuardMs) * bpms });
    const mvo = { phase, beats, offLead: offLeadMs * bpms, offApply: offApplyMs * bpms, guard: offGuardMs * bpms, tol: tolMs * bpms };
    let mv = slipMoveLine({ ...mvo, grid, toLine });
    const posInstant = !(beats > (offApplyMs + 2 * wrapGuardMs) * bpms);   // too short for the position exit's window: it never waits (and often lands twice)
    const resid = !!off || slipResidue(vhNow, head, beats) !== 0;          // a slide inside the loop (or a nudge): whole loops cannot land it, the position exit would land and then heal (two jumps)
    if (mv && !posInstant && !resid && !(mv.line <= w + applyMs * bpms + 1e-6)) mv = null;   // the move cannot take the position exit's line
    if (!mv && (resid || slipStutters({ phase, w, beats, lead: applyMs * bpms, offApply: offApplyMs * bpms, guard: wrapGuardMs * bpms })))
      mv = slipMoveLine({ ...mvo, grid: 1, toLine: Math.ceil(head - 1e-6) - head });   // too late for that line, which would stutter: the next BEAT of the track the move can reach, clean
    if (mv) { move = { off: mv.off, line: mv.line, offLeadMs }; w = mv.off; }
  }
  const instant = !(grid > 0) || !(beats > (offApplyMs + 2 * wrapGuardMs) * bpms);   // SNAP None, or a loop too short for the position exit's window
  const noMove = grid > 0 && !(beats > (offLeadMs + offGuardMs) * bpms);             // 0.52-0.83 s: the position exit's wrap stuttered 4 of 4, so it widens too
  if (!move && (noMove || (!(w > 0) && instant)) && head >= inBeat - 1e-3 && !slid) {
    widen = true;
    if (grid > 0) w = slipWidenLine({ phase: mod(head - inBeat, beats), beats, lead: widenFloorMs * bpms + sixteenth / 2 });
  }
  return { move, widen, w };
}

// Keep the moved brace on the clip: k is trimmed so [inBeat + k*beats, + beats] stays within [lo, hi].
export function clampK(k, { inBeat, beats, lo, hi }) {
  let n = k;
  if (Number.isFinite(hi) && inBeat + (n + 1) * beats > hi + 1e-6) n = Math.floor((hi - inBeat) / beats) - 1;
  if (Number.isFinite(lo) && inBeat + n * beats < lo - 1e-6) n = Math.ceil((lo - inBeat) / beats);
  return n;
}

// THE VERIFY, on the position events after looping went off: err = virtual head - head. The errors have SETTLED when the
// last three agree (a head that wrapped while looping was still on reads a loop apart from the next).
export function slipSettled(errs, n = 3, tol = 0.05) {
  if (!Array.isArray(errs) || errs.length < n) return null;
  const last = errs.slice(-n);
  if (Math.max(...last) - Math.min(...last) > tol) return null;
  return last.reduce((a, b) => a + b, 0) / n;
}

// THE HEAL: whole loops off (the write applied after a wrap it was not planned for) move by exactly n loops, never by the
// measured noise; a residue (a resize or a slide mid-slip moved the loop's phase) moves when it is past `tol`. 0 = landed.
export const SLIP_HEAL_TOL = 0.1;
export function slipHeal(err, beats, tol = SLIP_HEAL_TOL) {
  if (!Number.isFinite(err)) return 0;
  const n = beats > 0 ? Math.round(err / beats) : 0;
  if (n !== 0 && Math.abs(err - n * beats) < Math.min(tol, beats / 4)) return n * beats;
  return Math.abs(err) > tol ? err : 0;
}
