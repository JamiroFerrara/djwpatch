// prep-runner.js - THE serialized, health-gated runner for every Live-mutating library op: Apply batches, "Warp + load", Complex Pro batches,
// `disk` (Analyze's Live half) and `stems`. Owns sequencing, health, accounting, broadcasts; the executors are INJECTED from server.js. docs/library-prep.md
//   - STRICTLY one executor in flight; ~300 ms between files.
//   - Order: fixes on warped clips, then Pro writes, then unwarped warps and disk conversions (the costly ones) last.
//   - `warpload` jobs (a DJ at a deck) insert right after the current file.
//   - Health gate per file. On a throw with Live unresponsive: WAIT ("waiting") up to the budget, reenumerate() after a disconnect, retry ONCE.
//     Never back -> HALT; the rest are "not-run" (proposals persist, so Apply again resumes).
//   - Ledger: applied | warped | review | pro | prepared | added | skipped | failed | not-run | cancelled.
//   - Store flips NEVER happen here (only in executors, after a verified write).
// "apply" and "prepare" runs speak the gridscan protocol; a standalone warpload / promode run is QUIET (unless inserted into a batch). status() reports any run.

// Typed failure: `reason` = live-timeout | warp-cancelled | verify-failed | clip-missing | deck-playing | being-edited | no-tempo | no-asd | cancelled; `msg` = a human line.
export function prepError(reason, msg) { const e = new Error(msg || reason); e.reason = reason; return e; }

const OK_OUTCOMES = new Set(["applied", "warped", "review", "pro", "prepared", "added", "loaded", "show"]);   // loaded / show = a stem song onto a deck / into the pool (docs/stems.md 4)

