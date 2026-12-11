// beat-repeat.js - the BEAT REPEAT OVERLAY (docs/stems.md 9, 9b): Live's Beat Repeat and Looper devices on a deck's track(s),
// its parent track and inside racks, followed by value listeners only (nothing polls), so the deck can draw what they play.
// Pure except for makeBrWatch, which only calls the handles and callbacks it is given.

export const BR_CLASS = "BeatRepeat";
export const BR_PARAMS = ["Device On", "Repeat", "Chance", "Interval", "Offset", "Grid", "Gate", "Mix Type"];
export const BR_LABELLED = ["Interval", "Offset", "Grid", "Gate"];
const MIX = ["Mix", "Ins", "Gate"];
const RACK_RE = /GroupDevice$/;

// Live's own label -> beats: "1/16" = a sixteenth note, "3/4" = three quarter notes, "2 Bar" = two bars, "0" = none.
export function labelBeats(label, sig = 4) {
  const s = String(label == null ? "" : label).trim();
  let m = /^(\d+(?:\.\d+)?)\s*Bars?$/i.exec(s);
  if (m) return +m[1] * sig;
  m = /^(\d+)\s*\/\s*(\d+)$/.exec(s);
  if (m && +m[2] > 0) return (4 * +m[1]) / +m[2];
  if (/^0+(\.0+)?$/.test(s)) return 0;
  return null;
}

// A Beat Repeat is heard only while it, every rack around it and every chain it sits in are on (gates = [{ on }]).
export function brLive(d) { return !!(d && d.vals && d.vals["Device On"] >= 0.5 && !(d.gates || []).some((g) => !g.on)); }

// The overlay for one deck from its Beat Repeats: the first whose Repeat button is on (it overrides everything, Live
// manual), else the first at Chance 100 %. devs = [{ key, name, vals: {param: value}, labels: {param: label}, capBeat, gates }].
// null = nothing is repeating. mode "repeat" carries the capture beat; mode "chance" the song-synced capture rhythm.
export function brOverlay(devs, sig = 4) {
  let pick = null;
  for (const d of devs || []) {
    if (!brLive(d)) continue;
    const v = d.vals;
    if (v.Repeat >= 0.5) { pick = { d, mode: "repeat" }; break; }
    if (!pick && v.Chance >= 0.999) pick = { d, mode: "chance" };
  }
  if (!pick) return null;
  const { d, mode } = pick, L = d.labels || {};
  const grid = labelBeats(L.Grid, sig), gate = labelBeats(L.Gate, sig), interval = labelBeats(L.Interval, sig), offset = labelBeats(L.Offset, sig);
  if (!(grid > 0)) return null;                                    // labels not read yet
  if (mode === "repeat" && !Number.isFinite(d.capBeat)) return null;
  if (mode === "chance" && !(interval > 0 && gate > 0)) return null;
  return {
    mode, key: d.key, name: d.name || "Beat Repeat", grid, gridLabel: String(L.Grid),
    mix: MIX[Math.round(d.vals["Mix Type"] || 0)] || "Mix",
    ...(mode === "repeat" ? { capBeat: d.capBeat } : { interval, offset: offset || 0, gate, intervalLabel: String(L.Interval), gateLabel: String(L.Gate) }),
  };
}
// A deck's overlays, one per place a Beat Repeat or a Looper is heard from: each stem's own track (stem = k, drawn on that
// stem), else the deck's track or its parent (stem = null, the whole deck). null = nothing is repeating anywhere.
export function brLanes(devs, sig = 4, tempo = 120) {
  const by = new Map();
  for (const d of devs || []) { const k = d.stem ?? null; if (!by.has(k)) by.set(k, []); by.get(k).push(d); }
  const out = [];
  for (const [stem, ds] of by) {
    const o = brOverlay(ds.filter((d) => d.kind !== "looper"), sig); if (o) out.push({ ...o, stem });
    const l = lpPick(ds.filter((d) => d.kind === "looper"), tempo); if (l) out.push({ ...l, stem });
  }
  out.sort((a, b) => (a.stem ?? -1) - (b.stem ?? -1));
  return out.length ? out : null;
}
// Two overlay lists are the same when nothing drawn would differ.
export function brSameLanes(a, b) {
  if (!a || !b) return a === b;
  return a.length === b.length && a.every((x, j) => x.stem === b[j].stem && x.kind === b[j].kind && (x.kind === "looper" ? lpSame(x, b[j]) : brSame(x, b[j])));
}

