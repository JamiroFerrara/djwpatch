// midi-clock.js - OPTIONAL MIDI clock OUT: slaved hardware (first target: the Neuzeit DROP) runs at Live's tempo with its bars on Live's bars. docs/midi.md
// DETACHABLE (dynamically imported). NO CONFIG of its own: ON when an enabled device's map declares `"clock": true`; `{ "transport": false }` = tempo only.
// The slave (DROP manual v2.01 p48-50): 0xF8 at 24 ppqn, continuous while stopped is fine. Bars have no clock encoding: the slave anchors bar 1 on the
// FIRST CLOCK AFTER Start (0xFA), so send Stop, Start just BEFORE the bar line, then the first 0xF8 ON it. NO CLOCK BETWEEN START AND THE LINE.
// No Song Position Pointer (the DROP recommends it off when slaved).
// TIMING (measured): a drift-corrected setTimeout chain on an absolute grid wakes within < 1 ms.
//   - PULSES ARE COUNTED, NEVER SKIPPED: a late wake pays owed pulses in a burst (the bar count never slips).
//   - Except a REAL gap (> STALL_MS): re-base at `now` and re-stage the anchor.
//   - PC vs audio clock drift (~100 ppm): a locked clock polls current_song_time every POLL_MS and trims the rate by <= MAX_TRIM (a slow PLL);
//     an error past a beat is a relocate: re-anchor at the next bar.
// Seams: getTargets() -> [{ port, transport }], getLive(), isLiveUp(), getSongTime() -> Promise<beats>, send/canSend, log, now(), timers.

export const PPQN = 24;
export const MSG_CLOCK = 0xf8, MSG_START = 0xfa, MSG_STOP = 0xfc;

export const POLL_MS = 10000;        // PLL cadence while locked (first poll sooner, POLL_FIRST_MS after anchor)
export const POLL_FIRST_MS = 3000;
export const MAX_TRIM = 0.002;       // +-0.2% rate steer: catches ~20ms of drift per 10s poll at 120 BPM
export const TRIM_GAIN = 0.1;        // beats of phase error -> trim (P-only; residual err at 100ppm skew ~0.5ms)
export const STALL_MS = 250;         // owed-pulse grace: pay back up to this much lateness pulse-for-pulse
export const ANCHOR_LEAD_MS = 120;   // a staged anchor needs this much runway to the bar line, else next bar
export const RTT_MAX_MS = 80;        // a songTime fetch slower than this is congestion, not a sample

