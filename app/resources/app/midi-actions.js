// midi-actions.js - the MIDI action registry: action id -> definition (the contract with mapping files, "do": "deck1.play").
// Dispatch goes through the core seam (the same functions the UI calls); defs say which control kind fits and how LEDs read state. Pure, no I/O.

// ---- Live's volume dB curve (from ui/mixer.js VOL_CURVE): a hardware fader lands the same value as the on-screen one ----
const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const VOL_DB = [null, -57.2, -48.6, -41.0, -34.4, -28.8, -24.2, -20.6, -18.0, -16.0, -14.0, -12.0, -10.0, -8.0, -6.0, -4.0, -2.0, 0.0, 2.0, 4.0, 6.0];
const DB_BOT = -60, DB_FLOOR = -90;
function valueToDb(v) { v = clamp01(v); if (v <= 0.05) return lerp(DB_FLOOR, VOL_DB[1], v / 0.05); const x = v / 0.05, i = Math.min(19, Math.floor(x)); return lerp(VOL_DB[i], VOL_DB[i + 1], x - i); }
function dbToValue(db) { if (db >= VOL_DB[20]) return 1; if (db <= VOL_DB[1]) return clamp01(lerp(0, 0.05, (db - DB_FLOOR) / (VOL_DB[1] - DB_FLOOR))); for (let i = 1; i < 20; i++) if (db <= VOL_DB[i + 1]) return (i + (db - VOL_DB[i]) / (VOL_DB[i + 1] - VOL_DB[i])) * 0.05; return 1; }
const dbToPos = (db, top) => clamp01((db - DB_BOT) / (top - DB_BOT));
const posToDb = (p, top) => DB_BOT + clamp01(p) * (top - DB_BOT);
const V_INF = 0.05;
// User curve (keep in sync with ui/mixer.js VOL_CURVE): fc = { curve, max } from faderCfg(); unknown -> Live's curve, +6 dB top.
// dB(p) = top + 20*e*log10(p): e=1 linear, e=2 smooth, e=0.6 fast.
const FADER_EXP = { linear: 1, smooth: 2, fast: 0.6 };
export const volPosToValue = (p, fc) => {
  const top = fc && fc.max === 0 ? 0 : 6, e = (fc && FADER_EXP[fc.curve]) || 0;
  if (e) return p <= 0 ? 0 : dbToValue(top + 20 * e * Math.log10(clamp01(p)));
  const pInf = dbToPos(valueToDb(V_INF), top);
  return p <= pInf ? clamp01(p / pInf) * V_INF : dbToValue(posToDb(p, top));
};
export const volValueToPos = (v, fc) => {
  const top = fc && fc.max === 0 ? 0 : 6, e = (fc && FADER_EXP[fc.curve]) || 0;
  if (e) return v <= 0 ? 0 : clamp01(Math.pow(10, (valueToDb(v) - top) / (20 * e)));
  const pInf = dbToPos(valueToDb(V_INF), top);
  return v <= V_INF ? clamp01(v / V_INF) * pInf : dbToPos(valueToDb(v), top);
};

const LOOP_MIN = 0.25, LOOP_MAX = 32;
export const clampBars = (b, dflt) => { b = Math.abs(Number(b)); return isFinite(b) && b > 0 ? Math.max(LOOP_MIN, Math.min(LOOP_MAX, b)) : dflt; };

// Live-style Min/Max for absolute knobs: % of the throw (0/100), Min above Max inverts; applied in POSITION space. Encoders ignore range.
export function applyRange(pos, min, max) {
  const lo = (min == null || !isFinite(+min)) ? 0 : clamp01(+min / 100);
  const hi = (max == null || !isFinite(+max)) ? 1 : clamp01(+max / 100);
  return lo + clamp01(pos) * (hi - lo);
}

// Live's clip-launch quantization values in musical order (for quant.cycle).
export const QUANT_ORDER = ["q_no_q", "q_8_bars", "q_4_bars", "q_2_bars", "q_bar", "q_half", "q_half_triplet",
  "q_quarter", "q_quarter_triplet", "q_eight", "q_eight_triplet", "q_sixtenth", "q_sixtenth_triplet", "q_thirtytwoth"];

// ---- shared deck math (replicates the client-side math the UI pads use) -----------------------
function deckInfo(core, i) {
  const d = (core.getDecks() || [])[i], ctx = (core.getDeckCtx() || [])[i], live = core.getLive();
  if (!d || d.empty || !ctx) return null;
  return { d, ctx, live, sig: d.sigNum || 4, b0: d.beat0 || 0, len: d.lengthBeats || 1, playing: !!(live.playing && live.playing[i]) };
}

function hotcueRun(A, i, slot) {
  const core = A.core, inf = deckInfo(core, i); if (!inf) return;
  const { d, live, sig, b0, len, playing } = inf;
  const e = d.hotCues && d.hotCues[slot];
  if (e && isFinite(e.beat)) {
    // cue exists -> PRESS it (server state machine): playing = quantized jump; parked = hold-to-play (note-off -> cueRelease via `up`)
    core.cuePress(i, e.beat, false, e.loop);   // a cue carrying a loop length fires AND loops - the pad inherits it, no separate action
  } else {
    // empty pad -> set a cue at the current position (Serato pad semantics)
    let beat = playing ? (live.beat[i] ?? 0) : (d.pausedBeat != null ? d.pausedBeat : (d.startBeat ?? 0));
    if (playing) { const g = core.quantGridBeats(sig); if (g > 0) beat = Math.round(beat / g) * g; }
    // keep the captured cue inside the clip (matches the UI's targetForDrag: wrap loops, clamp one-shots)
    if (d.looping !== false) beat = b0 + ((((beat - b0) % len) + len) % len);
    else beat = Math.max(b0, Math.min(b0 + len, beat));
    core.setCue(i, slot, beat, null);
  }
}

// ---- jog wheels (docs/midi.md) ----
// A jog is NOT an encoder (DDJ-400: 720 ticks/rev at ~400 msg/s). Calibrated in SECONDS OF AUDIO PER TICK: secPerTick = 60 / (rpm * ticksPerRev),
// one revolution = 1.8 s at any tempo. `sens` scales (shift fast-search ~20).
// No scratch (Live has no variable-speed audio): the DECK STATE picks the gesture: PLAYING = bend, PARKED = search. Pioneer touched/untouched CCs both bind here.
const JOG_TICKS_PER_REV = 720;   // DDJ-400 / SB2 / SB3. DDJ-SX 2048, Denon MC7000 894, MC4000 605, MC6000MK2 600.
const JOG_RPM = 100 / 3;         // 33 1/3 rpm - the imaginary record every DJ app models
const jogCalib = (b) => {        // seconds of audio per tick, from the wheel's own resolution (shared: jog, tempo bend)
  const tpr = isFinite(+b.ticksPerRev) && +b.ticksPerRev > 0 ? +b.ticksPerRev : JOG_TICKS_PER_REV;
  const rpm = isFinite(+b.rpm) && +b.rpm > 0 ? +b.rpm : JOG_RPM;
  return 60 / (rpm * tpr);
};