// ---- LOOPER (docs/stems.md 9b): Live's Looper, placed from its State events alone; every rule here is measured there ----
export const LP_CLASS = "Looper";
export const LP_PARAMS = ["Device On", "State", "Monitor", "Speed", "Reverse", "Quantization", "Tempo Control"];
// Monitor: Always / Never / Rec-OVR / Rec-OVR-Stop - whether the track's own audio passes the Looper in this State.
export function lpInputHeard(state, monitor) {
  const m = Math.round(monitor || 0), s = Math.round(state || 0);
  return m === 0 || (m === 2 && (s === 1 || s === 3)) || (m === 3 && s !== 2);
}
// The Looper's Quantization chooser -> a grid in beats (0 = none; Global = the song's launch quantization).
export function lpQuantBeats(idx, sig = 4, songQ = 0) {
  const i = Math.round(idx || 0);
  return i === 0 ? songQ : [0, 0, 8 * sig, 4 * sig, 2 * sig, sig, 2, 4 / 3, 1, 2 / 3, 0.5, 1 / 3, 0.25, 1 / 6, 0.125][i] ?? 0;
}
// A change reported just after a grid line happened on it (the buttons wait for the line; the event comes 20-40 ms late).
export function lpSnap(song, grid, tempo) {
  if (!(grid > 0) || !Number.isFinite(song)) return song;
  const line = Math.round(song / grid) * grid, ms = (song - line) * 60000 / (tempo || 120);
  return ms >= -20 && ms <= 60 ? line : song;
}
// One Looper's overlay, or null when it changes nothing you hear (off, gated, or stopped with the track passing through).
// state rec: the take so far (from = its first song beat). play / odub: len = loop_length; with song, the loop's first song
// beat (anchor), its length L and the period of its audio (per) in song beats, and when that audio is a known stretch of the
// deck (src = its first clip beat, rho = clip beats per loop beat). mix "Ins" = the track itself is not heard.
export function lpOverlay(d, tempo = 120) {
  if (!brLive(d)) return null;
  const st = Math.round(d.vals.State || 0), heard = lpInputHeard(st, d.vals.Monitor);
  const base = { kind: "looper", key: d.key, name: d.name || "Looper", mix: heard ? "Mix" : "Ins" };
  if (st === 1) return { ...base, state: "rec", from: d.cap ? d.cap.song : null };
  const lp = d.loop, L = d.loopLen;
  if ((st === 2 || st === 3) && L > 0) {
    const state = st === 3 ? "odub" : "play";
    const free = !lp || lp.free || Math.abs(d.vals.Speed || 0) > 0.01 || d.vals.Reverse >= 0.5 || (lp.tc0 && Math.abs(tempo - lp.tempo) > 0.01);
    if (free) return { ...base, state, len: lp && lp.tc0 ? null : L };
    return { ...base, state, len: lp.tc0 ? null : L, anchor: lp.anchor, L: lp.L, per: lp.per, rho: lp.rho, src: lp.clean ? lp.src : null };
  }
  return heard ? null : { ...base, state: "stop" };
}
// A place's Looper overlay: the first one playing, overdubbing or recording, else the first that silences the track.
export function lpPick(devs, tempo) {
  let quiet = null;
  for (const d of devs || []) { const o = lpOverlay(d, tempo); if (!o) continue; if (o.state !== "stop") return o; quiet = quiet || o; }
  return quiet;
}
export function lpSame(a, b) {
  const K = ["state", "key", "name", "mix", "from", "len", "anchor", "L", "per", "rho", "src", "songOff"];
  return K.every((k) => (a[k] ?? null) === (b[k] ?? null));
}
// Does an overlay need the song offset (clip beat minus song beat) to be drawn in place?
const lpNeedsSong = (o) => o.kind === "looper" && (o.state === "rec" ? o.from != null : o.anchor != null);
// Two overlays are the same when nothing drawn would differ (the song offset rides along separately).
export function brSame(a, b) {
  if (!a || !b) return a === b;
  return a.mode === b.mode && a.key === b.key && a.grid === b.grid && a.mix === b.mix && a.capBeat === b.capBeat &&
         a.interval === b.interval && a.offset === b.offset && a.gate === b.gate && a.songOff === b.songOff && (a.from ?? null) === (b.from ?? null);
}

