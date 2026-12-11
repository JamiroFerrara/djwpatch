// WARP MODE PER CUE - the pure half of the section model (docs/transport-cue.md 8d).
// A hot cue may carry one of Live's warp modes; it governs the SECTION from that cue to the next cue with a mode.
export const WARP_MODES = Object.freeze([
  { id: 0, name: "Beats", code: "BT" }, { id: 1, name: "Tones", code: "TN" }, { id: 2, name: "Texture", code: "TX" },
  { id: 3, name: "Re-Pitch", code: "RP" }, { id: 4, name: "Complex", code: "CX" }, { id: 6, name: "Complex Pro", code: "PRO" },
]);
export function isWarpMode(id) { return WARP_MODES.some((w) => w.id === id); }
export function modeName(id) { const w = WARP_MODES.find((x) => x.id === id); return w ? w.name : ""; }
// The mode-carrying cues of a merged hot-cue map ({slot -> {beat, mode?}}), sorted by beat (slot order breaks ties).
export function modeCues(hotCues) {
  const out = [];
  for (const [slot, c] of Object.entries(hotCues || {})) if (c && Number.isFinite(c.beat) && Number.isInteger(c.mode)) out.push({ beat: c.beat, mode: c.mode, slot: +slot });
  return out.sort((a, b) => a.beat - b.beat || a.slot - b.slot);
}
// The cue whose section `beat` sits in: the LAST mode cue at or before it, or null (= the clip's own mode).
export function governingCue(hotCues, beat, eps = 1e-4) {
  let g = null;
  for (const c of modeCues(hotCues)) { if (c.beat <= beat + eps) g = c; else break; }
  return g;
}
// The next mode cue strictly ahead of `beat`, or null.
export function nextModeCue(hotCues, beat, eps = 1e-4) {
  for (const c of modeCues(hotCues)) if (c.beat > beat + eps) return c;
  return null;
}