export function createPrepRunner(rawDeps) {
  const deps = {
    breatherMs: 300, healthBudgetMs: 120000, waitPollMs: 2000,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    pendingCount: () => 0,
    pendingDetail: () => null,
    reenumerate: async () => {},
    diag: null,
    ...rawDeps,
  };

  let running = false, cancelled = false, loud = false, runKind = null, halted = null;
  let runScope = null;            // job.scope: what the press covered ({ total, add }) vs the files this run touches
  let queue = [];                 // [{ entry, job }] - entry = { kind:"fix"|"warp"|"pro", file, name, ... }
  let cur = null;                 // the in-flight { entry, job }
  let phase = null, state = "working", waitSec = null;
  let done = 0, ok = 0, failed = 0, skippedN = 0;
  let ledger = [];                // [{ file, name, outcome, reason?, msg?, warn? }]
  let jobs = new Set();           // { kind, rows, resolve, settled }

  const totalNow = () => done + queue.length + (cur ? 1 : 0);

  function status() {
    return {
      running, kind: runKind, done, total: totalNow(),
      cur: cur ? (cur.entry.name || "") : null, curFile: cur ? (cur.entry.file || null) : null,
      phase, state, waitSec, ok, failed, skippedN, cancelling: running && cancelled, ...(runScope ? { scope: runScope } : {}),
    };
  }

  // ONE fold per broadcast: the detail carries the total, so the count is not computed a second time.
  const pending = () => { const d = deps.pendingDetail(); return { proposals: d ? d.total : deps.pendingCount(), detail: d }; };

  function progress() {
    if (!loud) return;
    deps.broadcast({
      t: "gridscan", running: true, applying: true, kind: runKind, done, total: totalNow(),
      cur: cur ? (cur.entry.name || "") : "", curFile: cur ? (cur.entry.file || null) : null,
      phase, state, ...(waitSec != null ? { waitSec } : {}), ok, failed, skippedN, cancelling: cancelled,
      ...(runScope ? { scope: runScope } : {}), ...pending(),
    });
  }

  // cheap first: fixes on warped clips, Pro writes, then unwarped warps and `disk` conversions (an interrupted run has banked the free work).
  const orderCls = (e) => (e.unwarped || e.kind === "disk" ? 2 : e.kind === "pro" ? 1 : 0);

  function failRow(e) { return { outcome: "failed", reason: (e && e.reason) || "error", msg: (e && e.message) || String(e) }; }

  function ledgerRow(item, row) {
    const r = { file: item.entry.file, name: item.entry.name || "", ...row };
    ledger.push(r); item.job.rows.push(r);
    if (OK_OUTCOMES.has(r.outcome)) ok++;
    else if (r.outcome === "skipped") skippedN++;
    else if (r.outcome === "failed") failed++;
    if (item.job.kind === "warpload" && !item.job.settled) {          // a warpload's caller awaits ITS file, not the run
      item.job.settled = true;
      if (r.outcome === "failed" || r.outcome === "not-run" || r.outcome === "cancelled") {
        item.job.reject(prepError(r.reason || r.outcome, r.msg || r.reason || r.outcome));
      } else item.job.resolve({ ok: true, ...r });
    }
    return r;
  }

  async function healthNow() {
    try { return !!deps.isConnected() && !!(await deps.bridgePing()); } catch { return false; }
  }

  // Wait for the bridge, broadcasting "waiting"; report whether a real DISCONNECT happened (the caller reenumerates).
  async function ensureHealthy() {
    if (await healthNow()) return { ok: true, reconnected: false };
    const t0 = deps.now();
    let sawDisconnect = !deps.isConnected();
    state = "waiting"; waitSec = 0; progress();
    while (deps.now() - t0 < deps.healthBudgetMs) {
      if (cancelled) { state = "working"; waitSec = null; return { ok: false, cancelled: true }; }
      await deps.sleep(deps.waitPollMs);
      if (!deps.isConnected()) sawDisconnect = true;
      if (await healthNow()) { state = "working"; waitSec = null; return { ok: true, reconnected: sawDisconnect }; }
      waitSec = Math.round((deps.now() - t0) / 1000); progress();
    }
    state = "working"; waitSec = null;
    return { ok: false, reason: deps.isConnected() ? "live-timeout" : "live-lost" };
  }

  async function exec(item) {
    const e = item.entry;
    phase = e.kind === "pro" ? "pro" : e.kind === "warp" || e.kind === "disk" || e.kind === "stems" ? "warp" : "fix";
    state = "working"; waitSec = null;
    progress();
    const hooks = {
      onPhase: (p) => { phase = p; waitSec = null; progress(); },
      onWait: (sec) => { waitSec = sec; progress(); },              // settle-wait: still "working", just slow (Live analyzing)
      isCancelled: () => cancelled,
    };
    // "disk" = PREPARE's Live half for a file with no set clip (docs/library.md 5): create, warp, grid, ledger, delete or keep (entry.keep).
    // "stems" = a STEM SONG, N files as one entry (server.js prepStemSong).
    const fn = e.kind === "warp" ? deps.executors.warpAndGrid : e.kind === "pro" ? deps.executors.setProMode : e.kind === "disk" ? deps.executors.prepareDisk : e.kind === "stems" ? deps.executors.stemSong : deps.executors.applyFix;
    const r = await fn(e, hooks);
    if (!r || !r.outcome) return { outcome: "failed", reason: "error", msg: "executor returned no outcome" };
    return r;
  }

  function drainAs(outcome, reason) {
    for (const item of queue) ledgerRow(item, { outcome, reason: reason || outcome });
    queue = [];
  }

  function summaryOf(rows) {
    const s = { applied: 0, warped: 0, pro: 0, review: 0, prepared: 0, added: 0, show: 0, loaded: 0, skipped: 0, failed: 0, notRun: 0, cancelled: 0 };
    for (const r of rows) {
      if (r.outcome === "applied") s.applied++;
      else if (r.outcome === "prepared") s.prepared++;             // a disk row Live has now analysed (the clip was deleted again)
      else if (r.outcome === "added") s.added++;                   // a disk row kept as a clip in the library track
      else if (r.outcome === "show") s.show++;                     // a stem song prepared into the pool
      else if (r.outcome === "loaded") s.loaded++;                 // a stem song loaded onto a deck
      else if (r.outcome === "warped") s.warped++;
      else if (r.outcome === "review") { s.warped++; s.review++; }   // review = warped, flagged for ears (a subset, not a bucket)
      else if (r.outcome === "pro") s.pro++;
      else if (r.outcome === "skipped") s.skipped++;
      else if (r.outcome === "failed") s.failed++;
      else if (r.outcome === "not-run") s.notRun++;
      else if (r.outcome === "cancelled") s.cancelled++;
    }
    return s;
  }

  function finalize() {
    const summary = summaryOf(ledger);
    const results = ledger.slice();
    const wasLoud = loud, wasHalted = halted, wasCancelled = cancelled, total = ledger.length, wasScope = runScope;
    running = false; cur = null; phase = null; state = "working"; waitSec = null; runKind = null; loud = false; runScope = null;
    if (wasLoud) {
      deps.broadcast({
        t: "gridscan", running: false, applying: true, done, total, summary, results,
        ...(wasHalted ? { halted: wasHalted } : {}), cancelled: wasCancelled, ...(wasScope ? { scope: wasScope } : {}), ...pending(),
      });
    }
    if (deps.diag) try { deps.diag.event("info", "grid", `prep run: ${JSON.stringify(summary)}${wasHalted ? ` halted=${wasHalted}` : ""}${wasCancelled ? " cancelled" : ""}`); } catch {}
    for (const j of jobs) {
      if (j.kind === "warpload") {                                    // settled per-entry; a job that never ran settles here
        if (!j.settled) { j.settled = true; j.reject(prepError(wasHalted || "cancelled", "prep run ended before this file ran")); }
      } else if (!j.settled) {
        j.settled = true;
        j.resolve({ ok: !wasHalted && !wasCancelled, summary: summaryOf(j.rows), results: j.rows, halted: wasHalted || null, cancelled: wasCancelled });
      }
    }
    jobs = new Set();
  }

  async function runLoop() {
    if (loud) deps.broadcast({ t: "gridscan", running: true, applying: true, kind: runKind, done: 0, total: totalNow(), ok, failed, skippedN, state, cancelling: false, ...(runScope ? { scope: runScope } : {}), ...pending() });
    while (queue.length) {
      if (cancelled) { drainAs("cancelled"); break; }
      cur = queue.shift();
      const pre = await ensureHealthy();                              // health gate BEFORE each file
      if (pre.cancelled) { ledgerRow(cur, { outcome: "cancelled", reason: "cancelled" }); cur = null; drainAs("cancelled"); break; }
      if (!pre.ok) { halted = pre.reason; ledgerRow(cur, { outcome: "not-run", reason: pre.reason }); cur = null; drainAs("not-run", pre.reason); break; }
      if (pre.reconnected) await deps.reenumerate();
      let row = null;
      try { row = await exec(cur); }
      catch (e) {
        if (e && e.reason === "cancelled") { cancelled = true; row = { outcome: "cancelled", reason: "cancelled" }; }
        else if (await healthNow()) { row = failRow(e); }             // Live is fine -> a real failure; no retry (deterministic)
        else {
          const w = await ensureHealthy();                            // Live went away mid-file -> wait for it
          if (w.cancelled) { cancelled = true; row = { outcome: "cancelled", reason: "cancelled" }; }
          else if (!w.ok) { halted = w.reason; row = failRow(e); }    // never came back -> halt after ledgering this file
          else {
            if (w.reconnected) await deps.reenumerate();              // clip handles are stale after a Live restart
            try { row = await exec(cur); }                            // retry ONCE (absolute-target plans are idempotent)
            catch (e2) {
              if (e2 && e2.reason === "cancelled") { cancelled = true; row = { outcome: "cancelled", reason: "cancelled" }; }
              else row = failRow(e2);
            }
          }
        }
      }
      ledgerRow(cur, row); done++; cur = null;
      progress();
      if (halted) { drainAs("not-run", halted); break; }
      if (cancelled) { drainAs("cancelled"); break; }
      if (queue.length) await deps.sleep(deps.breatherMs);            // breather: never hammer Live back-to-back
    }
    finalize();
  }

  function enqueue(job) {
    const entries = (job.entries || []).slice();
    if (job.kind === "apply") entries.sort((a, b) => orderCls(a) - orderCls(b));   // stable sort keeps store order within a class
    return new Promise((resolve, reject) => {
      const j = { kind: job.kind, rows: [], resolve, reject, settled: false };
      if (running) {
        if (job.kind !== "warpload") { resolve({ ok: false, busy: true }); return; }   // one batch at a time; the caller hints
        jobs.add(j);
        let at = 0;                                                                  // priority: ahead of the remaining batch,
        while (at < queue.length && queue[at].job.kind === "warpload") at++;         // but FIFO among queued drops (unshift made a second drop overtake the first)
        queue.splice(at, 0, ...entries.map((entry) => ({ entry, job: j })));
        progress();
        return;
      }
      running = true; cancelled = false; halted = null;
      runKind = job.kind; loud = job.kind === "apply" || job.kind === "prepare" || job.kind === "show";   // a batch the Library's activity line narrates
      runScope = job.scope || null;
      done = ok = failed = skippedN = 0; ledger = []; state = "working"; waitSec = null; phase = null;
      jobs = new Set([j]);
      queue = entries.map((entry) => ({ entry, job: j }));
      runLoop().catch((e) => { try { console.error("prep runner:", e && e.stack || e); } catch {} });
    });
  }

  return {
    enqueue,
    cancel: () => { if (running) { cancelled = true; progress(); } },   // the line flips to "Stopping" at once, not on the next phase
    loudRun: () => running && loud,
    status,
    currentFile: () => (cur ? cur.entry.file || null : null),
    busy: () => running,
  };
}
