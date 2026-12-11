// bridge-health.js - shared bridge health probes + the warp settle-verify loop (docs/library-prep.md).
//
// Why this exists: `clip.set("warping", true)` resolves on Live's property-write ACK, NOT on analysis
// completion. On a NEVER-warped file Live launches its full modal auto-warp analysis (10-60s+ for long
// tracks); reading markers or issuing more writes during it is what wedged Live in the 11-track Apply bug.
// warpSettle() is the belt-and-braces answer: after ANY warp toggle, poll until `warping` reads true and the
// marker array is STABLE across two reads, treating read timeouts as "Live busy - keep waiting", a persistent
// false as "the user cancelled Live's dialog" (Windows), and a blown budget as "Live gone".
//
// createBridgeHealth(deps) factory (license.js convention): `ableton` + an `isConnected()` getter come from
// server.js; sleep/now are injectable for tests. All exports are safe to call with Live down - they answer
// false / {ok:false} instead of throwing bridge errors upward.

import { prepError } from "./prep-runner.js";

export function createBridgeHealth({ ableton, isConnected, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() }) {

  // race a bridge promise against a local timer WITHOUT leaving a dangling timeout behind
  function raceTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(prepError("live-timeout", `bridge read timed out (${ms}ms)`)), ms);
      promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  }

  // Cheap health probe: ONE scalar read raced against ~2s. Any resolution = the bridge answers; a rejection
  // or the race losing = Live busy/gone. Never throws.
  async function bridgePing(timeoutMs = 2000) {
    if (!isConnected()) return false;
    try { await raceTimeout(ableton.song.get("current_song_time"), timeoutMs); return true; }
    catch { return false; }
  }

  // Poll until the bridge is healthy again (or the budget/cancel ends the wait). onWait(sec) fires per poll so
  // the caller can broadcast an honest "Waiting for Live..." line. Reason mirrors the prep taxonomy.
  async function waitForBridge({ budgetMs = 120000, pollMs = 2000, onWait = null, isCancelled = null } = {}) {
    const t0 = now();
    while (now() - t0 < budgetMs) {
      if (isCancelled && isCancelled()) return { ok: false, reason: "cancelled" };
      if (await bridgePing()) return { ok: true };
      if (onWait) try { onWait(Math.round((now() - t0) / 1000)); } catch {}
      await sleep(pollMs);
    }
    return { ok: false, reason: isConnected() ? "live-timeout" : "live-lost" };
  }

  // The settle-verify loop after a warp toggle. Resolves { markers, ms } once `warping` reads true AND
  // warp_markers is byte-stable across two reads ~800ms apart (Live done writing the analysis grid). Throws
  // prepError: "warp-cancelled" when warping reads false repeatedly after having been requested (the user
  // cancelled Live's analyze dialog - one flaky read is NOT enough, the property can lag the request),
  // "cancelled" on a user cancel, "live-timeout" when the budget runs out. Cost when Live warps instantly
  // (the looping side-door fast path): one warping read + two marker reads (~0.8s).
  async function warpSettle(clip, { budgetMs = 300000, onWait = null, isCancelled = null, stableMs = 800, readTimeoutMs = 5000 } = {}) {
    const t0 = now();
    let falseReads = 0, lastSig = null;
    const waited = () => { if (onWait && now() - t0 > 2500) try { onWait(Math.round((now() - t0) / 1000)); } catch {} };
    while (now() - t0 < budgetMs) {
      if (isCancelled && isCancelled()) throw prepError("cancelled", "cancelled during warp settle");
      let warping;
      try { warping = await raceTimeout(clip.get("warping"), readTimeoutMs); }
      catch { waited(); await sleep(1000); continue; }                 // read hung/rejected = Live busy (modal) -> keep waiting
      if (warping === false) {
        if (++falseReads >= 3) throw prepError("warp-cancelled", "warping never engaged (analyze dialog cancelled in Live?)");
        waited(); await sleep(1500); continue;
      }
      falseReads = 0;
      let markers;
      try { markers = await raceTimeout(clip.get("warp_markers"), readTimeoutMs); }
      catch { waited(); await sleep(1000); continue; }
      const sig = JSON.stringify((markers || []).map((m) => [Math.round(m.beat_time * 1e6), Math.round(m.sample_time * 1e6)]));
      if (markers && markers.length && sig === lastSig) return { markers, ms: now() - t0 };   // stable across two reads -> settled
      lastSig = sig;
      waited();
      await sleep(stableMs);
    }
    throw prepError("live-timeout", "Live did not finish warping within the settle budget");
  }

  return { bridgePing, waitForBridge, warpSettle };
}

// THE RECONNECT REWIRE, one at a time and never skipped: a connect that lands while the last rewire still runs (its commands
// waiting out a stalled Live) asks for one more after it, or the new connection keeps only the listeners the old rewire added
// after it opened (the audit, 2026-10-03).
export function createRewireGate(run) {
  let running = false, again = false;
  return function request() {
    if (running) { again = true; return null; }
    running = true;
    const loop = async () => {
      try { do { again = false; await run(); } while (again); }
      finally { running = false; }
    };
    return loop();
  };
}