// ---- the watch (bridge glue, handles injected) ----------------------------------------------------------------------
// opts: tracks() -> [track] (the deck's track or stems, and its parent), stemOf(k) -> the stem the k-th track is (null =
// the whole deck), makeDevice(raw) -> a Device handle, sig(),
// headAt() -> the deck's head now (beats), songOffset() -> clip beat minus song beat now (async), onState(state|null),
// label(param, value) -> Live's label (async, cached by the caller), log(msg). LOOPER: now(), songAt(t) -> the song beat at
// time t less the event latency (async), tempo(), songQuant() -> the song's launch grid in beats, linear() -> the deck plays warped.
// A rescan runs on start and whenever a watched track's or rack's device list changes (debounced); every Beat Repeat
// found gets one value listener per BR_PARAMS entry. Racks are walked through the Remote Script's chains_js handler;
// an older script without it leaves racks unwalked and says so once. Each rack's Device On, and each chain's Chain
// Activator and device list (a chain id needs the script of 2026-09-24 or later), gate or rescan what sits inside.
export function makeBrWatch(opts) {
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let removers = [], adding = [], devs = [], state = null, stopped = false, scanT = null, scanning = null, gen = 0, noChains = false;
  const w = { get state() { return state; }, get count() { return devs.length; }, start, stop, rescan, resync, notePos };
  async function drop() { const rs = removers; removers = []; await Promise.all(rs.map((r) => Promise.resolve().then(r).catch(() => {}))); }
  // Every attach of a scan is awaited before the next scan's removals: an attach still in flight when the same
  // parameter's listener is removed leaves the bridge's shared listener dead (the remove lands after the add).
  function listen(target, prop, fn, myGen) { const p = attach(target, prop, fn, myGen); adding.push(p); return p; }
  async function attach(target, prop, fn, myGen) {
    const r = await target.addListener(prop, fn).catch(() => null);
    if (!r) return;
    if (stopped || myGen !== gen) { await Promise.resolve().then(r).catch(() => {}); return; }
    removers.push(r);
  }
  async function walk(list, depth, out, myGen, where, gates) {
    for (const dev of list || []) {
      const raw = dev.raw || {};
      if (raw.class_name === BR_CLASS || raw.class_name === LP_CLASS) out.push({ dev, kind: raw.class_name === LP_CLASS ? "looper" : "br", where: `${where}/${raw.name || raw.class_name}`, gates });
      else if (RACK_RE.test(raw.class_name || "") && depth < 4) {
        listen(dev, "chains", () => rescan(), myGen);                 // a chain added or removed in the rack
        if (noChains) continue;
        const chains = await dev.sendCommand("chains_js", {}).catch(() => null);
        if (!Array.isArray(chains)) { noChains = true; if (opts.log) opts.log("racks not walked: the Remote Script predates chains_js (reinstall it and restart Live)"); continue; }
        const onP = ((await dev.get("parameters").catch(() => [])) || []).find((p) => p.raw && p.raw.name === "Device On");
        const inRack = onP ? [...gates, gate(onP, "value", (v) => v >= 0.5, +(onP.raw.value ?? 1) >= 0.5, myGen)] : gates;
        for (const ch of chains) {
          let inChain = inRack;
          if (ch.id != null) {
            const h = opts.makeDevice({ id: ch.id, name: ch.name, class_name: "Chain" });
            listen(h, "devices", () => rescan(), myGen);              // a device dropped into or out of this chain
            inChain = [...inRack, gate(h, "mute", (v) => !v, !ch.mute, myGen)];
          }
          await walk((ch.devices || []).map((r) => opts.makeDevice(r)), depth + 1, out, myGen, `${where}/${raw.name}/${ch.name}`, inChain);
        }
      }
    }
  }
  // A gate follows one listener; a Beat Repeat whose Repeat is held when its last gate opens captures from there.
  function gate(target, prop, isOn, on, myGen) {
    const g = { on };
    listen(target, prop, (v) => {
      const now = !!isOn(v); if (now === g.on) return;
      g.on = now;
      if (now) for (const rec of devs) if (rec.gates.includes(g) && rec.vals.Repeat >= 0.5 && brLive(rec)) rec.capBeat = opts.headAt();
      refresh().catch(() => {});
    }, myGen);
    return g;
  }
  async function scan() {
    const myGen = ++gen;
    const pend = adding; adding = []; await Promise.all(pend);
    await drop();
    const tracks = (await opts.tracks().catch(() => [])) || [];
    const found = [];
    for (const [k, tr] of tracks.entries()) {
      if (!tr) continue;
      listen(tr, "devices", () => rescan(), myGen);
      const list = await tr.get("devices", false).catch(() => []);
      const at = found.length;
      await walk(list, 0, found, myGen, `t${k}`, []);
      for (let j = at; j < found.length; j++) found[j].stem = opts.stemOf ? opts.stemOf(k) : null;
    }
    if (stopped || myGen !== gen) return;
    const next = [];
    for (const f of found) {
      const params = await f.dev.get("parameters").catch(() => []);
      if (f.kind === "looper") {
        const rec = { kind: "looper", dev: f.dev, key: f.where + "#" + (f.dev.raw && f.dev.raw.id), name: (f.dev.raw && f.dev.raw.name) || "Looper", vals: {}, params: {}, gates: f.gates, stem: f.stem ?? null,
                      loopLen: +(await f.dev.get("loop_length").catch(() => 0)) || 0, cap: null, pend: null, loop: null, q: Promise.resolve() };
        for (const p of params || []) { const nm = p.raw && p.raw.name; if (LP_PARAMS.includes(nm)) { rec.params[nm] = p; rec.vals[nm] = +(p.raw.value ?? 0); } }
        const old = devs.find((x) => x.kind === "looper" && x.key === rec.key);
        if (old) { rec.cap = old.cap; rec.pend = old.pend && { ...old.pend }; rec.loop = old.loop && Math.abs(rec.loopLen - old.loop.repL) < 1e-6 ? { ...old.loop } : null; }   // a rescan keeps what the Looper's events said (a copy: the old record's queue may still run)
        if (rec.params.State) next.push(rec);                          // found mid-loop: its timing is unknown, so it draws its name only
        continue;
      }
      const rec = { key: f.where + "#" + (f.dev.raw && f.dev.raw.id), name: (f.dev.raw && f.dev.raw.name) || "Beat Repeat", vals: {}, labels: {}, params: {}, capBeat: null, gates: f.gates, stem: f.stem ?? null };
      for (const p of params || []) { const nm = p.raw && p.raw.name; if (BR_PARAMS.includes(nm)) { rec.params[nm] = p; rec.vals[nm] = +(p.raw.value ?? 0); } }
      if (!rec.params.Repeat || !rec.params.Grid) continue;
      next.push(rec);
    }
    if (stopped || myGen !== gen) return;
    devs = next;
    for (const rec of devs) {
      for (const [nm, p] of Object.entries(rec.params)) listen(p, "value", (v) => onValue(rec, nm, v), myGen);
      if (rec.kind === "looper") listen(rec.dev, "loop_length", (v) => onLoopLen(rec, v), myGen);
    }
    await Promise.all(adding);
    // A change between the reads above and the listeners' attach is otherwise lost (a take closing there left loop_length 0 and
    // the overlay read "stop"): read again once listening, all in one burst (one Live pass), and apply what moved.
    const val = (t, prop) => Promise.resolve().then(() => t.get(prop, false)).then((v) => +v).catch(() => NaN);
    const again = await Promise.all(devs.map((rec) => Promise.all([
      Promise.all(Object.entries(rec.params).map(([nm, p]) => val(p, "value").then((v) => [nm, v]))),
      rec.kind === "looper" ? val(rec.dev, "loop_length") : NaN,
    ])));
    if (stopped || myGen !== gen) return;
    devs.forEach((rec, k) => {
      const [vals, L] = again[k];
      for (const [nm, v] of vals) if (Number.isFinite(v) && v !== rec.vals[nm]) onValue(rec, nm, v);
      if (rec.kind === "looper" && Number.isFinite(L) && L !== rec.loopLen) onLoopLen(rec, L);
    });
    for (const rec of devs) { if (rec.vals.Repeat >= 0.5) rec.capBeat = opts.headAt(); rec.chanceOn = chanceLive(rec); }   // already repeating when found: from here
    await refresh();
  }
  function onValue(rec, nm, v) {
    if (stopped || !devs.includes(rec)) return;
    const was = rec.vals[nm]; rec.vals[nm] = +v;
    if (rec.kind === "looper") {
      if (nm === "State" && Math.round(v) !== Math.round(was ?? -1)) lpState(rec, Math.round(was ?? 0), Math.round(v), (opts.eventClock || now)(), opts.headAt());
      else refresh().catch(() => {});
      return;
    }
    if ((nm === "Repeat" || nm === "Device On") && v >= 0.5 && !(was >= 0.5) && rec.vals.Repeat >= 0.5) rec.capBeat = opts.headAt();   // the Repeat button captures at once (Live manual)
    if (nm === "Repeat" && !(v >= 0.5)) rec.capBeat = null;
    refresh().catch(() => {});
  }
  // LOOPER: each State change is placed on the song clock as it happened (the event's own time), one at a time per Looper.
  function lpState(rec, from, to, tEv, head) {
    rec.q = rec.q.then(async () => {
      if (stopped || !devs.includes(rec)) return;
      const tempo = opts.tempo ? opts.tempo() : 120, sig = opts.sig ? opts.sig() : 4;
      const raw = opts.songAt ? await opts.songAt(tEv).catch(() => null) : null;
      const grid = lpQuantBeats(rec.vals.Quantization, sig, opts.songQuant ? opts.songQuant() : 0), song = raw == null ? null : lpSnap(raw, grid, tempo);
      if (raw != null && grid > 0 && opts.log) opts.log(`looper ${from}->${to}: ${((raw - Math.round(raw / grid) * grid) * 60000 / tempo).toFixed(1)} ms off the line${song === raw ? " (not snapped)" : ""}`);   // the Live-clock timing (server.js songAt) is judged by these
      if (to === 1) { rec.cap = song == null ? null : { song, clip: head + (song - raw), tempo, clean: linear() }; rec.pend = null; rec.loop = null; }
      else if (from === 1) {
        rec.pend = rec.cap && song != null && song > rec.cap.song ? { anchor: song, r: song - rec.cap.song } : null;
        if (rec.pend && rec.loopLen > 0) lpClose(rec, rec.loopLen);   // a fixed-length take knew its length from the start
      } else if (from === 0 && (to === 2 || to === 3) && rec.loop && song != null) rec.loop.anchor = song;
      if (to === 3 && rec.loop) rec.loop.clean = false;              // Play -> Overdub (a take closing into Overdub is marked in lpClose)
      await refresh();
    }).catch((e) => opts.log && opts.log(`looper: ${e.message}`));
  }
  function lpClose(rec, L) {
    const p = rec.pend; rec.pend = null;
    if (!p || !rec.cap || !(L > 0)) return;
    const tc0 = Math.round(rec.vals["Tempo Control"] ?? 2) === 0;
    let rho = tc0 ? 1 : p.r / L; if (Math.abs(rho - 1) < 0.02) rho = 1;   // a button take is whole lines: the 20-40 ms of event jitter is not a stretch
    rec.loop = { anchor: p.anchor, L: tc0 ? p.r : L, per: tc0 ? p.r : L, rho, src: rec.cap.clip, clean: rec.cap.clean && linear() && Math.round(rec.vals.State) !== 3, tc0, tempo: rec.cap.tempo, repL: L };
  }
  function onLoopLen(rec, v) {
    if (stopped || !devs.includes(rec)) return;
    v = +v || 0; rec.loopLen = v;
    rec.q = rec.q.then(async () => {                                  // after any State change still being placed
      if (stopped || !devs.includes(rec)) return;
      const lp = rec.loop;
      if (!(v > 0)) rec.loop = null;                                  // cleared, or a new take began
      else if (rec.pend) lpClose(rec, v);
      else if (lp && Math.abs(v - lp.repL) > 1e-6) {
        const k = v / lp.repL, whole = (x) => Math.abs(x - Math.round(x)) < 1e-6;
        if (lp.tc0) lp.free = true;
        else if (k > 1 && whole(k)) lp.L = v;                           // x2: the audio repeats
        else if (k < 1 && whole(1 / k)) { lp.L = v; lp.per = Math.min(lp.per, v); }   // /2: the first half stays
        else { lp.L = v; lp.per = v; lp.clean = false; }
        lp.repL = v;
      }
      await refresh();
    }).catch(() => {});
  }
  const linear = () => !!(opts.linear ? opts.linear() : true);         // the deck plays warped: its clip beats run with the song's
  const now = opts.now || (() => performance.now());
  async function labels(rec) {
    await Promise.all(BR_LABELLED.map(async (nm) => {
      const p = rec.params[nm]; if (!p) return;
      const v = Math.round(rec.vals[nm] || 0);
      if (rec.labels[nm + "@"] === v) return;
      const l = await opts.label(p, nm, v).catch(() => null);
      if (l != null) { rec.labels[nm] = l; rec.labels[nm + "@"] = v; }
    }));
  }
  // Switched on at Chance 100 %, a Beat Repeat stays silent until the next Interval line of the song (measured, docs/stems.md 9).
  function chanceLive(d) { return brLive(d) && d.vals.Chance >= 0.999; }
  let songOff = null;
  async function refresh() {
    for (const d of devs) { const on = chanceLive(d); if (on && !d.chanceOn) { d.chanceAt = opts.headAt(); d.chanceFrom = null; } if (!on) d.chanceAt = d.chanceFrom = null; d.chanceOn = on; }
    const live = devs.filter((d) => brLive(d) && (d.vals.Repeat >= 0.5 || d.vals.Chance >= 0.999));
    await Promise.all(live.map(labels));
    let s = brLanes(devs, opts.sig ? opts.sig() : 4, opts.tempo ? opts.tempo() : 120);
    if (s && s.some((o) => o.mode === "chance" || lpNeedsSong(o))) {
      if (songOff == null) songOff = await opts.songOffset().catch(() => null);
      for (const d of devs) if (d.chanceAt != null && d.chanceFrom == null && songOff != null) d.chanceFrom = d.chanceAt - songOff;   // song beats: a relocate never moves it
      const fromOf = (o) => { const d = devs.find((x) => x.key === o.key); return d && d.chanceFrom != null ? d.chanceFrom : null; };
      const lpOff = (o) => (songOff != null ? { ...o, songOff } : o.state === "rec" ? { ...o, from: null } : { ...o, anchor: null, src: null });   // no offset: the name only
      s = songOff == null ? s.filter((o) => o.mode !== "chance") : s.map((o) => (o.mode === "chance" ? { ...o, songOff, from: fromOf(o) } : o));
      s = s.map((o) => (lpNeedsSong(o) ? lpOff(o) : o));
      if (!s.length) s = null;
    } else songOff = null;
    if (stopped || brSameLanes(s, state)) return;
    state = s; opts.onState(s);
  }
  // A relocate moves the clip against the song clock: the chance rhythm needs the offset read again.
  let lastPos = null, lastT = 0, resyncing = false;
  // A LOOPER take across a relocate (a jump, a loop wrap) is no longer one stretch of the deck: its audio is not drawn.
  function notePos(pos, t, tempo) {
    const taking = devs.some((d) => d.kind === "looper" && d.cap && Math.round(d.vals.State) === 1);
    if (!chancing() && !taking) { lastPos = null; return; }
    const exp = lastPos == null ? null : lastPos + ((t - lastT) * (tempo || 120)) / 60000;
    lastPos = pos; lastT = t;
    if (exp == null) resync();                                         // the first position (a deck that just started): an offset read while parked is stale
    else if (Math.abs(pos - exp) > 0.5) {
      for (const d of devs) if (d.kind === "looper" && d.cap && Math.round(d.vals.State) === 1) d.cap.clean = false;
      resync();
    }
  }
  async function resync() {
    if (resyncing || !chancing()) return;
    resyncing = true;
    try { await sleep(30); songOff = await opts.songOffset().catch(() => songOff); await refresh(); } finally { resyncing = false; }
  }
  function chancing() { return !!(state && state.some((o) => o.mode === "chance" || (o.kind === "looper" && o.songOff != null))); }
  function rescan() { if (stopped) return; clearTimeout(scanT); scanT = setTimeout(() => { scanT = null; start(); }, 300); }
  function start() { if (stopped) return Promise.resolve(); const p = (scanning || Promise.resolve()).catch(() => {}).then(scan); scanning = p.catch((e) => opts.log && opts.log(`scan: ${e.message}`)); return scanning; }
  async function stop() { stopped = true; clearTimeout(scanT); gen++; const pend = adding; adding = []; await Promise.all(pend); await drop(); if (state) { state = null; opts.onState(null); } }
  return w;
}
