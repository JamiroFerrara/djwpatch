// render-geometry.js - the ONE render-range computation (pure), shared byte-for-byte by buildDeck and clipAnalysisGeometry (both key the analysis
// cache with it: any drift misses the cache). docs/transport-cue.md 8c
import { makeSecToBeat } from "./warp-grid.js";
import { SHADOW_GAP } from "./warp-writer.js";

// RENDER RANGE [beat0, beat0+totalBeats] - moving the launch cue NEVER reshapes the waveform:
//   LOOPING  -> the loop brace (content that tiles).
//   ONE-SHOT -> the FULL track, origin pinned LOW (0, or lower for a warped intro: loBeat).
// startBeat = the START MARKER (launch cue / parked playhead), inside the range.
// LOOP OVERLAY: an active DJ loop or the clip's own sub-region loop renders as an amber BRACKET over the full track; the caller then reports
// looping:false (one-shot paths) with a `loop` overlay. A clip whose loop IS the whole clip keeps the tiled view.
// NEGATIVE-BEAT INTRO: a warped intro plays at negative beats, so the origin extends down (totalBeats grows, the right edge stays).
export function renderGeometry({ startMarker, loopStart, loopEnd, endMarker, lengthBeats, sigNum, looping, dj, warpMarkers, warping, spbFallback, sampleSecs }) {
  const sig = sigNum || 4;
  // FULL-RANGE rule: a deck always shows the WHOLE file (range markers say where a launch begins, not where audio is). The warp grid maps the file's
  // duration (sample_length / sample_rate) to beats; unwarped ranges are already seconds. Capped so a damaged grid can't balloon the range.
  const secToBeat = (warping !== false && warpMarkers && warpMarkers.length)
    ? makeSecToBeat(warpMarkers, spbFallback || 0.5) : null;
  let audio0 = null;
  if (secToBeat) { const a = secToBeat(0); if (Number.isFinite(a)) audio0 = a; }
  // AUDIO END: end_marker can be far past the audio (2330.9 vs 908.5 measured, persisted in the .als). Map the true duration through the grid instead,
  // but only override when they disagree by more than a bar (a healthy clip keeps its exact value and cache key; MP3 is ~0.3 beats off).
  let audioEnd = null;
  if (sampleSecs > 0 && Number.isFinite(sampleSecs)) {
    const e = warping === false ? sampleSecs
            : (warpMarkers && warpMarkers.length >= 2) ? secToBeat(sampleSecs) : null;   // one marker = no measured slope: leave the markers in charge
    if (Number.isFinite(e) && e > 0 && e <= 100000) audioEnd = e;
  }
  let trackEnd = Math.max(1, endMarker || lengthBeats);
  if (audioEnd != null && Math.abs(trackEnd - audioEnd) > sig) trackEnd = audioEnd;
  const fullLen = Math.max(1, trackEnd, loopEnd || 0);
  const loopLen = (loopEnd != null && loopStart != null) ? (loopEnd - loopStart) : 0;
  // A looping clip with audio BEFORE the loop is a sub-region loop: full track + brace overlay (the plain-looping branch keeps beat0 = loopStart). 0.01 absorbs float noise.
  const savedOverlay = (!dj && looping && loopLen > 0 &&
      ((loopStart || 0) > 0.01 || fullLen > loopEnd + 0.01 || (audio0 != null && audio0 < (loopStart || 0) - 0.01)))
    ? { inBeat: loopStart || 0, beats: loopLen, bars: loopLen / sig } : null;            // a saved loop that's a sub-region of the track
  const overlay = dj ? { inBeat: dj.inBeat, beats: dj.beats, bars: dj.bars } : savedOverlay;
  let loBeat = Math.min(0, startMarker, loopStart || 0);
  if (audio0 != null && audio0 < loBeat) loBeat = Math.max(audio0, loBeat - 4096);
  const startBeat = startMarker || 0;
  const beat0 = overlay ? loBeat : (looping ? (loopStart || 0) : loBeat);
  const upperBeat = overlay ? fullLen
                        : looping ? (loopStart || 0) + Math.max(1, loopLen || lengthBeats)
                                  : trackEnd;
  const totalBeats = Math.max(1, upperBeat - beat0);
  return { overlay, startBeat, beat0, totalBeats };
}

// PREDICTED GEOMETRY OF A CREATED CLIP (docs/library.md 5): start/loop_start 0, looping off, end = the audio end, then the app's flat targets read back
// with the SHADOW marker. What renderGeometry will see, without creating the clip. `sampleSecs` = our decoder's frames / rate; `spbFallback` = the set's
// seconds per beat.
export function predictCreatedClipGeometry({ sampleSecs, targets, sigNum = 4, spbFallback = 0.5 }) {
  if (!(sampleSecs > 0) || !Array.isArray(targets) || !targets.length) return null;
  const reals = targets.map((t) => ({ beat_time: +t.beat, sample_time: +t.sec }));
  const last = reals[reals.length - 1], prev = reals[reals.length - 2] || null;
  const slope = prev && last.beat_time !== prev.beat_time ? (last.sample_time - prev.sample_time) / (last.beat_time - prev.beat_time) : spbFallback;
  const shadow = { beat_time: last.beat_time + SHADOW_GAP, sample_time: last.sample_time + SHADOW_GAP * slope };
  const warpMarkers = reals.concat([shadow]);
  const endBeat = makeSecToBeat(warpMarkers, spbFallback)(sampleSecs);   // the audio end on the new grid = Live's end_marker / loop_end after warp-on (measured by phase 3)
  const g = renderGeometry({ startMarker: 0, loopStart: 0, loopEnd: endBeat, endMarker: endBeat, lengthBeats: endBeat, sigNum, looping: false, dj: null, warpMarkers, warping: true, spbFallback, sampleSecs });
  return { warpMarkers, beat0: g.beat0, totalBeats: g.totalBeats, startBeat: g.startBeat, endBeat, warping: true };
}
