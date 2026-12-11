// warp-grid.js - beat<->second mapping from Ableton warp markers (pure; no app state). Extracted from server.js.
// makeBeatToSec: clip beat -> file second (deck build). makeSecToBeat: inverse, used to place Serato cues on the warp grid.

export function makeBeatToSec(warpMarkers, fallbackSecPerBeat) {
  const wm = (warpMarkers || [])
    .map((m) => ({ beat: m.beat_time, sec: m.sample_time }))
    .sort((a, b) => a.beat - b.beat);
  if (wm.length < 2) {
    const spb = fallbackSecPerBeat;
    const b0 = wm[0]?.beat ?? 0, s0 = wm[0]?.sec ?? 0;
    return (beat) => s0 + (beat - b0) * spb;
  }
  const last = wm.length - 1;
  // buildDeck queries strictly increasing beats, so keep a forward cursor instead of re-scanning every call
  // => O(bins + markers) instead of O(bins * markers) for heavily-warped clips. The backward step keeps it
  // correct even if a caller ever queries out of order.
  let i = 0;
  return (beat) => {
    if (beat <= wm[0].beat) {
      const slope = (wm[1].sec - wm[0].sec) / ((wm[1].beat - wm[0].beat) || 1e-9);   // guard two markers sharing a beat (matches the other branches) -> no NaN/Infinity bins
      return wm[0].sec + (beat - wm[0].beat) * slope;
    }
    if (beat >= wm[last].beat) {
      const a = wm[last - 1], b = wm[last];
      const slope = (b.sec - a.sec) / (b.beat - a.beat || 1e-9);
      return b.sec + (beat - b.beat) * slope;
    }
    while (i < last - 1 && beat > wm[i + 1].beat) i++;   // advance to the segment containing `beat`
    while (i > 0 && beat < wm[i].beat) i--;              // (safety) step back for an out-of-order query
    const a = wm[i], b = wm[i + 1];
    const t = (beat - a.beat) / (b.beat - a.beat || 1e-9);
    return a.sec + t * (b.sec - a.sec);
  };
}
// Inverse of makeBeatToSec: a SECOND (file time) -> clip beat_time mapper. Used to place imported Serato cues, whose
// positions are absolute file seconds, onto our warped beat grid (so a cue lands at the same musical spot Live shows).
export function makeSecToBeat(warpMarkers, fallbackSecPerBeat) {
  const wm = (warpMarkers || [])
    .map((m) => ({ beat: m.beat_time, sec: m.sample_time }))
    .sort((a, b) => a.sec - b.sec);
  if (wm.length < 2) {
    const spb = fallbackSecPerBeat || 0.5;
    const b0 = wm[0]?.beat ?? 0, s0 = wm[0]?.sec ?? 0;
    return (sec) => b0 + (sec - s0) / spb;
  }
  const last = wm.length - 1;
  return (sec) => {
    if (sec <= wm[0].sec) {
      const slope = (wm[1].beat - wm[0].beat) / ((wm[1].sec - wm[0].sec) || 1e-9);
      return wm[0].beat + (sec - wm[0].sec) * slope;
    }
    if (sec >= wm[last].sec) {
      const a = wm[last - 1], b = wm[last];
      const slope = (b.beat - a.beat) / ((b.sec - a.sec) || 1e-9);
      return b.beat + (sec - b.sec) * slope;
    }
    let i = 0; while (i < last - 1 && sec > wm[i + 1].sec) i++;
    const a = wm[i], b = wm[i + 1];
    const t = (sec - a.sec) / ((b.sec - a.sec) || 1e-9);
    return a.beat + t * (b.beat - a.beat);
  };
}
