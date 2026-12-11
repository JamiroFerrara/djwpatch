// key-shift.js - KEY SHIFT math for the server; the implementation is ui/key-shift.js (one copy, docs/key-shift.md).
import "./ui/key-shift.js";

export const KeyShift = globalThis.KeyShift;
export const {
  SEMI_CAP, SYNC_CAP, FINE_MAX, COARSE_MAX, REPITCH,
  camParse, foldSemis, shiftCam, keyCompatible, relation, syncCandidates, syncSolve, syncAction,
  soundingKey, split, pitchTarget, pairCents, fineWriteValue, pitchWrites, clampShift, shiftLabel, shiftRefusal, camelotColor,
} = KeyShift;
