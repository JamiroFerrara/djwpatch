// eject-restore.js - pure: WHEN an ejected clip may be written home.
//
// An eject issues a QUANTIZED stop, so the clip sounds on for up to a grid period. Nothing the DJ can hear may be
// written to it before that stop LANDS (docs/transport-cue.md 8e, 8f), and once it has, the clip must go home whole:
// the .als is never left altered. The only signal is the track's playing_slot_index leaving the ejected slot (Live
// reports -2 the same sample the position stops advancing; `clip.is_playing` is useless here - it goes false the
// instant the stop is QUEUED).
//
// Rules (each one a way the wait can go wrong):
//  - A read we could not make decides NOTHING: a failed or missing playing_slot_index waits, it never counts as landed.
//  - Live's transport stopping, or the bridge going down, ends the wait: the clip cannot be sounding.
//  - A stop can be silently swallowed (probe E), so past the budget we ASK AGAIN exactly once, and only while the
//    ejected slot is still the one playing - a re-issued stop must never hit a clip loaded after the eject.
//  - Past the budget a second time the clip goes home regardless: an altered clip left in the set is worse than a
//    write the DJ may still hear on a track they ejected a bar ago.

export const EJECT_POLL_MS = 150;                                  // the backstop poll; the slot listener is the fast path
export const EJECT_RIDE_POLL_MS = 1000;                            // a clip left playing on a track that is no deck any more: one read a second until it stops

/** The same budget a quantized stop gets (armStopWatch): 2 grid periods + 1.5 s, floor 2.5 s. */
export function ejectBudgetMs(quantPeriodMs) {
  return Math.max(2500, 2 * (Number(quantPeriodMs) || 0) + 1500);
}

/**
 * @param {{idx:number|null|undefined, slot:number, isPlaying:boolean, connected:boolean, overdue:boolean, retried:boolean}} s
 *   idx = the track's playing_slot_index just read (null/undefined = the read failed), slot = the ejected one.
 * @returns {"wait"|"home"|"retry"}
 */
export function ejectVerdict(s) {
  const unread = s.idx === null || s.idx === undefined;
  const sounding = !unread && !!s.connected && !!s.isPlaying && s.idx === s.slot;
  if (!unread && !sounding) return "home";                         // the stop landed (or nothing can be sounding any more)
  if (!s.overdue) return "wait";
  return sounding && !s.retried ? "retry" : "home";
}
