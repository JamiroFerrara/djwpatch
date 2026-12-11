// cue-hold.js - the HOT CUE hold-to-play state machine, PURE (docs/transport-cue.md). server.js turns verdicts into transport primitives.
// PARKED deck: a TAP jumps the needle only; a HOLD plays from the cue on the launch line, releases back to it unless Play arrived (the CUP latch).
// PLAYING deck: pads are plain jumps. Several pads can be held (finger drumming): release of the last returns to the most recent cue.
// NO TIMER: the press ARMS THE DEFAULT OUTCOME and the hold overrides it at boundary - CUE_FIRE_MARGIN_MS. SNAP None acts at once.
// hold = null or { n (pads held), beat (the RETURN point), latched (Play arrived during the hold) }.

// A pad went DOWN. `returnPending` = a preview-release stop is queued (a re-press RE-ENTERS the preview). Returns { hold, act: "start" | "jump" }.
export function holdPress(hold, { playing, returnPending }, beat) {
  if (hold) return { hold: { n: hold.n + 1, beat, latched: hold.latched }, act: playing ? "jump" : "start" };
  if (playing) {
    if (returnPending) return { hold: { n: 1, beat, latched: false }, act: "jump" };   // stutter re-press: the relaunch overrides the queued return; the new hold owns the next release
    return { hold: null, act: "jump" };                       // plain playing jump - no hold, the release means nothing (Serato)
  }
  return { hold: { n: 1, beat, latched: false }, act: "start" };
}

// A pad came UP. Returns { hold, act: "none" | "return" (quantized stop back AT the cue) | "park" (never started), beat }.
export function holdRelease(hold, playing) {
  if (!hold) return { hold: null, act: "none" };
  if (hold.n > 1) return { hold: { ...hold, n: hold.n - 1 }, act: "none" };   // other pads still down -> keep rolling
  if (hold.latched) return { hold: null, act: "none" };       // Play was pressed during the hold -> the deck keeps playing
  return { hold: null, act: playing ? "return" : "park", beat: hold.beat };
}

// Play (or the play/pause toggle reading the previewing deck as "playing") arrived during a hold -> latch it.
export function holdLatch(hold) { return hold ? { ...hold, latched: true } : null; }

// ---- WHICH boundary a hold's fire commits on (never a hold timer) ----
//   needMs 0 (parked pads) = the very next line (a mis-fire is cancellable: track.stop_all_clips). CUE_FIRE_MARGIN_MS (transport CUE, playing)
//   = far enough to reach Live (that relocate can't be taken back). gridMs <= 0 (nothing quantizes) -> 0 = act now.
export const CUE_FIRE_MARGIN_MS = 120;   // probe P3 2026-07-22: bridge command RTT p50 12ms / p95 20ms -> >6x headroom
export function commitDelayMs(msToBoundary, gridMs, needMs = 0) {
  if (!(gridMs > 0)) return 0;
  let ms = msToBoundary > 0 ? msToBoundary : 0;
  for (let n = 0; ms < needMs && n < 64; n++) ms += gridMs;
  return ms;
}
