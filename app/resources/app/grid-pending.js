// grid-pending.js - THE pending-grid-fix predicate over a grids.json record. Pure, no I/O.
//
// ONE rule for "does this record have grid work waiting", shared by the three readers in server.js that used to
// each test something slightly different:
//
//   - the Library ROW state      (gridStateForPath  -> the Status dot + `pendingKind` + the Show filter)
//   - the prep panel COUNT       (pendingProposalCount -> "N grid fixes ready", the Apply button's number)
//   - the APPLY batch            (gridApplyProposals -> what actually gets rewritten)
//
// They drifted, and the result was a panel offering work no row could show. `classifyClipGrid` writes
// `r.proposal` WITHOUT clearing `confirmedAt`, and gridStateForPath read `confirmedAt` first: the row came back
// "ok" (green, "grid verified", no pendingKind) while the count and the Apply batch - which filtered on
// `r.proposal` alone - still counted it. The user saw "1 grid fix ready" naming no track, a Show filter with
// nothing to reveal, and an Apply they could not audit. If you add a fourth reader, route it through here.
//
// A proposal the CURRENT grid already satisfies is dead weight: the record was confirmed FROM that very proposal
// and the proposal was never cleared, so applying it would rewrite the same lines. Same tempo AND same phase =
// moot. Same tempo, DIFFERENT phase is REAL work - that is the "a detector upgrade heals a mis-gridded library"
// case (v2 moves the downbeat, not the BPM), and hiding it is what let a genuinely off-phase grid sit unnoticed
// behind a green dot.

const PHASE_TOL_SEC = 0.030;   // the same 30 ms phase gate classifyClipGrid blesses on - keep them equal
const BPM_TOL_REL = 0.005;     // 0.5%, the tempo-agreement gate used throughout the classifier

// Does the record's CONFIRMED grid already deliver what its proposal asks for?
export function proposalIsMoot(r) {
  const p = r && r.proposal;
  if (!p || !r.confirmedAt || !(r.bpm > 0) || !(p.bpm > 0)) return false;
  if (Math.abs(r.bpm - p.bpm) / p.bpm > BPM_TOL_REL) return false;        // different tempo -> real work
  if (r.anchorSec == null || p.anchorSec == null) return false;           // can't compare phase -> assume real
  const spb = 60 / p.bpm;
  let d = (p.anchorSec - r.anchorSec) % spb;                              // phase distance, wrapped to +/- half a beat
  if (d > spb / 2) d -= spb;
  if (d < -spb / 2) d += spb;
  return Math.abs(d) <= PHASE_TOL_SEC;
}

// A proposal still worth showing the user (confident OR review - the row state picks which bucket).
export const liveProposal = (r) => !!(r && r.proposal && !proposalIsMoot(r));

// ...and confident + usable enough to join an Apply batch. Review proposals need ears, not a batch.
export const livePendingFix = (r) =>
  liveProposal(r) && !r.proposal.review && r.proposal.bpm > 0 && r.proposal.anchorSec != null;

// ---- THE REACHABILITY RULE (docs/library-prep.md) ------------------------------------------------------------
// A proposal is WORK only while the Library lists a row for its file. The store is global, so it also holds
// proposals for files that are in neither the open set nor a Place: counting one was the 2026-09-12 bug ("1 grid
// fix ready - 1 on track not in this set", over an Apply that could only answer "Clip not found"). Those records
// are left untouched and uncounted. The home also decides the verb: "set" = marker ops on the clip, "disk" = the
// conversion writes it (prepDisk), "cloud" = the row is here but its audio is not, so the fix waits for a Download.
export function fixHome({ source = "set", avail = "ok", missing = false, mounted = true } = {}) {
  if (missing || mounted === false || avail === "missing") return null;
  if (source !== "disk") return "set";   // "set"/"both": the clip is in the open set, whatever the file is doing
  if (avail === "online") return "cloud";
  return "disk";
}
// Which of those a run can write TODAY. Everything else is counted and shown, never pressed.
export const writableFix = (e) => !!e && e.home !== "cloud";
export const rowFixHome = (row) => (row && row.file
  ? fixHome({ source: row.source, avail: row.avail, missing: !!(row.status && row.status.missing) })
  : null);
// file -> home for every row that can host grid work (paths as both sides record them, like the old in-set test).
export function reachIndex(rows) {
  const m = new Map();
  for (const r of rows || []) { const h = rowFixHome(r); if (h) m.set(r.file, h); }
  return m;
}
// THE ONE LIST the panel counts and the batch runs.
export function pendingFixEntries(records, reach) {
  const out = [];
  for (const fp of Object.keys(records || {})) {
    const r = records[fp];
    if (!livePendingFix(r)) continue;
    const home = reach ? reach.get(r.path) : null;
    if (!home) continue;
    out.push({ fp, file: r.path, home, name: r.name || "" });
  }
  return out;
}