export function createClock({ getTargets, getLive, isLiveUp, getSongTime, send, canSend, log, now, timers }) {
  const _now = now || (() => performance.now());
  const _timers = timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) };
  const _log = log || (() => {});
  const DBG = process.env.DJ_MIDI_DEBUG === "1";

  let running = false;
  let timer = null;
  let nextDue = 0;             // wall ms of the next pulse on the grid
  let trim = 0;                // PLL rate steer, + = run faster, |trim| <= MAX_TRIM
  let mode = "free";           // "free" = tempo broadcast only | "locked" = pulse 0 sat on a Live bar line
  let anchorBeat = 0;          // Live beat of pulse 0 (locked)
  let pulses = 0;              // pulses sent since the anchor (locked)
  let pending = null;          // staged anchor { startAt, barWall, barBeat } - Stop/Start go out at startAt
  let anchoring = false;       // one songTime fetch in flight at a time
  let polling = false;
  let pollAt = Infinity;
  let wasPlaying = false;
  let dbgMaxLate = 0, dbgPulses = 0, dbgAt = 0;

  const tempoNow = () => { const t = getLive().tempo; return t > 0 ? t : 120; };
  const barBeats = () => { const s = +getLive().sig; return s > 0 ? s : 4; };
  const interval = () => (60000 / (tempoNow() * PPQN)) * (1 - trim);
  const anyTransport = () => (getTargets() || []).some((t) => t.transport);

  function sendAll(bytes, transportMsg) {
    for (const t of getTargets() || []) {
      if (transportMsg && !t.transport) continue;   // "clock": { "transport": false } = 0xF8 only
      if (canSend(t.port)) send(t.port, bytes);
    }
  }

  // Stage Stop+Start at the next bar line >= ANCHOR_LEAD_MS out (the fetch RTT halved). Failure is quiet: free-run, retry on the next edge / poll.
  async function requestAnchor() {
    if (anchoring || !running || !anyTransport()) return;
    anchoring = true;
    try {
      const t0 = _now();
      const beat = await getSongTime();
      const t1 = _now();
      if (!running || !Number.isFinite(+beat)) return;
      const live = getLive();
      if (!live.isPlaying) return;               // transport stopped while we fetched
      const mspb = 60000 / tempoNow();
      const bb = barBeats();
      const atWall = (t0 + t1) / 2;              // Live sat at `beat` about here
      let bar = Math.floor(+beat / bb + 1) * bb; // strictly the NEXT bar line
      let barWall = atWall + (bar - +beat) * mspb;
      while (barWall - _now() < ANCHOR_LEAD_MS) { bar += bb; barWall += bb * mspb; }
      const pre = Math.min(10, interval() * 0.6);   // Start goes out this far before the line - clear of the pulse spacing at any tempo
      pending = { startAt: barWall - pre, barWall, barBeat: bar };
      arm();                                     // the startAt deadline may be nearer than the next pulse
    } catch (e) { _log("anchor failed: " + (e && e.message ? e.message : e)); }
    finally { anchoring = false; }
  }

  // The slow PLL: compare our pulse count against Live's song position, steer the rate a little.
  async function pollPhase() {
    if (polling || !running) return;
    polling = true;
    pollAt = _now() + POLL_MS;
    try {
      const t0 = _now();
      const beat = await getSongTime();
      const t1 = _now();
      if (!running || mode !== "locked" || pending || !Number.isFinite(+beat)) return;
      if (t1 - t0 > RTT_MAX_MS) return;          // congested bridge: not a usable sample
      const mid = (t0 + t1) / 2;
      const ourBeat = anchorBeat + (pulses - (nextDue - mid) / interval()) / PPQN;
      const err = +beat - ourBeat;               // + = Live is ahead of our grid
      if (Math.abs(err) > 1) {                   // that is a transport relocate, not drift
        _log(`phase step of ${err.toFixed(2)} beats (relocate?) - re-anchoring at the next bar`);
        mode = "free"; trim = 0;
        requestAnchor();
        return;
      }
      trim = Math.max(-MAX_TRIM, Math.min(MAX_TRIM, err * TRIM_GAIN));
      if (DBG) _log(`pll err ${(err * 60000 / tempoNow() / 1).toFixed(1)}ms trim ${(trim * 1e6).toFixed(0)}ppm`);
    } catch { /* bridge hiccup: next poll */ }
    finally { polling = false; }
  }

  function wake() {
    timer = null;
    if (!running) return;
    const t = _now();
    const live = getLive();
    const playing = !!(isLiveUp() && live.isPlaying);
    // Transport edges: Play -> lock bars at the next bar line. Stop (or the bridge gone) -> one Stop; the clock keeps running (tempo held).
    if (playing !== wasPlaying) {
      wasPlaying = playing;
      if (playing) requestAnchor();
      else { if (mode === "locked" || pending) sendAll([MSG_STOP], true); mode = "free"; pending = null; trim = 0; pollAt = Infinity; }
    }
    // A staged anchor coming due: Stop + Start now, pulse 0 lands ON the bar line (nextDue = barWall).
    if (pending && t >= pending.startAt) {
      sendAll([MSG_STOP], true);
      sendAll([MSG_START], true);
      mode = "locked"; anchorBeat = pending.barBeat; pulses = 0; trim = 0;
      nextDue = pending.barWall;
      pollAt = _now() + POLL_FIRST_MS;
      pending = null;
      _log(`locked: bar at Live beat ${anchorBeat}`);
    }
    // The pulse grid. Owed pulses burst (the count is law); a REAL gap re-bases instead of machine-gunning.
    let sent = 0;
    while (nextDue <= t + 0.25) {
      if (t - nextDue > STALL_MS) {
        _log(`stall of ${Math.round(t - nextDue)}ms - re-basing the grid` + (mode === "locked" ? " and re-anchoring" : ""));
        nextDue = t;
        if (mode === "locked") { mode = "free"; trim = 0; requestAnchor(); }
        continue;
      }
      // No clock between a staged Start and its bar line - a pulse there would BE the downbeat, early.
      if (pending && nextDue >= pending.startAt - 1) { nextDue = pending.barWall; break; }
      if (DBG) { const late = t - nextDue; if (late > dbgMaxLate) dbgMaxLate = late; dbgPulses++; }
      sendAll([MSG_CLOCK], false);
      pulses++;
      nextDue += interval();
      if (++sent > 64) { nextDue = t + interval(); break; }   // backstop, unreachable below STALL_MS
    }
    if (mode === "locked" && playing && t >= pollAt) pollPhase();
    if (DBG) { if (!dbgAt) dbgAt = t; else if (t - dbgAt >= 5000) { _log(`${(dbgPulses / ((t - dbgAt) / 1000)).toFixed(1)} pulses/s, max wake lateness ${dbgMaxLate.toFixed(2)}ms`); dbgPulses = 0; dbgMaxLate = 0; dbgAt = t; } }
    arm();
  }

  function arm() {
    if (!running) return;
    if (timer != null) { _timers.clear(timer); timer = null; }
    let due = nextDue;
    if (pending && pending.startAt < due) due = pending.startAt;
    const wait = Math.max(0, due - _now());
    timer = _timers.set(wake, wait);
    if (timer && timer.unref) timer.unref();
  }

  function start() {
    if (running) return;
    running = true;
    mode = "free"; pending = null; trim = 0; pulses = 0; wasPlaying = false; pollAt = Infinity;
    nextDue = _now() + interval();
    arm();
  }

  // Leave the slave STOPPED, never running orphaned on the last tempo.
  function stop() {
    if (!running) return;
    running = false;
    if (timer != null) { _timers.clear(timer); timer = null; }
    if (mode === "locked" || pending) { try { sendAll([MSG_STOP], true); } catch {} }
    mode = "free"; pending = null; trim = 0;
  }

  // clock.resync: re-anchor bar 1 at the next bar line (the DROP's ReSync, from a pad).
  function resync() {
    if (!running || mode === "free" && !getLive().isPlaying) return;
    requestAnchor();
  }

  return { start, stop, resync, wake, pending: () => !!pending, mode: () => mode,
    _state: () => ({ running, nextDue, pulses, anchorBeat, trim, pollAt }) };   // tests read, never write
}
