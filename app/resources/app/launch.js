// THE LAUNCH, pure (docs/transport-cue.md 7h). Every exact loop verb is ONE shape: the sounding clip is staged (its brace, its
// start_marker) and relaunched by Live's own quantized fire, which lands on the line to the sample at any apply latency or buffer
// (tools/twin-switch-probe.mjs MODE=one). The Live script holds the job and stages it STAGE_MS before the line, in its own pass, fires
// it the pass after, and refuses it past DEAD_MS (live-script/Launch.py). Nothing here leads a write's apply.

// Clip.launch_quantization for a line spacing in beats (Live's enum order, ints on the wire).
export const LQ = { 4: 5, 2: 6, 1: 8, 0.5: 10, 0.25: 12, 0.125: 14 };
const SPACINGS = [0.125, 0.25, 0.5, 1, 2, 4];
// THE LATEST STAGE: the fire goes a pass (10-20 ms) after it and takes its line from ~10 ms before it on (MODE=dz against the
// script's song time now: 10 ms 1/1, 20+ ms 18/18 at buffer 2048; at or past the line 0/5). 40 = that, a pass and 10 ms.
export const DEAD_MS = 40;
// THE STAGE, a pass ahead of the fire: early enough that Live's main-thread stalls (up to 80 ms at buffer 2048: a job 80 ms in
// transit, a stage 40 ms late, 80 ms between the stage and the fire, all measured) still leave the fire before its line; late enough
// that a staged brace which does not hold the head's fold applies after the relaunch (~270 ms after the write, 7e; a backward jump
// staged 400+ ms early jumped early). A fine line spacing or a short loop stages later (`stageLead`).
export const STAGE_MS = 150;
// The job's way to Live (the bridge, ~10 ms; a stall more) and THE REACH: the first line a job can take. A job that arrives after its
// stage time stages at once; only one past DEAD_MS is refused.
export const ARRIVE_MS = 35;
export const REACH_MS = ARRIVE_MS + DEAD_MS + 45;

// The finest line spacing for a verb: at least `atLeast`, at most `cap`, and wide enough that a line is always reachable.
export function lineSpacing({ atLeast = 0, cap = 4, bpms }) {
  for (const g of SPACINGS) if (g >= atLeast - 1e-9 && g <= cap + 1e-9 && g / bpms > REACH_MS * 1.25) return g;
  return null;
}

// THE EXIT'S LINE: a loop as long as the SNAP grid or longer leaves on a SNAP line, through the song's own quantization (lq 0: any
// length, triplets); a shorter one on its own length. null = no reachable line (the timed exit). `songLines` false = the grid was read in
// the clip's signature, not the song's: Live's lines are not the grid's, so not through the song's quantization.
export function exitSpacing({ grid, beats, bpms, songLines = true }) {
  if (!(grid > 0)) return null;
  if (songLines && beats >= grid - 1e-9 && grid / bpms > REACH_MS * 1.25) return { g: grid, lq: 0 };
  const g = lineSpacing({ atLeast: Math.min(grid, beats), cap: Math.max(grid, 1), bpms });
  return g ? { g, lq: LQ[g] } : null;
}

// A head folded into the brace [inBeat, inBeat + beats).
export function foldInto(p, inBeat, beats) {
  const r = (p - inBeat) % beats;
  return inBeat + (r < 0 ? r + beats : r);
}

// THE LINE: the first line of spacing g the job can still reach (song = Live's song time now, beats). `room(line)` = beats the
// stage has before the line (a looping clip: since its last wrap, so the stage never lands before a wrap it would cancel).
export function pickLine({ song, g, bpms, room = null }) {
  let L = Math.ceil((song + 1e-6) / g) * g;
  for (let n = 0; n < 64; n++, L += g) {
    if ((L - song) / bpms < REACH_MS) continue;
    if (room && room(L) / bpms < DEAD_MS + 40) continue;
    return L;
  }
  return null;
}
// THE STAGE LEAD for a line of spacing g: STAGE_MS, but a pass (LINE_GAP_MS) past the line before, or the fire a pass after the stage
// takes that earlier line; for a looping clip just after the loop's last wrap before the line (`roomBeats`). null = no lead fits.
export const LINE_GAP_MS = 10;
export function stageLead({ g, bpms, roomBeats = null }) {
  const ms = Math.min(STAGE_MS, g / bpms - LINE_GAP_MS);
  if (!(ms >= DEAD_MS + 20)) return null;
  return roomBeats == null ? ms : Math.max(DEAD_MS + 20, Math.min(ms, roomBeats / bpms - 10));
}
// Beats since the loop's last wrap at song line L, for a head at `head` now (song time `song`), the loop [inBeat, inBeat + beats).
export function roomInLoop({ head, song, inBeat, beats }) {
  return (L) => { const h = foldInto(head + (L - song), inBeat, beats) - inBeat; return h < 1e-6 ? beats : h; };
}

