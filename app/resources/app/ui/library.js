// library.js - optional, detachable Library panel (server-injected when FEATURES.library is on; the core has zero references to it).
// Scans via /api/library; crates, cell edits and filters persist server-side (library.json) keyed by file identity. docs/library.md

(function () {
  "use strict";
  if (window.FEATURES && window.FEATURES.library === false) return;

  const app = document.getElementById("app");
  const main = document.getElementById("main");
  const header = document.querySelector("header");
  if (!app || !main || !header) return;

  // ---------- helpers ----------
  const LS = { open: "libOpen", height: "libHeight", density: "libDensity", keyF: "libKeyF", bpmMin: "libBpmMin", bpmMax: "libBpmMax", bold: "libBold", kindT: "libKindT", kindL: "libKindL", playedF: "libPlayedF", prepHide: "libPrepHide" };
  const save = (k, v) => { try { uiPrefs.set(k, String(v)); } catch {} };
  const del = (k) => { try { uiPrefs.remove(k); } catch {} };
  const numLS = (k, d) => { const n = parseInt(uiPrefs.get(k), 10); return n > 0 ? n : d; };
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const fmtTime = (sec) => { if (sec == null || !isFinite(sec)) return ""; const m = Math.floor(sec / 60), s = Math.round(sec % 60); return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0"); };
  const fmtBpm = (b) => (b == null ? "" : String(Math.round(b)));   // whole-number BPM in the list (cleaner; left-aligned)
  const fmtDet = (b) => (+b).toFixed(Math.abs(b % 1) > 1e-9 ? 2 : 0);   // a DETECTED tempo shows exactly (86.5 must never read "Fix at 87")
  const cmpStr = (a, b) => { a = (a || "").toLowerCase(); b = (b || "").toLowerCase(); if (!a && b) return 1; if (a && !b) return -1; return a < b ? -1 : a > b ? 1 : 0; };
  const cmpNum = (a, b) => { const av = a == null ? Infinity : a, bv = b == null ? Infinity : b; return av - bv; };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const hexRGB = (hex) => { const m = /^#?([0-9a-f]{6})$/i.exec(hex || ""); return m ? [parseInt(m[1].slice(0,2),16), parseInt(m[1].slice(2,4),16), parseInt(m[1].slice(4,6),16)] : null; };
  const hexA = (hex, a) => { const c = hexRGB(hex); return c ? `rgba(${c[0]},${c[1]},${c[2]},${a})` : `rgba(57,208,216,${a})`; };
  // Lucide "x" (same icon set as the transport controls) for the search clear button.
  const X_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  // Lucide "panel-left" - the sources column show/hide (the same family as the header's Controls / Library panel icons).
  const PANEL_LEFT_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></svg>';
  // Lucide "columns-3" - the columns picker button (the same menu as the header's right-click).
  const COLUMNS_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/></svg>';
  // Lucide "check" — for the column-toggle context menu.
  const CHECK_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
  // Status severity -> sort rank (problems first on an ascending sort); unknown/missing sorts last.
  const ST_RANK = { bad: 0, warn: 1, ok: 2 };
  const stRank = (r) => { const s = r.status && r.status.state; return s in ST_RANK ? ST_RANK[s] : 3; };
  // camelot order key: "8A" -> 8.0, "8B" -> 8.5 (A before B); blanks last.
  const camOrd = (k) => { const m = /^(\d{1,2})\s*([ab])$/i.exec(k || ""); return m ? (+m[1]) + (m[2].toLowerCase() === "b" ? 0.5 : 0) : 999; };

  // Live's 70-swatch clip palette, stored COLUMN-major (= color_index order), displayed row-major (14 x 5) like Live's picker.
  const PAL_RAW = ["#FD95A7","#FC393D","#E0685D","#C5928C","#AD3436","#FDA43A","#F46C20","#FDA378","#B68259","#A75135","#CB9834","#98714E","#D2AC75","#98836B","#714F42","#F7F384","#FEEE4A","#EDFEB2","#BFB96E","#DAC229","#C0F932","#8BFD70","#D2E39C","#A6BC25","#85952B","#32FD42","#44C121","#BACF79","#7EAF52","#559E38","#39FDAA","#1EBEAF","#9CC38F","#8AC2BA","#1B9B8E","#65FEE8","#31E9FD","#D5FDE2","#9CB3C3","#266383","#8DC6FD","#22A5EB","#CEF1F8","#86A5C1","#1B3393","#5682E1","#127EBE","#B9C2E2","#8494CA","#3154A0","#93A9FC","#8870E1","#CDBCE3","#A596B4","#624EAB","#D670E2","#B579C4","#AE9AE3","#BEA0BD","#A24EAB","#E3569F","#FD42D2","#E5DCE1","#BB7296","#CA326E","#FFFFFF","#D0D0D0","#A9A9A9","#7B7B7B","#3C3C3C"];
  const PAL_COLS = 14, PAL_ROWS = 5;
  // the hex shown approximates; Live SNAPS to its nearest swatch and we repaint with the colour it returns
  const PALETTE = (() => { const a = []; for (let r = 0; r < PAL_ROWS; r++) for (let c = 0; c < PAL_COLS; c++) a.push(PAL_RAW[c * PAL_ROWS + r]); return a; })();

  const DEF_W = { order: 34, color: 34, status: 26, title: 380, artist: 240, bpm: 66, key: 58, energy: 62, genre: 180, comments: 220, track: 340, folder: 220, durationSec: 64, year: 48, album: 200, addedAt: 82, format: 64 };  // px for fixed cols, relative WEIGHT seed for stretch cols (status = dot-narrow by default)
  // TWO column kinds: FIXED (#, color, bpm, key, time) = exact px; STRETCH (title, artist, genre, track) share the leftover by weight (fr).
  // A stretch divider trades width with its stretch neighbour only.
  const STRETCH = new Set(["title", "artist", "genre", "comments", "track", "folder", "album"]);
  const COLW_VER = 4;   // bump resets saved sizes (old all-px values don't map to the new fixed/stretch split)
  function loadSizes() {
    let cw = {}, wt = {};
    try { cw = JSON.parse(uiPrefs.get("libColW") || "{}"); } catch {}
    try { wt = JSON.parse(uiPrefs.get("libColWeight") || "{}"); } catch {}
    if ((parseInt(uiPrefs.get("libColWVer"), 10) || 1) < COLW_VER) {
      cw = {}; wt = {};
      try { uiPrefs.set("libColW", "{}"); uiPrefs.set("libColWeight", "{}"); uiPrefs.set("libColWVer", String(COLW_VER)); uiPrefs.remove("libColUserSized"); } catch {}
    }
    // ONE-TIME heal: cap runaway saved widths at 4x the default (the drag-time ceiling prevents new ones).
    if (!uiPrefs.get("libColWHeal1")) {
      let healed = false;
      for (const k of Object.keys(DEF_W)) if (!STRETCH.has(k) && cw[k] > DEF_W[k] * 4) { cw[k] = DEF_W[k] * 4; healed = true; }
      try { uiPrefs.set("libColWHeal1", "1"); if (healed) uiPrefs.set("libColW", JSON.stringify(cw)); } catch {}
    }
    const colW = {}, colWt = {};
    for (const k of Object.keys(DEF_W)) {
      if (STRETCH.has(k)) colWt[k] = wt[k] > 0 ? wt[k] : DEF_W[k];
      else colW[k] = cw[k] > 0 ? cw[k] : DEF_W[k];
    }
    return { colW, colWt };
  }
  let { colW, colWt } = loadSizes();   // colW: fixed px by key; colWt: stretch weights by key
  const saveColW = () => { try { uiPrefs.set("libColW", JSON.stringify(colW)); uiPrefs.set("libColWVer", String(COLW_VER)); } catch {} };
  const saveColWt = () => { try { uiPrefs.set("libColWeight", JSON.stringify(colWt)); uiPrefs.set("libColWVer", String(COLW_VER)); } catch {} };
  const MINW = { order: 24, color: 24, status: 24, title: 90, artist: 70, bpm: 48, key: 40, energy: 44, genre: 60, comments: 80, track: 90, folder: 80, durationSec: 48, year: 40, album: 60, addedAt: 56, format: 48 };  // resize floors
  const folderOf = (r) => (r.source === "disk" || r.source === "both" ? (r.folder || "") : (r.track || ""));

  // columns: key + label + grid class + comparator; `edit` = double-click-editable; `track` = the clip's Live track (read-only).
  const COLS = [
    { key: "order",       label: "#",      cls: "cNum",   num: true, cmp: (a, b) => orderKey(a) - orderKey(b) },   // # = POSITION in the crate, the Live set or the play order (orderKey); none in All / a folder
    { key: "color",       label: "Color",  cls: "cColor",  cmp: (a, b) => cmpStr(a.color, b.color) },
    { key: "title",       label: "Title",  cls: "cTitle",  edit: true, cmp: (a, b) => cmpStr(a.title, b.title) },
    { key: "artist",      label: "Artist", cls: "cArtist", edit: true, cmp: (a, b) => cmpStr(a.artist, b.artist) },
    { key: "bpm",         label: "BPM",    cls: "cBpm",  num: true, edit: true, cmp: (a, b) => cmpNum(a.bpm, b.bpm) },
    { key: "key",         label: "Key",    cls: "cKey",    edit: true, cmp: (a, b) => camOrd(a.key) - camOrd(b.key) },
    { key: "energy",      label: "Energy", cls: "cEnergy", num: true, edit: true, cmp: (a, b) => cmpNum(a.energy, b.energy) },   // 1-10, set via a click picker (dblclick the cell); persisted like any edit
    { key: "genre",       label: "Genre",  cls: "cGenre",  edit: true, cmp: (a, b) => cmpStr(a.genre, b.genre) },
    { key: "comments",    label: "Comments", cls: "cComments", edit: true, cmp: (a, b) => cmpStr(a.comments, b.comments) },
    { key: "track",       label: "Track",  cls: "cTrack",  cmp: (a, b) => cmpStr(a.track, b.track) },
    { key: "folder",      label: "Folder", cls: "cFolder", cmp: (a, b) => cmpStr(folderOf(a), folderOf(b)) },   // a disk row's Place-relative folder; a set-only row shows its Live track
    { key: "durationSec", label: "Length", cls: "cTime", num: true, cmp: (a, b) => cmpNum(a.durationSec, b.durationSec) },
    { key: "year",        label: "Year",   cls: "cYear", num: true, cmp: (a, b) => cmpNum(a.year, b.year) },
    { key: "album",       label: "Album",  cls: "cAlbum", cmp: (a, b) => cmpStr(a.album, b.album) },
    { key: "addedAt",     label: "Added",  cls: "cAdded", num: true, cmp: (a, b) => cmpNum(a.addedAt, b.addedAt) },   // the catalog entry's first-seen time; a first click sorts newest first
    { key: "format",      label: "Format", cls: "cFormat", cmp: (a, b) => cmpStr(a.format, b.format) },
    { key: "status",      label: "Status", cls: "cStatus", cmp: (a, b) => stRank(a) - stRank(b) },   // LAST column (after Length) + last in the header show/hide menu (built from COLS order)
  ];
  // per-column show/hide (Title is pinned). Persisted; right-click the header to toggle.
  let colVis = (() => { let s = {}; try { s = JSON.parse(uiPrefs.get("libColVis") || "{}"); } catch {} const m = {}; COLS.forEach((c) => (m[c.key] = s[c.key] !== false)); m.title = true; return m; })();
  const saveColVis = () => { try { uiPrefs.set("libColVis", JSON.stringify(colVis)); } catch {} };
  // one-time column-visibility defaults, applied once per COLVIS_VER bump (the header menu can change them back).
  const COLVIS_VER = 4;   // 3: Folder shown, Track hidden; 4: Added shown, Year / Album / Format in the header menu
  const colVisV = parseInt(uiPrefs.get("libColVisV"), 10) || 1;
  if (colVisV < COLVIS_VER) {
    if (colVisV < 3) { colVis.track = false; colVis.comments = true; colVis.folder = true; }
    colVis.addedAt = true; colVis.year = false; colVis.album = false; colVis.format = false;
    saveColVis();
    try { uiPrefs.set("libColVisV", String(COLVIS_VER)); } catch {}
  }

  // column display ORDER (drag a header to reorder). Persisted; missing keys appended (handles new columns).
  const COL = (k) => COLS.find((c) => c.key === k);
  const DEF_ORDER = COLS.map((c) => c.key);
  let colOrder = (() => {
    try { const s = JSON.parse(uiPrefs.get("libColOrder") || "null");
      if (Array.isArray(s)) {
        const v = s.filter((k) => COL(k));
        for (const k of DEF_ORDER) if (!v.includes(k)) { const prev = DEF_ORDER.slice(0, DEF_ORDER.indexOf(k)).reverse().find((p) => v.includes(p)); v.splice(prev ? v.indexOf(prev) + 1 : v.length, 0, k); }   // a new column sits after its neighbour (Added after Length), not after Status
        return v;
      } } catch {}
    return DEF_ORDER.slice();
  })();
  const saveColOrder = () => { try { uiPrefs.set("libColOrder", JSON.stringify(colOrder)); } catch {} };
  // one-time: Status as the LAST column at its dot-narrow width.
  const COLORDER_VER = 4;
  if ((parseInt(uiPrefs.get("libColOrderV"), 10) || 1) < COLORDER_VER) {
    colOrder = colOrder.filter((k) => k !== "status");
    colOrder.push("status");
    saveColOrder();
    colW.status = DEF_W.status; saveColW();
    try { uiPrefs.set("libColOrderV", String(COLORDER_VER)); } catch {}
  }
  // v5: seat Energy right after Key (unknown keys append at the END). One-time.
  if ((parseInt(uiPrefs.get("libColOrderV"), 10) || 1) < 5) {
    colOrder = colOrder.filter((k) => k !== "energy");
    const ki = colOrder.indexOf("key");
    colOrder.splice(ki < 0 ? colOrder.length : ki + 1, 0, "energy");
    saveColOrder();
    try { uiPrefs.set("libColOrderV", "5"); } catch {}
  }
  // v6: seat the NEW Folder column right after Comments (before Length/Status), once.
  if ((parseInt(uiPrefs.get("libColOrderV"), 10) || 1) < 6) {
    colOrder = colOrder.filter((k) => k !== "folder");
    const ci = colOrder.indexOf("comments");
    colOrder.splice(ci < 0 ? colOrder.length - 2 : ci + 1, 0, "folder");
    saveColOrder();
    try { uiPrefs.set("libColOrderV", "6"); } catch {}
  }
  const orderedCols = () => colOrder.map(COL).filter(Boolean);
  const visCols = () => orderedCols().filter((c) => colVis[c.key] && (c.key !== "order" || hasOrder()));   // # exists only where a position means something

  // ---------- header toggle button (icon — sits right after Controls in the icon row) ----------
  const btn = document.createElement("button");
  btn.className = "ico"; btn.id = "libraryBtn";
  // Lucide "panel-bottom" (the Library is a bottom drawer); lit via .ico.on when open.
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 15h18"/></svg>';
  // hover -> minimal grey hint in the status bar (no title= tooltip), same as the other header icons
  btn.dataset.hint = "Library - show/hide the track list";   // hint surfaces in the status bar via app.js's document-level data-hint delegation
  btn.setAttribute("data-midi", "library.toggle");           // MIDI-learn target (inert without the MIDI module)
  const ref = document.getElementById("sidebarBtn");                 // place AFTER Controls -> order: Controls · Library · …
  if (ref) ref.after(btn); else header.appendChild(btn);

  // ---------- panel ----------
  const panel = document.createElement("div");
  panel.id = "libPanel";
  panel.innerHTML =
    '<div id="libBar">' +
      '<div class="libSearchWrap"><input id="libSearch" type="search" placeholder="Search title, artist, key, genre…" autocomplete="off" spellcheck="false" />' +
      '<button id="libClear" class="libIconBtn" data-hint="Clear - clear the search box" hidden>' + X_SVG + '</button></div>' +
      // THE TOOLBAR'S THREE GROUPS (docs/history/library.md 9): WHAT TO SHOW (segments/chips), HOW IT LOOKS (icon buttons), ACTIONS (verbs, right). One shape per group.
      '<div class="libShow libFilters">' +
        '<div class="libKindSeg libSeg" data-hint="Show - click Tracks or Loops to show only that kind; click it again to show both. Loops means the loop clips in the Live set, and in a folder its files under 60 seconds too">' +
          '<button data-kind="tracks">Tracks</button><button data-kind="loops">Loops</button>' +
        '</div>' +
        '<div class="libKindSeg libPlayedSeg libSeg" data-hint="Played - Unplayed hides what you already played; Played shows only played tracks in the order you played them (your set list); click again for all">' +
          '<button data-pf="un">Unplayed</button><button data-pf="pl">Played</button>' +
        '</div>' +
        '<div class="libSeg"><button id="libMatch" data-hint="Match - show only tracks in a compatible key and tempo with the most recently started deck (or the selected row when nothing plays)">Match</button></div>' +
        '<div class="libSeg"><button id="libPlayable" data-hint="Ready - only tracks that load instantly on any deck; hides online only, missing, not ready and, on this Live, tracks not in a Live Place">Ready</button></div>' +
        '<div class="libSeg"><button id="libStems" data-hint="Stems - only songs with stems (a project&#39;s song .als, or a folder of stem files), wherever they sit; in All that is every song in the Library">Stems</button></div>' +
        '<select id="libKey" class="libSel" data-hint="Key filter - show only tracks in a Camelot key"><option value="">Key: all</option></select>' +
        '<span class="libBpmRange" data-hint="BPM filter - show only tracks in a tempo range">' +
          '<input id="libBpmMin" class="libNumIn" type="number" inputmode="numeric" placeholder="min" min="0" max="300" />' +
          '<span class="libBpmDash">-</span>' +
          '<input id="libBpmMax" class="libNumIn" type="number" inputmode="numeric" placeholder="max" min="0" max="300" />' +
          '<span class="libBpmTag">BPM</span>' +
        '</span>' +
        '<button id="libClearF" class="libIconBtn" data-hint="Clear - show everything: clears the search, Tracks / Loops, Played, Match, Ready, Stems, key and BPM" hidden>' + X_SVG + '</button>' +
      '</div>' +
      '<span class="libSpacer"></span>' +
      '<div class="libLook">' +
        '<button id="libSrcToggle" class="libIconBtn libSrcBtn" data-hint="Sources - show or hide the sources column">' + PANEL_LEFT_SVG + '</button>' +
        '<button id="libColsBtn" class="libIconBtn" data-hint="Columns - choose which columns the list shows (also: right-click the column headers)">' + COLUMNS_SVG + '</button>' +
        '<button id="libTextStyle" class="libIconBtn libTextBtn" data-hint="Text - the list\'s text size and bold titles">Aa</button>' +
      '</div>' +
      '<div class="libActions">' +
        '<button id="libRefresh" class="libMini" data-hint="Rescan - walk every folder again and re-read the set">Rescan</button>' +
        '<button id="libAnalyze" class="libMini" data-hint="Analyze - make every track ready: Live\'s one-time analysis on a scratch clip that is deleted again (while nothing plays), then the waveform, tempo and key; select rows first to analyze just those">Analyze</button>' +
        '<button id="libAddFolder" class="libMini" data-hint="Add folder - browse your music on disk from here (a Place); dragging a folder onto the panel also works">Add folder</button>' +
      '</div>' +
    '</div>' +
    // The PREP panel (fixes ready, tracks to check, the last run's result): slides out of the toolbar on demand; runs are the activity line's.
    // #libPrep is the ANIMATOR (collapses to 0, clips); .libPrepBox carries border/fill/margin. Rendered by syncPrep.
    '<div id="libPrep" class="closed"><div class="libPrepBox"><span class="libPrepTag">PREP</span><span id="libPrepMsg"></span><span class="libSpacer"></span><span id="libPrepActs"></span>' +
      '<button id="libPrepHide" class="libIconBtn" data-hint="Hide - put this panel away; it comes back when new work appears or a run reports, and the count line offers it meanwhile">' + X_SVG + '</button></div></div>' +
    // THE SOURCES COLUMN (docs/library.md 6): All / This set / Places as a folder tree. Its DIVIDER is the app's grip shape (11px zone, 2px line);
    // drag = width, drag shut or double-click = hidden (the same state as the toolbar's folder icon).
    '<div id="libBody"><div id="libSources"></div><div id="libSrcResize" data-hint="Sources - drag to resize the sources column; drag it shut or double-click to hide it (the toolbar\'s folder icon brings it back)"></div><div id="libTable">' +
    '<div id="libHead"></div>' +
    '<div id="libList"></div>' +
    '</div></div>' +
    // THE FOOTER: the count line + THE ACTIVITY LINE (syncAct, signature-guarded; a 3-dot pulse, or a bar when the total is known). docs/library.md 6
    '<div id="libFoot"><span id="libCount" class="libDim"></span><span class="libSpacer"></span><span id="libAct" hidden><span class="libActTxt"></span><span class="libActDots" hidden><i></i><i></i><i></i></span><span class="libActBar" hidden><b></b></span>' +
      '<button id="libActCancel" class="libMini" hidden data-hint="Cancel - stop what the Library is doing; the track in hand is dropped within a few seconds and nothing half-done is kept">Cancel</button></span></div>';
  (document.getElementById("appCol") || app).appendChild(panel);   // into the app COLUMN (left of the settings sidebar, above the status bar); djOrderBottom seats it exactly
  if (window.djOrderBottom) window.djOrderBottom();   // place the library relative to the master bar per the setting
  const setCols = () => {
    // fixed cols -> exact px; stretch cols -> minmax(min, weight fr), filling to the panel edge.
    const tpl = visCols().map((c) => STRETCH.has(c.key)
      ? `minmax(${MINW[c.key] || 60}px, ${Math.max(1, colWt[c.key])}fr)`
      : (colW[c.key] || DEF_W[c.key]) + "px");
    panel.style.setProperty("--libCols", tpl.join(" "));
  };
  // measure the list's reserved scrollbar gutter so the header can reserve the SAME width (keeps fr columns aligned).
  const syncGutter = () => { const g = listEl.offsetWidth - listEl.clientWidth; if (g >= 0 && listEl.clientWidth > 0) panel.style.setProperty("--libGutter", g + "px"); };
  setCols();

  const $ = (sel) => panel.querySelector(sel);
  const listEl = $("#libList"), headEl = $("#libHead"), searchEl = $("#libSearch"), countEl = $("#libCount"), srcEl = $("#libSources");
  // MIDI-learn targets (inert without MIDI). `area` = a big target showing its binding; `press` = the action a BUTTON binds on it.
  const stampMidi = (node, act, area, press) => {
    if (!node || node.hasAttribute("data-midi")) return;
    node.setAttribute("data-midi", act);
    if (area) node.setAttribute("data-midi-area", "");
    if (press) node.setAttribute("data-midi-press", press);
  };
  // The list = the browse knob (turn and press), the folder column = Back. The ring goes on #libTable (the rows paint over the scroller).
  stampMidi($("#libTable"), "library.scroll", true, "library.load.auto");
  stampMidi(srcEl, "library.pane", true);
  stampMidi(searchEl, "library.search");
  stampMidi($("#libSrcToggle"), "library.sources");
  stampMidi($("#libMatch"), "library.match");

  // ---------- height: the Library FLEX-FILLS below the decks; libTargetH is remembered only for the window fit ----------
  const H_MIN = 120;
  let libTargetH = Math.max(H_MIN, (() => {
    const p = parseInt(uiPrefs.get("libHeightPx"), 10); if (p >= H_MIN) return p;
    const r = parseFloat(uiPrefs.get("libHeightRatio")); if (r > 0 && r < 1) return Math.round(r * 700);   // migrate an old ratio
    return numLS(LS.height, 320);
  })());

  // ---------- THE SOURCES COLUMN: ONE shown state (divider shut, toolbar icon, library.sources action); width remembered separately ----------
  // Resizing it resizes the TABLE, never the window.
  const SRC_MIN = 120, SRC_DEF = 200, SRC_KEEP = 300;   // narrowest open column / the default / what the table always keeps
  let srcW = clamp(numLS("libSrcW", SRC_DEF), SRC_MIN, 900);
  let srcShown = uiPrefs.get("libSrcShow") !== "0";
  const srcResize = $("#libSrcResize"), srcToggleBtn = $("#libSrcToggle");
  function applySrc(persist) {
    panel.style.setProperty("--libSrcW", srcW + "px");
    panel.classList.toggle("noSrc", !srcShown);
    srcToggleBtn.classList.toggle("on", srcShown);
    if (persist) { save("libSrcW", srcW); save("libSrcShow", srcShown ? 1 : 0); }
    syncGutter();   // the table's width changed: a scrollbar may have come or gone
    if (!srcShown && srcEl.classList.contains("paneFocus")) setBrowsePane("list");   // a hidden column cannot hold the knob
  }
  const setSources = (on) => { on = !!on; if (on === srcShown) return; srcShown = on; applySrc(true); };
  srcToggleBtn.onclick = () => setSources(!srcShown);
  // The drag: pointer capture, .dragging, body cursor, e.buttons (the deck-size divider's shape). Below half the minimum it snaps SHUT.
  let srcRz = null;
  const endSrcRz = () => { if (!srcRz) return; srcRz = null; srcResize.classList.remove("dragging"); document.body.style.cursor = ""; document.body.style.userSelect = ""; applySrc(true); };
  srcResize.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    srcRz = { x: e.clientX, w: srcShown ? srcW : 0, max: Math.max(SRC_MIN, panel.clientWidth - SRC_KEEP) };
    try { srcResize.setPointerCapture(e.pointerId); } catch {}
    srcResize.classList.add("dragging"); document.body.style.cursor = "ew-resize"; document.body.style.userSelect = "none";
    e.preventDefault();
  });
  srcResize.addEventListener("pointermove", (e) => {
    if (!srcRz) return;
    if (!(e.buttons & 1)) { endSrcRz(); return; }
    const w = srcRz.w + (e.clientX - srcRz.x);
    if (w < SRC_MIN / 2) { if (srcShown) { srcShown = false; if (srcRz.w >= SRC_MIN) srcW = srcRz.w; applySrc(false); } return; }   // shut: keep the width the drag STARTED from, so the column comes back as it was
    srcShown = true; srcW = Math.round(clamp(w, SRC_MIN, srcRz.max)); applySrc(false);
  });
  srcResize.addEventListener("pointerup", endSrcRz);
  srcResize.addEventListener("pointercancel", endSrcRz);
  srcResize.addEventListener("dblclick", () => setSources(!srcShown));
  applySrc(false);

  // ---------- open / close ----------
  let open = uiPrefs.get(LS.open) !== "0";   // visible by DEFAULT (only an explicit close persists "0")
  let loadedOnce = false;
  window.djLibOpen = () => open;                       // app.js's window-fit reads whether the library is shown ...
  window.djLibHeight = () => libTargetH;               // ... and the height to grow the window by when it is
  function applyOpen() {
    panel.classList.toggle("open", open);
    btn.classList.toggle("on", open);
    if (open) { setCols(); syncGutter(); }
    if (open && !loadedOnce) load();
    if (window.djOrderBottom) window.djOrderBottom();
    if (window.djFit) window.djFit(true);             // grow (show) / shrink (hide) the desktop window to fit; no-op in a browser tab
    if (actReady) syncAct();                          // the closed Library's dot follows the panel
  }
  const btnToggle = () => { open = !open; save(LS.open, open ? 1 : 0); applyOpen(); };   // named so external hooks (MIDI relay) reuse the exact same toggle path
  const setOpen = (v) => { if (open !== !!v) btnToggle(); };                             // force a specific state (MIDI two-way / latching button); no-op if already there
  btn.onclick = btnToggle;
  // Remember the FLEXED height live (the next show + app.js's window fit); resize listener + ResizeObserver cover every change.
  const rememberH = () => { if (open) { syncGutter(); const h = panel.clientHeight; if (h >= H_MIN) { libTargetH = h; save("libHeightPx", libTargetH); } } };   // syncGutter: a scrollbar appearing keeps the header's fr columns aligned
  window.addEventListener("resize", rememberH);
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(rememberH).observe(panel);

  // ---------- text: ONE size slider (11-18 px) + Bold titles. --libFont and --libRowH (row = 3 x font - 12). Old names migrate to 13/15/17 ----------
  var rowHSeen = 0;   // the last measured row pitch (var: applyDensity below runs at init, before the list code)
  const SIZE_MIN = 11, SIZE_MAX = 18, SIZE_DEF = 15;
  const OLD_DENSITY = { compact: 13, normal: 15, spacious: 17 };
  let textPx = (() => { const v = uiPrefs.get(LS.density); if (v in OLD_DENSITY) return OLD_DENSITY[v]; const n = parseInt(v, 10); return n >= SIZE_MIN && n <= SIZE_MAX ? n : SIZE_DEF; })();
  const rowHFor = (px) => 3 * px - 12;
  let bold = uiPrefs.get(LS.bold) !== "0";   // default bold
  let textPop = null, textPopDetach = null;
  function applyDensity() {
    panel.style.setProperty("--libFont", textPx + "px"); panel.style.setProperty("--libRowH", rowHFor(textPx) + "px");
    if (textPop) { const r = textPop.querySelector("#libSizeRange"), v = textPop.querySelector("#libSizeVal"); if (r) r.value = textPx; if (v) v.textContent = textPx + " px"; }
    rowHSeen = 0;   // the windowed list re-measures its pitch on the next render
    if (listEl && listEl.querySelector(".libRow")) renderList();
  }
  function applyBold() { panel.classList.toggle("lib-bold", bold); if (textPop) { const bb = textPop.querySelector("#libBold"); if (bb) bb.classList.toggle("on", bold); } }
  applyDensity(); applyBold();
  function closeTextPop() {
    if (!textPop) return;
    textPop.remove(); textPop = null; $("#libTextStyle").classList.remove("on");
    if (textPopDetach) { textPopDetach(); textPopDetach = null; }
  }
  function openTextPop() {
    closeTextPop();
    const anchor = $("#libTextStyle");
    textPop = document.createElement("div"); textPop.className = "libTextPop";
    textPop.innerHTML =
      '<div class="libPopRow"><span class="libPopLbl">Text size</span>' +
        '<span class="libPopCtl"><input id="libSizeRange" type="range" min="' + SIZE_MIN + '" max="' + SIZE_MAX + '" step="1" data-hint="Text size - the list\'s text, 11 to 18 px; rows follow" /><span id="libSizeVal" class="libPopVal"></span></span></div>' +
      '<div class="libPopRow"><span class="libPopLbl">Bold titles</span>' +
        '<span class="libPopCtl"><button id="libBold" class="libToggle" data-hint="Bold titles - the Title column in bold"><i></i></button></span></div>';
    document.body.appendChild(textPop);
    const range = textPop.querySelector("#libSizeRange");
    range.addEventListener("input", () => { textPx = clamp(parseInt(range.value, 10) || SIZE_DEF, SIZE_MIN, SIZE_MAX); save(LS.density, textPx); applyDensity(); });   // live while dragging
    textPop.querySelector("#libBold").onclick = () => { bold = !bold; save(LS.bold, bold ? "1" : "0"); applyBold(); };
    applyDensity(); applyBold();
    anchor.classList.add("on");
    const r = anchor.getBoundingClientRect(), pw = textPop.offsetWidth, ph = textPop.offsetHeight;
    textPop.style.left = clamp(r.right - pw, 8, window.innerWidth - pw - 8) + "px";   // right-align under the button
    textPop.style.top = (r.bottom + 6 + ph > window.innerHeight ? r.top - ph - 6 : r.bottom + 6) + "px";   // flip above if it'd overflow
    textPopDetach = window.djPopoverDismiss(textPop, closeTextPop, { anchor });   // anchor = the toggle button, so its own click toggles (not close-then-reopen)
  }
  $("#libTextStyle").onclick = () => { if (textPop) closeTextPop(); else openTextPop(); };

  // ---------- state ----------
  let rows = [];                 // all tracks from the server
  let view = [];                 // filtered + sorted (what the DOM shows, in order)
  // STEM SONGS (docs/stems.md 4): one row per song; an OPEN song lists its stems as "stem" rows (in the view, never selectable, draggable or loadable).
  const songOpen = new Set();
  const stemRowsMemo = new WeakMap();
  const stemRowsOf = (r) => { let v = stemRowsMemo.get(r); if (!v) { v = (r.stems || []).map((st, k) => ({ id: r.id + "#" + k, kind: "stem", parent: r.id, k, role: st.role, fileName: st.name, file: st.file, missing: !!st.missing, active: st.active !== false })); stemRowsMemo.set(r, v); } return v; };
  const isSong = (r) => !!(r && r.kind === "song");
  let query = "";
  // SESSION-ONLY NARROWING: key, BPM range and soloed kind start clear each launch; Unplayed / Played is remembered.
  let keyFilter = "", bpmMin = null, bpmMax = null, kindTracks = true, kindLoops = true;
  [LS.keyF, LS.bpmMin, LS.bpmMax, LS.kindT, LS.kindL].forEach((k) => { try { uiPrefs.remove(k); } catch {} });
  // Played filter: "" = all, "un" = hide played, "pl" = ONLY played, ordered by playedAt (the set list).
  var playedF = (() => { const v = uiPrefs.get(LS.playedF); return v === "un" || v === "pl" ? v : ""; })();   // `var`: hasOrder() runs from the init-time setCols() (the TDZ lesson)
  // THE PREP VIEW: every row the panel counts, each with its own Fix / Keep. Session-only.
  let attnF = false;
  let resultF = false, resultFiles = new Set();   // the view behind a finished run's "Show N changed" / "Show N failed"
  const played = new Set();      // file ids loaded to a deck this session (in-memory; resets on reload)
  // Files on a deck RIGHT NOW (window.djDeckFiles, pushed via window.djLibDecksChanged).
  const onDeckSet = () => new Set(((window.djDeckFiles && window.djDeckFiles()) || []).filter(Boolean));
  window.djLibDecksChanged = () => { const on = onDeckSet(); listEl.querySelectorAll(".libRow").forEach((el) => el.classList.toggle("onDeck", on.has(el.dataset.id))); };
  let analyzeOn = false;         // true while a Pre-analyze run is in flight
  let sortKey = "title", sortDir = 1;
  let sortKey2 = null, sortDir2 = 1;   // SECONDARY sort (Serato-style): Shift+click a header; breaks the primary's ties
  // THE SORT IS REMEMBERED PER NODE (docs/library.md 6): crates and This set open on #, All and folders on Title.
  let sortMem = (() => { try { const v = JSON.parse(uiPrefs.get("libSortByNode") || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; } })();
  const saveSort = () => { sortMem[srcKeyStr()] = { key: sortKey, dir: sortDir, k2: sortKey2, d2: sortDir2 }; save("libSortByNode", JSON.stringify(sortMem)); };
  function loadSortFor() {
    const s = sortMem[srcKeyStr()];
    const home = homeSort();
    sortKey = s && s.key && COLS.some((c) => c.key === s.key) ? s.key : home.key; sortDir = s && s.dir === -1 ? -1 : 1;
    sortKey2 = s && s.k2 && COLS.some((c) => c.key === s.k2) ? s.k2 : null; sortDir2 = s && s.d2 === -1 ? -1 : 1;
    if (sortKey === "order" && !hasOrder()) { sortKey = home.key; sortDir = 1; }
    if (playedF === "pl") { sortKey = "order"; sortDir = 1; sortKey2 = null; }   // the Played view is the set list: play order, always
  }
  let matchOn = false;           // Match filter (session-only, never persisted - a stale reference across restarts would confuse)
  let playableF = false;         // the Playable chip: only rows that can go on a deck right now (session-only, like Match)
  let stemsF = false;            // the Stems chip: only songs with stems (a song is a track too, so Tracks / Loops leaves it alone; session-only)
  // ---- the SOURCES column state (docs/library.md 6) ----
  let places = [];               // the server's Place summaries (id, name, root, mounted, counts, tree one level deep)
  let drives = [];               // the mounted volumes [{ root, name }] (the payload, then the "drives" push)
  var crates = [];               // the server's crates: { id, name, files } - the file list IS the order (docs/library.md 6)
  // WHAT THIS LIVE CAN DO WITH A DISK FILE ("livecaps", docs/library.md 4): below the version floor a disk row under none of `roots` is
  // shown but never offered (greyed, reason on hover). The rule is disk-load.js diskRoute; the client repeats only the prefix test.
  var liveCaps = null;
  function crateOf(id) { return crates.find((c) => c.id === id) || null; }
  var cratePos = new Map();      // row id -> its slot in the selected crate (rebuilt in apply)
  // A POSITION exists in a crate, This set (track, then scene) and the Played view; not All or folders.
  // Hoisted functions over `var` state: setCols() -> visCols() -> hasOrder() runs at module init (a const threw TDZ and killed the panel).
  function hasOrder() { return playedF === "pl" || !!(srcSel && (srcSel.kind === "crate" || srcSel.kind === "set")); }
  function homeSort() { return hasOrder() ? { key: "order", dir: 1 } : { key: "title", dir: 1 }; }
  function orderKey(r) {
    return srcSel.kind === "crate" ? (cratePos.has(r.id) ? cratePos.get(r.id) : 1e9)
      : srcSel.kind === "set" ? ((r.srcTrackIdx | 0) * 1e5 + (r.srcSceneIdx | 0)) : 0;
  }
  function srcKeyStr() { return srcSel.kind === "place" ? "p:" + srcSel.place + "|" + (srcSel.rel || "") : srcSel.kind === "crate" ? "c:" + srcSel.crate : srcSel.kind; }
  let extraRows = [];            // the selected folder's rows NOT in `rows`: samples and placeholders
  var srcSel = (() => { try { const v = JSON.parse(uiPrefs.get("libSrc") || "null"); if (v && v.kind) return v; } catch {} return { kind: "all" }; })();   // { kind: all | set | place | crate, place, rel, crate }; `var` for the init-time hasOrder() above
  var lastCrate = srcSel.kind === "crate" ? srcSel.crate : null;   // the crate a controller's library.crate.add fills once the user has browsed away from it
  let expanded = (() => { try { const v = JSON.parse(uiPrefs.get("libSrcOpen") || "[]"); return new Set(Array.isArray(v) ? v : []); } catch { return new Set(); } })();   // "placeId|rel" nodes held open
  const treeKids = new Map();    // "placeId|rel" -> the node's children (lazy, from GET /api/library/tree)
  let suggestions = [];          // Live's own Places not yet added (greyed rows under the Places)
  const placeOf = (id) => places.find((p) => p.id === id) || null;
  const nodeKey = (pid, rel) => pid + "|" + (rel || "");
  const inScope = (r) => srcSel.kind === "all" ? true
    : srcSel.kind === "set" ? r.source !== "disk"
    : srcSel.kind === "crate" ? cratePos.has(r.id)
    : inPlaceFolder(r);   // a folder node = its own files only; a SEARCH there looks through the subtree
  const deepScope = () => !!query.trim();   // the list is the folder, the search is the subtree
  // A FOLDER NODE LISTS EVERY FILE IN IT: under NESTED Places a row belongs to the deepest Place, so match by path under this root.
  const foldP = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").normalize("NFC").toLowerCase();
  const rootFolds = new Map();   // a Place root -> its folded form + "/" (every other Place's row asks, on every filter pass)
  const rootFold = (root) => { let v = rootFolds.get(root); if (v === undefined) { v = foldP(root) + "/"; rootFolds.set(root, v); } return v; };
  function inPlaceFolder(r) {
    const want = srcSel.rel || "", deep = deepScope();
    const under = (dir, w) => dir === w || (deep && (!w || dir.startsWith(w + "/")));
    if (r.place === srcSel.place) return under(r.folder || "", want);
    const pl = r.place && r.file ? placeOf(srcSel.place) : null;
    if (!pl || !pl.root) return false;
    const scope = rootFold(pl.root), rp = placeOf(r.place);
    // only a Place NESTED inside this one: an outer Place's row for a file this Place excludes stays out of its folders
    if (!rp || !rp.root || !rootFold(rp.root).startsWith(scope)) return false;
    const f = foldP(r.file);
    if (!f.startsWith(scope)) return false;
    const rel = f.slice(scope.length);
    return under(rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "", foldP(want));
  }
  // the rows the filters run over: the scope's tracks, plus (in a folder scope) its samples and placeholders
  const scopedPool = () => { const inP = rows.filter(inScope); if (srcSel.kind !== "place" && srcSel.kind !== "crate") return inP; const ids = new Set(rows.map((r) => r.id)); return inP.concat(extraRows.filter((x) => inScope(x) && !ids.has(x.id))); };
  // ONE row lookup for `rows` and `extraRows` (samples/placeholders), used by every drag, drop, menu, status push and MIDI verb.
  const rowById = (id) => (id == null ? null : rows.find((r) => r.id === id) || extraRows.find((r) => r.id === id) || null);
  const rowByFile = (f) => (f ? rows.find((r) => r.file === f) || extraRows.find((r) => r.file === f) || null : null);
  // can this row go on a deck this second: a disk row says so itself (the readiness fold); a set row can unless it is missing or unwarped
  const isPlayable = (r) => isSong(r) ? !!(r.status && r.status.ready) : (r.source === "disk" ? !!(r.status && r.status.ready) && !diskBlock(r) : !!(r.status && !r.status.missing && r.status.state !== "bad") && r.avail !== "online");   // ... and, below the floor, a row no route can load
  let matchRefRow = null;        // the row Match currently filters against (resolved in apply)
  let matchRefKey = null;        // ...and the key it filters by: the deck's SOUNDING key when a deck holds the row
  let lastPlayFile = null;       // the most recently STARTED deck's file - Match prefers it when several decks roll

  loadSortFor();   // the persisted node's own sort (docs/library.md 6)
  const filtersActive = () => !!(query.trim() || keyFilter || bpmMin != null || bpmMax != null || !kindTracks || !kindLoops || matchOn || playedF || attnF || resultF || playableF || stemsF);
  const isPendingRow = (r) => !!(r && r.status && r.status.pendingKind);   // in the "ready" prep bucket (fix or pro) - drives the prep view + its inline buttons
  // A grid needing a listen, on a row the app can put on a deck (status.fixHome).
  const needsCheck = (r) => !!(r && r.status && r.status.grid === "review" && (r.status.fixHome === "set" || r.status.fixHome === "disk"));
  // ...and grid work on a row whose audio is still in the cloud: shown and counted, never written (Download first).
  const isCloudRow = (r) => !!(r && r.status && r.status.fixHome === "cloud" && (r.status.grid === "proposed" || r.status.grid === "review"));
  const needsAttn = (r) => isPendingRow(r) || needsCheck(r) || isCloudRow(r);
  // Reorder ONLY inside a CRATE, viewing its order ("order" sort), unfiltered: a sorted/filtered drop would overwrite the order.
  const canReorder = () => srcSel.kind === "crate" && sortKey === "order" && !filtersActive();

  // ---------- render ----------
  // "#" = POSITION; a sort or filter only changes the display, never a crate's saved order.
  function renderHead() {
    setCols();   // the # column comes and goes with the node (hasOrder), and a stale template shifts every column
    const headCells = visCols().map((c) => {
      const isOrder = c.key === "order";
      const sorted = c.key === sortKey;                          // active sort column (# is one of them now)
      const sorted2 = !sorted && c.key === sortKey2;             // SECONDARY sort column (Shift+click) - dimmer arrow
      const arr = sorted && !isOrder && c.key !== "status" ? (sortDir > 0 ? "▲" : "▼")
                : sorted2 && c.key !== "status" ? (sortDir2 > 0 ? "▲" : "▼") : "";   // # = manual order (no arrow); Status is dot-narrow
      const lab = c.key === "color" ? '<span class="libColIcon" data-hint="Color - the clip color from Live"></span>'   // Color header = a little empty rounded square, not the word
                : c.key === "status" ? '<span class="libStatIcon" data-hint="Status - Ready (green): loads instantly. Check (amber): look at the grid. Fix (orange): a grid fix is ready, press Fix. Not ready (hollow): a load prepares it in a few seconds, Analyze makes it instant. As is (marked Never auto-warp): every load plays it as it is. A cloud = online only, red = the file is missing. Hover a row dot for the detail"></span>'   // Status header = a small ring (the column is dot-narrow, no room for the word)
                : esc(c.label);
      // every header cell explains itself in the status bar
      const tip = ' data-hint="' + esc(isOrder ? (playedF === "pl" ? "Order - the order you played them (your set list); click to sort by it"
                                                  : srcSel.kind === "crate" ? "Order - this crate's order; click to sort by it, then drag rows to reorder (filters clear)"
                                                                  : "Position - where the clip sits in the Live set (track, then scene); click to sort by it")
                                              : c.label + " - click to sort, Shift+click for a secondary sort, drag headers to reorder") + '"';
      const arrSpan = c.key === "status" ? "" : `<span class="arr">${arr}</span>`;   // no arr slot for Status (it would squish the ring)
      return `<div class="libCol ${c.cls} ${c.num ? "libNum" : ""} ${sorted ? "sorted" : sorted2 ? "sorted2" : ""}" data-k="${c.key}" draggable="true"${tip}>${lab}${arrSpan}<span class="libColRz" data-k="${c.key}"></span></div>`;
    });
    headEl.innerHTML = headCells.join("");
    headEl.querySelectorAll(".libCol").forEach((el) => (el.onclick = (e) => {
      if (e.target.closest(".libColRz")) return;            // dragging a column divider, not sorting
      const k = el.dataset.k;
      if (e.shiftKey && k !== "order" && k !== sortKey) {   // Shift+click = SECONDARY sort (breaks the primary's ties): asc -> desc -> off
        if (sortKey2 !== k) { sortKey2 = k; sortDir2 = 1; }
        else if (sortDir2 === 1) sortDir2 = -1;
        else sortKey2 = null;
        saveSort(); apply(); return;
      }
      const home = homeSort();
      if (k === "order") { sortKey = "order"; sortDir = 1; }   // # -> jump back to the order (crate / set position / play order)
      else if (k !== sortKey) { sortKey = k; sortDir = k === "addedAt" ? -1 : 1; }    // first click -> ascending (Added: newest first)
      else if (sortDir === (k === "addedAt" ? -1 : 1)) sortDir = -sortDir;           // second click -> the other way
      else { sortKey = home.key; sortDir = home.dir; }        // third click -> back home (# where it exists, else Title)
      if (sortKey2 === sortKey) sortKey2 = null;               // the new primary absorbs the old secondary
      saveSort();
      apply();
    }));
  }

  // ---------- Match filter: THE 6-KEY RULE (ui/key-shift.js): wheel number +/-1, either letter ----------
  const keyCompatible = (a, b) => window.KeyShift.keyCompatible(a, b);
  // within 8% of the reference tempo at 1x, or at half/double time (a valid feel change)
  function bpmCompatible(a, b) {
    if (!(a > 0) || !(b > 0)) return false;
    return [0.5, 1, 2].some((m) => Math.abs(a * m - b) / b <= 0.08);
  }
  // Match reference: the most recently STARTED playing deck, else the selected row, else none.
  function matchRef() {
    const pf = (window.djPlayingFiles ? window.djPlayingFiles() : []).filter(Boolean);
    const file = pf.includes(lastPlayFile) ? lastPlayFile : pf[0];
    let r = file ? rowById(file) : null;
    if (!r && selId != null) r = rowById(selId) || null;
    return r || null;
  }

  function matches(r, terms) {
    if (matchRefRow && r.id === matchRefRow.id) return true;   // the Match reference row ALWAYS stays visible (it's the context), whatever other filters say
    // Tracks/Loops (a clip with no length flag scans as a track); both on = everything, samples included.
    if (r.isLoop ? !kindLoops : !kindTracks) return false;
    if (playableF && !isPlayable(r)) return false;           // Playable chip: only what can go on a deck this second
    if (stemsF && !isSong(r)) return false;                  // Stems chip: only songs with stems
    if (playedF === "un" && r.playedAt) return false;        // Unplayed: hide what already rolled on a deck
    if (playedF === "pl" && !r.playedAt) return false;       // Played: only the history (ordered by playedAt in apply)
    if (attnF && !needsAttn(r)) return false;                 // the prep view: the rows the panel's line counts, and only those
    if (resultF && !resultFiles.has(r.file)) return false;    // a finished run's own rows (changed, or failed)
    if (keyFilter && r.key !== keyFilter) return false;
    if (bpmMin != null && (r.bpm == null || r.bpm < bpmMin)) return false;
    if (bpmMax != null && (r.bpm == null || r.bpm > bpmMax)) return false;
    if (matchRefRow) {
      if (matchRefKey && !keyCompatible(r.key, matchRefKey)) return false;
      if (matchRefRow.bpm != null && !bpmCompatible(r.bpm, matchRefRow.bpm)) return false;
    }
    if (!terms.length) return true;
    const hay = hayOf(r);
    return terms.every((t) => hay.includes(t));
  }
  // THE SEARCH (docs/history/library.md 9): one folded haystack per row (case/accent-insensitive), cached in a WeakMap: title, artist, album, genre,
  // comments, file name, folder, key, whole BPM. Every term must be found (AND). 50k rows: 70 ms to build once, 5 ms a search, 80 ms debounce.
  const fold = (x) => String(x == null ? "" : x).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const hayCache = new WeakMap();
  function hayOf(r) {
    let h = hayCache.get(r);
    if (h == null) { h = fold([r.title, r.artist, r.album, r.genre, r.comments, r.fileName, folderOf(r), r.key, r.bpm != null ? Math.round(r.bpm) : "", r.year || "", isSong(r) ? "stems " + r.stems.map((x) => x.role).join(" ") : ""].join(" ")); hayCache.set(r, h); }
    return h;
  }
  const forgetHay = (r) => { if (r) hayCache.delete(r); };

  function apply() {
    if (dragBusy) { if (!renderWant) traceDrag("render-deferred", { kind: "apply" }); renderWant = 2; return; }   // a row drag is in flight - see dragBusy
    const terms = fold(query.trim()).split(/\s+/).filter(Boolean);
    matchRefRow = matchOn ? matchRef() : null;
    matchRefKey = matchRefRow ? ((window.djDeckSoundingKey && window.djDeckSoundingKey(matchRefRow.id)) || matchRefRow.key || null) : null;
    if (srcSel.kind === "place" && extraDeep !== deepScope()) loadExtraRows();   // a search typed in a folder looks through its subtree: fetch (or drop) the subfolders' samples
    cratePos = new Map(); if (srcSel.kind === "crate") { const c = crateOf(srcSel.crate); (c ? c.files : []).forEach((f, i) => cratePos.set(f, i)); }
    if (sortKey === "order" && !hasOrder()) { const h = homeSort(); sortKey = h.key; sortDir = h.dir; }   // a # sort cannot survive into a node that has no #
    const col = COLS.find((c) => c.key === sortKey) || COLS[0];
    const col2 = sortKey2 && sortKey2 !== sortKey ? COLS.find((c) => c.key === sortKey2) : null;
    // Played view + "#" = the SET LIST, ordered by play time.
    const setList = playedF === "pl" && sortKey === "order";
    view = scopedPool().filter((r) => matches(r, terms)).sort((a, b) => setList
      ? (a.playedAt || 0) - (b.playedAt || 0)
      : (col.key === "addedAt" && (a.addedAt == null) !== (b.addedAt == null) ? (a.addedAt == null ? 1 : -1)   // no first-seen time (a set-only row) sorts last both ways
      : col.cmp(a, b) * sortDir) || (col2 ? col2.cmp(a, b) * sortDir2 : 0));
    if (songOpen.size) view = view.flatMap((r) => (isSong(r) && songOpen.has(r.id) ? [r, ...stemRowsOf(r)] : [r]));
    renderHead();
    renderList();
    syncGutter();   // a list that gains/loses its scrollbar keeps the header gutter in sync (gutter is stable, but cheap to reassert)
    syncCount();
    syncFiltStyles();
    syncPrep();   // prep-strip counts follow the rows (a just-applied run may have resolved fixes/review rows)
    $("#libClearF").hidden = !filtersActive();
  }
  // ACTIVE FILTER: a control narrowing the list goes Match-blue (.filt).
  function syncFiltStyles() {
    keySel.classList.toggle("filt", !!keyFilter);
    panel.querySelector(".libBpmRange").classList.toggle("filt", bpmMin != null || bpmMax != null);
    searchEl.parentElement.classList.toggle("filt", !!searchEl.value.trim());   // the search box joins the active-filter blue
  }
  // the count line: totals + Match reference + multi-selection count (runs live in the PREP panel)
  let countPrepFiles = [];   // the "N not ready" rows of the current scope (the count line's click prepares them)
  function syncCount() {
    const refTxt = matchRefRow ? " - matching " + [matchRefKey, matchRefRow.bpm != null ? Math.round(matchRefRow.bpm) + " BPM" : ""].filter(Boolean).join(" ") : "";
    const nSel = selView().length;
    const selTxt = nSel > 1 ? ` - ${nSel} selected` : "";
    const pool = scopedPool(), scopeName = srcSel.kind === "set" ? "this set" : srcSel.kind === "crate" ? ((crateOf(srcSel.crate) || {}).name || "crate") : srcSel.kind === "place" ? (srcSel.rel ? srcSel.rel.split("/").pop() : (placeOf(srcSel.place) || {}).name || "folder") : "";
    const nOnline = pool.reduce((a, r) => a + (r.avail === "online" ? 1 : 0), 0);
    const noun = pool.length && pool.every((r) => r.kind === "song") ? "song" : pool.some((r) => r.source === "disk" && (r.folderOnly || r.isLoop)) ? "file" : "track";   // a folder of samples or placeholders is not "tracks"
    const vN = view.reduce((a, r) => a + (r.kind === "stem" ? 0 : 1), 0);   // an open song's stems are part of their row
    const nBlocked = liveCaps && liveCaps.createClip === false ? pool.reduce((a, r) => a + (diskBlock(r) ? 1 : 0), 0) : 0;
    // "N not ready" is the button for the Prepare work left (status.needsPrep, catalog.js)
    const prepRows = pool.filter((r) => r.status && r.status.needsPrep && !diskBlock(r));
    const nPrep = prepRows.length;
    const total = `${pool.length} ${noun}${pool.length === 1 ? "" : "s"}${nOnline ? `, ${nOnline} online only` : ""}${nBlocked ? `, ${nBlocked} not in a Live Place` : ""}`;
    const line = (filtersActive() || srcSel.kind !== "all" ? `${vN} of ${total}${scopeName ? " in " + scopeName : ""}${refTxt}` : total) + selTxt;
    const liveAway = !!(act.live && act.live.known && !act.live.bridge);
    // With Live away and only Live's part owed, the phrase is not a button; it says what it waits for.
    const liveOnly = liveAway && prepRows.every((r) => r.status.analyzed);
    const prepHint = liveOnly
      ? `Waiting for Live - the app has read these ${nPrep} track${nPrep === 1 ? "" : "s"}; Live's own analysis (the beatgrid) runs by itself once Live is open and connected`
      : liveAway
      ? `Analyze - the app reads the waveform and key of these ${nPrep} track${nPrep === 1 ? "" : "s"} now; Live's own analysis (the beatgrid) runs by itself once Live is open and connected. Click to start`
      : `Analyze - Live analyzes each of these ${nPrep} track${nPrep === 1 ? "" : "s"} once and the app writes its beatgrid, waveform and key, so it loads instantly on any deck; the Live half runs while nothing plays. Click to start`;
    const prepTxt = !nPrep ? "" : liveOnly
      ? `, <span class="libCountWait" data-hint="${esc(prepHint)}">${nPrep} wait${nPrep === 1 ? "s" : ""} for Live</span>`
      : `, <span class="libCountAct" data-hint="${esc(prepHint)}">${nPrep} not ready</span>`;
    // THE HIDDEN PANEL'S WAY BACK: while the PREP panel is put away its work is named here, and the click brings it back
    const w = prepHidden ? prepWork() : null;
    const hid = w && (w.fix + w.pro || w.check || w.cloud)
      ? `, <span class="libCountPrep" data-hint="Show the prep panel - ${w.fix + w.pro ? plural(w.fix + w.pro, "track to fix", "tracks to fix") : ""}${w.fix + w.pro && w.check ? ", " : ""}${w.check ? plural(w.check, "track to check", "tracks to check") : ""}${w.cloud ? `${w.fix + w.pro || w.check ? ", " : ""}${w.cloud} waiting for a download` : ""}. Click to show it">${[w.fix + w.pro ? `${w.fix + w.pro} to fix` : "", w.check ? `${w.check} to check` : ""].filter(Boolean).join(", ") || `${w.cloud} to download`}</span>`
      : "";
    const searching = extraBusy && deepScope() ? " - searching subfolders…" : "";   // the folder's own rows show at once; the subtree's samples land a moment later, and this says so
    // A search in a narrower node says what All holds; the click widens with the search kept.
    const allN = query.trim() && srcSel.kind !== "all" ? allHits() : 0;
    const allTxt = allN > vN ? `, <span class="libCountAll" data-hint="Search everywhere - the same search over every track in the set and every folder">${fmtN(allN)} in All</span>` : "";
    countEl.innerHTML = esc(line) + prepTxt + hid + allTxt + esc(searching);
    countPrepFiles = liveOnly ? [] : prepRows.map((r) => r.file);
    syncAnalyzeLabel();   // the Analyze button mirrors the selection ("Analyze 12" = scoped run)
  }

  // The empty list SAYS WHY: a folder with files only in subfolders, or the control that narrowed it to nothing.
  function activeFilterNames() {
    const n = [];
    if (query.trim()) n.push(`the search "${query.trim()}"`);
    if (!kindTracks || !kindLoops) n.push(kindTracks ? "Tracks only" : "Loops only");
    if (playedF === "un") n.push("Unplayed"); else if (playedF === "pl") n.push("Played");
    if (matchOn) n.push("Match"); if (playableF) n.push("Ready"); if (stemsF) n.push("Stems"); if (attnF) n.push("the prep view"); if (resultF) n.push("the run's own tracks");
    if (keyFilter) n.push("Key " + keyFilter);
    if (bpmMin != null || bpmMax != null) n.push("the BPM range");
    return n;
  }
  const allHits = () => { const terms = fold(query.trim()).split(/\s+/).filter(Boolean); return rows.reduce((a, r) => a + (matches(r, terms) ? 1 : 0), 0); };   // what All would list for the current search and filters
  function emptyReason() {
    const pool = scopedPool();
    if (!pool.length) {
      if (srcSel.kind === "place" && srcSel.rel) return "No files in this folder itself - open a subfolder, or All to search everything.";
      if (srcSel.kind === "place") return "No files at the top of this folder - open a subfolder, or All to search everything.";
      if (srcSel.kind === "crate") return "This crate is empty - drag tracks onto it.";
      if (srcSel.kind === "set") return "No audio clips in this Live set.";
      return "No tracks here yet.";
    }
    // Loops soloed in All finds only the set's loop clips: a folder's short files are samples, out of the merged list.
    if (srcSel.kind === "all" && kindLoops && !kindTracks) return "Loops only in All shows the set's loop clips - samples live in their folders.";
    if (stemsF && activeFilterNames().length === 1) return srcSel.kind === "all" ? "No songs with stems in the Library - a song is a project's .als, or a folder of stem files of one length." : "No songs with stems here - Stems in All lists every song in the Library.";
    const n = activeFilterNames();
    const allN = query.trim() && srcSel.kind !== "all" ? allHits() : 0;
    return n.length ? `No matches - ${n.join(", ")} narrow${n.length === 1 ? "s" : ""} the list (the X in the toolbar clears them).` : "No matches.";
  }
  // Status dot: ORANGE = grid fix ready; red = not warped; amber = suspect (markers, not Pro, tempo vs tag, review); green = healthy.
  // Cached-or-not is not a problem; it rides the hover line.
  const warpClass = (s) => (s.state === "fix" ? "fix" : s.state === "bad" ? "bad" : s.state === "warn" ? "warn" : "ok");
  // ================= THE SOURCES COLUMN =================
  const CHEV_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
  const PLUS_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M12 5v14"/></svg>';
  const fmtN = (n) => (n == null ? "" : String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ","));
  const saveSrc = () => { save("libSrc", JSON.stringify(srcSel)); save("libSrcOpen", JSON.stringify([...expanded])); };
  // walk = the browse knob passing over a node: it shows the node but never retargets "Add to crate"
  function setSrc(sel, reapply = true, walk = false) {
    srcSel = sel; saveSrc();
    if (sel.kind === "crate" && !walk) lastCrate = sel.crate;
    loadSortFor();                                              // every node remembers its own sort (docs/library.md 6)
    if (sel.kind === "place") {                                 // a chosen Place opens and so do a folder's ancestors; the knob passing a node never opens it
      if (!walk) expanded.add(nodeKey(sel.place, ""));
      if (sel.rel) { const parts = sel.rel.split("/"); for (let i = 0; i < parts.length; i++) expanded.add(nodeKey(sel.place, parts.slice(0, i).join("/"))); }
      saveSrc();
    }
    extraRows = [];
    renderSources();
    if (reapply) { clearTimeout(followT); followT = 0; apply(); loadExtraRows(); }
    autoPrepMuted = false;   // choosing a node is a gesture again: a Cancel's quiet ends here
    autoPrepTick();
  }
  // THE LIST FOLLOWS THE KNOB WHEN IT PAUSES (re-listing is 25 ms a step on 50k rows): the tree cursor moves at once, the list SRC_FOLLOW_MS after.
  var followT = 0;
  const SRC_FOLLOW_MS = 120;
  function followSrc() { if (!followT) return; clearTimeout(followT); followT = 0; apply(); loadExtraRows(); }
  let extraSeq = 0, extraDeep = false, extraBusy = false;   // extraDeep = depth the extraRows were fetched at; extraBusy = a fetch in flight
  var extraLoad = null;                                         // the latest extraRows fetch: a Press decides on the list it brings
  function loadExtraRows() { return (extraLoad = fetchExtraRows()); }
  async function extraSettled() { let p; do { p = extraLoad; await p; } while (p !== extraLoad); }
  async function fetchExtraRows() {                             // the folder's samples + placeholders, or crate members the track list lacks
    const seq = ++extraSeq, sel = srcSel;
    try {
      let fetched;
      if (sel.kind === "place" && placeOf(sel.place)) {
        extraDeep = deepScope(); extraBusy = true; syncCount();
        const r = await fetch(`/api/library/folder?place=${encodeURIComponent(sel.place)}&rel=${encodeURIComponent(sel.rel || "")}${extraDeep ? "&deep=1" : ""}`, { cache: "no-store" });
        fetched = ((await r.json()).rows || []).filter((x) => x.isLoop || x.folderOnly || x.avail !== "ok");
      } else if (sel.kind === "crate" && crateOf(sel.crate)) {   // a loop dropped on a crate is a member like any other
        const ids = crateOf(sel.crate).files.filter((f) => !rows.some((r) => r.id === f));
        if (!ids.length) fetched = [];
        else { const r = await fetch("/api/library/rows", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) }); fetched = (await r.json()).rows || []; }
      } else fetched = [];
      if (seq !== extraSeq) return;                              // a newer selection won
      extraBusy = false;
      if (!fetched.length && !extraRows.length) { syncCount(); return; }
      extraRows = fetched;
      apply();
    } catch { if (seq === extraSeq) { extraBusy = false; syncCount(); } }
  }
  // THE TREE SHOWS NAMES (docs/library.md 6): no counts (those are hints); after the name only a STATE mark: cloud, scanning ring, unplugged.
  // Lucide "cloud" - the online-only mark
  const CLOUD_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>';
  const SCAN_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';   // Lucide "loader-circle"
  const UNPLUG_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 5 3-3"/><path d="m2 22 3-3"/><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/></svg>';   // Lucide "unplug"
  const BAN_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>';   // Lucide "ban" - a folder this Live cannot load from
  const nodeMark = (c, pl) => pl && pl.scanning ? SCAN_SVG : pl && !pl.mounted ? UNPLUG_SVG : (c && c.online > (c.tracks || 0) ? CLOUD_SVG : "");
  // BELOW THE FLOOR, ONCE PER FOLDER (docs/library.md 4, 9): the mark and reason on the folder NODE.
  const folderBlocked = (abs) => !!(liveCaps && liveCaps.createClip === false && diskBlock({ source: "disk", file: abs + "/x" }));
  const floorHint = () => `Not a Live Place on this Live ${liveCaps && liveCaps.versionStr ? liveCaps.versionStr : ""} - add it in Live (Places > Add Folder) or update Live`.replace("  ", " ");
  // the count sentence of a node's hint: "1,204 tracks, 12 samples, 980 online only" / "a folder of 2,370 samples" / "no tracks"
  const nodeCounts = (c) => { c = c || {}; const t = c.tracks || 0;
    const smp = c.samples ? `${fmtN(c.samples)} sample${c.samples === 1 ? "" : "s"}` : "";
    if (!t) return smp ? `a folder of ${smp}` + (c.online ? `, ${fmtN(c.online)} online only` : "") : (c.online ? `${fmtN(c.online)} online only, nothing on this computer yet` : "no tracks");
    return `${fmtN(t)} track${t === 1 ? "" : "s"}${smp ? `, ${smp}` : ""}${c.online ? `, ${fmtN(c.online)} online only` : ""}`; };
  const UNPLUGGED = "not found - moved, renamed or unplugged; Relocate, or plug the drive in";
  // two folders with one name read "Music (Dropbox)" / "Music (DJTEST)": the parent folder or volume, only on a collision
  function placeLabel(pl) {
    const same = places.filter((p) => p.name.toLowerCase() === String(pl.name || "").toLowerCase());
    if (same.length < 2) return pl.name;
    const segs = String(pl.root || "").split(/[\\/]+/).filter(Boolean);
    return segs.length > 1 ? `${pl.name} (${segs[segs.length - 2]})` : pl.name;
  }
  function unreadable(n) { return `${fmtN(n)} folder${n === 1 ? "" : "s"} could not be read (macOS: System Settings > Privacy > Files and Folders)`; }
  function srcNodeHtml({ key, label, mark = "", depth, on, open, hasKids, cls = "", hint = "", drag = false }) {
    return `<div class="libSrcNode ${on ? "on" : ""} ${cls}" data-key="${esc(key)}" style="--d:${depth}"${drag ? ' draggable="true"' : ""}${hint ? ` data-hint="${esc(hint)}"` : ""}>`
      + `<span class="libSrcChev ${hasKids ? "" : "none"} ${open ? "open" : ""}">${hasKids ? CHEV_SVG : ""}</span>`
      + `<span class="libSrcLbl">${esc(label)}</span>${mark ? `<span class="libSrcMark">${mark}</span>` : ""}</div>`;
  }
  function renderSources() {
    if (srcEl.querySelector(".libSrcEdit")) return;                    // a crate name is being typed: a scan tick or a drives push must not take the input away
    crateDrag = null;                                                  // a crate drag whose node this render replaces fires no dragend we can hear
    const setN = rows.reduce((a, r) => a + (r.source !== "disk" ? 1 : 0), 0);
    const parts = [];
    const isOn = (k, pid, rel) => srcSel.kind === k && (k !== "place" || (srcSel.place === pid && (srcSel.rel || "") === (rel || "")));
    // THREE LABELS (no data-key); All and This set above the first. Crates and Folders carry their add button.
    const groupHtml = (label, add, hint) => `<div class="libSrcGroup">${label}${add ? `<button class="libSrcGroupAdd" data-add="${add}" data-hint="${esc(hint)}">${PLUS_SVG}</button>` : ""}</div>`;
    parts.push(srcNodeHtml({ key: "all", label: "All", depth: 0, on: isOn("all"), hint: `All - every track in the set and in every folder (${fmtN(rows.length)} track${rows.length === 1 ? "" : "s"})` }));
    parts.push(srcNodeHtml({ key: "set", label: "This set", depth: 0, on: isOn("set"), hint: `This set - the audio clips in the open Live set (${fmtN(setN)})` }));
    // CRATES (docs/library.md 6): the DJ's own ordered lists, one node each; drop rows on one to add them
    parts.push(groupHtml("Crates", "crate", "New crate - an ordered list you build by dropping rows on it (a set order, a night, a mood)"));
    crates.forEach((c) => parts.push(srcNodeHtml({ key: "c:" + c.id, label: c.name, depth: 0, on: srcSel.kind === "crate" && srcSel.crate === c.id, cls: "crate", drag: true, hint: `${c.name} - a crate: ${fmtN(c.files.length)} track${c.files.length === 1 ? "" : "s"} in your order; drop rows here to add them, drag it above or below another crate to move it, right-click to rename, add to set or remove` })));
    if (!crates.length) parts.push(`<div class="libSrcEmpty">No crates yet</div>`);
    const kids = (pid, rel, depth) => {
      const list = treeKids.get(nodeKey(pid, rel)); if (!list) return "";
      return list.map((k) => {
        const open = expanded.has(nodeKey(pid, k.rel));
        const plk = placeOf(pid), blk = plk && folderBlocked(plk.root + "/" + k.rel);
        return srcNodeHtml({ key: "n:" + pid + "|" + k.rel, label: k.name, mark: blk ? BAN_SVG : nodeMark(k), depth, on: isOn("place", pid, k.rel), open, hasKids: !!k.hasKids, cls: blk ? "noload" : "", hint: `${k.name} - ${nodeCounts(k)}; ${blk ? floorHint() + "; " : ""}click to show, right-click to exclude` })
          + (open ? kids(pid, k.rel, depth + 1) : "");
      }).join("");
    };
    const placeNode = (pl) => {
      const c = pl.counts || {};
      const open = expanded.has(nodeKey(pl.id, ""));
      if (pl.tree && pl.tree.kids && !treeKids.has(nodeKey(pl.id, ""))) treeKids.set(nodeKey(pl.id, ""), pl.tree.kids);
      const sp = pl.scanProgress;
      const state = pl.scanning ? (sp && sp.total ? `scanning: ${fmtN(sp.done)} of ${fmtN(sp.total)}` : "scanning") : !pl.mounted ? (pl.bound === false ? "not on this computer - Relocate to its folder here" : UNPLUGGED) : nodeCounts(c) + (pl.errors ? " - " + unreadable(pl.errors) : "");
      const blk = pl.mounted && !pl.scanning && folderBlocked(pl.root);
      parts.push(srcNodeHtml({ key: "n:" + pl.id + "|", label: placeLabel(pl), mark: blk ? BAN_SVG : nodeMark(c, pl), depth: 0, on: isOn("place", pl.id, ""), open, hasKids: !!(pl.tree && pl.tree.hasKids), cls: "place" + (pl.mounted ? "" : " unmounted") + (pl.scanning ? " scanning" : "") + (blk ? " noload" : ""), hint: `${pl.root} - ${state}; ${blk ? floorHint() + "; " : ""}right-click for Rescan, Relocate, Reveal, ${pl.from === "drive" ? "Forget" : "Remove"}` }));
      if (open) parts.push(kids(pl.id, "", 1));
    };
    parts.push(groupHtml("Folders", "folder", "Add folder - browse your music on disk from here (a Place); dragging a folder onto the panel also works"));
    const userPlaces = places.filter((pl) => pl.from !== "drive");
    for (const pl of userPlaces) placeNode(pl);
    if (!userPlaces.length && !suggestions.length) parts.push(`<div class="libSrcEmpty">No folders yet</div>`);
    // below the floor Live's own Places come FIRST under ours, with the one line that says why: only those can load
    if (suggestions.length && liveCaps && liveCaps.createClip === false) parts.push(`<div class="libSrcNote">Only Live's own Places can load on this Live${liveCaps.versionStr ? " " + esc(liveCaps.versionStr) : ""}</div>`);
    for (const sg of suggestions) parts.push(`<div class="libSrcNode suggest" data-root="${esc(sg.root)}" data-hint="${esc(sg.root)} - one of Live's Places; click to add it as a folder here"><span class="libSrcChev none"></span><span class="libSrcLbl">${esc(sg.name)}</span><span class="libSrcMark">${PLUS_SVG}</span></div>`);
    parts.push(`<div class="libSrcAddPath" hidden><input type="text" placeholder="/path/to/music folder" spellcheck="false" /></div>`);
    // DRIVES: a drive added as a folder keeps its node here (unplugged too), then every mounted volume that is not a folder yet
    const drivePlaces = places.filter((pl) => pl.from === "drive");
    const freeVols = drives.filter((v) => !places.some((pl) => foldP(pl.root) === foldP(v.root)));
    if (drivePlaces.length || freeVols.length) {
      parts.push(groupHtml("Drives"));
      for (const pl of drivePlaces) placeNode(pl);
      for (const v of freeVols) parts.push(`<div class="libSrcNode suggest drive" data-drive="${esc(v.root)}" data-name="${esc(v.name)}" data-hint="${esc(v.name)} - a drive; click to add it as a folder here"><span class="libSrcChev none"></span><span class="libSrcLbl">${esc(v.name)}</span><span class="libSrcMark">${PLUS_SVG}</span></div>`);
    }
    srcEl.innerHTML = parts.join("");
  }
  // A remembered selection deeper than one level: fetch its ancestors in order so it renders.
  let revealT = 0;
  async function revealSelNode() {
    if (srcSel.kind !== "place" || !srcSel.rel || !placeOf(srcSel.place)) return;
    const pid = srcSel.place, parts = srcSel.rel.split("/"), tk = ++revealT;
    for (let i = 0; i < parts.length; i++) {
      const rel = parts.slice(0, i).join("/");
      if (!treeKids.has(nodeKey(pid, rel))) await expandNode(pid, rel);
      if (tk !== revealT || srcSel.kind !== "place" || srcSel.place !== pid) return;   // the user moved on
    }
    renderSources();
  }
  async function expandNode(pid, rel) {
    const k = nodeKey(pid, rel);
    if (!treeKids.has(k)) {
      try { const r = await fetch(`/api/library/tree?place=${encodeURIComponent(pid)}&rel=${encodeURIComponent(rel || "")}`, { cache: "no-store" }); const d = await r.json(); treeKids.set(k, (d.node && d.node.kids) || []); } catch { treeKids.set(k, []); }
    }
    expanded.add(k); saveSrc(); renderSources();
  }
  srcEl.addEventListener("click", async (e) => {
    const add = e.target.closest(".libSrcGroupAdd");
    if (add) { if (add.dataset.add === "folder") pickFolder(); else newCrateInput((name) => crateOp("", { name })); return; }
    const node = e.target.closest(".libSrcNode"); if (!node) return;
    if (node.classList.contains("confirm") || node.classList.contains("editing")) return;   // its buttons and input handle themselves
    if (node.dataset.drive) { addPlace(node.dataset.drive, "drive", node.dataset.name); return; }
    if (node.classList.contains("suggest")) { addPlace(node.dataset.root, "live"); return; }
    const key = node.dataset.key;
    const sel = nodeSel(key); if (!sel) return;
    if (sel.kind !== "place") { setSrc(sel); return; }
    const k = nodeKey(sel.place, sel.rel);
    if (e.target.closest(".libSrcChev") && !e.target.closest(".none")) {   // the chevron toggles, the label selects
      if (expanded.has(k)) { expanded.delete(k); saveSrc(); renderSources(); } else expandNode(sel.place, sel.rel);
      return;
    }
    setSrc(sel);
    if (!expanded.has(k)) expandNode(sel.place, sel.rel);
  });
  function nodeSel(key) {   // a tree node's data-key -> the selection it stands for
    if (key === "all" || key === "set") return { kind: key };
    if (key && key.startsWith("c:")) return { kind: "crate", crate: key.slice(2) };
    const m = /^n:([^|]+)\|(.*)$/.exec(key || "");
    return m ? { kind: "place", place: m[1], rel: m[2] } : null;
  }
  srcEl.addEventListener("contextmenu", (e) => {
    const node = e.target.closest(".libSrcNode"); if (!node) return;
    const ck = node.dataset.key || "";
    if (ck.startsWith("c:")) {                                   // a crate: Rename, Add to set (in crate order), Remove
      e.preventDefault();
      const c = crateOf(ck.slice(2)); if (!c) return;
      const diskN = c.files.filter((f) => { const r = rowById(f); return r && r.source === "disk" && r.avail !== "online" && !(r.status && r.status.missing) && !diskBlock(r); }).length;
      showMenu(e.clientX, e.clientY, [
        { label: "Rename crate", onClick: () => crateInput(node, c.name, (name) => crateOp("rename", { id: c.id, name })) },
        { label: diskN ? `Add crate to set (${diskN} track${diskN === 1 ? "" : "s"})` : "Add crate to set", disabled: !diskN,
          hint: "Add crate to set - prepare the crate's folder tracks and keep the clips in the \"DJ Waveforms Library\" track of the set, in crate order (tracks already in the set are skipped)",
          onClick: () => addToSet(c.files) },
        { sep: true },
        { label: "Remove crate", hint: "Remove - delete this crate (the tracks themselves are not touched)", onClick: () => c.files.length ? crateConfirmRemove(node, c) : crateOp("remove", { id: c.id }) },
      ]);
      return;
    }
    const m = /^n:([^|]+)\|(.*)$/.exec(ck); if (!m) return;
    e.preventDefault();
    const pid = m[1], rel = m[2], pl = placeOf(pid); if (!pl) return;
    const items = [];
    if (!rel) {
      items.push({ label: "Rescan", hint: "Rescan - walk the folder again for new, changed and removed files", onClick: () => placeOp("rescan", { id: pid }) });
      items.push({ label: "Download folder...", hint: "Download folder - bring every online-only file under this folder onto this computer (a confirm names the count and the size first)", onClick: () => downloadFolder(pid, "", node) });
      items.push({ label: "Relocate...", hint: "Relocate - point this Place at the folder's new location (edits, played marks and order follow)", onClick: () => relocatePlace(pid) });
      items.push({ label: "Find lost tracks", hint: "Find lost tracks - look for the files that left this folder in every folder you added, by size and date; their edits and crate slots follow", onClick: () => findLostIn(pid, "") });
      if (window.djDesktop && window.djDesktop.reveal) items.push({ label: window.djDesktop.platform === "win32" ? "Reveal in Explorer" : "Reveal in Finder", onClick: () => window.djDesktop.reveal(pl.root) });
      pushFolderCrateItems(items, pid, rel);
      items.push({ sep: true });
      items.push(pl.from === "drive"
        ? { label: "Forget drive", hint: "Forget drive - take this drive out of the Library (your edits and played marks are kept in case you add it again)", onClick: () => placeOp("remove", { id: pid }) }
        : { label: "Remove folder", hint: "Remove - take this folder out of the Library (your edits and played marks are kept in case you add it again)", onClick: () => placeOp("remove", { id: pid }) });
    } else {
      const ex = (pl.excludes || []).includes(rel);
      items.push({ label: "Download folder...", hint: "Download folder - bring every online-only file under this folder onto this computer (a confirm names the count and the size first)", onClick: () => downloadFolder(pid, rel, node) });
      items.push({ label: "Find lost tracks", hint: "Find lost tracks - look for the files that left this folder in every folder you added, by size and date; their edits and crate slots follow", onClick: () => findLostIn(pid, rel) });
      items.push({ label: ex ? "Include folder" : "Exclude folder", hint: ex ? "Include - scan this folder again" : "Exclude - drop this folder (a sample pack, say) from the Library entirely; right-click again to include it", onClick: () => placeOp("exclude", { id: pid, rel, on: !ex }) });
      if (window.djDesktop && window.djDesktop.reveal) items.push({ label: window.djDesktop.platform === "win32" ? "Reveal in Explorer" : "Reveal in Finder", onClick: () => window.djDesktop.reveal(pl.root + "/" + rel) });
      pushFolderCrateItems(items, pid, rel);
    }
    showMenu(e.clientX, e.clientY, items);
  });
  // ---- crate actions (docs/library.md 6). Every mutation answers with the crate; the list re-applies. ----
  async function crateOp(op, body) {
    try {
      const r = await fetch("/api/library/crates" + (op ? "/" + op : ""), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json();
      if (d.error) { toast(d.error); return null; }
      if (op === "remove") { crates = crates.filter((c) => c.id !== body.id); if (srcSel.kind === "crate" && srcSel.crate === body.id) setSrc({ kind: "all" }, false); }
      else if (d.crate) { const i = crates.findIndex((c) => c.id === d.crate.id); if (i >= 0) crates[i] = d.crate; else crates.push(d.crate); }
      renderSources();
      if (op === "" && d.crate) setSrc({ kind: "crate", crate: d.crate.id }); else { apply(); if (srcSel.kind === "crate") loadExtraRows(); }   // a member the track list does not hold (a loop) rides extraRows
      return d;
    } catch { toast("Crate action failed"); return null; }
  }
  // the node's label becomes a text input (New crate / Rename): Enter commits, Escape or a click elsewhere cancels
  function crateInput(node, initial, onDone) {
    const lbl = node.querySelector(".libSrcLbl"); if (!lbl) return;
    node.classList.add("editing");
    const inp = document.createElement("input"); inp.type = "text"; inp.className = "libSrcEdit"; inp.value = initial; inp.spellcheck = false; inp.placeholder = "Crate name";
    lbl.textContent = ""; lbl.appendChild(inp); inp.focus(); inp.select();
    let done = false;
    const finish = (commit) => { if (done) return; done = true; const v = inp.value.trim(); inp.onblur = null; inp.remove(); if (commit && v && v !== initial) onDone(v); else renderSources(); };
    inp.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") finish(true); else if (e.key === "Escape") finish(false); };
    inp.onblur = () => finish(true);
    inp.onclick = (e) => e.stopPropagation();
  }
  // NEW CRATE is typed in a temporary node under the last crate; Escape or an empty name drops it.
  function newCrateInput(onDone) {
    const cur = srcEl.querySelector(".libSrcNode.editing"); if (cur) { const i = cur.querySelector("input"); if (i) i.focus(); return; }
    const all = srcEl.querySelectorAll('.libSrcNode[data-key^="c:"]'), empty = srcEl.querySelector(".libSrcEmpty");
    const after = all.length ? all[all.length - 1] : [...srcEl.querySelectorAll(".libSrcGroup")][0];
    if (!after) return;
    if (empty && !all.length) empty.remove();
    const node = document.createElement("div"); node.className = "libSrcNode crate"; node.style.setProperty("--d", 0);
    node.innerHTML = `<span class="libSrcChev none"></span><span class="libSrcLbl"></span>`;
    after.insertAdjacentElement("afterend", node);
    crateInput(node, "", onDone);
  }
  // REMOVE CRATE asks in place ("Remove?"), only when the crate has tracks; Escape or a click elsewhere cancels.
  function crateConfirmRemove(node, c) {
    node.classList.add("confirm"); node.draggable = false;
    node.innerHTML = `<span class="libSrcChev none"></span><span class="libSrcLbl">Remove?</span><button class="libSrcYes">Remove</button><button class="libSrcNo">Cancel</button>`;
    const off = () => { window.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", key, true); };
    const away = (e) => { if (!node.contains(e.target)) { off(); renderSources(); } };
    const key = (e) => { if (e.key === "Escape") { e.stopPropagation(); off(); renderSources(); } };
    window.addEventListener("pointerdown", away, true); window.addEventListener("keydown", key, true);
    node.querySelector(".libSrcYes").onclick = (e) => { e.stopPropagation(); off(); crateOp("remove", { id: c.id }); };
    node.querySelector(".libSrcNo").onclick = (e) => { e.stopPropagation(); off(); renderSources(); };
  }
  // add rows to a crate from the row menu / a drop on the node; a new crate is named inline at the New crate node
  async function addRowsToCrate(id, rowsToAdd) {
    rowsToAdd = (rowsToAdd || []).filter((r) => r && r.kind !== "stem");   // a stem row is part of its song, never a crate member
    const c = crateOf(id); if (!c || !rowsToAdd.length) return;
    const d = await crateOp("add", { id, files: rowsToAdd.map((r) => r.id) });
    if (d) toast(d.added ? `Added ${d.added} to ${c.name}` : (rowsToAdd.length === 1 ? "Already in " + c.name : "All already in " + c.name), "hint");
  }
  // A folder goes into a crate WHOLE (deep=1), tracks only.
  async function folderTrackRows(pid, rel) {
    try {
      const r = await fetch(`/api/library/folder?place=${encodeURIComponent(pid)}&rel=${encodeURIComponent(rel || "")}&deep=1`, { cache: "no-store" });
      return ((await r.json()).rows || []).filter((x) => !x.isLoop && !x.folderOnly);
    } catch { toast("Could not read the folder"); return []; }
  }
  function pushFolderCrateItems(items, pid, rel) {
    items.push({ sep: true });
    for (const c of crates) items.push({ label: "Add folder to crate: " + c.name,
      hint: `Add folder to crate - put every track in this folder and its subfolders into "${c.name}"`,
      onClick: async () => { const rs = await folderTrackRows(pid, rel); if (rs.length) addRowsToCrate(c.id, rs); else toast("No tracks in this folder"); } });
    items.push({ label: "Add folder to new crate...", hint: "New crate - name it in the sources column; every track in this folder and its subfolders goes in", onClick: () => {
      newCrateInput(async (name) => {
        const rs = await folderTrackRows(pid, rel);
        if (!rs.length) { toast("No tracks in this folder"); return; }
        const d = await crateOp("", { name, files: rs.map((r) => r.id) });
        if (d && d.crate) toast(`Added ${d.crate.files.length} to ${d.crate.name}`, "hint");
      });
    } });
  }
  async function placeOp(op, body) {
    try {
      const r = await fetch(`/api/library/places/${op}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json();
      if (d.error) { toast(d.error); return; }
      treeKids.forEach((_, k) => { if (k.startsWith(body.id + "|")) treeKids.delete(k); });   // removed or counts changed: re-fetch the nodes lazily
      await load();                                            // the merged list changed (the server re-merges); the Places ride the same GET
    } catch (e) { toast("Folder action failed"); }
  }
  async function addPlace(root, from, name) {
    if (!root) return;
    toast("Scanning " + (name || root.split(/[\\/]/).pop()) + "...", "hint");
    try {
      const r = await fetch("/api/library/places", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ root, from, name }) });
      const d = await r.json();
      if (d.error) { toast(d.error); return; }
      suggestions = suggestions.filter((x) => x.root !== root);
      await load();
      if (d.place) setSrc({ kind: "place", place: d.place.id, rel: "" });
    } catch { toast("Could not add the folder"); }
  }
  async function pickFolder() {
    if (window.djDesktop && window.djDesktop.pickFolder) {       // the native picker (Electron); several folders at once are fine
      const roots = await window.djDesktop.pickFolder().catch(() => []);
      for (const r of roots || []) await addPlace(r, "user");
      return;
    }
    const box = srcEl.querySelector(".libSrcAddPath"); if (!box) return;   // a browser tab: type the path
    box.hidden = false; const inp = box.querySelector("input"); inp.focus();
    inp.onkeydown = (e) => { if (e.key === "Enter") { const v = inp.value.trim(); box.hidden = true; if (v) addPlace(v, "user"); } else if (e.key === "Escape") box.hidden = true; };
    inp.onblur = () => { setTimeout(() => { box.hidden = true; }, 150); };
  }
  async function relocatePlace(pid) {
    const pl = placeOf(pid); if (!pl) return;
    let root = null;
    if (window.djDesktop && window.djDesktop.pickFolder) { const r = await window.djDesktop.pickFolder({ single: true }).catch(() => []); root = r && r[0]; }
    else { root = window.prompt("New location of " + pl.name + ":", pl.root); }
    if (root && root !== pl.root) placeOp("relocate", { id: pid, root });
  }
  async function loadSuggestions() {                             // Live's own Places, greyed under ours until accepted
    try { const r = await fetch("/api/library/places/suggest", { cache: "no-store" }); const d = await r.json(); suggestions = d.folders || []; renderSources(); } catch {}
  }
  // ---- Settings > Library > Folders: the same Places, filled from the light GET, following every load ----
  const setHead = document.getElementById("setPlacesHead"), setList = document.getElementById("setPlacesList");
  function renderSetPlaces(list) {
    if (!setHead || !setList) return;
    setHead.hidden = false; setList.hidden = false;
    const cnt = (pl) => { const c = pl.counts || {}; if (!pl.mounted) return pl.bound === false ? "not on this computer" : UNPLUGGED; const parts = [`${fmtN(c.tracks || 0)} tracks`]; if (c.samples) parts.push(`${fmtN(c.samples)} samples`); if (c.online) parts.push(`${fmtN(c.online)} online only`); return parts.join(", "); };
    setList.innerHTML = list.length
      ? list.map((pl) => `<div class="setPlace${pl.mounted ? "" : " unmounted"}" data-id="${esc(pl.id)}"><div class="setPlaceTxt"><div class="setPlaceName">${esc(placeLabel(pl))}</div><div class="setPlaceRoot" title="${esc(pl.root)}">${esc(pl.root)}</div><div class="setPlaceCounts">${cnt(pl)}</div></div><button class="set-btn setPlaceRm" type="button" data-hint="Remove - take this folder out of the Library (your edits are kept)">Remove</button></div>`).join("")
      : '<div class="setPlaceNone">No folders yet.</div>';
  }
  if (setList) {
    setList.addEventListener("click", (e) => { const b = e.target.closest(".setPlaceRm"); if (!b) return; const row = b.closest(".setPlace"); if (row) placeOp("remove", { id: row.dataset.id }); });
    const addBtn = document.getElementById("setPlacesAdd");
    if (addBtn) addBtn.addEventListener("click", () => {
      if (window.djDesktop && window.djDesktop.pickFolder) { pickFolder(); return; }
      const v = window.prompt("Folder of music to add:", ""); if (v && v.trim()) addPlace(v.trim(), "user");   // a plain browser tab has no native picker (the sources column's typed path is hidden with the panel)
    });
  }
  // A folder or Place that was DROPPED onto the panel (Finder) becomes a Place.
  panel.addEventListener("dragover", (e) => { if (isFileDrag(e)) { e.preventDefault(); } });
  panel.addEventListener("drop", (e) => {
    if (!isFileDrag(e)) return;
    const p = dropPath(e.dataTransfer); if (!p) return;
    e.preventDefault(); e.stopPropagation();
    if (!/\.[a-z0-9]{2,4}$/i.test(p)) addPlace(p, "user");        // no extension = a folder (a file drop onto the panel is not a load target)
  });
  // Online-only rows in view are re-stat'ed every 3 s while the panel is open, so a file made available fills in by itself.
  let restatAt = 0;                                                   // a rotating cursor: the first 200 alone left every later online row stale for good
  setInterval(async () => {
    if (!open || document.hidden) return;
    const online = view.filter((r) => r.avail === "online");
    if (!online.length) return;
    if (restatAt >= online.length) restatAt = 0;
    const ids = online.slice(restatAt, restatAt + 200).map((r) => r.id);
    restatAt += 200;
    try {
      const r = await fetch("/api/library/restat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) });
      const d = await r.json(); const changed = d.tracks || [];
      if (!changed.length) return;
      for (const t of changed) { const i = rows.findIndex((x) => x.id === t.id), j = extraRows.findIndex((x) => x.id === t.id); if (i >= 0) rows[i] = t; else if (j >= 0) extraRows[j] = t; else if (!t.isLoop && !t.folderOnly) rows.push(t); }
      apply();
      toast(changed.length === 1 ? `"${changed[0].title || changed[0].fileName}" is on this computer now` : `${changed.length} tracks arrived`, "hint");
    } catch {}
  }, 3000);
  // the mounted volumes (WS "drives", sent on change): the DRIVES group follows a drive plugged in or pulled out
  window.djLibDrives = (m) => { drives = Array.isArray(m.volumes) ? m.volumes : []; renderSources(); };
  // scan progress from the server (WS "libscan"): the Place node says so; a finished scan refreshes the list
  window.djLibScan = (m) => {
    if (!m.place) { if (m.phase === "done" && loadedOnce) load(false); return; }   // no Place: another computer's library.json landed (server-library onReload) - refetch the list
    const pl = placeOf(m.place); if (!pl) return;
    if (m.phase === "done") {
      pl.scanning = false; pl.scanProgress = null; pl.counts = m.counts || pl.counts;
      treeKids.forEach((_, k) => { if (k.startsWith(m.place + "|")) treeKids.delete(k); });
      pl.errors = m.errors | 0;
      if (m.truncated) act.note = `${pl.name} holds more files than the Library walks - some are not listed`;
      else if (m.errors) act.note = `${pl.name}: ${unreadable(m.errors)}`;
      syncAct(); load(); return;
    }
    if (!pl.scanning) actStart("scan");
    pl.scanning = true; pl.scanProgress = m.phase === "tags" ? { done: m.done | 0, total: m.total | 0 } : null;
    renderSources();   // the node turns its scanning mark; the progress is the hint and the activity line, never the label
    syncAct();
  };
  // THE TREE WALK (knob + keys): moving shows a node, never opens it; PRESS opens a folder with subfolders, else goes into its tracks; UP closes, else parent.
  const srcNodes = () => [...srcEl.querySelectorAll(".libSrcNode[data-key]")];
  const srcCurIdx = () => srcNodes().findIndex((n) => n.classList.contains("on"));
  const srcHasKids = () => !!srcEl.querySelector(".libSrcNode.on .libSrcChev:not(.none)");
  const showSrcCursor = () => { const n = srcEl.querySelector(".libSrcNode.on"); if (n) n.scrollIntoView({ block: "nearest" }); };
  const srcPageNodes = () => { const n = srcEl.querySelector(".libSrcNode"); return Math.max(3, Math.floor(srcEl.clientHeight / ((n && n.offsetHeight) || 26)) - 1); };
  function srcMove(steps) {
    const nodes = srcNodes(); if (!nodes.length) return;
    const cur = srcCurIdx(), i = clamp((cur < 0 ? 0 : cur) + steps, 0, nodes.length - 1);
    if (i === cur) return;
    const sel = nodeSel(nodes[i].dataset.key);
    if (sel) { setSrc(sel, false, true); showSrcCursor(); clearTimeout(followT); followT = setTimeout(followSrc, SRC_FOLLOW_MS); }
  }
  let pressChain = Promise.resolve();                           // presses run in order, each on the folder the one before opened
  function srcPress() { pressChain = pressChain.then(srcPressNow).catch(() => {}); }
  async function srcPressNow() {
    followSrc();
    await extraSettled();
    if (srcSel.kind === "place" && srcHasKids()) {
      const { place, rel } = srcSel, k = nodeKey(place, rel);
      if (!expanded.has(k)) { await expandNode(place, rel); return; }
      if (!scopedPool().length) { const kids = treeKids.get(k); if (kids && kids.length) { setSrc({ kind: "place", place, rel: kids[0].rel }, true, true); showSrcCursor(); } return; }
    }
    if (srcSel.kind === "crate") lastCrate = srcSel.crate;
    if (!view.length) return;                                   // nothing to go into, or the filters hide it: the empty list says why
    setBrowsePane("list");
    if (!cursorRow()) selectOnly(view[0].id);                   // back into the folder you left keeps its track
    paintSel(true);
  }
  function srcUp() {
    if (srcSel.kind !== "place") return;
    const { place, rel } = srcSel, k = nodeKey(place, rel);
    if (expanded.has(k) && srcHasKids()) { expanded.delete(k); saveSrc(); renderSources(); return; }
    if (!rel) return;
    setSrc({ kind: "place", place, rel: rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "" }, true, true);
    showSrcCursor();
  }
  window.addEventListener("keydown", (e) => {
    if (!open || !srcEl.matches(":hover")) return;
    if (window.djTypingTarget(e.target)) return;   // text fields only - a clicked switch or dropdown is not typing
    let hit = true;
    if (e.key === "ArrowDown") srcMove(1);
    else if (e.key === "ArrowUp") srcMove(-1);
    else if (e.key === "ArrowRight" || e.key === "Enter") srcPress();
    else if (e.key === "ArrowLeft" || e.key === "Backspace") srcUp();
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key !== " " || taBuf)) srcTypeAhead(e.key);
    else hit = false;
    if (hit) e.preventDefault();
  });
  // TYPE-AHEAD (Finder's): letters over the sources column jump to the next rendered node by prefix; buffer clears after TYPE_AHEAD_MS;
  // the same letter cycles. Keys bound in the keyboard map never reach here.
  let taBuf = "", taAt = 0;
  const TYPE_AHEAD_MS = 800;
  function srcTypeAhead(ch) {
    const now = performance.now();
    if (now - taAt > TYPE_AHEAD_MS) taBuf = "";
    taAt = now;
    const cycle = taBuf.length === 1 && ch.toLowerCase() === taBuf;
    if (!cycle) taBuf += ch.toLowerCase();
    const nodes = srcNodes(); if (!nodes.length) return;
    const cur = srcCurIdx();
    const name = (n) => ((n.querySelector(".libSrcLbl") || {}).textContent || "").toLowerCase();
    const from = (cycle || taBuf.length === 1) ? cur + 1 : Math.max(0, cur);
    for (let k = 0; k < nodes.length; k++) {
      const i = (from + k) % nodes.length;
      if (!name(nodes[i]).startsWith(taBuf)) continue;
      if (i !== cur) { const l = nodes[i].querySelector(".libSrcLbl"); if (l) l.click(); nodes[i].scrollIntoView({ block: "nearest" }); }
      return;
    }
  }
  // THE FOCUSED PANE for Scroll/Prev/Next/Page. Only the folder column shows focus, only once a controller put it there; a pointer press hands the knob back to the tracks.
  let browsePane = "list";
  function setBrowsePane(p) {
    p = p === "sources" ? "sources" : "list";
    if (p === "sources" && !srcShown) setSources(true);        // focusing a hidden column would be a dead press
    if (p === browsePane) return;
    if (p === "list") followSrc();
    browsePane = p;
    scrollAt = 0;                                               // a new pane starts a fresh turn
    srcEl.classList.toggle("paneFocus", p === "sources");
    panel.classList.toggle("srcFocus", p === "sources");
  }
  panel.addEventListener("pointerdown", () => setBrowsePane("list"), true);
  // ONE SCROLL LAW FOR BOTH PANES (docs/midi.md): fractions accumulate; a fresh gesture (quiet SCROLL_IDLE_MS or reversed) starts TWO TICKS SHORT
  // of a step; a delta already past a step gets no seed. EPS on the test, not the carry (ten 0.1s sum to 0.9999999999999999).
  let scrollAccum = 0, scrollAt = 0, scrollDir = 0;
  const SCROLL_IDLE_MS = 250;
  function browseSteps(d) {
    if (!d) return 0;
    const now = performance.now();
    if (now - scrollAt > SCROLL_IDLE_MS || (scrollDir && (d > 0) !== (scrollDir > 0))) scrollAccum = Math.abs(d) * 2 >= 1 ? 0 : (d > 0 ? 1 : -1) * (1 - 2 * Math.abs(d));
    scrollAt = now; scrollDir = d > 0 ? 1 : -1;
    scrollAccum += d;
    const whole = Math.trunc(scrollAccum + (scrollAccum > 0 ? 1e-9 : -1e-9));
    scrollAccum -= whole;
    return whole;
  }

  // A ROW DRAGGED ONTO A CRATE joins it (the whole multi-selection when a selected row is grabbed).
  const crateNodeAt = (e) => { const n = e.target.closest && e.target.closest(".libSrcNode"); return n && (n.dataset.key || "").startsWith("c:") ? n : null; };
  const clearCrateTarget = () => srcEl.querySelectorAll(".libSrcNode.dropTarget").forEach((n) => n.classList.remove("dropTarget"));
  srcEl.addEventListener("dragover", (e) => {
    if (!dragRow && !isRowDrag(e)) return;
    e.preventDefault(); hideHint(); hideInsert();
    const n = crateNodeAt(e); clearCrateTarget();
    if (n) { n.classList.add("dropTarget"); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; }
    else if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
  });
  const hideCrateInsert = () => { const l = srcEl.querySelector(".libSrcInsert"); if (l) l.style.display = "none"; };   // the crate-reorder line (below)
  srcEl.addEventListener("dragleave", (e) => { if (!srcEl.contains(e.relatedTarget)) { clearCrateTarget(); hideCrateInsert(); } });
  srcEl.addEventListener("drop", (e) => {
    if (!dragRow && !isRowDrag(e)) return;
    e.preventDefault(); clearCrateTarget();
    const n = crateNodeAt(e); if (!n) return;
    dropDone = true;
    const block = dragSet.length ? dragSet : (dragRow ? [dragRow] : []);
    const id = n.dataset.key.slice(2);
    traceDrag("drop-crate", { crate: id, n: block.length });
    endDrag();
    addRowsToCrate(id, block);
  });
  // CRATE REORDER (docs/history/library.md 9): a crate node drags above or below another; the drag carries a crate, never a row
  const CRATE_MIME = "application/x-djw-crate";
  var crateDrag = null;                                               // var: renderSources (hoisted) resets it and may run before this line (TDZ)
  const isCrateDrag = (e) => { const t = e.dataTransfer && e.dataTransfer.types; return !!(t && [].some.call(t, (x) => x === CRATE_MIME)); };
  // same rule as the track list: the line sits above the crate under the pointer; only the last crate's lower half means after it
  const crateDropAt = (e) => {
    const n = crateNodeAt(e); if (!n) return null;
    const all = srcEl.querySelectorAll('.libSrcNode[data-key^="c:"]'), r = n.getBoundingClientRect();
    return { n, before: n !== all[all.length - 1] || e.clientY < r.top + r.height / 2 };
  };
  srcEl.addEventListener("dragstart", (e) => {
    const n = crateNodeAt(e); if (!n) return;
    crateDrag = n.dataset.key.slice(2);
    try { e.dataTransfer.setData(CRATE_MIME, crateDrag); e.dataTransfer.effectAllowed = "move"; } catch {}  });
  srcEl.addEventListener("dragover", (e) => {
    if (!isCrateDrag(e)) return;                                        // the TYPE decides, never a remembered id: a re-render under the drag loses its dragend
    e.preventDefault();
    const at = crateDropAt(e);
    if (!at) { hideCrateInsert(); if (e.dataTransfer) e.dataTransfer.dropEffect = "none"; return; }
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    let l = srcEl.querySelector(".libSrcInsert");
    if (!l) { l = document.createElement("div"); l.className = "libSrcInsert"; srcEl.appendChild(l); }   // renderSources wipes it; made on demand
    const sr = srcEl.getBoundingClientRect(), r = at.n.getBoundingClientRect();
    l.style.top = Math.round((at.before ? r.top : r.bottom) - sr.top + srcEl.scrollTop) + "px";
    l.style.display = "block";
  });
  srcEl.addEventListener("drop", async (e) => {
    if (!isCrateDrag(e)) return;
    e.preventDefault(); hideCrateInsert();
    let id = ""; try { id = e.dataTransfer.getData(CRATE_MIME); } catch {}
    id = id || crateDrag; crateDrag = null;
    const at = crateDropAt(e); if (!at || !id) return;
    const target = at.n.dataset.key.slice(2); if (target === id) return;
    const order = crates.map((c) => c.id).filter((x) => x !== id);
    order.splice(order.indexOf(target) + (at.before ? 0 : 1), 0, id);
    try { const d = await (await postJson("/api/library/crates/move", { order })).json(); if (Array.isArray(d.crates)) { crates = d.crates; renderSources(); } else if (d.error) toast(d.error); } catch { toast("Could not move the crate"); }
  });
  srcEl.addEventListener("dragend", () => { crateDrag = null; hideCrateInsert(); });

  // a song's arrow opens and folds its stems (the row keeps its selection); a click on a stem row selects its song
  listEl.addEventListener("click", (e) => {
    const ch = e.target.closest && e.target.closest(".libSongChev");
    if (ch) { e.stopPropagation(); const rowEl = ch.closest(".libRow"); if (rowEl) toggleSong(rowEl.dataset.id); return; }
    const sr = e.target.closest && e.target.closest(".libStemRow");
    if (sr) { e.stopPropagation(); const id = sr.dataset.parent; if (id && rowById(id)) { selIds = new Set([id]); selId = id; selAnchor = id; paintSel(); syncCount(); } }
  }, true);
  function toggleSong(id, on) {
    const want = on == null ? !songOpen.has(id) : !!on;
    if (want === songOpen.has(id)) return;
    if (want) songOpen.add(id); else songOpen.delete(id);
    apply();
  }
  // the Folder cell jumps the tree to that row's folder (a search hit in All turns into a browse)
  listEl.addEventListener("click", (e) => {
    const c = e.target.closest(".cFolder"); if (!c) return;
    const rowEl = c.closest(".libRow"); const r = rowEl && (rowById(rowEl.dataset.id) || extraRows.find((x) => x.id === rowEl.dataset.id));
    if (!r || !(r.source === "disk" || r.source === "both") || !r.place) return;
    e.stopPropagation();
    setSrc({ kind: "place", place: r.place, rel: r.folder || "" });
  }, true);

  function statusCell(r) {
    const s = r.status || {};
    const d = dl.get(r.id);
    if (d) return '<div class="c cStatus dl" data-hint="' + esc(`Downloading - ${fmtSec(d.elapsedSec)} so far${d.sizeBytes ? `, ${fmtBytes(d.sizeBytes)}` : ""}; the row fills in when it lands`) + '"><span class="libCloud dl">' + DOWNLOAD_SVG + '</span><span class="libDlTxt">' + fmtSec(d.elapsedSec) + "</span></div>";
    if (s.online || r.avail === "online") return '<div class="c cStatus" data-hint="' + esc((s.detail || "Online only") + (r.cloud === "dataless" ? " Right-click for Download." : "")) + '" data-hint-sev="warn"><span class="libCloud">' + CLOUD_SVG + "</span></div>";
    const st = s.state === "none" ? "none" : warpClass(s);   // a disk row that is not analyzed yet = the hollow dot
    const detail = r.noWarp ? "As is - Never auto-warp is on, so every load plays this track as it is (right-click to change)." + (s.detail ? " " + s.detail : "") : s.detail;
    const hint = detail ? ' data-hint="' + esc(detail) + '"' + (s.state !== "ok" ? ' data-hint-sev="warn"' : "") : "";   // a non-green warp status surfaces its detail in YELLOW (sev=warn)
    return '<div class="c cStatus"' + hint + '><span class="libStDot ' + st + '"></span></div>';
  }

  // energy 1-10 -> a cool-to-hot colour (blue low, red high); pure hue ramp, no LUT needed
  const energyColor = (e) => "hsl(" + Math.round(210 - (clamp(e, 1, 10) - 1) * (210 / 9)) + ",68%,60%)";

  // THE ADDED COLUMN: "Sep 14" this year, "2025-03" before it; the hover carries the full date
  const ymd = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const fmtAdded = (ms) => { if (!(ms > 0)) return ""; const d = new Date(ms); return d.getFullYear() === new Date().getFullYear() ? d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) : ymd(d).slice(0, 7); };
  // Lucide "layers" - a stem song's mark, beside its title
  const LAYERS_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m2 12 8.58 3.91a2 2 0 0 0 1.66 0L22 12"/><path d="m2 17 8.58 3.91a2 2 0 0 0 1.66 0L22 17"/></svg>';
  const stemColor = (role, k) => (typeof window.stemRoleColor === "function" ? window.stemRoleColor(role, k) : "#8a93a6");
  function songTitleCell(r) {
    if (r.refused) return '<div class="c cTitle cSong" data-hint="' + esc("Not a song - " + r.refused) + '"><span class="libSongChev"></span><span class="libSongMark">' + LAYERS_SVG + '</span><span class="libSongTitle">' + esc(r.title) + '</span><span class="libStemN">not a song</span></div>';
    const open = songOpen.has(r.id);
    return '<div class="c cTitle cSong" data-hint="' + esc(r.stemN + " stems - " + r.stems.map((s) => s.role).join(", ") + (open ? " (click the arrow to fold them)" : " (click the arrow to show them)")) + '">'
      + '<span class="libSongChev' + (open ? " open" : "") + '">' + CHEV_SVG + '</span><span class="libSongMark">' + LAYERS_SVG + '<span class="libStemN">' + r.stemN + "</span></span>"   // the layers mark carries the count; the roles on hover
      + '<span class="libSongTitle">' + esc(r.title) + "</span></div>";
  }
  function songStatusCell(r) {
    const s = r.status || {}, st = s.missing ? "bad" : r.prepared ? "ok" : "none";
    return '<div class="c cStatus" data-hint="' + esc(s.detail || "") + '"' + (s.missing ? ' data-hint-sev="warn"' : "") + '><span class="libStDot ' + st + '"></span></div>';
  }
  // a stem under its open song: indent, the stem's colour, its role, and its file (the only place a stem file is listed)
  function stemRowHtml(r, i) {
    const hint = r.missing ? "Not found: " + r.file : r.file + (r.active ? "" : " - this track is switched off in the song's Live set");
    const col = Math.max(1, visCols().findIndex((c) => c.key === "title") + 1);   // under the song's title, whatever the column order
    return '<div class="libStemRow' + (i % 2 ? " alt" : "") + (r.missing ? " missing" : "") + (r.active ? "" : " off") + '" data-parent="' + esc(r.parent) + '" data-idx="' + i + '" title="' + esc(hint) + '">'
      + '<div class="c libStemCell" style="grid-column:' + col + ' / -1"><span class="libStemDot" style="background:' + esc(stemColor(r.role, r.k)) + '"></span><span class="libStemRole">' + esc(r.role) + '</span><span class="libStemFile">' + esc(r.fileName || "") + "</span></div></div>";
  }
  function cell(r, c, pos) {
    if (isSong(r)) {
      if (c.key === "title") return songTitleCell(r);
      if (c.key === "status") return songStatusCell(r);
      if (c.key === "folder") return '<div class="c cFolder" data-hint="' + esc(r.songSrc === "set" ? "Stems in the Live set, on track(s) " + (r.track || "") : "Folder - click to open this folder in the sources column") + '">' + esc(r.songSrc === "set" ? r.track || "" : folderOf(r)) + "</div>";
      if (c.edit) return '<div class="c ' + c.cls + '"' + (c.key === "key" && r.keyColor ? ' style="color:' + esc(r.keyColor) + '"' : "") + ">" + esc(c.key === "bpm" ? fmtBpm(r.bpm) : r[c.key] || "") + "</div>";   // a song's fields come from its set's name and its grid: nothing to edit here
    }
    if (c.key === "addedAt") return '<div class="c cAdded"' + (r.addedAt > 0 ? ' data-hint="Added ' + ymd(new Date(r.addedAt)) + '"' : "") + ">" + esc(fmtAdded(r.addedAt)) + "</div>";
    if (c.key === "year" || c.key === "album" || c.key === "format") return '<div class="c ' + c.cls + '">' + esc(r[c.key] || "") + "</div>";
    if (c.key === "order") return '<div class="c cNum">' + pos + "</div>";   // # is the row's position in the view (no data-field -> no edit affordance, not clickable-to-edit)
    if (c.key === "color") return '<div class="c cColor">' + (r.color ? '<span class="libSwatch" style="background:' + esc(r.color) + '"></span>' : "") + "</div>";
    if (c.key === "status") return statusCell(r);
    if (c.key === "energy") return '<div class="c cEnergy" data-field="energy"' + (r.energy ? ' style="color:' + energyColor(r.energy) + '"' : "") + ">" + (r.energy || "") + "</div>";   // dblclick opens the 1-10 picker (no typing)
    const edA = c.edit ? ' data-field="' + c.key + '"' : "";
    if (c.key === "bpm") return '<div class="c cBpm"' + edA + ">" + esc(fmtBpm(r.bpm)) + "</div>";
    if (c.key === "durationSec") return '<div class="c cTime">' + esc(fmtTime(r.durationSec)) + "</div>";
    if (c.key === "folder") return '<div class="c cFolder" data-hint="' + esc(r.source === "disk" || r.source === "both" ? "Folder - click to open this folder in the sources column" : "Track - the Live track this clip sits on") + '">' + esc(folderOf(r)) + "</div>";
    if (c.key === "key") return '<div class="c cKey"' + edA + (r.keyColor ? ' style="color:' + esc(r.keyColor) + '"' : "") + ">" + esc(r.key) + "</div>";
    return '<div class="c ' + c.cls + '"' + edA + ">" + esc(r[c.key]) + "</div>";
  }

  // Replacing rows keeps listEl's scrollTop (the browser clamps only when shorter). WINDOWED ROWS (docs/history/library.md 8): only rows on screen
  // + WIN_MARGIN are in the DOM; two pads keep the full height, so scroll, paging and reorder math (view index * rowH) are unchanged.
  // data-idx = the VIEW index. A drag in flight keeps its window (a rebuild destroys the dragged row, see dragBusy).
  const WIN_MARGIN = 40;
  let winStart = 0, winEnd = 0;     // the rendered slice of `view`: [winStart, winEnd)
  function windowRange(h) {
    const n = view.length, top = listEl.scrollTop, ch = listEl.clientHeight || 600;
    const first = clamp(Math.floor(top / h), 0, n), last = clamp(Math.ceil((top + ch) / h), 0, n);
    return { first, last, start: Math.max(0, first - WIN_MARGIN), end: Math.min(n, last + WIN_MARGIN) };
  }
  function renderList() {
    if (dragBusy) { if (!renderWant) traceDrag("render-deferred", { kind: "list" }); if (renderWant < 1) renderWant = 1; return; }   // a row drag is in flight - see dragBusy
    if (editing) editing.commit();   // a re-render is about to destroy the edit input: commit the typed value
    winStart = winEnd = 0;
    if (!rows.length && !extraRows.length) { listEl.innerHTML = '<div class="libEmpty">' + (places.length ? "No tracks here yet." : "No audio clips found in this Live set. Add a folder on the left to browse your music on disk.") + "</div>"; return; }
    if (!view.length) {
      const allN = query.trim() && srcSel.kind !== "all" ? allHits() : 0;   // the same escape as the count line, where the eye is
      listEl.innerHTML = '<div class="libEmpty">' + (allN ? 'No matches here - <span class="libCountAll">' + fmtN(allN) + ' in All</span>' : esc(emptyReason())) + '</div>'; return;
    }
    const onDeck = onDeckSet();
    const gw = document.body.classList.contains("gridwrite");
    let h = rowH();
    const w = windowRange(h);
    winStart = w.start; winEnd = w.end;
    const pad = (k) => '<div class="libPad" style="height:' + (k * h) + 'px"></div>';
    let stemsBefore = 0; for (let q = 0; q < winStart; q++) if (view[q].kind === "stem") stemsBefore++;   // the window's first number, then one per member
    const memberNo = (() => { let n = winStart - stemsBefore, last = winStart - 1; return (i) => { for (let q = last + 1; q <= i; q++) if (view[q].kind !== "stem") n++; last = Math.max(last, i); return n; }; })();
    listEl.innerHTML = pad(winStart) + view.slice(winStart, winEnd).map((r, j) => {
      const i = winStart + j;
      if (r.kind === "stem") return stemRowHtml(r, i);
      const cs = visCols().map((c) => cell(r, c, memberNo(i)));   // the # counts members: an unfolded song's stem rows are not rows of the crate
      // The row's inline decision: Fix writes what it needs, Keep leaves it, Check opens it on a deck. Fix only with a detection; grid writes need the remote script.
      let rv = "";
      if (attnF && r.status && (r.status.pendingKind || needsCheck(r) || isCloudRow(r))) {
        const kind = r.status.pendingKind || (isCloudRow(r) ? "cloud" : "check");
        const det = r.status.gridDet;
        const check = '<button class="libRvEdit" data-act="check" data-hint="Check - open this track on a deck with the grid editor, so you can see and hear the grid before you decide">Check</button>';
        const keep = '<button class="libRvKeep" data-act="keep" data-hint="Keep - leave this track exactly as it is and stop prompting (a later change to the track proposes again)">Keep</button>';
        if (kind === "fix")
          rv = '<div class="libRvAct">' + check
            + (gw ? '<button class="libRvFix" data-act="fix" data-hint="Fix - write the detected beatgrid on this track now (cues and loops ride along)">Fix</button>' : "")
            + keep + "</div>";
        else if (kind === "pro")
          rv = '<div class="libRvAct">'
            + '<button class="libRvFix" data-act="fix" data-hint="Fix - set the Complex Pro warp mode, the one recommended for a full track">Fix</button>'
            + keep + "</div>";
        else if (kind === "cloud")
          rv = '<div class="libRvAct">'
            + (r.cloud === "dataless" ? '<button class="libRvEdit" data-act="download" data-hint="Download - ask the cloud client for the file; the fix is ready to write once it is here">Download</button>' : "")
            + keep + "</div>";
        else
          rv = '<div class="libRvAct">' + check
            + (gw && det > 0 ? '<button class="libRvFix" data-act="fixdet" data-hint="Fix - write the detected grid at ' + fmtDet(det) + ' BPM on this track (it joins the next Fix run)">Fix at ' + fmtDet(det) + "</button>" : "")
            + keep + "</div>";
      }
      const block = diskBlock(r);
      const av = r.avail === "online" ? " online" : (r.status && r.status.missing) ? " missing" : block ? " noload" : "";
      return '<div class="libRow' + (i % 2 ? " alt" : "") + (onDeck.has(r.id) ? " onDeck" : "") + (played.has(r.id) ? " played" : "") + (selIds.has(r.id) ? " sel" : "") + (r.id === prepCurFile ? " prepping" : "") + av + '" draggable="true" data-id="' + esc(r.id) + '" data-idx="' + i + '" title="' + esc(block || r.fileName) + '">' + cs.join("") + rv + "</div>";
    }).join("") + pad(view.length - winEnd);
    // correct the pads when a real row's height disagrees with the CSS variable (the border adds a pixel)
    const first = listEl.querySelector(".libRow");
    if (first) { const m = first.getBoundingClientRect().height; if (m > 0 && Math.abs(m - h) > 0.01) { h = m; rowHSeen = m; const ps = listEl.querySelectorAll(".libPad"); if (ps[0]) ps[0].style.height = (winStart * h) + "px"; if (ps[1]) ps[1].style.height = ((view.length - winEnd) * h) + "px"; } }
  }
  // scroll = keep the rendered window under the viewport (a no-op while the visible rows are all in the DOM)
  const windowStale = () => { if (!view.length || winEnd <= winStart) return false; const w = windowRange(rowH()); return w.first < winStart || w.last > winEnd; };
  listEl.addEventListener("scroll", () => { if (windowStale()) renderList(); }, { passive: true });
  // block:"nearest" on the VIRTUAL list: scroll from the index and re-render at once, so the row's element exists for the caller
  function scrollRowIntoView(idx) {
    if (!(idx >= 0)) return;
    const h = rowH(), top = idx * h, bot = top + h, st = listEl.scrollTop, ch = listEl.clientHeight;
    let want = st;
    if (top < st) want = top; else if (bot > st + ch) want = bot - ch;
    if (want !== st) listEl.scrollTop = want;
    if (windowStale()) renderList();
  }

  // ---------- row MULTI-SELECTION (Shift = range, Ctrl/Cmd = toggle) around a CURSOR ----------
  // selIds = selected rows (state, survives sorts); selId = the CURSOR (Match anchor, MIDI target), inside selIds; selAnchor = Shift-range start.
  // Bulk operations act on the selected rows CURRENTLY IN VIEW.
  let selId = null;
  let selIds = new Set();
  let selAnchor = null;
  let collapseT = null;   // a plain click on a multi-selection collapses it DEFERRED, so a dblclick bulk edit keeps the set
  const selView = () => view.filter((r) => selIds.has(r.id));   // the selection in view order (hidden/filtered-out ids don't count for bulk ops)
  function selectOnly(id) {
    selIds = new Set(id == null ? [] : [id]); selId = id; selAnchor = id;
    paintSel(); syncCount(); if (matchOn) apply();
  }
  function clearSel() { if (!selIds.size && selId == null) return; selIds = new Set(); selId = null; selAnchor = null; paintSel(); syncCount(); if (matchOn) apply(); }
  listEl.addEventListener("click", (e) => {
    // a review decision button eats the click (no selection side effects); the libstatus refold drops the row from Review
    const rvBtn = e.target.closest && e.target.closest(".libRvAct button");
    if (rvBtn) {
      e.stopPropagation();
      const rowEl = rvBtn.closest(".libRow"), r = rowEl && rowById(rowEl.dataset.id);
      if (r && r.file) {
        const a = rvBtn.dataset.act, kind = (r.status && r.status.pendingKind) || "check";
        if (a === "check") editGrid(r);
        else if (a === "download") startDownloads([r.id]);
        else if (a === "fix" && kind === "pro") azSendOneShot({ t: "grid.promode", files: [r.file] });       // Fix on a pro row: the warp mode write
        else if (a === "fix") { azConnect(); azSend({ t: "grid.apply", files: [r.file] }); }                 // Fix on a ready row: write this one grid now
        else if (a === "fixdet") { azConnect(); azSend({ t: "grid.accept", files: [r.file] }); }             // Fix on a row that needed a listen: promote the detection into the next run
        else { azConnect(); azSend({ t: "grid.ignore", files: [r.file] }); }                                 // Keep: leave the track as it is (also records a pro-ignore for a pro row)
      }
      return;
    }
    clearTimeout(collapseT); collapseT = null;
    const row = e.target.closest(".libRow");
    if (!row) { if (!e.shiftKey && !e.ctrlKey && !e.metaKey) clearSel(); return; }   // click the empty space under the rows -> deselect
    const id = row.dataset.id || null; if (id == null) return;
    if (e.shiftKey && selAnchor != null && view.some((r) => r.id === selAnchor)) {
      // Shift = select the RANGE from the anchor to here (replaces the selection, anchor stays for re-ranging)
      const a = view.findIndex((r) => r.id === selAnchor), b = view.findIndex((r) => r.id === id);
      selIds = new Set(view.slice(Math.min(a, b), Math.max(a, b) + 1).filter((r) => r.kind !== "stem").map((r) => r.id));   // a song's unfolded stem rows are never selected
      selId = id;
    } else if (e.ctrlKey || e.metaKey) {
      // Ctrl/Cmd = toggle this row in/out of the selection
      if (selIds.has(id)) { selIds.delete(id); if (selId === id) selId = selIds.size ? [...selIds].pop() : null; }
      else { selIds.add(id); selId = id; }
      selAnchor = id;
    } else if (selIds.has(id) && selIds.size > 1) {
      // plain click inside a multi-selection: cursor now, collapse a beat LATER (a dblclick cancels it)
      selId = id; selAnchor = id;
      paintSel(); syncCount(); if (matchOn) apply();
      collapseT = setTimeout(() => { collapseT = null; selectOnly(id); }, 350);
      return;
    } else { selIds = new Set([id]); selId = id; selAnchor = id; }
    paintSel(); syncCount();
    if (matchOn) apply();   // prep mode (nothing playing): Match anchors on the selection, so a click re-filters
  });
  listEl.addEventListener("dblclick", () => { clearTimeout(collapseT); collapseT = null; });   // a dblclick (edit gesture) must never collapse the selection it edits
  // SELECT-TO-WARM (docs/library.md 5): a lone unanalyzed DISK row is decoded into the worker pool now; drag start adds detection. Debounced, fire and forget.
  let warmT = null, warmedId = null;
  // Null = this Live can load the row; else the reason (a disk-only row under none of Live's browser roots, below the floor).
  function diskBlock(r) {
    if (!liveCaps || liveCaps.createClip !== false || !r || r.source !== "disk") return null;
    const norm = (p) => { let x = String(p || "").replace(/\\/g, "/").replace(/\/+$/, ""); return liveCaps.ci ? x.toLowerCase() : x; };
    const f = norm(isSong(r) && r.stems && r.stems[0] ? r.stems[0].file : r.file);
    for (const rt of liveCaps.roots || []) { const root = norm(rt && rt.root); if (root && f.startsWith(root + "/")) return null; }
    return liveCaps.msg || "This Live cannot load files from disk";
  }
  function warmRow(r, detect) {
    if (!r || r.kind || !(r.source === "disk") || r.avail === "online" || (r.status && r.status.missing) || diskBlock(r)) return;
    if (!detect && r.status && r.status.analyzed) return;          // a cached waveform means the load decodes nothing
    try { fetch("/api/library/warm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file: r.file, detect: !!detect }), keepalive: true }).catch(() => {}); } catch {}
  }
  function warmSel() {
    clearTimeout(warmT); warmT = null;
    if (selIds.size !== 1 || selId == null || selId === warmedId) return;
    warmT = setTimeout(() => { warmT = null; warmedId = selId; warmRow(rowById(selId), false); }, 350);
  }
  function paintSel(scroll) {
    listEl.querySelectorAll(".libRow").forEach((r) => r.classList.toggle("sel", selIds.has(r.dataset.id)));
    warmSel();
    if (selId == null || !scroll) return;
    scrollRowIntoView(view.findIndex((r) => r.id === selId));   // renders the row if it was outside the window (stamped .sel by renderList)
  }
  const cssEsc = (s) => String(s).replace(/["\\]/g, "\\$&");
  function scrollCursor(delta) {
    if (!view.length) return;
    let idx = view.findIndex((r) => r.id === selId);
    if (idx < 0) idx = delta >= 0 ? -1 : view.length;          // no cursor yet -> step in from the top/bottom
    idx = clamp(idx + (delta | 0), 0, view.length - 1);
    while (view[idx] && view[idx].kind === "stem") idx += delta < 0 ? -1 : 1;   // a stem is part of its song, never a cursor stop
    if (!view[idx]) idx = view.findIndex((r) => r.id === view[clamp(idx, 0, view.length - 1)].parent);
    if (!view[idx]) return;
    selId = view[idx].id;
    selIds = new Set([selId]); selAnchor = selId;              // hardware browsing = a single-row cursor (a stale multi-set must not catch a later bulk op)
    paintSel(true); syncCount();
  }
  // Ctrl/Cmd+A selects visible rows, Escape clears: only with the pointer over the Library and never while typing.
  window.addEventListener("keydown", (e) => {
    if (!open || !panel.matches(":hover")) return;
    if (window.djTypingTarget(e.target)) return;   // text fields only - a clicked switch or dropdown is not typing
    if ((e.ctrlKey || e.metaKey) && (e.key === "a" || e.key === "A")) {
      e.preventDefault();
      if (!view.length) return;
      const sel = view.filter((r) => r.kind !== "stem"); if (!sel.length) return;
      selIds = new Set(sel.map((r) => r.id)); selId = sel[sel.length - 1].id; selAnchor = sel[0].id;
      paintSel(); syncCount();
    } else if (e.key === "Escape") { if (!clearSearch()) clearSel(); }
  });
  function pageRows() { return Math.max(3, Math.floor(listEl.clientHeight / rowH()) - 1); }
  function cursorRow() { return view.find((r) => r.id === selId) || null; }

  // ---------- data ----------
  let loadSeq = 0;   // the newest load wins: two in flight can answer out of order
  // THE SOURCES COLUMN DRAWS FIRST: the light GET (~10 ms) fills it; the full GET (every Place walked) redraws the same nodes.
  async function loadSourcesLight(seq) {
    try {
      const d = await (await fetch("/api/library/places", { cache: "no-store" })).json();
      if (seq !== loadSeq || rows.length || places.length) return;   // the full GET landed first, or a later load owns the column
      places = Array.isArray(d.places) ? d.places : []; crates = Array.isArray(d.crates) ? d.crates : []; if (Array.isArray(d.drives)) drives = d.drives;
      renderSetPlaces(places); renderSources(); revealSelNode();
    } catch {}
  }
  async function load(force) {
    const seq = ++loadSeq;
    if (!loadedOnce) { loadSuggestions(); loadSourcesLight(seq); }
    loadedOnce = true;
    if (!rows.length) listEl.innerHTML = '<div class="libLoading">' + (act.live && act.live.bridge ? "Scanning the Live set…" : "Reading your folders…") + "</div>";
    try {
      const res = await fetch("/api/library" + (force ? "?rescan=1" : ""), { cache: "no-store" });
      const data = await res.json();
      if (seq !== loadSeq) return;
      if (!res.ok || data.error) throw new Error(data.error || ("HTTP " + res.status));   // a server-side throw answers with { error }: it is a failed load, not an empty library
      rows = Array.isArray(data.tracks) ? data.tracks : [];
      places = Array.isArray(data.places) ? data.places : [];
      if (Array.isArray(data.drives)) drives = data.drives;
      crates = Array.isArray(data.crates) ? data.crates : [];
      renderSetPlaces(places);                                 // Settings > Library > Folders follows the panel
      if (srcSel.kind === "place" && !placeOf(srcSel.place)) setSrc({ kind: "all" }, false);   // the selected Place is gone
      if (srcSel.kind === "crate" && !crateOf(srcSel.crate)) setSrc({ kind: "all" }, false);   // the selected crate is gone
      renderSources();
      revealSelNode();                                         // a remembered folder below the first level needs its ancestors fetched
      loadExtraRows();                                         // samples + placeholders of the selected folder node (they are not in `tracks`)
      gridPendingDetail = data.gridPendingDetail || null;    // {fixes, pro, disk, total}
      if (data.gridPending != null) { gridProposals = data.gridPending | 0; syncPrep(); }   // the server's total (grids.json), for the Analyze toast; the panel's own line counts ROWS
      if (data.prep) onPrepStatus({ ...data.prep, ...(data.gridPending != null ? { proposals: data.gridPending | 0 } : {}) });   // a run already in progress shows the moment the panel opens
      played.clear();                                          // rebuild from server truth (playedAt persists across sessions)
      for (const r of rows) if (r.playedAt) played.add(r.id);
      selIds = new Set([...selIds].filter((id) => !!rowById(id)));   // drop selected ids that vanished in the rescan
      if (selId != null && !selIds.has(selId)) selId = selIds.size ? [...selIds].pop() : null;
      if (selAnchor != null && !selIds.has(selAnchor)) selAnchor = selId;
      rebuildKeyOptions();
      apply();
      autoPrepTick();
    } catch (e) {
      listEl.innerHTML = '<div class="libEmpty">Could not load the library (' + esc(e.message || e) + ').</div>';
    }
  }

  // ---------- ONE drag (native HTML5): reorder inside the Library (insertion line), or drop on a deck (the lane highlights) ----------
  const stage = document.getElementById("stage");
  const rail = document.getElementById("rail");
  // `main` (the rail + mixer + stage row container) is already resolved at the top of mountLibrary
  let dragRow = null;
  // A native drag is IN FLIGHT from dragstart to drop/dragend; rebuilding the list replaces the dragged row and the drag dies silently.
  // So renderList/apply record what they wanted and endDrag runs it (also keeps `view` and the rows in step for the reorder).
  let dragBusy = false;
  let renderWant = 0;   // 0 = nothing deferred, 1 = renderList, 2 = apply (the stronger wins)
  const ROW_MIME = "application/x-djw-row";   // our own row drags carry their row id, so a drop can still be honoured if our state was lost under it
  const isRowDrag = (e) => { const t = e.dataTransfer && e.dataTransfer.types; return !!(t && [].some.call(t, (x) => x === ROW_MIME)); };
  // DROP TRACE (docs/library.md 4): the client half of a drop goes into server.log via sendBeacon (never blocks the gesture).
  const traceDrag = (msg, data) => {
    try { navigator.sendBeacon("/api/library/trace", new Blob([JSON.stringify({ msg, ...data })], { type: "application/json" })); } catch {}
  };
  const deckCount = () => document.querySelectorAll("#rail .deckPanel").length || 1;
  // row pitch: a rendered row, else the last measurement, else the density's CSS variable (pads size before any row exists)
  const rowH = () => {
    const r = listEl.querySelector(".libRow"); if (r) { const h = r.getBoundingClientRect().height; if (h > 0) return (rowHSeen = h); }
    if (rowHSeen > 0) return rowHSeen;
    const v = parseFloat(getComputedStyle(listEl).getPropertyValue("--libRowH")); return v > 0 ? v + 1 : 30;   // +1 = the row's bottom border
  };

  const dropHint = document.createElement("div"); dropHint.id = "libDrop"; dropHint.style.display = "none";
  if (main || stage) (main || stage).appendChild(dropHint);   // overlay spans the WHOLE deck row (rail + mixer + stage), not just the canvas
  const insertLine = document.createElement("div"); insertLine.id = "libInsert"; insertLine.style.display = "none";
  // (renderList replaces listEl.innerHTML, so re-attach the line on demand in showInsert)

  function deckFromTarget(t, clientY) {   // shared by the drop event (e.target) and the dragend rescue (elementFromPoint)
    const railPanel = t && t.closest && t.closest("#rail .deckPanel");
    if (railPanel) return [...rail.querySelectorAll(".deckPanel")].indexOf(railPanel);
    const strip = t && t.closest && t.closest("#mixer .mxStrip");   // mixer strip = part of its deck's drop zone too
    if (strip) return [...document.querySelectorAll("#mixer .mxStrip")].indexOf(strip);
    const box = main || stage; if (box) { const n = deckCount(); if (window.djLaneAt) return clamp(window.djLaneAt(clientY), 0, n - 1); const r = box.getBoundingClientRect(); return clamp(Math.floor((clientY - r.top) / (r.height / n)), 0, n - 1); }   // lanes can differ in height (a stem deck): the app's own geometry
    return 0;
  }
  const deckFromEvent = (e) => deckFromTarget(e.target, e.clientY);
  function showHint(deckIdx) {
    const box = main || stage; if (!box) return; const r = box.getBoundingClientRect(); const n = deckCount(); const h = r.height / n; const lr = window.djLaneRect ? window.djLaneRect(deckIdx) : null;
    const col = (dragRow && dragRow.color) || "#39d0d8";   // the dropped clip's own colour
    dropHint.style.borderColor = hexA(col, 0.5); dropHint.style.background = hexA(col, 0.045);   // softer (semi-transparent) border + much fainter fill than before for a cleaner look
    dropHint.style.display = "block"; dropHint.style.top = (lr ? lr.y : Math.round(deckIdx * h)) + "px"; dropHint.style.height = (lr ? lr.h : Math.round(h)) + "px";
  }
  const hideHint = () => { dropHint.style.display = "none"; };

  // library reorder: a faint grey line between rows at the drop position
  let insertIdx = -1;
  function showInsert(e) {
    if (!view.length) return hideInsert();
    if (!insertLine.isConnected) listEl.appendChild(insertLine);   // renderList wiped it; re-attach
    // the drop gap = the TOP edge of the hovered row (the line stays above the drag image); pitch math covers the space below the last row.
    const hovered = e.target && e.target.closest ? e.target.closest(".libRow") : null;
    if (hovered && hovered.dataset.idx != null) insertIdx = clamp(+hovered.dataset.idx, 0, view.length);
    else {
      const lr = listEl.getBoundingClientRect();
      insertIdx = clamp(Math.floor((e.clientY - lr.top + listEl.scrollTop) / rowH()), 0, view.length);
    }
    // The line lives INSIDE the scrolling list, so `top` is in CONTENT coords (never subtract scrollTop); rows are windowed, so use index * rowH.
    const el = listEl.querySelector('.libRow[data-idx="' + insertIdx + '"]'), h = rowH();
    const top = el ? el.offsetTop : Math.max(0, (insertIdx < view.length ? insertIdx * h : view.length * h - 1));
    insertLine.style.top = top + "px";
    insertLine.style.display = "block";
  }
  const hideInsert = () => { insertLine.style.display = "none"; insertIdx = -1; };

  let dragSet = [];   // every row the drag carries: the whole multi-selection when a selected row is grabbed, else the grabbed row
  // THE DRAGEND RESCUE (docs/library.md 4): the browser sometimes loses the release (dragend with NO drop anywhere). Chromium's dragend carries
  // the release point, so a row drag released over the deck row loads the deck under it.
  let dropDone = false;                   // set by either drop handler; dragend reads it to tell a landed gesture from a refused one
  let overX = 0, overY = 0, overT = 0;    // last dragover position seen anywhere in the window (fallback when dragend reports 0,0)
  window.addEventListener("dragover", (e) => { if (dragBusy) { overX = e.clientX; overY = e.clientY; overT = performance.now(); } }, true);
  listEl.addEventListener("dragstart", (e) => {
    const row = e.target.closest(".libRow"); if (!row) return;
    if (e.target.closest && e.target.closest(".libRvAct")) { e.preventDefault(); return; }   // a press on a review decision button is a click, never a drag
    // the file the prep runner is rewriting must not land on a deck (the server refuses too; this covers the mouse)
    if (prepCurFile && row.dataset.id === prepCurFile) { e.preventDefault(); toast("This track is being analyzed - one moment"); return; }
    { const b = diskBlock(rowById(row.dataset.id)); if (b) { e.preventDefault(); toast(b); return; } }   // a row no route can load never starts a drag
    clearTimeout(collapseT); collapseT = null;                 // dragging a multi-selection must keep it selected
    const id = row.dataset.id;
    // grabbing an unselected row selects just it, NOT via selectOnly() (its Match re-filter re-renders and kills the native drag)
    if (!selIds.has(id)) { selIds = new Set([id]); selId = id; selAnchor = id; paintSel(); syncCount(); }
    dragRow = rowById(id);
    dragSet = selIds.size > 1 ? selView() : (dragRow ? [dragRow] : []);
    if (dragRow && e.dataTransfer) {
      e.dataTransfer.effectAllowed = "copyMove";
      try { e.dataTransfer.setData("text/plain", dragRow.title); } catch {}
      try { e.dataTransfer.setData(ROW_MIME, dragRow.id); } catch {}   // the row travels IN the drag, so the drop does not depend on `dragRow` surviving
    }
    if (dragRow) { dragBusy = true; renderWant = 0; dropDone = false; traceDrag("dragstart", { id: dragRow.id }); warmRow(dragRow, true); }
  });
  // run whatever the list wanted to do while the drag was in flight (nothing if it wanted nothing)
  const flushRender = () => { if (dragBusy || !renderWant) return; const w = renderWant; renderWant = 0; if (w === 2) apply(); else renderList(); };
  const endDrag = () => {
    dragRow = null; dragSet = []; dragBusy = false; hideHint(); hideInsert();
    // The banked render runs on the NEXT tick: the drop handler still reads the rows the user saw.
    if (renderWant) setTimeout(flushRender, 0);
  };
  listEl.addEventListener("dragend", (e) => {
    // A drop runs endDrag first, so a surviving dragRow means NO drop fired. Release point = dragend coords, else the last dragover (a refused drop reports 0,0);
    // elementFromPoint, so anything covering the lanes blocks the rescue like a real drop.
    const row = dragRow, handled = dropDone;
    let x = e.clientX, y = e.clientY;
    if (!x && !y && performance.now() - overT < 3000) { x = overX; y = overY; }
    const effect = e.dataTransfer ? e.dataTransfer.dropEffect : "?";
    endDrag();
    if (handled || !row) return;
    const hit = (x || y) ? document.elementFromPoint(x, y) : null;
    const inMain = !!(hit && main && main.contains(hit));
    traceDrag("dragend", { effect, x: Math.round(x || 0), y: Math.round(y || 0), inMain, id: row.id });
    if (!inMain) return;   // released outside the deck row: a genuine miss
    const d = deckFromTarget(hit, y);
    traceDrag("drop-rescued", { deck: d, row: row.id });
    loadToDeck(d, row, true, { x, y });
  });
  // A drag whose source row was rebuilt fires no dragend we can hear, so `dragBusy` would stick: the next press heals it and logs it.
  // The banked render waits for the end of that gesture (rebuilding now could kill a drag about to start).
  window.addEventListener("mousedown", () => {
    if (!dragBusy) return;
    traceDrag("drag-lost", { id: dragRow ? dragRow.id : null, deferred: renderWant });
    const banked = renderWant; renderWant = 0; endDrag(); renderWant = banked;   // endDrag must not schedule it either
    window.addEventListener("mouseup", () => setTimeout(flushRender, 0), { once: true, capture: true });
  }, true);

  // reorder zone = the library list
  listEl.addEventListener("dragover", (e) => {
    if (!dragRow) return; e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    hideHint();                                  // back inside the library -> no deck is selected
    if (canReorder()) showInsert(e); else hideInsert();
  });
  listEl.addEventListener("drop", (e) => {
    if (!dragRow) return; e.preventDefault();
    dropDone = true;
    traceDrag("drop-list", { idx: insertIdx });   // a reorder drop; without this line it reads as a failed deck drop in the log
    const block = dragSet.length ? dragSet : [dragRow], idx = insertIdx; endDrag();
    if (canReorder()) { if (idx >= 0) reorderTo(block, idx); }
    else toast(srcSel.kind !== "crate" ? "Reorder inside a crate - All, folders and This set sort by column" : sortKey !== "order" ? 'Click the "#" column to reorder' : "Clear the filters to reorder");
  });

  // deck zone = stage + rail. Accepts our row drag AND an EXTERNAL file drag (Live, Finder), mapped to its row (path, then filename) or loaded from disk.
  const isFileDrag = (e) => { const t = e.dataTransfer && e.dataTransfer.types; return !!(t && [].some.call(t, (x) => x === "Files" || x === "public.file-url" || x === "text/uri-list")); };
  const onOver = (e) => {
    if (dragRow || isRowDrag(e)) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; hideInsert(); showHint(deckFromEvent(e)); return; }
    if (isFileDrag(e)) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; showHint(deckFromEvent(e)); }
  };
  const onDrop = (e) => {
    if (dragRow || isRowDrag(e)) {
      e.preventDefault();
      dropDone = true;
      const d = deckFromEvent(e);
      // Our state first; if lost under the drag, the drag's OWN payload still names the row.
      let row = dragRow, viaPayload = false;
      if (!row) { let id = ""; try { id = e.dataTransfer.getData(ROW_MIME); } catch {} row = (id && rowById(id)) || null; viaPayload = true; }
      endDrag();
      traceDrag("drop", { deck: d, row: row ? row.id : null, viaPayload });
      if (!row) { toast("That drop didn't register - try again", "error", d); return; }   // never silent: a drop that resolves to nothing says so on its deck
      loadToDeck(d, row, true, { x: e.clientX, y: e.clientY });
      return;
    }
    if (isFileDrag(e)) { e.preventDefault(); const d = deckFromEvent(e); hideHint(); handleExternalDrop(e, d); }
  };
  const onLeave = (e) => {   // an aborted external drag fires no 'drop': clear the stuck highlight
    const to = e.relatedTarget; const box = main || stage;
    if (!to || !box || !box.contains(to)) hideHint();   // relatedTarget null or outside the zone => the drag really left us (internal moves keep it inside)
  };
  (main ? [main] : [stage, rail]).forEach((z) => { if (!z) return; z.addEventListener("dragover", onOver); z.addEventListener("drop", onDrop); z.addEventListener("dragleave", onLeave); });   // #main wraps rail + mixer + stage -> the whole deck row is the drop zone

  // pull a filesystem path out of a native drag's payload (macOS native drags expose a file:// URI; Finder/Live vary)
  const baseNoExt = (p) => String(p || "").split(/[\\/]/).pop().replace(/\.[^.]+$/, "").toLowerCase();
  // The text half of a drop -> a native absolute path, or "". Pure (window.__lib.parseDropPath): file:///C:/x -> C:\x (drop the leading
  // slash), file://server/share -> \\server\share; bare C:\... or \\server\... pass through.
  function parseDropPath(text) {
    const uri = (String(text || "").split(/[\r\n]+/).find((s) => s && !s.startsWith("#")) || "").trim();
    if (/^file:/i.test(uri)) {
      let p, host = "";
      try { const u = new URL(uri); p = decodeURIComponent(u.pathname); host = u.hostname; } catch { p = decodeURIComponent(uri.replace(/^file:\/+/i, "/")); }
      if (host && host.toLowerCase() !== "localhost") return "\\\\" + host + p.replace(/\//g, "\\");
      if (/^\/[A-Za-z]:/.test(p)) return p.slice(1).replace(/\//g, "\\");
      return p;
    }
    if (/^[A-Za-z]:[\\/]/.test(uri) || uri.startsWith("\\\\")) return uri;
    return uri.startsWith("/") ? uri : "";
  }
  function dropPath(dt) {
    let uri = ""; try { uri = dt.getData("text/uri-list") || dt.getData("text/plain") || ""; } catch {}
    const p = parseDropPath(uri); if (p) return p;
    // Explorer (Windows) hands Chromium the File objects only, no uri-list: the desktop bridge resolves their path.
    try { const f = dt.files && dt.files[0]; if (f && window.djDesktop && window.djDesktop.pathForFile) return window.djDesktop.pathForFile(f) || ""; } catch {}
    return "";
  }
  function matchRow(path, files) {
    if (path) {
      const all = rows.concat(extraRows);
      let r = rowByFile(path) || all.find((x) => (x.file || "").toLowerCase() === path.toLowerCase());
      if (r) return r;
      // Live may hand a temp/export path: fall back to the filename, only when ONE row carries it.
      const b = baseNoExt(path), hits = all.filter((x) => baseNoExt(x.file) === b); if (hits.length === 1) return hits[0];
      return null;
    }
    if (files && files.length) { const b = baseNoExt(files[0].name), hits = rows.concat(extraRows).filter((x) => baseNoExt(x.file) === b); return hits.length === 1 ? hits[0] : null; }
    return null;
  }
  async function handleExternalDrop(e, deckIdx) {
    const dt = e.dataTransfer; const path = dropPath(dt); const files = dt && dt.files;
    let uriList = "", plain = ""; try { uriList = dt.getData("text/uri-list"); plain = dt.getData("text/plain"); } catch {}
    console.log("[lib] external drop ->", { deckIdx, types: [...(dt.types || [])], path, uriList, plain, files: [...(files || [])].map((f) => f.name) });
    // The drop's outcome in the log (names only, never the path: diagnostics.log is shared in support reports).
    traceDrag("external-drop", { deck: deckIdx, types: [...(dt.types || [])], hadPath: !!path, names: [...(files || [])].map((f) => baseNoExt(f.name)).slice(0, 3), desktop: !!(window.djDesktop && window.djDesktop.pathForFile) });
    if (!path && !(files && files.length)) { toast("That drop didn't include a file", "error", deckIdx); return; }
    if (!rows.length) { try { await load(); } catch {} }   // need the scan to map a file -> a clip in the set
    if (path && /\.als$/i.test(path)) {                    // a song's Live set from Finder: its Library row, never a disk load
      const song = rows.concat(extraRows).find((x) => isSong(x) && x.id.toLowerCase() === ("song:" + path).toLowerCase());
      loadToDeck(deckIdx, song || { kind: "song", id: "song:" + path, als: path, title: baseNoExt(path), stemN: null, status: {} }, true, { x: e.clientX, y: e.clientY }); return;   // not in a Library folder: the server reads it now
    }
    let row = matchRow(path, files);
    // DROP ANY FILE: a path not in the set loads FROM DISK; only a placeholder, an unsupported file or a too-old Live toast.
    if (!row && path) row = { id: path, file: path, title: baseNoExt(path), srcTrackIdx: -1, srcSceneIdx: -1, source: "disk", avail: "ok", status: { state: "none" } };   // shaped like a disk row so the load prompt asks the folder-row question
    if (!row) { toast(`That drop had no file - drag it from ${window.djDesktop && window.djDesktop.platform === "win32" ? "Explorer" : "Finder"} or Live's browser`, "error", deckIdx); return; }
    loadToDeck(deckIdx, row, true, { x: e.clientX, y: e.clientY });
  }

  async function loadToDeck(deckIdx, row, fire = true, at = null, opts = null) {
    // "Do not load tracks to a playing deck" (window.djLoadGuard).
    if (window.djLoadGuard) { const g = window.djLoadGuard(deckIdx); if (g && !g.ok) { toast(g.msg, "error", deckIdx); return; } }   // the playing-deck guard: an error on the deck, like the three below - it answers the same drop
    if (row && row.kind === "stem") { toast("Load the song, not one of its stems", "error", deckIdx); return; }
    if (isSong(row)) { loadSong(deckIdx, row, fire, at); return; }
    // THE MIRRORED QUESTION: a single track onto a stem deck makes it a plain deck first (the answer rides the load as `plain`), or nothing.
    if (!(opts && opts.plain) && window.djStemDeckInfo && window.djStemDeckInfo(deckIdx)) {
      const info = window.djStemDeckInfo(deckIdx), D = "Deck " + (deckIdx + 1);
      if ((window.djPlayingFiles ? window.djPlayingFiles() : [])[deckIdx]) { toast(D + " is playing - stop it before it becomes a plain deck", "error", deckIdx); return; }
      const others = info.n - 1 + " track" + (info.n === 2 ? "" : "s");
      askOnDeck(deckIdx, { icon: "track", title: "Make " + D + " a plain deck?",
        line: info.made ? "Removes the " + info.n + " stem tracks the app added." : "Its other " + others + " get decks of their own." }, [
        { label: "Make plain deck + load", navDefault: true, onClick: () => loadToDeck(deckIdx, row, fire, at, { ...(opts || {}), plain: true }),
          hint: "Make plain deck + load - " + (info.made
            ? "removes the " + info.n + " stem tracks the app added (refused while one holds your clips or devices) and " + (info.parent ? "\u201c" + info.parent + "\u201d" : "the deck's track") + " goes back to how it was"
            : D + " follows one track again and its other " + others + " get decks of their own") },
      ]);
      return;
    }
    // A row that cannot play says why HERE (the one-line reason, no request): online only, missing, an unplugged Place.
    if (row.avail === "online" && row.cloud === "dataless") {
      // a placeholder: a parked deck offers Download and load, a playing deck Download only (never a load firing by itself later)
      const playing = !!((window.djPlayingFiles ? window.djPlayingFiles() : [])[deckIdx]);
      askOnDeck(deckIdx, { icon: "cloud", title: "Not on this computer yet", line: row.sizeBytes ? "Online only, " + fmtBytes(row.sizeBytes) + " to download." : "Online only." }, [
        playing
          ? { label: "Download", navDefault: true, hint: "Download - ask the cloud client for the file; the deck is playing, so it does not load by itself: drop it again when the Library says it is here", onClick: () => startDownloads([row.id]) }
          : { label: "Download + load", navDefault: true, hint: "Download + load - ask the cloud client for the file, then load it here (the usual question follows if it cannot sync)", onClick: () => startDownloads([row.id], { deck: deckIdx, fire, opts, row }) },
      ]);
      return;
    }
    // REFUSALS OF AN EXPLICIT DROP OR LOAD ARE ERRORS ON THE DECK, never hints (a 3.5 s hint reads as "nothing happened").
    if (row.avail === "online") { toast("Online only - not on this computer yet" + (row.cloud === "stub" ? " (make it available offline in the cloud client)" : ""), "error", deckIdx); return; }   // a set clip on a placeholder too: its warp status would have said "Warp looks good" here
    if (row.status && row.status.missing && row.source === "disk") { toast(row.status && row.status.detail ? row.status.detail.split(". ")[0] : "This track is not on this computer", "error", deckIdx); return; }
    { const b = diskBlock(row); if (b) { toast(b, "error", deckIdx); return; } }   // below the floor, under no Live root: the reason, no request
    const send = async (warp) => {
      // The loading veil is SERVER-driven (deckLoading): only when a clip really (re)loads, never over a playing deck's countdown.
      const s = window.appStatus;
      const plain = !!(opts && opts.plain);
      const req = fetch("/api/library/load", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deckIdx, srcTrackIdx: row.srcTrackIdx, srcSceneIdx: row.srcSceneIdx, file: row.id, fire, ...(warp ? { warp } : {}), ...(plain ? { plain: true } : {}) }) });
      // INSTANT feedback on the deck, written after the request is sent; steps aside for the veil, cleared by id.
      actStart("load");
      const note = s && s.deck ? s.deck(deckIdx, plain ? "Removing stem tracks" : warp === "grid" ? "Warping" : warp === "pro" ? "Setting Complex Pro" : "", "loading") : 0;   // the deck's Loading pill; a stage says itself at once
      try {
        const res = await req;
        const r = await res.json().catch(() => ({}));
        if (!res.ok || r.error) { toast("Load failed: " + (r.error || res.status), "error", deckIdx); return; }
        // THE GRID PULSE ("look at this grid"): a set clip the app just warped, a Review row, a folder row whose detection in THIS load was unsure,
        // or a file's FIRST auto-warp. `unsure` and `firstWarp` ride the RESPONSE. Every load route funnels here.
        const unsure = !!(r.disk && r.disk.unsure) || !!(row.status && row.status.grid === "review");
        if (((warp === "grid" && row.source !== "disk") || unsure || !!(r.disk && r.disk.firstWarp)) && window.djGridAttract) window.djGridAttract(deckIdx);
        // (no played-marking here: "played" now means the deck actually ROLLED - app.js notifies via djLibPlayed)
      } catch (e) { toast("Load failed", "error", deckIdx); }
      finally { if (note && s.deckClear) s.deckClear(deckIdx, note); }    // clear this load's line (by id: an error or an outcome that replaced it stays)
    };
    // THE LOAD PROMPT (docs/history/library.md 9): asked only for an unwarped SET clip: "Warp + load" (default), "Play unwarped", Cancel.
    // Never for a ready track or the not-Pro case. The load never refuses (docs/history/library.md 8a).
    // opts.asis (Shift+Enter) answers in advance.
    const disk = row.source === "disk", st = row.status || {};
    const noGrid = disk && st.state === "none" && st.grid !== "ok";                 // a disk row with no beatgrid yet
    const unwarpedClip = !disk && !!st.unwarped;                                    // a set clip that is not warped
    // "asis" rides EVERY Play unwarped (a stale `both` row lands on the disk path, which would warp it otherwise).
    const playAsIs = () => send("asis");
    if (row.noWarp && (noGrid || unwarpedClip)) { playAsIs(); return; }   // NEVER AUTO-WARP: the row's mark answers in advance
    if (opts && opts.asis && (noGrid || unwarpedClip)) { playAsIs(); return; }
    // NOT PRO: no question; with "Warp in Complex Pro" on, the load switches the SOURCE clip to Complex Pro and says so on the lane.
    const proSw = !!(st.notPro && st.state !== "fix" && !st.unwarped && (() => { const o = document.getElementById("optWarpPro"); return o ? o.checked : false; })());
    if (proSw && !(opts && opts.asis)) {
      await send("pro");   // the deck's line says "Setting Complex Pro on ..." while it runs
      toast("Switched to Complex Pro", "hint", deckIdx);
      return;
    }
    // A folder row with no grid loads as Warp + load silently (only the app's disk copy changes); an unsure detection = amber dot + Grid pulse.
    // Play unwarped stays one step away: the row's "Never auto-warp" mark or Shift+Enter.
    if (noGrid) { send("grid"); return; }
    if (unwarpedClip) {
      askOnDeck(deckIdx, { icon: "wave", title: "This clip is not warped", line: "It will not sync with the other decks." }, [
        { label: "Warp + load", navDefault: true, hint: "Warp + load - detect the tempo and downbeat, warp the clip in Live and write its beatgrid, then load", onClick: () => send("grid") },
        { label: "Play unwarped", hint: "Play unwarped - load it as it is, at its own tempo, with no beatgrid: it will not sync (an ambient bed under the mix)", onClick: playAsIs },
      ]);
      return;
    }
    await send();
  }

  // A STEM SONG onto a deck (docs/stems.md 4): the server picks the route and answers a refusal in one line.
  // `stems` = the load prompt's answer (make the plain deck a stem deck of that many tracks, or grow the made deck, then load).
  async function loadSong(deckIdx, row, fire = true, at = null, stems = null) {
    if (row.status && row.status.missing) { toast(row.status.detail || "A stem file of this song is not on this computer", "error", deckIdx); return; }
    if (stems == null && row.stemN) {   // the deck's shape is known here: the prompt before any request (a Finder .als asks after the server's answer)
      const info = window.djStemDeckInfo ? window.djStemDeckInfo(deckIdx) : null, have = info ? info.n : 0;
      if (!have || have < row.stemN) { askStemDeck(deckIdx, row, { deckN: have, songN: row.stemN, made: !!(info && info.made), parent: info && info.parent }, at, fire); return; }
    }
    const s = window.appStatus;
    actStart("load");
    const note = s && s.deck ? s.deck(deckIdx, stems ? "Adding stem tracks" : "", "loading") : 0;
    try {
      const res = await fetch("/api/library/loadsong", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: row.id, als: row.als || null, deckIdx, fire, ...(stems ? { stems } : {}) }) });
      const r = await res.json().catch(() => ({}));
      if (r.needStems && stems == null) { if (note && s.deckClear) s.deckClear(deckIdx, note); askStemDeck(deckIdx, row, r.needStems, at, fire); return; }
      if (!res.ok || r.error) toast(r.refused ? r.error : "Load failed: " + (r.error || res.status), "error", deckIdx);
    } catch { toast("Load failed", "error", deckIdx); }
    finally { if (note && s.deckClear) s.deckClear(deckIdx, note); }
  }
  // THE STEM LOAD QUESTION: a song onto a plain deck, or onto a made stem deck with fewer tracks than the song has stems. The deck takes the
  // song's count (the deck menu changes it later); the answer makes or grows the deck, then loads; Cancel loads nothing.
  // A stem deck of the DJ's own tracks never grows (the app adds only what it made): the reason, no question.
  async function askStemDeck(deckIdx, row, need, at, fire) {
    const have = need.deckN | 0, songN = need.songN | 0, title = short(row.title || baseNoExt(row.file) || "This song"), D = "Deck " + (deckIdx + 1);
    if (have && !need.made) { toast("This song has " + songN + " stems - " + D + " has " + have, "error", deckIdx); return; }
    const busy = need.busy || ((window.djPlayingFiles ? window.djPlayingFiles() : [])[deckIdx] ? D + " is playing - stop it before it becomes a stem deck" : null);
    if (busy) { toast(busy.charAt(0).toUpperCase() + busy.slice(1), "error", deckIdx); return; }
    const deckName = (window.djDeckLiveName && window.djDeckLiveName(deckIdx)) || "the deck's track";
    const go = () => loadSong(deckIdx, row, fire, at, songN);
    if (have) {
      const add = songN - have, tracks = add + " stem track" + (add === 1 ? "" : "s");
      askOnDeck(deckIdx, { icon: "layers", title: "Add " + tracks + " to " + D + "?", line: "The song has " + songN + " stems, " + D + " has " + have + "." }, [
        { label: "Add tracks + load", navDefault: true, onClick: go,
          hint: "Add tracks + load - the app adds " + tracks + " to your Live set after " + D + "'s other stems" + (need.parent ? ", routed into \u201c" + need.parent + "\u201d" : "") + ", then loads \u201c" + title + "\u201d" },
      ]);
      return;
    }
    // What the deck's track gives up while it is a stem deck, read from Live now (~50 ms): the DJ's own clips on it and its input.
    const cost = await fetch("/api/stemcost?deck=" + deckIdx, { cache: "no-store" }).then((r) => r.json()).catch(() => null);
    if (cost && cost.refuse) { toast(cost.refuse, "error", deckIdx); return; }
    const nm = "\u201c" + ((cost && cost.name) || deckName) + "\u201d", off = [];
    if (cost && cost.clips) off.push(cost.clips === 1 ? "its clip in Live stays silent" : "its " + cost.clips + " clips in Live stay silent");
    if (cost && cost.input) off.push("its input (" + cost.input + ") is off");
    askOnDeck(deckIdx, { icon: "layers", title: "Make " + D + " a stem deck?", line: "Adds " + songN + " stem tracks to your Live set." }, [
      { label: "Make stem deck + load", navDefault: true, onClick: go,
        hint: "Make stem deck + load - " + nm + " becomes the fader of " + songN + " new stem tracks" + (off.length ? "; " + off.join(" and ") + " meanwhile" : "") + ". A single-track load makes " + D + " plain again" },
    ]);
  }
  const short = (s) => { s = String(s || ""); return s.length > 30 ? s.slice(0, 29) + "…" : s; };   // menu rows are nowrap - a long title must not stretch the popup off screen
  // A song's Add to set / Remove from set (the pool): the server's runner does the work; its line narrates it
  async function songsPrep(targets, on) {
    const songsT = targets.filter(isSong);
    if (!songsT.length) return;
    actStart("prep");
    try {
      const res = await fetch("/api/library/stems/" + (on ? "prepare" : "unprepare"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: songsT.map((r) => r.id) }) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok || r.error) { toast(r.error || "Could not start it"); return; }
      if (!on) { toast(r.removed ? "Removed " + r.removed + " song" + (r.removed === 1 ? "" : "s") + " from the show" : "Nothing to remove", "hint"); load(false); }
    } catch { toast("Could not start it"); }
  }
  // Reveal an unshown deck, then load onto whatever it revealed (sequential: a parallel load could land elsewhere).
  function revealAndLoad(i, row, fire, at = null) {
    const before = deckCount();
    // The playing-deck guard is asked BEFORE the count moves (a refused load must not leave a deck behind).
    const g = window.djLoadGuard ? window.djLoadGuard(i) : null;
    if (g && !g.ok) { toast(g.msg, "error", i); return; }            // same guard, same home as the mouse path (a deck not on screen has no lane, so it lands where the rest go)
    const got = window.djDeckReveal ? window.djDeckReveal(i) : -1;
    if (got < 0) { toast("Library - deck " + (i + 1) + " is not available: this Live set has no track for it"); return; }   // a numbered pad refused: it must not read as a dead button
    // Name the lane-count change exactly (a numbered pad brings every deck between along); silent when nothing was added.
    if (got >= before) toast(got > before ? "Decks " + (before + 1) + "-" + (got + 1) + " added" : "Deck " + (got + 1) + " added", "hint");
    loadToDeck(got, row, fire, at);
  }

  // ---------- ONE BUTTON: "put this on a deck" (library.load.auto) ----------
  // Any FREE deck -> load onto the first one, no question. The menu only when none is free. "FREE" MEANS ON SCREEN: an unshown deck is never
  // taken silently (it grows the rig); it joins the menu as "Add Deck N", one per press. Guard-refused decks stay listed, greyed with the reason.
  // The straight-in path skips the unwarped/Pro prompts (like library.load.deckN); a popup pick keeps them.
  function loadAvailable(fire = true, opts = null) {
    const row = cursorRow() || view[0];
    if (!row) { toast("Library - nothing to load (list is empty)"); return; }
    const n = deckCount();
    const held = window.djDeckFiles ? window.djDeckFiles() : [];
    const names = window.djDeckNames ? window.djDeckNames() : [];   // a stem deck holds a song: named, never its fingerprint
    const rolling = window.djPlayingFiles ? window.djPlayingFiles() : [];
    const guard = (i) => (window.djLoadGuard ? window.djLoadGuard(i) : null) || { ok: true };
    const free = [];
    const stemN = window.djDeckStemN ? window.djDeckStemN() : [], song = row.kind === "song";
    const info = (i) => (window.djStemDeckInfo ? window.djStemDeckInfo(i) : null);
    const fits = (i) => (song ? stemN[i] >= row.stemN : !stemN[i]);   // a song goes to a stem deck with a track per stem (a bigger one fills the rest silently), a track to a plain deck
    // A deck the load PROMPT can fit: a plain deck (it becomes a stem deck) or a made stem deck short of tracks (it grows); never a deck of the DJ's own stem tracks
    const askable = (i) => (song ? (!stemN[i] || (stemN[i] < row.stemN && !!(info(i) && info(i).made))) : true);
    const unfit = (i) => (row.refused ? "Not a song - " + row.refused : song ? (!stemN[i] ? null : stemN[i] < row.stemN ? (askable(i) ? null : "Deck " + (i + 1) + " plays the " + stemN[i] + " tracks of \"" + ((info(i) && info(i).parent) || "its fader") + "\" - this song has " + row.stemN + " stems") : null) : null);
    const asks = (i) => (song ? (!stemN[i] ? "Deck " + (i + 1) + " is a plain deck - it becomes a stem deck of " + row.stemN + " first (asks)" : stemN[i] < row.stemN ? "Deck " + (i + 1) + " has " + stemN[i] + " stem tracks - it grows to " + row.stemN + " first (asks)" : null) : stemN[i] ? "Deck " + (i + 1) + " plays stems - it becomes a plain deck first (asks)" : null);
    for (let i = 0; i < n; i++) if (held[i] == null && guard(i).ok && fits(i)) free.push(i);
    if (free.length) { loadToDeck(free[0], row, fire, null, opts); return; }
    if (song) { const ask = []; for (let i = 0; i < n; i++) if (held[i] == null && guard(i).ok && askable(i)) ask.push(i); if (ask.length) { loadToDeck(ask[0], row, fire, null, opts); return; } }   // an empty plain deck takes a song through the prompt; a track never turns a stem deck plain unbidden
    const next = window.djDeckNext ? window.djDeckNext() : -1;   // the deck the app could show next, or -1
    // place the popup after layout; the window re-fit lands later, so fall back to the window's middle on a degenerate rect
    requestAnimationFrame(() => {
      const r = panel.getBoundingClientRect();
      const at = r.width > 120 && r.height > 60
        ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(240, r.height / 2)) }
        : { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) };
      const short = (s) => { s = String(s || ""); return s.length > 30 ? s.slice(0, 29) + "…" : s; };   // menu rows are nowrap - a long title must not stretch the popup off screen
      const items = [];
      let firstOk = -1;
      for (let i = 0; i < n && firstOk < 0; i++) if (guard(i).ok && !unfit(i)) firstOk = i;   // every deck is loaded by now, so "first the guard allows" is the first evictable one
      for (let i = 0; i < n; i++) {
        const g = guard(i), why = unfit(i);
        const occ = held[i] != null ? rowById(held[i]) : null;
        const what = held[i] == null ? "empty" : short((occ && occ.title) || names[i] || baseNoExt(held[i]) || "loaded");
        items.push({
          label: "Deck " + (i + 1) + " - " + what + (rolling[i] ? " (playing)" : ""),
          disabled: !g.ok || !!why,
          hint: why || (!g.ok ? g.msg : asks(i) || (held[i] != null ? "Replaces the track on this deck" : undefined)),
          navDefault: i === firstOk,
          onClick: () => loadToDeck(i, row, fire, at, opts),
        });
      }
      // ...and the deck the app could ADD, worded like the rows above: LEADS when nothing above can load, else last. Only the NEXT deck.
      if (next >= 0) {
        const g = guard(next);
        const occ = held[next] != null ? rowById(held[next]) : null;
        items.push({
          label: "Add Deck " + (next + 1) + " - " + (held[next] == null ? "empty" : short((occ && occ.title) || names[next] || baseNoExt(held[next]) || "loaded")) + (rolling[next] ? " (playing)" : ""),
          disabled: !g.ok || !!unfit(next),
          hint: unfit(next) || (!g.ok ? g.msg : asks(next) || "Shows one more deck and loads this track there"),
          navDefault: firstOk < 0 && g.ok && !unfit(next),
          onClick: () => revealAndLoad(next, row, fire, at),
        });
      }
      showMenu(at.x, at.y, items, { center: true, nav: true, deckPick: true, head: { icon: "track", title: "Load on which deck?", line: "\u201c" + short(row.title || baseNoExt(row.file) || "This track") + "\u201d" } });   // deckPick: its rows NAME decks, so a numbered load pad answers it by number rather than by highlight
    });
  }

  // "Edit grid": put the track on a deck (one already holding it, else the first empty, else the first stopped) and open the editor.
  // app.js arms the open BEFORE the load fires (the rebuild lands asynchronously).
  function editGrid(row) {
    const held = window.djDeckFiles ? window.djDeckFiles() : [];
    const rolling = window.djPlayingFiles ? window.djPlayingFiles() : [];
    let i = held.indexOf(row.id);
    const loaded = i >= 0;
    if (!loaded) { i = held.findIndex((f) => f == null); if (i < 0) i = held.findIndex((_, k) => !rolling[k]); if (i < 0) i = 0; }
    if (!loaded && window.djLoadGuard) { const g = window.djLoadGuard(i); if (g && !g.ok) { toast(g.msg, "error", i); return; } }   // every deck playing under the guard: say so, never open the editor over another track
    if (window.djGridEdit) window.djGridEdit(i, row.id);
    if (!loaded) loadToDeck(i, row, true);
  }

  // ---------- ONE BUTTON: "keep this one" (library.crate.add): the last selected crate; with none, it says so ----------
  function addSelToCrate() {
    const id = srcSel.kind === "crate" ? srcSel.crate : lastCrate;
    if (!id || !crateOf(id)) { toast("Select a crate first"); return; }
    const sel = selView(), cur = cursorRow();
    addRowsToCrate(id, sel.length ? sel : (cur ? [cur] : []));
  }

  // ---------- external UI actions (MIDI relay via app.js): the same paths as the mouse, so guards, filters and played marks apply ----------
  window.djMidiUI = (m) => {
    if (!m || !m.a) return;
    if (m.a === "toggle") { if (m.open === undefined) btnToggle(); else setOpen(m.open); return; }   // one-way = toggle; two-way = set state (m.open)
    if (m.a === "crateAdd") { addSelToCrate(); return; }       // library.crate.add: the selection joins the crate the user is in
    if (m.a === "sources") { if (!open) btnToggle(); setSources(m.on === undefined ? !srcShown : !!m.on); return; }   // library.sources: the folder column's show/hide
    if (m.a === "match") { if (!open) btnToggle(); const mb = $("#libMatch"); if (mb) mb.click(); return; }   // library.match: the toolbar button IS the state
    if (m.a === "search") {                                   // reveal + focus the search; rAF so focus lands after the slide lays out
      if (!open) btnToggle();
      requestAnimationFrame(() => { if (searchEl) { searchEl.focus(); searchEl.select(); } });
      return;
    }
    // AN OPEN opts.nav MENU OWNS THE BROWSE CONTROLS (scroll, load, Back); a right-click menu leaves the knob on the list.
    if (menuNav && menuNav.enc) {
      if (m.a === "scroll") { const d = +m.delta || 0; if (d) menuNavStep(d, m.ticks, m.btn); return; }
      if (m.a === "page") { menuNavTo(m.dir < 0 ? 0 : menuNav.rows.length - 1); return; }
      if (m.a === "back") { closeMenu(); return; }
      if (m.a === "loadAuto") { menuNavConfirm(); return; }
      // every load button answers, except a numbered pad on the DECK PICKER: it names its deck, and that beats the highlight
      if (m.a === "load") { if (!menuNav.deckPick) { menuNavConfirm(); return; } closeMenu(); }
    }
    // Browsing acts on a list you can see: nothing in Waveforms only, and the first touch of a hidden Library shows it.
    if (document.body.classList.contains("waves-only")) return;
    if (!open) { btnToggle(); return; }
    if (browsePane === "sources" && !srcShown) setBrowsePane("list");   // the column was hidden under us
    if (m.a === "folder") { if (!srcShown) setSources(true); const w = browseSteps(+m.ticks || 0); if (w) srcMove(w); return; }   // library.folder.scroll: the column alone, whatever has focus
    if (m.a === "back") { if (browsePane === "sources") srcUp(); else { setBrowsePane("sources"); showSrcCursor(); } return; }
    const inSrc = browsePane === "sources";
    if (m.a === "scroll") { const w = browseSteps(+m.delta || 0); if (w && inSrc) srcMove(w); else if (w) scrollCursor(w); return; }
    if (m.a === "page") { const dir = m.dir < 0 ? -1 : 1; if (inSrc) srcMove(dir * srcPageNodes()); else scrollCursor(dir * pageRows()); return; }
    if (m.a === "loadAuto" && inSrc) { srcPress(); return; }
    if (m.a !== "load" && m.a !== "loadAuto") return;
    // NEVER LOAD A TRACK THAT IS NOT HIGHLIGHTED: with no cursor, a load press highlights the row it would load
    followSrc();
    const row = cursorRow();
    if (!row) { if (!view.length) toast("Library - nothing to load (list is empty)"); else { setBrowsePane("list"); selectOnly(view[0].id); paintSel(true); } return; }
    if (m.a === "loadAuto") { loadAvailable(m.fire === undefined ? true : !!m.fire); return; }
    if (!(m.deck >= 0)) return;
    // A NUMBERED PAD NAMES ITS DECK: a deck the set has but the app is not showing is shown, not refused
    if (m.deck >= deckCount()) { revealAndLoad(m.deck, row, !!m.fire); return; }
    loadToDeck(m.deck, row, !!m.fire);
  };
  // ================= THE ACTIVITY LINE (docs/library.md 6, 9) =================
  // ONE footer line for what the LIBRARY is doing; hidden when idle. Folded by syncAct from existing messages (libscan, analyze, gridscan /
  // prep.status, libdl). Precedence: a list refusal/error > the prep runner > Analyze > a scan > a download > a landed note.
  // Deck messages and the connection live elsewhere. Signature-guarded (the 1 s interval never rewrites an unchanged line).
  const act = { prep: null, analyze: null, scan: null, err: "", errSticky: false, note: "", live: null };
  const actEl = $("#libAct"), actTxt = actEl.querySelector(".libActTxt"), actDots = actEl.querySelector(".libActDots"), actBar = actEl.querySelector(".libActBar"), actBarFill = actBar.querySelector("b");
  let actSig = "";
  function actStart() {   // a new action begins: the last error and landed note are answered
    act.err = ""; act.errSticky = false; act.note = "";
    syncAct();
  }
  // The next press, key or drop answers a list refusal (capture phase); a halted run's sticky message waits for the next load.
  ["pointerdown", "keydown", "drop"].forEach((t) => window.addEventListener(t, (e) => {
    if (!act.err || act.errSticky || (e.type === "keydown" && (e.repeat || /^(Shift|Control|Alt|Meta)$/.test(e.key)))) return;
    act.err = ""; syncAct();
  }, true));
  // THE RUN LINE: "<verb> <what the press covered> - <this step> <n> of <N>: <track>"; Analyze shows both step totals. A pressed Cancel reads "Stopping".
  function actFold() {
    if (act.err) return { text: act.err, sev: "warn", motion: false };   // above the work: an answer to what the user just did must be seen, and the next press brings the work line back
    const tracks = (n) => `${fmtN(n)} track${n === 1 ? "" : "s"}`;
    if (act.prep) {
      const p = act.prep, who = p.cur ? p.cur : "";
      const sc = p.scope || {};
      const head = p.kind === "apply" ? "Fixing" : sc.show || sc.add ? "Adding to the set" : sc.total ? `Analyzing ${tracks(sc.total)}` : "Analyzing";
      if (p.lost) return { text: "Connection to the run lost - reconnecting", sev: "warn", motion: true };
      if (p.pending) return { text: head, motion: true, cancel: true };
      if (p.cancelling) return { text: `Stopping${who ? ` - finishing ${who}` : ""}`, motion: true, cancel: true };
      if (p.waiting) return { text: `${head} - waiting for Live${p.waitSec ? ` (${p.waitSec} s)` : ""}`, sev: "warn", motion: true, cancel: true };
      if (p.phase === "idle") return { text: `${head} - waiting for the decks to stop${who ? ` before Live analyzes ${who}` : ""}`, motion: true, cancel: true };
      const sm = /^stems:(\d+):(\d+)$/.exec(p.phase || "");
      if (sc.show) return { text: `${head}${p.total > 1 ? ` - ${p.done + 1} of ${p.total}` : ""}${who ? `: ${who}` : ""}${sm ? ` - stem ${sm[1]} of ${sm[2]}` : ""}${p.waitSec ? ` (${p.waitSec} s)` : ""}`, motion: true, cancel: true, frac: sm ? (p.done + Number(sm[1]) / Number(sm[2])) / Math.max(1, p.total) : p.total > 1 ? p.done / p.total : null };
      const step = p.kind === "apply" ? "" : sc.add ? "" : " - Live analyzes";   // plain words: "Live analyzes 3 of 14", then "reading waveform, tempo and key 12 of 60"
      const of = p.total > 1 ? ` ${p.done + 1} of ${p.total}` : "";
      const live = p.kind === "apply" && (p.phase === "warp" || p.phase === "settle") ? " - Live is analyzing" : "";
      return { text: `${head}${step}${of}${who ? `: ${who}` : ""}${live}${p.waitSec ? ` (${p.waitSec} s)` : ""}`, motion: true, cancel: true, frac: p.total > 1 ? p.done / p.total : null };
    }
    if (act.analyze) {
      const a = act.analyze;
      const head = a.auto ? "Analyzing new tracks in the background" : a.total ? `Analyzing ${tracks(a.total)}` : "Analyzing";
      if (a.cancelling) return { text: `Stopping${a.current ? ` - finishing ${a.current}` : ""}`, motion: true, cancel: true };
      if (a.waiting) return { text: `${head} - waiting for Live${a.waitSec ? ` (${a.waitSec} s)` : ""}`, sev: "warn", motion: true, cancel: true };
      if (a.queued) return { text: `Analyze${a.total ? ` ${tracks(a.total)}` : ""} starts when the current run ends`, motion: false, cancel: true };
      const of = a.total > 1 ? ` ${fmtN(Math.min(a.done + 1, a.total))} of ${fmtN(a.total)}` : "";
      const tail = a.liveDeferred ? (a.liveDeferredWhy === "live" ? ` - Live analyzes ${a.liveDeferred} once it connects` : ` - Live analyzes ${a.liveDeferred} after the decks stop`) : "";
      return { text: `${head} - reading waveform, tempo and key${of}${a.current ? `: ${a.current}` : ""}${tail}`, motion: true, cancel: true, frac: a.total ? a.done / a.total : null };
    }
    const sc = places.find((pl) => pl.scanning);
    if (sc) { const sp = sc.scanProgress; return { text: `Scanning ${sc.name}${sp && sp.total ? `: ${fmtN(sp.done)} of ${fmtN(sp.total)}` : ""}`, motion: true, frac: sp && sp.total ? sp.done / sp.total : null }; }
    if (dl.size) { const [f, d] = [...dl.entries()][0]; return { text: `Downloading ${dlTitle(f)} (${d.sizeBytes ? fmtBytes(d.sizeBytes) + ", " : ""}${fmtSec(d.elapsedSec)}${d.left ? `, ${d.left} more queued` : ""})`, motion: true }; }
    if (act.note) return { text: act.note, motion: false };
    return null;
  }
  function syncAct() {
    const f = actFold();
    // Work hidden with the panel closed lights a dot on the Library icon; hovering names the work. Outside the signature.
    const busy = !open && !!(f && f.motion);
    btn.classList.toggle("busy", busy);
    btn.dataset.hint = busy ? `Library - ${f.text} (click to show)` : "Library - show/hide the track list";
    const cancelTxt = f && f.cancel ? (cancelPending ? "Stopping…" : "Cancel") : "";
    const sig = f ? `${f.text}|${f.sev || ""}|${f.motion ? 1 : 0}|${f.frac == null ? "" : Math.round(f.frac * 200)}|${cancelTxt}` : "";
    if (sig === actSig) return;
    actSig = sig;
    actEl.hidden = !f;
    if (!f) { actCancel.hidden = true; return; }
    actTxt.textContent = f.text;
    actTxt.dataset.hint = f.text;   // the line is one-line-with-ellipsis; the hover spells a long one out in the status bar
    actEl.classList.toggle("warn", f.sev === "warn");
    const bar = f.frac != null && f.frac >= 0;
    actBar.hidden = !bar; actDots.hidden = !(f.motion && !bar);
    if (bar) actBarFill.style.width = Math.round(clamp(f.frac, 0, 1) * 100) + "%";
    // THE ONE CANCEL rides the run line, stops every Library run and reads "Stopping..." until the server's final.
    actCancel.hidden = !cancelTxt;
    if (cancelTxt) { actCancel.textContent = cancelTxt; actCancel.classList.toggle("on", !!cancelPending); }
  }
  const actCancel = $("#libActCancel");
  var cancelPending = false;   // Cancel pressed: every run line reads "Stopping…" until a final (running:false) really arrives
  function cancelRuns() {
    if (cancelPending) return;
    cancelPending = true;
    azConnect(); azSend({ t: "grid.analyze.cancel" });
    if (act.prep) act.prep.cancelling = true;
    if (act.analyze) act.analyze.cancelling = true;
    autoPrepMuted = true;   // the self-analyzing crate stays quiet until the next crate is chosen: "Cancel" means quiet
    syncAct(); syncPrep();
  }
  var autoPrepMuted = false;
  actCancel.addEventListener("click", cancelRuns);
  // app.js feeds the LIVE pill's state: background banking waits for Live (autoPrepTick); nothing here displays it
  window.djLibLive = (st) => { const was = act.live; act.live = st; if (!was || was.bridge !== st.bridge || was.known !== st.known) { try { syncCount(); } catch {} } };   // "N wait for Live" follows the pill
  setInterval(syncAct, 1000);   // a safety net: a feed that forgets to call syncAct is still drawn within a second (the signature makes it free)
  window.__libAct = { act, fold: actFold };   // the offscreen checks read the fold
  var actReady = true;   // applyOpen can run before this block: a var reads undefined, a const would throw (TDZ)

  // WHICH HOME (docs/history/library.md 9): a DECK message on its lane; a LIST refusal/error in the activity line (the status bar when the Library is hidden,
  // 6 s, sticky when it must be acted on); hints in the status bar. A refusal is never a hint. Without window.appStatus: no-op.
  function toast(msg, kind, deck) {
    const s = window.appStatus;
    if (deck != null && s && s.deck && s.deck(deck, msg, kind === "hint" ? "hint" : "error")) return;
    if (kind === "hint") { if (s) s.hint(msg); return; }
    if (msg && open && !document.body.classList.contains("waves-only")) { act.err = msg; act.errSticky = kind === "sticky"; syncAct(); return; }
    if (!s) return;
    if (kind === "sticky" && s.errorSticky) s.errorSticky(msg); else s.error(msg);
  }

  // Commit a reorder INSIDE A CRATE: the dragged BLOCK lands contiguously at the slot; canReorder guarantees the whole crate is in view,
  // so the posted list is the full permutation; members not listed stay at the end.
  async function reorderTo(moveRows, idx) {
    const c = srcSel.kind === "crate" ? crateOf(srcSel.crate) : null; if (!c) return;
    moveRows = (Array.isArray(moveRows) ? moveRows : [moveRows]).filter((r) => r && r.kind !== "stem" && view.some((v) => v.id === r.id));
    if (!moveRows.length) return;
    const moveSet = new Set(moveRows.map((r) => r.id));
    const members = view.filter((r) => r.kind !== "stem"), at = view.slice(0, idx).filter((r) => r.kind !== "stem").length;   // an unfolded song's stem rows are not crate members: the permutation is of members only
    const arr = members.slice(0, at).filter((r) => !moveSet.has(r.id))
      .concat(moveRows, members.slice(at).filter((r) => !moveSet.has(r.id)));
    if (arr.every((t, i) => t.id === members[i].id)) return;  // dropped back where it was -> no-op
    const seen = new Set(arr.map((t) => t.id));
    const files = arr.map((t) => t.id).concat(c.files.filter((f) => !seen.has(f)));
    c.files = files;                                          // the view follows at once; the server confirms below
    if (sortKey !== "order" || sortDir !== 1) { sortKey = "order"; sortDir = 1; saveSort(); }
    flipRows(apply);   // rows slide to their new positions
    const d = await crateOp("order", { id: c.id, files });
    if (!d) load(false);                                      // refused or failed: the server's crate is the truth, re-read it
  }

  // ---------- double-click the COLOUR cell -> Live-style swatch grid (sets the clip's colour in the Live set) ----------
  let colorPop = null, colorPopDetach = null;
  function closeColorPop() {
    if (!colorPop) return;
    colorPop.remove(); colorPop = null;
    if (colorPopDetach) { colorPopDetach(); colorPopDetach = null; }
  }
  function openColorPop(anchorEl, row) {
    closeColorPop();
    { const nT = editTargets(row, "color").length; if (nT > 1) toast("Color applies to all " + nT + " selected tracks", "hint"); }
    colorPop = document.createElement("div"); colorPop.className = "libColorPop";
    colorPop.style.setProperty("--palCols", PAL_COLS);
    const cur = (row.color || "").toLowerCase();
    for (const hex of PALETTE) {
      const sw = document.createElement("button");
      sw.className = "libColorSw" + (hex.toLowerCase() === cur ? " cur" : "");
      sw.style.background = hex; sw.title = hex;
      sw.addEventListener("click", () => { closeColorPop(); setColor(row, hex); });
      colorPop.appendChild(sw);
    }
    // footer: revert to the clip's original colour (18px swatch + label). Hidden for a multi-selection (each has its own original).
    const one = editTargets(row, "color").length === 1;
    const orig = one ? (row.origColor || (row.source !== "disk" ? row.color : "") || "").toLowerCase() : "";
    if (orig) {
      const reset = document.createElement("button");
      reset.className = "libColorReset" + (orig === cur ? " cur" : "");
      reset.title = "Use the original color (" + orig + ")";
      const sw = document.createElement("span"); sw.className = "libColorSw"; sw.style.background = orig;
      const lbl = document.createElement("span"); lbl.className = "libColorResetLbl"; lbl.textContent = "Original color";
      reset.append(sw, lbl);
      reset.addEventListener("click", () => { closeColorPop(); setColor(row, orig); });
      colorPop.appendChild(reset);
    } else if (one && row.source === "disk" && row.color) {
      // a track that is only a file on disk has no clip colour to go back to: the way back is no colour at all
      const reset = document.createElement("button");
      reset.className = "libColorReset";
      reset.title = "Leave this track without a color";
      const sw = document.createElement("span"); sw.className = "libColorSw none";
      const lbl = document.createElement("span"); lbl.className = "libColorResetLbl"; lbl.textContent = "No color";
      reset.append(sw, lbl);
      reset.addEventListener("click", () => { closeColorPop(); setColor(row, ""); });
      colorPop.appendChild(reset);
    }
    document.body.appendChild(colorPop);
    const r = anchorEl.getBoundingClientRect(), pw = colorPop.offsetWidth, ph = colorPop.offsetHeight;
    colorPop.style.left = clamp(r.left - 2, 6, window.innerWidth - pw - 6) + "px";
    colorPop.style.top = (r.bottom + 4 + ph > window.innerHeight ? r.top - ph - 4 : r.bottom + 4) + "px";   // flip above if it'd overflow
    colorPopDetach = window.djPopoverDismiss(colorPop, closeColorPop, { scrollEl: listEl });
  }
  async function setColor(row, hex) {
    // A track with a clip is recoloured in the LIVE SET; a disk-only track keeps its colour in the Library. The server picks.
    const targets = editTargets(row, "color");
    const prev = targets.map((t) => t.color);
    targets.forEach((t) => (t.color = hex || null)); renderList();   // optimistic paint (approx swatch; corrected from the server below)
    try {
      const body = targets.length > 1 ? { ids: targets.map((t) => t.id), color: hex } : { id: row.id, srcTrackIdx: row.srcTrackIdx, srcSceneIdx: row.srcSceneIdx, color: hex };
      const res = await fetch("/api/library/color", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok || r.error) { targets.forEach((t, i) => (t.color = prev[i])); apply(); toast("Color failed: " + (r.error || res.status)); return; }
      for (const t of (r.tracks || (r.track ? [r.track] : []))) {
        const live = rowById(t.id); if (!live) continue;
        live.color = t.color || null;                        // the exact colour Live stored, or none for a cleared Library colour
        if ("origColor" in t) live.origColor = t.origColor;  // remember the captured original for next time the picker opens
      }
      apply();
      if (targets.length > 1) toast((hex ? "Color set on " : "Color cleared on ") + targets.length + " tracks", "hint");
    } catch (e) { targets.forEach((t, i) => (t.color = prev[i])); apply(); toast("Color failed"); }
  }
  listEl.addEventListener("dblclick", (e) => {
    const colorCell = e.target.closest(".cColor"); if (!colorCell) return;
    e.preventDefault();
    const rowEl = colorCell.closest(".libRow"); const row = rowById(rowEl.dataset.id); if (!row) return;
    openColorPop(colorCell, row);
  });

  // ---------- double-click to EDIT a cell ----------
  let editing = null;
  listEl.addEventListener("dblclick", (e) => {
    const cellEl = e.target.closest(".c[data-field]"); if (!cellEl) return;
    const field = cellEl.dataset.field; if (field === "order") return;
    e.preventDefault();   // stop the browser's native word-select — it otherwise steals focus from our input
    const rowEl = cellEl.closest(".libRow"); const id = rowEl.dataset.id;
    const row = rowById(id); if (!row) return;
    if (field === "energy") { openEnergyPop(cellEl, row); return; }   // energy = a click picker, never a text input (fast gesture, no typing)
    startEdit(cellEl, rowEl, row, field);
  });

  // ---------- energy picker: a single row of 1-10 (coloured cool -> hot) + Clear ----------
  let energyPop = null, energyPopDetach = null;
  function closeEnergyPop() {
    if (!energyPop) return;
    energyPop.remove(); energyPop = null;
    if (energyPopDetach) { energyPopDetach(); energyPopDetach = null; }
  }
  function openEnergyPop(anchorEl, row) {
    closeEnergyPop();
    { const nT = editTargets(row, "energy").length; if (nT > 1) toast("Energy applies to all " + nT + " selected tracks", "hint"); }
    energyPop = document.createElement("div"); energyPop.className = "libEnergyPop";
    for (let n = 1; n <= 10; n++) {
      const b = document.createElement("button");
      b.className = "libEnergyBtn" + (row.energy === n ? " cur" : "");
      b.textContent = n; b.style.color = energyColor(n);
      b.addEventListener("click", () => { closeEnergyPop(); saveEdit(row, "energy", n); });
      energyPop.appendChild(b);
    }
    const clr = document.createElement("button");
    clr.className = "libEnergyClr"; clr.textContent = "Clear";
    clr.addEventListener("click", () => { closeEnergyPop(); saveEdit(row, "energy", ""); });
    energyPop.appendChild(clr);
    document.body.appendChild(energyPop);
    const r = anchorEl.getBoundingClientRect(), pw = energyPop.offsetWidth, ph = energyPop.offsetHeight;
    energyPop.style.left = clamp(r.left - 2, 6, window.innerWidth - pw - 6) + "px";
    energyPop.style.top = (r.bottom + 4 + ph > window.innerHeight ? r.top - ph - 4 : r.bottom + 4) + "px";   // flip above if it'd overflow
    energyPopDetach = window.djPopoverDismiss(energyPop, closeEnergyPop, { scrollEl: listEl });
  }

  function startEdit(cellEl, rowEl, row, field) {
    if (editing) editing.cancel();
    // Seed with the row's TRUE value, not the rounded display: seeding "128" for 127.9 made an untouched Enter write 128.
    const raw = field === "bpm" ? (row.bpm == null ? "" : String(row.bpm)) : String(row[field] ?? "");
    const input = document.createElement("input");
    input.className = "libEdit"; input.value = raw; input.spellcheck = false;
    if (field === "bpm") { input.inputMode = "decimal"; }   // plain text input — no ugly browser number-spinner arrows
    rowEl.draggable = false;
    cellEl.classList.add("editing"); cellEl.innerHTML = ""; cellEl.appendChild(input);
    // clear the dblclick's text selection, then focus (deferred once so the native sequence can't steal it back)
    try { window.getSelection().removeAllRanges(); } catch {}
    const grab = () => { input.focus(); input.select(); };
    grab(); setTimeout(grab, 0);
    const nT = editTargets(row, field).length;
    if (nT > 1) toast("Editing " + (((COL(field) || {}).label || field).toLowerCase()) + " for " + nT + " selected tracks - the value applies to all of them", "hint");
    let done = false;
    const finish = (commit) => {
      if (done) return; done = true; editing = null; rowEl.draggable = true; cellEl.classList.remove("editing");
      // An UNTOUCHED editor never writes (inspecting a cell in a multi-selection would stamp or clear it on every row). Compared against the seed.
      if (commit && input.value.trim() !== raw.trim()) saveEdit(row, field, input.value); else apply();
    };
    editing = { cancel: () => finish(false), commit: () => finish(true) };   // commit: a re-render is destroying the input - save what was typed
    input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); finish(true); } else if (ev.key === "Escape") { ev.preventDefault(); finish(false); } ev.stopPropagation(); });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("click", (ev) => ev.stopPropagation());
  }

  // An edit applies to the multi-selection (visible rows) when the row is in it, else the row. Title stays per-track.
  function editTargets(row, field) {
    if (field !== "title" && selIds.size > 1 && selIds.has(row.id)) return selView();
    return [row];
  }
  async function saveEdit(row, field, value) {
    const targets = editTargets(row, field);
    const v = typeof value === "string" ? value.trim() : value;
    if (targets.length === 1) {
      const cur = field === "bpm" ? (row.bpm == null ? "" : String(row.bpm)) : (row[field] || "");
      if (String(v) === String(cur)) { apply(); return; }   // no-op (single edits only - a bulk apply always overwrites)
    }
    try {
      const body = targets.length > 1 ? { ids: targets.map((t) => t.id), field, value: v } : { id: row.id, field, value: v };
      const res = await fetch("/api/library/edit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok || r.error) { toast("Edit failed: " + (r.error || res.status)); apply(); return; }
      // resolve rows by id at RESPONSE time (a rescan may have replaced `rows`)
      for (const t of (r.tracks || (r.track ? [r.track] : []))) { const live = rowById(t.id); if (live) { Object.assign(live, t); forgetHay(live); } }
      rebuildKeyOptions();
      apply();
      if (targets.length > 1) toast(((COL(field) || {}).label || field) + " set on " + targets.length + " tracks", "hint");
    } catch (e) { toast("Edit failed"); apply(); }
  }

  // Undo every metadata edit on these tracks (back to the file's tags); rows resolved at response time.
  async function revertRows(targets) {
    if (!targets.length) return;
    try {
      const body = targets.length > 1 ? { ids: targets.map((t) => t.id) } : { id: targets[0].id };
      const res = await fetch("/api/library/revert", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok || r.error) { toast("Restore failed: " + (r.error || res.status)); return; }
      for (const t of (r.tracks || (r.track ? [r.track] : []))) { const live = rowById(t.id); if (live) { Object.assign(live, t); forgetHay(live); } }
      rebuildKeyOptions();
      apply();
      toast(targets.length > 1 ? "Tags restored on " + targets.length + " tracks" : "Tags restored from file", "hint");
    } catch (e) { toast("Restore failed"); }
  }

  // ---------- filters (key + BPM range) ----------
  const keySel = $("#libKey"), bpmMinEl = $("#libBpmMin"), bpmMaxEl = $("#libBpmMax");
  function rebuildKeyOptions() {
    const keys = [...new Set(rows.map((r) => r.key).filter(Boolean))].sort((a, b) => camOrd(a) - camOrd(b) || cmpStr(a, b));
    const cur = keyFilter;
    keySel.innerHTML = '<option value="">Key: all</option>' + keys.map((k) => `<option value="${esc(k)}"${k === cur ? " selected" : ""}>${esc(k)}</option>`).join("");
    if (cur && !keys.includes(cur)) { keyFilter = ""; del(LS.keyF); }   // the filtered key vanished after a rescan/edit
  }
  keySel.onchange = () => { keyFilter = keySel.value; keyFilter ? save(LS.keyF, keyFilter) : del(LS.keyF); apply(); };
  const onBpm = () => {
    const mn = bpmMinEl.value === "" ? null : Number(bpmMinEl.value);
    const mx = bpmMaxEl.value === "" ? null : Number(bpmMaxEl.value);
    bpmMin = Number.isFinite(mn) ? mn : null; bpmMax = Number.isFinite(mx) ? mx : null;
    bpmMin != null ? save(LS.bpmMin, bpmMin) : del(LS.bpmMin);
    bpmMax != null ? save(LS.bpmMax, bpmMax) : del(LS.bpmMax);
    apply();
  };
  bpmMinEl.addEventListener("input", debounce(onBpm, 200));
  bpmMaxEl.addEventListener("input", debounce(onBpm, 200));
  if (bpmMin != null) bpmMinEl.value = bpmMin;
  if (bpmMax != null) bpmMaxEl.value = bpmMax;
  // ONE GESTURE CLEARS EVERYTHING that narrows the list (the count line named what was filtered)
  $("#libClearF").onclick = () => {
    keyFilter = ""; bpmMin = bpmMax = null; keySel.value = ""; bpmMinEl.value = ""; bpmMaxEl.value = ""; del(LS.keyF); del(LS.bpmMin); del(LS.bpmMax);
    kindTracks = kindLoops = true; save(LS.kindT, 1); save(LS.kindL, 1); playedF = ""; del(LS.playedF); matchOn = false; playableF = false; stemsF = false; attnF = false; resultF = false;
    searchEl.value = ""; query = ""; syncClear();
    syncKind(); syncPlayed(); syncChips(); loadSortFor(); apply();
  };

  // ---------- Match filter toggle ----------
  const playableBtn = $("#libPlayable");
  const stemsBtn = $("#libStems");
  const syncChips = () => { playableBtn.classList.toggle("on", playableF); playableBtn.classList.toggle("filt", playableF); stemsBtn.classList.toggle("on", stemsF); stemsBtn.classList.toggle("filt", stemsF); matchBtn.classList.toggle("on", matchOn); matchBtn.classList.toggle("filt", matchOn); };
  playableBtn.onclick = () => { playableF = !playableF; syncChips(); apply(); };
  stemsBtn.onclick = () => { stemsF = !stemsF; syncChips(); apply(); };
  const matchBtn = $("#libMatch");
  matchBtn.onclick = () => {
    if (!matchOn) {
      matchOn = true;
      if (!matchRef()) { matchOn = false; toast("Match - play a track (or select a row) to match against"); return; }
    } else matchOn = false;
    syncChips();
    apply();
  };

  // ---------- played state (persistent; app.js notifies when a deck actually starts ROLLING) ----------
  const paintPlayed = () => listEl.querySelectorAll(".libRow").forEach((el) => el.classList.toggle("played", played.has(el.dataset.id)));
  function setPlayedRow(row, on) { setPlayedRows([row], on); }
  function setNoWarpRows(targets, on) {
    for (const r of targets) { r.noWarp = on; forgetHay(r); }
    fetch("/api/library/nowarp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: targets.map((r) => r.id), on }) }).catch(() => {});
    renderList();
    toast(on ? (targets.length > 1 ? targets.length + " tracks" : `"${targets[0].title || baseNoExt(targets[0].file)}"`) + " will never be auto-warped - each load plays it as it is" : "Auto-warp is back on", "hint");
  }
  function setPlayedRows(targets, on) {
    for (const r of targets) { if (on) played.add(r.id); else played.delete(r.id); r.playedAt = on ? Date.now() : null; }
    fetch("/api/library/played", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: targets.map((r) => r.id), played: on }) }).catch(() => {});
    if (playedF) apply(); else paintPlayed();   // with the Played/Unplayed filter on, a (un)mark moves the row in/out of the view right away
  }
  function clearAllPlayed() {
    played.clear();
    rows.forEach((r) => { r.playedAt = null; });
    fetch("/api/library/played", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clearAll: true }) }).catch(() => {});
    if (playedF) apply(); else paintPlayed();
    toast("Played marks cleared", "hint");
  }
  // a deck just STARTED rolling with this file -> mark it played + it becomes the Match reference
  window.djLibPlayed = (file) => {
    lastPlayFile = file;
    const row = rowById(file);
    if (row && !played.has(row.id)) setPlayedRow(row, true);
    if (matchOn) apply();
  };
  // a deck stopped -> Match re-resolves its reference (maybe another deck, maybe the selection)
  window.djLibPlayingChanged = () => { if (matchOn) apply(); autoPrepTick(); };
  window.djLibMatchRefresh = () => { if (matchOn) apply(); };   // a deck's key shift changed: Match follows the sounding key   // a deck stopped: the selected crate may prepare its next track

  // ---------- wire toolbar ----------
  const clearBtn = $("#libClear");
  const searchWrap = searchEl.parentElement;   // .libSearchWrap - carries .filt (Match-blue) whenever the search is narrowing the list
  const syncClear = () => { clearBtn.hidden = !searchEl.value; searchWrap.classList.toggle("filt", !!searchEl.value.trim()); };
  searchEl.addEventListener("input", syncClear);
  searchEl.addEventListener("input", debounce(() => { query = searchEl.value; apply(); }, 80));   // the search is ~4 ms on 50k rows (hayOf), so the box can answer fast
  clearBtn.onclick = () => { searchEl.value = ""; query = ""; syncClear(); apply(); searchEl.focus(); };
  // SEARCH-FIRST KEYBOARD (docs/history/library.md 9): "/" focuses search; in it Up/Down select, Enter loads to the free deck, Shift+Enter unwarped, Escape clears.
  // Over the list, Enter/Shift+Enter do the same; Up/Down there are library.select.prev/next.
  const clearSearch = () => { if (!searchEl.value) return false; searchEl.value = ""; query = ""; syncClear(); apply(); return true; };
  searchEl.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); scrollCursor(e.key === "ArrowDown" ? 1 : -1); }
    else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); if (menuNav) { menuNavConfirm(); return; } if (query !== searchEl.value) { query = searchEl.value; apply(); } loadAvailable(true, { asis: e.shiftKey }); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (!clearSearch()) searchEl.blur(); }
  });
  window.addEventListener("keydown", (e) => {
    if (!open || !panel.matches(":hover")) return;
    if (window.djTypingTarget(e.target)) return;   // text fields only - a clicked switch or dropdown is not typing
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "/") { e.preventDefault(); searchEl.focus(); searchEl.select(); }
    else if (e.key === "Enter" && !menuNav && !srcEl.matches(":hover")) { e.preventDefault(); loadAvailable(true, { asis: e.shiftKey }); }
  });
  $("#libRefresh").onclick = () => load(true);
  $("#libAddFolder").onclick = () => pickFolder();

  // ---------- Tracks / Loops filter: a chip shows ONLY that kind; click again for both ----------
  const kindSeg = panel.querySelector('.libKindSeg:not(.libPlayedSeg)');
  const syncKind = () => {
    const t = kindSeg.querySelector('[data-kind="tracks"]'), l = kindSeg.querySelector('[data-kind="loops"]');
    t.classList.toggle("on", kindTracks); t.classList.toggle("filt", kindTracks && !kindLoops);   // .filt = actively filtering -> Match-blue
    l.classList.toggle("on", kindLoops);  l.classList.toggle("filt", kindLoops && !kindTracks);
  };
  kindSeg.querySelectorAll("[data-kind]").forEach((b) => (b.onclick = () => {
    const tracks = b.dataset.kind === "tracks";
    const solo = tracks ? (kindTracks && !kindLoops) : (kindLoops && !kindTracks);
    if (solo) { kindTracks = true; kindLoops = true; }        // already the only kind shown -> back to both
    else { kindTracks = tracks; kindLoops = !tracks; }        // show ONLY the clicked kind
    save(LS.kindT, kindTracks ? 1 : 0); save(LS.kindL, kindLoops ? 1 : 0);
    syncKind(); apply();
  }));
  syncKind();

  // ---------- Played / Unplayed filter (same solo model): Unplayed = what's left; Played = the set list in play order ----------
  const playedSeg = panel.querySelector(".libPlayedSeg");
  const syncPlayed = () => {
    const un = playedSeg.querySelector('[data-pf="un"]'), pl = playedSeg.querySelector('[data-pf="pl"]');
    un.classList.toggle("on", playedF !== "pl"); un.classList.toggle("filt", playedF === "un");
    pl.classList.toggle("on", playedF !== "un"); pl.classList.toggle("filt", playedF === "pl");
  };
  playedSeg.querySelectorAll("[data-pf]").forEach((b) => (b.onclick = () => {
    playedF = playedF === b.dataset.pf ? "" : b.dataset.pf;
    playedF ? save(LS.playedF, playedF) : del(LS.playedF);
    // entering Played lands on the "#" (play order) sort, not a leftover column sort
    if (playedF === "pl") { if (sortKey !== "order") { sortKey = "order"; sortDir = 1; sortKey2 = null; } }
    else loadSortFor();                                        // back to the node's own sort (a # sort in All would have no meaning)
    syncPlayed(); apply();
  }));
  syncPlayed();

  // ---------- Analyze (own lazy WebSocket, opened on use and dropped at run end): waveform cache + beatgrid classify in ONE walk ----------
  // Scope = selected rows or everything; progress via {t:"analyze"}, row dots via "libstatus".
  const analyzeBtn = $("#libAnalyze");
  const A_HINT = "Analyze - make every track ready: Live's one-time analysis on a scratch clip that is deleted again (while nothing plays), then the waveform, tempo and key; select rows first to analyze just those";
  let azWS = null, azOutbox = [];
  function azSend(obj) {
    if (azWS && azWS.readyState === 1) { try { azWS.send(JSON.stringify(obj)); } catch {} return; }
    azOutbox.push(obj); if (azOutbox.length > 8) azOutbox.shift();   // queue until the socket opens (the first start rides this)
  }
  function azConnect() {
    if (azWS) return;
    azWS = new WebSocket(`ws://${location.host}`);
    azWS.onopen = () => {
      const q = azOutbox.splice(0); for (const o of q) { try { azWS.send(JSON.stringify(o)); } catch {} }
      // (re)joined mid-run -> ask for the runner snapshot; onPrepStatus re-adopts a run or clears a stuck line
      if (analyzeOn || gridScanOn) { try { azWS.send(JSON.stringify({ t: "prep.status" })); } catch {} }
    };
    azWS.onclose = () => { azWS = null; if (analyzeOn || gridScanOn) setTimeout(azConnect, 1000); };   // dropped mid-run -> reconnect (the server run is independent); idle -> stay closed
    azWS.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } if (!m) return; if (m.t === "analyze") onAnalyzeMsg(m); else if (m.t === "gridscan") onGridScanMsg(m); else if (m.t === "prep.status") onPrepStatus(m); };
  }
  // app.js routes the MAIN socket's analyze/gridscan broadcasts here; skip them while our own socket is live (a final twice double-toasts).
  window.djLibRun = (m) => {
    if (azWS && azWS.readyState === 1) return;
    if (m.t === "analyze") onAnalyzeMsg(m); else if (m.t === "gridscan") onGridScanMsg(m);
  };
  // fire-and-forget command (grid.promode): send, then drop the socket shortly unless a run uses it.
  function azSendOneShot(obj) {
    azConnect(); azSend(obj);
    setTimeout(() => { if (azWS && !analyzeOn && !gridScanOn) { try { azWS.close(); } catch {} azWS = null; } }, 2000);
  }
  // scope = the selected rows in view; nothing selected (or Ctrl/Cmd+A) = the whole library.
  // a stem song is not analyzed file by file (one grid and one key for all N come with its load): Analyze takes the tracks
  function analyzeScope() { const all = selView(), sel = all.filter((r) => !r.kind); return all.length ? sel.map((r) => r.file) : null; }
  function syncAnalyzeLabel() {
    if (!analyzeBtn || (analyzeOn && !autoRun())) return;
    const n = selView().filter((r) => !r.kind).length;
    analyzeBtn.textContent = n ? "Analyze " + n : "Analyze";
  }
  // A BACKGROUND RUN keeps the button reading "Analyze" (the DJ didn't press it); the activity line's Cancel stops it.
  const autoRun = () => !!(act.analyze && act.analyze.auto);
  function setAnalyzeUI(on) {
    analyzeOn = on;
    if (!on && !gridScanOn) cancelPending = false;
    const mine = on && !autoRun();
    analyzeBtn.classList.toggle("on", mine);
    analyzeBtn.textContent = mine ? (cancelPending ? "Stopping…" : "Cancel") : "Analyze";
    analyzeBtn.dataset.hint = mine ? (cancelPending ? "Stopping - the track in hand is dropped and the run ends" : "Cancel - stop what the Library is doing") : A_HINT;
    if (!mine) syncAnalyzeLabel();
    syncPrep();   // syncs the header run dot
  }
  // the header Library icon pulses a dot while ANY run is active
  function syncRunDot() { btn.classList.toggle("run", !!(analyzeOn || gridScanOn)); }
  // A file's waveform got cached: keep the hover line in sync (the dot is warp health only).
  function markAnalyzed(file) {
    if (!file) return;
    const r = rowByFile(file); if (!r || !r.status || r.status.analyzed) return;
    r.status.analyzed = true;
    if (typeof r.status.detail === "string") {
      r.status.detail = r.status.detail.replace(/not analyzed yet$/, "analyzed");
      try { const rowEl = listEl.querySelector(".libRow[data-id=" + CSS.escape(r.id) + "]"); const cell = rowEl && rowEl.querySelector(".cStatus"); if (cell) cell.setAttribute("data-hint", r.status.detail); } catch {}
    }
  }
  // {t:"analyzed"} from any load path flips the row live. Idempotent.
  window.djLibAnalyzed = markAnalyzed;
  // Reset every row to "not analyzed yet" after "Clear analysis cache". One re-render.
  function markAllUnanalyzed() {
    for (const r of rows) { if (r && r.status) { r.status.analyzed = false; if (typeof r.status.detail === "string") r.status.detail = r.status.detail.replace(/analyzed$/, "not analyzed yet"); } }
    try { renderList(); } catch {}
  }
  window.djLibAnalyzedReset = markAllUnanalyzed;
  function onAnalyzeMsg(m) {
    lastRunMsgAt = Date.now();   // feeds the run watchdog (shared with Apply)
    if (m.phase === "queued") {   // pressed while another run holds the app: the server keeps the tracks and starts them when that run ends
      setAnalyzeUI(true);
      if (!act.analyze) actStart("analyze");
      act.analyze = { total: m.total | 0, done: 0, current: "", queued: true };
      syncAct();
      return;
    }
    if (m.phase === "refused") { setAnalyzeUI(false); act.analyze = null; toast(m.msg || "Analyze could not start"); syncAct(); return; }
    if (m.phase === "start" || m.phase === "progress") {
      if (m.cached && m.file) markAnalyzed(m.file);
      const n = (m.done || 0) + (m.skipped || 0) + (m.failed || 0);
      if (!act.analyze) actStart("analyze");
      act.analyze = { total: m.total | 0, done: n, current: m.current || "", waiting: m.state === "waiting", waitSec: m.waitSec | 0, liveDeferred: m.liveDeferred | 0, liveDeferredWhy: m.liveDeferredWhy || "", auto: !!m.auto, cancelling: cancelPending };
      setAnalyzeUI(true);   // after the facts: the button reads the run's kind (a background run keeps "Analyze")
      syncAct();
    } else {   // "done" | "cancelled"
      setAnalyzeUI(false);
      // the run's own rows, re-folded once more: the count line converges even if a push went missing
      if (Array.isArray(m.rows)) for (const u of m.rows) applyLibStatus(u);
      if (m.proposals != null) gridProposals = m.proposals;
      // THE RESULT IS THE PANEL'S line (holds still, has the X); what is still owed and what failed are named here. A background run or an empty cancel ends silently.
      const n = (m.done || 0) + (m.skipped || 0) + (m.failed || 0);
      if (!m.auto && m.total) {
        const bits = [];
        if (m.failed) bits.push(m.failed + " could not be read");
        if (m.liveDeferred | 0) bits.push("Live analyzes " + (m.liveDeferred | 0) + (m.liveDeferredWhy === "live" ? " once it connects" : " when the decks stop"));
        else if (m.stuck | 0) bits.push((m.stuck | 0) + " still not ready, hover the dot for why");   // the server's own reconcile: never a silent "done" over rows that stayed not ready
        const head = m.phase === "cancelled" ? "Stopped - analyzed " + n + " of " + m.total : "Analyzed " + plural(m.total, "track", "tracks");
        setResultLine({ msg: head + (bits.length ? " - " + bits.join(", ") : ""), changed: [], failed: [] });
      }
      act.analyze = null; syncAct();
      apply();                                              // re-syncs the strip too (dots were re-folded live)
      if (m.phase === "done") autoPrepTick();               // the crate's next unprepared track: a track whose Live half was already done has no prep final to tick it
      if (azWS && !gridScanOn) { try { azWS.close(); } catch {} azWS = null; }   // run over -> drop the socket so it isn't receiving ticks while idle
    }
  }
  analyzeBtn.onclick = () => {
    if (analyzeOn && !autoRun()) { cancelRuns(); setAnalyzeUI(true); return; }   // the same one Cancel as the activity line's
    const scope = analyzeScope();
    if (scope && !scope.length) { toast("A stem song gets ready with Add to set (right-click the song)", "hint"); return; }
    analyzeFiles(scope);
  };
  // ONE BUTTON (docs/history/library.md 9): every "make ready" route sends the one verb; the server runs the Live half while nothing plays, then the app half.
  function analyzeFiles(files) {
    azConnect(); azSend(files ? { t: "analyze.tracks", files: files.slice() } : { t: "analyze.tracks" }); lastRunMsgAt = Date.now();
    actStart("analyze"); act.analyze = { total: files ? files.length : 0, done: 0, current: "" }; setAnalyzeUI(true); syncAct();
  }

  // ADD TO SET: the same Live half, keeping the clips in the "DJ Waveforms Library" track.
  function addToSet(files) {
    if (!files || !files.length) return;
    actStart("prep"); act.prep = { pending: true, scope: { total: files.length, add: true } };
    azConnect(); azSend({ t: "prep.disk", files: files.slice(), keep: true }); gridScanOn = true; lastRunMsgAt = Date.now(); syncPrep(); syncAct();
  }
  listEl.addEventListener("click", (e) => { if (e.target.closest(".libEmpty .libCountAll")) setSrc({ kind: "all" }); });   // the empty state's own "N in All"
  countEl.addEventListener("click", (e) => {
    if (e.target.closest(".libCountAll")) { setSrc({ kind: "all" }); return; }   // widen the search to All; the query stays
    if (e.target.closest(".libCountPrep")) { setPrepHidden(null); return; }        // the put-away panel comes back
    if (e.target.closest(".libCountAct") && countPrepFiles.length) analyzeFiles(countPrepFiles);
  });
  // A CRATE ANALYZES ITSELF (docs/history/library.md 9, Settings, default ON): the crate's unprepared disk rows (status.needsPrep) are enqueued ONE FILE
  // AT A TIME, once per session, never while anything plays or another run is on (the runner's idle gate still stands).
  let prepCrate = uiPrefs.get("optPrepCrate") !== "0";
  const optPrepCrate = document.getElementById("optPrepCrate");
  if (optPrepCrate) { const it = document.getElementById("setPrepCrateItem"); if (it) it.hidden = false; optPrepCrate.checked = prepCrate; optPrepCrate.addEventListener("change", () => { prepCrate = optPrepCrate.checked; save("optPrepCrate", prepCrate ? 1 : 0); autoPrepTick(); }); }
  const autoPrepSent = new Set();
  let autoPrepT = null;
  function autoPrepTick() {
    clearTimeout(autoPrepT);
    autoPrepT = setTimeout(() => {
      autoPrepT = null;
      if (!prepCrate || !open || srcSel.kind !== "crate" || gridScanOn || analyzeOn || autoPrepMuted) return;
      if ((window.djPlayingFiles ? window.djPlayingFiles() : []).some(Boolean)) return;
      if (act.live && act.live.known && !act.live.bridge) return;      // Live is not connected: nothing to bank
      const c = crateOf(srcSel.crate); if (!c) return;
      const next = c.files.map((f) => rowById(f)).find((r) => r && r.source === "disk" && r.status && r.status.needsPrep && !diskBlock(r) && !autoPrepSent.has(r.file));
      if (!next) return;
      autoPrepSent.add(next.file);
      analyzeFiles([next.file]);
    }, 1200);   // a beat after the gesture that caused it, so a click-through of crates never fires a run per click
  }

  // ---------- the PREP panel (#libPrep): fixes ready, review decisions, run progress in ONE place; slides away when settled. ----------
  // Apply/Ignore are gated on grid-write capability (body.gridwrite); review "Keep" is store-only and is not.
  const prepEl = $("#libPrep"), prepMsgEl = $("#libPrepMsg"), prepActsEl = $("#libPrepActs"), prepHideEl = $("#libPrepHide");
  let gridScanOn = false, gridProposals = 0, gridPendingDetail = null;   // {fixes, pro, disk, total}: `disk` = fixes with no clip in the set
  let prepCurFile = null;        // the file the runner is rewriting RIGHT NOW (row pulses; drags refused)
  let lastRunMsgAt = 0, lastProbeAt = 0;   // watchdog: a run with no messages for a while probes prep.status
  let prepSig = null;            // last rendered signature: skip identical re-renders (the 1.5 s interval must not rebuild buttons under the cursor)
  // THE X: remembers the WORK shown (four counts), stays away while it only shrinks, returns when it grows or a run reports. Persisted.
  var prepHidden = (() => { try { const v = JSON.parse(uiPrefs.get(LS.prepHide) || "null"); return v && typeof v === "object" ? v : null; } catch { return null; } })();
  function prepWork() {
    return { fix: countRows((r) => r.status && r.status.pendingKind === "fix"), pro: countRows((r) => r.status && r.status.pendingKind === "pro"), check: countRows(needsCheck), cloud: countRows(isCloudRow) };
  }
  function setPrepHidden(w) {
    prepHidden = w;
    if (w) save(LS.prepHide, JSON.stringify(w)); else del(LS.prepHide);
    syncPrep(); syncCount();
  }
  let prepShownAt = 0, prepHideT = 0;   // open timestamp + the pending close: the panel holds open PREP_DWELL_MS (see syncPrep)
  let resultLine = null, resultT = 0;   // { msg, changed:[file], failed:[file] } - what the last run did, with its own Show
  const RESULT_HOLD_MS = 8000;          // a clean result reads and leaves; one with failures waits to be looked at
  function setResultLine(r) {
    clearTimeout(resultT); resultT = 0;
    resultLine = r;
    if (r && !r.failed.length) resultT = setTimeout(() => { resultT = 0; resultLine = null; syncPrep(); }, Math.max(PREP_DWELL_MS, RESULT_HOLD_MS));
  }
  const PREP_DWELL_MS = 1100;    // a sub-second run must still read as a panel that appeared and left
  const countRows = (pred) => rows.reduce((a, r) => a + (pred(r) ? 1 : 0), 0);
  const rowTitle = (r) => (r && (r.title || r.fileName)) || "";
  const plural = (n, one, many) => n + " " + (n === 1 ? one : many);
  // One shape: "<count> <kind of work>", the track named when there is one. Buttons read Show, Fix, Keep.
  function syncPrep() {
    const cap = document.body.classList.contains("gridwrite");   // grid writes need the remote script (tick gw)
    const w = prepWork();
    const nCheck = w.check, nFix = w.fix, nPro = w.pro, nCloud = w.cloud;
    const nPend = nFix + nPro;
    if (attnF && !nPend && !nCheck && !nCloud && !gridScanOn && !analyzeOn) { attnF = false; apply(); return; }   // last row decided -> leave the view
    // put away: stays away while the work only shrinks; new work brings it back (and forgets the hide)
    if (prepHidden && (nFix > prepHidden.fix || nPro > prepHidden.pro || nCheck > prepHidden.check || nCloud > prepHidden.cloud)) { prepHidden = null; del(LS.prepHide); syncCount(); }
    const hidden = !!prepHidden && !resultLine;
    let msg = "", acts = [];                                     // acts: [label, data-act, extra class, data-hint]
    let hint = "";                                               // the line's hover: the long form of a short line
    const showAll = ["Show all tracks", "showall", "", "Show all tracks - leave the prep view"];
    const showThem = ["Show", "show", "", "Show only these tracks, so you can check each one and decide it"];
    const fixBtn = (n) => ["Fix " + n, "fix", "libApplyHot",
      "Fix " + plural(n, "track", "tracks") + " now - writes the detected beatgrid (and the Complex Pro warp mode where it is missing); cues and loops ride along"];
    const keepBtn = (n) => ["Keep " + n, "keep", "",
      "Keep all " + n + " as they are - nothing is written and the prompt stops (a later change to a track proposes again)"];
    // what the line says about the ready bucket, by what is actually in it
    const workLine = () => {
      const bits = [];
      if (nFix) bits.push(plural(nFix, "track needs a grid fix", "tracks need a grid fix"));
      if (nPro) bits.push(nFix ? plural(nPro, "needs the Complex Pro warp mode", "need the Complex Pro warp mode")
        : plural(nPro, "track needs the Complex Pro warp mode", "tracks need the Complex Pro warp mode"));
      let line = bits.join(", ");
      if (nPend === 1) { const only = rows.find(isPendingRow); if (only) line += ': "' + rowTitle(only) + '"'; }
      return line;
    };
    // the fixes whose audio is still in the cloud: named, never pressed - the row's own Download is the next step
    const cloudLine = () => {
      if (nCloud === 1 && !nPend && !nCheck) { const only = rows.find(isCloudRow); if (only) return '1 track needs a grid fix once it is downloaded: "' + rowTitle(only) + '"'; }
      return plural(nCloud, "waits for a download", "wait for a download");
    };
    const checkLine = () => {
      let line = plural(nCheck, "needs a check by ear", "need a check by ear");
      if (nCheck === 1 && !nPend) { const only = rows.find(needsCheck); if (only) line = '1 track needs a check by ear: "' + rowTitle(only) + '"'; }
      return line;
    };
    const CHECK_HINT = "A check by ear: Analyze was not sure of the beatgrid on these tracks, so nothing is written for them. Show lists them; Check on a row puts it on a deck with the grid editor open, Keep leaves it as it is.";
    // a fix with no clip in the open set is written by loading the track into Live for a moment - slow, so say it
    const diskN = () => {
      const d = gridPendingDetail, n = d ? Math.min(d.disk | 0, nFix) : 0;
      return n && cap ? plural(n, "needs a load into Live", "need a load into Live") : "";
    };
    const running = gridScanOn || analyzeOn;   // a run is the activity line's (with its Cancel); here it only holds the buttons that would collide with it
    if (resultLine) {
      msg = resultLine.msg;
      if (resultLine.changed.length) acts.push(["Show " + resultLine.changed.length + " changed", "showchanged", "",
        "Show the tracks this run wrote"]);
      if (resultLine.failed.length) acts.push(["Show " + resultLine.failed.length + " failed", "showfailed", "",
        "Show the tracks this run could not write - each row's Status says why"]);
      if (attnF || resultF) acts.push(showAll);
    } else if ((nPend || nCheck || nCloud) && !hidden) {
      const parts = [];
      if (nPend) parts.push(workLine());
      if (nCheck) parts.push(checkLine());
      if (nCloud) parts.push(cloudLine());
      const dn = diskN(); if (dn) parts.push(dn);
      msg = parts.join(" - ");
      if (nCheck) hint = msg + ". " + CHECK_HINT;
      if (nPend && !cap) hint = (hint || msg) + " Fix appears once Live is connected: the beatgrid is written into Live.";   // no Fix button, and the line says why
      if (!attnF && !resultF) acts.push(showThem);
      if (cap && nPend && !running) acts.push(fixBtn(nPend));
      if (!running) acts.push(keepBtn(nPend + nCheck + nCloud));
      if (attnF || resultF) acts.push(showAll);   // a prep view always keeps its way out on screen
    } else if (resultF || attnF) {
      msg = plural(view.length, "track from the last run", "tracks from the last run");   // the way out stays on screen while a prep view is on
      acts.push(showAll);
    }
    // Show/hide is an ANIMATED collapse (.closed), held open PREP_DWELL_MS; content is only written while there IS a message, so the slide out keeps its line.
    if (msg) {
      if (prepHideT) { clearTimeout(prepHideT); prepHideT = 0; }
      if (prepEl.classList.contains("closed")) { prepEl.classList.remove("closed"); prepShownAt = Date.now(); }
      const sig = msg + "|" + hint + "|" + acts.map((a) => a.join("^")).join("|");
      if (sig !== prepSig) {
        prepSig = sig;
        prepMsgEl.textContent = msg;
        prepMsgEl.dataset.hint = hint || msg;   // the line is one-line-with-ellipsis; hovering it spells the whole thing out in the status bar
        prepActsEl.innerHTML = acts.map((a) =>
          '<button class="libMini' + (a[2] ? " " + a[2] : "") + '" data-act="' + a[1] + '" data-hint="' + esc(a[3]) + '">' + esc(a[0]) + "</button>").join("");
      }
    } else if (!prepHideT && !prepEl.classList.contains("closed")) {
      prepHideT = setTimeout(() => { prepHideT = 0; prepEl.classList.add("closed"); prepSig = null; },
        Math.max(0, PREP_DWELL_MS - (Date.now() - prepShownAt)));
    }
    syncRunDot();
  }
  // Show opens exactly the rows the line counts: scope back to All, chips and search cleared first.
  function enterPrepView(files) {
    keyFilter = ""; bpmMin = bpmMax = null; keySel.value = ""; bpmMinEl.value = ""; bpmMaxEl.value = ""; del(LS.keyF); del(LS.bpmMin); del(LS.bpmMax);
    kindTracks = kindLoops = true; save(LS.kindT, 1); save(LS.kindL, 1); playedF = ""; del(LS.playedF); matchOn = false; playableF = false; stemsF = false;
    searchEl.value = ""; query = ""; syncClear(); syncKind(); syncPlayed(); syncChips();
    resultFiles = new Set(files || []); resultF = !!files; attnF = !files;
    if (srcSel.kind !== "all") setSrc({ kind: "all" }); else apply();
  }
  function startFixRun(files) {
    if (gridScanOn) return;
    resultLine = null;
    azConnect(); azSend(files ? { t: "grid.apply", files } : { t: "grid.apply" });
    gridScanOn = true; lastRunMsgAt = Date.now(); actStart("prep"); act.prep = { pending: true, kind: "apply" }; syncPrep(); syncAct();
  }
  // the X: the result line is read, the work is put away at its current counts, and a prep view is left
  prepHideEl.addEventListener("click", () => {
    clearTimeout(resultT); resultT = 0; resultLine = null;
    if (attnF || resultF) { attnF = false; resultF = false; resultFiles = new Set(); apply(); }
    setPrepHidden(prepWork());
  });
  prepActsEl.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]"); if (!b) return;
    const which = b.dataset.act;   // NOT "act" - that is the module's action state
    if (which === "fix") startFixRun(null);
    else if (which === "show") enterPrepView(null);
    else if (which === "showchanged") { const f = resultLine ? resultLine.changed : []; resultLine = null; enterPrepView(f); }
    else if (which === "showfailed") { const f = resultLine ? resultLine.failed : []; resultLine = null; enterPrepView(f); }
    else if (which === "showall") { attnF = false; resultF = false; resultFiles = new Set(); apply(); }
    // KEEP SENDS THE ROWS IT COUNTS (unscoped, the server keeps review flags on written grids and "Keep" did nothing).
    else if (which === "keep") { const files = rows.filter(needsAttn).map((r) => r.file).filter(Boolean); if (files.length) { azConnect(); azSend({ t: "grid.ignore", files }); } }
  });
  // Run watchdog: > 15 s silent -> reconnect and ask for the snapshot; onPrepStatus restores or clears. False alarms self-heal.
  setInterval(() => {
    syncPrep();
    const now = Date.now();
    if ((gridScanOn || analyzeOn) && now - lastRunMsgAt > 15000 && now - lastProbeAt > 15000) {
      lastProbeAt = now;
      // first silent window probes QUIETLY (a long decode is legal silence); only a second one shows the line
      if (gridScanOn && now - lastRunMsgAt > 30000 && act.prep) { act.prep.lost = true; syncAct(); }
      azConnect(); azSend({ t: "prep.status" });
    }
  }, 1500);
  // the pulsing dot on the in-flight row (renderList also stamps the class so mid-run re-renders keep it)
  function paintPrepping() {
    listEl.querySelectorAll(".libRow.prepping").forEach((el) => { if (el.dataset.id !== prepCurFile) el.classList.remove("prepping"); });
    if (prepCurFile) { const el = listEl.querySelector('.libRow[data-id="' + cssEsc(prepCurFile) + '"]'); if (el) el.classList.add("prepping"); }
  }
  // the final summary line, composed ONLY from the server's buckets (never recomputed client-side)
  function prepSummaryLine(s) {
    const parts = [];
    if (s.applied) parts.push("applied " + s.applied);
    if (s.warped) parts.push("warped " + s.warped + (s.review ? " (" + s.review + " need" + (s.review === 1 ? "s" : "") + " review)" : ""));
    if (s.pro) parts.push("Complex Pro on " + s.pro);
    if (s.prepared) parts.push("analyzed " + s.prepared);
    if (s.added || s.show) parts.push("added " + ((s.added || 0) + (s.show || 0)) + " to the set");
    if (s.skipped) parts.push(s.skipped + " skipped");
    if (s.failed) parts.push(s.failed + " failed");
    if (s.notRun) parts.push(s.notRun + " not run");
    const line = parts.length ? parts.join(", ") : "nothing to do";
    return line.charAt(0).toUpperCase() + line.slice(1);
  }
  function onGridScanMsg(m) {                                    // Apply progress/final from the prep runner (classification rides t:"analyze")
    lastRunMsgAt = Date.now();
    if (m.proposals != null) gridProposals = m.proposals;
    if (m.detail) gridPendingDetail = m.detail;
    if (m.running) {
      gridScanOn = true;
      prepCurFile = m.curFile || null; paintPrepping();
      if (!act.prep) actStart("prep");
      const scope = m.scope || (act.prep && act.prep.scope) || null;   // a re-adopted run may lack it; the press's own stays
      act.prep = { cur: m.cur || "", done: m.done | 0, total: m.total | 0, phase: m.phase || "", waiting: m.state === "waiting", waitSec: m.waitSec | 0, kind: m.kind || "", scope, cancelling: !!m.cancelling || cancelPending };
    } else if (m.applying) {
      // THE RUN IS OVER only on its own final or refusal (decisions broadcast running:false too). A refusal says why in the Library's line.
      gridScanOn = false; if (!analyzeOn) cancelPending = false; prepCurFile = null; paintPrepping(); act.prep = null;
      if (m.refused) toast(m.refused);
      else if (m.summary) {
        const s = m.summary;
        // The bar reports the run with a Show per row set; a toast only when Live went away mid-run.
        const res = Array.isArray(m.results) ? m.results : [];
        const done = res.filter((r) => /^(applied|warped|review|pro|prepared|added|show)$/.test(r.outcome)).map((r) => r.file).filter(Boolean);
        const bad = res.filter((r) => r.outcome === "failed" || r.outcome === "skipped").map((r) => r.file).filter(Boolean);
        const verb = s.applied || s.warped || s.pro || s.review ? "Fixed" : s.added ? "Added" : s.show ? "Prepared" : s.prepared ? "Analyzed" : "Fixed";   // Analyze's Live half and Add to set used to report "Fixed N"
        const noun = s.show ? (done.length === 1 ? " song to the set" : " songs to the set") : (done.length === 1 ? " track" : " tracks");
        const head = m.halted ? "Live stopped responding" : m.cancelled ? "Stopped" : done.length ? verb + " " + done.length + noun : "Nothing to write";
        const tail = [];
        if ((m.halted || m.cancelled) && done.length) tail.push(verb.toLowerCase() + " " + done.length + (m.total > done.length ? " of " + m.total : ""));
        if (bad.length) tail.push(bad.length + " could not be written");
        if (m.halted) tail.push("press Fix when Live is back");
        // Analyze's own Live part reports through Analyze's final (one result per press); a stop or halt still reports here
        const analyzeHalf = m.kind === "prepare" && !(m.scope && m.scope.add);
        if (!analyzeHalf || m.halted || m.cancelled) setResultLine({ msg: head + (tail.length ? " - " + tail.join(", ") : ""), changed: done, failed: bad });
        if (m.halted) toast("Stopped - Live stopped responding after track " + (m.done || 0) + " of " + (m.total || 0) + ". " + prepSummaryLine(s) + " - press Fix when Live is back.", "sticky");
        if (s.added || s.show || m.kind === "show") load(false); else apply();   // "keep in the set": the rows are set rows now (re-list); a pooled song reads Prepared; else re-sync the strip
        if (!m.cancelled && !m.halted) autoPrepTick();           // the crate's next unprepared track, if the run was not stopped on purpose
      }
      if (azWS && !analyzeOn) { try { azWS.close(); } catch {} azWS = null; }
    } else if (m.ignored != null || m.kept != null || m.accepted != null || m.proIgnored != null) {
      // review decisions + bulk Ignore: single-row decisions stay quiet, only a bulk action toasts.
      const total = (m.ignored | 0) + (m.kept | 0) + (m.accepted | 0) + (m.proIgnored | 0);
      if (!total) toast("Nothing changed - these tracks carry no decision to keep; press Show and decide each row");   // a press must always answer
      else if (total > 1) {
        const bits = [];
        if (m.accepted) bits.push(m.accepted + " grid fix" + (m.accepted === 1 ? "" : "es") + " joined the next Fix run");
        if (m.ignored) bits.push(m.ignored + " grid fix" + (m.ignored === 1 ? "" : "es") + " kept as they are");
        if (m.proIgnored) bits.push(m.proIgnored + " Complex Pro suggestion" + (m.proIgnored === 1 ? "" : "s") + " dismissed");
        if (m.kept) bits.push(m.kept + " grid" + (m.kept === 1 ? "" : "s") + " kept as is");
        toast(bits.join(", "), "hint");
      }
      if (azWS && !analyzeOn && !gridScanOn) { try { azWS.close(); } catch {} azWS = null; }   // never under a run still streaming on this socket
    }
    syncPrep(); syncAct();
  }
  // The runner snapshot: re-adopt a running Apply; quiet runs stay quiet. running:false = clear a stuck line.
  function onPrepStatus(m) {
    if (m.running && m.kind === "apply") { onGridScanMsg({ ...m, t: "gridscan", running: true }); return; }
    if (m.proposals != null) gridProposals = m.proposals;
    if (m.detail) gridPendingDetail = m.detail;
    if (!m.running) {
      act.prep = null;
      if (gridScanOn) { gridScanOn = false; if (!analyzeOn) cancelPending = false; prepCurFile = null; paintPrepping(); apply(); }
      // Reset a stuck analyze only after a silent watchdog window AND the server says nothing of Analyze runs (`analyzing`).
      if (analyzeOn && !m.analyzing && Date.now() - lastRunMsgAt > 15000) { setAnalyzeUI(false); act.analyze = null; syncAct(); apply(); }
    }
    syncPrep();
  }
  // Live per-row status/BPM updates ("libstatus", via app.js), batched renders.
  let stFlushT = null;
  window.djLiveCaps = (m) => { liveCaps = m && m.t === "livecaps" ? m : null; if (rows.length) { renderList(); syncCount(); } renderSources(); };
  // The deck name's right-click menu (app.js) offers these crates for the file the deck holds.
  window.djLibCrates = () => crates.map((c) => ({ id: c.id, name: c.name }));
  window.djLibAddToCrate = (file, crateId) => { if (file && crateId) addRowsToCrate(crateId, [rowByFile(file) || rowById(file) || { id: file }]); };
  // ONE row update for a status push and for a run's final reconcile (onAnalyzeMsg): the same fields, the same lookup
  function applyLibStatus(m) {
    if (!m || (!m.file && !m.id)) return null;
    const r = rowByFile(m.file) || rowById(m.id); if (!r) return null;
    if (m.status) r.status = m.status;
    if (Number.isFinite(m.bpm)) r.bpm = m.bpm;
    if (m.key !== undefined) { r.key = m.key; r.keyColor = m.keyColor || null; r.keyAuto = !!m.keyAuto; }   // a detected key landing mid-Analyze fills the cell live
    if (m.noWarp !== undefined) r.noWarp = !!m.noWarp;         // the WARP pad on a deck writes the row's Never auto-warp mark: the checkbox and the hover follow
    forgetHay(r);
    return r;
  }
  window.djLibStatus = (m) => {
    if (!applyLibStatus(m)) return;
    // Under the Ready filter a decided row must LEAVE the view: re-filter (apply), batched at 150 ms.
    if (!stFlushT) stFlushT = setTimeout(() => { stFlushT = null; try { if (attnF || resultF) apply(); else { renderList(); syncCount(); } } catch {} }, 150);   // the count line's "N not ready" reads the same status
  };

  // wheel over the panel scrolls the list, never the waveform zoom (the global window wheel handler)
  panel.addEventListener("wheel", (e) => e.stopPropagation());

  // Resizable columns: a FIXED col changes px 1:1 (the stretch pool reflows); a STRETCH col trades weight with its nearest stretch neighbour.
  // Pointer CAPTURE, so a release outside the window ends the drag. Fixed cols have a CEILING (no horizontal scroll: a too-wide col hides handles).
  const colPxNow = (k) => { const el = headEl.querySelector('.libCol[data-k="' + k + '"]'); return el ? el.getBoundingClientRect().width : (colW[k] || colWt[k] || 60); };
  let rz = null;
  const endRz = () => {
    if (!rz) return;
    rz.el.classList.remove("dragging");
    if (rz.stretch) saveColWt(); else saveColW();
    rz = null; document.body.style.cursor = ""; document.body.style.userSelect = "";
  };
  headEl.addEventListener("pointerdown", (e) => {
    const h = e.target.closest(".libColRz"); if (!h || e.button !== 0) return;
    const k = h.dataset.k, vis = visCols();
    if (vis.length && vis[vis.length - 1].key === k) return;   // last column has nothing to its right to resize against
    e.preventDefault(); h.classList.add("dragging");
    if (STRETCH.has(k)) {
      const vs = vis.filter((c) => STRETCH.has(c.key)), i = vs.findIndex((c) => c.key === k);
      const partner = vs[i + 1] || vs[i - 1];                  // neighbour to give/take width
      if (!partner) { rz = null; h.classList.remove("dragging"); return; }   // only one stretch col -> nothing to splitter against
      const pxSum = vs.reduce((a, c) => a + colPxNow(c.key), 0);
      const wtSum = vs.reduce((a, c) => a + Math.max(1, colWt[c.key]), 0);
      const s = wtSum / Math.max(1, pxSum);                    // weight units per px -> keeps the drag ~1:1 even though widths are fr
      rz = { k, pk: partner.key, x: e.clientX, wK: colWt[k], wP: colWt[partner.key], s, el: h, stretch: true };
    } else {
      // ceiling = panel width minus every other column's floor, so every handle stays reachable.
      const others = vis.reduce((a, c) => a + (c.key === k ? 0 : (STRETCH.has(c.key) ? (MINW[c.key] || 60) : colPxNow(c.key))), 0);
      const max = Math.max(MINW[k] || 36, headEl.clientWidth - others - 24);
      rz = { k, x: e.clientX, w: colW[k] || DEF_W[k], max, el: h, stretch: false };
    }
    try { h.setPointerCapture(e.pointerId); } catch {}
    document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none";
  });
  headEl.addEventListener("pointermove", (e) => {
    if (!rz) return;
    if (!(e.buttons & 1)) { endRz(); return; }
    const dx = e.clientX - rz.x;
    if (rz.stretch) {
      let dW = dx * rz.s;
      const minK = (MINW[rz.k] || 60) * rz.s, minP = (MINW[rz.pk] || 60) * rz.s;
      dW = clamp(dW, -(rz.wK - minK), (rz.wP - minP));        // neither column drops below its floor
      colWt[rz.k] = rz.wK + dW; colWt[rz.pk] = rz.wP - dW;    // pair sum is constant -> all other columns hold still
    } else {
      colW[rz.k] = clamp(Math.round(rz.w + dx), MINW[rz.k] || 36, rz.max);
    }
    setCols();
  });
  headEl.addEventListener("pointerup", endRz);
  headEl.addEventListener("pointercancel", endRz);

  // ---------- reorder COLUMNS: drag a header onto another (grey vertical line marks the spot) ----------
  let dragCol = null, colTo = -1;
  const colLine = document.createElement("div"); colLine.id = "libColLine"; colLine.style.display = "none";
  headEl.appendChild(colLine);
  const endColDrag = () => { dragCol = null; colTo = -1; colLine.style.display = "none"; };
  headEl.addEventListener("dragstart", (e) => {
    if (e.target.closest(".libColRz")) { e.preventDefault(); return; }   // grabbing the resize divider, not reordering
    const col = e.target.closest(".libCol"); if (!col) return;
    dragCol = col.dataset.k;
    if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", dragCol); } catch {} }
  });
  headEl.addEventListener("dragover", (e) => {
    if (!dragCol) return; e.preventDefault();
    if (!colLine.isConnected) headEl.appendChild(colLine);   // renderHead wiped it; re-attach
    const cols = [...headEl.querySelectorAll(".libCol")];
    let idx = cols.length;
    for (let i = 0; i < cols.length; i++) { const r = cols[i].getBoundingClientRect(); if (e.clientX < r.left + r.width / 2) { idx = i; break; } }
    colTo = idx;
    const hr = headEl.getBoundingClientRect();
    const x = idx >= cols.length ? cols[cols.length - 1].getBoundingClientRect().right - hr.left : cols[idx].getBoundingClientRect().left - hr.left;
    colLine.style.left = x + "px"; colLine.style.display = "block";
  });
  headEl.addEventListener("drop", (e) => {
    if (!dragCol) return; e.preventDefault();
    const visKeys = visCols().map((c) => c.key);
    const from = visKeys.indexOf(dragCol);
    if (colTo !== from && colTo !== from + 1) {                  // not a drop-in-place
      const afterKey = colTo < visKeys.length ? visKeys[colTo] : null;
      const arr = colOrder.filter((k) => k !== dragCol);
      const at = afterKey == null ? arr.length : (arr.indexOf(afterKey) < 0 ? arr.length : arr.indexOf(afterKey));
      arr.splice(at, 0, dragCol);
      colOrder = arr; saveColOrder();
      setCols(); renderHead(); renderList();
    }
    endColDrag();
  });
  headEl.addEventListener("dragend", endColDrag);

  // FLIP: smoothly slide rows from their old positions to new ones after `mutate` re-renders the list.
  function flipRows(mutate) {
    const before = new Map();
    listEl.querySelectorAll(".libRow").forEach((el) => before.set(el.dataset.id, el.getBoundingClientRect().top));
    mutate();
    const moved = [];
    listEl.querySelectorAll(".libRow").forEach((el) => {
      const o = before.get(el.dataset.id); if (o == null) return;
      const dy = o - el.getBoundingClientRect().top;
      if (dy) { el.style.transform = "translateY(" + dy + "px)"; el.style.transition = "none"; moved.push(el); }
    });
    if (!moved.length) return;
    requestAnimationFrame(() => moved.forEach((el) => { el.style.transition = "transform .19s cubic-bezier(.25,.9,.3,1)"; el.style.transform = ""; }));
    setTimeout(() => moved.forEach((el) => { el.style.transition = ""; }), 240);
  }

  // ---------- context menus (clean rounded popup; right-click header = columns, row = load-to-deck) ----------
  let menuEl = null, menuDetach = null, menuKeyOff = null, menuNav = null;   // menuNav = {rows,idx,...} while a menu has keyboard/encoder-navigable rows
  function closeMenu() {
    if (!menuEl) return;
    menuEl.remove(); menuEl = null; menuNav = null;
    if (menuDetach) { menuDetach(); menuDetach = null; }
    if (menuKeyOff) { menuKeyOff(); menuKeyOff = null; }
  }
  // ---------- driving an open menu from the browse encoder (docs/midi.md) ----------
  // Sensitivity in ENCODER TICKS: MENU_NAV_TICKS detents per item; MENU_NAV_MS floors the accelerating case (5 ticks per message at 111 msg/s).
  // THE CARRY IS DROPPED ON A FRESH GESTURE (quiet MENU_NAV_IDLE_MS, or a direction change): a floor-blocked step keeps its carry, and a banked
  // carry let the stray tick at the push move the highlight onto the wrong deck. Three ticks: this is the last step of a load.
  // BUTTONS ARE NOT DETENTS: library.select.prev/next from a key or pad steps ONE item per press.
  const MENU_NAV_TICKS = 3, MENU_NAV_MS = 180, MENU_NAV_IDLE_MS = 250;
  function paintNav() {
    if (!menuNav) return;
    menuNav.rows.forEach((r, i) => r.el.classList.toggle("navsel", i === menuNav.idx));
    // NO scrollIntoView: on a fixed popup it makes the view behind lurch
    const r = menuNav.rows[menuNav.idx];
    if (r && r.hint) toast(r.hint, "hint");   // no pointer = no hover, so the row's own hint has to be pushed
  }
  function menuNavStep(dir, ticks, btn) {
    if (!menuNav) return false;
    if (btn) return menuNavMove(dir < 0 ? -1 : 1);                // a press is one item, whatever the encoder law says
    const now = performance.now();
    const t = isFinite(ticks) && ticks ? ticks : (dir < 0 ? -1 : 1);
    // Fresh gesture: seed TWO TICKS SHORT of an item (one tick must never be enough). Seed and MENU_NAV_TICKS are coupled.
    if (now - menuNav.tickAt > MENU_NAV_IDLE_MS || (menuNav.dir && (t > 0) !== (menuNav.dir > 0)))
      menuNav.acc = (t > 0 ? 1 : -1) * (MENU_NAV_TICKS - 2);
    menuNav.tickAt = now; menuNav.dir = t > 0 ? 1 : -1;
    menuNav.acc += t;
    if (Math.abs(menuNav.acc) < MENU_NAV_TICKS) return true;      // consumed (the menu owns the control), not enough travel yet
    if (now - menuNav.at < MENU_NAV_MS) return true;              // ... and never faster than the floor
    menuNav.at = now;
    const step = menuNav.acc > 0 ? 1 : -1;
    menuNav.acc = 0;
    return menuNavMove(step);
  }
  // One item, also from idx -1 (a pointer-opened menu starts unpainted; the first arrow enters from the near end).
  function menuNavMove(step) {
    if (!menuNav) return false;
    const from = menuNav.idx >= 0 ? menuNav.idx : (step < 0 ? menuNav.rows.length : -1);
    return menuNavTo(from + step);
  }
  function menuNavTo(i) { if (!menuNav) return false; menuNav.idx = clamp(i, 0, menuNav.rows.length - 1); paintNav(); return true; }
  function menuNavConfirm() {
    if (!menuNav || menuNav.idx < 0) return false;
    const r = menuNav.rows[menuNav.idx];
    if (r && r.keep) { r.el.click(); return true; }   // a checkbox row toggles in place - that menu is a list of switches, not a choice, so it stays up
    closeMenu();                       // close FIRST: the action may open the next menu in the chain
    if (r && r.onClick) r.onClick();
    return true;
  }
  // THE QUESTION (docs/history/library.md 9): opts.head = {icon, title, line} makes a menu a question: an icon and a title, one grey line at most,
  // the answers as rows, Cancel last. opts.deck = the deck it is about: it opens in the middle of that deck's waveform lane, from the
  // mouse, a key or a controller alike. A question stays up while the DJ looks at Live or the window re-fits.
  const ASK_ICONS = {
    wave: '<path d="M2 13a2 2 0 0 0 2-2V7a2 2 0 0 1 4 0v13a2 2 0 0 0 4 0V4a2 2 0 0 1 4 0v13a2 2 0 0 0 4 0v-4a2 2 0 0 1 2-2"/>',
    layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
    track: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    cloud: '<path d="M12 13v8l-4-4"/><path d="m12 21 4-4"/><path d="M4.393 15.269A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.436 8.284"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  };
  const askOnDeck = (deckIdx, head, answers) => showMenu(Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2), answers, { nav: true, center: true, head, deck: deckIdx });
  // items: {label, header?, sep?, disabled?, checkbox?, checked?, onToggle?, onClick?, navDefault?}
  // opts.center: (x,y) is the menu's middle. opts.nav: also claims the browse ENCODER and load buttons, opens on navDefault.
  // opts.deckPick: rows name decks, so a numbered load pad answers by number. opts.head / opts.deck: a question (above).
  function showMenu(x, y, items, opts) {
    closeMenu();
    const head = opts && opts.head;
    // A CONTROLLER-RAISED MENU MUST HAVE A WAY OUT ON THE CONTROLLER: every opts.nav menu gets Cancel, LAST (behind a separator in a
    // menu, straight after the answers in a question), never disabled. Both answer paths close before onClick, so an empty onClick is the whole action.
    if (opts && opts.nav) items = items.concat([...(head ? [] : [{ sep: true }]), { label: "Cancel", hint: head ? "Cancel - nothing changes" : "Close this menu without loading", onClick: () => {} }]);
    const navRows = [];
    menuEl = document.createElement("div"); menuEl.className = "libMenu" + (head ? " libAskPop" : "");
    if (head) {
      const h = document.createElement("div"); h.className = "libAskHead";
      h.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + (ASK_ICONS[head.icon] || "") + '</svg><div><div class="libAskTitle"></div><div class="libAskLine"></div></div>';
      h.querySelector(".libAskTitle").textContent = head.title;
      const ln = h.querySelector(".libAskLine"); if (head.line) ln.textContent = head.line; else ln.remove();
      const sep = document.createElement("div"); sep.className = "libMenuSep";
      menuEl.append(h, sep);
    }
    const anyChk = items.some((i) => i.checkbox);   // a menu with ticks gives every row the slot, so labels line up
    for (const it of items) {
      if (it.sep) { const s = document.createElement("div"); s.className = "libMenuSep"; menuEl.appendChild(s); continue; }
      const el = document.createElement("div");
      el.className = "libMenuItem" + (it.disabled ? " disabled" : "") + (it.header ? " header" : "");
      if (it.checkbox) {
        el.innerHTML = '<span class="libMenuChk"></span><span class="libMenuLbl"></span>';
        el.querySelector(".libMenuLbl").textContent = it.label;
        const chk = el.querySelector(".libMenuChk");
        const paint = (on) => { chk.innerHTML = on ? CHECK_SVG : ""; };
        paint(it.checked);
        if (!it.disabled) el.addEventListener("click", () => { const on = !chk.firstChild; paint(on); it.onToggle && it.onToggle(on); });
      } else {
        if (anyChk && !it.header) { el.innerHTML = '<span class="libMenuChk"></span><span class="libMenuLbl"></span>'; el.querySelector(".libMenuLbl").textContent = it.label; }
        else el.textContent = it.label;
        if (!it.disabled && !it.header && it.onClick) el.addEventListener("click", () => { closeMenu(); it.onClick(); });
      }
      if (it.hint) el.dataset.hint = it.hint;   // rides the app-wide data-hint status-bar pattern (document-level delegation)
      // NAV ROWS are collected for EVERY menu (arrows + Enter answer any popup); only opts.nav takes the encoder.
      if (!it.sep && !it.header && !it.disabled && (it.onClick || (it.checkbox && it.onToggle))) {
        if (it.navDefault) el.dataset.navDefault = "1";
        // the pointer moves the highlight too, so mouse and encoder never disagree about where "here" is
        el.addEventListener("mouseenter", () => {
          if (!menuNav || !menuNav.moved) return;          // only once the pointer really MOVED (a centred menu opens under a resting cursor)
          if (!menuNav.enc && menuNav.idx < 0) return;     // a pointer-opened menu nobody arrowed through: CSS :hover says where "here" is
          const i = menuNav.rows.findIndex((r) => r.el === el); if (i >= 0) { menuNav.idx = i; paintNav(); }
        });
        navRows.push({ el, onClick: it.onClick, keep: !!it.checkbox, hint: it.hint || "" });
      }
      menuEl.appendChild(el);
    }
    document.body.appendChild(menuEl);
    const pop = menuEl;
    const place = () => {
      const mw = pop.offsetWidth, mh = pop.offsetHeight, box = opts && opts.deck != null && window.djLaneBox ? window.djLaneBox(opts.deck) : null;
      let px = box ? box.x + box.w / 2 : x, py = box ? box.y + box.h / 2 : y;   // a deck not on screen: the window's middle
      if (box || (opts && opts.center)) { px -= mw / 2; py -= mh / 2; }
      pop.style.left = Math.round(Math.max(6, Math.min(px, window.innerWidth - mw - 6))) + "px";
      pop.style.top = Math.round(Math.max(6, Math.min(py, window.innerHeight - mh - 6))) + "px";
    };
    place();
    if (head) {
      const detach = window.djPopoverDismiss(pop, closeMenu, { stay: true });
      window.addEventListener("resize", place);
      menuDetach = () => { detach(); window.removeEventListener("resize", place); };
    } else menuDetach = window.djPopoverDismiss(pop, closeMenu, { scrollEl: listEl });
    if (navRows.length) {
      const enc = !!(opts && opts.nav);
      const d = navRows.findIndex((r) => r.el.dataset.navDefault);   // open ON the most likely answer, not on row 1
      menuNav = { rows: navRows, idx: d >= 0 ? d : (enc ? 0 : -1), at: 0, tickAt: 0, acc: 0, dir: 0, moved: false, enc, deckPick: !!(opts && opts.deckPick) };
      const onMove = () => { if (menuNav) menuNav.moved = true; window.removeEventListener("mousemove", onMove, true); };
      window.addEventListener("mousemove", onMove, true);
      paintNav();
      // KEYBOARD: arrows move, Enter/Space answers, Home/End jump (capture phase). Mapped keys arrive via the MIDI module's relay (btn set).
      const onKey = (e) => {
        if (!menuNav) return;
        if (e.ctrlKey || e.altKey || e.metaKey) return;   // a modified arrow is somebody else's shortcut, not menu travel
        // A CONTROLLER-raised menu takes the keys wherever focus is (library.search leaves it in the field); a POINTER-raised one does not (typing is sacred).
        if (!menuNav.enc && window.djTypingTarget(e.target)) return;
        let hit = true;
        if (e.key === "ArrowDown") menuNavMove(1);
        else if (e.key === "ArrowUp") menuNavMove(-1);
        else if (e.key === "Home") menuNavTo(0);
        else if (e.key === "End") menuNavTo(menuNav.rows.length - 1);
        else if (e.key === "Enter" || e.key === " ") hit = menuNavConfirm();
        else hit = false;
        if (hit) { e.preventDefault(); e.stopPropagation(); }
      };
      document.addEventListener("keydown", onKey, true);
      menuKeyOff = () => document.removeEventListener("keydown", onKey, true);
    }
  }

  // right-click the header (or the toolbar's Columns button) -> toggle which columns are shown (Title is pinned)
  $("#libColsBtn").onclick = (e) => { const r = e.currentTarget.getBoundingClientRect(); columnsMenu(r.left, r.bottom + 4); };
  headEl.addEventListener("contextmenu", (e) => { e.preventDefault(); columnsMenu(e.clientX, e.clientY); });
  function columnsMenu(x, y) {
    const items = COLS.filter((c) => c.key !== "order" || hasOrder()).map((c) => ({
      checkbox: true, checked: colVis[c.key], disabled: c.key === "title",
      label: c.key === "order" ? "#  (position)" : c.label,
      onToggle: (on) => { colVis[c.key] = c.key === "title" ? true : on; saveColVis(); setCols(); apply(); },   // setCols FIRST: a newly shown column must not auto-flow onto an implicit 2nd row
    }));
    showMenu(x, y, items);
  }

  // ================= DOWNLOAD FOR CLOUD PLACEHOLDERS (docs/history/library.md 9, cloud-download.js) =================
  // DATALESS rows: the server asks the OS; the row shows elapsed time + size (no progress exists) and fills in on arrival. A Dropbox classic STUB has
  // no request: hint + Reveal. Row menu, folder "Download folder" (confirm), and drop: parked deck = Download and load, playing deck = Download only.
  const DOWNLOAD_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>';
  const fmtBytes = (n) => (!(n >= 0) ? "" : n >= 1e9 ? (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " KB");
  const fmtSec = (s) => { s = Math.max(0, s | 0); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
  const dl = new Map();          // file -> { sizeBytes, elapsedSec } while it downloads
  const dlThenLoad = new Map();  // file -> { deck, fire } for "Download and load"
  const dlTitle = (id) => { const r = rowById(id); return (r && (r.title || r.fileName)) || String(id).split(/[\\/]/).pop(); };
  async function startDownloads(files, then) {
    if (!files.length) return;
    if (then) dlThenLoad.set(files[0], then);
    actStart("download");
    try {
      const r = await fetch("/api/library/download", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: files }) });
      const d = await r.json();
      if (d.error) { toast(d.error); return; }
      for (const f of d.queued || []) if (!dl.has(f)) dl.set(f, { sizeBytes: (rowById(f) || {}).sizeBytes || 0, elapsedSec: 0 });
      if ((d.skipped || []).length && !(d.queued || []).length && !(d.ready || []).length) toast(d.skipped[0].reason);
      renderList(); syncAct();
      for (const f of d.ready || []) dlLanded(f, false);   // the file is already here and the row was stale: same landing path, so a Download and load still loads
    } catch { toast("Could not start the download"); }
  }
  window.djLibDl = (m) => {
    if (!m || !m.file) return;
    if (m.state === "downloading") { dl.set(m.file, { sizeBytes: m.sizeBytes || 0, elapsedSec: m.elapsedSec | 0, left: m.left | 0 }); paintDl(m.file); syncAct(); return; }
    dl.delete(m.file); paintDl(m.file);
    if (m.state === "failed") { toast(m.msg || "Download failed"); dlThenLoad.delete(m.file); syncAct(); return; }
    dlLanded(m.file, true);
  };
  // RECONNECTED: a download or scan may have ended with the old server: marks go and the list reloads.
  window.djLibReconnect = () => {
    if (dl.size) { const was = [...dl.keys()]; dl.clear(); for (const f of was) paintDl(f); }
    if (loadedOnce) load(false);
    syncAct();
  };
  // THE LANDING PATH: re-stat NOW, then load if asked. The load never depends on the row flipping (the server re-stats); a row not refreshed loses its online marks.
  function dlLanded(file, arrived) {
    const then = dlThenLoad.get(file); dlThenLoad.delete(file);
    const finish = (tracks) => {
      for (const t of tracks) { const i = rows.findIndex((x) => x.id === t.id), j = extraRows.findIndex((x) => x.id === t.id); if (i >= 0) rows[i] = t; else if (j >= 0) extraRows[j] = t; else if (!t.isLoop && !t.folderOnly) rows.push(t); }
      const row = rowById(file) || (then && then.row) || null;
      if (row && row.avail === "online") { row.avail = "ok"; row.cloud = null; }   // it is on disk: never leave the row saying otherwise, or hand loadToDeck a row that re-opens Download
      apply();
      act.note = `${dlTitle(file)} is ${arrived ? "on this computer now" : "already on this computer"}`; syncAct();
      if (then && row) loadToDeck(then.deck, row, then.fire !== false, null, then.opts || null);   // Download and load: the normal load, with the usual question if it cannot sync
      else if (!then) toast(`"${dlTitle(file)}" is ${arrived ? "on this computer now" : "already on this computer"}`, "hint");   // a Download on a row that was only stale still answers: the row fills in AND says so
    };
    fetch("/api/library/restat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [file], all: true }) })
      .then((r) => r.json()).then((d) => finish(d.tracks || [])).catch(() => finish([]));
  }
  function paintDl(file) {
    const el = listEl.querySelector('.libRow[data-id="' + cssEsc(file) + '"] .cStatus'); if (!el) return;
    const r = rowById(file); if (r) el.outerHTML = statusCell(r);
  }
  // FIND (docs/history/library.md 9): an exact or fingerprint match is re-keyed at once; a same name + size only on the user's word
  const postJson = (u, b) => fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  async function applyFound(list) {
    let n = 0;
    for (const f of list) { try { if ((await postJson("/api/library/find/apply", { id: f.id, file: f.file })).ok) n++; } catch {} }
    if (n) { await load(); loadExtraRows(); }
    return n;
  }
  async function findRows(targets, at) {
    let d; try { d = await (await postJson("/api/library/find", { ids: targets.map((r) => r.id) })).json(); } catch { toast("Could not look for the file"); return; }
    const found = d.found || [], sure = found.filter((f) => f.how !== "suggest"), maybe = found.filter((f) => f.how === "suggest");
    if (!found.length) { toast(targets.length > 1 ? "No copy of these files in your folders" : "No copy of this file in your folders"); return; }
    if (sure.length) { const n = await applyFound(sure); if (n) toast(n === 1 ? `Found "${sure[0].file.split(/[\\/]/).pop().replace(/\.[^.]+$/, "")}" in ${sure[0].placeName}` : `Found ${n} tracks`, "hint"); }
    if (maybe.length > 1 || (maybe.length === 1 && !at)) { toast(`${maybe.length} possible match${maybe.length > 1 ? "es" : ""} by name and size - Find the tracks one at a time to use one`, "hint"); return; }
    if (maybe.length === 1) {
      const f = maybe[0];
      showMenu(at.x, at.y, [
        { label: "Use it", navDefault: true, hint: "Use it - the missing file's edits, played mark, colour and crate slots move onto this one", onClick: () => applyFound([f]) }],
        { nav: true, head: { icon: "search", title: "Use this file?", line: `Same name and size, in ${f.placeName}.` } });
    }
  }
  async function findLostIn(pid, rel) {
    let d; try { d = await (await postJson("/api/library/find", { place: pid, rel })).json(); } catch { toast("Could not look for lost tracks"); return; }
    if (!d.lost) { toast("No lost tracks under this folder", "hint"); return; }
    const n = await applyFound((d.found || []).filter((f) => f.how !== "suggest"));
    toast(`Found ${n} of ${d.lost} lost track${d.lost === 1 ? "" : "s"}`, "hint");
  }
  async function downloadFolder(pid, rel, node) {
    let plan; try { plan = await (await fetch("/api/library/download/folder", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ place: pid, rel, dry: true }) })).json(); } catch { toast("Could not read the folder"); return; }
    if (!plan || !plan.count) { toast(plan && plan.stubs ? "Dropbox keeps these files in the cloud - Reveal in Finder, then Make available offline" : "Nothing to download here"); return; }
    const r = node.getBoundingClientRect();
    showMenu(r.right + 4, r.top, [
      { label: "Download", navDefault: true, hint: `Download - ask the cloud client for all ${fmtN(plan.count)} files, one at a time; each row fills in as it lands`, onClick: async () => {
        actStart("download");
        try { const d = await (await fetch("/api/library/download/folder", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ place: pid, rel }) })).json(); for (const f of d.queued || []) if (!dl.has(f)) dl.set(f, { sizeBytes: 0, elapsedSec: 0 }); renderList(); syncAct(); } catch { toast("Could not start the download"); }
      } },
    ], { nav: true, head: { icon: "cloud", title: `Download ${fmtN(plan.count)} file${plan.count === 1 ? "" : "s"}?`,
      line: fmtBytes(plan.bytes) + (plan.stubs ? `; ${fmtN(plan.stubs)} Dropbox stub${plan.stubs === 1 ? "" : "s"} cannot be fetched.` : ".") } });
  }

  // Right-click a row -> the load menu; inside a multi-selection it stays (bulk played marks), outside it re-anchors.
  // A song's menu: stem decks with a track per stem (others greyed with the reason), stems shown or folded, Add to set / Remove from set.
  function songMenu(row, targets, at) {
    const items = [], n = deckCount(), stemN = window.djDeckStemN ? window.djDeckStemN() : [];
    if (row.refused) { items.push({ label: "Not a song", disabled: true, hint: "Not a song - " + row.refused }); if (targets.length === 1 && window.djDesktop && window.djDesktop.reveal) { items.push({ sep: true }); items.push({ label: window.djDesktop.platform === "win32" ? "Reveal in Explorer" : "Reveal in Finder", hint: "Reveal - show the Live set file", onClick: () => window.djDesktop.reveal(row.id.slice(5)) }); } return items; }
    for (let i = 0; i < n; i++) {   // a plain deck and a made deck short of tracks load through the prompt; only a deck of the DJ's own stem tracks is greyed
      const info = window.djStemDeckInfo ? window.djStemDeckInfo(i) : null;
      const why = stemN[i] && stemN[i] < row.stemN && !(info && info.made) ? "Deck " + (i + 1) + " plays the " + stemN[i] + " tracks of \"" + ((info && info.parent) || "its fader") + "\" - this song has " + row.stemN + " stems" : null;
      const ask = !stemN[i] ? "Deck " + (i + 1) + " is a plain deck - it becomes a stem deck of " + row.stemN + " first (asks)" : stemN[i] < row.stemN ? "Deck " + (i + 1) + " has " + stemN[i] + " stem tracks - it grows to " + row.stemN + " first (asks)" : null;
      items.push({ label: "Load on Deck " + (i + 1), disabled: !!why || targets.length > 1, hint: why || ask || undefined, onClick: () => loadToDeck(i, row, true, at) });
    }
    items.push({ sep: true });
    items.push({ label: songOpen.has(row.id) ? "Hide stems" : "Show stems", onClick: () => toggleSong(row.id) });
    items.push({ sep: true });
    const prep = targets.filter((r) => !r.prepared && !(r.status && r.status.missing)), done = targets.filter((r) => r.prepared);
    const cnt = (a) => (a.length > 1 ? " " + a.length + " songs" : "");
    items.push({ label: "Add to set" + cnt(prep), disabled: !prep.length, hint: prep.length ? "Add to set - the stems go once into the app's own tracks at the end of the set (DJ Waveforms Library 1 and on, muted), while nothing plays (Live analyzes each file there, a few seconds a song); from then on the song loads onto a deck as a copy, in a blink, and the saved set keeps it" : "Already in the set - it loads as a copy of the clips in the app's tracks", onClick: () => songsPrep(prep, true) });
    if (done.length) items.push({ label: "Remove from set" + cnt(done), hint: "Remove from set - its clips leave the app's tracks (tracks left empty leave the set); it still loads from its files", onClick: () => songsPrep(done, false) });
    if (targets.length === 1 && row.songSrc === "als" && window.djDesktop && window.djDesktop.reveal) { items.push({ sep: true }); items.push({ label: window.djDesktop.platform === "win32" ? "Reveal in Explorer" : "Reveal in Finder", hint: "Reveal - show the song's Live set file", onClick: () => window.djDesktop.reveal(row.fileName && row.id.startsWith("song:") ? row.id.slice(5) : row.file) }); }
    return items;
  }
  listEl.addEventListener("contextmenu", (e) => {
    const rowEl = e.target.closest(".libRow"); if (!rowEl) return;
    e.preventDefault();
    const row = rowById(rowEl.dataset.id); if (!row) return;   // placeholders and samples live in extraRows
    clearTimeout(collapseT); collapseT = null;
    if (!selIds.has(row.id)) selectOnly(row.id);
    else { selId = row.id; selAnchor = row.id; paintSel(); }
    const targets = selIds.size > 1 ? selView() : [row];
    const items = [];
    // ONLINE ONLY: nothing to work on, so the menu offers only the download and the cloud client. A GHOST (crate member gone): find it or remove it.
    if (targets.every((r) => r.ghost)) {
      const cnt = targets.length > 1 ? targets.length + " " : "";
      items.push({ label: "Find" + (cnt ? " " + targets.length + " tracks" : ""), navDefault: true, hint: "Find - look for the file in every folder you added, by size and date; its edits and crate slots follow it", onClick: () => findRows(targets, { x: e.clientX, y: e.clientY }) });
      if (srcSel.kind === "crate") items.push({ label: "Remove " + cnt + "from crate", onClick: () => crateOp("removefiles", { id: srcSel.crate, files: targets.map((r) => r.id) }) });
      showMenu(e.clientX, e.clientY, items, { nav: true });
      return;
    }
    if (targets.every((r) => r.avail === "online")) {
      const nD = targets.filter((r) => r.cloud === "dataless").length;
      items.push({ header: true, label: targets.length > 1 ? `${targets.length} tracks - online only` : `Online only${row.sizeBytes ? ` (${fmtBytes(row.sizeBytes)})` : ""}` });
      if (nD) items.push({ label: nD > 1 ? `Download ${nD} tracks` : "Download", navDefault: true, hint: `Download - ask the cloud client for the file${nD > 1 ? "s, one at a time" : ""}; the row fills in when it lands`, onClick: () => startDownloads(targets.filter((r) => r.cloud === "dataless").map((r) => r.id)) });
      else items.push({ label: "Download", disabled: true, hint: "Dropbox keeps this file in the cloud and takes no request from another app - Reveal in Finder, then Dropbox's Make available offline; the row fills in by itself when it lands" });
      if (targets.length === 1 && window.djDesktop && window.djDesktop.reveal) items.push({ label: window.djDesktop.platform === "win32" ? "Reveal in Explorer" : "Reveal in Finder", hint: "Reveal - show the file in " + (window.djDesktop.platform === "win32" ? "Explorer" : "Finder") + ", where the cloud client's own menu can make it available offline", onClick: () => window.djDesktop.reveal(row.file) });
      showMenu(e.clientX, e.clientY, items, { nav: true });
      return;
    }
    if (targets.some((r) => r.kind === "stem")) return;
    if (targets.every(isSong)) { showMenu(e.clientX, e.clientY, songMenu(row, targets, { x: e.clientX, y: e.clientY }), { nav: true }); return; }
    const n = deckCount();
    const menuAt = { x: e.clientX, y: e.clientY };   // an unwarped row's load pops its play-unwarped/warp choice where the menu was
    const rowBlock = diskBlock(row);
    for (let i = 0; i < n; i++) items.push({ label: "Load on Deck " + (i + 1), disabled: !!rowBlock, hint: rowBlock || undefined, onClick: () => loadToDeck(i, row, true, menuAt) });
    items.push({ sep: true });
    // NEVER AUTO-WARP (per row or selection): a marked file always loads as it is; shown in the Status hover.
    { const allOn = targets.every((t) => t.noWarp), cnt = targets.length > 1 ? targets.length + " tracks" : "";
      items.push({ label: "Never auto-warp" + (cnt ? " " + cnt : ""), checkbox: true, checked: allOn,
        hint: "Never auto-warp - every load plays this track as it is (ambient, beatless): no detection, no beatgrid, it will not sync; untick to let a load warp it again",
        onToggle: (on) => setNoWarpRows(targets, on) }); }
    items.push({ sep: true });
    if (targets.length > 1) {
      items.push({ label: "Mark " + targets.length + " as played", onClick: () => setPlayedRows(targets, true) });
      items.push({ label: "Mark " + targets.length + " as unplayed", onClick: () => setPlayedRows(targets, false) });
    } else {
      items.push({ label: played.has(row.id) ? "Mark as unplayed" : "Mark as played", onClick: () => setPlayedRow(row, !played.has(row.id)) });
    }
    items.push({ label: "Clear all played", disabled: !played.size, onClick: clearAllPlayed });
    // CRATES (docs/library.md 6): add the selection to any crate (or a new one, named at the New crate node); inside a crate, remove
    items.push({ sep: true });
    const nT = targets.length, cnt = nT > 1 ? nT + " " : "";
    for (const c of crates) items.push({ label: "Add " + (cnt || "") + "to crate: " + c.name, onClick: () => addRowsToCrate(c.id, targets) });
    items.push({ label: "Add " + cnt + "to new crate...", hint: "New crate - name it in the sources column; the selection goes in", onClick: () => {
      newCrateInput(async (name) => { const d = await crateOp("", { name, files: targets.map((r) => r.id) }); if (d && d.crate) toast(`Added ${d.crate.files.length} to ${d.crate.name}`, "hint"); });
    } });
    if (srcSel.kind === "crate") items.push({ label: "Remove " + cnt + "from crate", onClick: () => crateOp("removefiles", { id: srcSel.crate, files: targets.map((r) => r.id) }) });
    // CLOUD placeholders: Download for the dataless kind; the Dropbox classic stub says why it cannot
    const cloudD = targets.filter((r) => r.cloud === "dataless" && r.avail === "online"), cloudS = targets.filter((r) => r.cloud === "stub" && r.avail === "online");
    if (cloudD.length || cloudS.length) {
      items.push({ sep: true });
      if (cloudD.length) items.push({ label: cloudD.length > 1 ? `Download ${cloudD.length} tracks` : "Download", hint: `Download - ask the cloud client for the file${cloudD.length > 1 ? "s, one at a time" : ` (${fmtBytes(cloudD[0].sizeBytes)})`}; the row fills in when it lands`, onClick: () => startDownloads(cloudD.map((r) => r.id)) });
      else items.push({ label: "Download", disabled: true, hint: "Dropbox keeps this file in the cloud and takes no request from another app - Reveal in Finder, then Dropbox's Make available offline; the row fills in by itself when it lands" });
    }
    const lostT = targets.filter((r) => r.status && r.status.missing && r.status.label !== "Offline");
    if (lostT.length) items.push({ label: "Find" + (lostT.length > 1 ? " " + lostT.length + " tracks" : ""), hint: "Find - look for the missing file in every folder you added, by size and date; its edits and crate slots follow it", onClick: () => findRows(lostT, { x: e.clientX, y: e.clientY }) });
    if (targets.length === 1 && (row.source === "disk" || row.source === "both") && window.djDesktop && window.djDesktop.reveal) items.push({ label: window.djDesktop.platform === "win32" ? "Reveal in Explorer" : "Reveal in Finder", hint: "Reveal - show the file in " + (window.djDesktop.platform === "win32" ? "Explorer" : "Finder") + " (where a cloud client's own menu can make it available offline)", onClick: () => window.djDesktop.reveal(row.file) });
    // DISK rows: Analyze runs Live's analysis + our grid on a scratch clip; Add to set keeps the clip. Idle-gated, narrated by the PREP panel.
    const diskAll = targets.filter((r) => !isSong(r) && r.source === "disk" && r.avail !== "online" && !(r.status && r.status.missing));   // a song has its own Add to set (the pool), never analysed or added as a track
    const diskT = diskAll.filter((r) => !diskBlock(r));              // a row no route can load is not offered (docs/library.md 4)
    if (diskT.length) {
      const nT = diskT.length, sfx = nT > 1 ? " " + nT + " tracks" : " track";
      items.push({ sep: true });
      // ONE VERB, two flags: Analyze, and Analyze that keeps the clip ("Add to set"; the crate node says "Add crate to set").
      items.push({ label: "Analyze" + sfx, hint: "Analyze - make it ready: Live analyzes the file once on a scratch clip that is deleted again (while nothing plays), the app writes its beatgrid and caches the waveform, tempo and key; loads are then instant on any deck",
        onClick: () => analyzeFiles(diskT.map((r) => r.file)) });
      items.push({ label: "Add" + sfx + " to set", hint: "Add to set - the same analysis, keeping the clip in the \"DJ Waveforms Library\" track of the Live set (saved with the set; loads like any set clip)",
        onClick: () => addToSet(diskT.map((r) => r.file)) });
    } else if (diskAll.length) {                                        // every disk row here is out of this Live's reach: the items stay visible, greyed, with the reason
      const why = diskBlock(diskAll[0]);
      items.push({ sep: true });
      items.push({ label: "Analyze", disabled: true, hint: why });
      items.push({ label: "Add to set", disabled: true, hint: why });
    }
    // the way BACK from an edited or cleared field (a cleared cell means "keep blank")
    const edited = targets.filter((r) => r.edited);
    if (edited.length) {
      items.push({ sep: true });
      items.push({ label: edited.length > 1 ? "Restore tags from file for " + edited.length + " tracks" : "Restore tags from file",
        onClick: () => revertRows(edited) });
    }
    // The row menu's one analysis verb is "Re-analyze" (purge + re-detect + forget Ignore); the saved grid is untouched.
    items.push({ sep: true });
    const reT = targets.filter((r) => !isSong(r));   // a song has no file of its own to re-analyze
    if (reT.length) items.push({ label: reT.length > 1 ? "Re-analyze " + reT.length + " tracks" : "Re-analyze track",
      hint: "Fresh look at the file: re-detects tempo and rebuilds the cached waveform. The saved beatgrid stays until you press Fix.",
      onClick: () => { azConnect(); azSend({ t: "analyze.fresh", files: reT.map((r) => r.file) }); actStart("analyze"); act.analyze = { total: reT.length, done: 0, current: "" }; setAnalyzeUI(true); syncAct(); } });
    // The ear path: load the track and open the grid editor. Not for a row no route can load (`diskBlock`).
    if (targets.length === 1 && document.body.classList.contains("gridwrite") && !(row.status && row.status.unwarped) && !diskBlock(row)) {
      items.push({ label: "Edit beatgrid on deck",
        hint: "Open the track in the grid editor: drag a kick under the playhead, tap 1.1.1 on it, set the BPM. Edits save as you go.",
        onClick: () => editGrid(row) });
    }
    const props = targets.filter((r) => r.status && r.status.grid === "proposed");
    // Fix only where a run could write it (the reachability rule).
    const fixes = props.filter((r) => r.status.fixHome === "set" || r.status.fixHome === "disk");
    if (fixes.length && document.body.classList.contains("gridwrite"))
      items.push({ label: fixes.length > 1 ? "Fix " + fixes.length + " grids" : "Fix grid",
        onClick: () => { azConnect(); azSend({ t: "grid.apply", files: fixes.map((r) => r.file) }); } });
    if (props.length)
      items.push({ label: props.length > 1 ? "Keep " + props.length + " grids as they are" : "Keep grid as it is",
        onClick: () => { azConnect(); azSend({ t: "grid.ignore", files: props.map((r) => r.file) }); } });
    // review rows: Fix = use the detection (needs grid-write + a usable detection); Keep = leave it (store-only).
    const revs = targets.filter((r) => r.status && r.status.grid === "review");
    if (revs.length) {
      const fixable = document.body.classList.contains("gridwrite") ? revs.filter((r) => r.status.gridDet > 0) : [];
      if (fixable.length) items.push({
        label: fixable.length > 1 ? "Fix " + fixable.length + " grids at the detected BPM" : "Fix grid at detected " + fmtDet(fixable[0].status.gridDet) + " BPM",
        hint: "Use the detection anyway - the grid rewrite joins the next Fix run",
        onClick: () => { azConnect(); azSend({ t: "grid.accept", files: fixable.map((r) => r.file) }); } });
      items.push({ label: revs.length > 1 ? "Keep " + revs.length + " grids as they are" : "Keep grid as it is",
        hint: "Leave the grid alone and clear the track from Review",
        onClick: () => { azConnect(); azSend({ t: "grid.ignore", files: revs.map((r) => r.file) }); } });
    }
    // warped but not Complex Pro -> a one-click mode fix (plain property write; works without the grid-write patch)
    const pros = targets.filter((r) => r.status && r.status.notPro);
    if (pros.length) items.push({ label: pros.length > 1 ? "Warp " + pros.length + " in Complex Pro" : "Warp in Complex Pro",
      onClick: () => azSendOneShot({ t: "grid.promode", files: pros.map((r) => r.file) }) });
    showMenu(e.clientX, e.clientY, items);
  });

  renderHead();
  applyOpen();   // loads on first open (or now, if it was left open)
  requestAnimationFrame(() => panel.classList.add("anim"));   // enable the open/close slide AFTER first layout (no load-time flash)

  window.__lib = {
    panel, btn, reload: () => load(true),
    load: (i, row, opts) => loadToDeck(i, row, false, null, opts),   // the load questions, opened without answering them
    // Re-fetch only if the panel was shown once (lazy load); non-forced, so the server reuses its cache.
    refresh: () => { if (loadedOnce) load(false); },
    get rows() { return rows; }, get view() { return view; }, apply: () => apply(),   // apply: re-filter + re-render (the offscreen list checks feed synthetic rows through it)
    move: (id, toIdx) => { const r = rowById(id); if (r && canReorder()) reorderTo(r, clamp(toIdx, 0, view.length)); },   // inside a crate only
    get crates() { return crates; }, get src() { return srcSel; }, setSrc: (sel, walk) => setSrc(sel, true, !!walk),
    get browse() { return { pane: browsePane, crate: lastCrate, cursor: selId, expanded: [...expanded] }; },   // the browse knob's state, for the offscreen checks
    edit: (id, field, value) => { const r = rowById(id); if (r) saveEdit(r, field, value); },
    parseDropPath,   // the drop text -> path rule (pure), for the offscreen checks
    get sources() { return { shown: srcShown, width: srcW }; }, setSources,
    loadToDeck, loadAvailable, get menu() { return menuEl; }, autoPrepTick, get autoPrepSent() { return autoPrepSent; },   // the offscreen checks drive the prompt and the self-analyzing crate
    get act() { return act; },   // the activity-line state, so a check can see a button's press land
    syncPrep: () => syncPrep(), onGridScan: (m) => onGridScanMsg(m),   // the offscreen checks re-render the bar and feed it a finished run
  };
})();