// GRID-MODE GLIDE: with the deck's grid editor open, a jog/nudge on the PLAYING deck feeds the warp-ramp glide (core.gridNudge), ending on idle; the server chains.
// `want` sign: positive = audio later, so a clockwise spin feeds the NEGATIVE of the jog delta.
const glideSt = new Map();       // deck i -> { want, timer }
const GLIDE_IDLE_MS = 420;
function glideFeed(A, i, wantDelta) {
  let st = glideSt.get(i);
  if (!st) { st = { want: 0, timer: null }; glideSt.set(i, st); }
  if (!st.timer) { st.want = 0; A.core.gridNudge(i, "start"); }       // first ticks of a (possibly chained) gesture
  else clearTimeout(st.timer);
  st.want += wantDelta;
  A.core.gridNudge(i, "adjust", st.want);
  st.timer = setTimeout(() => { st.timer = null; A.core.gridNudge(i, "end"); }, GLIDE_IDLE_MS);
  if (st.timer.unref) st.timer.unref();
}

function jogRun(A, i, b, ticks) {
  const core = A.core, inf = deckInfo(core, i);
  if (!inf || !ticks || !isFinite(ticks)) return;
  const { d, ctx, live, b0, len, playing } = inf;
  const sens = isFinite(+b.sens) && +b.sens !== 0 ? +b.sens : 1;
  const secs = ticks * jogCalib(b) * sens;
  // UNWARPED: the position domain IS seconds: any beats<->seconds map goes identity when warping === false.
  const unwarped = d.warping === false;
  const delta = unwarped ? secs : secs * ((live.tempo || 120) / 60);
  if (playing) {
    // movePlayingPos is a no-op on unwarped clips: refuse SILENTLY (nudgeDeck would broadcast its hint every 20 ms flush).
    if (unwarped) return;
    if (ctx.gridSession && live.gridWrite) { glideFeed(A, i, -delta); return; }   // grid editor open -> the platter IS the glide
    const cur = live.beat[i] ?? 0;
    const dd = Math.max(b0, Math.min(b0 + len, cur + delta)) - cur;   // never bend off the ends of the clip
    if (Math.abs(dd) > 1e-9) core.nudgeDeck(i, -dd);                  // nudgeDeck(x) = movePlayingPos(-x): forward = negative
    return;
  }
  // PARKED = search via setPauseBeat; armMarker serializes and coalesces (latest wins), so no throttle here.
  const old = d.pausedBeat != null ? d.pausedBeat : (d.startBeat ?? 0);
  let nb = old + delta;
  if (d.looping !== false) nb = b0 + ((((nb - b0) % len) + len) % len);   // wrap a looping clip
  else nb = Math.max(b0, Math.min(b0 + len, nb));                         // clamp a one-shot
  if (Math.abs(nb - old) > 1e-9) core.setPauseBeat(i, nb);
}

// Absolute track position (needle strip). NEEDLE LOCK (default ON): ignored while the deck plays; `lock: false` opts out (e.g. on the shift layer).
function seekRun(A, i, b, pos) {
  const core = A.core, inf = deckInfo(core, i); if (!inf) return;
  const { d, b0, len, playing } = inf;
  if (playing && b.lock !== false) return;
  const p = clamp01(pos);
  if (playing) core.seekDeck(i, p, true);
  else core.setPauseBeat(i, b0 + p * len);
}

function jumpRun(A, i, dir, barsParam) {
  const core = A.core, inf = deckInfo(core, i); if (!inf) return;
  const { d, ctx, live, sig, b0, len, playing } = inf;
  const beats = clampBars(barsParam, 4) * dir * sig;
  if (playing) {
    if (ctx.djLoop) { core.jumpDeck(i, beats); return; }         // active loop -> slideLoop clamps itself
    const cur = live.beat[i] ?? 0;
    const delta = Math.max(b0, Math.min(b0 + len, cur + beats)) - cur;
    if (Math.abs(delta) > 1e-6) core.jumpDeck(i, delta);
  } else {
    const old = d.pausedBeat != null ? d.pausedBeat : (d.startBeat ?? 0);
    let nb = old + beats;
    const g = core.quantGridBeats(sig); if (g > 0) nb = Math.round(nb / g) * g;
    if (d.looping !== false) nb = b0 + ((((nb - b0) % len) + len) % len);
    else nb = Math.max(b0, Math.min(b0 + len, nb));
    if (Math.abs(nb - old) > 1e-6) core.setPauseBeat(i, nb);
  }
}

// deckN.search: the encoder GRID scroll, one click = one grid step (deckN.seek is absolute: 128 stops; deckN.jog is seconds for a platter).
// STEP FOLLOWS SNAP (1 Bar -> one bar per click, landing on launchable lines); `step` (beats) overrides; SNAP Off = one bar.
const searchStep = (core, b, sig) => {
  const s = +b.step;
  if (isFinite(s) && s > 0) return s;                             // explicit override, in beats
  const g = core.quantGridBeats(sig);
  return g > 0 ? g : sig;                                         // follow the launch grid; SNAP Off -> one bar
};
function searchRun(A, i, b, ticks) {
  const core = A.core, inf = deckInfo(core, i);
  if (!inf || !ticks || !isFinite(ticks)) return;
  const { d, ctx, live, sig, b0, len, playing } = inf;
  const unwarped = d.warping === false;
  const step = searchStep(core, b, sig);
  if (playing) {
    if (unwarped) return;                                         // movePlayingPos is a silent no-op on unwarped audio (jog refuses the same)
    const delta = ticks * step;                                   // + = forward (later in the track)
    if (ctx.gridSession && live.gridWrite) { glideFeed(A, i, -delta); return; }   // grid editor open -> the encoder feeds the glide (every nudge form does)
    // Playing: a relative move keeps phase; inside a DJ loop it goes through jumpDeck (-> slideLoop), since Live re-wraps movePlayingPos in the brace.
    if (ctx.djLoop) { core.jumpDeck(i, delta); return; }
    const cur = live.beat[i] ?? 0;
    const dd = Math.max(b0, Math.min(b0 + len, cur + delta)) - cur;   // never jump off the clip ends
    if (Math.abs(dd) > 1e-9) core.nudgeDeck(i, -dd);              // nudgeDeck(x) = movePlayingPos(-x): forward = negative
    return;
  }
  const old = d.pausedBeat != null ? d.pausedBeat : (d.startBeat ?? 0);
  let nb;
  if (unwarped) {
    // Unwarped: no grid, seconds domain: move by the same MUSICAL duration in real time, unsnapped.
    nb = old + ticks * step * (60 / (live.tempo || 120));
  } else {
    // PARKED = grid search on Live's ABSOLUTE grid lines (beat 0 = bar 1), never beat0-anchored; the first click off-grid snaps to the neighbour line.
    const k = old / step, EPS = 1e-6;
    const edge = ticks > 0 ? Math.floor(k + EPS) + 1 : Math.ceil(k - EPS) - 1;   // the grid line this click lands on
    nb = (edge + ticks - Math.sign(ticks)) * step;
  }
  if (d.looping !== false) nb = b0 + ((((nb - b0) % len) + len) % len);   // wrap a looping clip
  else nb = Math.max(b0, Math.min(b0 + len, nb));                         // clamp a one-shot
  if (Math.abs(nb - old) > 1e-9) core.setPauseBeat(i, nb);
}

