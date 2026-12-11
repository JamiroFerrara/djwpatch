// mixer.js - Control Surface (mixer) client, self-contained like library.js: header toggle, per-deck strip column, master bar, own WebSocket
// (meters + values ride the server tick; writes go up coalesced). Injected only when FEATURES.mixer is on. The one core seam: window.Mixer.syncLayout.
(function () {
  "use strict";
  if (window.FEATURES && window.FEATURES.mixer === false) return;

  // ---------- helpers ----------
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const $ = (id) => document.getElementById(id);
  const NS = "http://www.w3.org/2000/svg";
  const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
  function hexToRgb(h) { if (!/^#[0-9a-f]{6}$/i.test(h || "")) h = "#ef8b3f"; const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }

  // ---------- baked look constants (from the dialed playground) ----------
  const KNOB_ARC = 4.5, KNOB_NOTCH = 2.4;
  const KNOB_SIZE = 44;                           // channel-strip + master knob diameter, px
  const KNOB_TRACK = "#292f3e", KNOB_POINTER = "#cdd5e1", MIX_ACCENT = "#ef8b3f";
  const KNOB_NEUTRAL = "#878fa0";   // default value-arc colour = neutral grey; a cue-palette colour is a right-click override
  const CAP_H = 22, HCAP_W = 16;
  // Volume / cue / master faders follow LIVE'S dB scale: linear in dB, +6 at the top, -60 at the bottom (cap position = (dB+60)/66).
  // Bridged through the MEASURED value<->dB table (str_for_value): `from` renders a value, `to` sends one. The VU meters use the same map.
  const lerp = (a, b, t) => a + (b - a) * t;
  // value (index*0.05, 0..1) -> dB, measured from Live. index 0 (value 0) = -inf (full mute); DB_FLOOR stands in for it.
  const VOL_DB = [null, -57.2, -48.6, -41.0, -34.4, -28.8, -24.2, -20.6, -18.0, -16.0, -14.0, -12.0, -10.0, -8.0, -6.0, -4.0, -2.0, 0.0, 2.0, 4.0, 6.0];
  const DB_BOT = -60, DB_FLOOR = -90;                       // (the throw's TOP is faderCfg.max: +6 dB Live-style or 0 dB)
  function valueToDb(v) { v = clamp01(v); if (v <= 0.05) return lerp(DB_FLOOR, VOL_DB[1], v / 0.05); const x = v / 0.05, i = Math.min(19, Math.floor(x)); return lerp(VOL_DB[i], VOL_DB[i + 1], x - i); }
  function dbToValue(db) { if (db >= VOL_DB[20]) return 1; if (db <= VOL_DB[1]) return clamp01(lerp(0, 0.05, (db - DB_FLOOR) / (VOL_DB[1] - DB_FLOOR))); for (let i = 1; i < 20; i++) if (db <= VOL_DB[i + 1]) return (i + (db - VOL_DB[i]) / (VOL_DB[i + 1] - VOL_DB[i])) * 0.05; return 1; }
  const dbToPos = (db, top) => clamp01((db - DB_BOT) / (top - DB_BOT));
  const posToDb = (p, top) => DB_BOT + clamp01(p) * (top - DB_BOT);
  // Below V_INF the value heads to -inf: a small linear ramp in the bottom sliver (P_INF), so the bottom really silences.
  const V_INF = 0.05;
  // SELECTABLE fader curve (right-click a volume/cue fader), server-persisted in mixer.json so MIDI faders match (keep in sync with midi-actions.js).
  //  "live" = Live's fader verbatim; tapers dB(p) = top + 20*e*log10(p): e=1 linear, e=2 smooth, e=0.6 fast. faderMax = +6 dB or 0 dB top.
  const FADER_EXP = { linear: 1, smooth: 2, fast: 0.6 };
  let faderCfg = { curve: "smooth", max: 6 };   // Smooth is the DEFAULT curve (server-mixer.js cfg default - keep in sync)
  const VOL_CURVE = {
    from: (v) => {                                       // param value -> cap position
      const top = faderCfg.max === 0 ? 0 : 6, e = faderCfg.curve === "live" ? 0 : FADER_EXP[faderCfg.curve];
      if (e) return v <= 0 ? 0 : clamp01(Math.pow(10, (valueToDb(v) - top) / (20 * e)));
      const pInf = dbToPos(valueToDb(V_INF), top);
      return v <= V_INF ? clamp01(v / V_INF) * pInf : dbToPos(valueToDb(v), top);
    },
    to: (p) => {                                         // cap position -> value (drag/send); bottom always reaches 0 = full mute
      const top = faderCfg.max === 0 ? 0 : 6, e = faderCfg.curve === "live" ? 0 : FADER_EXP[faderCfg.curve];
      if (e) return p <= 0 ? 0 : dbToValue(top + 20 * e * Math.log10(clamp01(p)));
      const pInf = dbToPos(valueToDb(V_INF), top);
      return p <= pInf ? clamp01(p / pInf) * V_INF : dbToValue(posToDb(p, top));
    },
  };
  // VU ballistics per rAF frame: fast attack, quick readable release (client-side only).
  const VU_GREEN = 0.70, VU_RED = 0.90, VU_ATK = 0.85, VU_REL = 0.22, VU_OFF = "#161c27";
  const VU_EPS = 0.001;                  // silence floor: a level below this lights no segment -> treat as zero (park threshold)
  // Master clip warning (Settings, default ON): past 0 dB the whole lit meter goes red; 0 dB = dbToPos(0, 6) ~= 0.909.
  const VU_CLIP = dbToPos(0, 6);
  let masterClipRed = true;
  try { masterClipRed = uiPrefs.get("mxMasterClipRed") !== "0"; } catch {}
  // Two VU schemes, cycled by clicking a meter: "classic" (green/amber/red), "warm" (cue yellow / soft white / red).
  const VU_SCHEMES = { classic: { g: "#4cbf5e", a: "#f2c24c", r: "#e85555" }, warm: { g: "#d6aa49", a: "#e3e6ec", r: "#e85555" } };
  let vuScheme = "classic";
  try { const v = uiPrefs.get("mxVUScheme"); if (v === "classic" || v === "warm") vuScheme = v; } catch {}
  let VU_C = VU_SCHEMES[vuScheme];
  const A_MIN = -135, A_MAX = 135, A_SPAN = 270;
  // per-knob colour override palette (cue palette) offered in the right-click menu
  const SWATCHES = ["#e85555", "#ef8b3f", "#f2c24c", "#9fd24a", "#4cbf5e", "#2ec4be", "#33c6d8", "#4f9cf2", "#5f78ef", "#8a6bf0", "#a673ee", "#c45fe0", "#ec63aa", "#f06a92", "#ecd24e", "#36c47e"];

  // ---------- state ----------
  let visible = true, placement = "wide";
  let masterOn = true;                                     // "Show master bar" (default ON): shown only with the mixer open AND this on
  try { masterOn = uiPrefs.get("mxMasterOn") !== "0"; } catch {}
  let suspended = document.body.classList.contains("waves-only");   // "Waveforms only": the column is CSS-hidden; the meter stream stops (Mixer.suspend)
  try { visible = uiPrefs.get("mxOpen") !== "0"; } catch {}   // ON by default; only an explicit close persists "0"
  try { placement = uiPrefs.get("mxPlace") === "wide" ? "wide" : "status"; } catch {}   // compact ("status") master is the DEFAULT; only an explicit "wide" choice opts out
  // deck-size preset (mirrors app.js: deckSizePref, legacy `deckSize`) decides how many macros show: S none, M one row, L columns of 3.
  let preset = (()=>{ try { const v = uiPrefs.get("deckSizePref") || uiPrefs.get("deckSize"); return (v==="s"||v==="m"||v==="l"||v==="xl") ? v : "l"; } catch { return "l"; } })();
  let deckKnobs = 9;
  try { const k = parseInt(uiPrefs.get("mxDeckKnobs"), 10); if (k >= 1 && k <= 16) deckKnobs = k; } catch {}
  const deckCount = () => Math.min(16, deckKnobs);
  // resize-grip state: grip A sets how many knobs show (M = knobs in the row, L = columns of 3); grip B flips the VU mono/stereo
  let lCols = 2, mN = 3, stereoVU = true, sMeterW = 120;               // deck VUs default to STEREO; sMeterW = the S preset's horizontal fader/VU length (grip B)
  try { const v = parseInt(uiPrefs.get("mxKnobColsL"), 10); if (v >= 1 && v <= 6) lCols = v; } catch {}
  try { const v = parseInt(uiPrefs.get("mxSMeterW"), 10); if (v >= 96 && v <= 260) sMeterW = v; } catch {}
  try { const v = parseInt(uiPrefs.get("mxKnobRowM"), 10); if (v >= 1 && v <= 16) mN = v; } catch {}
  try { const v = uiPrefs.get("mxStereoVU"); if (v !== null) stereoVU = v === "1"; } catch {}   // only an EXPLICIT prior choice overrides the default; absent -> stereo
  const VU_MONO = 16, VU_STEREO = 23;   // stereo VU width = the fader's track width (.fslot 23px) so the two columns read as equal width
  // deck VU mono/stereo -> how many meter listeners the server attaches per PLAYING deck. S is always stereo; master always stereo.
  const deckMetersStereo = () => (preset === "s") || !!stereoVU;
  let lastMeterStereo = null;
  function sendMeterMode() { if (!visible) return; const s = deckMetersStereo(); if (s === lastMeterStereo) return; lastMeterStereo = s; send({ t: "mixer.metermode", stereo: s }); }
  let maxAvail = 0;                                          // max deck macros actually available (set in render) - caps knob columns so no empty column appears
  const knobCap = () => Math.min(deckKnobs, maxAvail || deckKnobs);
  let shownN = (typeof window.djShownDecks === "function" ? window.djShownDecks() : 3) | 0;
  let state = null;                      // last { decks, master, cfg, vals } from the server
  const valStore = new Map();            // key -> last normalized value (0..1), survives re-render
  const controls = new Map();            // key -> { set, dragging, paint? }
  let vus = [];                          // [{ el, canvas, ctx, id, stereo, horizontal, w, h, rt:{l,r} }]
  const meterData = { decks: [], master: { l: 0, r: 0 } };
  let ws = null, vuRAF = 0, lastMeterTs = 0;   // lastMeterTs: when meters go stale (no tick) the VU falls to silence instead of freezing

  // ---------- DOM injection ----------
  const header = document.querySelector("header"), main = $("main"), rail = $("rail"), app = $("app"), appCol = $("appCol") || app;   // appCol = the deck column in #shell (left of the settings sidebar, above the status bar)
  if (!header || !main || !rail || !app) return;

  const btn = el("button", "ico"); btn.id = "mixerBtn";
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/></svg>';
  btn.dataset.hint = "Mixer - show/hide the control surface (knobs, faders, VU)";   // surfaces in the status bar via app.js's data-hint delegation
  const lib = $("libraryBtn"), sb = $("sidebarBtn");   // order: Controls, Mixer, Library (mixer sits right after the Controls icon, before Library)
  if (lib) lib.before(btn); else if (sb) sb.after(btn); else header.appendChild(btn);

  const mixerEl = el("div", "hidden"); mixerEl.id = "mixer";
  rail.after(mixerEl);                                    // between the Controls rail and the waveform stage
  const masterEl = el("div", "hidden"); masterEl.id = "masterBar";
  appCol.appendChild(masterEl);   // orderBottomPanels seats it exactly (above/below the library per the setting)
  // Master-bar grip on its TOP border: drag UP = wide master (knobs), DOWN = slim. Seated by orderBottomPanels.
  const masterRz = el("div"); masterRz.id = "masterResize"; masterRz.hidden = true;
  masterRz.dataset.hint = "Master bar - drag up to show the master knobs, down to hide them";
  appCol.insertBefore(masterRz, masterEl);
  function setPlacement(p) {
    if ((p !== "status" && p !== "wide") || p === placement) return;
    placement = p; try { uiPrefs.set("mxPlace", p); } catch {}
    const sw = $("mxMasterKnobsOn"); if (sw) sw.checked = placement === "wide";   // the grip and the Settings switch are one setting
    renderMaster(); repaint(); if (window.djFit) window.djFit();
  }
  (function wireMasterResize() {
    // Pointer events + CAPTURE (a release outside the window still ends the drag); e.buttons covers a lost capture.
    let startY = 0, startIdx = 0, dragging = false; const STATES = ["status", "wide"];   // 0 = compact, 1 = wide (bigger)
    const endDrag = () => { if (!dragging) return; dragging = false; masterRz.classList.remove("dragging"); document.body.style.cursor = ""; document.body.style.userSelect = ""; };
    masterRz.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      dragging = true; startY = e.clientY; startIdx = placement === "wide" ? 1 : 0;
      try { masterRz.setPointerCapture(e.pointerId); } catch {}
      masterRz.classList.add("dragging"); document.body.style.cursor = "ns-resize"; document.body.style.userSelect = "none"; e.preventDefault();
    });
    masterRz.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      if (!(e.buttons & 1)) { endDrag(); return; }
      const dy = e.clientY - startY;
      setPlacement(STATES[Math.max(0, Math.min(1, startIdx + Math.round(-dy / 40)))]);   // up (dy<0) -> wide, down -> status; 40px per flip
    });
    masterRz.addEventListener("pointerup", endDrag);
    masterRz.addEventListener("pointercancel", endDrag);
  })();

  // ---------- own WebSocket ----------
  // Messages sent before OPEN are QUEUED and flushed on open (a dropped "mixer.map" lost remaps); "mixer.set" is deduped by key.
  let cfgSynced = false;                 // true after the first count-synced state; after that ALWAYS render
  const outbox = [];
  function send(obj) {
    if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return; }
    if (obj.t === "mixer.set") { const i = outbox.findIndex((o) => o.t === "mixer.set" && o.key === obj.key); if (i >= 0) { outbox[i] = obj; return; } }
    outbox.push(obj);
    if (outbox.length > 200) outbox.splice(0, outbox.length - 200);
  }
  function flushOutbox() { if (!ws || ws.readyState !== 1 || !outbox.length) return; const q = outbox.splice(0); for (const o of q) try { ws.send(JSON.stringify(o)); } catch {} }
  function connect() {
    if (ws) return;
    ws = new WebSocket(`ws://${location.host}`);
    ws.onopen = () => { send({ t: "mixer.hello", observe: visible && !suspended, stereo: deckMetersStereo() }); flushOutbox(); };   // PREWARM: resolve + cache state (meters only if visible), then flush queued control messages
    ws.onclose = () => { ws = null; setTimeout(() => { if (!ws) connect(); }, 800); };   // always reconnect: prewarmed all session so opening is instant
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === "tick") {
        if (m.mxMeters) { meterData.decks = m.mxMeters; lastMeterTs = performance.now(); }
        if (m.mxMaster) meterData.master = m.mxMaster;
        if (visible && !vuRAF && meterHot(m.mxMeters, m.mxMaster)) startVU();   // the VU loop parks when silent; wake only on real signal
        if (m.mxVals) for (const k in m.mxVals) { valStore.set(k, m.mxVals[k]); const c = controls.get(k) || snapCtls.get(k); if (c) c.set(m.mxVals[k]); }
      } else if (m.t === "mixer.heal") {                       // Live refused that write: show Live's own value, but never under a finger (docs/mixer.md 4b)
        valStore.set(m.key, m.value);
        const c = controls.get(m.key) || snapCtls.get(m.key);
        if (c) (c.heal || c.set)(m.value);
      } else if (m.t === "mixer.snapstate") {                  // one pad's transient state (armed / held / gliding)
        const id = m.idx + "." + m.slot; snapTrans.set(id, m); applySnapTrans(id);
      } else if (m.t === "mixer.snapmorph") {                  // engine reset the MORPH (a pad fired) - reaches the rail knob even with the mixer column hidden
        valStore.set(`d${m.idx}.morph`, m.value || 0);
        const c = snapCtls.get(`d${m.idx}.morph`); if (c) c.set(m.value || 0);
      } else if (m.t === "mixer.state") {
        state = m; valStore.clear(); for (const k in (m.vals || {})) valStore.set(k, m.vals[k]);
        if (m.cfg) { const fc = m.cfg.faderCurve, fm = m.cfg.faderMax; faderCfg = { curve: (fc === "live" || fc === "linear" || fc === "fast") ? fc : "smooth", max: fm === 0 ? 0 : 6 }; }   // fader curve from the server cfg (shared with MIDI); unset -> Smooth
        // Sync the macro count to rows x cols ONCE before the first paint; after that ALWAYS render (skipping dropped remaps).
        if (!cfgSynced && state.cfg && state.cfg.deckKnobs !== deckCount()) { send({ t: "mixer.cfg", deckKnobs: deckCount() }); return; }
        cfgSynced = true;
        syncSettings(); renderSnapRows(); render();   // snap rows live in the deck RAIL, not the mixer column -> render them even while the mixer is hidden
      } else if (m.t === "reload") {
        // decks rescanned -> the server re-resolves + rebroadcasts mixer.state; nothing to do here
      }
    };
  }
  // No explicit disconnect: the socket stays open all session; hide just unobserves.

  // ---------- knob (minimal skin SVG) ----------
  const polar = (cx, cy, r, deg) => { const a = deg * Math.PI / 180; return { x: cx + r * Math.sin(a), y: cy - r * Math.cos(a) }; };
  function arcPath(cx, cy, r, a0, a1) { if (Math.abs(a1 - a0) < 0.01) return ""; const p0 = polar(cx, cy, r, a0), p1 = polar(cx, cy, r, a1); const large = (a1 - a0) > 180 ? 1 : 0; return `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`; }
  const vAngle = (v) => A_MIN + clamp01(v) * A_SPAN;
  // mixer key -> the MIDI action id, as an inert data-midi attribute (read by the MIDI learn overlay)
  function midiTag(node, key) {
    const dm = /^d(\d+)\.(vol|k(\d+))$/.exec(key), sm = /^d(\d+)\.s(\d+)\.(vol|k(\d+))$/.exec(key);
    let act = null;
    if (dm) act = dm[2] === "vol" ? `deck${+dm[1] + 1}.volume` : `deck${+dm[1] + 1}.knob${+dm[3] + 1}`;
    else if (sm) act = `deck${+sm[1] + 1}.stem${+sm[2] + 1}.` + (sm[3] === "vol" ? "volume" : `knob${+sm[4] + 1}`);
    else if (key === "m.vol") act = "master.volume";
    else if (key === "m.cue") act = "master.cue";
    else if (key === "m.xf") act = "master.crossfader";
    else { const mk = /^m\.k(\d+)$/.exec(key); if (mk) act = `master.knob${+mk[1] + 1}`; }
    if (act) node.setAttribute("data-midi", act);
  }
  function makeKnob(spec) {                                // spec: { key, label, value, def, bi, color, mapped, scope, idx, slot }
    const wrap = el("div", "mxKnob" + (spec.mapped ? "" : " unmapped"));
    midiTag(wrap, spec.key);
    const D = spec.size || KNOB_SIZE, sw = spec.size ? KNOB_ARC * D / KNOB_SIZE : KNOB_ARC, cx = D / 2, cy = D / 2, r = D / 2 - sw - 2, color = spec.color || KNOB_NEUTRAL;
    const svg = document.createElementNS(NS, "svg"); svg.setAttribute("width", D); svg.setAttribute("height", D); svg.setAttribute("viewBox", `0 0 ${D} ${D}`);
    const mk = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
    const track = mk("path", { d: arcPath(cx, cy, r, A_MIN, A_MAX), fill: "none", stroke: KNOB_TRACK, "stroke-width": sw, "stroke-linecap": "round" });
    const arc = mk("path", { fill: "none", stroke: color, "stroke-width": sw, "stroke-linecap": "round" });
    const ind = mk("line", { stroke: KNOB_POINTER, "stroke-width": spec.size ? 2 : KNOB_NOTCH, "stroke-linecap": "round" });
    if (!spec.color && spec.tint) arc.style.stroke = spec.tint;   // a stem knob wears its stem's colour unless it has its own
    svg.append(track, arc, ind); wrap.appendChild(svg);
    const lab = el("div", "mxKLabel"); lab.textContent = spec.mapped ? (spec.label || "") : "-"; wrap.appendChild(lab);
    let v = valFor(spec.key, spec.value != null ? spec.value : 0);
    function update() {
      const va = vAngle(v);
      // BIPOLAR fill starts at the knob's NEUTRAL (default), not 0.5 (a 0-127 macro's centre is .504: a stray nub at rest).
      const da = spec.bi ? vAngle(spec.def != null ? spec.def : 0.5) : 0;
      arc.setAttribute("d", spec.bi ? arcPath(cx, cy, r, Math.min(da, va), Math.max(da, va)) : arcPath(cx, cy, r, A_MIN, va));
      const tip = polar(cx, cy, r - 3, va), base = polar(cx, cy, r * 0.42, va);
      ind.setAttribute("x1", base.x); ind.setAttribute("y1", base.y); ind.setAttribute("x2", tip.x); ind.setAttribute("y2", tip.y);
    }
    update();
    let drag = null, heal = null;                            // heal = Live's own value, waiting for the drag to end
    if (spec.mapped) {
      wrap.addEventListener("pointerdown", (e) => { if (e.button !== 0) return; e.preventDefault(); drag = { y: e.clientY, v }; wrap.setPointerCapture(e.pointerId); });
      wrap.addEventListener("pointermove", (e) => { if (!drag) return; if (!(e.buttons & 1)) return end(); heal = null; const sens = e.shiftKey ? 0.0012 : 0.006; v = clamp01(drag.v + (drag.y - e.clientY) * sens); update(); valStore.set(spec.key, v); send({ t: "mixer.set", key: spec.key, value: v }); });
      function end() { drag = null; if (heal != null) { v = clamp01(heal); heal = null; update(); } }   // let go: a refused write shows Live's value
      wrap.addEventListener("pointerup", end); wrap.addEventListener("pointercancel", end); wrap.addEventListener("lostpointercapture", end);
      wrap.addEventListener("dblclick", () => { v = spec.def != null ? spec.def : v; update(); valStore.set(spec.key, v); send({ t: "mixer.reset", key: spec.key }); });   // optimistic + server writes default_value
    }
    // right-click ALWAYS opens the menu, even on an UNMAPPED knob (the only way to map it back).
    wrap.addEventListener("contextmenu", (e) => { e.preventDefault(); openMenu(spec, e.clientX, e.clientY); });
    controls.set(spec.key, { set: (nv) => { if (drag) return; v = clamp01(nv); update(); }, dragging: () => !!drag,
                             heal: (nv) => { if (drag) { heal = nv; return; } v = clamp01(nv); update(); } });
    return wrap;
  }

  // ---------- faders with GRAB-vs-JUMP: click ON the cap = relative grab; OFF the cap = jump there, then grab ----------
  function makeVFader(key, value, curve) {
    const toVal = curve ? curve.to : (x) => x, fromVal = curve ? curve.from : (x) => x;   // cap POSITION <-> param VALUE: vol/cue/master through VOL_CURVE; crossfader linear
    const f = el("div", "mxFader"); const slot = el("div", "fslot"); const cap = el("div", "fcap"); cap.innerHTML = "<i></i><i></i><i></i>"; f.append(slot, cap);
    midiTag(f, key);
    let v = clamp01(fromVal(value)), down = false, vStart = 0, downY = 0, rg = 1;     // v = cap POSITION (0..1); value = toVal(v); rg cached on grab (no per-move layout read)
    const capH = () => cap.offsetHeight || CAP_H;                            // MEASURED cap height, so the cap grounds to the slot ends and v spans a true 0..1
    const range = () => Math.max(1, f.clientHeight - capH());
    const place = () => { cap.style.transform = "translateX(-50%) translateY(" + (-v * rg) + "px)"; };   // translateY (GPU-composited), not `bottom`
    function paint() { rg = range(); place(); }                              // external/echo/initial update: refresh the range, then place
    const push = () => { const val = clamp01(toVal(v)); valStore.set(key, val); send({ t: "mixer.set", key, value: val }); };   // store/send the PARAM value (tapered), never the raw cap position
    f.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return; e.preventDefault(); f.setPointerCapture(e.pointerId);
      const ch = capH(); const r = f.getBoundingClientRect(); rg = Math.max(1, r.height - ch);
      const capCenterY = r.bottom - (v * rg + ch / 2);
      if (Math.abs(e.clientY - capCenterY) > ch / 2) { v = clamp01(((r.bottom - e.clientY) - ch / 2) / rg); place(); push(); }   // off-cap -> jump to click
      vStart = v; downY = e.clientY; down = true;
    });
    let heal = null;                                                         // Live's own value, waiting for the grab to end
    f.addEventListener("pointermove", (e) => { if (!down) return; if (!(e.buttons & 1)) return end(); heal = null; v = clamp01(vStart + (downY - e.clientY) / rg); place(); push(); });   // place() only = compositor-only, no reflow
    function end() { down = false; if (heal != null) { v = clamp01(fromVal(heal)); heal = null; paint(); } }   // let go: a refused write shows Live's value
    f.addEventListener("pointerup", end); f.addEventListener("pointercancel", end); f.addEventListener("lostpointercapture", end);
    f.addEventListener("contextmenu", (e) => { e.preventDefault(); if (curve) openFaderMenu(e.clientX, e.clientY); });   // volume-style faders get the curve menu; a curveless fader just suppresses the browser menu
    controls.set(key, { set: (nv) => { if (down) return; v = clamp01(fromVal(nv)); paint(); }, dragging: () => down, paint,
                        heal: (nv) => { if (down) { heal = nv; return; } v = clamp01(fromVal(nv)); paint(); } });
    requestAnimationFrame(paint);
    return f;
  }
  function makeHFader(key, value, center, w, curve, opt) {
    const toVal = curve ? curve.to : (x) => x, fromVal = curve ? curve.from : (x) => x;   // cap POSITION <-> param VALUE: vol/cue/master through VOL_CURVE; crossfader linear
    const f = el("div", "mxHFader" + (center ? " xfade" : "")); if (w) f.style.width = w + "px";
    midiTag(f, key);
    const slot = el("div", "hslot"); const cap = el("div", "hcap"); cap.innerHTML = "<i></i>"; f.append(slot, cap);
    const fill = opt && opt.fill ? slot.appendChild(el("div", "hfill")) : null;   // a stem level: the slot fills in the stem's colour up to the cap
    let v = clamp01(fromVal(value)), down = false, vStart = 0, downX = 0, rg = 1;   // v = cap POSITION; param value = toVal(v)
    const range = () => Math.max(1, f.clientWidth - HCAP_W);
    const place = () => { cap.style.transform = "translateX(" + (v * rg) + "px) translateY(-50%)"; if (fill) fill.style.width = (v * rg + HCAP_W / 2) + "px"; };   // composited move (no `left` layout)
    function paint() { rg = range(); place(); }
    const push = () => { const val = clamp01(toVal(v)); valStore.set(key, val); send({ t: "mixer.set", key, value: val }); };
    f.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return; e.preventDefault(); f.setPointerCapture(e.pointerId);
      const r = f.getBoundingClientRect(); rg = Math.max(1, r.width - HCAP_W);
      const capCenterX = r.left + v * rg + HCAP_W / 2;
      if (Math.abs(e.clientX - capCenterX) > HCAP_W / 2) { v = clamp01(((e.clientX - r.left) - HCAP_W / 2) / rg); place(); push(); }   // off-cap -> jump
      vStart = v; downX = e.clientX; down = true;
    });
    let heal = null;                                                         // Live's own value, waiting for the grab to end
    f.addEventListener("pointermove", (e) => { if (!down) return; if (!(e.buttons & 1)) return end(); heal = null; v = clamp01(vStart + (e.clientX - downX) / rg); place(); push(); });
    function end() { down = false; if (heal != null) { v = clamp01(fromVal(heal)); heal = null; paint(); } }   // let go: a refused write shows Live's value
    f.addEventListener("pointerup", end); f.addEventListener("pointercancel", end); f.addEventListener("lostpointercapture", end);
    if (center) f.addEventListener("dblclick", () => { v = 0.5; paint(); valStore.set(key, 0.5); send({ t: "mixer.reset", key }); });   // double-click the crossfader -> recentre (server writes the param's default_value = centre)
    else if (opt && opt.zero != null) f.addEventListener("dblclick", () => { v = clamp01(fromVal(opt.zero)); paint(); valStore.set(key, opt.zero); send({ t: "mixer.set", key, value: opt.zero }); });   // a stem level: double-click = 0 dB
    f.addEventListener("contextmenu", (e) => { e.preventDefault(); if (curve) openFaderMenu(e.clientX, e.clientY); });   // volume-style faders get the curve menu; the crossfader (Live owns its curve) just suppresses the browser menu
    controls.set(key, { set: (nv) => { if (down) return; v = clamp01(fromVal(nv)); paint(); }, dragging: () => down, paint,
                        heal: (nv) => { if (down) { heal = nv; return; } v = clamp01(fromVal(nv)); paint(); } });
    requestAnimationFrame(paint);
    return f;
  }

  // ---------- VU meter (segmented; own rAF interpolates between 30Hz meter updates) ----------
  function makeVU(id, opts) {
    const vu = el("div", "mxVU"); if (opts.w) vu.style.width = opts.w + "px"; if (opts.h) vu.style.height = opts.h + "px";
    vu.title = "Click to change meter colours";
    const cv = el("canvas"); vu.appendChild(cv);
    vu.addEventListener("click", cycleVUScheme);   // click ANY meter -> flip every meter's colour scheme
    vu.addEventListener("contextmenu", (e) => { e.preventDefault(); cycleVUScheme(); });   // right-click = same as left-click (flip the scheme); also suppresses the browser context menu
    vus.push({ el: vu, canvas: cv, id, stereo: !!opts.stereo, horizontal: !!opts.horizontal, rt: { l: 0, r: 0 }, w: 0, h: 0, ctx: null });
    return vu;
  }
  function cycleVUScheme() {
    vuScheme = vuScheme === "classic" ? "warm" : "classic";
    VU_C = VU_SCHEMES[vuScheme];
    try { uiPrefs.set("mxVUScheme", vuScheme); } catch {}
    redrawVUs();   // repaint immediately (the rAF loop is parked when silent, so a running loop isn't guaranteed)
  }
  // Repaint every meter at its current level with the active scheme (used after a scheme flip; harmless when silent = all dark).
  function redrawVUs() {
    for (const m of vus) {
      const w = m.canvas.clientWidth, h = m.canvas.clientHeight; if (w < 1 || h < 1) continue;
      if (!m.ctx || m.w !== w || m.h !== h) { const dpr = window.devicePixelRatio || 1; m.canvas.width = Math.round(w * dpr); m.canvas.height = Math.round(h * dpr); m.ctx = m.canvas.getContext("2d"); m.ctx.setTransform(dpr, 0, 0, dpr, 0, 0); m.w = w; m.h = h; }
      drawVU(m.ctx, w, h, m.stereo ? [m.rt.l, m.rt.r] : [Math.max(m.rt.l, m.rt.r)], m.horizontal, vuClipHot(m));
    }
  }
  // ---------- loading placeholders: a dimmed mock of the strip's controls at the real dimensions, until state arrives ----------
  function placeholderKnob() {
    const wrap = el("div", "mxKnob placeholder");
    const D = KNOB_SIZE, cx = D / 2, cy = D / 2, sw = KNOB_ARC, r = D / 2 - sw - 2;
    const svg = document.createElementNS(NS, "svg"); svg.setAttribute("width", D); svg.setAttribute("height", D); svg.setAttribute("viewBox", `0 0 ${D} ${D}`);
    const track = document.createElementNS(NS, "path");
    track.setAttribute("d", arcPath(cx, cy, r, A_MIN, A_MAX)); track.setAttribute("fill", "none"); track.setAttribute("stroke", KNOB_TRACK); track.setAttribute("stroke-width", sw); track.setAttribute("stroke-linecap", "round");
    svg.appendChild(track); wrap.appendChild(svg);
    wrap.appendChild(el("div", "mxKLabel"));   // empty label keeps the height identical to a real knob
    return wrap;
  }
  function buildPlaceholderStrip(strip) {
    const grid = buildKnobGrid(() => placeholderKnob());
    if (grid) strip.appendChild(grid); else strip.classList.add("no-knobs");
    const met = el("div", "mxMeters");
    const horiz = preset === "s";
    const fader = el("div", (horiz ? "mxHFader" : "mxFader") + " placeholder");
    fader.append(el("div", horiz ? "hslot" : "fslot"), el("div", horiz ? "hcap" : "fcap"));
    const vu = el("div", "mxVU placeholder"); if (!horiz) vu.style.width = (stereoVU ? VU_STEREO : VU_MONO) + "px";
    met.append(fader, vu);
    strip.appendChild(met);
  }
  const zone = (frac) => (frac >= VU_RED ? VU_C.r : frac >= VU_GREEN ? VU_C.a : VU_C.g);
  function drawVU(ctx, w, h, lvl, horiz, clipHot) {   // clipHot (master, Setting-gated): past 0 dB every LIT segment is red
    ctx.clearRect(0, 0, w, h);
    const curve = (x) => clamp01(x), bars = lvl.length, gap = bars > 1 ? 3 : 0;   // LINEAR fill: Live's output_meter_level is already a position on the fader dB scale
    const seg = (frac) => (clipHot ? VU_C.r : zone(frac));
    if (horiz) {
      const bh = (h - gap * (bars - 1)) / bars, n = 30, segW = w / n, gpx = 1.6;
      for (let b = 0; b < bars; b++) { const y = b * (bh + gap), fill = curve(lvl[b]) * w; for (let i = 0; i < n; i++) { const frac = (i + 0.5) / n; ctx.fillStyle = ((i + 1) * segW <= fill + 0.5) ? seg(frac) : VU_OFF; ctx.fillRect(i * segW + gpx / 2, y, segW - gpx, bh); } }
    } else {
      // segment COUNT scales with height (~4px pitch at every preset).
      const bw = (w - gap * (bars - 1)) / bars, n = Math.max(16, Math.min(56, Math.round(h / 4))), segH = h / n, gpx = 1;   // cap 56 (was 40) so the XL meter's extra height becomes MORE ~4px cells, not stretched ones
      for (let b = 0; b < bars; b++) { const x = b * (bw + gap), fill = curve(lvl[b]) * h; for (let i = 0; i < n; i++) { const segTop = h - (i + 1) * segH, frac = (i + 0.5) / n; ctx.fillStyle = ((i + 1) * segH <= fill + 0.5) ? seg(frac) : VU_OFF; ctx.fillRect(x, segTop + gpx / 2, bw, segH - gpx); } }
    }
  }
  // whole-bar clip state: master only; either channel past 0 dB.
  const vuClipHot = (m) => masterClipRed && m.id === "master" && (m.rt.l > VU_CLIP || m.rt.r > VU_CLIP);
  // Any incoming channel above the silence floor? -> there's something to animate, so (re)start the loop.
  const meterHot = (decks, master) => {
    if (master && ((master.l || 0) > VU_EPS || (master.r || 0) > VU_EPS)) return true;
    if (Array.isArray(decks)) for (const v of decks) if (v && ((v.l || 0) > VU_EPS || (v.r || 0) > VU_EPS)) return true;
    return false;
  };
  function vuFrame() {
    vuRAF = 0; if (!visible) return;
    const stale = (performance.now() - lastMeterTs) > 200;                      // no fresh meter for > 200 ms -> target silence
    let active = false;                                                          // does ANY meter still have signal or a residual level? if not, we park the loop below
    for (const m of vus) {
      const src = m.id === "master" ? meterData.master : (meterData.decks[+m.id.slice(1)] || { l: 0, r: 0 });
      const tl = stale ? 0 : (src.l || 0), tr = stale ? 0 : (src.r || 0);       // fast attack / slow release ballistics
      m.rt.l += (tl - m.rt.l) * (tl > m.rt.l ? VU_ATK : VU_REL);
      m.rt.r += (tr - m.rt.r) * (tr > m.rt.r ? VU_ATK : VU_REL);
      if (m.rt.l < VU_EPS) m.rt.l = 0; if (m.rt.r < VU_EPS) m.rt.r = 0;          // snap the asymptotic decay tail to a clean zero so the final drawn frame is fully dark
      if (tl > VU_EPS || tr > VU_EPS || m.rt.l || m.rt.r) active = true;          // incoming signal OR still falling
      const w = m.canvas.clientWidth, h = m.canvas.clientHeight; if (w < 1 || h < 1) continue;
      if (!m.ctx || m.w !== w || m.h !== h) { const dpr = window.devicePixelRatio || 1; m.canvas.width = Math.round(w * dpr); m.canvas.height = Math.round(h * dpr); m.ctx = m.canvas.getContext("2d"); m.ctx.setTransform(dpr, 0, 0, dpr, 0, 0); m.w = w; m.h = h; }
      drawVU(m.ctx, w, h, m.stereo ? [m.rt.l, m.rt.r] : [Math.max(m.rt.l, m.rt.r)], m.horizontal, vuClipHot(m));
    }
    // Silent and settled -> stop the rAF loop; the WS handler re-arms startVU() on signal.
    if (active) vuRAF = requestAnimationFrame(vuFrame);
  }
  const startVU = () => { if (!vuRAF) vuRAF = requestAnimationFrame(vuFrame); };
  const stopVU = () => { if (vuRAF) { cancelAnimationFrame(vuRAF); vuRAF = 0; } };

  // ---------- render the column + master bar ----------
  const valFor = (key, d) => (valStore.has(key) ? valStore.get(key) : d);
  function render() {
    if (!visible) return;
    mixerEl.style.setProperty("--mx-s-meter-w", sMeterW + "px");   // S preset's horizontal fader/VU length (grip B drags it; CSS reads the var)
    if (window.djShownDecks) shownN = window.djShownDecks();   // re-pull the visible lane count (a render can precede syncLayout's post-load count)
    controls.clear(); vus = [];
    for (const s of [...mixerEl.querySelectorAll(".mxStrip")]) s.remove();   // remove only the strips, NOT the grips (a mid-drag grip keeps its capture)
    const decks = (state && state.decks) || [];
    const loading = !state;                                    // mixer just opened, the WS state hasn't arrived yet
    maxAvail = Math.max(0, ...decks.slice(0, shownN).map((d) => (d && d.knobs || []).length));   // cap knob columns so the grip never reveals an empty column
    for (let i = 0; i < shownN; i++) {
      const d = decks[i];
      const strip = el("div", "mxStrip mxStrip-" + preset);
      if (window.djDeckFlex) { const f = window.djDeckFlex(i); strip.style.flex = f; strip.dataset.flex = f; }   // a stem deck's row is taller: the strip takes its lane's share
      if (window.djDeckEmpty && window.djDeckEmpty(i)) strip.classList.add("deck-empty");   // deck has no clip -> grey the whole strip (visual only; the channel's EQ/volume stay live)
      if (loading) { strip.classList.add("loading"); buildPlaceholderStrip(strip); mixerEl.appendChild(strip); continue; }   // disabled-knob placeholders instead of a "-" flash while controls load
      if (d && d.stemRows) { strip.classList.add("stemdeck"); buildStemRows(strip, d, i); }
      if (d && d.stemLevels) { strip.classList.add("empty", "stemband"); const e = el("div", "mxEmpty"); e.textContent = "-"; strip.appendChild(e); mixerEl.appendChild(strip); continue; }   // no parent: the deck band is the plain empty look, the stem rows carry the levels
      if (!d || d.empty) { strip.classList.add("empty"); const e = el("div", "mxEmpty"); e.textContent = "-"; strip.appendChild(e); mixerEl.appendChild(strip); continue; }
      const grid = buildKnobGrid((idx) => { const kn = (d.knobs || [])[idx]; return kn ? makeKnob({ ...kn, key: `d${i}.k${kn.slot}`, scope: "deck", idx: i, slot: kn.slot }) : null; });
      if (grid) strip.appendChild(grid); else strip.classList.add("no-knobs");   // no macros -> drop the knobs<->fader separator
      const met = el("div", "mxMeters");
      if (preset === "s") {                                     // S: horizontal volume fader + horizontal STEREO VU
        if (d.hasVol) met.appendChild(makeHFader(`d${i}.vol`, valFor(`d${i}.vol`, 0.78), false, 0, VOL_CURVE));
        met.appendChild(makeVU(`d${i}`, { stereo: true, horizontal: true }));
      } else {                                                  // M / L: vertical fader + vertical VU (mono or stereo per grip B)
        if (d.hasVol) met.appendChild(makeVFader(`d${i}.vol`, valFor(`d${i}.vol`, 0.78), VOL_CURVE));
        met.appendChild(makeVU(`d${i}`, { stereo: stereoVU, w: stereoVU ? VU_STEREO : VU_MONO }));
      }
      strip.appendChild(met);
      mixerEl.appendChild(strip);
    }
    // L + M: each deck's vertical fader+VU block is the knob-cluster height, FIXED (no jump on lane-height changes). S sizes in CSS.
    for (const strip of mixerEl.querySelectorAll(".mxStrip-xl, .mxStrip-l, .mxStrip-m, .mxStrip-s")) {
      const grid = strip.querySelector(":scope > .mxKnobGrid"), met = strip.querySelector(":scope > .mxMeters");   // the strip's OWN grid: a stem row carries a one-row grid of its own
      // S: match the knob CIRCLE (KNOB_SIZE) so the horizontal fader+VU centre on it.
      if (grid && met) met.style.height = (preset === "s" ? KNOB_SIZE : grid.offsetHeight) + "px"; else if (met) met.style.height = "";
    }
    placeStemRows();
    setupGrips(); if (!gripA.isConnected) mixerEl.append(gripA, gripB); positionGrips();   // attach the grips ONCE (re-appending drops a mid-drag capture); reposition grip A
    renderMaster();
    degrade(); repaint();
    if (visible) startVU();
    sendMeterMode();   // grip B or a preset change may flip the VU mode: sync the server's meter listeners
  }
  // STEM ROWS (docs/stems.md 1d): beside each stem lane, its level (volume, double-click = 0 dB) and its track's device knobs in one row
  // (the strip's knobs, the deck's columns). Placed by placeStemRows while lanes are open; under one knob row (S, M) the level only.
  const STEM_ZERO_DB = 0.85, STEM_KNOB_ROW = 52;
  function buildStemRows(strip, d, i) {
    strip.dataset.i = String(i);
    const box = el("div", "mxStems"); box.dataset.i = String(i);
    for (const r of d.stemRows) {
      const row = el("div", "mxStemRow"); row.dataset.k = String(r.k);
      const grid = el("div", "mxKnobGrid");
      for (const k of (r.knobs || [])) grid.appendChild(makeKnob({ ...k, key: `d${i}.s${r.k}.k${k.slot}`, scope: "deck", idx: i, slot: k.slot, stem: r.k, tint: "var(--stem)" }));
      if (grid.children.length) row.appendChild(grid);
      const lvl = el("div", "mxLevel");
      lvl.appendChild(r.vol ? makeHFader(r.vol, valFor(r.vol, STEM_ZERO_DB), false, 0, VOL_CURVE, { fill: true, zero: STEM_ZERO_DB }) : el("div", "mxHFader none"));
      row.appendChild(lvl);
      box.appendChild(row);
    }
    strip.appendChild(box); paintStemRows(i, strip);
  }
  function placeStemRows() {
    for (const box of mixerEl.querySelectorAll(".mxStems")) {
      const i = +box.dataset.i, rs = window.djStemRows ? window.djStemRows(i) : null, strip = box.parentElement;
      box.hidden = !rs; strip.classList.toggle("stems-open", !!rs);
      const dash = strip.querySelector(".mxEmpty"); if (dash) dash.style.height = rs && rs[0] ? rs[0].y + "px" : "";   // no parent: the dash centres in the deck band
      if (!rs) continue;
      // the deck's grid sets column width and count (grip A); the level takes the fader column's width (grip B narrows the level, never the knobs)
      const g = strip.querySelector(":scope > .mxKnobGrid"), gcols = g && g.children.length ? getComputedStyle(g).gridTemplateColumns.split(" ") : null;
      const cell = gcols ? Math.round(parseFloat(gcols[0])) || 50 : 50, met = strip.querySelector(":scope > .mxMeters");
      const levelW = Math.max(30, met ? met.clientWidth - 6 : 66);
      const cols = gcols ? gcols.length : Math.max(0, Math.min(6, Math.floor((strip.clientWidth - 18 - 8 - 6 - levelW + 3) / (cell + 3))));
      box.style.setProperty("--stem-cols", `repeat(${cols || 1}, ${cell}px)`); box.style.setProperty("--stem-level-w", levelW + "px");
      box.querySelectorAll(".mxKnobGrid").forEach((g) => [...g.children].forEach((kn, j) => { kn.hidden = j >= cols; }));
      box.classList.toggle("no-knobs", cols === 0);
      box.querySelectorAll(".mxStemRow").forEach((row, k) => { const S = rs[k]; if (!S) { row.hidden = true; return; }
        row.hidden = false; const top = S.y + "px", h = S.h + "px"; if (row.style.top !== top) row.style.top = top; if (row.style.height !== h) row.style.height = h;
        row.classList.toggle("tight", S.h < STEM_KNOB_ROW); });
    }
    repaint();
  }
  function paintStemRows(i, strip) {
    strip = strip || mixerEl.querySelector(`.mxStrip.stemdeck[data-i="${i}"]`); if (!strip) return;
    const mutes = window.djStemMutes ? window.djStemMutes(i) : null;
    strip.querySelectorAll(".mxStemRow").forEach((r) => { const k = +r.dataset.k;
      const none = !!(window.djStemEmpty && window.djStemEmpty(i, k)), nm = (window.djStemName ? window.djStemName(i, k) : null) || "Stem " + (k + 1);
      r.classList.toggle("muted", !none && !!(mutes && mutes[k])); r.classList.toggle("none", none);
      const hint = `${nm} - its track's level in Live (double-click for 0 dB) and its knobs`; if (r.dataset.hint !== hint) r.dataset.hint = hint;
      const col = window.djStemColor ? window.djStemColor(i, k) : null; if (col && r.dataset.col !== col) { r.dataset.col = col; r.style.setProperty("--stem", col); } });
  }
  function mRow(label, ctrl) { const row = el("div", "mxMRow"); const l = el("div", "mxMLabel"); l.textContent = label; row.append(l, ctrl); return row; }
  function renderMaster() {
    // The placement toggle calls renderMaster() directly: drop the old master controls + VU first (else a detached canvas leaks into the rAF loop).
    for (const k of [...controls.keys()]) if (k.startsWith("m.")) controls.delete(k);
    vus = vus.filter((vu) => vu.id !== "master");
    masterEl.classList.toggle("status", placement === "status");
    masterEl.innerHTML = "";
    const m = state && state.master; if (!m) return;
    const W = placement === "status" ? 90 : 150;
    if (placement === "status") {                          // compact: right-aligned (CSS justify-content:flex-end), REVERSED so the VU sits on the right
      if (m.hasXfade) masterEl.appendChild(mRow("XFADE", makeHFader("m.xf", valFor("m.xf", 0.5), true, W)));
      if (m.hasCue) masterEl.appendChild(mRow("CUE", makeHFader("m.cue", valFor("m.cue", 0.85), false, W, VOL_CURVE)));
      if (m.hasVol) masterEl.appendChild(mRow("VOLUME", makeHFader("m.vol", valFor("m.vol", 0.85), false, W, VOL_CURVE)));
      masterEl.appendChild(mRow("MASTER", makeVU("master", { stereo: true, horizontal: true, w: 120, h: 18 })));
      return;
    }
    if ((m.knobs || []).length) {                          // Wider: knob grid (left)
      const sec = el("div", "mxMSec"), kn = el("div", "mxMKnobs");
      for (const k of m.knobs) { const w = makeKnob({ ...k, key: `m.k${k.slot}`, scope: "master", slot: k.slot }); w.style.width = (KNOB_SIZE + 8) + "px"; kn.appendChild(w); }   // FIXED width so a long macro name can't push the knobs apart
      sec.appendChild(kn); masterEl.appendChild(sec);
    }
    const colA = el("div", "mxMCol"); colA.style.marginLeft = "auto";   // col A: CUE / XFADE — pushed to the RIGHT edge (the knob grid stays left)
    if (m.hasCue) colA.appendChild(mRow("CUE", makeHFader("m.cue", valFor("m.cue", 0.85), false, W, VOL_CURVE)));
    if (m.hasXfade) colA.appendChild(mRow("XFADE", makeHFader("m.xf", valFor("m.xf", 0.5), true, W)));
    masterEl.appendChild(colA);
    const colB = el("div", "mxMCol");                       // col B: MASTER (VU) / VOLUME
    colB.appendChild(mRow("MASTER", makeVU("master", { stereo: true, horizontal: true, w: W, h: 18 })));
    if (m.hasVol) colB.appendChild(mRow("VOLUME", makeHFader("m.vol", valFor("m.vol", 0.85), false, W, VOL_CURVE)));
    masterEl.appendChild(colB);
    degradeMaster();   // set the initial knob count to whatever fits beside the faders at the current window width
  }
  // Mixer min lane OUTER height per preset (knob + ~10px label per row; strip chrome 12 px). ALWAYS reserved, visible or not, so toggling the mixer
  // never moves the lanes. UNIFIED layout: L/M/S are the same column-major grid with 3/2/1 rows.
  const maxRowsFor = (p) => p === "xl" ? 4 : p === "l" ? 3 : p === "m" ? 2 : 1;
  const mixerDeckMinH = (p) => maxRowsFor(p) * (KNOB_SIZE + 10) + 12;   // S = one knob row; its horizontal fader+VU tuck beside it within that row.
  // knob layout: `rows` (3/2/1) x `cols` (grip A, capped to the macros available); the FIRST rows*cols macros.
  function knobLayout() { const rows = maxRowsFor(preset); const cap = knobCap() || (lCols * 3); const cols = Math.max(1, Math.min(lCols, Math.ceil(cap / rows))); return { rows, cols }; }
  function knobsShown() { const { rows, cols } = knobLayout(); return rows * cols; }
  // Build the grid from the FIRST rows*cols macros: L column-major (Hi/Mid/Low stacked), M/S row-major.
  function buildKnobGrid(getKnob) {
    const { rows, cols } = knobLayout();
    const grid = el("div", "mxKnobGrid");
    grid.style.gridTemplateRows = "repeat(" + rows + ", auto)";
    grid.style.gridTemplateColumns = "repeat(" + cols + ", " + (KNOB_SIZE + 6) + "px)";   // FIXED column width so decks' faders align
    grid.style.gridAutoFlow = (preset === "l" || preset === "xl") ? "column" : "row";
    let n = 0; const total = rows * cols;
    for (let i = 0; i < total; i++) { const node = getKnob(i); if (node) { grid.appendChild(node); n++; } }
    return n ? grid : null;
  }
  // Safety: hide the knob grid if a strip is shorter than the knobs need; labels never hide.
  function degrade() {
    const min = mixerDeckMinH(preset) - 8;   // lenient: only drop them when clearly too short
    for (const strip of mixerEl.children) {
      if (strip.classList.contains("empty")) continue;
      const h = strip.clientHeight || 999;
      strip.classList.toggle("no-knobs", preset !== "s" && h < min);
    }
  }
  // Master bar narrowing: faders + VU always stay; only WHOLE macro knobs that fit are shown.
  function degradeMaster() {
    if (placement !== "wide") return;
    const sec = masterEl.querySelector(".mxMSec"); if (!sec) return;            // no master macros at all
    const wrap = sec.querySelector(".mxMKnobs"); if (!wrap) return;
    if (masterEl.clientWidth < 10) return;                                      // hidden / not laid out -> the ResizeObserver re-runs once it has a width
    sec.style.display = "";                                                     // un-hide so the fader columns measure at full size
    const knobs = [...wrap.children];
    const cols = [...masterEl.querySelectorAll(".mxMCol")];                     // colA (faders) + colB (VU/volume) - the must-keep block
    const gap = parseFloat(getComputedStyle(masterEl).columnGap) || 18;
    const fadersW = cols.reduce((s, c) => s + c.offsetWidth, 0) + gap * Math.max(0, cols.length - 1);
    const budget = masterEl.clientWidth - 32 - fadersW - gap - 4;              // bar inner width (minus 16+16 padding) - faders - the section<->faders gap - 4px safety
    const knobW = KNOB_SIZE + 8, knobGap = 12;                                 // matches the per-knob width set in renderMaster + .mxMKnobs gap
    let fit = Math.max(0, Math.min(knobs.length, Math.floor((budget + knobGap) / (knobW + knobGap))));
    knobs.forEach((k, i) => { k.style.display = i < fit ? "" : "none"; });
    sec.style.display = fit > 0 ? "" : "none";
  }
  function repaint() { for (const c of controls.values()) if (c.paint) c.paint(); }
  // rAF-deferred + coalesced (toggling .no-knobs resizes #mixer and would re-enter the observer in-frame).
  let roPending = false;
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => { if (roPending) return; roPending = true; requestAnimationFrame(() => { roPending = false; if (visible) { degrade(); degradeMaster(); repaint(); positionGrips(); } }); });
    ro.observe(mixerEl); ro.observe(masterEl);
  }

  // ---------- resize grips: A = knobs<->fader boundary (knob count); B = outer edge (VU mono<->stereo) ----------
  let gripA = null, gripB = null, drag = null;   // drag = { g:"a"|"b", x, start }, tracked on WINDOW so a mid-drag re-render can't drop it
  function setupGrips() {
    if (gripA) return;
    gripA = el("div", "mxGrip mxGripKnobs"); gripA.dataset.hint = "Drag - add or remove deck knobs";
    gripB = el("div", "mxGrip mxGripEdge");  gripB.dataset.hint = "Drag - S: lengthen the fader/VU; M/L/XL: switch the VU mono/stereo";
    gripA.addEventListener("mousedown", (e) => { if (e.button) return; drag = { g: "a", x: e.clientX, start: lCols }; gripA.classList.add("dragging"); document.body.style.cursor = "ew-resize"; e.preventDefault(); });
    gripB.addEventListener("mousedown", (e) => { if (e.button) return; drag = { g: "b", x: e.clientX, start: preset === "s" ? sMeterW : stereoVU }; gripB.classList.add("dragging"); document.body.style.cursor = "ew-resize"; e.preventDefault(); });
    window.addEventListener("mousemove", (e) => {
      if (!drag) return;
      if (drag.g === "a") {
        const maxC = Math.max(1, Math.ceil(knobCap() / maxRowsFor(preset)));   // grip A sets the COLUMN count; cap so the first rows*cols macros never leave an empty column
        const nv = Math.max(1, Math.min(maxC, drag.start + Math.round((e.clientX - drag.x) / (KNOB_SIZE + 6))));
        if (nv !== lCols) { lCols = nv; render(); }
      } else if (preset === "s") {                                // S: grip B lengthens the horizontal fader/VU (continuous), no mono/stereo (S VU is always stereo)
        const nv = Math.max(96, Math.min(260, Math.round(drag.start + (e.clientX - drag.x))));
        if (nv !== sMeterW) { sMeterW = nv; mixerEl.style.setProperty("--mx-s-meter-w", sMeterW + "px"); }   // CSS var = cheap live resize (no re-render); the VU canvas + grips re-sync via the observers
      } else {
        const want = drag.start ? (e.clientX - drag.x) > -18 : (e.clientX - drag.x) > 18;   // drag right -> stereo, left -> mono
        if (want !== stereoVU) { stereoVU = want; render(); }
      }
    });
    window.addEventListener("mouseup", () => {
      if (!drag) return;
      const g = drag.g; drag = null;
      gripA.classList.remove("dragging"); gripB.classList.remove("dragging"); document.body.style.cursor = "";
      try { if (g === "a") { uiPrefs.set("mxKnobColsL", lCols); } else if (preset === "s") { uiPrefs.set("mxSMeterW", sMeterW); } else { uiPrefs.set("mxStereoVU", stereoVU ? "1" : "0"); } } catch {}
    });
  }
  function positionGrips() {                                  // grip A rides the knobs<->fader separator; grip B is pinned right (CSS)
    if (!gripA || !gripB || !visible) return;
    const met = mixerEl.querySelector(".mxStrip:not(.empty):not(.no-knobs) .mxMeters");
    if (met) { const mr = mixerEl.getBoundingClientRect(); gripA.style.display = ""; gripA.style.left = Math.round(met.getBoundingClientRect().left - mr.left) + "px"; }   // grip A rides the knobs<->fader boundary in ALL presets (S has knobs now too)
    else gripA.style.display = "none";                         // only a knob-less strip (no macros) drops the knob grip
  }

  // ---------- right-click remap / colour / polarity (knobs) + curve (faders) ----------
  let menuEl = null, menuDetach = null;
  function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; if (menuDetach) { menuDetach(); menuDetach = null; } } }
  // Shared popover scaffold (.mxMenu): items, heads, seps, and sub() = a FLYOUT inside the menu element (so the outside-press dismiss
  // counts it); one at a time, with a grace on leaving so a diagonal move keeps it.
  const CHEV = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
  function menuScaffold() {
    const m = el("div", "mxMenu");
    let openSub = null, subTimer = null;
    const closeSub = () => { clearTimeout(subTimer); subTimer = null; if (openSub) { openSub.el.remove(); openSub.parent.classList.remove("open"); openSub = null; } };
    const later = (fn, ms) => { clearTimeout(subTimer); subTimer = setTimeout(fn, ms); };
    const helpers = (host) => ({
      head: (t) => { const h = el("div", "mxMenuHead"); h.textContent = t; host.appendChild(h); return h; },
      item: (label, cur, fn, hint) => { const it = el("div", "mxMenuItem" + (cur ? " cur" : "")); it.textContent = label; if (hint) it.dataset.hint = hint;
        it.onclick = () => { fn(); closeMenu(); };
        if (host === m) it.addEventListener("pointerenter", () => later(closeSub, 220));   // hovering a plain top-level item retires the flyout
        host.appendChild(it); return it; },
      sep: () => host.appendChild(el("div", "mxMenuSep")),
      note: (t) => { const n = el("div", "mxMenuItem disabled"); n.textContent = t; host.appendChild(n); return n; },
    });
    const top = helpers(m);
    const sub = (label, build, cur, hint, note) => {
      const it = el("div", "mxMenuItem sub" + (cur ? " cur" : ""));
      const lab = el("span"); lab.textContent = label; const chev = el("span", "mxMenuChev"); chev.innerHTML = CHEV;
      const nt = el("span", "mxMenuNote"); nt.textContent = note || "";   // right-aligned dim note ("source"), same idiom as the deck menu's "deck 3"
      it.append(lab, nt, chev);
      if (hint) it.dataset.hint = hint;
      const open = () => {
        clearTimeout(subTimer); subTimer = null;
        if (openSub && openSub.parent === it) return;
        closeSub();
        const sm = el("div", "mxMenu mxSub");
        build(helpers(sm));
        m.appendChild(sm);
        const r = it.getBoundingClientRect(), sw = sm.offsetWidth, sh = sm.offsetHeight;
        let left = r.right + 2; if (left + sw > window.innerWidth - 6) left = Math.max(6, r.left - sw - 2);
        let topY = r.top - 8; if (topY + sh > window.innerHeight - 6) topY = Math.max(6, window.innerHeight - sh - 6);
        sm.style.left = left + "px"; sm.style.top = topY + "px";
        it.classList.add("open"); openSub = { el: sm, parent: it };
        sm.addEventListener("pointerenter", () => { clearTimeout(subTimer); subTimer = null; });
        sm.addEventListener("pointerleave", () => later(closeSub, 260));
      };
      it.addEventListener("pointerenter", () => later(open, 110));
      it.addEventListener("pointerleave", () => later(closeSub, 260));
      it.addEventListener("click", open);
      m.appendChild(it); return it;
    };
    return { m, ...top, sub };
  }
  function placeMenu(m, x, y) {
    document.body.appendChild(m);
    const mw = m.offsetWidth, mh = m.offsetHeight;
    m.style.left = Math.max(6, Math.min(x, window.innerWidth - mw - 6)) + "px";
    m.style.top = ((y + mh + 6 > window.innerHeight) ? Math.max(6, y - mh - 6) : y + 6) + "px";
    menuEl = m;
    menuDetach = window.djPopoverDismiss(menuEl, closeMenu);   // outside-press + Escape + blur/resize dismiss (shared helper)
  }
  // Fader right-click: curve + max level, one global setting (mixer.json, MIDI rides it). The crossfader is NOT curved (Live's crossfader curve applies).
  function openFaderMenu(x, y) {
    closeMenu();
    const { m, head, item, sep } = menuScaffold();
    const setF = (patch) => send({ t: "mixer.fader", ...patch });
    head("Fader curve (all volume faders)");
    item("Ableton (matches Live)", faderCfg.curve === "live", () => setF({ curve: "live" }));
    item("Smooth (gradual at the top)", faderCfg.curve === "smooth", () => setF({ curve: "smooth" }));
    item("Linear", faderCfg.curve === "linear", () => setF({ curve: "linear" }));
    item("Fast (up quickly)", faderCfg.curve === "fast", () => setF({ curve: "fast" }));
    sep();
    head("Maximum level");
    item("+6 dB (Live's full range)", faderCfg.max !== 0, () => setF({ max: 6 }));
    item("0 dB (unity at the top)", faderCfg.max === 0, () => setF({ max: 0 }));
    placeMenu(m, x, y);
  }
  function openMenu(spec, x, y) {
    closeMenu();
    const { m, head, item, sep, sub, note } = menuScaffold();
    const at = { scope: spec.scope, idx: spec.idx, slot: spec.slot, ...(spec.stem != null ? { stem: spec.stem } : {}) };   // a stem knob: its row's overrides (server-mixer bucketFor)
    const map = (target) => send({ t: "mixer.map", ...at, target });
    const color = (hex) => { send({ t: "mixer.color", ...at, color: hex }); closeMenu(); };
    const realMacro = (mc) => !/^Macro\s+\d+$/.test(mc.name || "");   // Live names UNUSED rack macros "Macro 9".."Macro 16" — only offer the ones actually in use
    // ---- Colour first ----
    head("Colour");
    const sw = el("div", "mxMenuSw");
    SWATCHES.forEach((hex) => { const b = el("button", (spec.color || "").toLowerCase() === hex ? "cur" : ""); b.style.background = hex; b.title = hex; b.onclick = () => color(hex); sw.appendChild(b); });
    m.appendChild(sw);
    item("Neutral grey", !spec.color, () => color(""));   // clears the override -> the knob returns to the neutral grey default (NOT the accent)
    sep();
    // ---- Map to: Auto, one row per device (flyout = its controls, headed by "All knobs from this device"), Sends, Unmapped ----
    head("Map to");
    const from = spec.from || {};
    const isMaster = spec.scope !== "deck";
    const dk = isMaster ? null : (state.decks[spec.idx] || {}), srow = spec.stem != null ? (dk.stemRows || []).find((r) => r.k === spec.stem) : null;
    const tg = (isMaster ? (state.master || {}) : (srow || dk)).targets || {};
    const src = tg.src || null;
    const setSrc = (r, dev) => send({ t: "mixer.src", scope: spec.scope, idx: spec.idx, ...(spec.stem != null ? { stem: spec.stem } : {}), src: dev ? (isMaster ? { r, d: dev.d, name: dev.name } : { d: dev.d, name: dev.name }) : null });
    const isSrc = (r, dev) => !!(src && src.d === dev.d && src.name === dev.name && (!isMaster || (src.r == null ? -1 : src.r) === r));
    const onDev = (r, dev) => from.kind === "param" && from.d === dev.d && from.dname === dev.name && (!isMaster || (from.r == null ? -1 : from.r) === r);
    const ctlName = (dev, q) => q.name || ((dev.rack ? "Macro " : "Control ") + (q.i + 1));
    const autoLabel = "Auto / default" + (src ? " (" + src.name + ")" : "");
    item(autoLabel, !!spec.auto && spec.mapped, () => map(null), "This slot follows the strip's source device (its control at this slot's position). Pick a device below and choose \"All knobs from this device\" to change the source for every slot.");
    // one row per device: label "<return>: <device>" on the master bar, "<device>" on a deck
    const deviceRow = (r, dev, prefix) => {
      const controls = dev.rack ? dev.params.filter(realMacro) : dev.params;   // a rack's unused macros ("Macro 9") stay out of the list
      const cur = onDev(r, dev);
      sub((prefix ? prefix + ": " : "") + dev.name, (sm) => {
        sm.head(dev.name + (dev.rack ? " - rack macros" : " - controls"));
        sm.item("All knobs from this device", isSrc(r, dev), () => setSrc(r, dev), "Every knob of this strip without its own mapping follows this device's controls in order" + (isMaster ? "" : " (the strip's source; racks give their macros, other devices their own knobs)"));
        sm.sep();
        if (!controls.length) sm.note("No controls exposed");
        controls.forEach((q) => sm.item(ctlName(dev, q), cur && from.i === q.i, () => map(isMaster ? { kind: "mparam", r, d: dev.d, dname: dev.name, i: q.i, name: q.name } : { kind: "param", d: dev.d, dname: dev.name, i: q.i, name: q.name })));
      }, cur, dev.rack ? "Rack - its macros are the controls; hover for the list" : "Device - its own knobs are the controls; hover for the list", isSrc(r, dev) ? "source" : "");
    };
    if (!isMaster) {
      const devs = tg.devices || [];
      if (!devs.length) note("No devices on this channel");
      devs.forEach((dev) => deviceRow(-1, dev, ""));
      const sends = tg.sends || [];
      if (sends.length) sub("Sends", (sm) => { sm.head("Sends"); sends.forEach((sd) => sm.item(sd.name || ("Send " + (sd.i + 1)), from.kind === "send" && from.i === sd.i, () => map({ kind: "send", i: sd.i, name: sd.name }))); }, from.kind === "send", "The channel's sends to the return tracks");
      // (Volume is still a valid server-side target, just not offered here — the menu stays "devices, sends, unmapped".)
    } else {
      const mdevs = (tg.master || {}).devices || [], rets = tg.returns || [];
      if (!mdevs.length && !rets.some((rt) => (rt.devices || []).length)) note("No devices on the master or the returns");
      mdevs.forEach((dev) => deviceRow(-1, dev, "Master"));
      rets.forEach((rt) => (rt.devices || []).forEach((dev) => deviceRow(rt.r, dev, rt.name || ("Return " + (rt.r + 1)))));
    }
    item("Unmapped", !spec.mapped, () => map({ kind: "none" }));
    if (src && tg.srcUser) item("Source back to default (first rack)", false, () => setSrc(-1, null), "Forget the chosen source device: the strip's auto knobs follow the first rack again");
    sep();
    // ---- Polarity ----
    head("Polarity");
    item("Bipolar (centre notch)", spec.bi, () => send({ t: "mixer.polarity", ...at, polarity: "bi" }));
    item("Unipolar", !spec.bi, () => send({ t: "mixer.polarity", ...at, polarity: "uni" }));
    if (spec.mapped) {
      // ---- Behaviour: invert (on screen and MIDI) and a custom double-click default ----
      sep();
      head("Behaviour");
      item("Invert control", spec.inv, () => send({ t: "mixer.invert", ...at, invert: !spec.inv }));
      item("Set current position as default", false, () => send({ t: "mixer.setdef", ...at, value: valFor(spec.key, spec.value != null ? spec.value : 0.5) }));
      if (spec.customDef) item("Reset default position", false, () => send({ t: "mixer.setdef", ...at, value: null }));
    }
    placeMenu(m, x, y);
  }

  // ---------- SNAPSHOTS: pad row + MORPH under each deck's pads (XL), in app.js's .dp-snap container. Engine: server-mixer.js ----------
  // Empty click = capture the deck's knobs; filled = press/release (hold-aware); shift-click = delete; right-click = options.
  const SNAP_N = 8, SNAP_BLUE = "#5b6ab6";                   // the "Neutral blue" GLOW (a snapshot's default colour)
  const SNAP_DARK = 0.6, SNAP_SAT = 0.72;                   // resting pad = the glow at 60% lightness, 72% saturation
  // Darken in HSL (RGB toward black muddies; full saturation is neon).
  const snapShade = (hex, lf, sf) => {
    let [r, g, b] = hexToRgb(hex).map((x) => x / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b); let h = 0, s = 0, l = (max + min) / 2;
    if (max !== min) { const d = max - min; s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      h = (max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4) / 6; }
    l *= lf; s *= (sf == null ? 1 : sf);
    const hue = (p, q, t) => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
    let R = l, G = l, B = l;
    if (s) { const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q; R = hue(p, q, h + 1 / 3); G = hue(p, q, h); B = hue(p, q, h - 1 / 3); }
    return "#" + [R, G, B].map((x) => Math.round(Math.max(0, Math.min(255, x * 255))).toString(16).padStart(2, "0")).join("");
  };
  const snapCtls = new Map();                                 // `d{i}.morph` -> { set } (separate from `controls`, which render() clears)
  const snapTrans = new Map();                                // "i.slot" -> latest mixer.snapstate for that pad
  const snapPads = new Map();                                 // "i.slot" -> the pad button element
  function snapMeta(i) { return (state && state.snaps && state.snaps[i]) || { slots: {}, morph: null }; }
  // A mixer.state mid-press would rebuild the pad under the pointer (lost pointerup, stuck hold): defer until the press ends;
  // lostpointercapture still delivers the release, and a failsafe restores liveness.
  let snapPressed = false, snapRenderQueued = false, snapGuardT = null;
  function snapGuard(on) {
    clearTimeout(snapGuardT); snapGuardT = null;
    if (on) { snapPressed = true; snapGuardT = setTimeout(() => snapGuard(false), 15000); }
    else { snapPressed = false; if (snapRenderQueued) { snapRenderQueued = false; renderSnapRows(); } }
  }
  function renderSnapRows() {
    if (snapPressed) { snapRenderQueued = true; return; }
    snapPads.clear(); snapCtls.clear();
    // prune transients for slots whose snapshot is gone
    for (const id of [...snapTrans.keys()]) { const dot = id.indexOf("."); if (!snapMeta(+id.slice(0, dot)).slots[id.slice(dot + 1)]) snapTrans.delete(id); }
    const hosts = document.querySelectorAll("#rail .deckPanel .dp-snap");
    hosts.forEach((host, i) => {
      host.innerHTML = "";
      const sn = snapMeta(i);
      const grid = el("div", "dp-snap-grid");
      for (let s = 0; s < SNAP_N; s++) grid.appendChild(makeSnapPad(i, s, sn.slots[s]));
      host.append(grid, makeMorphKnob(i, sn.morph));
    });
    for (const id of snapTrans.keys()) applySnapTrans(id);   // re-apply armed/held/gliding looks onto the fresh pads
  }
  function makeSnapPad(i, s, meta) {
    const btn = el("button", "snapPad");
    btn.setAttribute("data-midi", `deck${i + 1}.snap${s + 1}`);
    snapPads.set(i + "." + s, btn);
    if (!meta) {
      btn.classList.add("empty"); btn.textContent = "S" + (s + 1);
      btn.dataset.hint = `Snapshot ${s + 1} - click to capture the position of every knob on this deck`;
      btn.addEventListener("pointerdown", (e) => { if (e.button !== 0) return; e.preventDefault(); send({ t: "mixer.snap.capture", idx: i, slot: s }); });
      btn.addEventListener("contextmenu", (e) => e.preventDefault());
      return btn;
    }
    btn.textContent = meta.name || "S" + (s + 1);
    btn.style.color = "#ffffff";                             // snapshots ALWAYS read white (cues always read black) - a deliberate, uniform split
    const glow = meta.color || SNAP_BLUE;                    // the chosen colour = the bright glide-fill glow; the pad RESTS at a darker shade of it
    btn.style.setProperty("--snapGlow", glow);
    btn.style.setProperty("--snapBase", snapShade(glow, SNAP_DARK));
    btn.style.backgroundColor = snapShade(glow, SNAP_DARK);  // NOT the `background` shorthand: the gliding gradient (CSS) must be able to layer over this
    btn.classList.add("tinted");
    if (meta.hold) btn.classList.add("holdmode");            // small corner mark via CSS
    if (snapMeta(i).morph === s) btn.classList.add("morphed");   // this snapshot is the MORPH knob's target (the shift-split dial shows its pointer)
    const bits = [meta.hold ? "hold" : "trigger", meta.quant ? "quantized" : "", meta.glide ? "glide " + meta.glide + (meta.glide === 1 ? " beat" : " beats") : ""].filter(Boolean).join(", ");
    btn.dataset.hint = `Snapshot ${s + 1}${meta.name ? " " + meta.name : ""} (${bits}) - press to fire; shift-click left half to map to MORPH, right half to delete; right-click for options`;
    let down = false;
    btn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return; e.preventDefault();
      // Shift splits the pad like a cue pad: LEFT = map to MORPH (again = unmap), RIGHT = delete.
      if (e.shiftKey) {
        if (e.offsetX < btn.clientWidth / 2) send({ t: "mixer.snap.morphmap", idx: i, slot: snapMeta(i).morph === s ? null : s });
        else send({ t: "mixer.snap.delete", idx: i, slot: s });
        return;
      }
      try { btn.setPointerCapture(e.pointerId); } catch {}   // release must land on THIS pad even if the pointer slides off (no stuck holds)
      down = true; snapGuard(true);
      send({ t: "mixer.snap.press", idx: i, slot: s });
    });
    const up = () => { if (!down) return; down = false; send({ t: "mixer.snap.release", idx: i, slot: s }); snapGuard(false); };
    btn.addEventListener("pointerup", up); btn.addEventListener("pointercancel", up); btn.addEventListener("lostpointercapture", up);
    btn.addEventListener("contextmenu", (e) => { e.preventDefault(); openSnapMenu(i, s, meta, e.clientX, e.clientY); });
    return btn;
  }
  function applySnapTrans(id) {
    const pad = snapPads.get(id), st = snapTrans.get(id) || {};
    if (!pad) return;
    pad.classList.toggle("armed", !!st.armed);
    pad.classList.toggle("held", !!st.held);
    if (st.glide > 0) padGlide(pad, Math.round(st.glide), st.glideDir || "in");
    else if (st.filled) padFill(pad);                        // held after a glide-in: sit at full glow so a release can reverse from full
    else if (!pad._draining && !pad._morph) padUnfill(pad);  // a drain clears itself; a live MORPH fill owns the pad
  }
  // The fill = a solid --snapGlow block grown by background-SIZE over --snapBase; width TRANSITIONS for glides, instant for MORPH.
  // A few px overshoot at full (no sub-pixel sliver). G_FULL / G_EMPTY.
  const G_FULL = "calc(100% + 3px) 100%", G_EMPTY = "0% 100%";
  function padGlide(pad, ms, dir) {
    pad.classList.add("gliding");
    clearTimeout(pad._glideT); pad._morph = 0;
    if (dir === "out") {                                     // reverse: ease the width from the current fill down to none
      pad._draining = true;
      pad.style.transition = "background-size " + ms + "ms linear";
      void pad.offsetWidth;                                  // commit the current width as the transition's start
      pad.style.backgroundSize = G_EMPTY;
      pad._glideT = setTimeout(() => { if (pad._draining) padUnfill(pad); }, ms + 40);   // drop the gradient a hair AFTER the drain finishes (fully out = nothing to snap away)
    } else {                                                 // fill IN: snap to empty, then ease to full
      pad._draining = false;
      pad.style.transition = "none";
      pad.style.backgroundSize = G_EMPTY;
      void pad.offsetWidth;
      pad.style.transition = "background-size " + ms + "ms linear";
      pad.style.backgroundSize = G_FULL;
    }
  }
  function padFill(pad) { clearTimeout(pad._glideT); pad._draining = false; pad._morph = 0; pad.classList.add("gliding"); pad.style.transition = "none"; pad.style.backgroundSize = G_FULL; }   // static full glow
  function padUnfill(pad) { clearTimeout(pad._glideT); pad._draining = false; pad._morph = 0; pad.classList.remove("gliding"); pad.style.transition = ""; pad.style.backgroundSize = ""; }        // back to the resting dark base
  // MORPH fill tracks the knob 1:1, instantly.
  function padMorphFill(pad, frac) {
    frac = Math.max(0, Math.min(1, frac));
    if (frac <= 0.002) { padUnfill(pad); return; }
    clearTimeout(pad._glideT); pad._draining = false; pad._morph = frac;
    pad.classList.add("gliding"); pad.style.transition = "none";
    pad.style.backgroundSize = "calc(" + (frac * 100).toFixed(2) + "% + " + (frac * 3).toFixed(1) + "px) 100%";
  }
  function makeMorphKnob(i, slot) {
    const sn = snapMeta(i), meta = slot != null ? sn.slots[slot] : null;
    const wrap = el("div", "dp-snap-morph" + (meta ? "" : " unassigned"));
    wrap.setAttribute("data-midi", `deck${i + 1}.morph`);
    const D = 34, cx = D / 2, cy = D / 2, sw = 3.6, r = D / 2 - sw - 1;   // compact knob (smaller than the 44px strip knobs) for its 46px column
    const color = (meta && meta.color) || SNAP_BLUE;
    const svg = document.createElementNS(NS, "svg"); svg.setAttribute("width", D); svg.setAttribute("height", D); svg.setAttribute("viewBox", `0 0 ${D} ${D}`);
    const mk = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
    const track = mk("path", { d: arcPath(cx, cy, r, A_MIN, A_MAX), fill: "none", stroke: KNOB_TRACK, "stroke-width": sw, "stroke-linecap": "round" });
    const arc = mk("path", { fill: "none", stroke: color, "stroke-width": sw, "stroke-linecap": "round" });
    const ind = mk("line", { stroke: KNOB_POINTER, "stroke-width": 2, "stroke-linecap": "round" });
    svg.append(track, arc, ind); wrap.appendChild(svg);
    const lab = el("div", "morphLab"); lab.textContent = "MORPH"; wrap.appendChild(lab);
    let v = valFor(`d${i}.morph`, 0);
    function update() {
      const va = vAngle(v);
      arc.setAttribute("d", arcPath(cx, cy, r, A_MIN, va));
      const tip = polar(cx, cy, r - 3, va), base = polar(cx, cy, r * 0.42, va);
      ind.setAttribute("x1", base.x); ind.setAttribute("y1", base.y); ind.setAttribute("x2", tip.x); ind.setAttribute("y2", tip.y);
      if (slot != null) { const p = snapPads.get(i + "." + slot); if (p) padMorphFill(p, v); }   // the morph knob fills its mapped pad 1:1 (looks great: turning the knob lights the pad)
    }
    update();
    let drag = null;
    if (meta) {
      wrap.dataset.hint = `MORPH - blend toward snapshot ${slot + 1}${meta.name ? " " + meta.name : ""}; back to 0 restores where you were; double-click resets; right-click reassigns`;
      wrap.addEventListener("pointerdown", (e) => { if (e.button !== 0) return; e.preventDefault(); drag = { y: e.clientY, v }; snapGuard(true); try { wrap.setPointerCapture(e.pointerId); } catch {} });
      wrap.addEventListener("pointermove", (e) => { if (!drag) return; if (!(e.buttons & 1)) return end(); const sens = e.shiftKey ? 0.0012 : 0.006; v = clamp01(drag.v + (drag.y - e.clientY) * sens); update(); valStore.set(`d${i}.morph`, v); send({ t: "mixer.snap.morph", idx: i, value: v }); });
      const end = () => { if (!drag) return; drag = null; snapGuard(false); }; wrap.addEventListener("pointerup", end); wrap.addEventListener("pointercancel", end); wrap.addEventListener("lostpointercapture", end);
      wrap.addEventListener("dblclick", () => { v = 0; update(); valStore.set(`d${i}.morph`, 0); send({ t: "mixer.snap.morph", idx: i, value: 0 }); });
    } else {
      wrap.dataset.hint = "MORPH - click to pick the snapshot it blends toward";
      wrap.addEventListener("pointerdown", (e) => { if (e.button !== 0) return; e.preventDefault(); openMorphMenu(i, slot, e.clientX, e.clientY); });
    }
    wrap.addEventListener("contextmenu", (e) => { e.preventDefault(); openMorphMenu(i, slot, e.clientX, e.clientY); });
    snapCtls.set(`d${i}.morph`, { set: (nv) => { if (drag) return; v = clamp01(nv); update(); } });
    return wrap;
  }
  function openSnapMenu(i, s, meta, x, y) {
    closeMenu();
    const { m, head, item, sep } = menuScaffold();
    const patch = (p) => send({ t: "mixer.snap.set", idx: i, slot: s, ...p });
    // name + colour together at the top (no headings), matching the hot-cue menu so the two popovers read as one family
    const inp = el("input", "mxMenuInput"); inp.type = "text"; inp.value = meta.name || ""; inp.placeholder = "Snapshot " + (s + 1); inp.maxLength = 24;
    inp.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") { patch({ name: inp.value.trim() }); closeMenu(); } });
    inp.addEventListener("change", () => patch({ name: inp.value.trim() }));
    inp.addEventListener("pointerdown", (e) => e.stopPropagation());
    m.appendChild(inp);
    const sw = el("div", "mxMenuSw");
    SWATCHES.forEach((hex) => { const b = el("button", (meta.color || "").toLowerCase() === hex ? "cur" : ""); b.style.background = hex; b.onclick = () => { patch({ color: hex }); closeMenu(); }; sw.appendChild(b); });
    m.appendChild(sw);
    item("Neutral blue", !meta.color, () => patch({ color: "" }));
    sep();
    head("Trigger");
    item("Instant press", !meta.hold, () => patch({ hold: false }));
    item("Hold (instant restore)", meta.hold && !meta.holdGlide, () => patch({ hold: true, holdGlide: false }));
    item("Hold (glide restore)", meta.hold && !!meta.holdGlide, () => patch({ hold: true, holdGlide: true }));
    item("Quantized launch", meta.quant, () => patch({ quant: !meta.quant }));
    sep();
    head("Glide");
    for (const g of [0, 1, 2, 4, 8, 16, 32]) item(g ? g + (g === 1 ? " beat" : " beats") : "Off", (meta.glide || 0) === g, () => patch({ glide: g }));
    sep();
    item("Update to current knobs", false, () => send({ t: "mixer.snap.update", idx: i, slot: s }));
    item("Duplicate", false, () => send({ t: "mixer.snap.dup", idx: i, slot: s }));
    item("Copy to all decks", false, () => send({ t: "mixer.snap.copyall", idx: i, slot: s }));
    item("Assign to MORPH knob", snapMeta(i).morph === s, () => send({ t: "mixer.snap.morphmap", idx: i, slot: s }));
    sep();
    item("Delete", false, () => send({ t: "mixer.snap.delete", idx: i, slot: s })).classList.add("danger");
    placeMenu(m, x, y);
  }
  function openMorphMenu(i, cur, x, y) {
    closeMenu();
    const { m, head, item } = menuScaffold();
    head("MORPH blends toward");
    const sn = snapMeta(i); let any = false;
    for (let s = 0; s < SNAP_N; s++) { const meta = sn.slots[s]; if (!meta) continue; any = true;
      item("Snapshot " + (s + 1) + (meta.name ? " - " + meta.name : ""), cur === s, () => send({ t: "mixer.snap.morphmap", idx: i, slot: s })); }
    if (!any) { const it = el("div", "mxMenuItem dim"); it.textContent = "No snapshots yet - click an empty pad to save one"; m.appendChild(it); }
    item("Unassigned", cur == null, () => send({ t: "mixer.snap.morphmap", idx: i, slot: null }));
    placeMenu(m, x, y);
  }
  window.djSnapRow = renderSnapRows;                          // app.js calls this after (re)building the deck panels

  // ---------- settings (injected into the existing Settings panel) ----------
  let setMaster = null;
  function injectSettings() {
    const panel = $("settingsPanel"); if (!panel) return;
    // A collapsible .set-sec (divider + gold head + .set-body), matching the static sections in index.html.
    const wrap = el("div", "set-sec"); wrap.id = "mxSettings"; wrap.dataset.sec = "mixer";
    wrap.innerHTML =
      '<div class="set-divider"></div><div class="set-head">Mixer</div><div class="set-body">' +
      stepperRow("Deck knobs", "mxDeckKnobs", "Knobs per deck strip, at most. The deck size and the grip decide how many show.") +
      stepperRow("Master knobs", "mxMasterKnobs", "Assignable knobs on the master bar.") +
      '<div class="set-item"><div class="set-text"><div class="set-title">Show master knobs</div>' +
      '<div class="set-desc">The master bar shows its knobs. Off keeps it slim: faders, cue and meter.</div></div>' +
      '<label class="switch"><input type="checkbox" id="mxMasterKnobsOn"><span class="track"></span></label></div>' +
      '<div class="set-item"><div class="set-text"><div class="set-title">Master bar below library</div>' +
      '<div class="set-desc">Off places it between the decks and the library.</div></div>' +
      '<label class="switch"><input type="checkbox" id="mxMasterUnderLib"><span class="track"></span></label></div>' +
      '<div class="set-item"><div class="set-text"><div class="set-title">Snapshots include master knobs</div>' +
      '<div class="set-desc">A snapshot also saves and recalls the master knobs. Volume, cue and crossfader are never touched.</div></div>' +
      '<label class="switch"><input type="checkbox" id="mxSnapMaster"><span class="track"></span></label></div>' +
      '<div class="set-item"><div class="set-text"><div class="set-title">Master clip warning</div>' +
      '<div class="set-desc">The whole master meter turns red while the level is past 0 dB.</div></div>' +
      '<label class="switch"><input type="checkbox" id="mxMasterClipRed"><span class="track"></span></label></div>' +
      '</div>';
    // Mixer Settings block just above Style (Global, Mixer, Style).
    const anchor = $("secStyle") || $("secUpdates") || [...panel.querySelectorAll(".set-divider")].slice(-2)[0];
    if (anchor) panel.insertBefore(wrap, anchor); else panel.appendChild(wrap);
    if (window.djSetupSections) window.djSetupSections();   // wire the freshly injected Mixer head for collapse
    bindStepper("mxDeckKnobs", (n) => { deckKnobs = Math.max(1, Math.min(16, n)); try { uiPrefs.set("mxDeckKnobs", deckKnobs); } catch {} send({ t: "mixer.cfg", deckKnobs: deckCount() }); render(); if (window.djRelayout) window.djRelayout(); }, deckKnobs, 16, 1);   // the MAX macros exposed (and, in L, how many columns the resize grip can reveal)
    setMaster = bindStepper("mxMasterKnobs", (n) => send({ t: "mixer.cfg", masterKnobs: n }), null, 16, 0);
    // "Show master knobs": the grip's setting, reachable when the deck-size grip owns that line
    const wm = $("mxMasterKnobsOn");
    wm.checked = placement === "wide";
    wm.addEventListener("change", () => setPlacement(wm.checked ? "wide" : "status"));
    // "Show master bar" (Settings > General) is wired here; hiding it re-seats the bottom panels and re-fits like the mixer toggle.
    const sm0 = $("optShowMaster");
    if (sm0) { sm0.checked = masterOn; sm0.addEventListener("change", () => { masterOn = sm0.checked; try { uiPrefs.set("mxMasterOn", masterOn ? "1" : "0"); } catch {} applyMaster(); }); }
    const ul = $("mxMasterUnderLib"); let underLib = true; try { underLib = uiPrefs.get("mxMasterUnderLib") !== "0"; } catch {}
    ul.checked = underLib;
    // the placement flips which boundary the master handle sits on, so the grip policy has to be re-evaluated (djOrderBottom)
    ul.addEventListener("change", () => { try { uiPrefs.set("mxMasterUnderLib", ul.checked ? "1" : "0"); } catch {} if (window.djOrderBottom) window.djOrderBottom(); if (window.djFit) window.djFit(); });
    // snapshots-include-master: SERVER cfg (mixer.json) - the snapshot engine runs server-side, so MIDI-fired pads obey it too
    const sm = $("mxSnapMaster");
    sm.checked = true;   // default ON; syncSettings() overwrites from the server cfg on the next mixer.state
    sm.addEventListener("change", () => send({ t: "mixer.cfg", snapMaster: sm.checked }));
    // master clip warning: pure client rendering -> a uiPrefs setting, like the VU colour scheme
    const mc = $("mxMasterClipRed");
    mc.checked = masterClipRed;
    mc.addEventListener("change", () => { masterClipRed = mc.checked; try { uiPrefs.set("mxMasterClipRed", masterClipRed ? "1" : "0"); } catch {} redrawVUs(); });
  }
  function stepperRow(title, id, desc) {
    return `<div class="set-item"><div class="set-text"><div class="set-title">${title}</div><div class="set-desc">${desc}</div></div>` +
      `<div class="num-stepper"><button class="step-btn" data-d="-1" type="button">-</button><input id="${id}" type="number" min="0" max="16"><button class="step-btn" data-d="1" type="button">+</button></div></div>`;
  }
  function bindStepper(id, onChange, initial, max = 16, min = 0) {
    const inp = $(id), wrap = inp.parentElement;
    if (initial != null) inp.value = String(initial);
    const commit = () => { let v = parseInt(inp.value, 10); if (!isFinite(v)) return; v = Math.max(min, Math.min(max, v)); inp.value = String(v); onChange(v); };
    inp.addEventListener("change", commit);
    inp.addEventListener("keydown", (e) => e.stopPropagation());     // digits must not trigger app.js zoom/renderer shortcuts
    wrap.querySelectorAll(".step-btn").forEach((b) => b.onclick = () => { const cur = parseInt(inp.value, 10) || 0; inp.value = String(Math.max(min, Math.min(max, cur + (+b.dataset.d)))); commit(); });
    return inp;
  }
  function syncSettings() {
    if (!state || !state.cfg) return;   // deck rows/cols are client-owned (uiPrefs); only the master count comes from the server
    if (setMaster && document.activeElement !== setMaster) setMaster.value = String(state.cfg.masterKnobs);
    const sm = $("mxSnapMaster"); if (sm) sm.checked = state.cfg.snapMaster !== false;
  }

  // ---------- show / hide as a DRAWER: animate margin-RIGHT to minus the (measured) width so the stage slides over it; grips hidden mid-slide;
  // djAnimSlide re-syncs the canvas. Hide drops the meter subscription but KEEPS the socket, so reopening is instant. ----------
  const teardown = () => { stopVU(); closeMenu(); send({ t: "mixer.unobserve" }); lastMeterStereo = null; mixerEl.innerHTML = ""; masterEl.innerHTML = ""; controls.clear(); vus = []; };   // reset lastMeterStereo so a re-show re-sends the VU mode
  let slideTimer = null;
  const masterShown = () => visible && masterOn;           // the master bar needs the mixer open AND Settings > "Show master bar"
  function applyMaster() {                                 // the "Show master bar" flip alone: no mixer re-render, no meter re-subscribe
    masterEl.classList.toggle("hidden", !masterShown()); masterRz.hidden = !masterShown();
    if (window.djOrderBottom) window.djOrderBottom();
    if (window.djFit) window.djFit();
  }
  function apply(animate) {
    btn.classList.toggle("on", visible);
    masterRz.hidden = !masterShown();                      // the master-bar resize handle shows only with the master bar
    if (slideTimer) { clearTimeout(slideTimer); slideTimer = null; }
    if (visible) {
      masterEl.classList.toggle("hidden", !masterShown());
      mixerEl.style.display = ""; mixerEl.classList.remove("hidden");
      connect(); if (!suspended) { lastMeterStereo = deckMetersStereo(); send({ t: "mixer.observe", stereo: lastMeterStereo }); }   // subscribe to meters/values (+ VU mode); structure is cached. Suspended (Waveforms only): wait for resume
      render(); if (!suspended) startVU();                // build the controls BEFORE measuring the width
      if (animate) {
        const w = mixerEl.offsetWidth || 0;
        mixerEl.classList.remove("anim"); mixerEl.classList.add("sliding"); mixerEl.style.marginRight = (-w) + "px";   // start fully covered by the stage (no transition yet) - the column stays put
        void mixerEl.offsetWidth;                          // force reflow so the next change animates from here
        mixerEl.classList.add("anim"); mixerEl.style.marginRight = "0px";           // DRAWER OPEN: ease the stage off the right edge (reveal, the column never moves)
        if (window.djAnimSlide) window.djAnimSlide(400);
        slideTimer = setTimeout(() => { slideTimer = null; mixerEl.classList.remove("sliding"); }, 340);   // bring the grips back once revealed
      } else { mixerEl.classList.remove("anim", "sliding"); mixerEl.style.marginRight = "0px"; }
    } else {
      masterEl.classList.add("hidden");
      if (animate && mixerEl.offsetWidth) {
        const w = mixerEl.offsetWidth;
        mixerEl.classList.add("anim", "sliding"); void mixerEl.offsetWidth; mixerEl.style.marginRight = (-w) + "px";   // DRAWER SHUT: ease the stage over the right edge (fold, the column never moves)
        if (window.djAnimSlide) window.djAnimSlide(400);
        slideTimer = setTimeout(() => { slideTimer = null; if (!visible) { teardown(); mixerEl.classList.remove("sliding"); mixerEl.classList.add("hidden"); mixerEl.style.display = "none"; mixerEl.style.marginRight = ""; } }, 360);
      } else { teardown(); mixerEl.classList.remove("sliding"); mixerEl.classList.add("hidden"); mixerEl.style.display = "none"; mixerEl.style.marginRight = ""; }
    }
    if (window.djOrderBottom) window.djOrderBottom();     // master bar appeared/disappeared -> re-place it relative to the library
    if (window.djRelayout) window.djRelayout();           // deckMinH flipped 0<->knobs -> recompute the deck-row height
    if (window.djFit) window.djFit();                     // the master bar's height changed -> re-hug (library closed) or let the library absorb it
  }
  btn.onclick = () => { visible = !visible; try { uiPrefs.set("mxOpen", visible ? "1" : "0"); } catch {} apply(true); };

  // ---------- the one app.js seam: strip count == visible lane count, and the deck height the knobs need ----------
  window.Mixer = {
    syncLayout(n) { n = Math.max(0, n | 0); if (n === shownN) return; shownN = n; if (visible) render(); },
    // lane OUTER height a strip needs for a preset (0 when hidden); app.js takes max(rail, this, floor).
    deckMinH(p) { const v = mixerDeckMinH(p || preset); return v ? v + 2 : 0; },   // + the 2px strip border, so the deck row is tall enough for the strip's CONTENT to hold the knobs
    setPreset(p) { if (p !== "s" && p !== "m" && p !== "l" && p !== "xl" || p === preset) return; preset = p; if (visible) render(); },
    // app.js: a deck loaded/unloaded a clip -> grey/ungrey that strip (render() re-applies from window.djDeckEmpty).
    stemsChanged(i) { paintStemRows(i); },
    stemGeom() { if (visible) placeStemRows(); },   // app.js: a stem deck's lanes opened, closed or moved
    setDeckEmpty(i, empty) { const s = mixerEl.querySelectorAll(".mxStrip")[i]; if (s) s.classList.toggle("deck-empty", !!empty); },
    // the snapshot row's rail height in XL (the 48px pad grid), a CONSTANT so app.js never measures a hidden row.
    snapRowH() { return 48; },
    // "Waveforms only": drop the meter subscription and VU frame, keep DOM and socket (resume = re-subscribe).
    suspend(on) {
      on = !!on; if (on === suspended) return; suspended = on;
      if (!visible) return;
      if (suspended) { stopVU(); send({ t: "mixer.unobserve" }); }
      else { lastMeterStereo = deckMetersStereo(); send({ t: "mixer.observe", stereo: lastMeterStereo }); startVU(); }
    },
  };

  injectSettings();
  apply();                                                 // restore persisted open/closed state on load
  connect();                                               // PREWARM at startup even when hidden, so the first open is instant
})();
