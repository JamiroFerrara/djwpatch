// batch-steps.js - pure ONE PASS PER VERB helpers (docs/transport-cue.md 8g): the verdict on a batch_js reply, and the restore's plan.

// The runner's reply -> its results, or a throw: a refused step carries e.step and e.results, a malformed reply carries neither.
export function batchVerdict(steps, reply) {
  if (!reply || !Array.isArray(reply.results)) throw new Error("batch: malformed reply");
  if (reply.error) {
    const st = steps[reply.error.step] || [];
    const e = new Error(`batch step ${reply.error.step} (${st.slice(0, 2).join(" ")}): ${reply.error.msg}`);
    e.step = reply.error.step; e.results = reply.results; throw e;
  }
  return reply.results;
}

// A plain clip's way home as steps: looping on, the brace end-first, the marker, the Loop switch to its base.
// onEndRefused = the start-first list when Live refuses the end (it sits behind the current start), null when there is no brace to order.
// isMarker(steps, k) = step k is the marker write (a refused marker leaves only the switch owed).
export function restorePlan(orig) {
  const brace = orig.loopStart != null && orig.loopEnd != null && orig.loopEnd > orig.loopStart;
  const sw = ["set", "looping", !!orig.looping], marker = orig.startMarker != null ? [["set", "start_marker", orig.startMarker]] : [];
  const ends = orig.loopEnd != null ? [["set", "loop_end", orig.loopEnd]] : [], starts = orig.loopStart != null ? [["set", "loop_start", orig.loopStart]] : [];
  return { first: [["set", "looping", true], ...ends, ...starts, ...marker, sw], onEndRefused: brace ? [...starts, ...ends, ...marker, sw] : null, switchOnly: [sw] };
}
export const isMarker = (steps, k) => !!(steps[k] && steps[k][1] === "start_marker");