// THE IN-POINT of a pad loop: the beat nearest the press (a loop shorter than a beat: its own length), the rule of rekordbox, Serato
// and the CDJs. SNAP governs cues and seeks, not this. A loop-length cell from beat 0 put the press mid-loop.
export function loopIn({ head, beats }) {
  const step = Math.min(1, beats);
  return Math.round(head / step) * step;
}
// The first line of spacing g from `line` on where the head (`pos` at song time `song`) has reached `inBeat`.
export function lineAtIn({ line, g, song, pos, inBeat }) {
  const need = song + (inBeat - pos);
  return need <= line ? line : Math.ceil((need - 1e-6) / g) * g;
}

// THE ENGAGE: the loop is the cell the head is in AT THE LINE (an in-point when given: `loopIn`, a cue loop's own); the clip relaunches
// where the head will be. null = the head is short of the in-point at the line.
export function engagePlan({ headAtLine, beats, inBeat = null, lo = -Infinity, hi = Infinity }) {
  let inB = Number.isFinite(inBeat) ? inBeat : Math.floor(headAtLine / beats) * beats;
  if (headAtLine < inB - 1e-6) return null;
  if (inB < lo) inB = lo;
  let out = inB + beats;
  if (out > hi) { out = hi; inB = Math.max(lo, out - beats); }
  if (!(out - inB > 1e-6)) return null;
  return { inBeat: inB, outBeat: out, start: foldInto(headAtLine, inB, out - inB) };
}

// THE EXIT: a plain exit plays on from where the loop is at the line; SLIP lands on the virtual head: the loop's own head (from Live,
// exact) plus the slide offset the loop knows exactly (`off`, slip.js) plus WHOLE loops, which the app's virtual head only counts.
export function exitStart({ slip, vhAtLine, headAtLine, inBeat, beats, off = 0, lo = -Infinity, hi = Infinity }) {
  const h = foldInto(headAtLine, inBeat, beats);
  const wrap = !slip && h - inBeat < 0.01;                          // a plain exit on the wrap plays on past the loop, never one more pass
  const p = slip && Number.isFinite(vhAtLine) ? h + off + Math.round((vhAtLine - h - off) / beats) * beats : wrap ? inBeat + beats : h;
  return Math.min(Math.max(p, lo), hi - 0.25);
}

// THE MOVE of a running loop (a loop jump, a resize): the new brace and where the head goes. Jump: the brace and the head by `delta`.
// Resize: the cell of the new length that holds the head (a cue loop keeps its in-point). The head stays where it is, or with SLIP
// (`vhAtLine`) takes the virtual head's place in the new loop: whole OLD loops from the head (exact), counted by the virtual head.
export function movePlan({ headAtLine, inBeat, beats, delta = 0, newBeats = null, keepIn = false, vhAtLine = null, off = 0, lo = -Infinity, hi = Infinity }) {
  const h = foldInto(headAtLine, inBeat, beats);
  if (newBeats == null) {
    let inB = Math.max(lo, Math.min(hi - beats, inBeat + delta));
    const d = inB - inBeat;
    return { inBeat: inB, outBeat: inB + beats, start: h + d, delta: d };
  }
  let inB = keepIn ? inBeat : inBeat + Math.floor((h - inBeat) / newBeats) * newBeats;
  if (inB < lo) inB = lo;
  let out = inB + newBeats;
  if (out > hi) { out = hi; inB = Math.max(lo, out - newBeats); }
  let start = h >= inB && h < out ? h : foldInto(h, inB, out - inB);
  if (Number.isFinite(vhAtLine)) { start = h + Math.round((foldInto(vhAtLine - off, inB, out - inB) - h) / beats) * beats; if (start < inB - 1e-6 || start >= out - 1e-6) start = foldInto(start, inB, out - inB); }
  return { inBeat: inB, outBeat: out, start, delta: 0 };
}

// THE STEPS, one batch_js pass on each clip. The brace never refused: the end widened first (the union holds both), then the start,
// then the end. A start_marker sticks only with looping on and inside the brace.
export function braceSteps({ fromIn, fromOut, inBeat, outBeat, start }) {
  return [["set", "looping", true], ["set", "loop_end", Math.max(fromOut, outBeat)], ["set", "loop_start", inBeat], ["set", "loop_end", outBeat], ["set", "start_marker", start]];
}
// The exit: the brace widened to hold the start (the head stays inside it: nothing re-folds), then looping off: the clip plays on from
// the start. restoreClip returns the brace home at the stop.
export function exitSteps({ inBeat, outBeat, start, sig = 4 }) {
  return [["set", "loop_end", Math.max(outBeat, start + sig)], ["set", "loop_start", Math.min(inBeat, start)], ["set", "start_marker", start], ["set", "looping", false]];
}
// The launch config, a pass ahead of the stage (a launch_mode or launch_quantization write hides the other writes of its pass).
export function preSteps(lq) { return [["set", "launch_mode", 0], ["set", "legato", false], ["set", "launch_quantization", lq]]; }

// The job for the Live script (live-script/Launch.py): times in song beats.
export function launchJob({ id, line, bpms, clips, stage, stageMs = STAGE_MS }) {
  return {
    id, line, stage_at: line - stageMs * bpms, deadline: line - DEAD_MS * bpms,
    stage: clips.map((cid) => ({ ns: "clip", id: cid, steps: stage })),
    fire: clips.map((cid) => ({ ns: "clip", id: cid })),
  };
}