// ---- nudge: the fine phase trim, in MILLISECONDS OF AUDIO ----
// movePlayingPos does not stack, so a nudge is a staircase draining once per NUDGE_APPLY_MS; < ~10 ms a step is inaudible, 50 ms is a skip.
//   encoder    `step` = ms per detent (default 5)
//   hold btns  `bend` = % of playback speed while held (default 4), tempo-independent
// BACK-COMPAT: a `step` <= 0.5 is the old BEATS unit, converted at the live tempo.
const NUDGE_MS = 5;              // ms of audio per detent
const NUDGE_BEND_PCT = 4;        // hold buttons: % of playback speed (a CDJ's bend range)
const NUDGE_REPEAT_MS = 50;      // hold-button pulse period
const NUDGE_ACCEL_MAX = 1;       // OFF by default - see nudgeAccel
const NUDGE_ACCEL_MS = 45;       // detents this far apart (or further) stay at 1x
const NUDGE_TICK_CAP = 8;        // per-flush tick clamp - a mis-set encoder type otherwise delivers +-63 per detent
const NUDGE_LEGACY_MAX = 0.5;    // a `step` at or below this is the old beats unit
const nudgeLast = new Map();     // deck i -> ms timestamp of the previous flush (acceleration only)
const nudgeStepMs = (b, tempo) => {
  const s = +b.step;
  if (!isFinite(s) || s <= 0) return NUDGE_MS;
  return s <= NUDGE_LEGACY_MAX ? s * 60000 / (tempo || 120) : s;
};
const nudgeBendMs = (b, tempo) => {
  const legacy = +b.step;        // a hand-written pre-1.44 beats-per-pulse still wins, converted
  if (isFinite(legacy) && legacy > 0 && legacy <= NUDGE_LEGACY_MAX) return legacy * 60000 / (tempo || 120);
  const pct = isFinite(+b.bend) && +b.bend > 0 ? +b.bend : NUDGE_BEND_PCT;
  return pct / 100 * NUDGE_REPEAT_MS;   // % of playback speed, held for one pulse
};
// Encoder acceleration is OPT-IN (`accel`, default 1): a trim must be predictable; `accel: 3` for 12-detent encoders that need reach.
function nudgeAccel(i, ticks, b) {
  const max = isFinite(+b.accel) && +b.accel >= 1 ? +b.accel : NUDGE_ACCEL_MAX;
  const now = Date.now(), prev = nudgeLast.get(i);
  nudgeLast.set(i, now);
  if (max <= 1 || prev == null) return 1;
  const per = (now - prev) / Math.max(1, Math.abs(ticks));   // effective ms between detents
  return Math.max(1, Math.min(max, NUDGE_ACCEL_MS / Math.max(1, per)));
}
const msToBeats = (ms, inf) => (ms / 1000) * ((inf.live.tempo || 120) / 60);
// Is this encoder binding a KEY? compileBinding makes keys step+/step- and hardware rel.*, so the mode says which.
const keyStepped = (b) => b.mode === "step+" || b.mode === "step-";
// deckN.key: KEY SHIFT from an encoder, on the encoder tick accumulator law (2 ticks per semitone from rest; a key press = one step).
const KEY_ENC_TICKS = 2, KEY_ENC_IDLE_MS = 250, KEY_ENC_TICK_CAP = 8;
const keyEnc = new Map();   // deck index -> { acc, at, dir }
function keyEncRun(A, i, b, ticks) {
  const t = Math.max(-KEY_ENC_TICK_CAP, Math.min(KEY_ENC_TICK_CAP, Math.round(+ticks || 0)));
  if (!t || !deckInfo(A.core, i)) return;
  if (keyStepped(b)) { A.core.keyShiftStep(i, t > 0 ? 1 : -1); return; }
  const now = Date.now();
  let s = keyEnc.get(i); if (!s) keyEnc.set(i, (s = { acc: 0, at: 0, dir: 0 }));
  if (now - s.at > KEY_ENC_IDLE_MS || (s.dir && (t > 0) !== (s.dir > 0))) s.acc = 0;
  s.at = now; s.dir = t > 0 ? 1 : -1; s.acc += t;
  const steps = Math.trunc(s.acc / KEY_ENC_TICKS);
  if (!steps) return;
  s.acc -= steps * KEY_ENC_TICKS;
  A.core.keyShiftStep(i, steps);
}

