// midi.js - MIDI manager overlay + learn mode (optional, self-contained; injected when the MIDI module loaded). Own WebSocket (midi.*) + /api/midi/*;
// the only outside coupling is the inert data-midi attributes other files stamp on their controls. docs/midi.md
(() => {
  if (!window.FEATURES || !window.FEATURES.midi) return;

  // ---------- tiny utils ----------
  const $id = (s) => document.getElementById(s);
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // ---------- keyboard chords (the virtual Keyboard device) ----------
  const KB_PORT = "@keyboard";
  const isKbPort = (p) => p === KB_PORT;
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform || "");
  const KEY_NAMES = { space: "Space", enter: "Enter", tab: "Tab", arrowleft: "←", arrowright: "→",
    arrowup: "↑", arrowdown: "↓", pageup: "PgUp", pagedown: "PgDn", home: "Home", end: "End",
    backquote: "`", minus: "-", equal: "=", bracketleft: "[", bracketright: "]", backslash: "\\",
    semicolon: ";", quote: "'", comma: ",", period: ".", slash: "/", insert: "Ins", delete: "Del",
    backspace: "Bksp", numpadadd: "Num+", numpadsubtract: "Num-", numpadmultiply: "Num*",
    numpaddivide: "Num/", numpadenter: "NumEnt", numpaddecimal: "Num.", intlbackslash: "\\" };
  function keyDisp(code) {
    const lc = String(code || "").toLowerCase();
    let m = /^key([a-z])$/.exec(lc); if (m) return m[1].toUpperCase();
    m = /^digit([0-9])$/.exec(lc); if (m) return m[1];
    m = /^numpad([0-9])$/.exec(lc); if (m) return "Num" + m[1];
    m = /^f([0-9]{1,2})$/.exec(lc); if (m) return "F" + m[1];
    return KEY_NAMES[lc] || (lc.charAt(0).toUpperCase() + lc.slice(1));
  }
  // "key.ctrl+shift+digit1" -> mac "⌃⇧1" / win "Ctrl+Shift+1" (each platform's native modifiers)
  function chordDisp(inStr) {
    const parts = String(inStr || "").slice(4).split("+").map((x) => x.trim()).filter(Boolean);
    const code = parts.pop();
    const has = (m2) => parts.some((x) => x.toLowerCase() === m2);
    const mods = MAC ? [has("ctrl") && "⌃", has("alt") && "⌥", has("shift") && "⇧", has("meta") && "⌘"]
      : [has("ctrl") && "Ctrl", has("alt") && "Alt", has("shift") && "Shift", has("meta") && "Win"];
    const ms = mods.filter(Boolean);
    return MAC ? ms.join("") + keyDisp(code) : ms.concat(keyDisp(code)).join("+");
  }
  const chipLabel = (inStr, shift) => {
    if (/^key\./i.test(String(inStr || ""))) return chordDisp(inStr);
    const m = /^ch(\d+)\.(note|cc)\.(\d+)$/i.exec(String(inStr || ""));
    if (!m) return inStr || "";
    return (shift ? "S+ " : "") + `CH${+m[1]} ${m[2].toLowerCase() === "note" ? "N" : "CC"} ${+m[3]}`;   // numeric, so "ch01.cc.007" reads as the control it is; "N" fits the chip labels
  };
  // Canonicalize like the server's parseIn (modifier order-free, aliases folded, lowercased), so hand-edited chords match learned ones.
  const KB_MODS = ["ctrl", "alt", "shift", "meta"];
  const KB_MOD_ALIAS = { control: "ctrl", ctl: "ctrl", cmd: "meta", command: "meta", win: "meta", super: "meta", os: "meta", option: "alt", opt: "alt" };
  function canonIn(inStr) {
    const s = String(inStr || "").trim().toLowerCase();
    if (!/^key\./.test(s)) {
      // MIDI addresses are canonicalized NUMERICALLY like parseIn ("ch01.cc.007" = "ch1.cc.7"), or learn misses the conflict and overwrites silently.
      const m = /^ch(\d{1,2})\.(note|cc)\.(\d{1,3})$/.exec(s);
      return m ? `ch${+m[1]}.${m[2]}.${+m[3]}` : s;
    }
    const parts = s.slice(4).split("+").map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return s;
    const code = parts.pop();
    const mods = {};
    for (let x of parts) { x = KB_MOD_ALIAS[x] || x; if (KB_MODS.includes(x)) mods[x] = true; }
    return "key." + KB_MODS.filter((k) => mods[k]).map((k) => k + "+").join("") + code;
  }
  const BARS_OPTS = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
  const barsLabel = (b) => (b === 0.25 ? "1/4" : b === 0.5 ? "1/2" : String(b));
  // ui.zoom*: the step is a PERCENTAGE (zoom is multiplicative), not an amount per tick.
  const ZOOM_STEP_HINT = "Step - how much the waveform zoom changes per press or detent, in percent (12 is the default). A smooth endless encoder wants a smaller value.";
  const QUANTS = [["q_no_q","None"],["q_8_bars","8 Bars"],["q_4_bars","4 Bars"],["q_2_bars","2 Bars"],["q_bar","1 Bar"],["q_half","1/2"],["q_half_triplet","1/2T"],["q_quarter","1/4"],["q_quarter_triplet","1/4T"],["q_eight","1/8"],["q_eight_triplet","1/8T"],["q_sixtenth","1/16"],["q_sixtenth_triplet","1/16T"],["q_thirtytwoth","1/32"]];

  // ---------- state ----------
  let ws = null, wsOpen = false, wsQueue = [];
  let state = null;              // last midi.state
  let catalog = null, catById = null, groups = null;
  let selPort = null;            // device selected for editing
  let curFile = null, curMap = null, mapIndex = null;   // raw mapping + {base:Map(do->ctl), shift:Map(do->ctl), byIn:Map(inKey->{base,shift})}
  let curMt = 0;   // mtime of the document curMap holds (a change elsewhere shows as a mismatch)
  let panelOpen = false, learnMode = false, monitorOn = false;
  let pendingLearn = null;       // { do, shift, el? } - armed row/badge
  let pendingConfirm = null;     // { in, do, shift, opts, prevDo } - replace-confirm step
  let deckShow = parseInt(uiPrefs.get("midiDecksShown"), 10) || 4;
  let secOpen = {}; try { secOpen = JSON.parse(uiPrefs.get("midiSecOpenV1")) || {}; } catch {}
  const saveSecOpen = () => { try { uiPrefs.set("midiSecOpenV1", JSON.stringify(secOpen)); } catch {} };
  let chipTimer = 0;
  // THE LAST CONTROL BOUND: the Manager opens ON it (the one you come back to fix). Survives a reload (uiPrefs); keyed by MAPPING FILE.
  let lastMap = null; try { lastMap = JSON.parse(uiPrefs.get("midiLastMapV1")) || null; } catch {}
  // The row the next paint owes a scroll to: an action id, or LAST_MAPPED (resolved once the mapping arrives over HTTP).
  const LAST_MAPPED = "\0lastmap";
  let revealDo = null;
  let warnFocus = null;      // action id a clicked WARNING points at - marked until the mapping changes under it
  const setLastMap = (file, doId, shift) => {
    lastMap = { file: file || null, do: doId, shift: !!shift };
    try { uiPrefs.set("midiLastMapV1", JSON.stringify(lastMap)); } catch {}
    if (panelOpen) revealDo = null;   // learning FROM the table: the row is already under the eye, so re-mark it but never yank the list
  };
  const isLastMap = (doId) => !!(lastMap && lastMap.do === doId && lastMap.file === curFile);
  // the pending reveal's action id, once it can be known (LAST_MAPPED needs curFile to be loaded first)
  const revealTarget = () => (!revealDo ? null : revealDo !== LAST_MAPPED ? revealDo
    : (lastMap && lastMap.file === curFile ? lastMap.do : null));

  // ---------- own WebSocket (midi.*), PERSISTENT: keyboard shortcuts ride it both ways (midi.keys in, key events out) ----------
  function send(obj) { const s = JSON.stringify(obj); if (wsOpen) { try { ws.send(s); return; } catch {} } wsQueue.push(s); }
  function connect() {
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    ws = new WebSocket(`ws://${location.host}`);
    ws.onopen = () => { wsOpen = true; const q = wsQueue; wsQueue = []; for (const s of q) { try { ws.send(s); } catch {} }
      send({ t: "midi.kbhello" });                                // (re)register for keyboard chord pushes - survives server restarts
      if (panelOpen || learnMode) send({ t: "midi.hello" }); };   // re-register after a server restart (a duplicate hello is harmless)
    ws.onclose = () => { wsOpen = false; kbHeldByCode.clear(); setTimeout(connect, 2500); };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === "midi.state") { state = m; onState(); }
      else if (m.t === "midi.keys") { kbOn = !!m.on; kbChords = new Set(m.chords || []); }
      else if (m.t === "midi.learned") onLearned(m);
      else if (m.t === "midi.event") onMonitor(m.events || []);
      else if (m.t === "midi.error") foot(m.msg, "err");
    };
  }

  // ---------- keyboard shortcuts: capture phase, so a BOUND chord beats app shortcuts and browser defaults; unbound keys pass; never while typing or the manager is open ----------
  let kbOn = false, kbChords = new Set();   // pushed by the server (midi.keys)
  const kbHeldByCode = new Map();           // e.code -> forwarded lc chord; releases follow the DOWN chord even if modifiers lifted first
  let kbWait = null;                        // truthy while learn waits for a chord: "row" | "screen"
  const MOD_CODE = /^(Shift|Control|Alt|Meta|OS)(Left|Right)?$|^CapsLock$/;
  // TEXT ENTRY ONLY: app.js's rule (window.djTypingTarget), copied so this file runs alone in its tests.
  const editableTarget = (t) => !!(t && t.closest && t.closest("textarea, [contenteditable=true], [contenteditable=''], input:not([type=checkbox], [type=radio], [type=range], [type=button], [type=submit], [type=reset], [type=color], [type=file])"));
  const eventChord = (e) => "key." + (e.ctrlKey ? "ctrl+" : "") + (e.altKey ? "alt+" : "") + (e.shiftKey ? "shift+" : "") + (e.metaKey ? "meta+" : "") + e.code;
  function kbFlushHeld() {
    for (const lc of kbHeldByCode.values()) send({ t: "midi.key", in: lc, down: false });
    kbHeldByCode.clear();
  }
  function onKbDown(e) {
    if (kbWait) return captureChord(e);              // learn capture owns the keyboard
    if (learnMode && e.key === "Shift") { e.stopPropagation(); document.body.classList.remove("shift-cue"); return; }   // in map mode Shift = the shift LAYER - never the cue-delete overlay / RESET pill
    if (!kbOn || !kbChords.size) return;
    if (panelOpen || learnMode) return;              // no dispatch while editing mappings
    if (editableTarget(e.target)) return;            // typing is sacred
    if (MOD_CODE.test(e.code)) return;
    const lc = eventChord(e).toLowerCase();
    if (!kbChords.has(lc)) return;
    e.preventDefault(); e.stopPropagation();
    if (!e.repeat) kbHeldByCode.set(e.code, lc);
    send({ t: "midi.key", in: lc, down: true, repeat: !!e.repeat });
  }
  function onKbUp(e) {
    if (kbWait) { e.preventDefault(); e.stopImmediatePropagation(); return; }   // swallow the tail of a captured chord
    if (learnMode && e.key === "Shift") { e.stopPropagation(); return; }        // symmetric with the keydown suppression
    const lc = kbHeldByCode.get(e.code);
    if (lc) { kbHeldByCode.delete(e.code); e.preventDefault(); e.stopPropagation(); send({ t: "midi.key", in: lc, down: false }); }
    if (e.key === "Meta") kbFlushHeld();   // macOS swallows keyups while Cmd is held - release everything when Cmd lifts
  }
  window.addEventListener("keydown", onKbDown, true);
  window.addEventListener("keyup", onKbUp, true);
  window.addEventListener("blur", kbFlushHeld);
  // Learn capture: the next chord binds. Esc cancels; bare Delete/Backspace clears the armed binding (so those three are never bindable).
  function captureChord(e) {
    e.preventDefault(); e.stopImmediatePropagation();   // the manager's own Esc handler must not also fire
    if (e.type !== "keydown" || e.repeat) return;
    if (MOD_CODE.test(e.code)) return;                  // modifiers alone are not a chord - keep waiting
    if (e.code === "Escape") { endKbWait(); if (learnMode) cancelLearnWait(); else cancelRowLearn(); return; }
    if ((e.code === "Delete" || e.code === "Backspace") && !(e.ctrlKey || e.altKey || e.shiftKey || e.metaKey)) {
      endKbWait(); deletePendingMapping(); if (panelOpen) renderTable(); return;
    }
    const pretty = eventChord(e);                       // pretty form goes into the file; matching is case-insensitive
    endKbWait();
    onLearned({ in: pretty, label: chordDisp(pretty), suggest: { kind: "key" } });
  }
  function endKbWait() { kbWait = null; }

  // ---------- header icon ----------
  const btn = el("button", "ico");
  btn.id = "midiBtn";
  // Lucide "cable" - a MIDI/controller lead; matches the header's stroke style
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a1 1 0 0 1-1-1v-1a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1a1 1 0 0 1-1 1v2"/><path d="M19 15V6.5a1 1 0 0 0-7 0v11a1 1 0 0 1-7 0V9"/><path d="M21 21v-2h-4"/><path d="M3 5h4V3"/><path d="M7 5a1 1 0 0 1 1 1v1a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a1 1 0 0 1 1-1V3"/></svg>';
  btn.dataset.hint = "Mapping - map a MIDI controller or keyboard shortcuts by clicking controls on screen";
  (function place() {
    // after the Library icon (Controls, Mixer, Library, Mapping, Style, Settings); library -> mixer -> midi load order.
    const after = $id("libraryBtn") || $id("mixerBtn") || $id("sidebarBtn");
    const header = document.querySelector(".hicons");
    if (after) after.after(btn); else if (header) header.appendChild(btn);
  })();
  // ONE DOOR: the icon opens the surface you were last on, and while either is up it is the way OUT of both.
  // When mapping can't actually start, the landing is the Manager (only it can say why).
  btn.onclick = () => ((learnMode || panelOpen) ? closeAll() : openMapping());

  // Window-UI actions relayed from the server click the same header buttons; wraps library.js's djMidiUI (sole handler without the Library).
  const HDR_BTN = { sidebar: "sidebarBtn", mixer: "mixerBtn", style: "styleBtn", waves: "wavesBtn" };
  const HDR_ACTION = { sidebar: "ui.sidebar", mixer: "ui.mixer", style: "ui.style", waves: "ui.wavesonly" };   // the action ID each header icon learns as (not "ui." + key: no action carries "ui.waves")
  const prevDjMidiUI = window.djMidiUI;
  window.djMidiUI = (m) => {
    if (m && m.a === "header") { const b = $id(HDR_BTN[m.w] || ""); if (b) b.click(); return; }
    if (m && m.a === "decks") { if (window.djDeckStep) window.djDeckStep(+m.delta || 0); return; }   // step the shown deck count (app.js clamps like the DECKS scrub)
    if (m && m.a === "decksize") { if (window.djDeckSizeStep) window.djDeckSizeStep(+m.delta || 0, m.ticks); return; }   // step the S/M/L/XL preset; app.js rate-limits (ticks = encoder, delta = button)
    // waveform zoom (app.js owns the clamp): `set` = an ABSOLUTE position with its range + pickup flag; else a step (ticks = encoder, delta = button/key).
    if (m && m.a === "zoom") {
      if (m.set != null) { if (window.djZoomSet) window.djZoomSet(m.set, m.min, m.max, m.pickup); return; }
      if (window.djZoomStep) window.djZoomStep(+m.delta || 0, m.ticks, m.step);
      return;
    }
    if (prevDjMidiUI) prevDjMidiUI(m);
  };

  // Static learn targets: the header readouts. BPM coarse + fine spans map to separate encoders; SNAP maps to quant.knob.
  // Re-stamped on entering learn mode (app.js creates the BPM spans once Live reports a tempo).
  function stampTargets() {
    const snap = document.querySelector(".stat.snap.scrub") || document.querySelector(".stat.snap");
    if (snap && !snap.hasAttribute("data-midi")) snap.setAttribute("data-midi", "quant.knob");
    const rec = $id("recStat");   // header REC light = a learn target for the Record (arm) action
    if (rec && !rec.hasAttribute("data-midi")) rec.setAttribute("data-midi", "transport.record");
    const bc = document.querySelector("#bpm .bpm-c"), bf = document.querySelector("#bpm .bpm-f");
    if (bc && !bc.hasAttribute("data-midi")) bc.setAttribute("data-midi", "tempo.coarse");
    if (bf && !bf.hasAttribute("data-midi")) bf.setAttribute("data-midi", "tempo.fine");
    const dk = $id("decksStat");   // DECKS readout -> the decks-shown encoder (keys step it via step+/step-)
    if (dk && !dk.hasAttribute("data-midi")) dk.setAttribute("data-midi", "ui.decks");
    const sz = $id("sizeStat");    // SIZE readout -> the deck-size encoder (keys step it via bigger/smaller)
    if (sz && !sz.hasAttribute("data-midi")) sz.setAttribute("data-midi", "ui.decksize");
    // the header toggles are mappable too (sidebar / mixer / nudge / waveform style)
    for (const [w, id] of Object.entries(HDR_BTN)) { const hb = $id(id); if (hb && !hb.hasAttribute("data-midi")) hb.setAttribute("data-midi", HDR_ACTION[w]); }
  }
  stampTargets();

  // ---------- overlay DOM ----------
  const scrim = el("div"); scrim.id = "midiScrim"; scrim.hidden = true;
  scrim.innerHTML = `
    <div id="midiPanel">
      <div class="mdHead">
        <div class="mdTitle">Mapping</div>
        <div class="mdDevices" id="mdDevices"></div>
        <button class="mdClose" id="mdClose" data-hint="Close - close the MIDI manager">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
        </button>
      </div>
      <div class="mdBar" id="mdBar"></div>
      <div class="mdBody">
        <div class="mdBar2" id="mdBar2"></div>
        <div class="mdColHead"><span>Action</span><span>Binding</span><span>Shift binding</span><span>Behavior</span><span>LED</span></div>
        <div class="mdTable" id="mdTable"></div>
        <div class="mdMonitor" id="mdMonitor"></div>
      </div>
      <div class="mdFoot" id="mdFoot"></div>
    </div>`;
  document.body.appendChild(scrim);
  // THE PANEL EXPLAINS ITSELF IN ITS OWN FOOT (the status bar sits under the scrim). A NULL target doesn't clear it (no flashing between chips).
  scrim.addEventListener("mouseover", (e) => {
    const t = e.target.closest && e.target.closest("[data-hint]");
    if (!t) return;
    if (hoverHint === t.dataset.hint) return;   // same control, or a child of it - nothing to repaint
    hoverHint = t.dataset.hint;
    renderFoot();
  });
  scrim.addEventListener("mouseleave", () => { if (hoverHint == null) return; hoverHint = null; renderFoot(); });
  const pill = el("div"); pill.id = "midiLearnPill"; pill.hidden = true;
  pill.dataset.hint = "Mapping mode - click a highlighted control, then touch your controller or press keys. If that control is already used, you are asked before anything is replaced, and the replacement can be undone. Esc cancels the armed control, Delete clears its binding, Shift+click binds the MIDI shift layer. While mapping is open your controller and keys are watched but never acted on, so identifying a control can never fire it.";
  pill.innerHTML = `
    <div class="mdPillTop">
      <span class="mdSeg" id="mdPillSeg">
        <button id="mdSegMidi" data-hint="MIDI - map your controller (click a control, then touch it)">MIDI</button>
        <button id="mdSegKb" data-hint="Keyboard - map key shortcuts (click a control, then press keys)">Keyboard</button>
      </span>
      <span class="mdPillSp"></span>
      <button class="mdBtn" id="mdPillManager" data-hint="Manager - devices, mapping files and the full bindings table. Map on screen brings you straight back here.">Manager</button>
      <button class="mdBtn" id="mdPillDone" data-hint="Close - leave mapping and give the controller back to the decks">Close</button>
    </div>
    <div id="mdPillText"></div>
    <div id="mdPillWarn" hidden></div>`;
  document.body.appendChild(pill);
  // The pill floats in the middle of the waveform area (hidden canvases), re-centred on resize; top-centre on a tiny stage.
  function placePill() {
    if (pill.hidden) return;
    const st = $id("stage");
    const r = st ? st.getBoundingClientRect() : null;
    if (r && r.width > 240 && r.height > 140) { pill.style.left = (r.left + r.width / 2) + "px"; pill.style.top = (r.top + r.height / 2) + "px"; }
    else { pill.style.left = "50%"; pill.style.top = "90px"; }
  }
  window.addEventListener("resize", placePill);
  scrim.addEventListener("mousedown", (e) => { if (e.target === scrim) closePanel(); });
  $id("mdClose").onclick = () => closePanel();
  $id("mdPillDone").onclick = () => closeAll();
  $id("mdPillManager").onclick = () => exitLearnMode();
  $id("mdSegMidi").onclick = () => switchMapKind(false);
  $id("mdSegKb").onclick = () => switchMapKind(true);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      // in map mode: Esc first cancels the armed control (if any), only then exits the whole mode
      if (learnMode) { if (pendingLearn || pendingConfirm) cancelLearnWait(); else exitLearnMode(); e.stopPropagation(); e.preventDefault(); }
      else if (panelOpen) { closePanel(); e.stopPropagation(); e.preventDefault(); }
      return;
    }
    // Delete/Backspace while a control is blinking (armed) CLEARS that control's binding
    if ((e.key === "Delete" || e.key === "Backspace") && learnMode && pendingLearn) {
      if (editableTarget(e.target)) return;
      deletePendingMapping(); e.stopPropagation(); e.preventDefault();
    }
  }, true);

  // ---------- open / close ----------
  async function loadCatalog() {
    if (catalog) return;
    try {
      const r = await fetch("/api/midi/actions", { cache: "no-store" }).then((r) => r.json());
      catalog = r.actions || [];
      catById = {}; groups = [];
      const seen = new Set();
      for (const a of catalog) { catById[a.id] = a; if (!seen.has(a.group)) { seen.add(a.group); groups.push(a.group); } }
    } catch { catalog = []; catById = {}; groups = []; }
  }
  async function openPanel() {
    panelOpen = true;
    setLastSurface("panel");
    revealDo = LAST_MAPPED;   // land on the last control mapped (renderTable opens its section and scrolls to it)
    kbFlushHeld();   // shortcut dispatch is suspended while the manager is open - release anything held
    scrim.classList.remove("leaving");
    scrim.hidden = false;
    dressStage();    // the panel floats over the mapping stage, not over a blurred app - see dressStage
    btn.classList.add("on");
    connect();
    send({ t: "midi.hello" });
    await loadCatalog();
    renderReset();   // an open always paints from scratch, whatever the guards last saw
    renderAll();
  }
  // THE STAGE: the Manager wears the backdrop level (rings), mapping mode adds `midi-learn`. Chip labels are walked only while the stage is FORWARD.
  let staged = false;
  function dressStage() {
    staged = true;
    document.body.classList.add("midi-stage");
    document.body.classList.toggle("midi-kb", isKbPort(selPort));
    stampTargets();   // the BPM sub-spans are built by app.js a beat after load, so stamp on every entry
  }
  function undressStage() {
    if (!staged) return;
    staged = false;
    clearInterval(chipTimer); chipTimer = 0;
    document.body.classList.remove("midi-stage", "midi-learn", "midi-kb");
    document.querySelectorAll("[data-midi]").forEach((n) => { n.classList.remove("midi-wait", "midi-mapped"); n.removeAttribute("data-midi-chip"); });
  }
  // Shut BOTH surfaces and tell the server (midi.bye is the ONLY un-mute). Every exit from the feature runs here.
  function closeAll() {
    cancelLearnWait();
    learnMode = false; panelOpen = false;
    pill.hidden = true;
    document.removeEventListener("pointerdown", learnIntercept, true);
    document.removeEventListener("pointerup", learnIntercept, true);
    document.removeEventListener("click", learnIntercept, true);
    undressStage();
    hidePanel();
    btn.classList.remove("on");
    send({ t: "midi.bye" });
  }
  // The panel leaves the way it arrived (`leaving` reverses the open animation); hidden at once without motion.
  function hidePanel() {
    if (scrim.hidden) return;
    const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) { scrim.hidden = true; scrim.classList.remove("leaving"); return; }
    scrim.classList.add("leaving");
    const done = () => { scrim.hidden = true; scrim.classList.remove("leaving"); };
    let fired = false;
    const once = () => { if (fired) return; fired = true; done(); };
    scrim.addEventListener("animationend", once, { once: true });
    setTimeout(once, 220);   // an interrupted/absent animation must never leave the scrim up
  }
  // Header button target: on-screen mapping with a ready controller, else the keyboard; neither mappable -> the Manager.
  const mappable = (d) => !!(d && d.enabled && (d.virtual || d.inOpen) && d.mapping && !String(d.mapping).startsWith("builtin:"));
  function readyMidiDevice() {
    if (!state || !state.devices) return null;
    const cur = state.devices.find((d) => d.name === selPort && !d.virtual);
    if (mappable(cur)) return cur;
    return state.devices.find((d) => !d.virtual && mappable(d)) || null;
  }
  const kbDevice = () => (state && state.devices ? state.devices.find((d) => d.virtual) : null);
  // The icon lands on the last surface only when mapping can start there; else the Manager, reason on the Map button.
  const setLastSurface = (v) => { try { uiPrefs.set("midiSurfaceV1", v); } catch {} };
  let opening = false;
  async function openMapping() {
    if (opening || panelOpen || learnMode) return;   // a rapid double-click: guard so the async open can't run twice
    opening = true;
    try {
      connect();
      await loadCatalog();
      try { state = await fetch("/api/midi/state", { cache: "no-store" }).then((r) => r.json()); } catch {}
      // the last-mapped kind wins (Esc out of keyboard mapping -> next entry starts on the keyboard)
      const kd = mappable(kbDevice()) ? kbDevice() : null;
      const md = readyMidiDevice();
      const d = uiPrefs.get("mapKindV1") === "kb" ? (kd || md) : (md || kd);
      if (d) { selPort = d.name; curFile = d.mapping; curMap = null; mapIndex = null; refetchMap(); }
      if (d && uiPrefs.get("midiSurfaceV1") === "stage" && enterLearnMode()) { btn.classList.add("on"); return; }
      openPanel();   // nothing mappable: the Manager is the only place that can say why
    } finally { opening = false; }
  }
  function closePanel() {
    revealDo = null; warnFocus = null;   // an unconsumed reveal must not fire into the next open
    closeAll();
  }

  // ---------- state plumbing ----------
  function device(port) { return state && state.devices ? state.devices.find((d) => d.name === port) : null; }
  function onState() {
    if (!state) return;
    // keep a sensible selection: prefer the current one, else the first enabled, else the first present
    if (!selPort || !device(selPort)) selPort = null;
    if (!selPort) { const en = state.devices.find((d) => d.enabled) || state.devices[0]; selPort = en ? en.name : null; }
    const d = device(selPort);
    const file = d ? d.mapping : null;
    if (file !== curFile) { curFile = file; curMap = null; mapIndex = null; curMt = 0; }
    // The server stamps every state with the file's mtime (a file's name never changes on an edit).
    else if (curMap && d && d.mapMtime && d.mapMtime !== curMt) { curMap = null; mapIndex = null; }
    if (curFile && !curMap) refetchMap();
    // Our learn arm died on the server (60 s expiry, device off, another window): react. `confirmed` waits for a state carrying our id,
    // so a racing broadcast can't cancel it.
    if (pendingLearn && pendingLearn.id) {
      if (state.learnId === pendingLearn.id) pendingLearn.confirmed = true;
      else if (pendingLearn.confirmed) {
        const lost = state.learning ? "another window took over learn" : "learn timed out";
        pendingLearn = null;
        endKbWait();   // a keyboard arm also arms the server (that is what mutes the hardware) - drop its capture too
        renderTable();
        // A replace question outlives the arm (Replace binds from the capture); only the "touch it again" line goes.
        if (pendingConfirm) {
          pendingConfirm.armed = false;
          showReplaceAsk(chipLabel(pendingConfirm.in, pendingConfirm.shift),
            (catById[pendingConfirm.prevDo] || {}).label || pendingConfirm.prevDo,
            (catById[pendingConfirm.do] || {}).label || pendingConfirm.do);
          return;
        }
        report(`Not learned - ${lost}. Click the ${learnMode ? "control" : "binding"} again to retry.`, "warn");
        return;
      }
    }
    renderAll();
  }
  async function refetchMap() {
    // The warning mark clears with the warning itself (any edit or device switch).
    warnFocus = null;
    if (!curFile) { curMap = null; mapIndex = null; renderAll(); return; }
    try {
      const r = await fetch(`/api/midi/map?file=${encodeURIComponent(curFile)}`, { cache: "no-store" }).then((r) => r.json());
      if (r.error) { curMap = null; mapIndex = null; curMt = 0; foot("Mapping: " + r.error, "err"); }
      else { curMap = r.map; curMt = r.mtime || 0; buildMapIndex(); }
    } catch { curMap = null; mapIndex = null; curMt = 0; }
    renderAll();
    syncChips();
  }
  function buildMapIndex() {
    // base/shift: action id -> ARRAY of controls (bars-param actions are bound several times).
    mapIndex = { base: new Map(), shift: new Map(), byIn: new Map() };
    const push = (map, k, c) => { const arr = map.get(k); if (arr) arr.push(c); else map.set(k, [c]); };
    for (const c of (curMap && curMap.controls) || []) {
      if (!c || typeof c !== "object" || !c.in) continue;
      const key = canonIn(c.in);   // canonical (order-free/alias-folded) so a lookup by an equivalent chord matches
      const slot = mapIndex.byIn.get(key) || {};
      if (c.do && c.do !== "none") { push(mapIndex.base, c.do, c); slot.base = c; }
      if (c.shift && c.shift.do && c.shift.do !== "none") { push(mapIndex.shift, c.shift.do, c); slot.shift = c; }
      mapIndex.byIn.set(key, slot);
    }
  }
  const boundAll = (doId, shift) => (mapIndex && (shift ? mapIndex.shift.get(doId) : mapIndex.base.get(doId))) || [];
  const boundCtl = (doId, shift) => boundAll(doId, shift)[0] || null;
  const CLAMP_BARS = (v, dflt) => { v = Math.abs(+v); return isFinite(v) && v > 0 ? Math.max(0.25, Math.min(32, v)) : (dflt || 4); };   // mirrors the server's bars identity (unset = the action's default)
  const optsOf = (doId, shift) => {
    const c = boundCtl(doId, shift); if (!c) return {};
    const src = shift ? { ...c, ...c.shift } : c;
    const o = {};
    for (const k of ["mode", "pickup", "invert", "bars", "step", "min", "max", "fire", "q", "led", "to", "alt",
      "lsb", "ticksPerRev", "rpm", "sens", "lock", "accel", "bend"]) if (src[k] !== undefined) o[k] = src[k];
    return o;
  };

  // ---------- renderers: EVERY one is SIGNATURE-GUARDED (a rebuild per broadcast shut open selects and dropped carets while MIDI streamed). Cosmetic live state is patched in place. ----------
  function renderAll() {
    if (!panelOpen) return;
    const kb = isKbPort(selPort);
    const panel = $id("midiPanel");
    if (panel) panel.classList.toggle("kb", kb);
    if (staged) document.body.classList.toggle("midi-kb", kb);   // the rings behind the panel follow the selected device
    const ch = document.querySelector("#midiPanel .mdColHead");
    if (ch) ch.innerHTML = kb ? "<span>Action</span><span>Key</span><span>Behavior</span>"
      : "<span>Action</span><span>Binding</span><span>Shift binding</span><span>Behavior</span><span>LED</span>";
    renderDevices(); renderBar(); renderTable(); renderFoot();
  }
  // Invalidate every guard (a panel (re)open must always paint, whatever the last signature was).
  function renderReset() { devSig = barSig = tableSig = null; devBlips.clear(); }

  let devSig = null;
  const devBlips = new Map();   // port -> { in, out, row } (activity blips are patched, never re-created)
  function syncDevBlips() {
    if (!state || !state.devices) return;
    const now = Date.now();
    for (const d of state.devices) {
      const r = devBlips.get(d.name); if (!r) continue;
      if (r.in) r.in.classList.toggle("hot", now - (d.lastInAt || 0) < 1200);
      if (r.out) r.out.classList.toggle("hot", now - (d.lastOutAt || 0) < 1200);
    }
  }
  function renderDevices() {
    const sig = JSON.stringify([state && state.available, state && state.reason, selPort,
      (state && state.devices || []).map((d) => [d.name, d.virtual, d.present, d.inOpen, d.outOpen,
        d.enabled, d.mapping, d.mapName, d.mapError, d.bound, d.error])]);
    if (sig === devSig) { syncDevBlips(); return; }   // only the blips moved -> patch them, keep the DOM
    devSig = sig; devBlips.clear();
    const host = $id("mdDevices"); host.innerHTML = "";
    if (!state) { host.appendChild(el("div", "mdNoDev", "Connecting...")); return; }
    const real = state.devices.filter((d) => !d.virtual);
    if (!state.available) host.appendChild(el("div", "mdNoDev", "MIDI hardware is unavailable on this build" + (state.reason ? " - " + esc(state.reason) : "") + " - keyboard shortcuts still work."));
    else if (!real.length) host.appendChild(el("div", "mdNoDev", "No MIDI devices detected - connect a controller, then click Rescan below."));
    for (const d of state.devices) {
      const kb = !!d.virtual;
      const row = el("div", "mdDevRow" + (d.name === selPort ? " sel" : "") + (d.enabled ? " on" : "") + (kb ? " kb" : ""));
      const dot = el("span", "dot" + (d.error && d.enabled ? " err" : d.inOpen ? " on" : ""));
      dot.dataset.hint = kb ? (d.enabled ? "Keyboard shortcuts - active" : "Keyboard shortcuts - off")
        : (d.error ? "Device - " + d.error : d.inOpen ? "Device - connected" : d.present ? "Device - present (off)" : "Device - not connected");
      const nm = el("span", "nm", kb ? "Keyboard" : esc(d.name));
      const sub = el("span", "sub", d.enabled
        ? (d.mapError ? esc(d.mapError) : d.error ? esc(d.error) : (d.mapName ? esc(d.mapName) + ` - ${d.bound} ${kb ? "shortcut" : "control"}${d.bound === 1 ? "" : "s"}` : "no mapping"))
        : (kb ? "shortcuts off" : d.present ? "off" : "not connected"));
      const inBlip = el("span", "blip"); inBlip.dataset.hint = kb ? "Activity - keys" : "Activity - MIDI in";
      const blips = { in: inBlip, out: null }; devBlips.set(d.name, blips);
      const sw = el("label", "mdSwitch");
      sw.dataset.hint = kb ? "Keyboard shortcuts - turn all key bindings on or off" : "Enable - listen to this device (and light its LEDs)";
      sw.innerHTML = `<input type="checkbox" ${d.enabled ? "checked" : ""}><span class="track"></span>`;
      sw.querySelector("input").addEventListener("change", (e) => { send({ t: "midi.enable", port: d.name, on: e.target.checked }); });
      sw.addEventListener("mousedown", (e) => e.stopPropagation());
      row.append(dot, nm, sub, el("span", "spacer"), inBlip);
      if (!kb) { const outBlip = el("span", "blip"); outBlip.dataset.hint = "Activity - MIDI out (LEDs)"; blips.out = outBlip; row.appendChild(outBlip); }
      row.appendChild(sw);
      row.addEventListener("mousedown", () => { if (selPort !== d.name) { selPort = d.name; curFile = d.mapping; curMap = null; mapIndex = null; if (curFile) refetchMap(); renderAll(); } });
      host.appendChild(row);
    }
    syncDevBlips();
  }

  let nameMode = null;   // "new" | "dup" | "rename" while the inline name input is up
  let barSig = null;
  function renderBar() {
    // Guarded (the bar holds a select, the name input and the filter). mapWhy() is in the signature ("off" and "not connected" look alike otherwise).
    const sig = JSON.stringify([selPort, curFile, nameMode, learnMode, monitorOn, deviceReady(), isBuiltin(), mapWhy(),
      curMap && curMap.name, (state && state.maps || []).map((m) => [m.file, m.name, m.builtin, m.error])]);
    if (sig === barSig) return;
    barSig = sig;
    const bar = $id("mdBar"); bar.innerHTML = "";
    const d = device(selPort);
    const lbl = el("span", "lbl", "Mapping");
    const sel = el("select", "mdSel");
    sel.dataset.hint = "Mapping - the file of bindings used by the selected device";
    const maps = (state && state.maps) || [];
    sel.appendChild(new Option("- none -", ""));
    for (const m of maps.filter((m) => !m.builtin)) sel.appendChild(new Option(m.name + (m.error ? " (!)" : ""), m.file));
    const bi = maps.filter((m) => m.builtin);
    if (bi.length) {
      const og = document.createElement("optgroup"); og.label = "Built-in (duplicate to edit)";
      for (const m of bi) og.appendChild(new Option(m.name, m.file));
      sel.appendChild(og);
    }
    sel.value = curFile || "";
    sel.onchange = () => { if (!d) return; send({ t: "midi.assign", port: d.name, file: sel.value || null }); curFile = sel.value || null; curMap = null; mapIndex = null; if (curFile) refetchMap(); };
    bar.append(lbl, sel);

    const mkBtn = (label, hint, fn, cls) => { const b = el("button", "mdBtn" + (cls ? " " + cls : ""), label); b.dataset.hint = hint; b.onclick = fn; bar.appendChild(b); return b; };
    if (nameMode) {
      const inp = el("input", "mdNameIn"); inp.placeholder = nameMode === "rename" ? "New name" : "Mapping name";
      inp.value = nameMode === "rename" && curMap ? curMap.name || "" : "";
      bar.appendChild(inp);
      const commit = async () => {
        const name = inp.value.trim(); if (!name) { nameMode = null; renderBar(); return; }
        try {
          // RENAME REREADS FIRST (it PUTs the whole document).
          if (nameMode === "rename" && curFile && curMap) { await refetchMap(); if (curMap) { curMap.name = name; await putMap(); } }
          else {
            const body = nameMode === "dup" ? { name, from: curFile } : { name };
            const r = await fetch("/api/midi/map/new", { method: "POST", body: JSON.stringify(body) }).then((r) => r.json());
            if (r.file && d) { send({ t: "midi.assign", port: d.name, file: r.file }); curFile = r.file; curMap = null; }
          }
        } catch {}
        nameMode = null;
        refetchMap();
      };
      inp.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") commit(); if (e.key === "Escape") { nameMode = null; renderBar(); } });
      setTimeout(() => inp.focus(), 0);
      mkBtn("OK", "Save", commit);
    } else {
      // Housekeeping stays quiet; Duplicate stays solid when it is the only route off a read-only built-in.
      mkBtn("New", "New - start an empty mapping for this device", () => { nameMode = "new"; renderBar(); }, "quiet");
      mkBtn("Duplicate", "Duplicate - copy this mapping (use to edit a built-in)", () => { if (curFile) { nameMode = "dup"; renderBar(); } }, isBuiltin() ? "" : "quiet");
      mkBtn("Rename", "Rename - rename this mapping", () => { if (curFile && curMap && !isBuiltin()) { nameMode = "rename"; renderBar(); } }, "quiet");
      mkBtn("Import", "Import - load a shared .json mapping file", () => fileInput.click(), "quiet");
      mkBtn("Export", "Export - download this mapping to share it", () => { if (curFile) location.href = `/api/midi/map/export?file=${encodeURIComponent(curFile)}`; }, "quiet");
      const del = mkBtn("Delete", "Delete - remove this mapping file (click twice)", () => {
        if (!curFile || isBuiltin()) return;
        if (!del.classList.contains("armed")) { del.classList.add("armed"); setTimeout(() => del.classList.remove("armed"), 2600); return; }
        fetch("/api/midi/map/delete", { method: "POST", body: JSON.stringify({ file: curFile }) }).then(() => { curFile = null; curMap = null; mapIndex = null; });
      }, "danger");
    }
    const kb = isKbPort(selPort);

    // ---- row 1 ends in THE action the panel exists for, with its reason beside it when it cannot run ----
    bar.appendChild(el("span", "mdSpacer"));
    const why = mapWhy();
    if (why) bar.appendChild(el("span", "mdMapWhy", esc(why)));
    const mapB = el("button", "mdBtn mdMap", kb ? "Map keys on screen" : "Map on screen");
    mapB.dataset.hint = kb ? "Map on screen - click a control in the app itself, then press the keys you want"
      : "Map on screen - click a control in the app itself, then touch it on your controller";
    mapB.onclick = () => enterLearnMode();
    mapB.disabled = !!why;
    bar.appendChild(mapB);

    // ---- row 2 belongs to the TABLE and sits directly above its column heads ----
    const bar2 = $id("mdBar2"); bar2.innerHTML = "";
    const filter = el("input", "mdFilter"); filter.type = "search"; filter.placeholder = "Search actions..."; filter.value = filterText;
    filter.dataset.hint = "Search - find an action by name";
    // COALESCED ON THE NEXT FRAME, not debounced (a one-letter search rebuilt hundreds of rows per keystroke).
    let filterFrame = 0;
    filter.addEventListener("input", () => {
      filterText = filter.value;
      if (filterFrame) return;
      filterFrame = requestAnimationFrame(() => { filterFrame = 0; renderTable(); });
    });
    filter.addEventListener("keydown", (e) => e.stopPropagation());
    bar2.appendChild(filter);
    const boundB = el("button", "mdBtn " + (boundOnly ? "on" : "quiet"), "Bound only");
    boundB.dataset.hint = "Bound only - show just the actions this mapping uses, so the table reads as your mapping rather than the whole catalogue";
    boundB.onclick = () => { boundOnly = !boundOnly; boundB.classList.toggle("on", boundOnly); boundB.classList.toggle("quiet", !boundOnly); try { uiPrefs.set("midiBoundOnlyV1", boundOnly ? "1" : ""); } catch {} renderTable(); };
    bar2.appendChild(boundB);
    bar2.appendChild(el("span", "mdCount", ""));
    bar2.appendChild(el("span", "mdSpacer"));
    const monB = el("button", "mdBtn " + (monitorOn ? "on" : "quiet"), "Monitor");
    monB.dataset.hint = kb ? "Monitor - show incoming key presses" : "Monitor - show raw incoming MIDI (find out what a control sends)";
    monB.onclick = () => { monitorOn = !monitorOn; $id("mdMonitor").classList.toggle("open", monitorOn); monB.classList.toggle("on", monitorOn); monB.classList.toggle("quiet", !monitorOn); };
    bar2.appendChild(monB);
    if (!kb) {   // the keyboard is always "connected" - nothing to rescan
      const rescan = el("button", "mdBtn quiet", "Rescan");
      rescan.dataset.hint = "Rescan - refresh the device list";
      rescan.onclick = () => send({ t: "midi.refresh" });
      bar2.appendChild(rescan);
    }
  }
  var boundOnly = !!uiPrefs.get("midiBoundOnlyV1");

  let filterText = "";
  const isBuiltin = () => String(curFile || "").startsWith("builtin:");
  // READY TO LEARN includes "not a built-in map" (the Map button is disabled up front, not refused after the click).
  const deviceReady = () => { const d = device(selPort); return !!(d && d.enabled && d.inOpen && curFile && !isBuiltin()); };
  // Why not, in the user's terms. A disabled button fires no hover, so this is rendered as text beside it.
  function mapWhy() {
    const d = device(selPort);
    const kb = isKbPort(selPort);
    if (!d) return "Connect a controller, or turn on keyboard shortcuts.";
    if (!d.enabled) return kb ? "Turn keyboard shortcuts on to map keys." : "Turn this device on with the switch above.";
    if (!d.inOpen) return "This device is not connected. Plug it in, then Rescan.";
    if (!curFile) return "This device has no mapping yet. Press New.";
    if (isBuiltin()) return "This mapping is built-in and read-only. Press Duplicate to edit it.";
    return null;
  }

  // Make the reveal's row REACHABLE before building (open its section, show its deck); only ever opens things. Before the signature.
  function revealPrepare() {
    const want = revealTarget();
    if (!want || !catById) return;
    const a = catById[want]; if (!a) return;
    const m = /^Deck (\d+)$/.exec(a.group);
    if (m && +m[1] > deckShow) {
      const decks = (groups || []).filter((g) => /^Deck \d+$/.test(g)).length;
      deckShow = Math.min(decks || +m[1], +m[1]);
      try { uiPrefs.set("midiDecksShown", String(deckShow)); } catch {}
    }
    if (!secOpen[a.group]) { secOpen[a.group] = true; saveSecOpen(); }
  }
  // Centre the row by hand math (not scrollIntoView: fixed panel + sticky heads). The debt waits for the first paint with rows, then is ONE SHOT.
  function revealRow() {
    const want = revealTarget(); if (!want) return;
    const host = $id("mdTable"); if (!host || !host.childElementCount) return;
    const row = host.querySelector('.mdRow[data-act="' + want + '"]');
    if (row) {
      const hb = host.getBoundingClientRect(), rb = row.getBoundingClientRect();
      host.scrollTop += (rb.top - hb.top) - Math.max(0, (host.clientHeight - rb.height) / 2);
    }
    revealDo = null;
  }

  let tableSig = null;
  function renderTable() {
    // Guarded: rows carry live selects and inputs; the bindings are the signature.
    revealPrepare();
    const sig = JSON.stringify([curFile, selPort, filterText, boundOnly, deckShow, secOpen, catalog && catalog.length,
      pendingLearn ? [pendingLearn.do, pendingLearn.shift] : null, lastMap && isLastMap(lastMap.do) && lastMap.do, warnFocus,
      state && state.devices && state.devices.length, curMap && curMap.controls]);
    if (sig === tableSig) { revealRow(); return; }   // nothing to repaint, but a pending reveal still owes its scroll
    tableSig = sig;
    const host = $id("mdTable"); host.innerHTML = "";
    if (!catalog || !catalog.length) return;
    if (!curFile) { host.appendChild(el("div", "mdNoDev", state && state.devices.length ? "Enable a device above to start mapping." : "")).style.margin = "14px 16px"; return; }
    const flt = filterText.trim().toLowerCase();
    const kb = isKbPort(selPort);
    renderUnknown(host);   // first, and never filtered away: it is the only route to removing one
    let any = false;
    const deckGroups = groups.filter((g) => /^Deck \d+$/.test(g));
    // Global sits at the top of the list; every other group keeps its natural order (sort is stable).
    const shown = groups.filter((g) => { const m = /^Deck (\d+)$/.exec(g); return !m || +m[1] <= deckShow; })
      .sort((a, b) => (a === "Global" ? -1 : 0) - (b === "Global" ? -1 : 0));
    for (const g of shown) {
      const items = catalog.filter((a) => {
        if (a.group !== g) return false;
        // keyboard: encoder actions are mappable (step+/step-), no shift layer, hotcue clear rows shown. MIDI: hidden rows stay hidden.
        if (kb && a.id === "shift") return false;
        if (a.hidden && !(kb && /\.clear$/.test(a.id))) return false;
        if (boundOnly && !(boundCtl(a.id, false) || boundCtl(a.id, true))) return false;
        const dm = /^library\.load\.deck(\d+)$/.exec(a.id);         // load-to-deck rows follow the shown deck count
        if (dm && +dm[1] > deckShow && !flt) return false;
        return !flt || a.label.toLowerCase().includes(flt) || a.id.includes(flt) || g.toLowerCase().includes(flt);
      });
      if (!items.length) continue;
      any = true;
      const sec = el("div", "mdSection");
      const boundN = items.filter((a) => boundCtl(a.id, false) || boundCtl(a.id, true)).length;
      const open = flt ? true : (secOpen[g] !== undefined ? !!secOpen[g] : g === "Deck 1" || g === "Library" || g === "Global");
      const head = el("div", "mdSecHead");
      head.innerHTML = `<span class="mdSecArrow">${open ? "▾" : "▸"}</span><span class="mdSecTitle">${esc(g)}</span><span class="mdSecCount">${boundN ? boundN + " bound" : ""}</span>`;
      head.onclick = () => { secOpen[g] = !open; saveSecOpen(); renderTable(); };
      sec.appendChild(head);
      if (open) for (const a of items) sec.appendChild(renderRow(a));
      host.appendChild(sec);
    }
    if (!any) host.appendChild(el("div", "mdNoDev", boundOnly && !flt
      ? "Nothing mapped yet on this device. Turn Bound only off to see every action, or press Map on screen."
      : (boundOnly ? "No bound action matches that search." : "No action matches that search."))).style.margin = "14px 16px";
    const b2 = $id("mdBar2");
    const cnt = b2 && b2.querySelector && b2.querySelector(".mdCount");
    if (cnt) {
      const total = host.querySelectorAll(".mdRow").length;
      cnt.textContent = (flt || boundOnly) ? `${total} action${total === 1 ? "" : "s"}` : "";
    }
    if (deckGroups.length > 1 && !flt) {
      const setDeckShow = (n) => { deckShow = Math.max(1, Math.min(deckGroups.length, n)); try { uiPrefs.set("midiDecksShown", String(deckShow)); } catch {} renderTable(); };
      const wrap = el("div", "mdDeckCtl");
      if (deckShow > 1) { const less = el("button", "mdBtn", "Fewer decks"); less.dataset.hint = "Fewer decks - hide the highest-numbered deck sections"; less.onclick = () => setDeckShow(deckShow - 4); wrap.appendChild(less); }
      if (deckShow < deckGroups.length) { const more = el("button", "mdBtn", "More decks"); more.dataset.hint = "More decks - reveal more deck sections to map"; more.onclick = () => setDeckShow(deckShow + 4); wrap.appendChild(more); }
      wrap.appendChild(el("span", "mdDeckCtlLbl", `${deckShow} of ${deckGroups.length} decks shown`));
      host.appendChild(wrap);
    }
    revealRow();
  }

  // Bindings to action ids this build lacks (the compile skips them): listed at the top with their own unbind.
  function unknownBindings() {
    if (!catById || !curMap) return [];
    const out = [];
    for (const c of curMap.controls || []) {
      if (!c || typeof c !== "object" || !c.in) continue;
      for (const shift of [false, true]) {
        const id = shift ? c.shift && c.shift.do : c.do;
        if (!id || id === "none" || id === "shift" || catById[id]) continue;
        out.push({ ctl: c, shift, id: String(id) });
      }
    }
    return out;
  }
  function renderUnknown(host) {
    const list = unknownBindings();
    if (!list.length) return;
    const sec = el("div", "mdSection");
    sec.appendChild(el("div", "mdSecHead unkHead",
      `<span class="mdSecArrow">!</span><span class="mdSecTitle">Unknown bindings</span><span class="mdSecCount">${list.length} not in this version - unbind to clear</span>`));
    for (const u of list) {
      const row = el("div", "mdRow unk");
      row.appendChild(el("span", "lab", esc(u.id)));
      const wrap = el("span", "mdChips");
      const chip = el("span", "mdChip");
      chip.dataset.hint = "This map binds an action this build does not have - it is ignored";
      chip.appendChild(el("span", null, esc(chipLabel(u.ctl.in, u.shift))));
      const x = el("span", "x", "\u00d7");
      x.dataset.hint = "Unbind - remove this binding";
      x.onclick = (e) => {
        e.stopPropagation();
        send({ t: "midi.unbind", file: curFile, in: u.ctl.in, do: u.id, shift: u.shift });
        setTimeout(refetchMap, 120);
      };
      chip.appendChild(x);
      wrap.appendChild(chip);
      row.appendChild(wrap);
      sec.appendChild(row);
    }
    host.appendChild(sec);
  }

  function renderRow(a) {
    const kb = isKbPort(selPort);
    const row = el("div", "mdRow");
    row.dataset.act = a.id;                     // how a reveal finds the row (last-mapped, or a clicked warning)
    const base = boundCtl(a.id, false), shift = kb ? null : boundCtl(a.id, true);
    if (base || shift) row.classList.add("bound");
    // the mark stays until something else is learned
    if (isLastMap(a.id)) { row.classList.add("lastmap"); row.dataset.hint = "The last control you mapped"; }
    if (warnFocus === a.id) { row.classList.add("warnrow"); row.dataset.hint = "This control is the one the warning is about"; }
    row.appendChild(el("span", "lab", esc(a.label)));
    row.appendChild(chipCell(a, false, base));
    if (!kb) row.appendChild(chipCell(a, true, shift));   // key chords carry Shift in the chord - no separate layer column
    row.appendChild(optsCell(a, base, shift));
    if (!kb) row.appendChild(ledCell(a, base, shift));    // keys have no LEDs
    return row;   // to (re)learn a row, click its Binding chip - the redundant per-row Learn button was removed
  }
  function chipCell(a, shiftLayer, ctl) {
    const kb = isKbPort(selPort);
    const wrap = el("span", "mdChips");
    if (ctl) {
      // every binding gets a chip; multi-size actions tag each chip with its bars
      const all = boundAll(a.id, shiftLayer);
      const multi = all.length > 1 && a.params.includes("bars");
      for (const c of all) {
        const src = shiftLayer ? { ...c, ...c.shift } : c;
        const tag = multi ? `<span class="s">${esc(barsLabel(CLAMP_BARS(src.bars, a.barsDefault)))}</span>` : "";
        const chip = el("span", "mdChip" + (kb ? " kbc" : ""), `<span>${esc(chipLabel(c.in, shiftLayer))}</span>${tag}<span class="x" data-hint="Unbind - remove this binding">×</span>`);
        chip.dataset.hint = (kb ? "Key - click to press a different key combination" : "Binding - click to re-learn")
          + (multi ? ` (${barsLabel(CLAMP_BARS(src.bars, a.barsDefault))} bars)` : "");
        // `in` scopes the unbind to THIS chip (actions bound to several controls).
        chip.querySelector(".x").onclick = (e) => { e.stopPropagation(); send({ t: "midi.unbind", file: curFile, in: c.in, do: a.id, shift: shiftLayer, ...(multi ? { bars: CLAMP_BARS(src.bars, a.barsDefault) } : {}) }); setTimeout(refetchMap, 120); };
        chip.onclick = () => armRowLearn(a.id, shiftLayer, chip, a.params.includes("bars") ? { bars: CLAMP_BARS(src.bars, a.barsDefault) } : null);
        if (pendingLearn && pendingLearn.do === a.id && pendingLearn.shift === shiftLayer) chip.classList.add("waiting");
        wrap.appendChild(chip);
      }
    } else {
      const clears = shiftLayer && a.shiftClears;   // hot cues clear on Shift by default - shown here, overridable by binding
      const chip = el("span", "mdChip empty" + (clears ? " builtin" : ""), clears ? "shift: clear" : (shiftLayer ? "+ shift" : (kb ? "+ key" : "+ learn")));
      chip.dataset.hint = clears ? "Shift clears this hot cue by default - click to bind a different action to the Shift layer instead"
        : (shiftLayer ? "Shift binding - bind this action under the Shift layer"
          : (kb ? "Key - click, then press the key combination (modifiers welcome)" : "Binding - click, then touch a control on your device"));
      chip.onclick = () => armRowLearn(a.id, shiftLayer, chip);
      if (pendingLearn && pendingLearn.do === a.id && pendingLearn.shift === shiftLayer) { chip.classList.add("waiting"); chip.textContent = kb ? "press keys..." : "waiting..."; }
      wrap.appendChild(chip);
    }
    return wrap;
  }
  function optsCell(a, baseCtl, shiftCtl) {
    const ctl = baseCtl || shiftCtl;          // edits the base layer; a shift-only binding is editable too
    const layer = !baseCtl && !!shiftCtl;
    const box = el("span", "mdOpts" + (ctl ? "" : " dis"));
    const o = optsOf(a.id, layer);
    // A BEHAVIOR EDIT RETIRES THE MESSAGE that asked for it (the server retires its runtime warnings too: forgetRuntimeWarnings).
    const commit = (patch) => { if (!ctl) return; clearReport(); send({ t: "midi.bind", file: curFile, in: ctl.in, do: a.id, shift: layer, ...optsOf(a.id, layer), ...patch }); setTimeout(refetchMap, 120); };
    const mkSel = (opts, val, hint, onch) => { const s = el("select"); for (const [v, l] of opts) s.appendChild(new Option(l, v)); s.value = val; s.dataset.hint = hint; s.onchange = () => onch(s.value); box.appendChild(s); return s; };
    const mkNum = (val, ph, hint, onch, step) => { const n = el("input"); n.type = "number"; n.step = step || "any"; n.value = val != null ? val : ""; n.placeholder = ph; n.dataset.hint = hint; n.addEventListener("keydown", (e) => e.stopPropagation()); n.onchange = () => onch(n.value === "" ? null : +n.value); box.appendChild(n); return n; };
    if (isKbPort(selPort)) {
      // keyboard behaviors: buttons drop "Latching"; knob/fader targets get step / set / toggle.
      if (a.kind === "button") {
        if (!a.repeat && a.holdable)
          mkSel([["press", "Momentary"], ["hold", "Hold"]], o.mode === "hold" ? "hold" : "press",
            "Key behavior - Momentary fires on the press; Hold stays engaged while the key is held",
            (v) => commit({ mode: v === "press" ? null : v }));
        if (a.params.includes("bars") && boundAll(a.id, layer).length < 2)   // several sizes bound -> each chip carries its own
          mkSel(BARS_OPTS.map((b) => [String(b), barsLabel(b) + " bar" + (b === 1 ? "" : "s")]), String(o.bars != null ? o.bars : (a.barsDefault || 4)), "Size - bars", (v) => commit({ bars: +v }));
        if (a.params.includes("step")) {
          if (/^tempo\./.test(a.id)) mkNum(o.step, "0.1", "Step - BPM per press (holding the key repeats)", (v) => commit({ step: v }), "0.05");
          else if (/^ui\.zoom/.test(a.id)) mkNum(o.step, "12", ZOOM_STEP_HINT, (v) => commit({ step: v }), "1");
          else mkNum(o.step, "0.02", "Step - beats per pulse while held", (v) => commit({ step: v }), "0.005");
        }
        if (a.params.includes("q")) mkSel(QUANTS, o.q || "q_bar", "Quantize value to set", (v) => commit({ q: v }));
        if (a.keyRepeat) box.appendChild(el("span", "mdKbNote", "hold repeats"));
      } else if (a.kind === "knob") {
        const km = ["step+", "step-", "set", "toggle"].includes(o.mode) ? o.mode : "step+";
        mkSel([["step+", "Step up"], ["step-", "Step down"], ["set", "Set value"], ["toggle", "Toggle two values"]], km,
          "Key action - nudge the control up/down a step, jump it to a set value, or alternate between two values",
          (v) => commit({ mode: v }));
        if (km === "step+" || km === "step-")
          mkNum(o.step, "2", "Step - % of the control's travel per press (holding the key repeats)", (v) => commit({ step: v }), "0.5");
        if (km === "set")
          mkNum(o.to, "100", "Value - where the key puts the control, % of its travel (volume: 91% = 0 dB)", (v) => commit({ to: v }), "1");
        if (km === "toggle") {
          mkNum(o.to, "100", "First value (%) - the key alternates between this and the second value", (v) => commit({ to: v }), "1");
          mkNum(o.alt, "0", "Second value (%)", (v) => commit({ alt: v }), "1");
        }
        if (a.params.includes("min")) {   // the key's % values ride this range (tempo.set BPM, ui.zoom.set px per beat)
          const zoomy = a.id === "ui.zoom.set";
          mkNum(o.min, zoomy ? "8" : "60", zoomy ? "Range low (px per beat)" : "Range low (BPM)", (v) => commit({ min: v }));
          mkNum(o.max, zoomy ? "280" : "200", zoomy ? "Range high (px per beat)" : "Range high (BPM)", (v) => commit({ max: v }));
        }
      } else if (a.kind === "relative") {
        // encoder target on a key: each press = one signed tick (holding repeats); step scales the tick
        mkSel([["step+", "Step up"], ["step-", "Step down"]], o.mode === "step-" ? "step-" : "step+",
          "Key action - step the value up or down on each press (holding the key repeats)",
          (v) => commit({ mode: v }));
        if (a.params.includes("step")) {
          if (/^tempo\./.test(a.id)) mkNum(o.step, a.id === "tempo.coarse" ? "1" : a.id === "tempo.fine" ? "0.02" : "0.1", "Step - BPM per press (holding the key repeats)", (v) => commit({ step: v }), "0.05");
          else if (a.id === "library.scroll") mkNum(o.step, "1", "Step - rows per press", (v) => commit({ step: v }), "1");
          else if (/^ui\.zoom/.test(a.id)) mkNum(o.step, "12", ZOOM_STEP_HINT, (v) => commit({ step: v }), "1");
          else mkNum(o.step, "0.02", "Step - amount per press", (v) => commit({ step: v }), "0.005");
        }
        box.appendChild(el("span", "mdKbNote", "hold repeats"));
      }
      return box;
    }
    if (a.kind === "button") {
      if (!a.repeat && a.id !== "shift") {   // auto-repeat buttons are inherently held; shift is forced to "hold" by compileBinding
        const modeOpts = a.holdable
          ? [["press", "Momentary"], ["latching", "Latching"], ["hold", "Hold"]]
          : [["press", "Momentary"], ["latching", "Latching"]];
        const curMode = o.mode === "hold" ? "hold" : o.mode === "latching" ? "latching" : "press";
        mkSel(modeOpts, curMode,
          "Button type - Momentary fires once per press; Latching suits on/off buttons that send on then off on alternate presses (fires every press); Hold is active only while held",
          (v) => commit({ mode: v === "press" ? null : v }));
      }
      if (a.params.includes("bars") && boundAll(a.id, layer).length < 2)   // several sizes bound -> each chip carries its own
        mkSel(BARS_OPTS.map((b) => [String(b), barsLabel(b) + " bar" + (b === 1 ? "" : "s")]), String(o.bars != null ? o.bars : (a.barsDefault || 4)), "Size - bars", (v) => commit({ bars: +v }));
      if (a.params.includes("bend"))
        mkNum(o.bend, "4", "Bend - % of playback speed while the button is held, the way a CDJ's bend buttons work (4% is the usual range). Tempo-independent: the phase shift per second scales with the track.", (v) => commit({ bend: v }), "0.5");
      if (a.params.includes("step")) {
        if (/^tempo\./.test(a.id)) mkNum(o.step, /bend/.test(a.id) ? "2" : "0.1", "Step - BPM per pulse (holding repeats)", (v) => commit({ step: v }), "0.1");
        else if (/^ui\.zoom/.test(a.id)) mkNum(o.step, "12", ZOOM_STEP_HINT, (v) => commit({ step: v }), "1");
        else mkNum(o.step, "0.02", "Step - amount per pulse", (v) => commit({ step: v }), "0.005");
      }
      if (a.params.includes("q")) mkSel(QUANTS, o.q || "q_bar", "Quantize value to set", (v) => commit({ q: v }));
    } else if (a.kind === "knob") {
      mkSel([["abs", "Absolute"], ["pickup", "Absolute + pickup"], ["rel.twos", "Encoder 2s comp"], ["rel.offset", "Encoder offset"], ["rel.signed", "Encoder signed"]],
        o.pickup ? "pickup" : (o.mode || "abs"),
        "Mode - absolute knob, soft pickup, or endless encoder type",
        (v) => commit(v === "pickup" ? { mode: null, pickup: true } : { mode: v === "abs" ? null : v, pickup: null }));
      if (a.params.includes("min")) {   // the ENDS of the control's travel, in the action's own unit: tempo.set BPM, ui.zoom.set px per beat
        const zoomy = a.id === "ui.zoom.set";
        mkNum(o.min, zoomy ? "8" : "60", zoomy ? "Range low (px per beat) - the zoom at the bottom of the fader. Set it above the high end to invert, like Live." : "Range low (BPM)", (v) => commit({ min: v }));
        mkNum(o.max, zoomy ? "280" : "200", zoomy ? "Range high (px per beat) - the zoom at the top of the fader. The travel is geometric, so the middle of the throw is the geometric middle of the range." : "Range high (BPM)", (v) => commit({ max: v }));
      } else if (a.mixer) {           // mixer knobs ONLY: Min/Max as % of the throw (quant.knob has no range)
        mkNum(o.min, "0", "Min - low end of the control's travel (%) - set Min above Max to invert, like Live", (v) => commit({ min: v }), "1");
        mkNum(o.max, "100", "Max - high end of the control's travel (%)", (v) => commit({ max: v }), "1");
      }
      if (a.params.includes("lock")) {   // deckN.seek - the needle-lock gate
        const lk = el("label", "ck"); lk.innerHTML = `<input type="checkbox" ${o.lock !== false ? "checked" : ""}> lock while playing`;
        lk.dataset.hint = "Needle lock - ignore this control while the deck is playing, so an accidental touch can't drop the needle mid-set. Uncheck to allow seeking a playing deck (or put an unlocked copy on the shift layer).";
        lk.querySelector("input").onchange = (e) => commit({ lock: e.target.checked ? null : false }); box.appendChild(lk);
      }
      // 14-bit: the paired LSB CC, filled by learn only from an observed pair (never inferred from the CC number).
      mkNum(o.lsb, "-", "14-bit LSB - the CC carrying the low 7 bits of this control (Pioneer faders: this control's CC + 32). Blank = plain 7-bit. Wrong value falls back to 7-bit rather than dying.", (v) => commit({ lsb: v }), "1");
      const inv = el("label", "ck"); inv.innerHTML = `<input type="checkbox" ${o.invert ? "checked" : ""}> invert`;
      inv.dataset.hint = "Invert - reverse the control's direction";
      inv.querySelector("input").onchange = (e) => commit({ invert: e.target.checked || null }); box.appendChild(inv);
    } else if (a.kind === "relative") {
      mkSel([["rel.twos", "Encoder 2s comp"], ["rel.offset", "Encoder offset"], ["rel.signed", "Encoder signed"]], o.mode || "rel.twos", "Encoder type - how the encoder counts. Jog wheels/platters are almost always Encoder offset (Pioneer, Denon MC6000); Denon MC4000/MC7000 jogs are 2s comp. Wrong choice = runs away and/or goes backwards.", (v) => commit({ mode: v }));
      if (a.params.includes("ticksPerRev")) {   // deckN.jog / tempo.bend - calibrate to the physical wheel
        mkNum(o.ticksPerRev, "720", "Ticks per revolution - your platter's resolution. One revolution then moves one revolution of a 33 1/3 rpm record (1.8s) at any tempo. DDJ-400/SB2/SB3 720, DDJ-SX 2048, Denon MC7000 894, MC4000 605, MC6000MK2 600. Too high = jog feels sluggish, too low = it flies.", (v) => commit({ ticksPerRev: v }), "10");
        if (a.id === "tempo.bend")
          mkNum(o.sens, "0.25", "Sensitivity - how hard the spin bends the tempo. At 0.25, full vinyl speed = +25% tempo; a gentle rim nudge is a few percent (CDJ feel).", (v) => commit({ sens: v }), "0.05");
        else
          mkNum(o.sens, "1", "Sensitivity - multiplies the whole thing. 1 = vinyl-accurate. Real gear puts fast-search on shift+jog: bind the shifted jog CC with sens 20.", (v) => commit({ sens: v }), "0.5");
        mkNum(o.rpm, "33.333", "Record speed (rpm) of the imaginary platter - 33.333 or 45. Only changes sensitivity (45 is 1.35x faster).", (v) => commit({ rpm: v }), "1");
      }
      if (a.params.includes("step")) {
        if (a.id === "library.scroll") {
          // Sensitivity reads as "one row per N ticks" (useful values are below 1 on smooth encoders); the file keeps rows-per-tick; off-ladder values show as "Custom".
          const opts = [["", "1 row per tick (detented)"], ["0.5", "1 row per 2 ticks"], ["0.25", "1 row per 4 ticks"],
            ["0.2", "1 row per 5 ticks"], ["0.1", "1 row per 10 ticks"], ["0.05", "1 row per 20 ticks"]];
          // mirror the registry's guard (finite and > 0, else 1): an ignored value is not shown as Custom
          const sv = +o.step;
          const cur = o.step == null || !isFinite(sv) || sv <= 0 || sv === 1 ? "" : String(sv);
          if (cur && !opts.some(([v]) => v === cur)) opts.push([cur, "Custom (" + cur + " rows per tick)"]);
          mkSel(opts, cur,
            "Sensitivity - how far the list moves per encoder tick. Detented encoders (one click per tick) want the first; a smooth endless encoder sends many ticks per turn, so pick a slower one until browsing feels like one song at a time.",
            (v) => commit({ step: v === "" ? null : +v }));
        } else if (/\.search$/.test(a.id))
          mkSel([["", "Follow SNAP"], ["0.25", "1/4 beat"], ["0.5", "1/2 beat"], ["1", "1 beat"], ["2", "2 beats"], ["4", "1 bar"], ["8", "2 bars"], ["16", "4 bars"], ["32", "8 bars"]],
            o.step != null ? String(o.step) : "",
            "Step per click. Follow SNAP (the default) uses the launch grid, so every stop is a position you can actually launch from - at SNAP 1 Bar one click is one bar. The fixed sizes assume 4/4.",
            (v) => commit({ step: v === "" ? null : +v }));
        else if (/\.nudge$/.test(a.id))
          mkNum(o.step, "5", "Step - MILLISECONDS of audio per detent. A nudge is a phase trim, so it is measured the way you hear it. Under ~10ms per step is inaudible; 50ms is a plainly audible skip. (A value of 0.5 or less is read as the old beats-per-tick unit.)", (v) => commit({ step: v }), "1");
        else if (/^tempo\./.test(a.id))
          // placeholders ARE the engine's defaults (midi-actions.js); this branch draws the encoder one
          mkNum(o.step, a.id === "tempo.fine" ? "0.02" : a.id === "tempo.coarse" ? "1" : "0.01", "Step - BPM per encoder tick", (v) => commit({ step: v }), "0.01");
        else if (/^ui\.zoom/.test(a.id))
          mkNum(o.step, "12", ZOOM_STEP_HINT, (v) => commit({ step: v }), "1");
        else
          mkNum(o.step, "0.02", "Step - amount per encoder tick", (v) => commit({ step: v }), "0.005");
      }
      if (a.params.includes("accel"))
        mkNum(o.accel, "1", "Acceleration - 1 (default) keeps every detent the same size, which is what makes a nudge aimable. Raise it (2-4) only for a low-resolution encoder that cannot cover enough ground: a fast turn then scales up to this multiple.", (v) => commit({ accel: v }), "0.5");
      const inv = el("label", "ck"); inv.innerHTML = `<input type="checkbox" ${o.invert ? "checked" : ""}> invert`;
      inv.dataset.hint = "Invert - reverse the encoder's direction";
      inv.querySelector("input").onchange = (e) => commit({ invert: e.target.checked || null }); box.appendChild(inv);
    }
    return box;
  }
  // Mirrors the server's LED_OFF_SCALAR: "led": 0 reads as off on both sides.
  const LED_OFF_VALS = new Set([false, 0, "0", "off", "false", "no"]);
  const ledKind = (v) => (v === undefined || v === null ? "auto"
    : typeof v === "object" ? "custom"
    : LED_OFF_VALS.has(typeof v === "string" ? v.trim().toLowerCase() : v) ? "off" : "auto");
  function ledCell(a, baseCtl, shiftCtl) {
    const ctl = baseCtl || shiftCtl;
    const layer = !baseCtl && !!shiftCtl;
    const box = el("span", "mdOpts" + (ctl ? "" : " dis"));
    if (!a.hasLed) { box.textContent = "-"; box.style.color = "#3a4152"; return box; }
    const o = optsOf(a.id, layer);
    const kind = ledKind(o.led);
    const s = el("select");
    s.appendChild(new Option("Auto", "auto")); s.appendChild(new Option("Off", "off"));
    // A hand-written led BLOCK ({out,on,off}) shows as its own option; re-selecting it does nothing (Auto used to delete it).
    if (kind === "custom") s.appendChild(new Option("Custom (from file)", "custom"));
    s.value = kind;
    s.dataset.hint = kind === "custom"
      ? "LED - this control has a custom led block in the mapping file (its own address and/or on/off bytes). It is kept as written; choosing Auto or Off REPLACES it."
      : "LED - light the control from the app's state (echoes to the same address). Hand-written led blocks show as Custom.";
    s.onchange = () => {
      if (!ctl || s.value === "custom") return;   // "Custom" is inert: selecting it must never rewrite the file's own block
      send({ t: "midi.bind", file: curFile, in: ctl.in, do: a.id, shift: layer, ...optsOf(a.id, layer), led: s.value === "off" ? false : null });
      setTimeout(refetchMap, 120);
    };
    box.appendChild(s);
    return box;
  }

  // ONE reporting seam for binds: the panel's foot AND, in mapping mode, the pill's warn row (the panel is hidden there). Sticky until the next arm.
  // extra: { actions: [{label, hint, fn, primary}], note, ask } render into whichever surface is up.
  let footMsg = null;   // { msg, cls, actions?, note?, ask? }
  function report(msg, cls, extra) {
    footMsg = msg == null ? null : { msg: String(msg), cls: cls || "", ...(extra || null) };
    if (panelOpen) renderFoot();
    const w = $id("mdPillWarn");
    if (w) {
      const show = !!(footMsg && (cls === "warn" || cls === "err" || footMsg.actions)) && learnMode;
      w.hidden = !show;
      w.className = show && cls === "err" ? "err" : "";
      w.textContent = show ? footMsg.msg : "";
      if (show && footMsg.actions) w.appendChild(actionRow(footMsg));
      if (!pill.hidden) placePill();   // the pill grew/shrank by a row - keep it centred
    }
  }
  function actionRow(fm) {
    const row = el("div", "mdAsk");
    for (const a of fm.actions) {
      const b = el("button", "mdBtn" + (a.primary ? " on" : ""));
      b.textContent = a.label;
      if (a.hint) b.dataset.hint = a.hint;
      b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); a.fn(); };
      row.appendChild(b);
    }
    if (fm.note) row.appendChild(el("span", "mdAskNote", esc(fm.note)));
    return row;
  }
  const clearReport = () => { if (footMsg) report(null); else { const w = $id("mdPillWarn"); if (w && !w.hidden) { w.hidden = true; w.textContent = ""; } } };
  // The foot: what just happened, what the hovered thing does, what is wrong with this mapping. A message with BUTTONS outranks a hover; a plain one yields and returns.
  function renderFoot() {
    const f = $id("mdFoot");
    if (!f) return;
    const d = device(selPort);
    const warns = (d && d.warnings) || [];
    const asks = !!(footMsg && footMsg.actions);
    const line = footMsg && (asks || !hoverHint) ? `<span class="mdMsg ${footMsg.cls}">${esc(footMsg.msg)}</span>`
      : hoverHint ? `<span class="mdHintTxt">${esc(hoverHint)}</span>`
      // Mapping is modal (hardware is monitored, not dispatched): say it.
      : (state && state.muted ? `<span class="mdRest">Controls are paused while mapping is open</span>` : "");
    const bits = [];
    if (isBuiltin()) bits.push(`<span class="warn">built-in (read-only) - Duplicate to edit</span>`);
    // All warnings are reachable: the count opens the full list.
    if (warns.length) bits.push(`<span class="warn mdWarnMore" data-hint="Click to list every warning for this mapping">${warns.length} warning${warns.length === 1 ? "" : "s"}: ${esc(warns[0])}${warns.length > 1 ? " ..." : ""}</span>`);
    if (state && state.shift) bits.push(`<span class="mdShift">SHIFT held</span>`);
    f.innerHTML = line + `<span class="mdSpacer"></span>`
      + bits.join('<span style="color:#2a3140"> · </span>')
      + (warnsOpen && warns.length ? `<div class="mdWarnList">${warns.map((w) => {
        const act = warnTarget(w);   // a warning that names a control is a LINK to the row that fixes it
        return `<div class="mdWarnRow${act ? " go" : ""}"${act ? ` data-act="${esc(act)}" data-hint="Show this control in the table"` : ""}>${esc(w)}</div>`;
      }).join("")}</div>` : "");
    f.classList.toggle("asking", asks);   // only a question is allowed to grow the foot (its buttons need a row)
    if (asks) f.insertBefore(actionRow(footMsg), f.firstChild.nextSibling);   // right under the message it belongs to
    const more = f.querySelector(".mdWarnMore");
    if (more) more.onclick = () => { warnsOpen = !warnsOpen; renderFoot(); };
    for (const rowEl of f.querySelectorAll(".mdWarnRow.go"))
      rowEl.onclick = () => {
        const act = rowEl.dataset.act;
        // A FILTER THAT HIDES THE ANSWER IS DROPPED (only when it really would, the renderTable test).
        const flt = filterText.trim().toLowerCase(), a = catById && catById[act];
        if (flt && a && !(a.label.toLowerCase().includes(flt) || a.id.includes(flt) || a.group.toLowerCase().includes(flt))) {
          filterText = ""; barSig = null; renderBar();   // the filter box is outside barSig: force a repaint
        }
        warnFocus = act; revealDo = act;
        renderTable();
      };
  }
  // Which control a warning is about: parse fmtIn()'s display address back to a raw input and let the MAPPING say what it binds (never the quoted id).
  // Warnings with no address stay plain text.
  function warnTarget(text) {
    const s = String(text || "");
    // \b after the number ("CC 33" is never CC 3); the chord stops at the colon
    const m = /^CH(\d{1,2}) (CC|Note) (\d{1,3})\b/.exec(s) || /^Key ([^\s:]+)/.exec(s);
    if (!m || !mapIndex) return null;
    const slot = mapIndex.byIn.get(canonIn(m.length === 4 ? `ch${+m[1]}.${m[2].toLowerCase()}.${+m[3]}` : `key.${m[1]}`));
    if (!slot) return null;
    const doId = (slot.base && slot.base.do) || (slot.shift && slot.shift.shift && slot.shift.shift.do) || null;
    return doId && doId !== "none" && catById && catById[doId] ? doId : null;
  }
  let warnsOpen = false;
  var hoverHint = null;   // the hint under the cursor inside the panel (see the mouseover seam above)
  const foot = (m, c) => report(m, c);

  // ---------- monitor ----------
  function onMonitor(events) {
    // device activity blips refresh even when the monitor pane is hidden
    if (state && state.devices) for (const e of events) { const d = state.devices.find((x) => x.name === e.port); if (d) d.lastInAt = Date.now(); }
    if (panelOpen) renderDevices();
    if (!monitorOn || !panelOpen) return;
    const host = $id("mdMonitor");
    for (const e of events) {
      const ln = el("div", "ln");
      if (e.kind === "key") ln.innerHTML = `<b>${esc(chordDisp("key." + e.key))}</b> ${e.down ? "(down)" : "(up)"} <span class="p">· Keyboard</span>`;
      else ln.innerHTML = `<b>CH${e.ch} ${e.kind === "note" ? "Note" : "CC"} ${e.num}</b> = ${e.val}${e.kind === "note" ? (e.down ? " (down)" : " (up)") : ""} <span class="p">· ${esc(e.port)}</span>`;
      host.prepend(ln);
    }
    while (host.childElementCount > 40) host.removeChild(host.lastChild);
  }

  // ---------- learn (rows + chips) ----------
  function armRowLearn(doId, shiftLayer, elRef, opts) {
    if (!deviceReady()) { foot(isKbPort(selPort) ? "Turn the keyboard on (and give it a mapping) before learning." : "Enable a device (and give it a mapping) before learning.", "warn"); return; }
    if (isBuiltin()) { foot("This mapping is built-in - Duplicate it first, then learn.", "warn"); return; }
    if (pendingLearn && pendingLearn.do === doId && pendingLearn.shift === shiftLayer) { cancelRowLearn(); return; }
    pendingLearn = { do: doId, shift: shiftLayer, opts: opts || null };   // opts: e.g. the bars of the chip being re-learned (keeps its size)
    pendingConfirm = null;
    // Learn is one global arm: tag ours to tell "mine" from "expired" or "another window armed".
    pendingLearn.id = "L" + (++learnSeq) + "-" + winId;
    // A KEYBOARD arm still arms the SERVER: the arm is what mutes hardware dispatch.
    send({ t: "midi.learn", arm: true, port: selPort, id: pendingLearn.id });
    if (isKbPort(selPort)) {
      kbWait = "row";   // the next chord binds (client-side capture)
      renderTable();
      foot(`Press keys for "${(catById[doId] || {}).label || doId}" - Esc cancels, Delete clears`, "");
      return;
    }
    renderTable();
    foot(`Waiting for MIDI... touch the control for "${(catById[doId] || {}).label || doId}"${shiftLayer ? " (shift layer)" : ""} - Esc to cancel`, "");
  }
  let learnSeq = 0;
  const winId = Math.random().toString(36).slice(2, 8);
  function cancelRowLearn() { cancelLearnWait(); }   // one cancel for both surfaces (the pill bits are no-ops with the pill hidden)
  var CONFIRM_GAP_MS = 600;   // a stream's tail lands ~260-400 ms after the first capture
  function onLearned(m) {
    let pl = pendingLearn;
    if (!pl) return;
    if (pl.id && m.id && m.id !== pl.id) return;   // another window's learn (midi.learned is broadcast to all)
    if (pl.press && m.suggest && ["button", "cc-button", "key"].includes(m.suggest.kind)) pl = { ...pl, do: pl.press };   // a press on a target that learns both halves of a knob
    const def = catById[pl.do];
    if (!def) return;
    // RELAXED: bind WHATEVER was touched; Behavior decides how it is read. A different action on the same input+layer -> ask (Replace, or touch again).
    const isKey = m.suggest && m.suggest.kind === "key";
    const slot = mapIndex && mapIndex.byIn.get(canonIn(m.in));   // canonicalize like the server so an equivalent chord is found
    const prev = slot && (pl.shift ? slot.shift : slot.base);
    const prevDo = prev ? (pl.shift ? prev.shift.do : prev.do) : null;
    if (prevDo && prevDo !== pl.do) {
      const pc = pendingConfirm;
      const same = !!(pc && pc.in === m.in && pc.do === pl.do && pc.shift === pl.shift);
      // THE SAME GESTURE MUST NOT CONFIRM ITSELF: a CC stream's tail arrives after the capture ends, so a confirming touch must START after a quiet gap.
      // Notes and keys are discrete: no gap needed.
      const tooSoon = same && /\.cc\.\d+$/.test(String(m.in)) && Date.now() - pc.at < CONFIRM_GAP_MS;
      if (!same || tooSoon) { askReplace(m, pl, prevDo, isKey); return; }
    }
    commitLearn(m, { do: pl.do, shift: pl.shift, opts: pl.opts, id: pl.id }, prevDo, isKey, def);
  }
  // The replace question stands on its own (everything to bind is captured); only "touch it again" needs the arm.
  function askReplace(m, pl, prevDo, isKey) {
    const prevLabel = (catById[prevDo] || {}).label || prevDo;
    const newLabel = (catById[pl.do] || {}).label || pl.do;
    const where = chipLabel(m.in, pl.shift);
    pendingConfirm = { in: m.in, do: pl.do, shift: pl.shift, opts: pl.opts, id: pl.id, learned: m, prevDo, isKey, armed: true, at: Date.now() };
    if (isKey) kbWait = learnMode ? "screen" : "row";       // capture one more chord for the confirmation
    // The re-arm MUST carry our id, and `confirmed` resets: the stale learnId-null state in flight otherwise reads as a timeout and kills every replace.
    else { send({ t: "midi.learn", arm: true, port: selPort, id: pl.id || null }); if (pendingLearn) pendingLearn.confirmed = false; }
    showReplaceAsk(where, prevLabel, newLabel);
  }
  function showReplaceAsk(where, prevLabel, newLabel) {
    const pc = pendingConfirm; if (!pc) return;
    report(`${where} already does "${prevLabel}" - replace it with "${newLabel}"?`, "warn", {
      ask: true,
      actions: [
        { label: "Replace", primary: true, hint: `Replace - bind ${where} to "${newLabel}". "${prevLabel}" is left unmapped (you can undo it).`,
          fn: () => { const c = pendingConfirm; if (!c) return; commitLearn(c.learned, c, c.prevDo, c.isKey, catById[c.do]); } },
        { label: "Cancel", hint: "Cancel - keep the binding as it is and pick another control", fn: () => cancelLearnWait() },
      ],
      note: pc.armed ? (pc.isKey ? "or press the keys again" : "or touch it again") : null,
    });
  }
  // The bind: one path for a clean learn, a confirmed second touch and the Replace button.
  function commitLearn(m, pl, prevDo, isKey, def) {
    // Undo needs the whole file as it was (a replace can move the new action off its old control too): a plain PUT of this snapshot.
    const undoSnap = prevDo && prevDo !== pl.do && curMap ? JSON.parse(JSON.stringify(curMap)) : null;
    const undoFile = curFile;
    const opts = { ...optsOf(pl.do, pl.shift), ...(pl.opts || {}) };   // pl.opts: e.g. the bars baked into the clicked pad
    if (isKey) {                                              // a key on a knob/encoder target steps it by default; encoder modes are MIDI-only
      if (def.kind === "knob" && !["step+", "step-", "set", "toggle"].includes(opts.mode)) opts.mode = "step+";
      if (def.kind === "knob") opts.pickup = null;
      if (def.kind === "relative") { if (opts.mode !== "step-") opts.mode = "step+"; opts.pickup = null; }
    }
    else if (def.kind !== "button" && m.suggest && m.suggest.kind === "rel") { opts.mode = m.suggest.mode || "rel.twos"; opts.pickup = null; }
    else if (def.kind === "knob" && m.suggest && m.suggest.kind === "abs" && opts.mode && /^rel\./.test(opts.mode)) opts.mode = null;
    // 14-bit pair (both halves were seen streaming together): bind the MSB and carry the LSB with it.
    if (def.kind === "knob" && m.suggest && m.suggest.kind === "abs14") { opts.lsb = m.suggest.lsb; opts.mode = null; }
    else if (def.kind === "knob") opts.lsb = null;                      // relearning onto plain 7-bit hardware clears a stale pair
    // An ENCODER target with an unrecognised stream: take the detector's best guess and SAY so (never silently rel.twos).
    let guessed = null;
    if (def.kind === "relative" && !isKey && m.suggest && m.suggest.kind !== "rel") {
      opts.mode = m.suggest.relGuess || "rel.offset";
      guessed = opts.mode;
    }
    send({ t: "midi.bind", file: curFile, in: m.in, do: pl.do, shift: pl.shift, ...opts });
    setLastMap(curFile, pl.do, pl.shift);   // ONE bind path, so every route (on-screen learn, a table chip, Replace) leaves the same mark
    // Release the server's arm (our hardware mute) unconditionally.
    send({ t: "midi.learn", arm: false });
    pendingLearn = null; pendingConfirm = null;
    endKbWait();
    const label = (def || {}).label || pl.do;
    const where = chipLabel(m.in, pl.shift);
    // A platter-rate stream bound to a non-jog action: say so at bind time.
    const jogRate = def && def.kind === "relative" && !/\.jog$/.test(def.id) && def.id !== "tempo.bend"
      && m.suggest && m.suggest.rate >= 120 ? m.suggest.rate : null;
    // An ambiguous shape on a KNOB target warns too (an endless encoder learned onto a fader bound silently as Absolute).
    const ambiguous = def.kind === "knob" && !isKey && m.suggest && m.suggest.ambiguous
      && m.suggest.kind !== "abs14" && !/^rel\./.test(opts.mode || "");
    // A REPLACE names the action that lost its control and offers Undo.
    const prevLabel = undoSnap ? ((catById[prevDo] || {}).label || prevDo) : null;
    const undo = undoSnap ? { note: `"${prevLabel}" is now unmapped`, actions: [
      { label: "Undo", hint: `Undo - put ${where} back on "${prevLabel}" and drop this binding`,
        fn: () => restoreMap(undoSnap, undoFile, `${where} is "${prevLabel}" again`) }] } : null;
    // ONE report per bind, through report() so it reaches the pill in mapping mode as well as the panel's foot.
    if (guessed)
      report(`Bound ${where} to "${label}" - could not tell the encoder type, guessed ${guessed === "rel.offset" ? "Encoder offset" : "Encoder 2s comp"}. If it runs away or goes backwards, change Encoder type in Behavior.`, "warn", undo);
    else if (jogRate)
      report(`Bound ${where} to "${label}" - but this control streams like a jog wheel (~${jogRate} msgs/sec). The "Jog wheel / platter" action is calibrated for platters; this one will feel far too sensitive.`, "warn", undo);
    else if (ambiguous)
      report(`Bound ${where} to "${label}" as an absolute knob/fader - the movement could also have been an endless encoder. If it jumps or wraps instead of following the knob, set Mode to an Encoder type in Behavior.`, "warn", undo);
    else
      report(`Bound ${where} to "${label}"${m.suggest && m.suggest.kind === "abs14" ? " (14-bit, high resolution)" : ""}${undoSnap ? ` (replaced "${prevLabel}")` : ""}.`, undoSnap ? "warn" : "", undo);
    setTimeout(refetchMap, 140);
    if (learnMode) flashBadge(m.in, pl.shift);
  }

  // Undo a replace: PUT the whole mapping back; offered only until the next arm.
  async function restoreMap(snap, file, what) {
    if (!snap || !file) return;
    try {
      const r = await fetch(`/api/midi/map?file=${encodeURIComponent(file)}`, { method: "PUT", body: JSON.stringify(snap) }).then((r) => r.json());
      if (r && r.error) { report("Undo failed - " + r.error, "err"); return; }
    } catch (e) { report("Undo failed - " + e.message, "err"); return; }
    if (file === curFile) { curMap = null; refetchMap(); }
    report(`Undone - ${what}.`);
    if (learnMode && !pill.hidden) pillStatus("<b>Undone</b> - next control");
  }

  // ---------- learn mode on the live UI: ONE short pill line; the how-to lives in its data-hint ----------
  function pillStatus(html) { const t = $id("mdPillText"); if (t) t.innerHTML = html; }
  function pillIdle() {
    pillStatus(isKbPort(selPort) ? "click a control, then press keys" : "click a control, then touch " + esc(selPort));
  }
  function renderPillSeg() {
    const kb = isKbPort(selPort);
    $id("mdSegMidi").classList.toggle("on", !kb);
    $id("mdSegKb").classList.toggle("on", kb);
    $id("mdSegMidi").classList.toggle("dis", !readyMidiDevice());
    const kd = kbDevice();
    $id("mdSegKb").classList.toggle("dis", !mappable(kd));
  }
  // The pill's MIDI <-> Keyboard toggle: same mapping mode, different device (and colour).
  function switchMapKind(toKb) {
    if (!learnMode || toKb === isKbPort(selPort)) return;
    cancelLearnWait();
    clearReport();   // the advisory belonged to the other device
    const d = toKb ? kbDevice() : readyMidiDevice();
    if (!mappable(d)) {
      pillStatus(toKb
        ? (d && !d.enabled ? "keyboard is off - turn it on in the Manager" : "keyboard has no editable mapping - see the Manager")
        : "no controller ready - enable one in the Manager");
      return;
    }
    selPort = d.name; curFile = d.mapping; curMap = null; mapIndex = null;
    try { uiPrefs.set("mapKindV1", toKb ? "kb" : "midi"); } catch {}   // next mapping session starts here
    document.querySelectorAll("[data-midi]").forEach((n) => { n.classList.remove("midi-wait", "midi-mapped"); n.removeAttribute("data-midi-chip"); });
    document.body.classList.toggle("midi-kb", toKb);
    refetchMap();   // repaints the chips for the new device when the map arrives
    renderPillSeg();
    pillIdle();
  }
  // Returns whether it actually entered: the caller must not light the header icon over a refusal.
  function enterLearnMode() {
    if (!deviceReady()) return false;
    const kb = isKbPort(selPort);
    try { uiPrefs.set("mapKindV1", kb ? "kb" : "midi"); } catch {}   // remember the kind across sessions
    setLastSurface("stage");
    learnMode = true;
    report(null);   // a fresh mapping session starts with no advisory from the last one
    kbFlushHeld();
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();   // a focused text field would eat the keys a keyboard binding is waiting for
    document.body.classList.remove("shift-cue");   // Shift here = the shift layer; the cue-delete overlay stays out (see onKbDown)
    hidePanel(); panelOpen = false;   // the badges live on the real UI, so the panel steps aside; the icon stays lit
    dressStage();
    document.body.classList.add("midi-learn");   // the stage comes FORWARD: bright rings, labels, crosshair. Layout is unchanged either way.
    pill.hidden = false;
    placePill();
    renderPillSeg();
    pillIdle();
    connect(); send({ t: "midi.hello" });
    syncChips();
    clearInterval(chipTimer);                  // clear any prior interval before reassigning
    chipTimer = setInterval(syncChips, 900);   // rails rebuild on deck changes; keep badges fresh
    // The app acts on pointerdown, and cancelling it skips the click: learn ARMS on pointerdown and swallows every later up/click on a target.
    document.addEventListener("pointerdown", learnIntercept, true);
    document.addEventListener("pointerup", learnIntercept, true);
    document.addEventListener("click", learnIntercept, true);
    return true;
  }
  // ONE RUNG DOWN: mapping mode returns to the Manager over the same stage; leaving the feature is closeAll.
  function exitLearnMode() {
    learnMode = false;
    endKbWait();
    pill.hidden = true;
    clearInterval(chipTimer); chipTimer = 0;
    document.removeEventListener("pointerdown", learnIntercept, true);
    document.removeEventListener("pointerup", learnIntercept, true);
    document.removeEventListener("click", learnIntercept, true);
    document.body.classList.remove("midi-learn");
    document.querySelectorAll("[data-midi].midi-wait").forEach((n) => n.classList.remove("midi-wait"));
    cancelRowLearn();
    openPanel();
  }
  // Cancel just the armed control (Esc, or Cancel on the replace question); map mode keeps running.
  function cancelLearnWait() {
    endKbWait();
    if (!pendingLearn && !pendingConfirm) return;
    const wasAsk = !!pendingConfirm;
    pendingLearn = null; pendingConfirm = null;
    send({ t: "midi.learn", arm: false });
    document.querySelectorAll("[data-midi].midi-wait").forEach((n) => n.classList.remove("midi-wait"));
    if (wasAsk && footMsg && footMsg.ask) clearReport();   // the question is gone; a previous bind's advisory is not ours to wipe
    if (!pill.hidden) pillIdle();
    if (panelOpen) { renderTable(); renderFoot(); }
  }
  // Delete/Backspace while a control is armed -> clear that control's existing binding, then drop out of the wait.
  function deletePendingMapping() {
    const pl = pendingLearn; if (!pl) return;
    const ids = [pl.do].concat(pl.press ? [pl.press] : []).filter((id) => boundCtl(id, pl.shift));   // a knob target clears both halves
    const had = ids.length > 0;
    if (had && curFile) { ids.forEach((id) => send({ t: "midi.unbind", file: curFile, do: id, shift: pl.shift, ...(pl.opts && pl.opts.bars != null ? { bars: pl.opts.bars } : {}) })); setTimeout(refetchMap, 120); }
    cancelLearnWait();
    if (!pill.hidden && had) pillStatus("<b>Cleared</b> - next control");
    if (panelOpen && had) foot("Cleared the binding.");
    setTimeout(syncChips, 200);   // refresh the control's fill/label to "unmapped"
  }
  function learnIntercept(e) {
    const t = e.target && e.target.closest ? e.target.closest("[data-midi]") : null;
    if (!t) return;
    e.preventDefault(); e.stopPropagation();
    if (e.type !== "pointerdown") return;   // pointerup/click on a learn target: swallow only
    const doId = t.getAttribute("data-midi");
    if (!doId || !catById[doId]) return;
    const kb = isKbPort(selPort);
    document.querySelectorAll("[data-midi].midi-wait").forEach((n) => n.classList.remove("midi-wait"));
    t.classList.add("midi-wait");
    clearReport();   // the previous bind's advisory belongs to the previous bind
    let extra = null; try { extra = JSON.parse(t.getAttribute("data-midi-opts") || "null"); } catch {}
    const press = catById[t.getAttribute("data-midi-press")] ? t.getAttribute("data-midi-press") : null;   // a button touched here binds this instead
    pendingLearn = { do: doId, press, shift: kb ? false : !!e.shiftKey, opts: extra || null };   // e.g. a "4 bars" jump pad carries {bars:4} into the binding; key chords have no shift layer
    pendingConfirm = null;
    pendingLearn.id = "L" + (++learnSeq) + "-" + winId;
    send({ t: "midi.learn", arm: true, port: selPort, id: pendingLearn.id });   // keyboard too: the arm is what mutes hardware while "press keys..." is up
    const what = `<b>${esc((catById[doId] || {}).label || doId)}</b>` + (press ? ` or <b>${esc(catById[press].label)}</b>` : "");
    if (kb) {
      kbWait = "screen";
      pillStatus(`${what} - press keys...`);
      return;
    }
    pillStatus(`${what}${e.shiftKey ? " (shift)" : ""} - touch the controller...`);
  }
  function flashBadge(inStr, shiftLayer) {
    document.querySelectorAll("[data-midi].midi-wait").forEach((n) => {
      n.classList.remove("midi-wait");
      n.classList.add("midi-mapped");
      n.setAttribute("data-midi-chip", chipLabel(inStr, shiftLayer));   // syncChips() reconciles base+shift a beat later
    });
    pillStatus(`<b>${esc(chipLabel(inStr, shiftLayer))}</b> bound - next control`);
    setTimeout(syncChips, 200);
  }
  // A MAPPED control gets `.midi-mapped` + its label in `data-midi-chip`; unmapped shows only the ring. Multi-size pads match their own bars (data-midi-opts).
  function syncChips() {
    if (!learnMode) return;
    document.querySelectorAll("[data-midi]").forEach((n) => {
      const doId = n.getAttribute("data-midi");
      const a = catById[doId];
      let padBars = null;
      if (a && a.params && a.params.includes("bars")) {
        try { const x = JSON.parse(n.getAttribute("data-midi-opts") || "null"); if (x && x.bars != null) padBars = CLAMP_BARS(x.bars); } catch {}
      }
      const pick = (arr, shiftLayer) => {
        if (padBars == null) return arr[0] || null;
        return arr.find((c) => CLAMP_BARS(shiftLayer ? (c.shift.bars !== undefined ? c.shift.bars : c.bars) : c.bars) === padBars) || null;
      };
      const c = pick(boundAll(doId, false), false), s = pick(boundAll(doId, true), true);
      const parts = [];
      if (c) parts.push(chipLabel(c.in, false));
      if (s) parts.push(chipLabel(s.in, true));
      const press = n.getAttribute("data-midi-press");
      if (press && catById[press]) { const pc = boundAll(press, false)[0], ps = boundAll(press, true)[0]; if (pc) parts.push(chipLabel(pc.in, false)); if (ps) parts.push(chipLabel(ps.in, true)); }
      if (parts.length) { n.setAttribute("data-midi-chip", parts.join(" · ")); n.classList.add("midi-mapped"); }
      else { n.removeAttribute("data-midi-chip"); n.classList.remove("midi-mapped"); }
    });
  }

  // ---------- import (hidden file input) ----------
  const fileInput = el("input"); fileInput.type = "file"; fileInput.accept = ".json,application/json"; fileInput.hidden = true;
  document.body.appendChild(fileInput);
  fileInput.addEventListener("change", async () => {
    const f = fileInput.files && fileInput.files[0]; fileInput.value = "";
    if (!f) return;
    try {
      const text = await f.text();
      const r = await fetch("/api/midi/import", { method: "POST", body: text }).then((r) => r.json());
      if (r.error) { foot("Import failed - " + r.error, "err"); return; }
      const d = device(selPort);
      if (d) { send({ t: "midi.assign", port: d.name, file: r.file }); curFile = r.file; curMap = null; refetchMap(); }
      foot(`Imported "${r.name}".`);
    } catch (e) { foot("Import failed - " + e.message, "err"); }
  });

  async function putMap() {
    if (!curFile || !curMap) return;
    await fetch(`/api/midi/map?file=${encodeURIComponent(curFile)}`, { method: "PUT", body: JSON.stringify(curMap) });
  }

  // Keyboard shortcuts are live from launch: connect now; the socket self-heals across restarts.
  connect();
})();
