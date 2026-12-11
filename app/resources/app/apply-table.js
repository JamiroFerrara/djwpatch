// The apply times of the TIMED fallback (docs/transport-cue.md 7d-7f, 8h): this Mac's measured ms from a write to Live applying it,
// for the paths THE LAUNCH does not cover (SNAP None exits, unwarped clips, a clip's own loop, an old Live script).
export const APPLY_TABLE = {
  SLIP_MOVE_APPLY_MS: 222, NUDGE_APPLY_MS: 250, LOOP_SETTLE_MS: 350, SCRUB_SETTLE_MS: 260,
  SLIDE_APPLY_MS: 285, SLIDE_APPLY_MIN_MS: 224, SLIDE_EARLY_OUT_MS: 600, SLIDE_EARLY_WRAP_MS: 400,
  SLIP_OFF_APPLY_MS: 360, SLIP_LAND_MAX_MS: 420, SLIP_OFF_LEAD_MS: 800, SLIP_WIDEN_FLOOR_MS: 220,
  SLIP_OFF_SETTLE_MS: 450,
};