// ---- registry ----
// def: { id, group, label, kind: "button"|"knob"|"relative", params?: [names],
//        holdable?: true            (mode "hold": press=on, release=off)
//        up?: true                  (the release edge reaches run in EVERY mode; hotcues + cue)
//        repeat?: ms                (auto-repeat while held)
//        mixerKey?, curve?: "vol"   (knob -> mixer param)
//        knob?: {current(A,b), write(A,b,param01)}   (non-mixer knobs, e.g. tempo.set)
//        run?(A, b, ev)             (buttons: ev = {on}; relative: ev = {ticks})
//        led?(A, b) -> true|false|"blink"|null }
export function buildRegistry(maxDecks = 16) {
  const reg = new Map();
  const add = (def) => reg.set(def.id, def);
  const unloadArm = new Map();   // deck -> time of the arming press (unload needs a double-press)
  const UNLOAD_CONFIRM_MS = 3000;

  for (let i = 0; i < maxDecks; i++) {
    const N = i + 1, G = `Deck ${N}`, deck = (A) => deckInfo(A.core, i);

    add({ id: `deck${N}.play`, group: G, label: "Play / pause", kind: "button",
      run: (A) => { const inf = deck(A); if (!inf) return;
        if (inf.playing) A.core.pauseDeck(i);
        else { A.pendingLaunch.set(i, Date.now()); A.core.playDeck(i); } },
      led: (A) => { const inf = deck(A); if (!inf) return false;
        if (inf.playing) return inf.ctx.stopMode ? "blink" : true;
        return A.pendingLaunch.has(i) ? "blink" : false; } });

    // CUE (CDJ): playing TAP = stop back to the temp cue, HOLD = play from it while held; parked = hold-to-play preview. The server decides tap vs hold; `up` always delivered.
    add({ id: `deck${N}.cue`, group: G, label: "Cue (return / preview)", kind: "button", up: true,
      run: (A, b, ev) => { if (deck(A)) A.core.cueTransport(i, !ev || ev.on !== false); },
      // CUE LED: LIT whenever a cue exists (= loaded), BLINKING while a return-to-cue stop is queued.
      led: (A) => { const inf = deck(A); if (!inf) return false;
        return inf.ctx.stopMode === "cue" ? "blink" : true; } });

    add({ id: `deck${N}.stop`, group: G, label: "Stop", kind: "button",
      run: (A) => { if (deck(A)) A.core.stopDeck(i); },
      led: (A) => { const inf = deck(A); return inf ? inf.playing : false; } });   // lit while there is something to stop

    add({ id: `deck${N}.pfl`, group: G, label: "Headphone cue (PFL)", kind: "button", holdable: true,
      run: (A, b, ev) => { const inf = deck(A); if (!inf) return;
        if (b.mode === "hold") A.core.cueDeck(i, !!ev.on);
        else if (ev.on) A.core.cueDeck(i, !inf.d.cue); },
      led: (A) => { const inf = deck(A); return inf ? !!inf.d.cue : false; } });

    add({ id: `deck${N}.nav.prev`, group: G, label: "Previous track", kind: "button", run: (A) => { if (deck(A)) A.core.navDeck(i, -1); } });
    add({ id: `deck${N}.nav.next`, group: G, label: "Next track", kind: "button", run: (A) => { if (deck(A)) A.core.navDeck(i, 1); } });

    // Unload: DOUBLE-PRESS within 3 s (the first arms and blinks).
    add({ id: `deck${N}.unload`, group: G, label: "Unload (press twice)", kind: "button",
      run: (A, b, ev) => { if (!ev.on || !deck(A)) return;
        const now = Date.now(), at = unloadArm.get(i);
        if (at && now - at < UNLOAD_CONFIRM_MS) { unloadArm.delete(i); if (A.core.unloadDeck) A.core.unloadDeck(i); }
        else unloadArm.set(i, now); },
      led: (A) => { const at = unloadArm.get(i); return (at && Date.now() - at < UNLOAD_CONFIRM_MS) ? "blink" : false; } });

    for (let s = 1; s <= 8; s++) {
      // Shift+hot-cue CLEARS the cue when the shift layer is unbound; "Clear hot cue" stays hidden for old maps.
      add({ id: `deck${N}.hotcue${s}`, group: G, label: `Hot cue ${s}`, kind: "button", shiftClears: true, up: true,
        run: (A, b, ev) => {
          if (ev && ev.on === false) { A.core.cueRelease(i); return; }   // pad up: end a parked preview (snap back to the cue unless Play latched); no-op otherwise
          if (A.shiftHeld()) { if (deck(A)) A.core.clearCue(i, s, null); return; } hotcueRun(A, i, s); },
        led: (A) => { const inf = deck(A); return inf ? !!(inf.d.hotCues && inf.d.hotCues[s]) : false; } });
      add({ id: `deck${N}.hotcue${s}.clear`, group: G, label: `Clear hot cue ${s}`, kind: "button", hidden: true,
        run: (A) => { if (deck(A)) A.core.clearCue(i, s, null); },
        led: (A) => { const inf = deck(A); return inf ? !!(inf.d.hotCues && inf.d.hotCues[s]) : false; } });   // same lamp as the pad it clears: lit = there IS a cue here (8 dark shift-layer pads otherwise)
    }

    // keyRepeat: OS key-repeat steps these on the KEYBOARD device (MIDI never repeats).
    // Jump LED: lit when the deck has a track (the pad will do something).
    const ledLoaded = (A) => !!deck(A);
    add({ id: `deck${N}.jump.back`, group: G, label: "Beat jump back", kind: "button", params: ["bars"], keyRepeat: true,
      run: (A, b) => jumpRun(A, i, -1, b.bars), led: ledLoaded });
    add({ id: `deck${N}.jump.fwd`, group: G, label: "Beat jump forward", kind: "button", params: ["bars"], keyRepeat: true,
      run: (A, b) => jumpRun(A, i, 1, b.bars), led: ledLoaded });

    add({ id: `deck${N}.loop.set`, group: G, label: "Loop N bars", kind: "button", params: ["bars"],
      run: (A, b) => { const inf = deck(A); if (!inf) return; const bars = clampBars(b.bars, 4);
        if (inf.d.loop && Math.abs(inf.d.loop.bars - bars) < 1e-6) A.core.clearLoop(i); else A.core.setLoop(i, bars); },
      led: (A, b) => { const inf = deck(A); return inf ? !!(inf.d.loop && Math.abs(inf.d.loop.bars - clampBars(b.bars, 4)) < 1e-6) : false; } });

    add({ id: `deck${N}.loop.toggle`, group: G, label: "Loop on / off", kind: "button", params: ["bars"],
      run: (A, b) => { const inf = deck(A); if (!inf) return;
        if (inf.d.loop) A.core.clearLoop(i); else A.core.setLoop(i, clampBars(b.bars, 4)); },
      led: (A) => { const inf = deck(A); return inf ? !!inf.d.loop : false; } });

    add({ id: `deck${N}.roll`, group: G, label: "Loop roll (slip)", kind: "button", holdable: true, params: ["bars"], barsDefault: 1,   // hold a beat-loop, slip back into phase on release. barsDefault 1: editor, LED and (action,bars) identity must agree with clampBars(b.bars, 1)
      run: (A, b, ev) => { const inf = deck(A); if (!inf) return; const bars = clampBars(b.bars, 1);
        if (b.mode === "hold") A.core.rollDeck(i, bars, !!ev.on);        // momentary: roll while held, slip-exit on release
        else if (ev.on) A.core.rollDeck(i, bars, "toggle"); },           // press: toggle (engage, then slip on the next press)
      // Lit while THIS pad's roll runs (gated on ctx.roll, not the loop size).
      led: (A, b) => { const inf = deck(A);
        return inf ? !!(inf.ctx.roll && inf.d.loop && Math.abs(inf.d.loop.bars - clampBars(b.bars, 1)) < 1e-6) : false; } });

    add({ id: `deck${N}.slip`, group: G, label: "Slip on / off", kind: "button",   // SLIP LOOP: a loop exit lands where the track would be had it never looped
      run: (A) => { if (A.core.setSlip) A.core.setSlip(i, "toggle"); },
      led: (A) => !!(A.core.slipOn && A.core.slipOn(i)) });

    // STEM DECKS (docs/stems.md 1): stem mute (hold = kill while held) and app-side solo, lit while on; Acapella / Instrumental lit while playing exactly that.
    const stemOf = (A, k) => { const inf = deck(A); return inf && inf.ctx.stems ? inf.ctx.stems[k] || null : null; };
    for (let k = 1; k <= 8; k++) {
      add({ id: `deck${N}.stem${k}.mute`, group: G, label: `Stem ${k} mute`, kind: "button", holdable: true,
        run: (A, b, ev) => { const s = stemOf(A, k - 1); if (!s || !A.core.stemSet) return;
          const H = A._stemHold || (A._stemHold = {}), key = `${i}.m${k}`;   // a kill held on a stem the DJ had muted already lets go to that mute, not to "playing"
          if (b.mode === "hold") { if (ev.on) { H[key] = !!s.userMute; A.core.stemSet(i, k - 1, { mute: true }); } else A.core.stemSet(i, k - 1, { mute: !!H[key] }); }
          else if (ev.on) A.core.stemSet(i, k - 1, { mute: !s.userMute }); },
        led: (A) => { const s = stemOf(A, k - 1); return s ? !!s.userMute : false; } });
      add({ id: `deck${N}.stem${k}.solo`, group: G, label: `Stem ${k} solo`, kind: "button", holdable: true,
        run: (A, b, ev) => { const s = stemOf(A, k - 1); if (!s || !A.core.stemSet) return;
          const H = A._stemHold || (A._stemHold = {}), key = `${i}.s${k}`;
          if (b.mode === "hold") { if (ev.on) { H[key] = !!s.solo; A.core.stemSet(i, k - 1, { solo: true }); } else A.core.stemSet(i, k - 1, { solo: !!H[key] }); }
          else if (ev.on) A.core.stemSet(i, k - 1, { solo: !s.solo }); },
        led: (A) => { const s = stemOf(A, k - 1); return s ? !!s.solo : false; } });
      // the stem's level and its knobs live in the mixer (docs/stems.md 1d): the stem track's volume and its row's knobs
      add({ id: `deck${N}.stem${k}.volume`, group: G, label: `Stem ${k} volume`, kind: "knob", mixerKey: `d${i}.s${k - 1}.vol`, curve: "vol" });
      for (let j = 1; j <= 6; j++) add({ id: `deck${N}.stem${k}.knob${j}`, group: G, label: `Stem ${k} knob ${j}`, kind: "knob", mixerKey: `d${i}.s${k - 1}.k${j - 1}` });
    }
    for (const [p, label] of [["acap", "Acapella"], ["inst", "Instrumental"]])
      add({ id: `deck${N}.${p === "acap" ? "acapella" : "instrumental"}`, group: G, label: `${label} (stem deck)`, kind: "button",
        run: (A, b, ev) => { if (ev.on && stemOf(A, 0) && A.core.stemPreset) A.core.stemPreset(i, p); },
        led: (A) => !!(stemOf(A, 0) && A.core.stemPresetOn && A.core.stemPresetOn(i) === p) });
    // the stem lanes and the colour mode are the window's own view state (uiPrefs): relayed like the ui.* toggles, no LED
    add({ id: `deck${N}.stems.lanes`, group: G, label: "Stem view (Mix / Mix + stems / Stems)", kind: "button",
      run: (A, b, ev) => { if (ev.on && stemOf(A, 0)) A.relayUI({ a: "stemview", deck: i, w: "lanes" }); } });
    add({ id: `deck${N}.stems.colour`, group: G, label: "Colour by stem (on / off)", kind: "button",
      run: (A, b, ev) => { if (ev.on && stemOf(A, 0)) A.relayUI({ a: "stemview", deck: i, w: "tint" }); } });

    add({ id: `deck${N}.loop.off`, group: G, label: "Loop exit", kind: "button",
      run: (A) => { const inf = deck(A); if (inf && inf.d.loop && !inf.d.loop.exit) A.core.clearLoop(i); },   // pressed again while the exit waits: nothing (the loop pads keep the loop)
      led: (A) => { const inf = deck(A); return inf ? !!inf.d.loop : false; } });   // lit while a loop is running (= press me)

    add({ id: `deck${N}.loop.halve`, group: G, label: "Loop halve", kind: "button", keyRepeat: true,
      run: (A) => { const inf = deck(A); if (!inf || !inf.d.loop) return;
        const nb = Math.max(LOOP_MIN, inf.d.loop.bars / 2); if (nb !== inf.d.loop.bars) A.core.setLoop(i, nb); } });
    add({ id: `deck${N}.loop.double`, group: G, label: "Loop double", kind: "button", keyRepeat: true,
      run: (A) => { const inf = deck(A); if (!inf || !inf.d.loop) return;
        const nb = Math.min(LOOP_MAX, inf.d.loop.bars * 2); if (nb !== inf.d.loop.bars) A.core.setLoop(i, nb); } });
    // LOOP MOVE: the running loop's brace by `bars` (default a beat), the head plays on - a late loop trimmed onto the bar without
    // the audio moving (a sub-bar jump would put the track out of phase). Lit while a loop runs.
    const loopMove = (A, dir, barsParam) => { const inf = deckInfo(A.core, i); if (!inf || !inf.ctx.djLoop || !inf.playing) return;
      A.core.moveLoop(i, clampBars(barsParam, 0.25) * dir * inf.sig); };
    const ledLoop = (A) => { const inf = deck(A); return inf ? !!inf.d.loop : false; };
    add({ id: `deck${N}.loop.move.back`, group: G, label: "Loop move back", kind: "button", params: ["bars"], barsDefault: 0.25, keyRepeat: true,
      run: (A, b) => loopMove(A, -1, b.bars), led: ledLoop });
    add({ id: `deck${N}.loop.move.fwd`, group: G, label: "Loop move forward", kind: "button", params: ["bars"], barsDefault: 0.25, keyRepeat: true,
      run: (A, b) => loopMove(A, 1, b.bars), led: ledLoop });

    // JOG / PLATTER (see jogRun): map a real platter here; deckN.nudge is for a detented encoder.
    add({ id: `deck${N}.jog`, group: G, label: "Jog wheel / platter", kind: "relative", params: ["ticksPerRev", "rpm", "sens"],
      run: (A, b, ev) => jogRun(A, i, b, ev.ticks) });
    // Absolute track position (needle-search strip, or any fader mapped to "where in the track").
    add({ id: `deck${N}.seek`, group: G, label: "Seek / needle drop", kind: "knob", params: ["lock"],
      knob: {
        current: (A) => { const inf = deck(A); if (!inf) return null;
          const pos = inf.playing ? (inf.live.beat[i] ?? 0) : (inf.d.pausedBeat != null ? inf.d.pausedBeat : (inf.d.startBeat ?? 0));
          return clamp01((pos - inf.b0) / (inf.len || 1)); },
        write: (A, b, p) => seekRun(A, i, b, p),
      } });

    // Nudge: relative ENCODER (positive = forward; nudgeDeck(-delta)) + hold buttons. Platters go to deckN.jog. Grid mode routes to the glide (glideFeed).
    const nudgeOr = (A, delta) => { const inf = deck(A);                // delta in nudgeDeck's convention: positive = audio later (playhead earlier)
      if (!inf) return;
      if (inf.playing) {
        if (inf.d.warping !== false && inf.ctx.gridSession && inf.live.gridWrite) glideFeed(A, i, delta);
        else A.core.nudgeDeck(i, delta);
        return;
      }
      // PARKED: trim the transient cue by the same beats, and broadcast the needle. Warped only.
      if (inf.d.warping === false) return;
      const { d, b0, len } = inf, old = d.pausedBeat != null ? d.pausedBeat : (d.startBeat ?? 0);
      let nb = old - delta;                                             // playhead-earlier convention -> cue moves -delta
      if (d.looping !== false) nb = b0 + ((((nb - b0) % len) + len) % len);
      else nb = Math.max(b0, Math.min(b0 + len, nb));
      if (Math.abs(nb - old) > 1e-9) A.core.setPauseBeat(i, nb); };
    add({ id: `deck${N}.nudge`, group: G, label: "Nudge (encoder)", kind: "relative", params: ["step", "accel"],
      run: (A, b, ev) => {
        const inf = deck(A); if (!inf) return;
        // Clamp to 8 detents per 20 ms flush: a mis-set encoding (+-63) costs direction, never a 63x hammer.
        const ticks = Math.max(-NUDGE_TICK_CAP, Math.min(NUDGE_TICK_CAP, ev.ticks));
        const ms = ticks * nudgeStepMs(b, inf.live.tempo) * nudgeAccel(i, ticks, b);
        nudgeOr(A, -msToBeats(ms, inf)); } });
    add({ id: `deck${N}.nudge.up`, group: G, label: "Nudge forward (hold)", kind: "button", repeat: NUDGE_REPEAT_MS, params: ["bend"],
      run: (A, b, ev) => { const inf = deck(A); if (!inf) return; if (!ev.on) return;
        nudgeOr(A, -msToBeats(nudgeBendMs(b, inf.live.tempo), inf)); } });
    add({ id: `deck${N}.nudge.down`, group: G, label: "Nudge back (hold)", kind: "button", repeat: NUDGE_REPEAT_MS, params: ["bend"],
      run: (A, b, ev) => { const inf = deck(A); if (!inf) return; if (!ev.on) return;
        nudgeOr(A, msToBeats(nudgeBendMs(b, inf.live.tempo), inf)); } });

    // SEARCH: `step` BEATS per click (see searchRun); map a browse encoder here.
    add({ id: `deck${N}.search`, group: G, label: "Search / scroll track (encoder)", kind: "relative", params: ["step"],
      run: (A, b, ev) => searchRun(A, i, b, ev.ticks) });
    // KEY SHIFT (docs/key-shift.md): one semitone per press; keysync always syncs.
    const shifted = (A, sign) => { const inf = deck(A); if (!inf) return false; const s = inf.ctx.pitchShift || 0; return sign ? s * sign > 0 : s !== 0; };
    add({ id: `deck${N}.key+`, group: G, label: "Key shift up (semitone)", kind: "button", keyRepeat: true,
      run: (A, b, ev) => { if (ev.on && deck(A)) A.core.keyShiftStep(i, 1); }, led: (A) => shifted(A, 1) });
    add({ id: `deck${N}.key-`, group: G, label: "Key shift down (semitone)", kind: "button", keyRepeat: true,
      run: (A, b, ev) => { if (ev.on && deck(A)) A.core.keyShiftStep(i, -1); }, led: (A) => shifted(A, -1) });
    add({ id: `deck${N}.keysync`, group: G, label: "Key sync (nearest compatible key)", kind: "button",
      run: (A, b, ev) => { if (ev.on && deck(A)) A.core.keySync(i); }, led: (A) => shifted(A, 0) });
    add({ id: `deck${N}.keyreset`, group: G, label: "Key shift reset", kind: "button",
      run: (A, b, ev) => { if (ev.on && deck(A)) A.core.keyReset(i); }, led: (A) => shifted(A, 0) });
    add({ id: `deck${N}.key`, group: G, label: "Key shift (encoder)", kind: "relative", params: [],
      run: (A, b, ev) => keyEncRun(A, i, b, ev.ticks) });

    add({ id: `deck${N}.volume`, group: G, label: "Volume", kind: "knob", mixerKey: `d${i}.vol`, curve: "vol" });
    for (let k = 1; k <= 16; k++)
      add({ id: `deck${N}.knob${k}`, group: G, label: `Mixer knob ${k}`, kind: "knob", mixerKey: `d${i}.k${k - 1}` });

    // Knob snapshots: press = tap (a hold-snapshot TOGGLES); mode "hold" = press applies, release restores. Quant/glide are the snapshot's own.
    for (let s = 1; s <= 8; s++)
      add({ id: `deck${N}.snap${s}`, group: G, label: `Snapshot ${s}`, kind: "button", holdable: true, usesMixer: true,
        run: (A, b, ev) => { const mx = A.core.mixer; if (!mx || !mx.snapTap) return;
          if (b.mode === "hold") { if (ev.on) mx.snapPress(i, s - 1); else mx.snapRelease(i, s - 1); }
          else if (ev.on) mx.snapTap(i, s - 1); },
        led: (A) => { const mx = A.core.mixer; return (mx && mx.snapLed) ? mx.snapLed(i, s - 1) : false; } });
    // The MORPH knob: manual interpolation from the state-at-departure-from-zero toward the assigned snapshot.
    add({ id: `deck${N}.morph`, group: G, label: "Morph (snapshot)", kind: "knob", usesMixer: true,
      knob: {
        current: (A) => { const mx = A.core.mixer; return (mx && mx.snapMorphValue) ? mx.snapMorphValue(i) : 0; },
        write: (A, b, p) => { const mx = A.core.mixer; if (mx && mx.snapMorph) mx.snapMorph(i, clamp01(p)); },
      } });
  }

  add({ id: "master.volume", group: "Master", label: "Master volume", kind: "knob", mixerKey: "m.vol", curve: "vol" });
  add({ id: "master.cue", group: "Master", label: "Cue volume", kind: "knob", mixerKey: "m.cue", curve: "vol" });
  add({ id: "master.crossfader", group: "Master", label: "Crossfader", kind: "knob", mixerKey: "m.xf" });
  for (let k = 1; k <= 16; k++)
    add({ id: `master.knob${k}`, group: "Master", label: `Master knob ${k}`, kind: "knob", mixerKey: `m.k${k - 1}` });

  // Library actions are UI state -> relayed to the lead client. `step` = rows per tick, may be fractional (the client accumulates).
  // `lead: true` = dispatch the FIRST tick at once (skipping the 20 ms coalesce): ONLY for actions that never reach Live.
  // THE BROWSE ENCODER: one knob moves whichever pane has focus (library.pane); "Scroll folders" stays for a second encoder.
  add({ id: "library.scroll", group: "Library", label: "Browse (list or folders)", kind: "relative", params: ["step"], lead: true,
    run: (A, b, ev) => { const step = isFinite(+b.step) && +b.step > 0 ? +b.step : 1;
      // `ticks` rides beside the scaled delta: an open popup counts DETENTS, the list counts rows.
      A.relayUI({ a: "scroll", delta: ev.ticks * step, ticks: ev.ticks }); } });
  // `btn` = the delta came from a PRESS: one press, one item (the popup's tick law is for detents only).
  add({ id: "library.select.prev", group: "Library", label: "Previous", kind: "button", keyRepeat: true,
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "scroll", delta: -1, ticks: -1, btn: 1 }); } });
  add({ id: "library.select.next", group: "Library", label: "Next", kind: "button", keyRepeat: true,
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "scroll", delta: 1, ticks: 1, btn: 1 }); } });
  add({ id: "library.page.up", group: "Library", label: "Page up", kind: "button", repeat: 220,
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "page", dir: -1 }); } });
  add({ id: "library.page.down", group: "Library", label: "Page down", kind: "button", repeat: 220,
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "page", dir: 1 }); } });
  // THE BROWSE PUSH: folders open/enter, tracks load onto a free deck else ask. Client decisions, relayed.
  add({ id: "library.load.auto", group: "Library", label: "Press (open folder / load to an available deck)", kind: "button",
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "loadAuto", fire: b.fire === undefined ? true : !!b.fire }); } });
  // "Keep this one": the selected track joins the selected crate (client decision, relayed).
  add({ id: "library.crate.add", group: "Library", label: "Add the selected track to the selected crate", kind: "button",
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "crateAdd" }); } });
  // Grid editor undo (Cmd/Ctrl+Z): which deck is the window's decision, relayed.
  add({ id: "grid.undo", group: "Global", label: "Undo the last grid change (the open grid editor)", kind: "button",
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "gridUndo" }); } });
  for (let n = 1; n <= 16; n++)
    // Load the selected row onto deck n via loadToDeck; fire=true launches onto a PLAYING deck (load-and-go), a stopped deck stays put.
    add({ id: `library.load.deck${n}`, group: "Library", label: `Load selected to deck ${n}`, kind: "button",
      run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "load", deck: n - 1, fire: b.fire === undefined ? true : !!b.fire }); } });
  // Show/hide the Library: default toggles per press; mode "hold" follows a latching switch's state.
  add({ id: "library.toggle", group: "Library", label: "Show / hide library", kind: "button", holdable: true,
    run: (A, b, ev) => { if (b.mode === "hold") A.relayUI({ a: "toggle", open: !!ev.on }); else if (ev.on) A.relayUI({ a: "toggle" }); } });
  // The folder column on its own encoder (a second knob, or Shift+Browse), whatever has focus. Open and up are Press and Back.
  add({ id: "library.folder.scroll", group: "Library", label: "Scroll folders (second encoder)", kind: "relative", params: [],
    run: (A, b, ev) => { A.relayUI({ a: "folder", dir: 0, ticks: ev.ticks }); } });
  add({ id: "library.sources", group: "Library", label: "Show / hide the folder column", kind: "button",   // the sources column: the same state as the toolbar's folder icon and the divider dragged shut
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "sources" }); } });
  add({ id: "library.search", group: "Library", label: "Focus search box", kind: "button",   // opt-in (no default binding): reveal the library if hidden + focus its search field
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "search" }); } });
  // Match is the one Library filter worth a controller; the rest of the toolbar stays unmapped.
  add({ id: "library.match", group: "Library", label: "Match (compatible key and tempo)", kind: "button",
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "match" }); } });
  // BACK: tracks -> folders; in folders close/parent; on a controller menu, cancel.
  add({ id: "library.pane", group: "Library", label: "Back (to folders / folder up)", kind: "button",
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "back" }); } });

  // Window/UI toggles: client state relayed to the lead window (the client clicks the header buttons). No LED. A stale ui.nudge binding no-ops.
  add({ id: "ui.sidebar", group: "Interface", label: "Show / hide sidebar", kind: "button",
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "header", w: "sidebar" }); } });
  add({ id: "ui.mixer", group: "Interface", label: "Show / hide mixer", kind: "button",
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "header", w: "mixer" }); } });
  add({ id: "ui.style", group: "Interface", label: "Next waveform style", kind: "button",
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "header", w: "style" }); } });
  add({ id: "ui.wavesonly", group: "Interface", label: "Waveforms only (toggle)", kind: "button",
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "header", w: "waves" }); } });
  // Decks shown: relayed; the client clamps to [1, track count].
  add({ id: "ui.decks", group: "Interface", label: "Decks shown (encoder)", kind: "relative",
    run: (A, b, ev) => { if (ev.ticks) A.relayUI({ a: "decks", delta: ev.ticks }); } });
  add({ id: "ui.decks.more", group: "Interface", label: "Decks shown +", kind: "button", keyRepeat: true,
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "decks", delta: 1 }); } });
  add({ id: "ui.decks.fewer", group: "Interface", label: "Decks shown -", kind: "button", keyRepeat: true,
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "decks", delta: -1 }); } });
  // Deck size: relayed; the encoder carries TICKS (travel per step), a button steps at once.
  add({ id: "ui.decksize", group: "Interface", label: "Deck size (encoder)", kind: "relative",
    run: (A, b, ev) => { if (ev.ticks) A.relayUI({ a: "decksize", ticks: ev.ticks }); } });
  add({ id: "ui.decksize.bigger", group: "Interface", label: "Deck size +", kind: "button", keyRepeat: true,
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "decksize", delta: 1 }); } });
  add({ id: "ui.decksize.smaller", group: "Interface", label: "Deck size -", kind: "button", keyRepeat: true,
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "decksize", delta: -1 }); } });
  // Waveform zoom (px per beat): relayed. The +/- keys are ordinary bindings on these actions (midi-maps/keyboard-default.json).
  // `step` = PERCENT per tick/press (default 12), sent with the message; the window owns the clamp and applies the exact inverse going down.
  add({ id: "ui.zoom", group: "Interface", label: "Waveform zoom (encoder)", kind: "relative", params: ["step"],
    run: (A, b, ev) => { if (ev.ticks) A.relayUI({ a: "zoom", ticks: ev.ticks, ...zoomStep(b) }); } });
  // ui.zoom.set on an ABSOLUTE control: `min`/`max` = px-per-beat ends (blank = the app's clamp; min > max inverts), mapped GEOMETRICALLY by djZoomSet.
  // `current` = the last position relayed (so a key or encoder learned here steps from somewhere, not 0.5 forever).
  // PICKUP is not the server's (it would compare against our own last write): the flag rides along and djZoomSet tests against the REAL zoom.
  let zoomPos = null;
  add({ id: "ui.zoom.set", group: "Interface", label: "Waveform zoom (absolute)", kind: "knob", params: ["min", "max"],
    knob: {
      current: () => zoomPos,
      write: (A, b, p) => { zoomPos = clamp01(p); A.relayUI({ a: "zoom", set: zoomPos, ...zoomRange(b), ...(b.pickup ? { pickup: true } : {}) }); },
    } });
  add({ id: "ui.zoom.in", group: "Interface", label: "Waveform zoom in", kind: "button", keyRepeat: true, params: ["step"],
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "zoom", delta: 1, ...zoomStep(b) }); } });
  add({ id: "ui.zoom.out", group: "Interface", label: "Waveform zoom out", kind: "button", keyRepeat: true, params: ["step"],
    run: (A, b, ev) => { if (ev.on) A.relayUI({ a: "zoom", delta: -1, ...zoomStep(b) }); } });

  add({ id: "tempo.set", group: "Global", label: "Tempo (absolute)", kind: "knob", params: ["min", "max"],
    knob: {
      current: (A, b) => { const { min, max } = tempoRange(b); const t = A.core.getLive().tempo || 120; return clamp01((t - min) / (max - min)); },
      write: (A, b, p) => { const { min, max } = tempoRange(b); A.setTempoCoalesced(min + clamp01(p) * (max - min)); },
    } });
  // DEFAULT STEP: 0.01 BPM per encoder TICK (a turn must LAND), 0.1 per key PRESS. `mode` tells them apart (compileBinding).
  add({ id: "tempo.adjust", group: "Global", label: "Tempo (encoder)", kind: "relative", params: ["step"],
    run: (A, b, ev) => { const step = isFinite(+b.step) && +b.step > 0 ? +b.step : (keyStepped(b) ? 0.1 : 0.01);
      A.setTempoCoalesced((A.core.getLive().tempo || 120) + ev.ticks * step); } });
  // Coarse + fine tempo encoders (the BPM readout's whole and decimal parts), configurable steps.
  add({ id: "tempo.coarse", group: "Global", label: "Tempo coarse", kind: "relative", params: ["step"],
    run: (A, b, ev) => { const step = isFinite(+b.step) && +b.step > 0 ? +b.step : 1;
      A.setTempoCoalesced((A.core.getLive().tempo || 120) + ev.ticks * step); } });
  add({ id: "tempo.fine", group: "Global", label: "Tempo fine", kind: "relative", params: ["step"],
    run: (A, b, ev) => { const step = isFinite(+b.step) && +b.step > 0 ? +b.step : 0.02;
      A.setTempoCoalesced((A.core.getLive().tempo || 120) + ev.ticks * step); } });

  // TEMPO BEND: a transient offset on the project tempo that eases back to the pinned base (a true rate change, never choppy); bends the whole mix
  // (two-laptop handover). The RESTORE writes the base back verbatim. One tempo master at a time.
  const TB = { base: null, offset: 0, timer: null, lastAt: 0 };
  const TB_TICK_MS = 60, TB_DECAY_MS = 260;
  const tbEngage = (A) => {
    if (TB.base == null) TB.base = A.tempoNow();
    if (TB.timer) return;
    TB.timer = setInterval(() => {
      if (Date.now() - TB.lastAt < 90) return;                        // still being turned/held - no decay yet
      TB.offset *= Math.exp(-TB_TICK_MS / TB_DECAY_MS);
      if (Math.abs(TB.offset) < 0.02) {                               // settled: restore the true tempo EXACTLY and disengage
        clearInterval(TB.timer); TB.timer = null;
        A.setTempoCoalesced(TB.base); TB.base = null; TB.offset = 0;
        return;
      }
      A.setTempoCoalesced(TB.base + TB.offset);
    }, TB_TICK_MS);
    if (TB.timer.unref) TB.timer.unref();
  };
  const tbPush = (A, target, gain) => {                               // ease the offset toward the gesture's target and write
    TB.lastAt = Date.now();
    tbEngage(A);
    TB.offset += gain * (target - TB.offset);
    const cap = TB.base * 0.5;                                        // hard sanity cap at +/-50% - far past any musical bend
    TB.offset = Math.max(-cap, Math.min(cap, TB.offset));
    A.setTempoCoalesced(TB.base + TB.offset);
  };
  // Jog form: spin speed -> tempo offset (ticksPerRev/rpm); sens 0.25: full vinyl speed = +25%, a rim nudge ~ +4.5%.
  add({ id: "tempo.bend", group: "Global", label: "Tempo bend (jog)", kind: "relative", params: ["ticksPerRev", "rpm", "sens"],
    run: (A, b, ev) => {
      if (!ev.ticks || !isFinite(ev.ticks)) return;
      const now = Date.now();
      const dt = Math.min(120, Math.max(15, now - (TB.lastAt || now - 20)));   // batch cadence is ~20ms (relAccum); clamp so a stale lastAt can't zero the rate
      const sens = isFinite(+b.sens) && +b.sens !== 0 ? +b.sens : 0.25;
      const base = TB.base != null ? TB.base : A.tempoNow();
      const rate = (ev.ticks * jogCalib(b)) / (dt / 1000);            // record-seconds of turn per wall second
      tbPush(A, base * rate * sens, 0.55);
    } });
  // Button form: hold = a steady +/-`step` BPM (default 2), release eases back; repeat keeps lastAt fresh.
  add({ id: "tempo.bend.up", group: "Global", label: "Tempo bend + (hold)", kind: "button", repeat: 60, params: ["step"],
    run: (A, b, ev) => { if (!ev.on) return; const step = isFinite(+b.step) && +b.step > 0 ? +b.step : 2; tbPush(A, step, 0.35); } });
  add({ id: "tempo.bend.down", group: "Global", label: "Tempo bend - (hold)", kind: "button", repeat: 60, params: ["step"],
    run: (A, b, ev) => { if (!ev.on) return; const step = isFinite(+b.step) && +b.step > 0 ? +b.step : 2; tbPush(A, -step, 0.35); } });

  // Tempo up/down HOLD-REPEAT buttons: `step` BPM per pulse (default 0.1); A.tempoNow() includes the still-coalescing value.
  add({ id: "tempo.up", group: "Global", label: "Tempo up", kind: "button", repeat: 60, params: ["step"],
    run: (A, b, ev) => { if (!ev.on) return; const step = isFinite(+b.step) && +b.step > 0 ? +b.step : 0.1;
      A.setTempoCoalesced(A.tempoNow() + step); } });
  add({ id: "tempo.down", group: "Global", label: "Tempo down", kind: "button", repeat: 60, params: ["step"],
    run: (A, b, ev) => { if (!ev.on) return; const step = isFinite(+b.step) && +b.step > 0 ? +b.step : 0.1;
      A.setTempoCoalesced(A.tempoNow() - step); } });

  add({ id: "quant.cycle", group: "Global", label: "Quantize cycle", kind: "button",
    run: (A, b, ev) => { if (!ev.on) return; const q = A.core.getLive().quantization;
      const idx = QUANT_ORDER.indexOf(q); A.core.setQuant(QUANT_ORDER[(idx + 1) % QUANT_ORDER.length]); } });
  // Quantize on a KNOB/encoder: sweeps the ordered quant list.
  add({ id: "quant.knob", group: "Global", label: "Quantize (knob)", kind: "knob",
    knob: {
      current: (A) => { const i = QUANT_ORDER.indexOf(A.core.getLive().quantization); return i < 0 ? 0 : i / (QUANT_ORDER.length - 1); },
      write: (A, b, p) => { const i = Math.round(clamp01(p) * (QUANT_ORDER.length - 1)); A.core.setQuant(QUANT_ORDER[i]); },
    } });
  add({ id: "quant.set", group: "Global", label: "Quantize set", kind: "button", params: ["q"],
    run: (A, b, ev) => { if (ev.on && b.q) A.core.setQuant(String(b.q)); },
    led: (A, b) => !!b.q && A.core.getLive().quantization === String(b.q) });   // identical shape to loop.set (which lights): a row of quant pads shows which value is live

  // Record: arm/disarm Arrangement recording (+ Automation Arm); the LED follows Live.
  add({ id: "transport.record", group: "Global", label: "Record (arm)", kind: "button",
    run: (A, b, ev) => { if (!ev.on) return; A.core.setRecord(!A.core.getLive().record); },
    led: (A) => !!A.core.getLive().record });

  // MIDI clock resync (midi-clock.js): re-anchor the slave's bar 1 at the NEXT bar line; no-op without "clock"; blinks while staged.
  add({ id: "clock.resync", group: "Global", label: "MIDI clock resync", kind: "button",
    run: (A, b, ev) => { if (ev.on && A.clockResync) A.clockResync(); },
    led: (A) => (A.clockPending && A.clockPending() ? "blink" : false) });

  // The shift modifier: dispatch handles the flag itself; this entry exists for the table/LED.
  add({ id: "shift", group: "Global", label: "Shift (modifier)", kind: "button", holdable: true,
    led: (A) => !!A.shiftHeld() });

  return reg;
}

// ui.zoom*: optional percent-per-tick; omitted when unset; junk (0, negative, absurd) falls back to the client default.
function zoomStep(b) {
  const s = +b.step;
  return isFinite(s) && s > 0 ? { step: Math.min(200, s) } : {};
}
// ui.zoom.set's ends in px per beat, sent only when set; junk falls back; min > max is an inverted fader, not junk.
function zoomRange(b) {
  const out = {};
  if (isFinite(+b.min) && +b.min > 0) out.min = +b.min;
  if (isFinite(+b.max) && +b.max > 0) out.max = +b.max;
  return out;
}

function tempoRange(b) {
  let min = isFinite(+b.min) ? +b.min : 60, max = isFinite(+b.max) ? +b.max : 200;
  min = Math.max(20, Math.min(999, min)); max = Math.max(20, Math.min(999, max));
  if (max <= min) { min = 60; max = 200; }
  return { min, max };
}

// Serializable catalog for the manager UI. Hidden actions are FLAGGED: the MIDI table skips them, the Keyboard shows them (keys have no shift layer).
export function buildCatalog(maxDecks = 16) {
  const reg = buildRegistry(maxDecks);
  const out = [];
  for (const def of reg.values()) {
    out.push({ id: def.id, group: def.group, label: def.label, kind: def.kind,
      params: def.params || [], holdable: !!def.holdable, repeat: !!def.repeat, keyRepeat: !!def.keyRepeat, barsDefault: def.barsDefault || 4,
      shiftClears: !!def.shiftClears, hasLed: !!def.led, hidden: !!def.hidden, mixer: !!def.mixerKey });   // a mixer knob: the editor's Min/Max range applies
  }
  return out;
}
