/* app.js - DJ Waveforms client app: canvas waveform rendering, decks, transport, drag + nudge, WebSocket sync to the server.
   Classic script (not a module). Loaded AFTER colors.js, on which it depends (window.WaveColors). Extracted verbatim from the inline <script> in index.html. */
"use strict";
const UI_VERSION = window.__VERSION__ || "dev";   // injected by the server from package.json
// License + update state injected into <head> for a correct first paint; the key arrives masked (last 4). Updates over WS.
let licenseState = (window.LICENSE && typeof window.LICENSE === "object") ? window.LICENSE : { status: "trial", email: null, maskedKey: null, graceDaysLeft: null };
let updateState = (window.UPDATE && typeof window.UPDATE === "object") ? window.UPDATE : null;   // {version,url} or null
let updManualCheck = null;   // Settings "Check now" result: "done" | "failed" | null (reset when the toggle flips)
let BUY_URL = (window.LINKS && window.LINKS.buy) || "https://djwaveforms.com/#pricing";   // the store this copy came from (server: store-channel.js); {t:links} updates it

// ---------------- config ----------------
const PLAYHEAD_FRAC = 0.40;
const WRAP_THRESH = 0.75;     // beats — bigger jump => snap (loop wrap / seek)
const LOCK_GAIN   = 0.08;     // DLL phase-lock strength (gentle => smooth, no per-tick kick)
const DEADBAND    = 0.012;    // beats: ignore smaller corrections, let the clock free-run
const MAX_TEX_PX  = 16000;    // cap texture width (px) for long clips
const SEP_PX      = 2;        // px divider between lanes (also cuts the playhead)
const GHOST = "#5fd0ff";      // cyan: the seek TARGET
const START_COL = "#54e08a";  // green: a parked deck's drag-target ghost
const LOOP_COL  = "#ffb238";  // amber: the active LOOP bracket
const HOTCUE_COL = "#ff4f9a"; // magenta: HOT CUE markers
const FINE_DIVISOR = 8;       // nudge drag gearing
const MINI_FINE_DIVISOR = 64; // minimap Shift-scrub gearing (1/64)
const GLIDE_MS    = 150;      // post-drag glide easing
const NUDGE_HOLD_MS = 400;    // after a nudge, free-run the clock until Live's relative move lands
// ---- armed move on a PLAYING deck: the display freezes at the target, goes translucent, a water-fill rises to the boundary. ESC cancels. ----
const ARMED_ALPHA  = 0.42;    // waveform opacity while a move waits
const ARMED_FILL   = "#ffd24a";   // YELLOW fill = about to START / seek / swap
const LEAVE_EARLY_MS = 150;       // a leaving loop stops folding this far before its line (at most half a loop): clock and wire error never draw the old loop; in a loop's last stretch the only wrap is the line's own
const LOOP_TAIL_MS = 1500;
const LOOP_FADE_MS = 250;        // the loop bracket's fade-out on an exit press
const leaveAt = (lv) => lv.lineTs!=null && srvOffset!=null ? lv.lineTs+srvOffset : (lv.lineMs!=null ? performance.now()+lv.lineMs : Infinity);   // a leaving loop's line on this clock; unsynced: from the message (its wire delay late)       // a slip exit lands within ~800 ms of its write (position apply + the wrap wait); past this the leaving loop is dropped
const ARMED_FILL_STOP = "#ff5c5c"; // RED fill = about to PAUSE / STOP
const ARMED_FILL_A = 0.55;    // fill opacity at the bottom
const ARM_FADE_MS  = 200;     // on land/cancel, ease opacity back to 1 over this (no hard pop)

// waveform shape/colour knobs live in colors.js (WaveColors.cfg)

// ---------------- dom ----------------
const cv = document.getElementById("cv"), ctx = cv.getContext("2d", { alpha:false });
const stage = document.getElementById("stage");
// "Waveforms only" + the lane lock: the body class goes on BEFORE the first layout so a launch in the view never flashes chrome.
let wavesOnly = false;
try { if (window.djDesktop && window.djDesktop.config && window.djDesktop.config.wavesOnly) { wavesOnly = true; document.body.classList.add("waves-only"); } } catch {}
let lanesLocked = false; try { lanesLocked = uiPrefs.get("lanesLocked") === "1"; } catch {}
// ---------------- status bar: hover hints, app notices, transport warnings (a deck's own messages: deckNote) ----------------
const statusEl = document.getElementById("status");
let statusTimer = 0;
const wavesNoteEl = document.getElementById("wavesNote"); let wavesNoteTimer = 0;
// Waveforms only has no status bar: an ERROR also shows at the bottom of the lanes; hints stay silent there.
function wavesNote(msg, kind, sticky){
  if(!wavesNoteEl) return;
  clearTimeout(wavesNoteTimer);
  const show = !!msg && kind==="error";
  wavesNoteEl.classList.toggle("show", show); wavesNoteEl.textContent = show ? msg : "";
  if(show && !sticky) wavesNoteTimer = setTimeout(()=>wavesNoteEl.classList.remove("show"), 6000);
}
function setStatus(msg, kind, sticky){                          // kind: "error" | "warn" | "hint"; sticky = stays until cleared
  clearTimeout(statusTimer); hoverHintActive=false; statusEl.classList.remove("error","hint","muted","warn");
  wavesNote(msg, kind, sticky);
  if(!msg){ statusEl.classList.remove("show"); statusEl.textContent=""; return; }
  statusEl.textContent = msg; statusEl.classList.add(kind==="error"?"error":kind==="warn"?"warn":"hint","show");
  if(!sticky) statusTimer = setTimeout(()=>statusEl.classList.remove("show"), kind==="error"||kind==="warn"?6000:3500);
}
// DECK NOTES: a message about ONE deck shows on its lane only (docs/history/library.md 9), as the small pill at the lane's bottom centre:
//   error   - red text, until the next action or 30 s
//   hint    - quiet, 5 s
//   loading - no line of its own: the deck's Loading pill, `msg` its quiet second line ("" = after VEIL_DELAY_MS, a stage = at once)
// A deck not on screen has no lane: deckNote returns 0 and the caller says it elsewhere.
const deckNotes = {}; let deckNoteSeq = 0;
const loadChips={};
function deckNoteLayer(){ let l=document.getElementById("deckNoteLayer"); if(!l){ l=document.createElement("div"); l.id="deckNoteLayer"; stage.appendChild(l); } return l; }
function placeDeckNote(i){ const n=deckNotes[i], R=laneRects()[i]; if(n && R) n.el.style.bottom = Math.max(0, Math.round(H - (R.y+R.h))) + "px"; }   // H is resize()'s cached stage height: no layout read on the load path
function placeDeckNotes(){ for(const key of Object.keys(deckNotes)){ const i=+key; if(i>=shownDecks()) deckNoteClear(i); else placeDeckNote(i); } }
function placeLoadChips(){ const Rs=laneRects(); for(const key of Object.keys(loadChips)){ const c=loadChips[key], R=Rs[+key]; if(!c.el) continue; if(!R){ hideDeckLoading(+key); continue; } c.el.style.top=R.y+"px"; c.el.style.height=R.h+"px"; } }   // a deck's shape can change under its load (a stem deck made)
const loadNoteIds = {};
function deckNote(i, msg, kind){
  kind = kind==="error" || kind==="loading" ? kind : "hint";
  if(kind==="loading"){ if(!(i>=0) || i>=shownDecks()) return 0; showDeckLoading(i, !!msg, msg||undefined); return (loadNoteIds[i]=++deckNoteSeq); }
  if(!msg || !(i>=0) || i>=shownDecks()) return 0;
  let n=deckNotes[i];
  if(!n){ const el=document.createElement("div"); el.className="deckNote"; deckNoteLayer().appendChild(el); n=deckNotes[i]={ el, id:0, timer:0, kind:"" }; }
  clearTimeout(n.timer);
  const id=n.id=++deckNoteSeq, shown=n.el.classList.contains("show");
  n.kind=kind; n.el.textContent=msg; n.el.className="deckNote "+kind+(shown?" show":"");
  placeDeckNote(i);
  if(!shown) requestAnimationFrame(()=>requestAnimationFrame(()=>{ if(n.id===id) n.el.classList.add("show"); }));   // TWO frames: a class added before the element's first style has no opacity 0 to fade from (measured)
  if(kind==="hint") n.timer=setTimeout(()=>deckNoteClear(i, id), 5000);
  else if(kind==="error") n.timer=setTimeout(()=>deckNoteClear(i, id), 30000);
  return id;
}
function deckNoteClear(i, id){   // id: clear only the note that call put up, so a later message on the lane stays
  if(id && loadNoteIds[i]===id){ delete loadNoteIds[i]; const c=loadChips[i]; if(c && !c.arrived) fadeDeckLoading(i); return; }   // the request is answered: a pill no deck frame took over goes (a refusal, an error)
  const n=deckNotes[i]; if(!n || (id && n.id!==id)) return;
  clearTimeout(n.timer); n.id=++deckNoteSeq; n.kind=""; n.el.classList.remove("show");
}
// The next action clears a refusal: capture phase, so a refusal from that same press lands after and stays.
function deckNotesAnswered(e){
  if(e.type==="keydown" && (e.repeat || e.key==="Shift" || e.key==="Control" || e.key==="Alt" || e.key==="Meta")) return;
  for(const key of Object.keys(deckNotes)) if(deckNotes[key].kind==="error") deckNoteClear(+key);
}
["pointerdown","keydown","drop"].forEach((t)=>window.addEventListener(t, deckNotesAnswered, true));
// hover hints: grey, only while hovering; never clobber a sticky stop/pause hint.
let hoverHintActive=false;
let hintsEnabled=true; try{ hintsEnabled = uiPrefs.get("optShowHints")!=="0"; }catch{}   // "Show hints in status bar" toggle (Settings, default ON)
let loadFromCue=true; try{ loadFromCue = uiPrefs.get("optLoadFromCue")!=="0"; }catch{}   // "Load to the first cue point" toggle (Settings, default ON)
// ---- DECK TRANSPORT CONTROLS shown (right-click a transport button). Cosmetic, app-wide; hidden controls keep MIDI + keys. Play is PINNED.
// `def` = fresh-install set; order here IS screen order; labels match midi-actions.js ("Unload", not "Eject"). ----
const DECK_CTRLS = [
  { a:"cuep",   label:"CUE",             def:true,  hint:"CUE - tap stops back to the cue point, hold plays from it. The Cue action on a controller and the cue keys work whether or not this button is shown." },
  { a:"play",   label:"Play / Pause",    def:true,  pinned:true, hint:"Play - always shown; a deck needs a way to start." },
  { a:"stop",   label:"Stop",            def:true,  hint:"Stop - stop and park the deck back at its start." },
  { a:"cue",    label:"Headphone Cue",   def:true,  needsCueMode:true, hint:"Headphone Cue - send this deck to the headphone output. Needs Live's mixer in Cue mode." },
  { a:"prev",   label:"Previous track",  def:true,  hint:"Previous track - load the previous clip in this deck's Live track (a playing deck launches it at the boundary)." },
  { a:"next",   label:"Next track",      def:true,  hint:"Next track - load the next clip in this deck's Live track (a playing deck launches it at the boundary)." },
  { a:"unload", label:"Unload",          def:true,  hint:"Unload - clear the deck back to empty (two taps to confirm)." },
];
let deckCtrlShow = {};
try{
  const raw = uiPrefs.get("deckCtrls");
  if(raw) deckCtrlShow = JSON.parse(raw) || {};
  else { const old = uiPrefs.get("optShowCueBtn"); if(old!=null) deckCtrlShow = { cuep: old==="1" }; }   // carry over the retired "Show CUE button" toggle for anyone who set it
}catch{}
function ctrlShown(a){ const v=deckCtrlShow[a]; if(typeof v==="boolean") return v; const s=DECK_CTRLS.find(c=>c.a===a); return s ? s.def : true; }
function setCtrlShown(a, on){ deckCtrlShow[a]=!!on; try{ uiPrefs.set("deckCtrls", JSON.stringify(deckCtrlShow)); }catch{} applyDeckCtrls(); }
function applyDeckCtrls(){   // the row is flex: hiding a button just closes the gap
  for(const rec of panels){ if(!rec || !rec.btns) continue;
    for(const c of DECK_CTRLS){ const b=rec.btns[c.a]; if(b) b.hidden = !ctrlShown(c.a); } }
}
let miniFlat=false; try{ miniFlat = uiPrefs.get("miniFlat")==="1"; }catch{}   // right-click the overview -> FLAT look on ALL minimaps, independent of the main style
function setHoverHint(msg, sev){
  if(!hintsEnabled) return;                                     // hover hints off -> quiet (errors + stop warnings still show)
  if(stopHintDeck!==-1 || !msg) return;                         // a live stop/pause warning outranks any hover hint
  clearTimeout(statusTimer); statusEl.classList.remove("error","hint","muted","warn");
  statusEl.textContent=msg; statusEl.classList.add(sev==="warn" ? "warn" : "muted","show"); hoverHintActive=true;   // sev="warn" -> yellow
}
function clearHoverHint(){ if(!hoverHintActive) return; hoverHintActive=false; statusEl.classList.remove("muted","warn","show"); statusEl.textContent=""; }
window.appHint = { show:(m)=>setHoverHint(m), clear:()=>clearHoverHint() };   // for the detachable Library module's icon
// THE hint pattern: data-hint="Feature - description" shows in the status bar on hover (delegated on document; no title= tooltips).
document.addEventListener("mouseover", e=>{ const t=e.target.closest && e.target.closest("[data-hint]"); if(t) setHoverHint(t.dataset.hint, t.dataset.hintSev); });
document.addEventListener("mouseout",  e=>{ const t=e.target.closest && e.target.closest("[data-hint]"); if(t && !t.contains(e.relatedTarget)) clearHoverHint(); });
// HEADER ICON LABELS: an icon names itself under the pointer (the data-hint's lead-in, in caps). Up after ICO_TIP_MS; moving along
// the row swaps the text in place (ICO_TIP_GRACE_MS bridges the gaps); a click hides it. One fixed element, kept ICO_TIP_PAD inside
// the window. Header row and the Waveforms-only strip only.
const ICO_TIP_MS = 60, ICO_TIP_GRACE_MS = 220, ICO_TIP_PAD = 8;
let icoTipEl=null, icoTipTimer=0, icoTipHideTimer=0, icoTipFor=null;
function icoTipLabel(el){ const h=el.dataset.hint||""; const i=h.indexOf(" - "); return (i>0 ? h.slice(0,i) : h).trim(); }
function showIcoTip(el){
  const label=icoTipLabel(el); if(!label) return;
  if(!icoTipEl){ icoTipEl=document.createElement("div"); icoTipEl.id="icoTip"; document.body.appendChild(icoTipEl); }
  const r=el.getBoundingClientRect();
  icoTipEl.textContent=label;
  const w=icoTipEl.offsetWidth, half=w/2, vw=window.innerWidth;                 // measure AFTER the text is in: the clamp needs the real width
  const cx=Math.max(ICO_TIP_PAD+half, Math.min(r.left+r.width/2, vw-ICO_TIP_PAD-half));
  icoTipEl.style.left=Math.round(cx)+"px"; icoTipEl.style.top=Math.round(r.bottom+7)+"px";
  icoTipEl.classList.add("show"); icoTipFor=el;
}
function hideIcoTip(){ clearTimeout(icoTipTimer); icoTipTimer=0; clearTimeout(icoTipHideTimer); icoTipHideTimer=0; icoTipFor=null; if(icoTipEl) icoTipEl.classList.remove("show"); }
const icoTipTarget = (n) => n && n.closest ? n.closest(".hicons .ico, #wavesCap .ico") : null;
document.addEventListener("mouseover", e=>{
  const t=icoTipTarget(e.target); if(!t || t===icoTipFor) return;
  clearTimeout(icoTipHideTimer); icoTipHideTimer=0; clearTimeout(icoTipTimer);
  const warm = icoTipEl && icoTipEl.classList.contains("show");
  if(warm) showIcoTip(t); else icoTipTimer=setTimeout(()=>showIcoTip(t), ICO_TIP_MS);   // warm = swap in place, no wait
});
document.addEventListener("mouseout", e=>{
  const t=icoTipTarget(e.target); if(!t || t.contains(e.relatedTarget)) return;
  clearTimeout(icoTipTimer); icoTipTimer=0;
  if(icoTipTarget(e.relatedTarget)) return;                     // straight onto the next icon: its mouseover swaps the label
  clearTimeout(icoTipHideTimer); icoTipHideTimer=setTimeout(hideIcoTip, ICO_TIP_GRACE_MS);   // the gap between icons: hold, so the next icon swaps
});
document.addEventListener("mousedown", e=>{ if(icoTipTarget(e.target)) hideIcoTip(); }, true);
function deckLabel(i){ const d=decks[i]; return (d && d.name) ? d.name : ("Deck "+(i+1)); }
// a STOP/PAUSE armed on deck i: a persistent hint until it lands or ESC. One at a time.
let stopHintDeck = -1;
function showStopHint(i, mode){ stopHintDeck=i; setStatus(`${deckLabel(i)} will ${mode==="pause"?"pause":"stop"} at the boundary - press ESC to abort`, "hint", true); }
function clearStopHint(i){ if(stopHintDeck!==-1 && (i==null || stopHintDeck===i)){ stopHintDeck=-1; setStatus(""); } }
// The status bar API for the Library. deck/deckClear put a message on a deck's lane instead (0 when not on screen).
window.appStatus = { error:(m)=>setStatus(m,"error"), errorSticky:(m)=>setStatus(m,"error",true), hint:(m)=>setStatus(m,"hint"), clear:()=>setStatus(""), deck:(i,m,k)=>deckNote(i,m,k), deckClear:(i,id)=>deckNoteClear(i,id) };
let DPR = 1, DEV_DPR = 1, W = 0, H = 0, lastLaneH = -1, lastDPR = 0, lastStageH = -1, lastShownN = -1;   // DPR = render ratio (capped by the governor); DEV_DPR = the true device ratio
let railHidden = false, railAnimUntil = 0;     // sidebar slide state (see the Sidebar toggle near the bottom)

// ---------------- state ----------------
let decks = [];               // {index,name,color,empty,reason, lengthBeats,beat0,sigNum,binsPerBeat, min,max, tex, tile, dom}
let zoom = 60;                // px per beat; persisted via setZoom
try{ const z = parseFloat(uiPrefs.get("optZoom")); if(isFinite(z) && z>=8 && z<=280) zoom = z; }catch{}   // restore the last zoom (same 8..280 clamp as setZoom)
let live = { tempo: 120, isPlaying: false };
// lanes shown, remembered (default 3); displayCount holds the RAW desire (survives a rescan that adds tracks).
let displayCount = 3, userSetCount = true;
try{ const n = parseInt(uiPrefs.get("deckCount"), 10); if(n >= 1 && n <= 16) displayCount = n; }catch{}
function shownDecks(){ const a = decks.length; if(!a) return 0; const n = userSetCount ? displayCount : a; return Math.max(1, Math.min(n, a)); }
window.djShownDecks = ()=>shownDecks();   // the optional Mixer module reads the visible lane count so its strip count matches the canvas lanes
window.djDeckEmpty = (i)=> !!(decks[i] && decks[i].empty);   // the Mixer greys a strip whose deck has no clip
window.djStemColor = (i, k)=>{ const d=decks[i]; if(stemLive(i) && d.stemViews[k]) return d.stemViews[k].color; const s=stemList(i)[k]; return s ? stemRoleColor(s.name, k) : null; };   // the mixer's stem level rows wear the stem's colour
window.djStemMutes = (i)=> stemLive(i) ? decks[i].stems.map(s=>!!s.mute) : null;
window.djStemName = (i, k)=> stemList(i)[k] ? stemPadLabel(i, k) : null;   // the mixer labels a stem as the deck does (the bound song's stem, else its track)
window.djDeckStemN = ()=> decks.map((d, i)=>{ const lt=stemDeckOf(i); return lt ? lt.stems.length : 0; });   // the Library sends a stem song only to a stem deck with a track for every stem
window.djStemDeckInfo = (i)=>{ const lt=stemDeckOf(i); return lt ? { n:lt.stems.length, made:!!lt.made, parent:lt.parent||null } : null; };   // the Library's load prompt: a made deck grows, a fader of the DJ's does not
window.djDeckLiveName = (i)=>{ const d=decks[i]; return d && d.liveTrack ? (d.liveTrack.name || null) : null; };
window.djDeckFiles = ()=> decks.map(d => (d && !d.empty ? (d.file || (d.stems ? d.cueKey || "stems" : null)) : null));   // which file each deck holds (the Library tints loaded rows)
window.djDeckNames = ()=> decks.map(d => (d && !d.empty ? (d.name || null) : null));   // what each deck holds, by name (a stem deck holds a song, not a file: the Library's deck list names it)
window.djPlayingFiles = ()=> decks.map((d,i) => (playing[i] && d && !d.empty ? (d.file || (d.stems ? d.cueKey || "stems" : null)) : null));
window.djDeckSoundingKey = (file)=>{ const d=decks.find(x => x && !x.empty && x.file===file && x.key); return d && window.KeyShift ? window.KeyShift.soundingKey(d.key, (d.baseCents||0)+(d.shiftCents||0)) : null; };   // KEY SHIFT: Match uses the SOUNDING key   // ...and which decks are rolling (Match anchors on the playing track)
// Shared popover DISMISS lifecycle: outside press (deferred a tick), Escape, blur/resize, optional scroll container -> close(). Returns detach().
// The caller owns the element and an idempotent close(). opts.anchor = the toggle (not "outside"); opts.scrollEl = a scroll container;
// opts.stay = a question: a look at Live (blur) or a window re-fit (resize) must not answer it.
window.djPopoverDismiss = function(popEl, close, opts){
  opts = opts || {};
  const anchor = opts.anchor || null, scrollEl = opts.scrollEl || null;
  // POINTERDOWN, not mousedown (controls preventDefault their pointerdown, so mousedown never fires). The dismissing press is SWALLOWED.
  const onDown = (e)=>{ if(!popEl.contains(e.target) && !(anchor && (e.target===anchor || anchor.contains(e.target)))){ e.preventDefault(); e.stopPropagation(); close(); } };
  const onKey = (e)=>{ if(e.key==="Escape") close(); };
  const t = setTimeout(()=>document.addEventListener("pointerdown", onDown, true), 0);   // defer: the opening press must not immediately dismiss
  document.addEventListener("keydown", onKey, true);
  if(!opts.stay){ window.addEventListener("blur", close); window.addEventListener("resize", close); }
  if(scrollEl) scrollEl.addEventListener("scroll", close);
  return function detach(){
    clearTimeout(t);
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", close); window.removeEventListener("resize", close);
    if(scrollEl) scrollEl.removeEventListener("scroll", close);
  };
};
// MODAL keyboard lifecycle for the two scrim dialogs: Escape closes; focusIn() puts focus on the SAFE action. No Tab trap (Tab never moves focus).
window.djModalKeys = function(modal, close, safeEl){
  document.addEventListener("keydown", e=>{
    if(!modal.hasAttribute("hidden") && e.key==="Escape"){ e.preventDefault(); close(); }
  }, true);
  return function focusIn(){ const el = safeEl || modal.querySelector("button:not([disabled])"); if(el) try{ el.focus(); }catch{} };
};
// ONE drag, TWO gestures:
//   drag       : GRAB - carry the waveform, drop snaps to the quantization grid.
//   Shift+drag : NUDGE - a playing track's phase by hand (un-quantized); a parked deck cues at an EXACT spot.
// per-deck clock
let anchorBeat = [0,0,0,0], anchorPerf = [0,0,0,0], lastAuth = [0,0,0,0], playing = [false,false,false,false], clkInit = [false,false,false,false];
// per-deck clock-error samples: DLL corrections steer toward the MEDIAN of the last ~9 (instantaneous errors carry +-15 ms tick jitter on battery). null = reset.
let errHist = [];
const medianOf = a => { const s=[...a].sort((x,y)=>x-y); return s[s.length>>1]; };

function showErr(m){ setStatus(m, "error"); }                   // all errors now flow to the bottom status bar
window.addEventListener("error", e => { if(/ResizeObserver loop/.test(e.message||"")) return; showErr("JS error: " + e.message); });   // "ResizeObserver loop completed..." is benign: never surface it

// ---------------- sizing ----------------
function resize() {
  DEV_DPR = Math.max(1, window.devicePixelRatio || 1);
  DPR = Math.max(1, Math.min(DEV_DPR, qualityDprCap()));   // a CAPPED backing resolution when the governor says so; CSS scales it
  const r = stage.getBoundingClientRect();
  W = Math.max(1, Math.round(r.width)); H = Math.max(1, Math.round(r.height));
  cv.width = W * DPR; cv.height = H * DPR;
  ctx.setTransform(DPR,0,0,DPR,0,0);
  // Textures are built per BEAT and keyed on lane height: a WIDTH change (sidebar slide) needs only a re-blit.
  const n = shownDecks() || 4;
  const laneH = laneSig();
  if (wavesOnly) sizeCap(H);
  if (laneH !== lastLaneH || DPR !== lastDPR) { lastLaneH = laneH; lastDPR = DPR; markAllDirty(); }
  requestFrame();
  // Rail panels + mixer strips depend on HEIGHT and deck COUNT only: skip them on a width-only change (miniRO keeps minimap widths).
  if (H !== lastStageH || n !== lastShownN) {
    lastStageH = H; lastShownN = n;
    placeDeckNotes();                               // a deck line follows its lane (and goes with a lane that left the screen)
    placeLoadChips();
    if(typeof syncRail==="function") syncRail();    // rebuild rail panels if the deck count changed
    if(typeof sizeRailPanels==="function") sizeRailPanels();   // re-evaluate which rows fit each panel from its real height
    if(window.Mixer) window.Mixer.syncLayout(n);   // the mixer's strip count follows the lanes
  }
  stemGeomSync();
  // Assigning cv.width CLEARED the canvas and the observer fires after the frame's blit: re-blit NOW or it flashes black.
  try { renderBlit(performance.now()); } catch(e){}
}
new ResizeObserver(resize).observe(stage);
// Re-arm canvas + minimaps when the PIXEL RATIO changes without a CSS-size change (moving to another monitor): a matchMedia pinned to the current dppx.
function watchDPR(){
  let mq; try { mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`); } catch { return; }
  mq.addEventListener("change", () => {
    resize();                                                                    // rebuilds the canvas at the new DPR
    for(let i=0;i<panels.length;i++) if(panels[i]&&decks[i]&&!decks[i].empty) renderMini(panels[i],decks[i]);   // minis pick up DPR at draw time -> re-render
    watchDPR();                                                                  // re-pin to the new ratio
  }, { once:true });
}
watchDPR();

// ---------------- peaks decode ----------------
// Uint8Array.fromBase64 (~5-15 ms saved per load), byte-identical to the loop fallback.
function b64ToInt8(b64){ if(Uint8Array.fromBase64){ const u=Uint8Array.fromBase64(b64); return new Int8Array(u.buffer,u.byteOffset,u.length); } const s=atob(b64),n=s.length,a=new Int8Array(n); for(let i=0;i<n;i++)a[i]=(s.charCodeAt(i)<<24)>>24; return a; }
function b64ToUint8(b64){ if(Uint8Array.fromBase64) return Uint8Array.fromBase64(b64); const s=atob(b64),n=s.length,a=new Uint8Array(n); for(let i=0;i<n;i++)a[i]=s.charCodeAt(i); return a; }
function decodeDeck(d){
  if(!d||d.empty) return d;
  const out = { ...d, min:null, max:null, bL:null, bM:null, bH:null, loopTex:null, win:null, dirty:true };
  if(d.peaksMax){ out.min=b64ToInt8(d.peaksMin); out.max=b64ToInt8(d.peaksMax);   // null when noAudio
    if(d.bandLow){ out.bL=b64ToUint8(d.bandLow); out.bM=b64ToUint8(d.bandMid); out.bH=b64ToUint8(d.bandHigh); } }
  delete out.peaksMin; delete out.peaksMax; delete out.bandLow; delete out.bandMid; delete out.bandHigh;
  if(Array.isArray(d.stems)) decodeStems(out, d.stems);
  return out;
}

// ---------------- STEM DECKS (docs/stems.md 1b): a stem lane / the mix view = Object.create(deck) + own peaks and tiles ----------------
var STEM_ROLE_COLS = [[/vocal|vox|voice|acapella/i,"#f2c24c"],[/drum|perc/i,"#ec63aa"],[/bass/i,"#4f9cf2"],[/instrumental|\binst\b/i,"#2ec4be"],[/piano|keys/i,"#a673ee"],[/guitar/i,"#ef8b3f"],[/synth/i,"#2ec4be"],[/other|melody|music/i,"#4cbf5e"]];
var STEM_FALLBACK_COLS = ["#f2c24c","#ec63aa","#4f9cf2","#4cbf5e","#a673ee","#2ec4be","#ef8b3f","#9fd24a"];
var STEM_GHOST = "rgba(126,135,155,0.22)", STEM_MUTED_COL = "#4a5264", STEM_MUTED_A = 0.7, STEM_LANE_MIN = 20;
function stemRoleColor(name, k){ for(const [re,c] of STEM_ROLE_COLS) if(re.test(name||"")) return c; return STEM_FALLBACK_COLS[k%STEM_FALLBACK_COLS.length]; }
function isVocalStem(s){ return !!s && !s.empty && /vocal|vox|voice|acapella/i.test(s.name||""); }
function stemDeckOf(i){ const d=decks[i], lt=d && d.liveTrack; return lt && Array.isArray(lt.stems) && lt.stems.length>1 ? lt : null; }
function stemCount(i){ const lt=stemDeckOf(i); return lt ? lt.stems.length : 0; }
function stemLive(i){ const d=decks[i]; return !!(d && !d.empty && Array.isArray(d.stems) && d.stemViews && d.stems.length===stemCount(i)); }
function stemList(i){
  const lt=stemDeckOf(i); if(!lt) return [];
  if(stemLive(i)) return decks[i].stems;
  return lt.stems.map((t,k)=>({ k, name:t.role || t.name || `Stem ${k+1}`, trackName:t.name || "", idle:true, mute:false, userMute:false, solo:false, vol:null }));
}
function decodeStems(out, raw){
  out.stems = raw.map((s,k)=>({ k, name:s.name||`Stem ${k+1}`, trackName:s.trackName||"", file:s.file||null, empty:!!s.empty, mute:!!s.mute, userMute:s.userMute!=null ? !!s.userMute : !!s.mute, solo:!!s.solo, vol:s.vol, noAudio:!!s.noAudio, reason:s.reason||"" }));
  out.stemViews = raw.map((s,k)=>{
    const v=Object.create(out);
    Object.assign(v, { stemK:k, color:stemRoleColor(s.name,k), min:null, max:null, bL:null, bM:null, bH:null, loopTex:null, tiles:null, dirty:true,
      tilesPpb:0, tilesDpr:0, tilePending:false, win:null, tileMax:6, flatColor:null, rgbBands:false, ghost:null, stemViews:null, mixView:null });
    if(s.peaksMax){ v.min=b64ToInt8(s.peaksMin); v.max=b64ToInt8(s.peaksMax);
      if(s.bandLow){ v.bL=b64ToUint8(s.bandLow); v.bM=b64ToUint8(s.bandMid); v.bH=b64ToUint8(s.bandHigh); } }
    return v;
  });
  out.mixView = null; out.stemW = null;
}
// the server's rule (stem-deck.js stemMutes)
function stemEffMutes(st){ const any=st.some(s=>s.solo); return st.map(s=>!!(s.userMute || (any && !s.solo))); }
var stemViewPrefs = {}, stemViewRaw = null;
function stemPrefs(){ let raw=null; try{ raw=uiPrefs.get("stemView"); }catch{} if(raw!==stemViewRaw){ stemViewRaw=raw; try{ stemViewPrefs=JSON.parse(raw||"{}")||{}; }catch{ stemViewPrefs={}; } } return stemViewPrefs; }
function stemPrefKey(i){ const lt=stemDeckOf(i); return lt ? lt.stems.map(s=>s.name).join("|") : null; }   // by the stem tracks' names, as the server resolves the deck: a track inserted before them or a slot move keeps the view
function stemPref(i){ const k=stemPrefKey(i); return (k && stemPrefs()[k]) || {}; }
// THE VIEW per stem deck: "mix" (the sum), "split" (the sum + one lane per stem), "stems" (the band split into stem lanes). Colour by stem per deck (pref c), off by default.
const STEM_VIEWS = ["mix", "split", "stems"];
function stemView(i){ const p=stemPref(i); return STEM_VIEWS.includes(p.v) ? p.v : (p.x ? "split" : "mix"); }
function stemExpanded(i){ return stemView(i)==="split"; }
function stemTinted(i){ return stemPref(i).c===1; }   // an old "stem" / "band" value reads as off
function setStemPref(i, patch){
  const k=stemPrefKey(i); if(!k) return;
  const all=stemPrefs(); all[k]=Object.assign({}, all[k], patch);
  stemViewRaw=JSON.stringify(all); try{ uiPrefs.set("stemView", stemViewRaw); }catch{}
}
// per-stem peaks are normalised on their own; each stem's scale in the sum is a non-negative least-squares fit
function stemWeights(d){
  if(d.stemW) return d.stemW;
  const V=d.stemViews, N=V.length, S=d.max, Sm=d.min, nb=S ? S.length : 0;
  const ok=V.map(v=>!!(v.max && v.max.length>=nb)), G=V.map(()=>new Float64Array(N)), b=new Float64Array(N), w=new Float64Array(N).fill(1);
  if(nb){
    for(let i=0;i<nb;i+=2){
      const s=Math.max(S[i],-Sm[i]);
      for(let k=0;k<N;k++){ if(!ok[k]) continue; const pk=Math.max(V[k].max[i],-V[k].min[i]); b[k]+=pk*s;
        for(let l=k;l<N;l++) if(ok[l]) G[k][l]+=pk*Math.max(V[l].max[i],-V[l].min[i]); }
    }
    for(let k=0;k<N;k++) for(let l=0;l<k;l++) G[k][l]=G[l][k];
    for(let it=0;it<60;it++) for(let k=0;k<N;k++){
      if(!ok[k] || !(G[k][k]>0)){ w[k]=0; continue; }
      let r=b[k]; for(let l=0;l<N;l++) if(l!==k) r-=G[k][l]*w[l];
      w[k]=Math.max(0, r/G[k][k]);
    }
    if(!w.some(x=>x>0)) for(let k=0;k<N;k++) w[k]=ok[k] ? 1 : 0;
  }
  return (d.stemW=w);
}
function stemMainSrc(d, i){
  if(!d.stemViews || !d.max) return d;
  const tint=stemTinted(i), mute=stemEffMutes(d.stems).map((m,k)=>m && !d.stems[k].empty);   // a track with no stem of this song is silent anyway
  if(!tint && !mute.some(Boolean)) return d;
  const sig=(tint?"t":"b")+mute.map(m=>m?1:0).join("");
  if(!d.mixView || d.mixView.sig!==sig) buildMixView(d, mute, tint, sig);
  return d.mixView;
}
function buildMixView(d, mute, tint, sig){
  const V=d.stemViews, N=V.length, nb=d.max.length, w=stemWeights(d), any=mute.some(Boolean);
  let mv=d.mixView;
  if(!mv){ mv=Object.create(d); Object.assign(mv, { min:new Int8Array(nb), max:new Int8Array(nb), bL:null, bM:null, bH:null, loopTex:null, tiles:null,
    tilesPpb:0, tilesDpr:0, tilePending:false, win:null, tileMax:6, flatColor:null, stemViews:null, mixView:null }); d.mixView=mv; }
  const hasB=!!(d.bL && V.every(v=>!v.max || v.bL)), cols=V.map(v=>hexToRgb(v.color));
  const bands = tint ? [new Uint8Array(nb), new Uint8Array(nb), new Uint8Array(nb)] : (hasB ? [new Uint8Array(nb), new Uint8Array(nb), new Uint8Array(nb)] : null);
  const src=[d.bL, d.bM, d.bH], sb=V.map(v=>[v.bL, v.bM, v.bH]);
  let pr=128, pg=128, pb=128;
  for(let i=0;i<nb;i++){
    let tot=0, on=0, cr=0, cg=0, cb=0, cw=0;
    for(let k=0;k<N;k++){ const v=V[k]; if(!v.max || !(w[k]>0)) continue;
      const e=w[k]*Math.max(v.max[i],-v.min[i]); tot+=e;
      if(!mute[k]){ on+=e; if(tint){ const e2=e*e; cr+=e2*cols[k][0]; cg+=e2*cols[k][1]; cb+=e2*cols[k][2]; cw+=e2; } } }
    const r = tot>0 ? on/tot : (any ? 0 : 1);
    mv.max[i]=Math.round(d.max[i]*r); mv.min[i]=Math.round(d.min[i]*r);
    if(tint){ if(cw>0){ pr=cr/cw; pg=cg/cw; pb=cb/cw; } bands[0][i]=pr; bands[1][i]=pg; bands[2][i]=pb; }
    else if(bands) for(let q=0;q<3;q++){
      let bt=0, bo=0; for(let k=0;k<N;k++){ const v=V[k]; if(!v.max || !(w[k]>0) || !sb[k][q]) continue; const e=w[k]*Math.max(v.max[i],-v.min[i])*sb[k][q][i]; bt+=e; if(!mute[k]) bo+=e; }
      bands[q][i]=src[q][i]*(bt>0 ? bo/bt : r);
    }
  }
  mv.bL=bands?bands[0]:null; mv.bM=bands?bands[1]:null; mv.bH=bands?bands[2]:null;
  mv.rgbBands=!!tint;
  mv.ghost = any ? { binsPerBeat:d.binsPerBeat, beat0:d.beat0, lengthBeats:d.lengthBeats, min:d.min, max:d.max, bL:null, bM:null, bH:null } : null;
  mv.sig=sig; mv.dirty=true;
}
function deckDirty(d){
  if(!d) return; d.dirty=true;
  if(d.mixView) d.mixView.dirty=true;
  if(d.stemViews) for(const v of d.stemViews) v.dirty=true;
}
function applyStemTint(i){
  const d=decks[i]; if(!d || !d.stemViews) return;
  const t=stemTinted(i), mute=stemEffMutes(d.stems);
  d.stemViews.forEach((v,k)=>{ const fc=mute[k] ? STEM_MUTED_COL : t ? v.color : null; if(v.flatColor!==fc){ v.flatColor=fc; v.dirty=true; } });
}

// The central #hint overlay is ONLY for a connection problem; shown iff Live is not connected AND no deck has a clip.
let liveConnected = false;
// The overlay and the deck-RESIZE LOCK are the SAME predicate, applied TOGETHER here, never from separate call sites
// (/api/decks answers before the connection check, so a lock applied alone at launch was never revisited).
function updateHint(){
  const hint=document.getElementById("hint");
  if(hint) hint.classList.toggle("hidden", decksResizable());
  syncDeckResizeLock();
}
// Apply a CHANGE in the lock (divider + window bounds). Change-guarded; the flag is set BEFORE the calls so a relayout can't recurse.
let deckResizeLocked = null;                     // last applied state (null = never applied)
function syncDeckResizeLock(){
  const locked = !decksResizable();
  if(locked === deckResizeLocked) return;
  if(!panels.length) return;                     // rail not built yet: leaving the flag unset retries here
  deckResizeLocked = locked;
  orderBottomPanels();                           // the divider shows only when the decks are real
  relayoutNow(false);                            // library open -> it absorbs; closed -> re-hug + republish the OS min-height
}
async function loadDecks(){
  try {
    const data = await (await fetch("/api/decks",{cache:"no-store"})).json();
    live.tempo = data.tempo || live.tempo;
    decks = (data.decks||[]).map(decodeDeck);
    applyCueMode(data.cueMode);                    // show/hide the headphone buttons for Live's current Solo-vs-Cue mode
    updateHint();
    updateVersion(data.version);
    railCount = -1; syncRail();                    // force a rail rebuild for the fresh deck set
    if(window.Mixer) window.Mixer.syncLayout(shownDecks());   // the mixer's strip count follows the fresh deck set (mixer.js initialises before decks load)
    orderBottomPanels();                           // show/hide the divider before the relayout sizes the window
    relayoutNow(true);                             // the real deck COUNT is known: fit the decks + size the window
    if(window.djLibDecksChanged) window.djLibDecksChanged();   // the fresh deck set may already hold clips -> tint their Library rows
    requestFrame();
  } catch {}
}
// ONE path for every deck-count change (DECKS scrub + MIDI/keyboard).
function setDeckCount(v){
  if(!Number.isFinite(v)) return;
  displayCount = Math.max(1, Math.min(v, MAX_TRACKS));
  userSetCount = true;
  try{ uiPrefs.set("deckCount", String(displayCount)); }catch{}   // the last layout comes back at the next launch
  resize();                                                         // relayout lanes + mark textures dirty for new lane height
  scheduleRebuild(0);
  // Library OPEN: the library absorbs a count change; CLOSED: the window hugs the new count.
  relayoutNow(!(window.djLibOpen && window.djLibOpen()));
  updateDecksStat();
  // Rescan Live only when asking for MORE decks than exist; fewer is display-only (a rescan rebuilds every deck and drops the VU).
  if (displayCount > decks.length) scheduleRescan();
}
// MIDI/keyboard "Decks shown": step the shown count, clamped like the DECKS scrub.
window.djDeckStep = (delta) => {
  delta = Math.trunc(+delta || 0); if(!delta) return;
  const cap = decks.length ? Math.min(MAX_TRACKS, decks.length) : MAX_TRACKS;
  const cur = shownDecks() || displayCount;
  const n = Math.max(1, Math.min(cap, cur + delta));
  if(n !== cur) setDeckCount(n);
};
// Library load targets. decks[] already holds every audio track; "adding a deck" only shows one (never creates a track), capped by the set.
// djDeckNext: the deck that could be added (0-based), or -1.
window.djDeckNext = () => {
  const cap = Math.min(MAX_TRACKS, decks.length);
  const cur = shownDecks() || displayCount;
  return cur < cap ? cur : -1;
};
// djDeckReveal(i): show every deck up to i ("load on deck 5" shows 3-5); omitted = one more. Returns the deck shown or -1. Via setDeckCount.
window.djDeckReveal = (i) => {
  const cap = Math.min(MAX_TRACKS, decks.length);
  const cur = shownDecks() || displayCount;
  const want = (i == null || i === "" || !Number.isFinite(+i)) ? cur : Math.trunc(+i);   // no deck named = "one more" (+null would say deck 1)
  if(!(want >= 0 && want < cap)) return -1;
  if(want >= cur) setDeckCount(want + 1);
  return want;
};
// the header DECKS readout: the EFFECTIVE shown count
function updateDecksStat(){
  const el = document.getElementById("decksv"); if(!el) return;
  const n = shownDecks() || displayCount;
  if(el.textContent !== String(n)) el.textContent = String(n);
}
const MAX_TRACKS = 16;                                              // matches the server deck cap
const DECKS_STEP_PX = 32;                                           // px of header-scrub travel per deck step
let rescanTimer = null;
function scheduleRescan(){ clearTimeout(rescanTimer); rescanTimer=setTimeout(()=>{ fetch("/api/rescan",{cache:"no-store"}).catch(()=>{}); }, 400); }
function updateVersion(sv){
  const el = document.getElementById("status-build");
  if (sv && sv !== UI_VERSION){ el.textContent=`ui ${UI_VERSION} / srv ${sv}`; el.classList.add("stale"); el.onclick=()=>location.reload(); }
  else { el.textContent=`v${UI_VERSION}`; el.classList.remove("stale"); el.onclick=null; }
}

// ---------------- colors ----------------
function hexToRgb(h){ if(!/^#[0-9a-f]{6}$/i.test(h||"")) h="#39d0d8"; const n=parseInt(h.slice(1),16); return [(n>>16)&255,(n>>8)&255,n&255]; }
function hexToRgba(h,a){ const c=hexToRgb(h); return "rgba("+c[0]+","+c[1]+","+c[2]+","+a+")"; }
function lighten([r,g,b],t){ return [r+(255-r)*t, g+(255-g)*t, b+(255-b)*t]; }
function laneBg(i){ return "#0a0c11"; }   // all lanes share ONE dark background
// "mini-gradient": louder samples brighten toward white (EG_CAP / EG_SLOPE).
const EG_CAP = 0.58, EG_SLOPE = 0.6;   // was 0.5 / 0.5
function energyColor(base, peak){ const [r,g,b]=lighten(base, Math.min(EG_CAP, peak*EG_SLOPE)); return `rgb(${r|0},${g|0},${b|0})`; }
// "Flat colour" (colorMode "track"): the track colour with gentle shading; quiet only slightly darker (0.86x), loud lightens gently (cap 0.34).
function trackColor(base, amp){
  const t = amp<0?0:amp>1?1:amp, f = 0.86 + 0.14*t;     // quiet 0.86x (vivid, not muddy) -> full colour at mid+
  let r=base[0]*f, g=base[1]*f, b=base[2]*f;
  if(t>0.5){ const l=(t-0.5)/0.5*0.34; r+=(255-r)*l; g+=(255-g)*l; b+=(255-b)*l; }   // upper half lightens gently toward white (detail without washing)
  return `rgb(${r|0},${g|0},${b|0})`;
}
const CENTER_LINE = "rgba(200,212,232,0.18)";  // continuous center axis (visible through silent gaps)

// ---------------- DLL clock ----------------
function beatAt(i, t){
  if (!playing[i]){                                    // not advancing — park the playhead:
    const d = decks[i];                                //   CUED/PAUSED -> the needle (pausedBeat: where Pause froze it OR where you dragged/jumped a parked deck);
    if (d && d.pausedBeat != null) return d.pausedBeat; //   STOPPED -> the START MARKER (launch cue).
    return (d && d.startBeat != null) ? d.startBeat : (anchorBeat[i] || 0);   // (Live reports playing_position 0 stopped)
  }
  const ab = anchorBeat[i] || 0;                       // coalesce: decks past the initial 4 init lazily on first tick
  // UNWARPED: "beats" ARE seconds, so the position advances at exactly 1.0/s regardless of tempo.
  const rate = (decks[i] && decks[i].warping === false) ? 1 : (live.tempo / 60);
  return ab + (t - (anchorPerf[i] || t)) * rate / 1000;
}
// ---- drag + armed-move state ----
// drag: type "mini" (minimap scrub) or "wave" (main waveform drag). pending[i] = an ARMED MOVE on a PLAYING deck { target, offset, armStart, armMs }:
// deckCur = live clock + `offset`, arriving on the target at the downbeat; onTick clears it when the scrub lands. armFade[i] eases opacity back.
let drag = null, pending = [], glide = [], nudgeHold = [], armFade = [];
// gridWrite = server capability (tick `gw`; null until known); the Grid button needs it.
let gridWrite = null;
function sendGrid(o){ if(sock && sock.readyState===1) sock.send(JSON.stringify(o)); }
function syncGridButtons(){
  document.body.classList.toggle("gridwrite", gridWrite===true);
  for(let i=0;i<panels.length;i++){ const rec=panels[i]; if(rec && rec.padMode==="grid" && gridWrite!==true) setGridMode(i, false); }
}
// gridPrev[i] = an INSTANT preview of a pending grid edit { f: old->new, inv: new->old, t0 }: drawGridOverlay draws the NEW lines at inv(n) until the rebuilt deck lands.
let gridPrev = [];
function clearGridPreview(i){ if(gridPrev[i]){ gridPrev[i]=null; requestFrame(); } }
function setGridPreviewBpm(i, fromBpm, toBpm){                       // pivot = BEAT 0 (as the server's gridBpmSet)
  const d=decks[i]; if(!d || !(fromBpm>0) || !(toBpm>0)) return clearGridPreview(i);
  const r=toBpm/fromBpm; if(Math.abs(r-1)<1e-9) return clearGridPreview(i);
  gridPrev[i]={ f:(b)=>b*r, inv:(n)=>n/r, t0:performance.now() }; requestFrame();
}
function setGridPreviewShift(i, delta){                              // origin: delta = -playheadBeat -> line 0 lands on the playhead
  if(!Number.isFinite(delta) || Math.abs(delta)<1e-9) return clearGridPreview(i);
  gridPrev[i]={ f:(b)=>b+delta, inv:(n)=>n-delta, t0:performance.now() }; requestFrame();
}
// Toggle a deck's grid editor: entering snapshots the Cancel baseline (grid.begin); closing any way keeps edits. Tiles re-bake (the overlay owns the grid in grid mode).
function setGridMode(i, on){
  const rec=panels[i]; if(!rec) return;
  const d=decks[i];
  if(on){
    if(gridWrite!==true || !d || d.empty || d.noAudio || rec.padMode==="grid") return;   // an unwarped deck opens too: one live pad, WARP
    rec.prevPadMode = (rec.padMode==="snap") ? "cue" : rec.padMode;
    rec.padMode="grid";
    sendGrid({ t:"grid.begin", index:i });
    setStatus("Grid mode: drag the wave to put a kick under the playhead, tap 1.1.1 to make it the downbeat, drag the BPM (Shift = fine). Edits save as you go - Cancel restores the grid you started with.", "hint");
  } else {
    if(rec.padMode!=="grid") return;
    rec.padMode=rec.prevPadMode||"cue";
    gridPrev[i]=null;
    sendGrid({ t:"grid.end", index:i });                             // tell the server the editor closed: hardware jog/nudge stop routing to the glide
  }
  if(d && !d.empty) deckDirty(d);                                    // re-bake this lane's tiles with/without the baked beat lines
  buildPad(rec, i, decks[i]); requestFrame();
}
function gridErrText(code){
  if(code==="unwarped") return "Unwarped track - press WARP in the grid editor to give it a grid first.";
  if(code==="notcopy") return "This deck holds a clip launched in Live itself - the app never warps or unwarps your set's clips. Load the track from the Library to get the app's own copy.";
  if(code==="notflat") return "This grid has tempo changes - set a BPM (or x2, /2) first to flatten it.";
  if(code==="align") return "Align needs distance - park on a clear beat well away from 1.1.1 first (if the tempo started far off, align once mid-track, then again at the end).";
  if(code==="loop") return "Exit the loop before glide-adjusting the grid.";
  if(code==="playing") return "Grid edits jump the audio on a playing deck - pause it first, or drag the wave for a smooth glide.";
  if(code==="failed") return "That grid change did not apply cleanly - nothing was saved. If the grid looks off, press Cmd/Ctrl+Z to undo.";
  if(code==="range") return "This clip's position looks damaged (a huge start/end range) - eject the deck and re-add the file in Live.";
  return "Beatgrid tools need the updated Remote Script - reinstall it in Settings and restart Live.";
}
// hot-cue chip hitboxes (canvas CSS coords), rebuilt every frame
let cueChips = [];
// chips queued during the per-lane pass, then drawn LAST (over the playhead). Each: { x(float), y0, slot, col, name, i }
let cueChipsToDraw = [];
function chipAt(px, py){ for(let k=cueChips.length-1;k>=0;k--){ const c=cueChips[k]; if(px>=c.x && px<=c.x+c.w && py>=c.y && py<=c.y+c.h) return c; } return null; }
// glide[i] = { delta, t0 }: after a drag the released-vs-resting offset decays over GLIDE_MS, so the wave glides instead of snapping.
const easeOut = x => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);   // cubic ease-out
function glideOffset(i, t){
  const gl = glide[i]; if(!gl) return 0;
  const k = (t - gl.t0) / GLIDE_MS;
  if(k >= 1){ glide[i] = null; return 0; }
  return gl.delta * (1 - easeOut(k));
}
function deckCur(i, t){
  if(drag && drag.i===i){
    const d=decks[i]||{}, beat0=d.beat0||0, len=d.lengthBeats||1;
    if(drag.type==="mini") return beat0 + drag.curFrac*len;            // minimap scrub: whole clip mapped across the panel (always GRAB)
    if(drag.type==="grid"){                                            // GRID drag: parked = carry the wave FREELY; playing = the live clock (the audio bends via the server ramp)
      if(playing[i]) return beatAt(i,t);
      return drag.startCur - (drag.acc||0)/zoom;                       // acc = Shift-geared px accumulated in mousemove (gearing flips mid-drag without a jump)
    }
    const off=(drag.curX - drag.downX)/(zoom*(drag.fine?FINE_DIVISOR:1));
    if(drag.nudge) return beatAt(i,t) - off;                           // NUDGE: track keeps PLAYING (live base) + fine hand offset — platter feel
    return drag.startCur - off;                                        // GRAB: frozen base + mouse offset (you carry the waveform to a spot)
  }
  if(pending[i]){
    const p=pending[i];
    if(p.kind==="launch") return p.target;                                              // LAUNCH: frozen at the landing beat while the fill rises
    if(p.kind==="seek" || p.kind==null){ const c=beatAt(i,t)+p.offset+glideOffset(i,t); return Math.min(p.target, c); }   // SEEK: scroll INTO the target and hold (never overshoot)
    // stop / swap: still playing until the boundary: keep the live position; slip: the loop below still folds the head until the landing
  }
  const tl = decks[i] && decks[i].loopTail, lp = decks[i] && (decks[i].loop || (tl && !(t >= tl.foldEnd) ? tl : null));   // active beat-loop (or a leaving one until its line): BOUNCE the playhead within [inBeat, inBeat+beats]
  if(lp && playing[i]){
    const base = beatAt(i,t) + glideOffset(i,t);
    if(base >= lp.inBeat - 1e-3) return lp.inBeat + ((((base-lp.inBeat)%lp.beats)+lp.beats)%lp.beats);   // entered -> wrap into the loop
    return base;                                                      // quantized loop: still playing INTO the region (not entered yet)
  }
  return beatAt(i, t) + glideOffset(i, t);                            // not dragging: the true live clock + any post-release glide
}
function clearPending(i){ pending[i]=null; requestFrame(); }          // local-only: drop the armed-move visual (no server message)
function sendCancel(i){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"cancel", index:i })); }
// The scrub LANDED: drop the fill, ease opacity back, glide only the tiny residual.
function landArmed(i, auth, t){
  const p=pending[i]; if(!p) return;
  pending[i]=null; armFade[i]={t0:t};
  if(txn[i] && (txn[i].kind==="seek" || txn[i].kind==="loop")) clearTxn(i);   // a Cue / quantized-Jump / loop-exit pulse was riding this move -> stop it
  const resid=p.target-auth;
  glide[i]=(Math.abs(resid)>1e-3 && Math.abs(resid)<0.6) ? { delta:resid, t0:t } : null;
  requestFrame();
}
// CANCELLED (ESC / server abort): glide back to the live position.
function revertArmed(i){
  const p=pending[i]; if(!p) return;
  const now=performance.now();
  pending[i]=null; armFade[i]= (p.opaque || (p.hold && now - p.armStart < HOLD_VIS_MS)) ? null : {t0:now};   // opaque kinds (stop/swap) never dimmed -> no fade-back; an ungated cue-hold arm drew nothing -> no fade
  if(txn[i] && (txn[i].kind==="seek" || txn[i].kind==="loop")) clearTxn(i);   // cancel -> stop the Cue/Jump/loop-exit pulse too
  if(p.kind==="stop") clearStopHint(i);                                   // the stop is not coming: drop the sticky ESC line (it also gates every hover hint)
  glide[i]=Math.abs(p.offset)>1e-3 ? { delta:p.offset, t0:now } : null;   // display was at live+offset -> ease the offset back to 0 (live)
  requestFrame();
}
// Server-armed transition on deck i (launch / stop / swap) at the next boundary, timed by fillMs. A cue-hold arm (hold flag) stays
// invisible until the MESSAGE age proves a hold, so a tap draws nothing (covers MIDI/keyboard too).
const HOLD_VIS_MS = 180;
function armFromServer(i, kind, landingBeat, fillMs, mode, hold, jump){
  const d=decks[i]; if(!d || d.empty) return;
  const now=performance.now();
  // A relocate's server-timed arm MERGES into the drag's own pending (Live's song clock is always right); only the fill timing is adopted.
  if(kind==="seek" && pending[i] && pending[i].kind==="seek"){
    pending[i].wall=true; pending[i].armStart=now; pending[i].armMs=Math.max(0,fillMs||0);
    if(jump && landingBeat!=null) pending[i].target=landingBeat;          // a beat jump pressed again while it waits: the landing moves with it
    requestFrame(); return;
  }
  const opaque = (kind==="stop" || kind==="swap");                       // still-playing transitions keep full opacity; launch goes translucent
  pending[i] = { kind, target:(landingBeat!=null?landingBeat:0), offset:0, armStart:now, armMs:Math.max(0,fillMs||0),
                 wall:true, live0:0, beatsLeft:0, color:(kind==="stop"?ARMED_FILL_STOP:ARMED_FILL), opaque, mode:mode||null, hold:!!hold };
  if(kind==="stop") showStopHint(i, mode);                              // a pending stop/pause -> persistent status + ESC hint
  // MIDI/Live-triggered transitions get the same button pulse a click gets, only when nothing is pulsing yet.
  if(!txn[i] && kind==="slip"){ const rec=panels[i], pad=rec && rec.padMode==="loop" && rec.grid ? [...rec.grid.children].find((b)=>b.classList.contains("on")) : null; armTxn(i, pad || (rec && rec.btns && rec.btns.play), "loop"); }   // a MIDI / keyboard loop exit: the lit loop pad pulses (Play when the pads are not shown)
  else if(!txn[i]){ const b=panels[i]&&panels[i].btns; if(b&&b.play) armTxn(i, b.play, kind==="stop"?"stop":(kind==="seek"?"seek":"launch")); }   // a SEEK arm lands on arrival; arming "launch" for it pulsed until the failsafe
  requestFrame();
}
// armed-deck waveform opacity: full while dragged, ARMED_ALPHA while waiting, eased back on land/cancel.
function armedAlpha(i, t){
  if(drag && drag.i===i) return 1;                                   // actively dragging this deck -> full opacity (no translucency mid-drag)
  if(pending[i]) return (pending[i].opaque || (pending[i].hold && t - pending[i].armStart < HOLD_VIS_MS)) ? 1 : ARMED_ALPHA;   // stop/swap stay OPAQUE; a cue-hold arm stays opaque until proven
  const f=armFade[i]; if(!f) return 1;
  const k=(t-f.t0)/ARM_FADE_MS; if(k>=1){ armFade[i]=null; return 1; }
  return ARMED_ALPHA + (1-ARMED_ALPHA)*easeOut(k);
}
// ---- quantization-wait button pulse: a deferred command pulses its button until it LANDS ("launch" / "stop" / "seek" decide what clears it) ----
let txn = [];
function txnFailsafeMs(){ const g=quantGridBeats(4)||4, ms=(live.tempo>0? g*60/live.tempo*1000 : 2000)+2000; return Math.min(20000, Math.max(2500, ms)); }
// WAAPI, not CSS @keyframes: style recalcs (the rail's ~5 Hz refresh) reset CSS animations into a flicker.
function armTxn(i, btnEl, kind){
  clearTxn(i);                                                  // a new command replaces any prior pending one
  const timer = setTimeout(()=>clearTxn(i), txnFailsafeMs());   // failsafe: never leave a button pulsing forever
  const anim = (btnEl && btnEl.animate) ? btnEl.animate([{opacity:1},{opacity:.35},{opacity:1}], {duration:850, iterations:Infinity, easing:"ease-in-out"}) : null;
  txn[i] = { btnEl, kind, timer, anim };
}
function clearTxn(i){
  const tx=txn[i]; if(!tx) return; txn[i]=null;
  if(tx.timer) clearTimeout(tx.timer);
  if(tx.anim){ try{ tx.anim.cancel(); }catch{} }
}
// A deck STOPPED: PAUSE freezes at atBeat, STOP parks at the start marker. No animation.
function stoppedDeck(i, mode, atBeat){
  const d=decks[i]; if(d && !d.empty) d.pausedBeat = (mode==="pause") ? atBeat : null;
  clearTxn(i);                                                  // landed -> stop the button pulse
  clearStopHint(i);                                             // the pending stop/pause reached the boundary -> drop the "ESC to abort" hint
  glide[i]=null; clearPending(i); requestFrame();               // clearPending drops the red fill (the stop has landed)
  if(mode!=="pause") parkDeck(i, true);                         // full stop / track end -> re-park at the cue or first bar line (force: playing[i] flips next tick)
}
// Dragged beat -> target: quantize snaps by FLOOR to the launch grid (the cell the playhead is IN, as the server); NUDGE keeps it exact. Then wrap/clamp.
function targetForDrag(d, rawBeat, quantize){
  const beat0=d.beat0||0, len=d.lengthBeats||1, sig=d.sigNum||4;
  let pos = quantize ? quantizeBeat(rawBeat, sig) : rawBeat;
  if(d.looping!==false) pos=beat0+((((pos-beat0)%len)+len)%len); else pos=Math.max(beat0,Math.min(beat0+len,pos));
  return pos;
}
// Cue/drop label "bar.beat.sixteenth", only as deep as the snap grid warrants; wrapped into the loop first. 1-indexed like Live.
function cuePos(d, beat, gb){
  const beat0=d.beat0||0, len=d.lengthBeats||1, sig=d.sigNum||4, EPS=1e-6;
  const pos = d.looping!==false ? beat0+((((beat-beat0)%len)+len)%len) : beat;
  const bar = Math.floor(pos/sig + EPS)+1;
  if(!(gb>0) || gb>=sig-EPS) return `${bar}`;                          // whole-bar (or coarser) snap -> bar only
  const inBar = pos-(bar-1)*sig;                                       // beats from this bar's downbeat (0..sig)
  const beatNum = Math.floor(inBar + EPS)+1;
  if(gb>=1-EPS) return `${bar}.${beatNum}`;                            // beat-level snap (1/4, 1/2) -> bar.beat
  const sixteenth = Math.floor((inBar-(beatNum-1))*4 + EPS)+1;         // which 16th within the beat (1..4)
  return `${bar}.${beatNum}.${sixteenth}`;                             // sub-beat snap -> bar.beat.16th
}
// Live's launch quant grid in beats (mirrors the server)
let liveQuant = "q_bar";
function quantGridBeats(sig){
  switch(liveQuant){
    case "q_no_q": return 0;
    case "q_8_bars": return 8*sig; case "q_4_bars": return 4*sig; case "q_2_bars": return 2*sig; case "q_bar": return sig;
    case "q_half": return 2; case "q_half_triplet": return 4/3; case "q_quarter": return 1; case "q_quarter_triplet": return 2/3;
    case "q_eight": return 0.5; case "q_eight_triplet": return 1/3; case "q_sixtenth": return 0.25; case "q_sixtenth_triplet": return 1/6; case "q_thirtytwoth": return 0.125;
    default: return sig;
  }
}
function quantizeBeat(beat, sig){ const g=quantGridBeats(sig); if(!g) return beat; return Math.round(beat/g)*g; }   // NEAREST grid line = smallest shift
// label for the global launch quantization
const QUANT_LABEL={ q_no_q:"Off", q_8_bars:"8 Bar", q_4_bars:"4 Bar", q_2_bars:"2 Bar", q_bar:"1 Bar",
  q_half:"1/2", q_half_triplet:"1/2T", q_quarter:"1/4", q_quarter_triplet:"1/4T",
  q_eight:"1/8", q_eight_triplet:"1/8T", q_sixtenth:"1/16", q_sixtenth_triplet:"1/16T", q_thirtytwoth:"1/32" };
// Returns true iff a SHOWN deck's beat or play state changed (only then repaint; the mixer's heartbeat ticks must not force paints).
function onTick(beats, playArr, tempo, isPlaying, t, ages, ts){
  if(!tempoScrubbing) live.tempo = tempo;   // while scrubbing the header BPM, keep the optimistic value
  live.isPlaying = isPlaying;
  // transit = this tick's wire+dispatch delay (via clksync), subtracted with the server-side age.
  const transit = (ts!=null && srvOffset!=null) ? Math.max(0, Math.min(80, t - (ts + srvOffset))) : 0;
  hudNoteTick(t, ages, transit);            // HUD: tick arrival cadence + END-TO-END position-sample age (transit + server age)
  let vis = false; const nShown = shownDecks();
  for (let i=0;i<beats.length;i++){
    // MID-LOAD freeze: the veil is up and the new clip hasn't arrived: free-run the clock and ignore the OLD clip's stop (else it jumps to its start).
    const lc = loadChips[i];
    if (lc && !lc.arrived) { lastAuth[i] = beats[i]; continue; }
    if (lc && lc.revealing && clkInit[i]===true) {                     // reveal only once the new clip advances SMOOTHLY (3 small-delta ticks), so its settle stays under the veil
      const a = beats[i];
      lc.stable = (lc.lastA!=null && Math.abs(a-lc.lastA)<1.2) ? (lc.stable||0)+1 : 0;
      lc.lastA = a;
      if (lc.stable>=3) fadeDeckLoading(i);
    }
    const wasPlaying = playing[i];
    playing[i] = !!(playArr && playArr[i]);
    if (playing[i] !== wasPlaying) {   // tell the Library a deck started (mark played, re-anchor Match) or stopped
      if (playing[i] && decks[i] && !decks[i].empty && decks[i].file && window.djLibPlayed) window.djLibPlayed(decks[i].file);
      else if (!playing[i] && window.djLibPlayingChanged) window.djLibPlayingChanged();
    }
    if (txn[i] && txn[i].kind==="launch" && !wasPlaying && playing[i]) clearTxn(i);          // play/resume landed -> stop the pulse
    if (pending[i] && pending[i].kind==="launch" && !wasPlaying && playing[i]) landArmed(i, beats[i], t);  // LAUNCH fill: the deck just started rolling -> drop the fill + ease opacity to full
    if (pending[i] && pending[i].kind==="launch" && pending[i].hold && playing[i] && wasPlaying && (t - pending[i].armStart) >= pending[i].armMs) landArmed(i, beats[i], t);   // a CUE-hold RELAUNCH on a playing deck has no start transition: land when the boundary passes
    if (playing[i] && decks[i] && decks[i].pausedBeat != null) decks[i].pausedBeat = null;  // actually rolling -> drop stale pause point
    const auth = beats[i], tl = decks[i] && decks[i].loopTail;
    if (tl && (!playing[i] || t >= tl.until || auth < tl.inBeat - 0.1 || auth > tl.inBeat + tl.beats + 0.1 || t - tl.t0 > LOOP_TAIL_MS)) decks[i].loopTail = null;   // the slip exit LANDED: the audio left the brace
    // ARMED scrub LANDED: clear once the audio REACHES the target, after the boundary (works for any jump size).
    if(pending[i] && (pending[i].kind==="seek" || pending[i].kind==="slip")){   // slip = a loop exit waiting on its line
      const p = pending[i], dt = t - p.armStart, dd = auth - p.target;
      if(p.kind==="slip"){ if(!decks[i] || !(decks[i].loop || decks[i].loopTail)){ p.target=auth; landArmed(i, auth, t); } else if(dt > p.armMs + 1000) landArmed(i, auth, t); }   // lands when the audio leaves the loop, never on a fixed beat (the head runs on past the line)
      // UNWARPED: the relaunch blips ~0 before the target, so land on ARRIVAL (at or just past the target), no clock gate.
      else if(decks[i] && decks[i].warping===false ? (dd >= -0.25 && dd < 1.5)
                                              : (dt >= p.armMs && Math.abs(dd) < 0.25)) landArmed(i, auth, t);   // boundary passed AND audio is at the target -> resume
      else if(dt > p.armMs + 1000) landArmed(i, auth, t);                                    // backstop: never visibly landed ~1 s past the boundary -> clear
    } else if(pending[i] && pending[i].wall && (t - pending[i].armStart) > pending[i].armMs + 1500){
      if(pending[i].kind==="stop") clearStopHint(i);                                         // safety net: the transition never arrived -> drop the fill (and any stop hint)
      else if(pending[i].kind==="launch" && !playing[i]) setStatus(`${deckLabel(i)} did not start - is its track enabled in Live? (a deactivated/greyed track can't launch)`, "error");  // full fill but the clip never rolled: almost always a DEACTIVATED Live track, say so
      clearPending(i);                                                                       // (only catches a lost transition)
    }
    const changed = auth !== lastAuth[i];
    if (i < nShown && (changed || playing[i] !== wasPlaying)) vis = true;   // this shown deck advanced or its play-state flipped -> the picture moved, repaint
    lastAuth[i] = auth;
    // Anchor at the SAMPLE time: subtract the tick's age + transit (capped; absent = 0). Removes structured jitter the DLL would fight.
    const sampleT = t - Math.min(150, transit + (ages && ages[i] > 0 ? ages[i] : 0));
    if (!clkInit[i]) { anchorBeat[i]=auth; anchorPerf[i]=sampleT; clkInit[i]=true; errHist[i]=null; continue; }
    if (!playing[i]) { anchorBeat[i]=auth; anchorPerf[i]=sampleT; errHist[i]=null; continue; }     // frozen/scrub: follow exactly
    if (!wasPlaying) { anchorBeat[i]=auth; anchorPerf[i]=sampleT; errHist[i]=null; continue; }     // just started
    if (!changed) continue;                                                // no fresh sample: keep predicting
    const predicted = beatAt(i, sampleT);                                  // where the clock said we were AT the sample time
    const err = auth - predicted;
    // Just-nudged HOLD: free-run until Live's relative move shows up (or a timeout), else the DLL erodes the optimistic shift.
    if (nudgeHold[i] != null) {
      if (Math.abs(err) < 0.05 || t - nudgeHold[i] > NUDGE_HOLD_MS) nudgeHold[i] = null;
      errHist[i] = null;                                                   // errors across the optimistic shift are meaningless: restart the median window
      continue;
    }
    const dk=decks[i];
    // loop PERIOD for smoothing wraps (a beat-loop's `beats`, or the looping clip's length)
    const dl = dk && (dk.loop || dk.loopTail);
    const P = (dl && playing[i]) ? dl.beats : ((dk && dk.looping!==false) ? dk.lengthBeats : 0);
    const wrapThresh = (dl && playing[i]) ? Math.min(WRAP_THRESH, P*0.5) : WRAP_THRESH;  // short loops wrap by < WRAP_THRESH; detect those too
    if (Math.abs(err) <= wrapThresh) hudNoteErr(err);   // HUD: steady-state clock error only (a wrap/seek is not clock noise)
    if (Math.abs(err) > wrapThresh) {
      // A LOOP WRAP (a jump of ~ -P): continue SMOOTHLY by subtracting one period instead of snapping; a real seek still snaps hard.
      if (P > 0 && Math.abs(err + P) < P*0.5) { anchorBeat[i] = predicted - P; anchorPerf[i] = sampleT; }
      else { anchorBeat[i] = auth; anchorPerf[i] = sampleT; }
      errHist[i] = null;                                                   // hard re-anchor -> drop old error samples
    }
    else {
      // MEDIAN-filtered correction toward the median of the last ~9 errors: a jittered tick can't move the clock, real drift converges.
      const h = errHist[i] || (errHist[i] = []);
      h.push(err); if (h.length > 9) h.shift();
      const errF = medianOf(h);
      if (Math.abs(errF) > DEADBAND) {
        // SLEW-CAPPED: the clock never changes apparent speed by more than ~1% (battery latency waves otherwise modulate the scroll speed).
        // Both clocks are crystal-driven, so slow convergence costs nothing. A large offset takes the fast lane.
        let corr = errF * LOCK_GAIN;
        if (Math.abs(errF) < 0.15) { const cap = (decks[i] && decks[i].warping === false ? 60 : live.tempo) * 5.5e-6; corr = Math.max(-cap, Math.min(cap, corr)); }   // 1% of playback speed per ~33 ms tick (unwarped rate = 1.0/s)
        anchorBeat[i] = predicted + corr; anchorPerf[i] = sampleT;
        hud.corrAcc += Math.abs(corr);                       // HUD "corr": the speed-correction actually applied - reads ~0 while the clock free-runs
      }
      // within deadband: don't touch the anchor, the clock free-runs
    }
  }
  return vis;
}

// ---------------- sizing ----------------
function laneSig(){ return laneRects().map(R=>R.main.h+(R.stems ? "/"+R.stems.map(S=>S.h).join("/") : "")).join(","); }
// LANE GEOMETRY: lanes, deck controls and mixer strips split the stage by deckRowPx; a stem deck's row = its band + N stem lanes.
const STEM_ROW_GAP = 7, STEM_SECT_TOP = 2;                        // the panel's row gap; the section sits 2 px lower like the pad section
function stemToolH(size){ return size==="s" ? 0 : 22; }           // the tool row (Acapella, Instrumental, view, colour); S has no room for it, as for the pad section
function stemPadH(size){ return size==="s" ? 18 : 22; }           // a stem pad is a cue pad
function stemPadRows(i){ return Math.ceil(stemCount(i)/4); }      // rows of four, like the cue pads
// A stem lane is ONE MIXER KNOB ROW tall at L / XL (measured: L 55, XL 56); S and M lanes are thin, level only.
function stemLaneNat(size){ return size==="s" ? 22 : size==="m" ? 32 : size==="l" ? 55 : 56; }
var stemLaneRes = null;                                           // { size, px } resolved by the last fit
function stemLanePx(){ return stemLaneRes && stemLaneRes.size===deckSize ? stemLaneRes.px : stemLaneNat(deckSize); }
// the stem section: the tool row, then (lanes closed) the pad rows; lanes open, pads sit beside their lanes
function stemSectPx(i, size){ const t=stemToolH(size), tool=t ? STEM_ROW_GAP + STEM_SECT_TOP + t : 0; if(stemExpanded(i)) return tool; const r=stemPadRows(i); return (tool || STEM_ROW_GAP + STEM_SECT_TOP) + (tool ? STEM_ROW_GAP : 0) + r*stemPadH(size) + (r-1)*4; }
function deckExtraPx(i, size, lane){
  const c=stemCount(i); if(!c) return 0;
  const lanes = stemExpanded(i) ? c*lane : 0;
  if(wavesOnly) return lanes;
  const extra = Math.max(0, railFitFor(size) + stemSectPx(i, size) - deckRowHFor(size));
  const stemsMin = stemView(i)==="stems" ? Math.max(0, c*STEM_LANE_MIN - (deckRowHFor(size) + extra)) : 0;   // the Stems view splits the band; eight stems at S need it a little taller
  return extra + stemsMin + lanes;
}
function deckRowPx(i){ return (deckRowH || 200) + deckExtraPx(i, deckSize, stemLanePx()); }
function rowsFor(size, lane){ const n=shownDecks()||1; let s=n*deckRowHFor(size); for(let i=0;i<n;i++) s+=deckExtraPx(i, size, lane==null ? stemLaneNat(size) : lane); return s; }
function stemLaneCount(){ const n=shownDecks()||1; let c=0; for(let i=0;i<n;i++) if(stemExpanded(i)) c+=stemCount(i); return c; }
function resolveStemLane(size, avail){
  const c=stemLaneCount(); if(!c){ stemLaneRes=null; return; }
  const fit=Math.floor((avail - rowsFor(size, 0))/c);
  stemLaneRes={ size, px:Math.max(STEM_LANE_MIN, Math.min(stemLaneNat(size), fit)) };
}
var laneRectCache = { key:"", rects:[] };
function laneRects(){
  const n=shownDecks(), lane=stemLanePx();
  let key=H+"|"+n+"|"+(deckRowH|0)+"|"+lane+"|"+deckSize+(wavesOnly?"|w":"");
  for(let i=0;i<n;i++){ const c=stemCount(i); if(c) key+="|"+i+":"+c+stemView(i)[1]+":"+deckExtraPx(i, deckSize, lane); }
  if(key===laneRectCache.key) return laneRectCache.rects;
  const rows=[]; let tot=0; for(let i=0;i<n;i++){ const r=deckRowPx(i); rows.push(r); tot+=r; }
  const sc=tot>0 ? H/tot : 0, out=[]; let acc=0;
  for(let i=0;i<n;i++){
    const y=Math.round(acc*sc), yEnd=Math.round((acc+rows[i])*sc), R={ y, h:yEnd-y, main:null, stems:null, split:false, mixHidden:false }, c=stemCount(i), v=c ? stemView(i) : "mix";
    if(v==="split"){
      let a=acc+rows[i]-c*lane; const mEnd=Math.round(a*sc);
      R.main={ y, h:mEnd-y }; R.stems=[]; R.split=true;
      for(let k=0;k<c;k++){ const s0=Math.round(a*sc), s1=Math.round((a+lane)*sc); R.stems.push({ y:s0, h:s1-s0 }); a+=lane; }
    } else if(v==="stems"){                                   // the band IS the stem lanes; R.main keeps the row for the overlays
      R.main={ y, h:R.h }; R.stems=[]; R.mixHidden=true;
      for(let k=0;k<c;k++){ const s0=y+Math.round(R.h*k/c), s1=y+Math.round(R.h*(k+1)/c); R.stems.push({ y:s0, h:s1-s0 }); }
    } else R.main={ y, h:R.h };
    out.push(R); acc+=rows[i];
  }
  laneRectCache={ key, rects:out };
  return out;
}
function laneIndexAtY(y){ const rs=laneRects(); for(let i=0;i<rs.length;i++) if(y<rs[i].y+rs[i].h) return i; return rs.length ? rs.length-1 : 0; }
window.djLaneAt = (clientY)=>{ const r=cv.getBoundingClientRect(); return laneIndexAtY(clientY-r.top); };
window.djLaneRect = (i)=>{ const R=laneRects()[i]; return R ? { y:R.y, h:R.h } : null; };
window.djLaneBox = (i)=>{ const R=laneRects()[i], r=cv.getBoundingClientRect(); return R && r.width>0 && R.h>0 ? { x:r.left, y:r.top+R.y, w:r.width, h:R.h } : null; };   // a deck's waveform lane on screen: the load question sits in its middle
window.djDeckFlex = (i)=> deckFlexCss(i);

function markAllDirty(){ for (const d of decks) if (d && !d.empty) deckDirty(d); }
let rebuildTimer = null;
function scheduleRebuild(delay=110){ if(rebuildTimer)clearTimeout(rebuildTimer); rebuildTimer=setTimeout(()=>{ rebuildTimer=null; markAllDirty(); requestFrame(); },delay); }

// ---- envelope: TRUE asymmetric min/max -> per-column top[>=0] / bot[<=0] + ok mask. Box min/max over bins rules >= 1 bin/column (~100 px/beat);
// interpolated curve sampling rules <= 0.7 bins/column; a narrow crossfade between (where they converge numerically). ----
function computeEnvelope(d, x0Beat, ppb, N, looping){
  const bpb=d.binsPerBeat, beat0=d.beat0||0, len=d.lengthBeats, min=d.min, max=d.max, nb=max.length;
  const bL=d.bL, bM=d.bM, bH=d.bH, hasBand=!!(bL&&bM&&bH);
  const top=new Float32Array(N), bot=new Float32Array(N), ok=new Uint8Array(N);
  const cl=new Float32Array(N), cm=new Float32Array(N), chh=new Float32Array(N);      // per-column band mix (0..1)
  const samp=(arr,p)=>{ let i=Math.floor(p); if(i>nb-2)i=nb-2; if(i<0)i=0; return arr[i]+(arr[i+1]-arr[i])*(p-i); };
  const spanW=bpb/ppb, blend = spanW>=1 ? 1 : (spanW<=0.7 ? 0 : (spanW-0.7)/0.3);     // 1 = pure box min/max, 0 = pure curve
  for(let x=0;x<N;x++){
    const bA=x0Beat+x/ppb, bB=x0Beat+(x+1)/ppb;
    let wa,wb;
    if(looping){ wa=beat0+(((bA-beat0)%len)+len)%len; wb=wa+(bB-bA); }
    else { wa=bA; wb=bB; if(wa<beat0-1e-6 || wa>=beat0+len){ ok[x]=0; continue; } }   // outside one-shot
    const fa=(wa-beat0)*bpb, fb=(wb-beat0)*bpb;
    let lo=0,hi=0, bl=0,bm=0,bh=0;
    if(blend>0){                                                                      // box min/max component (the classic look)
      let i0=Math.floor(fa), i1=Math.ceil(fb); if(i0<0)i0=0; if(i1>nb)i1=nb; if(i1<=i0)i1=Math.min(nb,i0+1);
      for(let k=i0;k<i1;k++){ const a=min[k]/127,b=max[k]/127; if(a<lo)lo=a; if(b>hi)hi=b; }
      if(hasBand){ let sl=0,sm=0,sh=0; for(let k=i0;k<i1;k++){ sl+=bL[k]; sm+=bM[k]; sh+=bH[k]; }
        const c=(i1-i0)*255; bl=sl/c; bm=sm/c; bh=sh/c; }
    }
    if(blend<1){                                                                      // curve component: lerped edges + exact interior bin samples
      const k0=Math.max(0,Math.floor(fa)+1), k1=Math.min(nb-1,Math.ceil(fb)-1);
      let hiN=Math.max(0, Math.max(samp(max,fa),samp(max,fb))/127);
      let loN=Math.min(0, Math.min(samp(min,fa),samp(min,fb))/127);
      for(let k=k0;k<=k1;k++){ const a=min[k]/127,b=max[k]/127; if(a<loN)loN=a; if(b>hiN)hiN=b; }
      hi=blend*hi+(1-blend)*hiN; lo=blend*lo+(1-blend)*loN;
      if(hasBand){                                                                    // trapezoid average of the lerped band curves
        const s=fb-fa;
        let pl=samp(bL,fa), pm=samp(bM,fa), ph=samp(bH,fa), lN,mN,hN;
        if(s>1e-9){
          let il=0,im=0,ih=0, pp=fa;
          for(let k=k0;k<=k1+1;k++){
            const inside=k<=k1, p=inside?k:fb, w2=(p-pp)/2;
            const nl=inside?bL[k]:samp(bL,fb), nm=inside?bM[k]:samp(bM,fb), nh=inside?bH[k]:samp(bH,fb);
            il+=(pl+nl)*w2; im+=(pm+nm)*w2; ih+=(ph+nh)*w2; pl=nl; pm=nm; ph=nh; pp=p;
          }
          lN=il/(s*255); mN=im/(s*255); hN=ih/(s*255);
        } else { lN=pl/255; mN=pm/255; hN=ph/255; }
        bl=blend*bl+(1-blend)*lN; bm=blend*bm+(1-blend)*mN; bh=blend*bh+(1-blend)*hN;
      }
    }
    if(hasBand){ cl[x]=bl; cm[x]=bm; chh[x]=bh; }
    const G=WaveColors.cfg.ampGamma||1;                                                // FULLNESS: gamma < 1 lifts quiet content between transients; colour unaffected
    if(G!==1){ hi = hi>0?Math.pow(hi,G):0; lo = lo<0?-Math.pow(-lo,G):0; }
    if(WaveColors.cfg.symmetric){ const a=Math.max(hi,-lo); hi=a; lo=-a; }             // mirror top/bot (cleaner small)
    top[x]=hi; bot[x]=lo; ok[x]=1;
  }
  for(let p=0;p<WaveColors.cfg.envSmooth;p++){ smooth3(top,N); smooth3(bot,N); }       // optional light de-spike (shape)
  if(hasBand) for(let p=0;p<WaveColors.cfg.smooth;p++){ smooth3(cl,N); smooth3(cm,N); smooth3(chh,N); }  // calm colour transitions
  return { top, bot, ok, cl, cm, chh, hasBand };
}
// Spectral colour per column lives in colors.js (WaveColors.color).
const freqColor = (L,M,H,amp01) => WaveColors.color(L,M,H,amp01);
function smooth3(a,N){ let prev=a[0]; for(let x=0;x<N;x++){ const c=x<N-1?a[x+1]:a[x]; const v=0.25*prev+0.5*a[x]+0.25*c; prev=a[x]; a[x]=v; } }

// ---- beat grid baked INTO the texture (scrolls sub-pixel-smooth with the wave) ----
function bakeGrid(g, d, x0Beat, ppb, N, hCss){
  if(d.warping===false) return;                        // UNWARPED: no beatgrid, hard guard
  const sig=d.sigNum||4, first=Math.ceil(x0Beat-1e-6), last=Math.floor(x0Beat + N/ppb + 1e-6);
  for(let b=first;b<=last;b++){
    const x=Math.round((b-x0Beat)*ppb); if(x<-2||x>N+2) continue;
    const down=(((b%sig)+sig)%sig)===0;
    g.fillStyle = down ? "rgba(120,140,180,0.38)" : "rgba(90,105,140,0.12)";
    g.fillRect(x, 3, down?2:1, hCss-6);
  }
  // bar numbers over a one-bar-WIDER span, clipped to the tile, so a number crossing a seam draws in both tiles.
  if(ppb>16 && d.stemK==null){                                          // bar numbers on the main lane only
    g.font="11px ui-monospace,monospace"; g.textAlign="left"; g.textBaseline="top"; g.lineJoin="round";
    const firstDown=Math.floor((x0Beat-sig-1e-6)/sig)*sig;                // start one bar before the tile's left edge
    for(let b=firstDown; b<=last; b+=sig){
      const x=Math.round((b-x0Beat)*ppb);
      if(x+6>=N) continue;                                                // number starts past the tile's right edge -> the NEXT tile draws it
      const lbl=String(Math.floor(b/sig)+1);
      g.lineWidth=3; g.strokeStyle="rgba(8,11,16,0.92)"; g.strokeText(lbl, x+6, 4);   // dark outline; x+6 sits just right of the line, under a cue chip when one is here
      g.fillStyle="rgba(214,226,248,0.95)"; g.fillText(lbl, x+6, 4);
    }
  }
}

// ---- styled painter into ctx g: the smooth spectral envelope or rounded bars (cfg.bars); shape knobs from cfg; a faint centre axis. ----
function paintWave(g, d, x0Beat, ppb, N, hCss, looping, bake=true){
  const C=WaveColors.cfg, mid=hCss/2, amp=(hCss/2)*(d.stemK!=null ? C.stemAmpFrac : C.ampFrac);
  if(!d.max){                                                            // noAudio placeholder
    g.fillStyle=CENTER_LINE; g.fillRect(0, Math.round(mid), N, 1);
    g.fillStyle="rgba(255,90,90,0.25)"; for(let x=0;x<N;x+=6) g.fillRect(x,Math.round(mid)-1,3,2);
  } else {
    const base = hexToRgb(d.color);
    g.fillStyle=CENTER_LINE; g.fillRect(0, Math.round(mid), N, 1);        // centre axis (always; shows in gaps)
    if(d.ghost){
      const e=computeEnvelope(d.ghost, x0Beat, ppb, N, looping); g.fillStyle=STEM_GHOST;
      for(let x=0;x<N;){ if(!e.ok[x]){ x++; continue; } let x1=x; while(x1<N && e.ok[x1]) x1++;
        g.beginPath(); g.moveTo(x, mid-e.top[x]*amp); for(let k=x+1;k<x1;k++) g.lineTo(k, mid-e.top[k]*amp);
        for(let k=x1-1;k>=x;k--) g.lineTo(k, mid-e.bot[k]*amp); g.closePath(); g.fill(); x=x1; }
    }
    if(C.bars){
      paintBars(g, d, x0Beat, ppb, N, mid, amp, !!(d.bL&&d.bM&&d.bH), base);
    } else {
      const { top, bot, ok, cl, cm, chh, hasBand } = computeEnvelope(d, x0Beat, ppb, N, looping);
      // ONE horizontal gradient, one stop per column (pixel-stable), filled into the anti-aliased min/max envelope.
      const ink=sectionInk(d), b0=d.beat0||0, len0=d.lengthBeats||1;   // flat-style section ink (null on spectral styles)
      const flatBase=d.flatColor ? hexToRgb(d.flatColor) : null;
      const colAt=(x)=>{ const amp01=Math.max(top[x]||0, -(bot[x]||0));
        if(flatBase) return trackColor(flatBase, amp01);
        if(d.rgbBands) return trackColor([cl[x]*255, cm[x]*255, chh[x]*255], amp01);   // colour by stem: the per-bin blend rides the band slots
        if(C.colorMode==="track"){
          let bs=base;
          if(ink){ let bt=x0Beat+x/ppb; if(looping) bt=b0+(((bt-b0)%len0)+len0)%len0; bs=inkBaseAt(ink,bt,base); }
          return trackColor(bs, amp01);
        }
        return hasBand ? freqColor(cl[x],cm[x],chh[x],amp01) : energyColor(base, amp01); };
      const grad=g.createLinearGradient(0,0,N>1?N:1,0);
      const stride=N>4096 ? Math.ceil(N/4096) : 1;   // cap ~4k colour stops: one stop per px on a 16k texture is pure build cost for no visible gain
      for(let x=0;x<N;x+=stride) grad.addColorStop(N>1? x/(N-1) : 0, colAt(x));
      if(stride>1 && (N-1)%stride) grad.addColorStop(1, colAt(N-1));
      g.fillStyle=grad;
      for(let x=0;x<N;){
        if(!ok[x]){ x++; continue; }
        let x1=x; while(x1<N && ok[x1]) x1++;
        g.beginPath(); g.moveTo(x, mid-top[x]*amp);
        for(let k=x+1;k<x1;k++) g.lineTo(k, mid-top[k]*amp);   // top edge L->R
        for(let k=x1-1;k>=x;k--) g.lineTo(k, mid-bot[k]*amp);  // bottom edge R->L (bot<=0 => below centre)
        g.closePath(); g.fill();
        x=x1;
      }
    }
  }
  if(bake) bakeGrid(g, d, x0Beat, ppb, N, hCss);                         // grid baked on top (skipped in grid-edit mode: the vector overlay owns the lines)
  // The tile stays ALPHA-TRANSPARENT in the gaps: renderBlit paints laneBg() under it, and the cue-section tint shows through.
}

// ---- ROUNDED BARS mode: each bar from the ABSOLUTE bin data over its span, so a bar across a tile seam matches in both tiles. Knobs: barW, barGap, barRound.
function paintBars(g, d, x0Beat, ppb, N, mid, amp, hasBand, base){
  const C=WaveColors.cfg, beat0=d.beat0||0, len=d.lengthBeats, bpb=d.binsPerBeat, min=d.min, max=d.max, nb=max.length;
  const bL=d.bL, bM=d.bM, bH=d.bH, looping=d.looping!==false;
  const bw=Math.max(1, Math.round(C.barW)), pitch=Math.max(bw, bw + Math.round(C.barGap));
  const ink=sectionInk(d);                                               // flat-style section ink (null on spectral styles)
  const absX0=Math.round((x0Beat-beat0)*ppb);                            // this tile's first column in absolute-pixel space
  const first=Math.floor(absX0/pitch), last=Math.floor((absX0+N-1)/pitch);
  for(let bi=first; bi<=last; bi++){
    const lx=bi*pitch - absX0;                                           // local x of the bar's left edge (integer)
    if(lx+bw<=0 || lx>=N) continue;
    const ba=beat0 + (bi*pitch)/ppb, bb=beat0 + (bi*pitch+bw)/ppb;       // bar's absolute beat span
    const wa = looping ? beat0+(((ba-beat0)%len)+len)%len : ba;          // wrap into the clip
    const fa=(wa-beat0)*bpb, fb=fa+(bb-ba)*bpb;
    let i0=Math.floor(fa), i1=Math.ceil(fb); if(i0<0)i0=0; if(i1>nb)i1=nb; if(i1<=i0)i1=Math.min(nb,i0+1);
    let a=0, sl=0, sm=0, sh=0, n=0;
    for(let k=i0;k<i1;k++){ const lo=min[k]/127, hi=max[k]/127, m=Math.max(hi,-lo); if(m>a)a=m;
      if(hasBand){ sl+=bL[k]; sm+=bM[k]; sh+=bH[k]; } n++; }
    if(n===0) continue;
    g.fillStyle = d.flatColor ? trackColor(hexToRgb(d.flatColor), a) : d.rgbBands ? trackColor([sl/n, sm/n, sh/n], a)
      : C.colorMode==="track" ? trackColor(ink?inkBaseAt(ink,wa,base):base, a) : (hasBand ? freqColor(sl/(n*255), sm/(n*255), sh/(n*255), a) : energyColor(base, a));
    const half=Math.max(1, a*amp), r=Math.min(bw/2, half)*Math.max(0,Math.min(1,C.barRound));
    g.beginPath(); g.roundRect(lx, mid-half, bw, 2*half, r); g.fill();
  }
}

// "Repeat short loops" (default ON): a looping clip TILES the deck; OFF draws it once. Visual only. loopTiles(d) is the single truth for every tiling site; a toggle needs only a repaint.
let tileLoops = true;
try{ tileLoops = uiPrefs.get("optTileLoops") !== "0"; }catch{}
function loopTiles(d){ return !!(d && d.looping!==false) && tileLoops; }

// ---- LOOP / short-clip path: render ONE period once, blit per frame with seamless wrap ----
function buildLoopTex(d, laneH){
  const t0=performance.now();
  const hCss=Math.round(laneH), ppb=zoom, len=d.lengthBeats, beat0=d.beat0||0;
  const wCss=Math.max(1, Math.round(len*ppb));
  // The backing canvas must stay under the browser's ~32767px limit: at DPR > 2 a 16000 CSS px clip exceeds it, so drop the texture DPR
  // (uniformly, both axes) just enough to fit; blit uses the same texDpr.
  const texDpr=Math.min(DPR, 32000/wCss);
  const c=document.createElement("canvas");
  c.width=Math.max(1,Math.round(wCss*texDpr)); c.height=Math.max(1,Math.round(hCss*texDpr));   // never a 0-size source canvas (drawImage throws)
  const g=c.getContext("2d"); g.setTransform(texDpr,0,0,texDpr,0,0);
  paintWave(g, d, beat0, ppb, wCss, hCss, false);                        // one contiguous period (mapped directly)
  d.loopTex={ canvas:c, ppb, hCss, wCss, len, beat0, dpr:texDpr };
  noteBuild(performance.now()-t0);
}
// Stale textures rebuild ON A BUDGET (1 per frame, set in renderBlit) and STRETCH-BLIT meanwhile (beat-space mapping), so a zoom gesture costs ~0 rebuilds.
function ensureLoopTex(d, laneH){
  const hCss=Math.round(laneH), w=d.loopTex;
  if(!w){ buildLoopTex(d, laneH); d.dirty=false; d.tiles=null; return; }   // nothing to show yet (first load / branch flip) -> must build now
  if(!(d.dirty || w.ppb!==zoom || w.hCss!==hCss)) return;                  // fresh -> nothing to do
  if(d.dirty && rebuildBudget>0){ rebuildBudget--; buildLoopTex(d, laneH); d.dirty=false; d.tiles=null; return; }
  if(!d.dirty && !rebuildTimer) scheduleRebuild();   // stale via zoom/height with no rebuild pending (safety net) -> schedule one
  requestFrame();                                    // parked decks don't animate - keep painting until every deck converges
}
function blitLoopTex(d, leftBeat, y0, laneH){
  const t=d.loopTex, texH=t.canvas.height, texW=t.canvas.width, dpr=t.dpr;   // the texture's own device scale (may be < DPR, see buildLoopTex)
  // BEAT-space mapping: source px = beats * t.ppb (build zoom), dest px = beats * zoom (screen zoom); a stale texture stretches until its rebuild.
  if(loopTiles(d)){                                                       // tile across the screen, wrapping at the period
    let bt=(((leftBeat-t.beat0)%t.len)+t.len)%t.len;                      // beat offset into the period at the left screen edge
    let dx=0, guard=0;
    while(dx<W && guard++<1024){                                          // generous cap: a degenerate sub-beat loop at min zoom tiles in ~2px segments
      if(bt>=t.len-1e-6) bt=0;
      const segB=Math.min(t.len-bt, (W-dx)/zoom + 1e-6), segD=segB*zoom;
      if(segD<=0.01) break;
      ctx.drawImage(t.canvas, bt*t.ppb*dpr, 0, Math.min(texW, Math.max(1e-3, segB*t.ppb*dpr)), texH, dx, y0, segD, laneH);
      dx+=segD; bt+=segB;
    }
  } else {                                                                // one-shot: draw once, empty outside
    const x0=(t.beat0-leftBeat)*zoom, xA=Math.max(0,x0), xB=Math.min(W, x0+t.len*zoom);
    if(xB>xA) ctx.drawImage(t.canvas, ((xA-x0)/zoom)*t.ppb*dpr, 0, Math.max(1e-3,((xB-xA)/zoom)*t.ppb*dpr), texH, xA, y0, xB-xA, laneH);
  }
}

// ---- TILE CACHE (long clips): fixed-width pixel-aligned tiles, each rendered ONCE; scrolling only blits, the next tile prefetched. ----
const TILE_PX = 2048;          // CSS width of one cached tile
const TILE_CACHE_MAX = 10;     // tiles kept per deck (~20k px coverage); evict the farthest from the playhead
let tileBudget = 0;            // per-frame prefetch build budget (set in renderBlit) — caps build cost to ~1 tile/frame
let rebuildBudget = 0;         // per-frame STALE-texture rebuild budget: one lane per frame, stale content stretch-blits meanwhile
let texFlush = false;          // set by a style change: the next frame rebuilds every stale lane at once
// The cache is stamped with its zoom (tilesPpb) and DPR (tilesDpr); a stale cache drops on the budget and stretch-blits until then.
// Lane-height changes don't invalidate: each tile carries its height and the blit scales.
function ensureTileCache(d, hCss){
  if(!d.tiles){ d.tiles=new Map(); d.tilesPpb=zoom; d.tilesDpr=DPR; d.dirty=false; d.loopTex=null; return; }
  // Past 2x stretch either way a stale cache thrashes or turns to mush: restamp NOW (the visible ~2 tiles rebuild once).
  if(Math.abs(Math.log2(zoom/(d.tilesPpb||zoom)))>1){ d.tiles=new Map(); d.tilesPpb=zoom; d.tilesDpr=DPR; d.dirty=false; d.loopTex=null; return; }
  if(!(d.dirty || d.tilesPpb!==zoom || d.tilesDpr!==DPR)) return;
  if(d.dirty && rebuildBudget>0){ rebuildBudget--; d.tiles=new Map(); d.tilesPpb=zoom; d.tilesDpr=DPR; d.dirty=false; d.loopTex=null; return; }
  if(!d.dirty && !rebuildTimer) scheduleRebuild();   // stale via zoom/DPR with no rebuild pending (safety net) -> schedule one
  requestFrame();                                    // stretch-blit the stale tiles this frame; converge over the next frames
}
function tileCount(d){ return Math.max(1, Math.ceil((d.lengthBeats*(d.tilesPpb||zoom))/TILE_PX)); }
function buildTile(d, k, hCss){
  const t0=performance.now();
  const ppb=d.tilesPpb||zoom, dpr=d.tilesDpr||DPR, beat0=d.beat0||0;      // ALWAYS the cache's own scale, so a late tile matches its map
  const startBeat=beat0 + (k*TILE_PX)/ppb;                                // tile boundary on an integer pixel => pixel-aligned & byte-stable
  const c=document.createElement("canvas"); c.width=TILE_PX*dpr; c.height=Math.max(1,hCss*dpr);   // guard: 0-height source canvas makes drawImage throw
  const g=c.getContext("2d"); g.setTransform(dpr,0,0,dpr,0,0);
  const bake = !(panels[d.index] && panels[d.index].padMode==="grid") && d.warping!==false;    // grid editor open -> no baked lines; UNWARPED -> no lines at all
  paintWave(g, d, startBeat, ppb, TILE_PX, hCss, false, bake);            // linear content (loop wrap handled at blit)
  d.tiles.set(k, c);
  // Eviction distance must WRAP on a tiled loop (tile 0 sits beside tile n-1), or the two evict each other every frame (flicker at the seam).
  if(d.tiles.size>(d.tileMax||TILE_CACHE_MAX)){
    const n=tileCount(d), wrap=loopTiles(d);
    let far=-1, farD=-1;
    for(const key of d.tiles.keys()){
      if(key===k) continue;
      let dd=Math.abs(key-k); if(wrap) dd=Math.min(dd, n-dd);                 // circular distance on a tiled loop
      if(dd>farD){ farD=dd; far=key; }
    }
    if(far>=0) d.tiles.delete(far);
  }
  noteBuild(performance.now()-t0);
}
function blitTiles(d, leftBeat, y0, laneH, hCss){
  const p=d.tilesPpb||zoom, dpr=d.tilesDpr||DPR, s=zoom/p;                // p/dpr = the cache's content scale; s = screen px per content px (1 in the steady state)
  const beat0=d.beat0||0, Ppix=Math.max(1, d.lengthBeats*p), looping=loopTiles(d), n=tileCount(d);
  const start=(leftBeat-beat0)*p;                                          // content pixel at the left screen edge
  let dx=0, guard=0;
  while(dx<W && guard++<256){
    let cp=start+dx/s;
    if(looping){ cp=((cp%Ppix)+Ppix)%Ppix; if(Ppix-cp<1e-3) cp=0; }       // wrap into the clip; a hair below the loop end -> tile 0 (see the boundary note)
    else { if(cp<0){ dx+=Math.min(W-dx, Math.ceil(-cp*s)); continue; } if(cp>=Ppix) break; }   // outside one-shot
    // BOUNDARY SNAP: the device-px scroll snap lands cp on tile boundaries and float rounding leaves it a hair below, so floor() picks the
    // previous tile with segC ~0 and the rest of the lane blanks. Snap cp up onto the boundary (at the loop end = the wrap). Non-looping guards k+1<n.
    let k=Math.floor(cp/TILE_PX), within=cp-k*TILE_PX;
    if(within>TILE_PX-1e-3 && (looping || k+1<n)){ k++; within=0; if(looping && k>=n) k=0; }
    let segC=TILE_PX-within;
    if(looping) segC=Math.min(segC, Ppix-(k*TILE_PX+within));             // don't cross the loop boundary mid-segment (from the SNAPPED position)
    segC=Math.min(segC, (W-dx)/s);
    if(segC<=1e-4) break;                                                 // now only the genuine right screen edge
    let tile=d.tiles.get(k); if(!tile){ buildTile(d,k,hCss); tile=d.tiles.get(k); }   // visible & missing (load/seek) -> build now
    ctx.drawImage(tile, within*dpr,0, Math.max(1,segC*dpr),tile.height, dx,y0, segC*s,laneH);   // tile.height, not laneH*dpr: a tile from another lane height scales
    dx+=segC*s;
  }
}
function prefetchTiles(d, leftBeat, hCss){
  if(tileBudget<=0) return;
  const p=d.tilesPpb||zoom, s=zoom/p, beat0=d.beat0||0, Ppix=Math.max(1, d.lengthBeats*p), looping=loopTiles(d), n=tileCount(d);
  let cp=(leftBeat-beat0)*p + W/s + TILE_PX*0.5;                          // ~one screen + half a tile ahead of the right edge (content px)
  if(looping) cp=((cp%Ppix)+Ppix)%Ppix; else if(cp>=Ppix) return;
  const k=Math.floor(cp/TILE_PX);
  if(k>=0 && k<n && !d.tiles.has(k) && !d.tilePending){
    // Build OFF the paint frame (a 5-12 ms tile build inside a paint made it late); prefetch is a screen ahead, blitTiles builds synchronously as the last resort.
    tileBudget--; d.tilePending=true;
    setTimeout(()=>{ d.tilePending=false; if(d.tiles && d.max && !d.tiles.has(k)) buildTile(d,k,hCss); }, 0);   // the deck may have been swapped before the timeout ran
  }
}
// ---------------- renderer (offscreen bitmap, drawImage slice) ----------------
// During a GRAB drag every deck shows its downbeat lines, the one nearest the cursor highlighted with its bar number. Visual only.
// ONE source of truth for the GRAB snap (renderer and drop both read it): snap() = CEIL, the upcoming bar in front of the playhead.
function snapState(i, curX, t){
  const cx=Math.round(W*PLAYHEAD_FRAC), d=decks[i]||{}, sig=d.sigNum||4, gb=quantGridBeats(sig);
  const leftBeat=deckCur(i,t)-cx/zoom;                                 // deck-i clip beat at the left screen edge
  const cursorBeat=leftBeat+curX/zoom;                                 // deck-i clip beat under the cursor (= the playhead beat when curX is the playhead)
  const yBeat = gb>0 ? Math.ceil(cursorBeat/gb - 1e-6)*gb : cursorBeat;   // CEIL: next downbeat at/after the playhead; eps: exactly ON a downbeat reads that one
  return { sig, gb, leftBeat, yellow:{ beat:yBeat, bar:cuePos(d, yBeat, gb), x:(yBeat-leftBeat)*zoom } };   // bar = Ableton-style bar.beat.16th at the snap depth, loop-wrapped
}
function drawSnapGuides(t, laneH, cx, n){
  if(!(drag && (drag.type==="wave"||drag.type==="mini") && !drag.nudge)) return;   // GRAB or minimap scrub (same playhead indicator); not nudge
  if(!playing[drag.i]) return;     // PLAYING-deck seek only; a stopped deck's drag is drawDragHint's
  const i=drag.i, d=decks[i]; if(!d||d.empty) return;
  if(d.warping===false) return;    // UNWARPED: no grid, exact drop, so no snap marker
  if(!quantGridBeats(d.sigNum||4)) return;                            // no grid when quant is Off
  // ALIGN-AT-PLAYHEAD: the bar nearest the playhead cues and LOCKS there; the marker rides the playhead line.
  const R=laneRects()[i]; if(!R) return;
  const s=snapState(i, cx, t), y0=R.y; laneH=R.h;
  ctx.save();
  ctx.lineWidth=3; ctx.strokeStyle="#ffd24a";                                         // tick on the DOWNBEAT that will cue
  ctx.beginPath(); ctx.moveTo(s.yellow.x,y0+2); ctx.lineTo(s.yellow.x,y0+laneH-2); ctx.stroke();
  drawTickLabel(cx, y0, `cue bar ${s.yellow.bar}`, "#ffd24a", drag.type==="mini" ? "Hold Shift for precision" : null);   // label on the PLAYHEAD: bar.beat.16th of the snap point; the Shift hint only on a minimap scrub
  ctx.restore();
}
function renderBlit(t){
  ctx.fillStyle = "#08090d"; ctx.fillRect(0,0,W,H);
  ctx.imageSmoothingEnabled = true;
  // A style change (height drag, Style knob) rebuilds EVERY visible lane this frame so all change in lockstep; a per-deck budget left stem lanes trailing.
  const flush = texFlush; texFlush = false;
  tileBudget = flush ? 0 : 1;             // prefetch builds this frame; none on a flush (the next change would discard them)
  rebuildBudget = flush ? Infinity : 1;   // STALE lane-texture rebuilds this frame
  cueChips.length = 0; cueChipsToDraw.length = 0;   // rebuilt this frame -> hit-testing always matches what's drawn
  const rects = laneRects(), cx = Math.round(W*PLAYHEAD_FRAC), n = shownDecks();
  for (let i=0;i<n;i++){
    const d=decks[i], R=rects[i], y0=R.y, laneH=Math.max(1, R.h);   // floor at 1px: a 0px lane builds a 0-height texture and drawImage throws
    ctx.fillStyle=laneBg(i); ctx.fillRect(0,y0,W,laneH);
    if (!d){ continue; }                                  // transient null during a track rescan -> skip this frame
    if (d.empty){ continue; }                             // empty lane: just the dark background
    const cur=deckCur(i,t), leftBeat = cur - cx/zoom;
    if (d.noAudio){                                       // no-audio lane: name the reason in the lane (a dashed line alone reads as loading)
      ctx.font="12px system-ui, -apple-system, sans-serif"; ctx.textBaseline="top"; ctx.textAlign="left"; ctx.fillStyle="rgba(255,120,120,0.85)";
      ctx.fillText(`No waveform - ${d.reason || "audio unavailable"}${d.hint ? " (hover the deck name for the fix)" : ""}`, 10, y0+6);
    }
    // SUB-PIXEL CRAWL FIX: snap the texture blit's scroll to whole device px so tiles copy pixel-exact (a fractional offset resamples and
    // shimmers on dense clips). Overlays and the playhead keep the EXACT leftBeat; the DLL clock still drives the speed.
    const dpb = Math.max(1e-6, zoom*DPR), b0d = d.beat0||0;   // device px per beat; snap relative to beat0 so tile boundaries land on whole device px
    const leftBeatBlit = b0d + Math.round((leftBeat - b0d)*dpb)/dpb;
    drawCueBands(d, leftBeat, y0, laneH);                 // cue-section tint UNDER the transparent waveform, full strength
    const armA = armedAlpha(i, t);                        // < 1 while a move is armed (translucent preview)
    if (armA < 1) ctx.globalAlpha = armA;
    if (d.stemViews) applyStemTint(i);
    if (!R.mixHidden || !d.stemViews) blitLane(d.stemViews ? stemMainSrc(d, i) : d, leftBeat, leftBeatBlit, R.main.y, Math.max(1, R.main.h));   // the Stems view hides the sum only when there are stem lanes to show instead
    if (R.stems && d.stemViews) drawStemLanes(d, R, leftBeat, leftBeatBlit, armA);
    if (R.mixHidden && R.stems && d.stemViews) drawBarNumbers(d, leftBeat, R.stems[0].y, d.stems[0] ? stemPadLabel(i, 0) : "");   // Stems view: the first stem lane gets the bar numbers as an overlay
    if (d.br && brShow && playing[i]) drawBeatRepeats(i, d, R, leftBeat, leftBeatBlit, t);   // BEAT REPEAT: what a repeat plays, over the original
    // Live's warp-marker ticks are machinery: drawn only in grid mode or via the Style toggle. No start-marker flag (the parked playhead is the launch point).
    const gridOpen = panels[i] && panels[i].padMode==="grid";
    if(gridOpen || WaveColors.cfg.liveMarkers) drawMarkers(d, leftBeat, y0, laneH);   // live warp-marker overlay (no texture rebuild)
    if(gridOpen) drawGridOverlay(d, leftBeat, y0, laneH, i);   // grid mode: the overlay OWNS the lines and previews pending edits
    if (armA < 1) ctx.globalAlpha = 1;     // translucency applies to the WAVEFORM preview only; the fill + hint below are full-strength
    if (R.stems) drawStemSeparators(R);
    if (d.loop || d.loopTail) drawLoopRegion(d, leftBeat, y0, laneH);   // amber beat-loop bracket (full-strength, over the waveform)
    if (d.loop && ghostAt && ghostAt[i] && playing[i]) drawGhostHead(i, d, cur, t, cx, y0, laneH);   // SLIP: where the track would be had it never looped
    drawHotCues(d, leftBeat, y0, laneH, i);   // numbered/named hot-cue chips (full-strength, over the dim warp ticks + loop)
    drawArmedFill(i, y0, laneH, t);        // water-fill rising up the lane while a move waits for the quant boundary
    if (drag && drag.i===i && !d.empty && drag.type!=="grid") drawDragHint(d, i, y0, laneH, cx, t);   // live drag: nudge amount + stopped-deck park tick only
  }
  drawHotCueChips();                            // cue chips BEFORE the playhead so the red line draws over them
  drawSeparators(rects, n);                     // playhead -> one solid red line, separators don't cut gaps into it
  // Playhead: none with ZERO decks; DIM when no SHOWN lane has a clip; full once one does.
  if(n) drawPlayhead(cx, !decks.slice(0,n).some(d=>d&&!d.empty));
  if(brDim && brDim.length){ ctx.fillStyle="rgba(8,9,13,0.62)"; for(const [y,h] of brDim) ctx.fillRect(cx-3, y, 7, h); brDim.length=0; }   // Beat Repeat in Ins / Gate: the original is muted, so its head dims
  if(drag && drag.type!=="grid") drawSnapGuides(t, 0, cx, n);     // GRAB drag: snap-grid guides (grid drags never snap)
}

// ---------------- shared overlay drawing ----------------
// one continuous FULL-HEIGHT playhead, after the lane separators; dim = faint, no edges.
function drawPlayhead(cx, dim){
  const c=WaveColors.cfg, w=Math.max(1,Math.round(c.playheadWidth||1)), left=cx-((w-1)>>1);  // colour + width from the Style panel (w=1 => the classic 1px line)
  if(dim){ ctx.globalAlpha=0.17; ctx.fillStyle=c.playheadColor||"#ff3b30"; ctx.fillRect(left,0,w,H); ctx.globalAlpha=1; return; }
  ctx.fillStyle="rgba(0,0,0,0.45)"; ctx.fillRect(left-1,0,1,H); ctx.fillRect(left+w,0,1,H);    // contrast edges over bright peaks
  ctx.fillStyle=c.playheadColor||"#ff3b30"; ctx.fillRect(left,0,w,H);                          // no caps
}
// thin black divider between lanes (also cuts the playhead)
function drawSeparators(rects, n){
  ctx.fillStyle="#000";
  for(let i=1;i<n;i++){ const y=rects[i].y; ctx.fillRect(0, y-SEP_PX/2, W, SEP_PX); }
}
function blitLane(d, leftBeat, leftBeatBlit, y0, laneH){
  const fits = d.max && d.lengthBeats*zoom <= MAX_TEX_PX;
  if (fits){
    ensureLoopTex(d, laneH);
    if (d.loopTex) blitLoopTex(d, leftBeatBlit, y0, laneH);
  } else {
    ensureTileCache(d, laneH);
    blitTiles(d, leftBeatBlit, y0, laneH, laneH);
    prefetchTiles(d, leftBeat, laneH);                   // prefetch picks WHICH tile to build ~a screen ahead - the exact beat is fine (no pixel alignment needed)
  }
}
function drawStemLanes(d, R, leftBeat, leftBeatBlit, armA){
  const mute=stemEffMutes(d.stems);
  for(let k=0;k<R.stems.length;k++){
    const v=d.stemViews[k], S=R.stems[k]; if(!v || S.h<2) continue;
    if(d.stems[k] && d.stems[k].empty){ drawEmptyStem(S, armA); continue; }
    ctx.globalAlpha = armA*(mute[k] ? STEM_MUTED_A : 1);
    blitLane(v, leftBeat, leftBeatBlit, S.y, S.h);
  }
  ctx.globalAlpha = armA;
}
// a silent fill (no stem in this song): a quiet centre line, named where there is room
function drawEmptyStem(S, armA){
  ctx.globalAlpha = armA; ctx.fillStyle = "rgba(126,135,155,0.28)"; ctx.fillRect(0, S.y + (S.h>>1), W, 1);
  if(S.h >= 18 && !(wavesOnly || railHidden)){ ctx.font = "600 9px system-ui, -apple-system, sans-serif"; ctx.textBaseline = "middle"; ctx.textAlign = "left";
    const y = S.y + (S.h>>1), tw = ctx.measureText("NO STEM").width; ctx.fillStyle = "#08090d"; ctx.fillRect(8, y-6, tw+10, 12); ctx.fillStyle = "rgba(126,135,155,0.75)"; ctx.fillText("NO STEM", 13, y+0.5); }
}
function drawStemSeparators(R){
  ctx.fillStyle="rgba(0,0,0,0.9)";
  for(const S of R.stems) if(S.y!==R.y) ctx.fillRect(0, S.y, W, 1);   // the row's own top edge is the lane separator already
}
// bar numbers as an overlay (the Stems view has no sum lane to bake them into), as bakeGrid places them
function drawBarNumbers(d, leftBeat, y0, chipName){
  if(d.warping===false || zoom<=16) return;
  const sig=d.sigNum||4, last=Math.floor(leftBeat + W/zoom + 1e-6);
  let clear=0; if(chipName){ ctx.font="600 9px system-ui, -apple-system, sans-serif"; clear=8+Math.max(44, ctx.measureText(String(chipName).toUpperCase()).width+14)+6; }   // the lane's chip sits top left: a number under it is skipped
  ctx.font="11px ui-monospace,monospace"; ctx.textAlign="left"; ctx.textBaseline="top"; ctx.lineJoin="round";
  for(let b=Math.floor((leftBeat-sig-1e-6)/sig)*sig; b<=last; b+=sig){
    const x=Math.round((b-leftBeat)*zoom); if(x+6>=W) continue;
    const lbl=String(Math.floor(b/sig)+1); if(x+6<clear && x+6+ctx.measureText(lbl).width>8) continue;
    ctx.lineWidth=3; ctx.strokeStyle="rgba(8,11,16,0.92)"; ctx.strokeText(lbl, x+6, y0+4);
    ctx.fillStyle="rgba(214,226,248,0.95)"; ctx.fillText(lbl, x+6, y0+4);
  }
}
// warp markers as a LIVE overlay (not baked), so marker edits never rebuild the waveform.
// GRID-MODE overlay: beat ticks + bar lines + numbers, only on the lane whose editor is open; a pending edit (gridPrev) draws the NEW grid
// against the current audio at once. Loop-tiled lanes keep the baked grid.
function drawGridOverlay(d, leftBeat, y0, laneH, i){
  if(loopTiles(d) && d.max && (d.lengthBeats||1)*zoom <= MAX_TEX_PX) return;
  let pv=gridPrev[i];
  if(pv && performance.now()-pv.t0>6000){ gridPrev[i]=pv=null; }       // failsafe: never let a preview outlive a lost rebuild
  const f=pv?pv.f:null, inv=pv?pv.inv:null;
  const beat0=d.beat0||0, len=d.lengthBeats||1, sig=d.sigNum||4;
  const lo=Math.max(beat0, leftBeat), hi=Math.min(beat0+len, leftBeat + W/zoom);
  if(hi<=lo) return;
  const ppn = pv ? zoom*(inv(1)-inv(0)) : zoom;                        // px per NEW-grid beat (line spacing under preview)
  const showBeats = ppn >= 9, showNums = ppn > 16;
  const nLo=Math.ceil((f?f(lo):lo)-1e-6), nHi=Math.floor((f?f(hi):hi)+1e-6);
  ctx.save();
  if(showNums){ ctx.font="11px ui-monospace,monospace"; ctx.textAlign="left"; ctx.textBaseline="top"; ctx.lineJoin="round"; }
  for(let n=nLo; n<=nHi; n++){
    const bar = ((n % sig) + sig) % sig === 0;
    if(!bar && !showBeats) continue;
    const x=((inv?inv(n):n)-leftBeat)*zoom; if(x<-1||x>W+1) continue;
    ctx.globalAlpha = bar ? 0.55 : 0.2;
    ctx.fillStyle = bar ? "#f2cd7b" : "#9aa7b5";
    ctx.fillRect(Math.round(x), y0, bar?2:1, laneH);
    if(bar && showNums){                                               // bar numbers renumber LIVE on a 1.1.1 preview
      const lbl=String(Math.floor(n/sig)+1);
      ctx.globalAlpha=0.95; ctx.lineWidth=3; ctx.strokeStyle="rgba(8,11,16,0.92)"; ctx.strokeText(lbl, Math.round(x)+5, y0+4);
      ctx.fillStyle="#f2cd7b"; ctx.fillText(lbl, Math.round(x)+5, y0+4);
    }
  }
  ctx.restore();
}
function drawMarkers(d, leftBeat, y0, laneH){       // gated at the callsite: grid mode always, else the "Show Live warp markers" Style toggle (default off)
  const wb=d.warpBeats; if(!wb||!wb.length) return;   // warp markers = faint beat ticks; the bright cues are drawHotCues
  const beat0=d.beat0||0, len=d.lengthBeats;
  const tileLoop = loopTiles(d) && d.max && len*zoom <= MAX_TEX_PX;  // same path the blit tiles a loop
  ctx.save(); ctx.globalAlpha=0.4;                    // recede the warp markers so the hot cues read as the foreground layer
  if(tileLoop){
    const phase=(((leftBeat-beat0)%len)+len)%len, span=len*zoom;
    for(let k=0;k<wb.length;k++){
      const tp=(((wb[k]-beat0)%len)+len)%len;
      for(let x=((((tp-phase)%len)+len)%len)*zoom; x<W; x+=span) drawMarkerLine(x,y0,laneH);
    }
  } else {
    for(let k=0;k<wb.length;k++){ const x=(wb[k]-leftBeat)*zoom; if(x>=-1&&x<=W+1) drawMarkerLine(x,y0,laneH); }
  }
  ctx.restore();
}
// HOT CUES (d.hotCues = { slot -> beat }): a line + a chip, same clock/tiling math as drawMarkers.
const CUE_PALETTE = ["#e85555","#ef8b3f","#f2c24c","#4cbf5e","#2ec4be","#4f9cf2","#a673ee","#ec63aa"];   // hot-cue colours by slot (1..8), tuned for the dark background
// the 16 menu colours: the 8 slot defaults + 8 in-between hues, hue-sorted (chip text auto-contrasts via chipTextCol).
const CUE_PICKER = ["#e85555","#ef8b3f","#f2c24c","#ecd24e","#9fd24a","#4cbf5e","#36c47e","#2ec4be",
                    "#33c6d8","#4f9cf2","#5f78ef","#8a6bf0","#a673ee","#c45fe0","#ec63aa","#f06a92"];
// a per-cue colour OVERRIDE wins, else the slot default; imported Serato colours are never auto-applied.
function cueColor(e, slot){ return (e && e.color) || CUE_PALETTE[(((slot|0)-1)%8+8)%8] || HOTCUE_COL; }
function chipTextCol(hex){ const c=hexToRgb(hex); return (0.299*c[0]+0.587*c[1]+0.114*c[2])>140 ? "#0a0410" : "#ffffff"; }
// CUE-SECTION TINT: a `fill` cue washes the lane to the next cue (or clip end) UNDER the transparent waveform. Opt-in per cue.
const BAND_ALPHA = 0.16;   // translucent enough to keep the waveform coherent on the dark bg, strong enough to read a section at a glance
const OVERVIEW_BAND_ALPHA = 0.26;   // a touch stronger on the dense overview
const overviewBands = true;  // the overview tint is always on
// ONE source of truth for tinted sections: filled cue -> { slot, beat, end = next cue by beat or clip end }. Shared by drawCueBands and renderMini.
function filledBands(hc, beat0, len){
  if(!hc) return [];
  let anyFill=false; for(const slot in hc){ const e=hc[slot]; if(e && e.fill){ anyFill=true; break; } }   // cheap pre-scan: bail before allocating when nothing is tinted (runs every frame per deck)
  if(!anyFill) return [];
  const cues=[]; for(const slot in hc){ const e=hc[slot]; if(e&&Number.isFinite(e.beat)) cues.push({ beat:e.beat, slot:+slot, fill:!!e.fill, color:e.color }); }   // carry any colour override so the section tint matches the cue
  if(!cues.some(c=>c.fill)) return [];
  cues.sort((a,b)=>a.beat-b.beat);
  const endBeat=beat0+len, out=[];
  for(let k=0;k<cues.length;k++){ const c=cues[k]; if(!c.fill) continue;
    let bB=endBeat; for(let j=k+1;j<cues.length;j++){ if(cues[j].beat>c.beat+1e-6){ bB=cues[j].beat; break; } }
    if(bB>c.beat) out.push({ slot:c.slot, beat:c.beat, end:bB, color:c.color });   // carry the colour override so the tint matches the cue (else cueColor falls back to the slot default)
  }
  return out;
}
// FLAT-STYLE SECTION INK: on the track-coloured style a fill cue colours the WAVEFORM itself (baked into tiles; the "cues" handler marks dirty).
// Bands from filledBands with rgb pre-parsed; null unless a cue is flagged. The minimap's flat override uses the colorMode-agnostic form.
function sectionInkBands(d){
  const bands=filledBands(d.hotCues, d.beat0||0, d.lengthBeats||1);
  if(!bands.length) return null;
  for(const b of bands) b.rgb=hexToRgb(cueColor(b, b.slot));
  return bands;
}
// MAIN-WAVE ink: only on the flat style (colorMode "track") - baked into the tiles.
function sectionInk(d){
  if(WaveColors.cfg.colorMode!=="track") return null;
  return sectionInkBands(d);
}
function inkBaseAt(bands, beat, base){
  for(let k=0;k<bands.length;k++){ const b=bands[k]; if(beat>=b.beat && beat<b.end) return b.rgb; }
  return base;
}
function drawCueBands(d, leftBeat, y0, laneH){
  if(WaveColors.cfg.colorMode==="track") return;   // FLAT style: the ink carries the section, so no lane wash
  const beat0=d.beat0||0, len=d.lengthBeats||1;
  const bands=filledBands(d.hotCues, beat0, len); if(!bands.length) return;
  const tileLoop = loopTiles(d) && d.max && len*zoom <= MAX_TEX_PX;    // same path the blit tiles a loop
  for(const b of bands){
    const wpx=(b.end-b.beat)*zoom; ctx.fillStyle=hexToRgba(cueColor(b, b.slot), BAND_ALPHA);
    if(tileLoop){
      const phase=(((leftBeat-beat0)%len)+len)%len, span=len*zoom, tpA=(((b.beat-beat0)%len)+len)%len;
      for(let x=(((tpA-phase)%len)+len)%len*zoom - span; x<W; x+=span){  // start one period left so a band straddling the edge is caught
        const x0=Math.max(0,x), x1=Math.min(W, x+wpx); if(x1>x0) ctx.fillRect(x0,y0,x1-x0,laneH);
      }
    } else {
      const x0=Math.max(0,(b.beat-leftBeat)*zoom), x1=Math.min(W,(b.end-leftBeat)*zoom);
      if(x1>x0) ctx.fillRect(x0,y0,x1-x0,laneH);
    }
  }
}
function drawHotCues(d, leftBeat, y0, laneH, i){
  const hc=d.hotCues; if(!hc) return;
  const beat0=d.beat0||0, len=d.lengthBeats||1;
  const tileLoop = loopTiles(d) && d.max && len*zoom <= MAX_TEX_PX;
  for(const slot in hc){ const e=hc[slot]; if(!e||!Number.isFinite(e.beat)) continue;
    const b=e.beat, col=cueColor(e, slot), nm=e.name||"";
    if(tileLoop){
      const phase=(((leftBeat-beat0)%len)+len)%len, span=len*zoom, tp=(((b-beat0)%len)+len)%len;
      for(let x=((((tp-phase)%len)+len)%len)*zoom; x<W; x+=span) drawHotCueLine(x,y0,laneH,+slot,col,nm,i);
    } else { const x=(b-leftBeat)*zoom;
      if(e.auto && e.loop && !d.loop && d.looping===false && d.warping!==false) drawAutoLoop(x, e.loop*(d.sigNum||4)*zoom, y0, laneH);
      if(x>=-1&&x<=W+1) drawHotCueLine(x,y0,laneH,+slot,col,nm,i); }
  }
}
// LOOP WHEN REACHED: the waiting loop, a quiet amber bracket along the lane's foot (the live loop is drawLoopRegion)
function drawAutoLoop(xIn, w, y0, laneH){
  const xOut=xIn+w; if(xOut<-2 || xIn>W+2) return;
  const yb=y0+laneH-3, x0=Math.max(-2,xIn), x1=Math.min(W+2,xOut);
  ctx.save(); ctx.fillStyle=LOOP_COL; ctx.globalAlpha=0.6;
  ctx.fillRect(x0, yb, Math.max(0,x1-x0), 2);
  if(xIn>=-2) ctx.fillRect(Math.round(xIn*DPR)/DPR, yb-6, 1, 8);
  if(xOut<=W+2) ctx.fillRect(Math.round(xOut*DPR)/DPR-1, yb-6, 1, 8);
  ctx.restore();
}
// the cue LINE only; the CHIP is queued and drawn AFTER the playhead (drawHotCueChips) so it sits on top.
function drawHotCueLine(x,y0,laneH,slot,col,name,i){
  const xa=Math.round(x*DPR)/DPR;
  ctx.fillStyle="rgba(8,11,16,0.55)"; ctx.fillRect(xa-1,y0,1,laneH); ctx.fillRect(xa+2,y0,1,laneH);   // dark contrast edges
  ctx.fillStyle=col; ctx.fillRect(xa,y0,2,laneH);                                                     // 2px line in the cue's colour
  cueChipsToDraw.push({ x, y0, slot, col, name, i });   // FLOAT x: the chip glides sub-pixel (no per-frame rounding jitter)
}
// Chips are drawn last, at float positions, and their rects recorded in cueChips for hit-testing.
function drawHotCueChips(){
  if(!cueChipsToDraw.length) return;
  ctx.save();
  ctx.font="800 11px system-ui"; ctx.textAlign="left"; ctx.textBaseline="middle";
  for(const c of cueChipsToDraw){
    const label=(c.name&&c.name.length)?c.name:String(c.slot), tw=Math.ceil(ctx.measureText(label).width);
    const padX=7, ch=17, cw=tw+padX*2;
    // chip to the RIGHT of the line at the bar-number row, covering the baked number (bakeGrid nudges numbers right). Not rounded.
    let left=c.x+4; left=Math.max(2,Math.min(W-cw-2,left));
    const top=c.y0+2;
    roundRect(left,top,cw,ch,6); ctx.fillStyle=c.col; ctx.fill();       // clean rounded fill (pad-button style)
    ctx.lineWidth=1; ctx.strokeStyle="rgba(8,11,16,0.55)"; ctx.stroke();// nice rounded border
    ctx.fillStyle=chipTextCol(c.col); ctx.fillText(label, left+padX, top+ch/2+0.5);
    if(c.i!=null) cueChips.push({ i:c.i, slot:c.slot, x:left, y:top, w:cw, h:ch });
  }
  ctx.restore();
}
function drawMarkerLine(x,y0,laneH){
  const w=Math.max(1,Math.round(WaveColors.cfg.markerWidth)), xs=Math.round(x*DPR)/DPR;   // device-pixel aligned => crisp
  ctx.fillStyle="rgba(0,0,0,0.4)"; ctx.fillRect(xs-1,y0,1,laneH); ctx.fillRect(xs+w,y0,1,laneH);  // dark contrast edges
  ctx.fillStyle=WaveColors.cfg.markerColor; ctx.fillRect(xs,y0,w,laneH);                  // colour + width from Style panel
}
// The active beat-LOOP: an amber bracket over the full-track waveform (the playhead wraps inside; no zoom). DJ loops render one-shot, so x = (beat - leftBeat) * zoom.
function drawLoopRegion(d, leftBeat, y0, laneH){
  const lp=d.loop || d.loopTail; if(!lp) return;
  const xIn=(lp.inBeat-leftBeat)*zoom, xOut=(lp.inBeat+lp.beats-leftBeat)*zoom;
  if(xOut<-2 || xIn>W+2) return;
  const a=lp.exit ? 1-(performance.now()-(lp.exitT0||0))/LOOP_FADE_MS : 1; if(a<=0) return;   // an exit fades the bracket out from the press (the loop plays on to its line)
  const x0=Math.max(-2,xIn), x1=Math.min(W+2,xOut);
  ctx.save();
  ctx.fillStyle=LOOP_COL; ctx.globalAlpha=0.14*a; ctx.fillRect(x0,y0,Math.max(0,x1-x0),laneH); ctx.globalAlpha=a;  // tinted region
  for(const [x,left] of [[xIn,true],[xOut,false]]){
    if(x<-2||x>W+2) continue;
    const xa=Math.round(x*DPR)/DPR;
    ctx.fillStyle="rgba(8,11,16,0.55)"; ctx.fillRect(xa-1,y0,1,laneH); ctx.fillRect(xa+1,y0,1,laneH);            // dark contrast edges
    ctx.fillStyle=LOOP_COL; ctx.fillRect(xa,y0,1,laneH);                                                         // bright edge line
    ctx.beginPath(); if(left){ ctx.moveTo(xa,y0); ctx.lineTo(xa+6,y0); ctx.lineTo(xa,y0+6); } else { ctx.moveTo(xa,y0); ctx.lineTo(xa-6,y0); ctx.lineTo(xa,y0+6); } ctx.closePath(); ctx.fill();  // corner flag pointing inward
  }
  ctx.restore();
}
// ---- SLIP LOOP (docs/transport-cue.md 7f): the virtual head rides the tick; drawn as a dashed ghost of the playhead ----
var ghostAt = [];   // var: renderBlit may run before this line executes (TDZ)
function slipTick(vh, now, ts){
  if(!vh && !ghostAt.some(Boolean)) return;
  const transit = (ts!=null && srvOffset!=null) ? Math.max(0, Math.min(80, now - (ts + srvOffset))) : 0, tt = now - transit;
  const n = Math.max(ghostAt.length, vh ? vh.length : 0);
  for(let i=0;i<n;i++){
    const v = vh ? vh[i] : null;
    if(v==null){ ghostAt[i]=null; continue; }
    const g = ghostAt[i];
    if(g && Math.abs(g.beat + (tt-g.t)*live.tempo/60000 - v) < 0.03) continue;   // on course: keep predicting (re-anchoring every tick would jitter)
    ghostAt[i] = { beat:v, t:tt };
  }
}
function drawGhostHead(i, d, cur, t, cx, y0, laneH){
  const g=ghostAt[i], L=d.loop.beats; if(!g) return;
  let b = g.beat + (t-g.t)*live.tempo/60000;
  if(L>0){ const k=Math.round((b-cur)/L), r=b-cur-k*L; if(Math.abs(r)<0.08) b=cur+k*L; }   // Live keeps the loop head on the same phase: ride its smooth clock
  const x=Math.round((cx + (b-cur)*zoom)*DPR)/DPR; if(x<-4 || x>W+4) return;
  ctx.save();
  const col=WaveColors.cfg.playheadColor||"#ff3b30";
  for(let y=y0+6; y<y0+laneH; y+=7){ const h=Math.min(4, y0+laneH-y); ctx.fillStyle="rgba(8,11,16,0.5)"; ctx.fillRect(x-1,y,3,h); ctx.fillStyle=col; ctx.fillRect(x,y,1,h); }   // dashed: a head you do not hear
  ctx.fillStyle=col; ctx.beginPath(); ctx.moveTo(x-4,y0); ctx.lineTo(x+5,y0); ctx.lineTo(x+0.5,y0+5); ctx.closePath(); ctx.fill();
  ctx.restore();
}
// ---- BEAT REPEAT OVERLAY (docs/stems.md 9): the slice a Beat Repeat on this deck's track plays, and its own head ----
var brShow=true; try{ brShow = uiPrefs.get("optBeatRepeat")!=="0"; }catch{}
var BR_COL="#b69cff";
var brDim=[];
function brTick(br){ for(const k in br){ const d=decks[+k]; if(d) d.br=br[k]||null; } requestFrame(); }
// One overlay per place a Beat Repeat is heard: a stem's on its lane, the deck's track or parent on the whole row. The head dims only where muted everywhere.
function drawBeatRepeats(i, d, R, leftBeat, leftBeatBlit, t){
  const list=Array.isArray(d.br) ? d.br : [], st=stemLive(i) ? d.stems : null, lanes=st && R.stems;
  const mutes=st ? stemEffMutes(st) : [], ins=new Set();
  const main={ v: st ? stemMainSrc(d, i) : d, y: R.main.y, h: R.main.h, a: 1 };
  const stemSrc=(k)=>({ v: d.stemViews[k], y: lanes[k].y, h: lanes[k].h, a: mutes[k] ? STEM_MUTED_A : 1 });
  let row=false; const tags=new Map();   // labels sharing a lane (same top and height) stack upward
  for(const br of list){
    const k=br.stem, own=k!=null && st && st[k];
    const r=own && lanes && lanes[k] ? lanes[k] : R;
    const name=own && !lanes ? (st[k].name || `Stem ${k+1}`) : "";
    const srcs=own ? (lanes && lanes[k] ? [stemSrc(k)] : []) : [...(R.mixHidden ? [] : [main]), ...(lanes ? lanes.map((_,j)=>stemSrc(j)) : [])];   // collapsed, one stem's repeat cannot be shown on the sum; the Stems view has no sum lane
    const tk=r.y+":"+r.h, tag=tags.get(tk)||0;
    if(!(br.kind==="looper" ? drawLooper(i, br, leftBeat, leftBeatBlit, t, r.y, Math.max(1, r.h), srcs, name, tag) : drawBeatRepeat(i, br, leftBeat, leftBeatBlit, t, r.y, Math.max(1, r.h), srcs, name, tag))) continue;
    tags.set(tk, tag+1);
    if(br.mix==="Mix") continue;
    if(k==null || !st) row=true; else if(lanes && lanes[k]) brDim.push([lanes[k].y, lanes[k].h]); else ins.add(k);
  }
  if(!row && st && ins.size && st.every((s,k)=>mutes[k] || ins.has(k))) row=true;   // collapsed: every audible stem repeats in Ins / Gate
  if(row) brDim.push([R.y, Math.max(1, R.h)]);
}
// WHAT YOU HEAR (Ins / Gate): each repeat span shows the captured slice again over the dimmed original, one clipped blit per slice (< BR_TILE_MIN px skipped).
const BR_TILE_MIN=10, BR_TILE_MAX=160, BR_NUM_H=17;   // the main lane's baked bar numbers (bakeGrid) stay out of the copies
const brTop=(s)=>(s.v && s.v.stemK==null && s.h>BR_NUM_H*2 ? BR_NUM_H : 0);
function brSpans(br, head, leftBeat){
  const g=br.grid, right=leftBeat+W/zoom;
  if(br.mode==="repeat") return Number.isFinite(br.capBeat) ? [{ cap: br.capBeat, a1: Infinity }] : [];
  const off=br.songOff||0, out=[];
  let cs=Math.floor((leftBeat-off-br.gate-br.offset)/br.interval)*br.interval+br.offset;
  for(let n=0; cs+off<right && n<256; n++, cs+=br.interval){ if(br.from!=null && cs<br.from-0.05) continue; out.push({ cap: cs+off, a1: cs+off+br.gate }); }
  return out;
}
function drawBrTiles(br, spans, head, leftBeat, leftBeatBlit, srcs){
  const g=br.grid, right=leftBeat+W/zoom, dpb=Math.max(1e-6, zoom*DPR);
  let n=0;
  for(const sp of spans){
    const a1=Math.min(sp.a1, right); if(a1<=leftBeat || sp.cap>=right) continue;
    for(const s of srcs){                                            // the original under the span, dimmed (fainter ahead of the head)
      const xa=(Math.max(sp.cap,leftBeat)-leftBeat)*zoom, xh=(Math.min(Math.max(head,sp.cap),a1)-leftBeat)*zoom, xb=(a1-leftBeat)*zoom;
      const y=s.y+brTop(s), h=s.h-brTop(s);
      ctx.fillStyle="rgba(10,12,17,0.8)"; if(xh>xa) ctx.fillRect(xa, y, xh-xa, h);
      ctx.fillStyle="rgba(10,12,17,0.5)"; if(xb>xh) ctx.fillRect(Math.max(xa,xh), y, xb-Math.max(xa,xh), h);
    }
    for(let a=sp.cap+g*Math.max(0, Math.floor((leftBeat-sp.cap)/g)); a<a1 && n<BR_TILE_MAX; a+=g, n++){
      if(a===sp.cap) continue;                                        // the slice itself is the original, already drawn
      const x0=(a-leftBeat)*zoom, x1=(Math.min(a+g,a1)-leftBeat)*zoom, sh=Math.round((a-sp.cap)*dpb)/dpb;
      ctx.save(); ctx.beginPath(); for(const s of srcs) ctx.rect(x0, s.y+brTop(s), x1-x0, s.h-brTop(s)); ctx.clip();
      for(const s of srcs){ ctx.globalAlpha=s.a*(a>=head ? 0.4 : 1); blitLane(s.v, leftBeat-sh, leftBeatBlit-sh, s.y, Math.max(1, s.h)); }
      ctx.restore();
      const xa=Math.round(x0*DPR)/DPR; ctx.fillStyle=BR_COL; ctx.globalAlpha=0.35; for(const s of srcs) ctx.fillRect(xa, s.y+brTop(s), 1, s.h-brTop(s)); ctx.globalAlpha=1;   // where each repeat starts
    }
  }
}
function drawBeatRepeat(i, br, leftBeat, leftBeatBlit, t, y0, laneH, srcs, name, row){
  const head=beatAt(i,t), g=br.grid; if(!(g>0)) return false;
  const spans=brSpans(br, head, leftBeat);
  if(br.mix!=="Mix" && srcs.length && g*zoom>=BR_TILE_MIN) drawBrTiles(br, spans, head, leftBeat, leftBeatBlit, srcs);
  const cur=spans.find((sp)=>head>=sp.cap && head<sp.a1); if(!cur) return false;
  const cap=cur.cap, ph=head-cap;
  const xIn=(cap-leftBeat)*zoom, xOut=(cap+g-leftBeat)*zoom;
  ctx.save();
  if(xOut>=-2 && xIn<=W+2){
    ctx.fillStyle=BR_COL; ctx.globalAlpha=0.18; ctx.fillRect(xIn,y0,Math.max(1,xOut-xIn),laneH); ctx.globalAlpha=1;
    for(const x of [xIn,xOut]){ const xa=Math.round(x*DPR)/DPR; ctx.fillStyle="rgba(8,11,16,0.55)"; ctx.fillRect(xa-1,y0,1,laneH); ctx.fillRect(xa+1,y0,1,laneH); ctx.fillStyle=BR_COL; ctx.fillRect(xa,y0,1,laneH); }
    const xg=Math.round(((cap+(ph%g)-leftBeat)*zoom)*DPR)/DPR;
    ctx.fillStyle="rgba(8,11,16,0.55)"; ctx.fillRect(xg-1.5,y0,4,laneH); ctx.fillStyle=BR_COL; ctx.fillRect(xg-0.5,y0,2,laneH);   // the repeat's own head, cycling in the slice
  }
  const lbl=`BEAT REPEAT ${br.gridLabel||""}${name ? " - "+name : ""}`.trim();
  ctx.font="700 9px system-ui, -apple-system, sans-serif"; ctx.textBaseline="top"; ctx.textAlign="left";
  const tw=ctx.measureText(lbl).width, lx=Math.min(Math.max(4, Math.round(xIn)+4), Math.round(W*PLAYHEAD_FRAC)-tw-12), ly=y0+laneH-16-row*14;   // the label stays in view while the slice scrolls away
  ctx.fillStyle="rgba(8,11,16,0.82)"; ctx.fillRect(lx-4, ly-2, tw+8, 13); ctx.fillStyle=BR_COL; ctx.fillText(lbl, lx, ly);
  ctx.restore();
  return true;
}
// ---- LOOPER (docs/stems.md 9b): what Live's Looper on this deck's track plays. Song beat = clip beat - songOff. ----
var LP_COL="#4fd1c5";
function lpLenLabel(L, sig){ if(!(L>0)) return ""; const b=L/sig, n=Math.round(b); return Math.abs(b-n)<1e-3 && n>=1 ? `${n} BAR${n>1?"S":""}` : `${+L.toFixed(2)} BEATS`; }
function drawLooper(i, o, leftBeat, leftBeatBlit, t, y0, laneH, srcs, name, row){
  const head=beatAt(i,t), off=o.songOff, X=(b)=>(b-leftBeat)*zoom, d=decks[i], sig=(d && d.sigNum)||4;
  const edge=(x)=>{ const xa=Math.round(x*DPR)/DPR; ctx.fillStyle="rgba(8,11,16,0.55)"; ctx.fillRect(xa-1,y0,1,laneH); ctx.fillRect(xa+1,y0,1,laneH); ctx.fillStyle=LP_COL; ctx.fillRect(xa,y0,1,laneH); };
  ctx.save();
  if(o.state==="rec" && o.from!=null && off!=null){                     // the take so far, growing with the head
    const xa=X(o.from+off), xh=X(head);
    if(xh>xa && xa<=W+2){ ctx.fillStyle=LP_COL; ctx.globalAlpha=0.16; ctx.fillRect(Math.max(-2,xa), y0, xh-Math.max(-2,xa), laneH); ctx.globalAlpha=1; if(xa>=-2) edge(xa); }
  }
  if((o.state==="play" || o.state==="odub") && off!=null && o.src!=null && o.per>0){
    if(o.mix!=="Mix" && srcs.length && o.per*zoom>=BR_TILE_MIN) drawLpTiles(o, off, head, leftBeat, leftBeatBlit, srcs);
    const s0=o.src, s1=o.src+o.per*o.rho, ph=(((head-off-o.anchor)%o.per)+o.per)%o.per;   // the recorded stretch, and where in it the loop plays now
    const xIn=X(s0), xOut=X(s1);
    if(xOut>=-2 && xIn<=W+2){
      ctx.fillStyle=LP_COL; ctx.globalAlpha=0.14; ctx.fillRect(xIn,y0,Math.max(1,xOut-xIn),laneH); ctx.globalAlpha=1; edge(xIn); edge(xOut);
      const xg=Math.round(X(s0+ph*o.rho)*DPR)/DPR; ctx.fillStyle="rgba(8,11,16,0.55)"; ctx.fillRect(xg-1.5,y0,4,laneH); ctx.fillStyle=LP_COL; ctx.fillRect(xg-0.5,y0,2,laneH);
    }
  }
  const what=o.state==="rec" ? "REC" : o.state==="odub" ? "OVERDUB" : o.state==="stop" ? "STOPPED" : lpLenLabel(o.len, sig);
  const lbl=`LOOPER${what ? " "+what : ""}${name ? " - "+name : ""}`;
  const xs=o.state==="rec" && o.from!=null && off!=null ? X(o.from+off) : o.src!=null && off!=null ? X(o.src) : 0;
  ctx.font="700 9px system-ui, -apple-system, sans-serif"; ctx.textBaseline="top"; ctx.textAlign="left";
  const tw=ctx.measureText(lbl).width, lx=Math.min(Math.max(4, Math.round(xs)+4), Math.round(W*PLAYHEAD_FRAC)-tw-12), ly=y0+laneH-16-row*14;
  ctx.fillStyle="rgba(8,11,16,0.82)"; ctx.fillRect(lx-4, ly-2, tw+8, 13); ctx.fillStyle=LP_COL; ctx.fillText(lbl, lx, ly);
  ctx.restore();
  return true;
}
// WHAT YOU HEAR with the track muted: from the loop's first beat on, the recorded stretch again every period, squeezed or stretched by rho
// (clip beats per loop beat) around each copy's start. A copy wider than a screen of source takes one blit per screen.
function drawLpTiles(o, off, head, leftBeat, leftBeatBlit, srcs){
  const right=leftBeat+W/zoom, a0=o.anchor+off, per=o.per, from=Math.max(a0, leftBeat), dpb=Math.max(1e-6, zoom*DPR), X=(b)=>(b-leftBeat)*zoom;
  if(from>=right) return;
  for(const s of srcs){                                                 // the original from the loop's start, dimmed (fainter ahead of the head)
    const y=s.y+brTop(s), h=s.h-brTop(s), xa=X(from), xh=Math.min(Math.max(X(head),xa),W);
    ctx.fillStyle="rgba(10,12,17,0.8)"; if(xh>xa) ctx.fillRect(xa, y, xh-xa, h);
    ctx.fillStyle="rgba(10,12,17,0.5)"; if(W>xh) ctx.fillRect(xh, y, W-xh, h);
  }
  let n=0;
  for(let a=a0+per*Math.max(0, Math.floor((leftBeat-a0)/per)); a<right && n<BR_TILE_MAX; a+=per, n++){
    const x0=X(a), x1=X(a+per), xc=Math.max(x0, X(from), 0);
    if(x1<=xc) continue;
    ctx.save(); ctx.beginPath(); for(const s of srcs) ctx.rect(xc, s.y+brTop(s), x1-xc, s.h-brTop(s)); ctx.clip();
    const c0=o.src+(xc-x0)*o.rho/zoom;                                   // the source beat shown at the copy's first visible pixel
    const parts=Math.max(1, Math.ceil((Math.min(x1, W)-xc)*o.rho/W));   // source screens this copy's visible width needs
    for(let p=0; p<parts; p++){
      const cs=c0+p*W/zoom, csBlit=leftBeatBlit+Math.round((cs-leftBeat)*dpb)/dpb;
      ctx.save(); ctx.translate(xc+(cs-c0)*zoom/o.rho, 0); ctx.scale(1/o.rho, 1);   // source window [cs, cs + W/zoom] drawn from x = 0, then placed and scaled
      for(const s of srcs){ ctx.globalAlpha=s.a*(a>=head ? 0.4 : 1); blitLane(s.v, cs, csBlit, s.y, Math.max(1, s.h)); }
      ctx.restore();
    }
    ctx.restore();
    if(x0>=X(from)){ const xa=Math.round(x0*DPR)/DPR; ctx.fillStyle=LP_COL; ctx.globalAlpha=0.35; for(const s of srcs) ctx.fillRect(xa, s.y+brTop(s), 1, s.h-brTop(s)); ctx.globalAlpha=1; }   // where each pass starts
  }
}
// time left as M:SS
function fmtTime(s){
  if(!Number.isFinite(s)||s<0) s=0;
  let m=Math.floor(s/60), sec=Math.round(s-m*60); if(sec>=60){ m++; sec=0; }
  return `${m}:${String(sec).padStart(2,"0")}`;
}
// beats from `cur` to the next warp marker / next HOT CUE ahead (loop-aware), or null.
function beatsToNextMarker(d, cur){
  const hc=d.hotCues; if(!hc) return null;
  const beats=[]; for(const s in hc){ const e=hc[s]; if(e&&Number.isFinite(e.beat)) beats.push(e.beat); }
  if(!beats.length) return null;
  const beat0=d.beat0||0, len=d.lengthBeats||0, EPS=1e-4;
  if(d.looping!==false && len>0){
    const phase=(((cur-beat0)%len)+len)%len; let best=Infinity;
    for(const cb of beats){
      const mp=(((cb-beat0)%len)+len)%len;
      let dist=(((mp-phase)%len)+len)%len;                            // wrap forward within the loop
      if(dist<EPS) dist+=len;                                         // sitting on a cue -> count to the NEXT crossing
      if(dist<best) best=dist;
    }
    return best===Infinity?null:best;
  }
  let best=Infinity;                                                  // one-shot: nearest cue strictly ahead
  for(const cb of beats){ const dist=cb-cur; if(dist>EPS && dist<best) best=dist; }
  return best===Infinity?null:best;
}
function roundRect(x,y,w,h,r){ ctx.beginPath(); ctx.moveTo(x+r,y); ctx.arcTo(x+w,y,x+w,y+h,r); ctx.arcTo(x+w,y+h,x,y+h,r); ctx.arcTo(x,y+h,x,y,r); ctx.arcTo(x,y,x+w,y,r); ctx.closePath(); }

// ---- ARMED MOVE visuals: a translucent preview (armedAlpha in renderBlit) + a WATER-FILL rising to the quant boundary; full opacity when it lands. ----
function hexA(hex, a){ const [r,g,b]=hexToRgb(hex); return `rgba(${r},${g},${b},${a})`; }
// on-screen x of a clip beat at the loop occurrence NEAREST the playhead
function nearestBeatX(d, beat, leftBeat, cx){
  const beat0=d.beat0||0, len=d.lengthBeats||1;
  if(loopTiles(d) && d.max && len*zoom<=MAX_TEX_PX){
    const phase=(((leftBeat-beat0)%len)+len)%len, span=len*zoom, tp=(((beat-beat0)%len)+len)%len;
    let best=cx, bestD=Infinity;
    for(let x=((((tp-phase)%len)+len)%len)*zoom; x<W+span; x+=span){ const dd=Math.abs(x-cx); if(dd<bestD){ bestD=dd; best=x; } }
    return best;
  }
  return (beat-leftBeat)*zoom;
}
// ARMED-MOVE OVERLAY: a plain translucent band rising in beats (the scroll's clock), topping out when the lock lands.
function drawArmedFill(i, y0, laneH, t){
  const p=pending[i], d=decks[i]; if(!p || !d || d.empty) return;
  if(drag && drag.i===i) return;                                      // not while actively dragging this deck
  if(loadChips[i]) return;                                            // a loading veil OWNS the feedback: never draw the fill over it
  if(p.hold && t - p.armStart < HOLD_VIS_MS) return;                  // a cue-hold arm: invisible until the press proves a hold
  let prog;
  if(p.wall){                                                         // server-armed launch/stop/swap: wall-clock rise (the deck may not be playing)
    prog = p.armMs>1e-3 ? Math.max(0, Math.min(1, (t-p.armStart)/p.armMs)) : 1;
  } else if(p.beatsLeft>1e-4){                                        // seek (deck playing): rise with the deck clock toward the lock (same clock as the scroll)
    let adv=beatAt(i,t)-p.live0;                                      // beats advanced toward the lock
    if(adv < -1) adv += (d.lengthBeats||1);                           // clip looped during the (short) wait
    prog=Math.max(0, Math.min(1, adv/p.beatsLeft));
  } else prog = (d.warping===false) ? 0 : 1;                          // None / on a boundary -> full at once; UNWARPED pre-arm: nothing (the server's arm follows a frame later)
  if(prog<=0.001) return;
  const col=p.color||ARMED_FILL;
  const bot=laneH, top=0;                                             // FULL lane height, independent of ampFrac
  const yTop=bot - prog*(bot-top);                                    // surface rises from the lane bottom toward its top
  const grad=ctx.createLinearGradient(0, y0+yTop, 0, y0+bot);
  grad.addColorStop(0, hexA(col, 0.50));                             // surface tint
  grad.addColorStop(1, hexA(col, 0.12));                             // fades down
  ctx.fillStyle=grad; ctx.fillRect(0, y0+yTop, W, bot-yTop);
}
// a small label with a dark halo (no box) — used only by the live drag hint
function drawTickLabel(x, y0, text, col, sub){
  ctx.save(); ctx.font="600 11px system-ui"; ctx.textAlign="center"; ctx.textBaseline="top"; ctx.lineJoin="round";
  const w=ctx.measureText(text).width, tx=Math.max(4+w/2, Math.min(W-4-w/2, x)), ty=y0+12;
  ctx.lineWidth=3; ctx.strokeStyle="rgba(8,11,16,0.92)"; ctx.strokeText(text, tx, ty);
  ctx.fillStyle=col; ctx.fillText(text, tx, ty);
  if(sub){                                                              // optional second line (e.g. the minimap precision hint) — smaller + dimmer, stacked under the main label
    ctx.font="600 9.5px system-ui"; const sw=ctx.measureText(sub).width, sx=Math.max(4+sw/2, Math.min(W-4-sw/2, x)), sy=ty+14;
    ctx.lineWidth=3; ctx.strokeStyle="rgba(8,11,16,0.92)"; ctx.strokeText(sub, sx, sy);
    ctx.fillStyle=col; ctx.globalAlpha=0.8; ctx.fillText(sub, sx, sy);
  }
  ctx.restore();
}
// LIVE drag hint (this deck, while dragging): one target tick + a tiny label; NUDGE labels its phase amount.
function drawDragHint(d, i, y0, laneH, cx, t){
  if(drag.nudge && drag.type==="wave" && playing[i]){                              // platter nudge: the waveform shows the shift; label the amount
    const off=(drag.curX-drag.downX)/(zoom*FINE_DIVISOR);
    drawTickLabel(cx, y0, `${off>=0?"+":"−"}${Math.abs(off).toFixed(3)} b`, "#ffd166"); return;
  }
  if(playing[i]) return;            // playing-deck GRAB/minimap: no pre-release tick (the moving wave + post-drop fill are the feedback)
  const nudge=drag.nudge, stopped=!playing[i], col=stopped?START_COL:GHOST;        // stopped: green = where the deck will PARK (the next launch point)
  const uq=d.warping===false;                                                      // unwarped: no grid - exact placement, time-based label
  const target=targetForDrag(d, deckCur(i,t), !nudge && !uq);                      // exact for nudge/unwarped, snapped to the grid otherwise
  const sig=d.sigNum||4, leftBeat=deckCur(i,t)-cx/zoom, barNo=cuePos(d, target, quantGridBeats(sig));   // Ableton-style bar.beat.16th at the snap depth, loop-wrapped
  const xa=Math.round(nearestBeatX(d, target, leftBeat, cx)*DPR)/DPR;
  ctx.save(); ctx.setLineDash([5,4]); ctx.lineWidth=2; ctx.strokeStyle=col; ctx.globalAlpha=0.9;
  ctx.beginPath(); ctx.moveTo(xa,y0+9); ctx.lineTo(xa,y0+laneH-2); ctx.stroke(); ctx.restore();
  ctx.fillStyle=col; ctx.beginPath(); ctx.moveTo(xa-5,y0+1); ctx.lineTo(xa+5,y0+1); ctx.lineTo(xa,y0+9); ctx.closePath(); ctx.fill();
  drawTickLabel(xa, y0, uq ? fmtTime(Math.max(0, target-(d.beat0||0))) : nudge ? `${target.toFixed(2)} b` : `bar ${barNo}`, col);
}

// ---------------- main loop + frame-rate cap ----------------
let nextPaintT=0;   // frame-pacing grid (see loop): the next paint slot when rAF delivers faster than the target fps
// ================= render quality governor + performance instrumentation =================
// Weak machines (software raster, 250% scaling, 4K): render into a smaller backing store and, last resort, paint at 30 fps (the DLL clock is untouched).
// AUTO steps on the painted-frame cadence with hysteresis; Full/Reduced pin. Picks DPR/fps only.
const Q_LEVELS = [                              // the quality ladder, best -> cheapest
  { dprCap: Infinity, fps: 60 },                // full device resolution
  { dprCap: 1.5,      fps: 60 },                // capped backing store (only bites on HiDPI displays)
  { dprCap: 1,        fps: 60 },                // 1x backing store
  { dprCap: 1,        fps: 30 },                // floor: 1x + 30fps paints (smooth even in pure software raster)
];
let qMode = "auto"; try{ const m = uiPrefs.get("optRenderQuality"); if(["auto","full","balanced","eco"].includes(m)) qMode = m; }catch{}
let qLevel = 0;     try{ if(qMode==="auto") qLevel = Math.min(Q_LEVELS.length-1, Math.max(0, parseInt(uiPrefs.get("optRenderQLevel"),10)||0)); }catch{}   // warm start: a weak laptop begins at its learned level instead of re-glitching each launch
function effQLevel(){ return qMode==="full" ? 0 : qMode==="balanced" ? 2 : qMode==="eco" ? Q_LEVELS.length-1 : qLevel; }   // balanced = pin 1x @ 60 fps (the battery sweet spot)
function qualityDprCap(){ return Q_LEVELS[effQLevel()].dprCap; }
function qualityFps(){ return Q_LEVELS[effQLevel()].fps; }
function qEffective(l){ const q=Q_LEVELS[l]; return Math.min(DEV_DPR, q.dprCap)+"@"+q.fps; }   // levels collapse on a 1x display; the governor steps over those
function applyQuality(){
  try{ uiPrefs.set("optRenderQLevel", String(qLevel)); }catch{}
  resize();                                     // recomputes DPR from the new cap; textures re-mark dirty only if it actually changed
  updateQualityDesc();
}
function updateQualityDesc(){
  const el=document.getElementById("renderQualityDesc"); if(!el) return;
  const q=Q_LEVELS[effQLevel()], d=Math.min(DEV_DPR, q.dprCap);
  el.textContent=`Auto adapts to your machine. Now ${q.fps} fps, ${d<DEV_DPR? "reduced sharpness" : "full sharpness"}${qMode==="auto"?"":", pinned"}.`;
}
// Rolling stats over PAINTED frames only: intervals = dropped frames (compositor starvation shows here); renderBlit durations = main-thread cost.
const PERF_RING = 180;
const perf = {
  itv: new Float32Array(PERF_RING), itvN:0, itvI:0,   // painted-frame intervals (ms)
  dur: new Float32Array(PERF_RING), durN:0, durI:0,   // renderBlit duration (ms)
  frames:0, drops:0, builds:0, buildMs:0, buildMax:0, stepDowns:0, stepUps:0,
  goodMs:0, needGoodMs:30000, lastEvalT:0, lastStepT:0, lastUpT:-1e9, lastPaintT:0,   // the flap back-off fires only after a REAL step-up
};
function noteBuild(ms){ perf.builds++; perf.buildMs+=ms; if(ms>perf.buildMax) perf.buildMax=ms; }
function perfPct(ring, n, p){ if(!n) return 0; const a=Array.from(ring.slice(0, Math.min(n, ring.length))); a.sort((x,y)=>x-y); return a[Math.min(a.length-1, Math.floor(p*a.length))]; }
function perfFrame(t, dur, anim){
  perf.frames++;
  perf.dur[perf.durI]=dur; perf.durI=(perf.durI+1)%PERF_RING; if(perf.durN<PERF_RING)perf.durN++;
  const expected = 1000/qualityFps();
  if(anim && !document.hidden && perf.lastPaintT){
    const itv=t-perf.lastPaintT;
    if(itv<250){                                  // a tab switch / long stall is not a cadence sample
      perf.itv[perf.itvI]=itv; perf.itvI=(perf.itvI+1)%PERF_RING; if(perf.itvN<PERF_RING)perf.itvN++;
      if(itv>expected*2.2) perf.drops++;
    }
  }
  perf.lastPaintT=t;
  if(t-perf.lastEvalT>500){ const dt=Math.min(1000, t-perf.lastEvalT); perf.lastEvalT=t; perfEval(t, dt, expected); }
}
// Step-down criterion = the DROPPED-frame SHARE (> 1.6x cadence), not p95: a one-off hitch caps at ~10-20% while real slowness saturates (40% in ~2.5 s).
function perfBadFrac(expected){
  const n=Math.min(perf.itvN, PERF_RING); if(!n) return 0;
  let bad=0; for(let i=0;i<n;i++) if(perf.itv[i]>expected*1.6) bad++;
  return bad/n;
}
function perfEval(t, dt, expected){
  if(qMode!=="auto" || document.hidden || perf.itvN<60) return;  // need a real animated window (~1-2s) before judging
  // BOOT GRACE: launch jank is not the steady state; hold quality decisions until it settles.
  if(t < 8000) return;
  const bad=perfBadFrac(expected);
  if(bad>0.4){                                                   // SUSTAINED dropping: >40% of the recent window missed the cadence
    perf.goodMs=0;
    if(t-perf.lastStepT<2500) return;                            // dwell: let the last step settle before judging again
    const cur=effQLevel(); let next=cur;
    for(let l=cur+1; l<Q_LEVELS.length; l++) if(qEffective(l)!==qEffective(cur)){ next=l; break; }
    if(next===cur) return;                                       // already at the effective floor for this display
    qLevel=next; perf.stepDowns++; perf.lastStepT=t;
    if(t-perf.lastUpT<60000) perf.needGoodMs=Math.min(perf.needGoodMs*2, 300000);   // stepped up too eagerly -> back off (no flapping)
    perf.itvN=0; perf.itvI=0;                                    // fresh window at the new level
    applyQuality(); sendPerf(true);
  } else if(bad<0.1 && perfPct(perf.itv, perf.itvN, 0.95)<expected*1.25){   // clear headroom
    if(effQLevel()===0){ perf.goodMs=0; return; }
    perf.goodMs+=dt;
    if(perf.goodMs>=perf.needGoodMs && t-perf.lastStepT>2500){
      const cur=effQLevel(); let prev=cur;
      for(let l=cur-1; l>=0; l--){ prev=l; if(qEffective(l)!==qEffective(cur)) break; }
      qLevel=prev; perf.stepUps++; perf.lastStepT=t; perf.lastUpT=t; perf.goodMs=0;
      perf.itvN=0; perf.itvI=0;
      applyQuality(); sendPerf(true);
    }
  } else perf.goodMs=0;                                          // grey zone: neither step nor accrue
}
// GPU probe: the WebGL renderer string ("SwiftShader"/"llvmpipe" = GPU blocklisted, CPU raster) starts AUTO a notch lower and goes in diagnostics.
let gpuInfo=null;
(function(){
  try{
    const c=document.createElement("canvas"), gl=c.getContext("webgl");
    if(gl){
      const dbg=gl.getExtension("WEBGL_debug_renderer_info");
      const r=String(dbg? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : (gl.getParameter(gl.RENDERER)||""));
      gpuInfo={ webgl:r, software:/swiftshader|software|llvmpipe/i.test(r) };
      const lose=gl.getExtension("WEBGL_lose_context"); if(lose) lose.loseContext();   // free the probe context right away
    } else gpuInfo={ webgl:"unavailable", software:true };
  }catch(e){ gpuInfo={ webgl:"probe failed", software:false }; }
  if(gpuInfo.software && qMode==="auto" && qLevel<2) qLevel=2;   // no GPU raster -> don't even try full-DPR 60fps first
  if(window.djDesktop && window.djDesktop.gpuStatus) window.djDesktop.gpuStatus().then(s=>{ if(s&&gpuInfo) gpuInfo.feature=s; sendPerf(true); }).catch(()=>{});
})();
// Renderer-health summary to the server every 10 s (painted frames only), for the diagnostics report.
let perfSentFrames=-1;
function perfSummary(){
  return { t:"perf", fps:qualityFps(), mode:qMode, level:effQLevel(),
    dpr:+DPR.toFixed(2), devDpr:+DEV_DPR.toFixed(2), canvas:[cv.width,cv.height],
    p50:+perfPct(perf.itv,perf.itvN,0.5).toFixed(1), p95:+perfPct(perf.itv,perf.itvN,0.95).toFixed(1),
    durP95:+perfPct(perf.dur,perf.durN,0.95).toFixed(2),
    frames:perf.frames, drops:perf.drops, builds:perf.builds, buildMs:Math.round(perf.buildMs), buildMax:Math.round(perf.buildMax),
    stepDowns:perf.stepDowns, stepUps:perf.stepUps, gpu:gpuInfo,
    // HUD numbers ride along: refresh estimate, tick cadence/jitter, sample age, DLL clock error.
    rafP50:+perfPct(hud.raf,hud.rafN,0.5).toFixed(2), tickP50:+perfPct(hud.tick,hud.tickN,0.5).toFixed(1), tickP95:+perfPct(hud.tick,hud.tickN,0.95).toFixed(1),
    ageP95:+perfPct(hud.age,hud.ageN,0.95).toFixed(0), clkErrP95:+perfPct(hud.err,hud.errN,0.95).toFixed(4) };
}
function sendPerf(force){
  if(!sock || sock.readyState!==1) return;
  if(!force && perf.frames===perfSentFrames) return;
  perfSentFrames=perf.frames;
  try{ sock.send(JSON.stringify(perfSummary())); }catch{}
}
setInterval(()=>sendPerf(false), 10000);
// ================= performance HUD (Settings > Show performance overlay) =================
// Paint cadence vs render cost vs tick timing vs clock corrections. Rings collect always (~free); only the 2 Hz readout is gated.
const HUD_RING = 180;
const hud = {
  raf: new Float32Array(HUD_RING), rafN:0, rafI:0, lastRafT:0, rafEma:0,   // RAW rAF cadence (what the browser DELIVERS); rafEma is read per frame by the pacer
  tick: new Float32Array(64), tickN:0, tickI:0, lastTickT:0,     // server tick arrival intervals (ms) - the wire cadence + its jitter
  age: new Float32Array(64), ageN:0, ageI:0,                     // position-sample age reported in the tick (ms) - what the DLL now subtracts
  err: new Float32Array(128), errN:0, errI:0,                    // |DLL clock error| per correction sample (beats), steady-state only (wraps/seeks excluded)
  corrAcc:0, corrT:0,                                            // sum of |applied corrections| since the last refresh, as % of speed (~0 exonerates the clock)
};
function noteRafItv(t){ if(hud.lastRafT){ const d=t-hud.lastRafT; if(d>0 && d<250){ hud.raf[hud.rafI]=d; hud.rafI=(hud.rafI+1)%HUD_RING; if(hud.rafN<HUD_RING)hud.rafN++; hud.rafEma = hud.rafEma>0 ? hud.rafEma*0.9 + d*0.1 : d; } } hud.lastRafT=t; }
function hudNoteTick(t, ages, transit){
  if(hud.lastTickT){ const d=t-hud.lastTickT; if(d>0 && d<500){ hud.tick[hud.tickI]=d; hud.tickI=(hud.tickI+1)%hud.tick.length; if(hud.tickN<hud.tick.length)hud.tickN++; } }
  hud.lastTickT=t;
  const tr = transit>0 ? transit : 0;   // END-TO-END sample age = server-side age + this tick's measured transit/dispatch delay
  if(ages) for(let i=0;i<ages.length;i++) if(playing[i] && ages[i]>0){ hud.age[hud.ageI]=ages[i]+tr; hud.ageI=(hud.ageI+1)%hud.age.length; if(hud.ageN<hud.age.length)hud.ageN++; }
}
function hudNoteErr(err){ hud.err[hud.errI]=Math.abs(err); hud.errI=(hud.errI+1)%hud.err.length; if(hud.errN<hud.err.length)hud.errN++; }
let hudOn=false; try{ hudOn = uiPrefs.get("optPerfHud")==="1"; }catch{}
let hudEl=null, hudText=null, hudSpark=null, hudTimer=0;
function buildHud(){
  hudEl=document.createElement("div"); hudEl.id="perfHud";
  hudText=document.createElement("div");
  hudSpark=document.createElement("canvas"); hudSpark.width=200; hudSpark.height=26;
  hudEl.append(hudText, hudSpark);
  stage.appendChild(hudEl);
}
function setHud(on){
  hudOn=!!on; try{ uiPrefs.set("optPerfHud", hudOn?"1":"0"); }catch{}
  if(hudOn){ hud.corrAcc=0; hud.corrT=performance.now(); if(!hudEl) buildHud(); hudEl.hidden=false; if(!hudTimer) hudTimer=setInterval(hudUpdate, 500); hudUpdate(); }   // fresh corr window: the accumulator also runs while the HUD is off
  else { if(hudTimer){ clearInterval(hudTimer); hudTimer=0; } if(hudEl) hudEl.hidden=true; }
}
function hudUpdate(){
  if(!hudOn || !hudEl) return;
  const q=Q_LEVELS[effQLevel()], expected=1000/qualityFps();
  // HUD drops are judged against DELIVERY (throttled rAF can never be beaten); the governor keeps the absolute metric.
  const effExpected=Math.max(expected, hud.rafEma||0);
  const p50=perfPct(perf.itv,perf.itvN,0.5), p95=perfPct(perf.itv,perf.itvN,0.95), bad=perfBadFrac(effExpected);
  const rafP50=perfPct(hud.raf,hud.rafN,0.5);
  const tickP50=perfPct(hud.tick,hud.tickN,0.5), tickP95=perfPct(hud.tick,hud.tickN,0.95);
  const ageP95=perfPct(hud.age,hud.ageN,0.95);
  const errP95=perfPct(hud.err,hud.errN,0.95);                       // beats
  const errMs = live.tempo>0 ? errP95*60000/live.tempo : 0;
  const durP95=perfPct(perf.dur,perf.durN,0.95);
  // corr = the speed-correction actually APPLIED since the last refresh, as % of playback speed (slew-capped at ~1%).
  const nowH=performance.now(), corrDt=Math.max(0.001,(nowH-(hud.corrT||nowH))/1000);
  const corrPct = live.tempo>0 ? (hud.corrAcc/corrDt)/(live.tempo/60)*100 : 0;
  hud.corrAcc=0; hud.corrT=nowH;
  const lines=[
    "paint "+(p50>0?(1000/p50).toFixed(1):"idle")+" fps   itv p50 "+p50.toFixed(1)+" / p95 "+p95.toFixed(1)+" ms   drops "+(bad*100).toFixed(0)+"%",
    "raf ~"+(rafP50>0?(1000/rafP50).toFixed(0):"?")+" Hz"+(rafP50>24 && !document.hidden ? " (throttled or 30Hz display?)" : "")+"   render p95 "+durP95.toFixed(1)+" ms   builds "+perf.builds+" (max "+Math.round(perf.buildMax)+" ms)",
    "quality "+qMode+(qMode==="auto"?" L"+effQLevel():"")+"   "+Math.min(DEV_DPR,q.dprCap)+"x @ "+q.fps+" fps (device "+DEV_DPR+"x)",
    "ticks "+(tickP50>0?(1000/tickP50).toFixed(1):"-")+"/s   itv p95 "+tickP95.toFixed(0)+" ms   age p95 "+ageP95.toFixed(0)+" ms",
    "clock err p95 "+errMs.toFixed(1)+" ms ("+errP95.toFixed(4)+" beats)   corr "+corrPct.toFixed(2)+" %spd",
  ];
  if(gpuInfo && gpuInfo.software) lines.push("GPU: SOFTWARE raster - "+String(gpuInfo.webgl||"").slice(0,36));
  hudText.textContent=lines.join("\n");
  // sparkline of painted-frame intervals: green on cadence, amber late, red dropped; the faint line is the target.
  const g=hudSpark.getContext("2d"), w=hudSpark.width, h=hudSpark.height, n=Math.min(perf.itvN,PERF_RING);
  g.clearRect(0,0,w,h);
  if(n>1){
    const start=(perf.itvI-n+PERF_RING)%PERF_RING, bw=w/n, scale=h/50;   // y-scale: 0..50ms
    for(let k=0;k<n;k++){
      const v=perf.itv[(start+k)%PERF_RING], bh=Math.min(h, v*scale);
      g.fillStyle = v<=effExpected*1.25 ? "#3fae6a" : (v<=effExpected*1.6 ? "#e6a23c" : "#e05555");   // vs the DELIVERED cadence, matching the drops% above
      g.fillRect(k*bw, h-bh, Math.max(1,bw-0.4), bh);
    }
    g.fillStyle="rgba(255,255,255,0.28)"; g.fillRect(0, Math.max(0,h-effExpected*scale), w, 1);
  }
}
if(hudOn) setHud(true);   // restore across reloads (the Settings toggle wires up in the settings block below)
// ---- render-on-demand: paint only when something moves or `dirty` is set; a stopped transport costs ~0. ----
let dirty = true;
function animating(){                            // true => the picture moves every frame -> must paint continuously
  if (drag) return true;                         // a live scrub-drag
  const n = shownDecks();
  for (let i=0;i<n;i++) if (playing[i]) return true;   // a SHOWN deck is advancing -> its waveform scrolls
  for (let i=0;i<pending.length;i++) if (pending[i]!=null) return true;   // armed move (translucent preview + rising water-fill)
  for (let i=0;i<armFade.length;i++) if (armFade[i]) return true;         // opacity easing back after a move lands/cancels
  for (let i=0;i<glide.length;i++) if (glide[i]) return true;           // post-drag snap/return glide in progress
  return false;
}
function requestFrame(){ dirty = true; }         // "repaint once" — call after any one-shot visual change
function loop(ts){
  requestAnimationFrame(loop);                 // always reschedule
  // Render time = the rAF TIMESTAMP (vsync-anchored), NOT performance.now() at execution (made the speed wander under load).
  const t = ts > 0 ? ts : performance.now();   // fallback: some embedders pass no/0 timestamp on the first frame
  noteRafItv(t);                               // HUD: raw rAF cadence (display-refresh estimate), painted or not
  if (t < railAnimUntil) resize();             // sidebar sliding -> resync the canvas width to the stage every frame (buttery)
  // Frame pacing: gate ONLY when rAF delivers faster than the target fps, on an ACCUMULATOR grid; at-or-below target, paint every callback
  // (a fixed-ms gate turned steady ~28 Hz into 40<->16 fps oscillation).
  const step = 1000/qualityFps();
  if (hud.rafEma > 0 && hud.rafEma < step*0.75) {          // rAF meaningfully faster than the target -> skip to the grid
    if (t < nextPaintT - 1.5) return;                      // not our paint slot yet (1.5ms vsync-granularity tolerance)
    nextPaintT = (nextPaintT > 0 && t - nextPaintT < step) ? nextPaintT + step : t + step;   // hold the grid; resync after a stall (no catch-up bursts)
  } else nextPaintT = t + step;                            // paint-every-callback mode: keep the grid pinned to now for a clean mode switch
  const anim = animating();
  if (!dirty && !anim){ perf.lastPaintT = 0; return; }   // nothing moving or changed -> skip paint; break the perf chain so idle never reads as dropped
  dirty = false;
  const w0 = performance.now();                // paint DURATION = real work time
  try { updateRail(t); renderBlit(t); } catch(e){ showErr("render: "+e.message); }   // rail playhead rides the same clock as the canvas
  perfFrame(t, performance.now() - w0, anim);  // governor sample: painted-frame interval (vsync-clean) + paint duration
}

// HUD + rail text (5/s): header BPM/SNAP + the per-deck counters
setInterval(()=>{
  // BPM in a coarse + fine span so MIDI can map each part.
  (function(){ const el=document.getElementById("bpm");
    if(!live.tempo){ el.textContent="-"; return; }
    let c=el.querySelector(".bpm-c"), f=el.querySelector(".bpm-f");
    if(!c){ el.textContent=""; c=document.createElement("span"); c.className="bpm-c"; f=document.createElement("span"); f.className="bpm-f"; el.append(c,f); }
    const p=live.tempo.toFixed(2).split("."); if(c.textContent!==p[0]) c.textContent=p[0]; const ff="."+p[1]; if(f.textContent!==ff) f.textContent=ff; })();   // gate on change: BPM is static while the transport idles
  { const sv=document.getElementById("snapv"), ss=QUANT_LABEL[liveQuant] || "1 Bar"; if(sv.textContent!==ss) sv.textContent=ss; }
  updateRailText();
},200);

// ---------------- websocket ----------------
let sock=null;                                  // active socket, for client->server messages (seek)
let wsOpenedOnce=false;                          // first open loads decks at boot (below); every RE-open is a reconnect that must resync
// ---- clksync: the server->client clock offset is constant per server run; min-RTT NTP-style probes pin it < 1 ms. onTick then
// subtracts each tick's true wire delay too (matters on battery, where client dispatch delay is the jittery part). ----
const CLK_GOOD_RTT = 5, CLK_BURSTS = 30;   // re-probe until one round trip is this clean (a settled local server: < 1 ms)
let srvOffset=null, srvOffsetRtt=Infinity;      // reset on every (re)connect: a restarted server has a new clock origin
function clkSyncStart(){
  srvOffset=null; srvOffsetRtt=Infinity;
  const s0=sock; let n=0, bursts=0;
  const step=()=>{ if(sock!==s0 || sock.readyState!==1) return;
    if(++n>5){ if(srvOffsetRtt>CLK_GOOD_RTT && ++bursts<CLK_BURSTS){ n=0; setTimeout(step, 1000); } return; }   // a burst inside a server stall (startup scans, 300-600 ms) gets nothing back: burst again
    try{ sock.send(JSON.stringify({ t:"clksync", t0: performance.now() })); }catch{} setTimeout(step, 60); };
  step();
}
function connectWS(){
  const ws=new WebSocket(`ws://${location.host}`);
  ws.onopen=()=>{ sock=ws; setConn(true); try{ ws.send(JSON.stringify({t:"hello", ui:true})); }catch{}   // a FULL APP WINDOW (mixer/midi panels open bare sockets)
    gridPrev=[];                                // a stale grid preview must not survive a reconnect
    resetPreviewState();                        // ...nor a cue-preview flag ({t:"cuehold"} is edge-triggered; a dropped socket left Play sending play mid-set). The hello re-sends live holds
    clkSyncStart();                             // re-measure the clock offset (a restarted server has a new origin)
    if(wsOpenedOnce){ loadDecks(); if(window.djLibReconnect) window.djLibReconnect(); }   // RECONNECT: resync decks, cues and the Library (idempotent)
    wsOpenedOnce=true; };
  ws.onclose=()=>{ sock=null; setConn(false); setTimeout(connectWS,800); };
  ws.onmessage=(ev)=>{ let m; try{ m=JSON.parse(ev.data); }catch{ return; } const now=performance.now();   // a malformed/non-JSON frame must not throw an uncaught error out of the socket handler
    if(m.t==="tick"){ if(m.version) updateVersion(m.version); if(m.q && !snapScrubbing) liveQuant=m.q; if(typeof m.record==="boolean") setRecUI(m.record, m.isPlaying); if(m.gw!=null && gridWrite!==(m.gw===1)){ gridWrite=(m.gw===1); syncGridButtons(); } const vis=onTick(m.beat, m.playing, m.tempo, m.isPlaying, now, m.age, m.ts); slipTick(m.vh, now, m.ts); if(m.br) brTick(m.br); lastTickAt=performance.now(); tickCount++; updateLivePill(); if(vis) requestFrame(); return; }   // version check, tick freshness for the LIVE pill, gw = beatgrid-write capability. Repaint only on a real shown-deck change
    if(m.t==="clksync"){ const rtt=now-m.t0; if(rtt>=0 && rtt<50 && rtt<srvOffsetRtt){ srvOffsetRtt=rtt; srvOffset=now - rtt/2 - m.ts; } return; }   // min-RTT probe wins; a congested round-trip never overwrites a clean offset
    if(m.t==="deckLoading"){ if(m.done){ hideDeckLoading(m.index); } else { clearPending(m.index); clearStopHint(m.index); showDeckLoading(m.index, !!m.note, m.note); } }   // a clip is (re)loading: the veil OWNS the feedback, drop any pending fill. A NOTED veil shows at once. done:true = the load errored before a frame
    else if(m.t==="status"){ if(!(Number.isInteger(m.deck) && deckNote(m.deck, m.msg, m.kind||"hint"))) setStatus(m.msg, m.kind||"hint"); }   // a message naming a deck goes on its lane; the rest to the status bar
    else if(m.t==="analyzed"){ if(window.djLibAnalyzed) window.djLibAnalyzed(m.file); }   // a file just got cache-analyzed (any load path) -> let the Library flip its grey Status dot live
    else if(m.t==="analyzed-reset"){ if(window.djLibAnalyzedReset) window.djLibAnalyzedReset(); }   // diagnostics "Clear analysis cache" wiped the disk cache -> grey every Library Status dot
    else if(m.t==="libstatus"){ if(window.djLibStatus) window.djLibStatus(m); }
    else if(m.t==="datafolder"){ if(window.djDataFolderPush) window.djDataFolderPush(m); }
    else if(m.t==="uiprefs"){ if(window.uiPrefs) uiPrefs.apply(m.changes); }   // another window changed a setting
    else if(m.t==="livecaps"){ if(window.djLiveCaps) window.djLiveCaps(m); }   // what this Live can do with a disk file   // one Library row re-folded (grid write/classify/ignore)
    else if(m.t==="libscan"){ if(window.djLibScan) window.djLibScan(m); }
    else if(m.t==="drives"){ if(window.djLibDrives) window.djLibDrives(m); }
    else if(m.t==="libdl"){ if(window.djLibDl) window.djLibDl(m); }   // a cloud download -> the Library row + activity line   // a Place scan's progress
    else if(m.t==="analyze"||m.t==="gridscan"){ if(window.djLibRun) window.djLibRun(m); }   // Analyze/Apply progress -> the Library (ignored while its own socket is live)
    else if(m.t==="midi.ui"){ if(m.a==="gridUndo") gridUndoOpen(); else if(m.a==="stemview"){ const i=m.deck|0; if(m.w==="lanes") cycleStemView(i); else if(m.w==="tint") setStemTint(i, !stemTinted(i)); } else if(window.djMidiUI) window.djMidiUI(m); }                             // MIDI-triggered UI action (library scroll/load/toggle) relayed to THIS window; handled by library.js when present
    else if(m.t==="health"){ bridgeUp=!!m.bridge; updateLivePill(); }                     // server->client bridge state (Live connected?), independent of the position tick -> precise LIVE pill reason
    else if(m.t==="gain"){ if(decks[m.index] && !decks[m.index].empty){ decks[m.index].gainDb = m.db; syncRail(); } }   // auto-gain landed/cleared on this deck's copy -> the BPM hover hint shows the correction
    else if(m.t==="arm"){ armFromServer(m.index, m.kind, m.landingBeat, m.fillMs, m.mode, m.hold, m.jump); }   // a quantized launch/stop/swap is pending -> rise the fill (hold = drawn once the press proves a hold)
    else if(m.t==="deck"){ const dd=decodeDeck(m.deck); decks[m.index]=dd; if(dd) dd.dirty=true;
      gridPrev[m.index]=null;   // the rebuilt deck IS the new grid: the preview hands back
      if(!m.keepClock && playing[m.index] && dd && !dd.empty && dd.file && window.djLibPlayed) window.djLibPlayed(dd.file);
      if(!m.keepClock){ clkInit[m.index]=false; if(pending[m.index] && pending[m.index].kind!=="seek") clearPending(m.index); if(!(dd && dd.pausedBeat!=null)) parkDeck(m.index); }   // a frame that carries a needle (the rig rebuilt under a parked deck) keeps it
      if(dd && dd.noAudio && !m.keepClock) setStatus(`${deckLabel(m.index)}: no waveform - ${dd.reason}${dd.hint ? ". " + dd.hint : ""}`, "error", !!dd.hint);   // the lane shows only a dashed line, so say WHY; a fixable block stays until the next message
      revealDeck(m.index);  // clkInit reset BEFORE revealDeck (wait for the new clip's clock). keepClock = a warp re-render. parkDeck before reveal so the first paint lands on the park
      if(txn[m.index] && txn[m.index].kind==="launch") clearTxn(m.index);   // a nav-launch resolved (new clip loaded) -> stop the pulse
      updateHint(); syncRail(); updateRailStatic(m.index); orderBottomPanels(); if(window.djLibDecksChanged) window.djLibDecksChanged(); tryGridEditWant();
      if(dd && dd.liveTrack && dd.liveTrack.stems){ applyDeckFlex(); stemGeomSync(true); if(window.Mixer && Mixer.stemsChanged) Mixer.stemsChanged(m.index); } }   // new clip: refresh its rail panel, the divider and the Library's loaded rows
    else if(m.t==="markers"){ const d=decks[m.index]; if(d){ d.warpBeats=m.warpBeats; updateRailStatic(m.index); } gridPrev[m.index]=null; revealDeck(m.index); }   // live cue update: rebuild pads + minimap ticks, drop any preview; a markers-only update proves the lane is live, so reveal it
    else if(m.t==="deckkey"){ const d=decks[m.index]; if(d){ d.key=m.key||""; d.keyColor=m.keyColor||null; updateRailStatic(m.index); } }   // the Library Key edit -> the deck's chip follows (one fold server-side)
    else if(m.t==="deckmode"){ const d=decks[m.index]; if(d){ d.warpMode=m.mode; updateRailStatic(m.index); } }   // the deck's clip changed warp mode (a cue section landed, or the user in Live's clip view)
    else if(m.t==="pitch"){ const d=decks[m.index]; if(d){ d.shiftCents=m.shiftCents||0; d.baseCents=m.baseCents||0; updateKeyChip(m.index); if(window.djLibMatchRefresh) window.djLibMatchRefresh(); } }   // KEY SHIFT: the shift or the clip's own pitch changed
    else if(m.t==="deckname"){ const d=decks[m.index]; if(d){ d.name=m.name||""; updateRailStatic(m.index); } }   // the Library Artist/Title edit -> the deck's name follows
    else if(m.t==="startbeat"){ const d=decks[m.index]; if(d){ d.startBeat=m.startBeat; if(panels[m.index]) renderMini(panels[m.index], d); } }  // start marker moved -> playhead re-parks + minimap cue tick follows
    else if(m.t==="loop"){ const d=decks[m.index]; if(d){ const fade0=(d.loop && d.loop.exitT0) || performance.now(); if(m.loop && m.loop.exit) m.loop.exitT0=fade0; d.loop=m.loop||null; d.loopTail=(!m.loop && m.leaving && playing[m.index]) ? { ...m.leaving, exit:true, exitT0:fade0, t0:performance.now(), until:leaveAt(m.leaving), foldEnd:leaveAt(m.leaving)-Math.min(LEAVE_EARLY_MS, m.leaving.beats*30000/(live.tempo||120)) } : null; if(!m.loop && txn[m.index] && txn[m.index].kind==="loop") clearTxn(m.index); if(m.looping!=null){ const lp=m.looping!==false; if(d.looping!==lp){ d.looping=lp; deckDirty(d); } } syncLoopButtons(m.index); if(panels[m.index]) renderMini(panels[m.index], d); requestFrame(); } }  // beat-loop set/resized/cleared -> view mode + bracket + minimap + pad state; a written exit ends the pad pulse
    else if(m.t==="stopped"){ stoppedDeck(m.index, m.mode, m.atBeat); }                    // pause/stop landed at the quant grid -> freeze in place / park at start
    else if(m.t==="nudged"){                                                              // a HARDWARE nudge landed: shift this window's clock like Shift+drag does (else the DLL bleeds it in over ~1 s, or hides it)
      const i=m.index; if(playing[i] && decks[i] && !decks[i].empty && isFinite(m.delta)){ const now=performance.now();
        anchorBeat[i]=beatAt(i,now)-m.delta; anchorPerf[i]=now; nudgeHold[i]=now; errHist[i]=null; requestFrame(); } }
    else if(m.t==="cancelled"){ revertArmed(m.index); if(txn[m.index] && txn[m.index].kind==="loop") clearTxn(m.index); }                                       // server aborted a pending action -> glide the translucent preview back to the live position
    else if(m.t==="noact"){ if(!(pending[m.index] && pending[m.index].kind==="stop")) clearTxn(m.index); clearStopHint(m.index); }                                                // the press changed nothing: drop its pulse, leave real pending fills alone
    else if(m.t==="cuehold"){ setPreviewState(m.index, m.on, m.latched, m.src); }                       // a cue preview started/ended/latched on this deck (any source)
    else if(m.t==="color"){ const d=decks[m.index]; if(d){ d.color=m.color; deckDirty(d); updateRailStatic(m.index); } }   // re-tint the rail accent + minimap
    else if(m.t==="cue"){ const d=decks[m.index]; if(d){ d.cue=m.on; updateCueBtn(m.index); } }   // headphones (cue/PFL) state for this deck
    else if(m.t==="slip"){ const d=decks[m.index]; if(d){ d.slip=!!m.on; updateSlipBtn(m.index); } }   // SLIP LOOP switched (deck controls, MIDI, another window)
    else if(m.t==="stems"){ onStemsState(m.index, m.stems); }
    else if(m.t==="stemroles"){ onStemRoles(m.index, m.roles); }                          // a stem track's role changed   // a stem deck's mute / solo / level
    else if(m.t==="cues"){ const d=decks[m.index]; if(d){ d.hotCues=m.cues||{}; if(WaveColors.cfg.colorMode==="track"){ deckDirty(d); requestFrame(); } updateRailStatic(m.index); if(cueMenu && cueMenu.i===m.index) paintCueMenu(); } }   // hot cue set/deleted: rebuild pad + minimap; the FLAT style bakes section ink into tiles, so re-bake; sync an open menu
    else if(m.t==="grid"){                                                                // beatgrid write result / status flip (grid pads + status dot), or a refusal reason
      const rec=panels[m.index];
      if(m.error){ setStatus(gridErrText(m.error), "error"); gridPrev[m.index]=null;       // refused -> the previewed lines must not lie...
        if(rec && rec.padMode==="grid") buildPad(rec, m.index, decks[m.index]); }         // ...and neither may the pads (a scrubbed BPM readout snaps back to the real value)
      else { const d=decks[m.index]; if(d){ d.grid=m.grid||null; if(m.origBpm!=null) d.origBpm=m.origBpm; if(m.anchor!=null) d.gridAnchor=m.anchor; if(rec && rec.padMode==="grid") buildPad(rec, m.index, d); } } }
    else if(m.t==="cuemode"){ applyCueMode(m.mode); }                                     // Live's Solo-vs-Cue mode (inferred) -> show/hide the headphone buttons app-wide
    else if(m.t==="reload"){ loadDecks(); if(window.__lib) window.__lib.refresh(); }      // tracks rescanned: refetch the deck list (+ the Library if shown)
    else if(m.t==="license"){ applyLicense(m.state); }                                    // license state flipped -> pill + Settings, no reload
    else if(m.t==="links"){ if(m.links && m.links.buy){ BUY_URL=m.links.buy; const b=document.getElementById("licBuyLink"); if(b) b.href=BUY_URL; } }
    else if(m.t==="update"){ applyUpdate(m.update); }                                     // a newer PUBLIC release appeared -> Settings Updates row + the build dot
    else if(m.t==="trial"){ onTrialEvent(m); }                                            // trial gate: warning toast at 14:00, interrupt overlay at 15:00
    requestFrame();                                                                       // any server message -> paint once (covers a stopped transport)
  };
}
// LIVE pill: reflects whether Live is actually TICKING and the transport rolling, not just socket-open.
let connOpen=false, lastTickAt=0, bridgeUp=null, tickCount=0;   // connOpen = our WS; bridgeUp = server<->Live from "health" (null until the first push); tickCount guards the fallback
let _rsLastFresh=null;   // last-known Live-bridge freshness -> re-check the Remote Script nag on (dis)connect
function setConn(ok){ connOpen=ok; if(!ok){ lastTickAt=0; bridgeUp=null; tickCount=0; } updateLivePill(); }   // socket down -> we no longer know the bridge state
// Three failure reasons, each with a hover hint: our server gone, Live not connected, or Live connected but silent.
function updateLivePill(){
  const dot=document.getElementById("conn"), lbl=document.getElementById("connstate"), pill=document.getElementById("livePill"); if(!dot) return;
  const fresh = connOpen && lastTickAt && (performance.now()-lastTickAt)<2500;
  // The "health" push is authoritative; only before it (an old server) fall back to tick freshness, requiring a real STREAM (> 2 ticks).
  const bridge = bridgeUp===null ? (tickCount>2 && fresh) : bridgeUp;
  const playing = bridge && live.isPlaying;                      // the clock is rolling
  if(fresh!==_rsLastFresh){ _rsLastFresh=fresh; if(window.__rsRefresh) window.__rsRefresh(); }   // Live just connected/dropped
  let cls="dot", txt, hint;
  if(!connOpen){ cls+=" off"; txt="offline"; hint="Live link - the app's audio server isn't reachable; reconnecting. If this persists, relaunch DJ Waveforms."; }
  else if(bridgeUp===null && !bridge){ cls+=" off"; txt="connecting"; hint="Live link - checking the connection to Ableton Live..."; }   // just connected, state not yet known: neutral, never a false green
  else if(!bridge){ cls+=" stale"; txt="no signal"; hint="Live link - Ableton Live isn't connected. Make sure Live is running and 'AbletonJS' is enabled as a Control Surface (Live > Settings > Link/Tempo/MIDI)."; }
  else if(playing && !fresh){ cls+=" stale"; txt="no signal"; hint="Live link - Live is rolling but its position stopped updating. Use Refresh to reconnect."; }   // the ONE genuine stall: transport playing yet frozen (e.g. a listener dropped)
  else { cls+=" live"; txt="live"; if(playing) cls+=" playing"; hint = playing ? "Live link - connected to Ableton Live, clock running." : "Live link - connected to Ableton Live (transport stopped)."; }   // connected = live even when paused; the pulse IS the running-clock indicator
  dot.className=cls; lbl.textContent=txt;
  if(pill) pill.dataset.hint=hint;                              // dynamic hint -> the existing data-hint hover delegation surfaces the reason in the status bar
  if(window.djLibLive) window.djLibLive({ connOpen, bridge:!!bridge, known:bridgeUp!==null, fresh, ticks:tickCount });   // the Library reads the same truth; the PILL is the one place the connection is said
}
setInterval(updateLivePill, 1000);                              // re-evaluate freshness even when no tick arrives (catches a silent stall)

// ---- per-lane "loading" veil: pure CSS (animates while the server decodes); shown only past a short delay; failsafe-removed. ----
const VEIL_DELAY_MS = 700;   // before the "Loading..." badge shows: cached swaps land in ~470 ms and never flash it
function loadingLayer(){ let l=document.getElementById("loadingLayer"); if(!l){ l=document.createElement("div"); l.id="loadingLayer"; const s=document.getElementById("stage"); if(s) s.appendChild(l); } return l; }
// Show the veil on lane i (immediate for a user DROP). Idempotent; re-arms the failsafe, so a noted long warp keeps it up while the server talks.
const NOTE_DWELL_MS = 900;   // a second line stays readable: the next one waits until this one has been up this long
function showDeckLoading(i, immediate, note){
  let c=loadChips[i];
  const setNote=(cc)=>{ if(!cc.el) return;
    const wait = cc.noteAt ? NOTE_DWELL_MS - (performance.now() - cc.noteAt) : 0;
    clearTimeout(cc.noteT); if(wait > 0){ cc.noteT=setTimeout(()=>setNote(cc), wait); return; }
    let n=cc.el.querySelector(".dlc-note");
    if(cc.note){ if(!n){ n=document.createElement("span"); n.className="dlc-note"; cc.el.appendChild(n); } if(n.textContent!==cc.note){ n.textContent=cc.note; cc.noteAt=performance.now(); } }
    else if(n){ n.remove(); cc.noteAt=0; } };
  if(c){
    if(c.fade){ clearTimeout(c.fade); c.fade=0; } if(c.cap){ clearTimeout(c.cap); c.cap=0; } c.revealing=false; if(c.el) c.el.classList.remove("out");
    if(note!==undefined){ c.note=note||null; setNote(c); }
    if(c.kill) clearTimeout(c.kill);
    c.kill=setTimeout(()=>hideDeckLoading(i), 9000);                                // re-armed per server message (see above)
    return;
  }
  c={ timer:0, kill:0, cap:0, fade:0, el:null, arrived:false, revealing:false, stable:0, lastA:null, note:note||null }; loadChips[i]=c;
  const make=()=>{ c.timer=0;
    const R=laneRects()[i] || { y:0, h:H };
    const el=document.createElement("div"); el.className="deckLoadChip";
    el.style.top=R.y+"px"; el.style.height=R.h+"px";
    el.innerHTML='<span class="dlc-txt">Loading…</span>';
    loadingLayer().appendChild(el); void el.offsetWidth; el.classList.add("in");   // reflow then .in -> CSS fades it in
    c.el=el;
    setNote(c);
  };
  if(immediate) make(); else c.timer=setTimeout(make, VEIL_DELAY_MS);   // the badge waits for a GENUINELY slow load; the mid-load freeze applies at once
  c.kill=setTimeout(()=>hideDeckLoading(i), 9000);                                  // failsafe: never leave a stuck panel if no deck ever arrives
}
// New waveform arrived: HOLD the veil until the clock RE-ANCHORS (else it paints at the start marker then jumps). Faded from onTick, timeout fallback.
function revealDeck(i){
  const c=loadChips[i]; if(!c) return;
  c.arrived=true;                                        // release the mid-load clock freeze in onTick
  if(c.timer){ clearTimeout(c.timer); c.timer=0; }
  if(!c.el){ hideDeckLoading(i); return; }
  if(c.revealing || c.fade) return;
  c.revealing=true;
  c.cap=setTimeout(()=>fadeDeckLoading(i), 700);         // fallback: fade even if the clock never re-anchors (no ticks)
}
// onTick calls this once the new clip's clock has anchored; also the cap fallback. Idempotent.
function fadeDeckLoading(i){
  const c=loadChips[i]; if(!c || c.fade) return;
  c.revealing=false; if(c.cap){ clearTimeout(c.cap); c.cap=0; }
  if(!c.el){ hideDeckLoading(i); return; }
  c.fade=setTimeout(()=>{ if(c.el) c.el.classList.add("out"); c.fade=setTimeout(()=>hideDeckLoading(i), 170); }, 50);  // tiny settle so the anchored frame paints, then fade
}
function hideDeckLoading(i){ const c=loadChips[i]; if(!c) return; clearTimeout(c.noteT); if(c.timer)clearTimeout(c.timer); if(c.kill)clearTimeout(c.kill); if(c.cap)clearTimeout(c.cap); if(c.fade)clearTimeout(c.fade); if(c.el)c.el.remove(); delete loadChips[i]; }

// PARK a non-playing deck: the first cue (Settings "Load to the first cue", default on), else the FIRST BAR LINE at/after the audio start.
// Never raw beat0 or a warp marker (both can sit off-grid, so a quantized fire launches out of phase). Unwarped: the true start; a tiled loop: its loop start.
// A transient cue-park (no Live write), before revealDeck on load; also after a full STOP.
function firstCueBeat(d){
  if(!d || !d.hotCues) return null;
  let best=null;
  for(const slot in d.hotCues){ const e=d.hotCues[slot]; if(e && Number.isFinite(e.beat) && (best===null || e.beat<best)) best=e.beat; }
  return best;
}
// A clip is a LOOP only when short enough (<= 32 bars, the server's isLoopClip); full tracks often have the switch on.
function isShortLoop(d){ const sig=(d&&d.sigNum)||4; return !!(d && d.looping!==false && d.lengthBeats>0 && d.lengthBeats<=32*sig); }
function parkTargetBeat(d){
  const b = loadFromCue ? firstCueBeat(d) : null;          // the toggle only decides whether cues take precedence
  if(b!=null) return b;
  const b0=d.beat0;
  if(d.warping===false || isShortLoop(d)) return b0;       // unwarped / a real tiled loop -> the beginning; a full track with the switch on takes the bar line like any track
  const sig=d.sigNum||4;
  const bar=Math.ceil(b0/sig - 1e-4)*sig;                  // first bar line at/after the audio start (1e-4 absorbs float noise when the audio begins dead on a line)
  return bar<=b0+(d.lengthBeats||0) ? bar : b0;            // degenerate sub-bar clip -> its beginning
}
function parkDeck(i, force){
  if(!force && playing[i]) return;                         // force: a just-landed stop (playing[] flips on the NEXT tick)
  const d=decks[i]; if(!d || d.empty) return;
  const b=parkTargetBeat(d);
  if(!Number.isFinite(b)) return;
  const cur = d.pausedBeat!=null ? d.pausedBeat : d.startBeat;
  if(cur!=null && Math.abs(cur-b)<1e-6) return;            // already parked there -> nothing to do
  d.pausedBeat=b; sendSetPause(i, b);                      // transient park; Play resumes here
}

// ---------------- controls ----------------
const ZOOM_MIN = 8, ZOOM_MAX = 280;                                    // px per beat - the whole zoom range, and the ends an absolute control maps across
function setZoom(v){ zoom=Math.max(ZOOM_MIN,Math.min(ZOOM_MAX,v)); try{ uiPrefs.set("optZoom", zoom); }catch{} requestFrame(); scheduleRebuild(); }   // repaint now; texture rebuilds after the debounce; persisted
window.addEventListener("wheel",e=>{
  if(!(e.target.closest && e.target.closest("#stage"))) return;   // zoom ONLY over a waveform lane; elsewhere a two-finger drag scrolls natively
  e.preventDefault(); setZoom(zoom*(e.deltaY<0?1.08:0.926));
},{passive:false});
// MIDI/keyboard zoom actions: scale by a PERCENTAGE per detent or press. No accumulator or rate floor (continuous and cheap); down is the exact inverse of up.
const ZOOM_STEP_PCT = 12;                                              // % per detent / key press (a wheel notch is 8%)
window.djZoomStep = (delta, ticks, step) => {
  const n = (isFinite(+ticks) && +ticks !== 0) ? +ticks : Math.trunc(+delta || 0);
  if(!n) return;
  const pct = (isFinite(+step) && +step > 0) ? +step : ZOOM_STEP_PCT;   // the binding's own step wins; anything unusable falls back
  setZoom(zoom * Math.pow(1 + pct/100, n));
};
// ui.zoom.set from an ABSOLUTE control: `min`/`max` are px-per-beat ends (blank = ZOOM_MIN..ZOOM_MAX; min > max inverts).
// Travel is GEOMETRIC (every inch the same ratio). PICKUP is done here against the REAL zoom in travel space (the server only knows its last write);
// it re-arms whenever the zoom moves by another route. One state per action.
const zoomPick = { on:false, last:null, sent:null };
window.djZoomSet = (p, min, max, pickup) => {
  // null/undefined/"" = NO POSITION, not zero (+null is 0 and would slam the zoom to minimum).
  if(p == null || p === "" || !isFinite(+p)) return;
  p = Math.max(0, Math.min(1, +p));
  const ends = (v, dflt) => (isFinite(+v) && +v > 0 ? Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, +v)) : dflt);
  const lo = ends(min, ZOOM_MIN), hi = ends(max, ZOOM_MAX);
  // Equal ends = "put the zoom here": usable, not dead; no pickup (no throw).
  const want = lo === hi ? lo : lo * Math.pow(hi/lo, p);
  if(pickup && lo !== hi){
    const span = Math.abs(Math.log(hi/lo));
    if(zoomPick.on && zoomPick.sent != null && Math.abs(Math.log(zoom/zoomPick.sent)) > 0.06*span) { zoomPick.on=false; zoomPick.last=null; }   // moved elsewhere -> pick it up again
    if(!zoomPick.on){
      const here = Math.log(want/zoom);
      const crossed = zoomPick.last != null && Math.log(zoomPick.last/zoom) * here < 0;
      zoomPick.last = want;
      if(!(Math.abs(here) <= 0.04*span || crossed)) return;             // not there yet - the control stays silent
      zoomPick.on = true;
    }
    zoomPick.sent = want;
  }
  setZoom(want);
};

function laneAt(clientY){ const r=cv.getBoundingClientRect(), y=clientY-r.top; return y<0 ? -1 : laneIndexAtY(y); }
function sendSeek(i, frac, quantize=true){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"seek", index:i, frac, quantize })); }   // playing deck: scrub to `frac` of the clip; quantize=false => exact (client already cursor-snapped)
function sendSetPause(i, beat){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setpause", index:i, beat })); }  // non-playing deck: set the transient cue (pausedBeat), no Live write
function sendSetCue(i, slot, beat){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setcue", index:i, slot, beat, key:d&&d.cueKey })); }   // key = track identity; server drops it if the deck rebound to another clip
function sendCueDown(i, slot){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"cuedown", index:i, slot, key:d&&d.cueKey })); }   // hot cue PRESS (hold-to-play from park); slot omitted = the transport CUE button
function sendCueUp(i, latch){ if(sock && sock.readyState===1) sock.send(JSON.stringify(latch ? { t:"cueup", index:i, latch:true } : { t:"cueup", index:i })); }   // release: snap back to the cue; latch:true = released over Play (CUP), keep playing
function sendClearCue(i, slot){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"clearcue", index:i, slot, key:d&&d.cueKey })); }
function sendSetCueFill(i, slot, on){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setcuefill", index:i, slot, on:!!on, key:d&&d.cueKey })); }
function sendSetCueColor(i, slot, color){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setcuecolor", index:i, slot, color:color||"", key:d&&d.cueKey })); }   // color="" resets to the slot default
function sendSetCueMode(i, slot, mode){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setcuemode", index:i, slot, mode:(mode==null?null:mode), key:d&&d.cueKey })); }   // per-cue WARP MODE; null clears (the server owns every write)
function sendSetCueLoop(i, slot, bars){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setcueloop", index:i, slot, bars:(bars==null?null:bars), key:d&&d.cueKey })); }   // per-cue LOOP length in bars; null clears
function sendSetCueAuto(i, slot, on){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setcueauto", index:i, slot, on:!!on, key:d&&d.cueKey })); }   // LOOP WHEN REACHED
function loopLabel(bars){ const k=LOOP_BARS.indexOf(bars); return k>=0 ? LOOP_LABELS[k] : String(bars); }
function warpModeList(){ return [[0,"Beats","BT"],[1,"Tones","TN"],[2,"Texture","TX"],[3,"Re-Pitch","RP"],[4,"Complex","CX"],[6,"Complex Pro","PRO"]]; }   // Live's warp modes (mirrors cue-mode.js); a function so it hoists
function warpModeName(id){ const w=warpModeList().find(x=>x[0]===id); return w?w[1]:""; }
function warpModeCode(id){ const w=warpModeList().find(x=>x[0]===id); return w?w[2]:""; }
function sendResetCues(i){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"resetcues", index:i, key:d&&d.cueKey })); }   // shift-click Cue pill: clear user cues + restore hidden Serato cues
// SET a hot cue at the playhead, snapped to the live quant grid (Off = exact), in beats.
function setCueAtPlayhead(i, slot){
  const d=decks[i]; if(!d || d.empty || d.noAudio) return;
  let cur;
  if(pending[i] && pending[i].kind!=="slip") cur=pending[i].target;   // a move is armed -> capture WHERE IT WILL LAND, not the mid-scroll position (a slip exit still plays the loop)
  else if(playing[i] && !clkInit[i]) cur=d.startBeat ?? 0;         // clock not anchored yet: use the start marker, not a bogus extrapolation
  else cur=deckCur(i, performance.now());
  sendSetCue(i, slot, targetForDrag(d, cur, d.warping!==false));   // unwarped: no grid to snap to - store the exact spot
}
function sendNudge(i, delta){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"nudge", index:i, delta })); }  // playing deck: platter phase shift by `delta` beats
function sendJump(i, delta){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"jump", index:i, delta })); }   // playing: phase-locked jump by `delta` beats on the launch line; inside a loop it slides the loop
function sendSetCueName(i, slot, name){ const d=decks[i]; if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setcuename", index:i, slot, name, key:d&&d.cueKey })); }  // rename the cue shown in `slot`
function relX(e){ return e.clientX - cv.getBoundingClientRect().left; }
function relY(e){ return e.clientY - cv.getBoundingClientRect().top; }
// Arm a MOVE on a PLAYING deck (drag / minimap / cue). The DISPLAY scrolls INTO the snapped target (clock shifted by target - nextBar) and lands on it at the downbeat;
// the water-fill rises over the wait, and onTick clears pending when the scrub lands.
function armMove(i, target, fromBeat, exact, noSend){
  const d=decks[i]; if(!d||d.empty||!playing[i]) return;
  const now=performance.now(), beat0=d.beat0||0, len=d.lengthBeats||1, sig=d.sigNum||4, gb=quantGridBeats(sig), live0=beatAt(i,now);
  if(!noSend) sendSeek(i, (target-beat0)/len, !exact);                                    // exact = precise target, no server re-round; noSend = a cue press carries its own command
  let beatsLeft=0, offset=target-live0;                                                    // offset = target - live0: the display FREEZES at target, zero jump on release
  if(gb>0 && d.warping!==false){ const nb=Math.ceil((live0+1e-4)/gb)*gb; beatsLeft=Math.max(0,nb-live0); }   // beatsLeft to the next quant line, on ABSOLUTE grid lines (round(beat/g)*g), never beat0-anchored; the server's arm merges over it. UNWARPED: positions are seconds, freeze and clear on landing
  pending[i]={ kind:"seek", target, offset, armStart:now, armMs:(live.tempo>0? beatsLeft*60/live.tempo*1000 : 0), live0, beatsLeft };  // kind:"seek" is REQUIRED: onTick's landing logic gates on it
  const startDisp=live0+offset;                                                            // where the scroll-into begins right now (= target - beatsLeft)
  glide[i]=(fromBeat!=null && Math.abs(fromBeat-startDisp)>1e-3) ? { delta:fromBeat-startDisp, t0:now } : null;   // ease the drop point onto the scroll-into trajectory
  requestFrame();
}

// Drag a deck, gesture per drag from Shift: GRAB = snap to the quant grid on release; NUDGE (Shift) = phase by hand, or an exact park when stopped.
function dragModes(e){
  const nudge = !!e.shiftKey;
  return { nudge, fine: nudge };                 // nudge => fine (8x) drag sensitivity for precise alignment
}
cv.addEventListener("mousedown", e=>{
  if(e.button!==0) return;
  if(heightDrag) return;                                        // a right-button height drag is live -> don't start a concurrent scrub
  if(chipAt(relX(e), relY(e))){ e.preventDefault(); return; }   // pressing a cue chip is for rename (double-click), not a scrub
  const i=laneAt(e.clientY), d=decks[i]; if(i<0||i>=shownDecks()||!d||d.empty) return;
  if(lanesLocked && !(panels[i] && panels[i].padMode==="grid")){ e.preventDefault(); return; }   // "Lock waveform lanes": no grab or nudge (a grid-editor drag stays)
  if(panels[i] && panels[i].padMode==="grid"){
    // GRID mode: parked = a FREE seek (exact, Shift = fine) to put a kick under 1.1.1; playing = the glide.
    if(gridWrite!==true) return;
    drag={ i, type:"grid", downX:relX(e), curX:relX(e), prevX:relX(e), acc:0, startCur:deckCur(i,performance.now()), moved:false, glide:false, lastSend:0 };
    e.preventDefault(); return;
  }
  // Continue from the CURRENT display: a re-grab picks up the armed scroll position (never snaps back to live).
  drag={ i, type:"wave", downX:relX(e), curX:relX(e), startCur:deckCur(i,performance.now()), moved:false, ...dragModes(e) };
  e.preventDefault();                                  // no grab-hand cursor on the waveform (plain arrow) — it just stays as-is during a scrub
});
window.addEventListener("mousemove", e=>{ if(!drag) return;
  if(drag.type==="mini"){ const r=drag.miniRect; if(r){ const gear=e.shiftKey?1/MINI_FINE_DIVISOR:1; drag.vFrac += (e.clientX-drag.prevX)/r.width*gear; drag.prevX=e.clientX; drag.curFrac=Math.max(0,Math.min(1,drag.vFrac)); } }   // minimap scrub, delta-geared: gear 1 = the absolute map; Shift mid-drag = 1/64 sensitivity

  else { const nx=relX(e);
    if(drag.type==="grid" && !playing[drag.i]){ drag.acc += (nx-drag.prevX)*(e.shiftKey?1/FINE_DIVISOR:1); drag.prevX=nx; }   // free-seek gearing: Shift slows 8x mid-drag without a position jump
    drag.curX=nx; if(Math.abs(drag.curX-drag.downX)>2) drag.moved=true;
    if(drag.type==="grid" && playing[drag.i]){
      // playing-deck grid drag = the GLIDE: stream the ABSOLUTE offset (self-heals a dropped message).
      const want=(drag.curX-drag.downX)/(zoom*FINE_DIVISOR), now=performance.now();
      if(!drag.glide && Math.abs(want)>1e-4){ drag.glide=true; sendGrid({ t:"grid.nudge", index:drag.i, phase:"start" }); }
      if(drag.glide && now-drag.lastSend>=80){ drag.lastSend=now; sendGrid({ t:"grid.nudge", index:drag.i, phase:"adjust", delta:want }); }
      setStatus(`Grid glide ${(want>=0?"+":"")}${want.toFixed(3)} beats - release to lock the correction in`, "hint");
    } } });
window.addEventListener("mouseup", e=>{
  if(!drag) return;
  if(e.button!==0) return;                                             // only the LEFT release commits
  const dr=drag, now=performance.now();
  const releasedBeat=deckCur(dr.i, now);                               // the dragged position — capture BEFORE clearing drag
  if(dr.type==="grid"){
    drag=null;
    const dG=decks[dr.i];
    if(dG && !dG.empty && dr.moved){
      if(playing[dr.i]){
        const off=(dr.curX-dr.downX)/(zoom*FINE_DIVISOR);
        if(dr.glide){ sendGrid({ t:"grid.nudge", index:dr.i, phase:"adjust", delta:off }); sendGrid({ t:"grid.nudge", index:dr.i, phase:"end" }); setStatus("Grid glide locking in (commits after the ramp plays through)...", "hint"); }
      } else {
        // FREE park: exactly where released, no quantize.
        const pos=targetForDrag(dG, releasedBeat, false);
        dG.pausedBeat=pos; sendSetPause(dr.i, pos); clearPending(dr.i);
        const gd=releasedBeat-pos;                                     // only a clamp/wrap leaves a residual to ease back
        glide[dr.i] = Math.abs(gd)>1e-3 ? { delta:gd, t0:now } : null;
      }
    }
    requestFrame(); return;
  }
  const sNap=((dr.type==="wave"||dr.type==="mini") && !dr.nudge && playing[dr.i] && decks[dr.i] && !decks[dr.i].empty) ? snapState(dr.i, Math.round(W*PLAYHEAD_FRAC), now) : null;   // ALIGN-AT-PLAYHEAD: the bar at the PLAYHEAD, computed while the drag is live (deckCur depends on it)
  drag=null; cv.style.cursor="default";
  const d=decks[dr.i]; if(!d||d.empty){ requestFrame(); return; }
  const beat0=d.beat0||0, len=d.lengthBeats||1, sig=d.sigNum||4;
  if(dr.type==="wave" && !dr.moved){ requestFrame(); return; }         // a plain click on the waveform does nothing
  if(dr.nudge && dr.type==="wave" && playing[dr.i]){
    // NUDGE on a PLAYING deck: commit the offset and shift the local clock at once; the DLL reconciles.
    if(d.warping===false){ setStatus("Unwarped track - hand-nudge needs a warped clip (Live can't move unwarped audio).", "error"); glide[dr.i]=null; requestFrame(); return; }
    const off=(dr.curX-dr.downX)/(zoom*FINE_DIVISOR);
    if(Math.abs(off)>1e-4){ sendNudge(dr.i, off); anchorBeat[dr.i]=beatAt(dr.i,now)-off; anchorPerf[dr.i]=now; nudgeHold[dr.i]=now; }  // hold the clock until Live's relative move lands
    glide[dr.i]=null;
  } else {
    const raw = dr.type==="mini" ? beat0+dr.curFrac*len               // minimap = grab/jump (rail position maps straight to a beat)
                                 : dr.startCur-(relX(e)-dr.downX)/(zoom*(dr.fine?FINE_DIVISOR:1));   // beat under the PLAYHEAD
    const isNudge = dr.nudge && dr.type==="wave";                      // (here: nudge on a STOPPED deck -> exact cue)
    const gridEd = panels[dr.i] && panels[dr.i].padMode==="grid";      // grid editor open -> every parked seek is EXACT (minimap included): precision placement, never snapped
    const uq = d.warping===false;                                     // UNWARPED: the "beats" are SECONDS and there is no grid - every placement is exact
    if(!playing[dr.i]){                                               // NOT PLAYING: a drop CUES here (pausedBeat), instant, no Live write
      const pos=targetForDrag(d, raw, !isNudge && !gridEd && !uq);
      d.pausedBeat=pos; sendSetPause(dr.i, pos); clearPending(dr.i);
      const gdelta=releasedBeat - pos;                               // ease from the release point to the snapped cue
      glide[dr.i] = Math.abs(gdelta) > 1e-3 ? { delta:gdelta, t0: now } : null;
    } else {                                                          // PLAYING GRAB/minimap: cue the bar on the PLAYHEAD; it locks there and the audio jumps on the next downbeat
      const gb=quantGridBeats(sig);
      let pos = uq ? raw : (sNap ? sNap.yellow.beat : (gb>0?Math.round(raw/gb)*gb:raw));   // the upcoming bar at the playhead (the yellow marker); unwarped = exact
      if(d.looping!==false) pos=beat0+((((pos-beat0)%len)+len)%len); else pos=Math.max(beat0,Math.min(beat0+len,pos));
      armMove(dr.i, pos, releasedBeat, uq || gb<=0);                  // freezes the display at the playhead bar; audio lands on the next downbeat (unwarped: no quant wait)
    }
  }
  requestFrame();
});
cv.addEventListener("mousemove", e=>{ if(drag) return;                 // plain arrow everywhere on the canvas
  if(cv.style.cursor!=="default") cv.style.cursor="default"; });
// ---- hot-cue RENAME: double-click a cue's chip -> an in-place editor over it; Enter/blur commits, Esc cancels ----
const renameEl = document.getElementById("cueRename");
let renaming = null;                                                   // { i, slot } while the editor is open
function openRename(c){
  const d=decks[c.i]; if(!d || d.empty || d.noAudio || !d.cueKey) return;   // need an audio identity to persist the name
  closeCueMenu(false);                                                 // never both editors at once
  const e = d.hotCues && d.hotCues[c.slot]; const col = e ? cueColor(e, c.slot) : HOTCUE_COL;
  renaming = { i:c.i, slot:c.slot };
  renameEl.value = (e && e.name) || "";
  renameEl.style.background = col; renameEl.style.color = chipTextCol(col);
  const w = Math.max(64, c.w + 18);
  renameEl.style.width = w + "px";
  renameEl.style.left = Math.max(2, Math.min(W - w - 2, Math.round(c.x + c.w/2 - w/2))) + "px";   // centred on the chip
  renameEl.style.top  = (c.y - 1) + "px";
  renameEl.style.display = "block"; renameEl.focus(); renameEl.select();
  setTimeout(()=>document.addEventListener("pointerdown", onRenameDown, true), 0);   // close on any outside pointerdown (a preventDefault'd pointerdown never makes a mousedown)
}
function onRenameDown(e){ if(renaming && e.target!==renameEl){ e.preventDefault(); e.stopPropagation(); commitRename(); } }   // swallow the dismissing press
function commitRename(){ if(!renaming) return; const r=renaming; renaming=null; renameEl.style.display="none"; document.removeEventListener("pointerdown", onRenameDown, true); const v=renameEl.value.trim(); if(v) sendSetCueName(r.i, r.slot, v); }   // empty -> keep the existing name (the usual rename-box behaviour)
function cancelRename(){ renaming=null; renameEl.style.display="none"; document.removeEventListener("pointerdown", onRenameDown, true); }
renameEl.addEventListener("keydown", e=>{ e.stopPropagation();         // keep digits/Esc/Space from triggering the global zoom/cancel shortcuts
  if(e.key==="Enter"){ e.preventDefault(); commitRename(); }
  else if(e.key==="Escape"){ e.preventDefault(); cancelRename(); } });
renameEl.addEventListener("blur", commitRename);
cv.addEventListener("dblclick", e=>{ const c=chipAt(relX(e), relY(e)); if(c){ e.preventDefault(); openRename(c); } });

// ---- hot-cue CONTEXT MENU (chip or pad): rename + 16 colours + Fill / Reset / Delete; the name commits on close. The canvas never shows the browser menu. ----
const ICON_CHECK = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
let cueMenu = null;   // { el, i, slot, src, nameInput, origName } while open
function closeCueMenu(commit){
  if(!cueMenu) return; const m=cueMenu; cueMenu=null;
  if(commit){ const v=m.nameInput.value.trim(); if(v && v!==m.origName) sendSetCueName(m.i, m.slot, v); }   // empty -> keep original
  document.removeEventListener("pointerdown", onCueMenuDown, true);
  document.removeEventListener("keydown", onCueMenuKey, true);
  window.removeEventListener("blur", onCueMenuBlur); window.removeEventListener("resize", onCueMenuBlur);
  m.el.remove();
}
function onCueMenuDown(e){ if(cueMenu && !cueMenu.el.contains(e.target)){ e.preventDefault(); e.stopPropagation(); closeCueMenu(true); } }   // pointerdown + swallow: closes even on preventDefault'd presses and never falls through
function onCueMenuKey(e){ if(e.key==="Escape" && cueMenu && document.activeElement!==cueMenu.nameInput){ e.preventDefault(); closeCueMenu(false); } }
function onCueMenuBlur(){ closeCueMenu(true); }
function cueMenuEntry(){ const m=cueMenu; if(!m) return null; const d=decks[m.i]; return (d && d.hotCues && d.hotCues[m.slot]) || null; }
function paintCueMenu(){                                                // reflect the live cue state (active swatch + fill toggle)
  const m=cueMenu, e=cueMenuEntry(); if(!m) return; if(!e){ closeCueMenu(false); return; }   // cue vanished (deleted/relocated) -> close
  const active=(cueColor(e, m.slot)||"").toLowerCase();
  m.el.querySelectorAll(".cueMenuSw button").forEach(b=> b.classList.toggle("cur", b.dataset.hex===active));
  m.el.querySelectorAll(".cueMenuModes button").forEach(b=> b.classList.toggle("cur", e.mode!=null && Number(b.dataset.mode)===e.mode));
  m.el.querySelectorAll(".cueMenuLoop button").forEach(b=> b.classList.toggle("cur", e.loop!=null && Number(b.dataset.bars)===e.loop));
  m.el.querySelector('[data-act="fill"]').classList.toggle("on", !!e.fill);
  const auto=m.el.querySelector('[data-act="auto"]'); auto.classList.toggle("on", !!e.auto); auto.classList.toggle("off", !e.loop || decks[m.i].warping===false);
}
function openCueMenu(o){                                                // o = { i, slot, x, y } (x,y = page coords to anchor at)
  const d=decks[o.i]; if(!d || d.empty || d.noAudio || !d.cueKey) return;
  const e=d.hotCues && d.hotCues[o.slot]; if(!e) return;
  cancelRename(); closeCueMenu(false);
  const el=document.createElement("div"); el.className="cueMenu";
  const name=document.createElement("input"); name.className="cueMenuName"; name.maxLength=40; name.spellcheck=false;
  name.autocomplete="off"; name.value=e.name||""; name.placeholder="Cue "+o.slot;
  const sw=document.createElement("div"); sw.className="cueMenuSw";
  for(const hex of CUE_PICKER){ const b=document.createElement("button"); b.dataset.hex=hex; b.style.background=hex; b.title=hex;
    b.onclick=()=>{ sendSetCueColor(o.i, o.slot, hex); closeCueMenu(false); }; sw.appendChild(b); }
  const sep=document.createElement("div"); sep.className="cueMenuSep";
  // Loop = jump here and loop; Warp = the mode of the section starting here.
  const chipRow=(cls,label,hint,off)=>{ const w=document.createElement("div"); w.className="cueMenuRow";
    const l=document.createElement("div"); l.className="cueMenuRowLab"; l.textContent=label;
    const g=document.createElement("div"); g.className=cls+(off?" off":""); g.dataset.hint=hint; w.append(l,g); return g; };
  const unwarped = d.warping===false;
  // CUE LOOP lengths = the Loop pads' lengths.
  const loops=chipRow("cueMenuLoop","Loop", unwarped ? "Loop - this clip is not warped in Live, so it cannot loop"
    : "Loop - pressing this cue jumps here and loops from it. Click the lit length to clear", unwarped);
  for(let k=0;k<LOOP_BARS.length;k++){ const bars=LOOP_BARS[k], b=document.createElement("button"); b.dataset.bars=String(bars); b.textContent=LOOP_LABELS[k];
    b.onclick=()=>{ const cur=cueMenuEntry(); sendSetCueLoop(o.i, o.slot, (cur && cur.loop===bars) ? null : bars); closeCueMenu(false); }; loops.appendChild(b); }
  // EVERY pick closes the menu. WARP MODE: from this cue to the next mode cue the deck plays in it.
  const modes=chipRow("cueMenuModes","Warp", unwarped ? "Warp mode - this clip is not warped in Live, so warp modes do not apply"
    : "Warp mode - from this cue until the next cue with a mode, the deck plays in it: launched here, parked here, or played into. Click the lit one to clear", unwarped);
  for(const [id,label] of warpModeList()){ const b=document.createElement("button"); b.dataset.mode=String(id); b.textContent=label;
    b.onclick=()=>{ const cur=cueMenuEntry(); sendSetCueMode(o.i, o.slot, (cur && cur.mode===id) ? null : id); closeCueMenu(false); }; modes.appendChild(b); }
  const sep0=document.createElement("div"); sep0.className="cueMenuSep";
  const mkItem=(act,label,danger)=>{ const it=document.createElement("div"); it.className="cueMenuItem"+(danger?" danger":""); it.dataset.act=act;
    const chk=document.createElement("span"); chk.className="cueMenuChk"; chk.innerHTML=ICON_CHECK; it.append(chk, label); return it; };   // tick slot before the label, like every menu
  const autoItem=mkItem("auto","Loop when reached",false);
  autoItem.dataset.hint = unwarped ? "Loop when reached - this clip is not warped in Live, so it cannot loop"
    : "Loop when reached - the loop also starts as the playhead plays into this cue. Pick a loop length first";
  autoItem.onclick=()=>{ const cur=cueMenuEntry(); if(cur && cur.loop) sendSetCueAuto(o.i, o.slot, !cur.auto); closeCueMenu(false); };
  loops.parentNode.appendChild(autoItem);
  const fillItem=mkItem("fill","Fill section",false);
  const resetItem=mkItem("reset","Reset colour",false);
  const delItem=mkItem("delete", e.src==="serato"?"Hide (file untouched)":"Delete", true);
  fillItem.onclick=()=>{ const cur=cueMenuEntry(); sendSetCueFill(o.i, o.slot, !(cur&&cur.fill)); closeCueMenu(false); };
  resetItem.onclick=()=>{ sendSetCueColor(o.i, o.slot, ""); closeCueMenu(false); };
  delItem.onclick=()=>{ sendClearCue(o.i, o.slot); closeCueMenu(false); };
  const sep2=document.createElement("div"); sep2.className="cueMenuSep";
  // The name commits on Enter or click-outside; Delete sits last behind a separator.
  el.append(name, sw, sep0, loops.parentNode, modes.parentNode, sep, fillItem, resetItem, sep2, delItem);
  name.addEventListener("keydown", ev=>{ ev.stopPropagation();          // keep digits/Space/Esc off the global zoom/cancel shortcuts
    if(ev.key==="Enter"){ ev.preventDefault(); closeCueMenu(true); } else if(ev.key==="Escape"){ ev.preventDefault(); name.value=cueMenu.origName; closeCueMenu(false); } });
  document.body.appendChild(el);
  cueMenu={ el, i:o.i, slot:o.slot, src:e.src, nameInput:name, origName:e.name||"" };
  const mw=el.offsetWidth, mh=el.offsetHeight;                          // clamp on-screen; flip up if it would overflow the bottom
  el.style.left=Math.max(6, Math.min(o.x, window.innerWidth-mw-6))+"px";
  el.style.top=((o.y+mh+6>window.innerHeight) ? Math.max(6, o.y-mh-6) : o.y+6)+"px";
  paintCueMenu();
  setTimeout(()=>document.addEventListener("pointerdown", onCueMenuDown, true), 0);
  document.addEventListener("keydown", onCueMenuKey, true);
  window.addEventListener("blur", onCueMenuBlur); window.addEventListener("resize", onCueMenuBlur);
}
cv.addEventListener("contextmenu", e=>{                                 // suppress the browser menu on the whole canvas; open OUR menu only over a cue
  e.preventDefault();
  if(suppressCtx){ suppressCtx=false; return; }                        // a right-drag just resized the waveform: no cue menu
  const c=chipAt(relX(e), relY(e)); if(c) openCueMenu({ i:c.i, slot:c.slot, x:e.clientX, y:e.clientY });
});
// ---- RIGHT-DRAG to RESIZE (all decks): a main lane drives cfg.ampFrac, a stem lane cfg.stemAmpFrac, an overview cfg.miniHeight. A real drag suppresses the next context menu. ----
let heightDrag=null, suppressCtx=false;
const HEIGHT_SENS={ ampFrac:0.0045, stemAmpFrac:0.0045, miniHeight:1.0 };   // value change per pixel of vertical drag
function onStemLane(i, y){ const R=laneRects()[i], d=decks[i]; return !!(R && R.stems && d && d.stemViews && R.stems.some(S=>y>=S.y && y<S.y+S.h)); }
function startHeightDrag(key, e){ if(!window.WaveColors) return; heightDrag={ key, startY:e.clientY, startVal:WaveColors.cfg[key], moved:false }; e.preventDefault(); }
window.addEventListener("mousemove", e=>{ if(!heightDrag) return;
  const dy=heightDrag.startY-e.clientY; if(Math.abs(dy)>2) heightDrag.moved=true;
  WaveColors.set(heightDrag.key, heightDrag.startVal + dy*HEIGHT_SENS[heightDrag.key]); });
window.addEventListener("mouseup", e=>{ if(!heightDrag) return; if(e.button===2 && heightDrag.moved) suppressCtx=true; heightDrag=null; });
cv.addEventListener("mousedown", e=>{ if(e.button!==2) return;          // right-button on the waveform (not over a cue chip) starts a height drag
  if(drag) return;                                                     // a left-button scrub is live -> don't start a concurrent height drag
  if(chipAt(relX(e), relY(e))) return; const i=laneAt(e.clientY), d=decks[i];
  if(i>=0 && i<shownDecks() && d && !d.empty) startHeightDrag(onStemLane(i, relY(e)) ? "stemAmpFrac" : "ampFrac", e); });
// Esc is the ONE hardcoded key (the mapping engine reserves it); every other shortcut is a keyboard-map binding.
// TYPING IS SACRED: shortcuts check here (`closest`, text entry only) instead of per field. library.js reads window.djTypingTarget; ui/midi.js keeps its own copy for its tests.
const editableTarget = (t) => !!(t && t.closest && t.closest("textarea, [contenteditable=true], [contenteditable=''], input:not([type=checkbox], [type=radio], [type=range], [type=button], [type=submit], [type=reset], [type=color], [type=file])"));
window.djTypingTarget = editableTarget;
window.addEventListener("keydown",e=>{ const c=e.code;
  if(editableTarget(e.target)) return;             // in a text field: every key below belongs to the field
  if(c==="Escape"){                                // ESC = cancel any quantized action still waiting on a deck, as if it never happened
    let any=false;
    for(let i=0;i<decks.length;i++){
      const p=pending[i];
      if(p && p.kind==="stop"){ sendCancel(i); clearTxn(i); clearStopHint(i); clearPending(i); any=true; }   // pending PAUSE/STOP -> abort (server re-fires); drop fill, pulse and hint
      else if(p && (p.kind==="seek" || p.kind==null)){ sendCancel(i); revertArmed(i); any=true; }            // pending SEEK -> glide back to live; server re-scrubs to a no-op (best-effort)
      else if(p && p.kind==="slip"){ sendCancel(i); any=true; }                                              // a slip exit waiting on its line -> the server drops it, the loop stays (its cancelled message clears the fill)
      else if(decks[i] && decks[i].loop && decks[i].loop.exit){ sendCancel(i); any=true; }                    // a plain exit waiting on its line (no fill, the faded bracket) -> dropped, the loop stays
      else if(txn[i] && txn[i].kind==="stop"){ sendCancel(i); clearTxn(i); clearStopHint(i); any=true; }     // a stop pulse without a fill (no-q / instant) -> still abortable
      // launch / swap fills can't be un-fired: ESC leaves them
    }
    if(any){ e.preventDefault(); requestFrame(); }
  }
});
// TAB NEVER MOVES FOCUS (it reached hidden panels and scrolled the clipped #shell). A CLICKED CONTROL NEVER TAKES KEYS (Space/Enter/arrows).
// preventDefault only, so a bound chord still fires. Exception: the two scrim dialogs, where Enter takes the safe answer.
const CLICKED_CONTROL = "button, [role=button], a[href], summary, select, input";
const VALUE_KEYS = new Set(["ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End","PageUp","PageDown"]);
const controlTakesKey = e=>{
  const t=e.target;
  if(!t || !t.closest || editableTarget(t) || !t.closest(CLICKED_CONTROL) || t.closest(".modal-scrim")) return false;
  if(e.key===" " || e.key==="Enter") return true;
  return !!t.closest("select, input[type=range], input[type=radio]") && (VALUE_KEYS.has(e.key) || (e.key.length===1 && !e.metaKey && !e.ctrlKey && !e.altKey));
};
window.addEventListener("keydown", e=>{ if(e.key==="Tab" || controlTakesKey(e)) e.preventDefault(); }, true);
window.addEventListener("keyup", e=>{ if(e.key===" " && controlTakesKey(e)) e.preventDefault(); }, true);   // a button fires its Space click on keyup
// ...and the two clipping boxes never keep a scroll offset.
for(const id of ["shell","main"]){ const el=document.getElementById(id); if(el) el.addEventListener("scroll", ()=>{ if(el.scrollLeft||el.scrollTop){ el.scrollLeft=0; el.scrollTop=0; } }); }
// Shift held -> a delete "x" on every filled pad. Only the ADD is gated on typing; keyup/blur removes stay ungated (no stuck overlay).
window.addEventListener("keydown", e=>{ if(e.key==="Shift" && !editableTarget(e.target)) document.body.classList.add("shift-cue"); });
window.addEventListener("keyup",   e=>{ if(e.key==="Shift") document.body.classList.remove("shift-cue"); });
window.addEventListener("blur",    ()=> document.body.classList.remove("shift-cue"));

document.getElementById("status-build").textContent=`v${UI_VERSION}`;
// Refresh = rescan Live's tracks, then reload the page
document.getElementById("reloadBtn").onclick=async ()=>{ try{ await fetch("/api/rescan",{cache:"no-store"}); }catch{} location.reload(); };

// ---------------- header icon row: render the inline SVGs, wire hover hints + each button ----------------
// Lucide paths (verbatim). The Settings cog is FILLED (evenodd). Everything else is a stroke icon.
const HICONS = {
  panelLeft:'<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>',          // Controls (left rail)
  panelBottom:'<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 15h18"/>',        // Library (bottom drawer)
  waveStyle:'<path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/>',   // Style: cycle the waveform look (Lucide "audio-lines" - equalizer bars read as a waveform)
  settings:'<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/>',
  refresh:'<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M3 21v-5h5"/>',
  fullscreen:'<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><rect width="10" height="8" x="7" y="8" rx="1"/>',   // Fullscreen, Windows-only header button
  circle:'<circle cx="12" cy="12" r="9"/>',
  wavesOnly:'<path d="M21 9V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10c0 1.1.9 2 2 2h4"/><rect width="10" height="7" x="12" y="13" rx="2"/>',   // Waveforms only (Lucide "picture-in-picture-2")
  lock:'<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',                          // lane lock ON (Lucide "lock")
  lockOpen:'<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',                       // lane lock OFF (Lucide "lock-open")
  cornersRound:'<path d="M20 20h-9a7 7 0 0 1-7-7V4"/>',                                                                        // the lanes-only window has ROUNDED corners: ONE corner (bottom-left, the window's own), rounded
  cornersSquare:'<path d="M20 20H4V4"/>',                                                                                       // ... has SQUARE corners: the same corner, sharp
  pin:'<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',   // Always-on-top (Lucide "pin")
};
function hicon(name, filled){
  if(name==="settings"){    // OUTLINE cog: stroke 1.8 + a centre circle
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${HICONS.settings}<circle cx="12" cy="12" r="3"/></svg>`;
  }
  const fill = filled?'currentColor':'none';
  const sw = name==="panelLeft" ? 1.9 : (name==="panelBottom" ? 1.8 : 2);   // Controls (show sidebar) 1.9, Library 1.8 - a touch lighter than the row's 2
  // refresh is shrunk ~8% about its centre to match the row optically.
  const shrink = name==="refresh" ? 0.92 : 0;
  const inner = shrink
    ? `<g transform="translate(12 12) scale(${shrink}) translate(-12 -12)">${HICONS[name]}</g>` : HICONS[name];
  return `<svg viewBox="0 0 24 24" fill="${fill}" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}
function renderHeaderIcons(){
  document.querySelectorAll(".hicons .ico").forEach(b=>{ b.innerHTML=hicon(b.dataset.icon); });   // hover hints come from the document-level data-hint delegation above (no per-icon wiring needed)
}
renderHeaderIcons();


// Style: the Settings dropdown picks; the header button CYCLES the same list. Synced via WaveColors.onStyleChange.
(function(){
  const b=document.getElementById("styleBtn"); if(!b||!window.WaveColors) return;
  const sel=document.getElementById("stylePicker");
  function populate(){
    if(!sel) return;
    sel.textContent="";
    const cur=WaveColors.currentPresetId(), all=WaveColors.presets();
    for(const [label,builtin] of [["Built-in",true],["Yours",false]]){
      const items=all.filter(p=>p.builtin===builtin);
      if(!items.length) continue;
      const og=document.createElement("optgroup"); og.label=label;
      for(const p of items){ const o=document.createElement("option"); o.value=p.id; o.textContent=p.name; if(p.id===cur) o.selected=true; og.appendChild(o); }
      sel.appendChild(og);
    }
  }
  if(sel){ populate(); sel.onchange=()=>{ WaveColors.applyPreset(sel.value); }; }
  WaveColors.onStyleChange=()=>{ populate(); };   // selection OR the preset list changed (save/rename/delete) -> rebuild + reselect
  b.onclick=()=>{ const label=WaveColors.cycleStyle(); setStatus("Waveform style: "+label, "hint"); };
})();

// Settings cog: a right SIDEBAR in #shell (the header never moves); djAnimSlide re-syncs the canvas during the slide. No outside-click dismiss
// (style edits preview against the waves). Closing COLLAPSES the style editor, so it reopens collapsed.
(function(){
  const btn=document.getElementById("settingsBtn"), panel=document.getElementById("settingsPanel");
  if(!btn||!panel) return;
  function collapseStyleEditor(){ if(mount) mount.setAttribute("hidden",""); if(edit) edit.classList.remove("on"); }   // mount/edit are const'd below; only called on later user interaction
  function setSettingsOpen(open){
    if(panel.classList.contains("open")===open) return;
    panel.classList.toggle("open", open); btn.classList.toggle("on", open);
    if(window.djAnimSlide) djAnimSlide(400);                    // the stage width animates: re-sync the canvas every frame
    if(open){ if(!getOpenSec()) setOpenSec("global"); diagRefresh(); setupSettingsSections(); }   // never land on an all-closed menu - Global is the default section
    else collapseStyleEditor();
  }
  window.djSettingsOpen=setSettingsOpen;                        // openSettingsAt (trial pill / build dot / trial modal) opens through this
  btn.onclick=()=> setSettingsOpen(!panel.classList.contains("open"));
  requestAnimationFrame(()=> panel.classList.add("anim"));      // enable the slide AFTER first layout so the initial state never animates
  setupSettingsSections();   // wire the accordion menu heads at boot (all collapsed except the remembered open section)
  // Diagnostics: a one-line status in Settings, refreshed on open; Copy report pulls the verbose report.
  const diagStatusEl=document.getElementById("diagStatus");
  // The verbose report + log are pulled on demand (anonymized server-side); no raw log in the panel.
  async function diagRefresh(){
    if(!diagStatusEl) return;
    try{
      const r=await (await fetch("/api/diagnostics",{cache:"no-store"})).json();
      const b=r.bridge||{}, a=r.analysis||{}, sess=r.session||{}, parts=[];
      parts.push(b.connected ? (b.stale ? "Live stale - "+(b.reason||"no fresh data") : "Live connected") : "Live not connected");
      if(sess.connectMs!=null) parts.push(sess.connectMs+"ms connect");
      if(a&&a.runs) parts.push(a.runs+" analyses ~"+a.avgMs+"ms");
      diagStatusEl.textContent=parts.join("  ·  ");   // compact one-line glance (bridge port lives in the full Copy report)
      diagStatusEl.style.color=b.stale?"#e6a23c":"";
    }catch(e){ diagStatusEl.textContent="Diagnostics unavailable"; }
  }
  { const cb=document.getElementById("diagCopyBtn"); if(cb) cb.onclick=async()=>{ const old=cb.textContent; cb.textContent="Copying...";
      try{ const txt=await (await fetch("/api/diagnostics?text=1&census=1",{cache:"no-store"})).text();
        let ok=false; try{ await navigator.clipboard.writeText(txt); ok=true; }catch{}
        if(!ok){ const ta=document.createElement("textarea"); ta.value=txt; ta.style.position="fixed"; ta.style.opacity="0"; document.body.appendChild(ta); ta.select(); try{ ok=document.execCommand("copy"); }catch{} ta.remove(); }
        cb.textContent=ok?"Copied":"Copy failed";
      }catch(e){ cb.textContent="Copy failed"; }
      setTimeout(()=>{ cb.textContent=old; }, 1600);
    }; }
  { const lg=document.getElementById("diagLogBtn"); if(lg) lg.onclick=async()=>{ const old=lg.textContent; lg.textContent="...";
      try{ const txt=await (await fetch("/api/diagnostics/log",{cache:"no-store"})).text();
        const url=URL.createObjectURL(new Blob([txt],{type:"text/plain"})); const a=document.createElement("a"); a.href=url; a.download="djwaveforms-diagnostics.log"; document.body.appendChild(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(url),2000); lg.textContent="Saved";
      }catch(e){ lg.textContent="Failed"; }
      setTimeout(()=>{ lg.textContent=old; }, 1500);
    }; }
  { const clr=document.getElementById("diagClearCacheBtn"); if(clr){ let armed=false,t=null; const reset=()=>{ armed=false; clr.textContent="Clear cache"; clr.classList.remove("danger-armed"); if(t){clearTimeout(t);t=null;} };
      clr.onclick=async()=>{
        if(!armed){ armed=true; clr.textContent="Click to confirm"; clr.classList.add("danger-armed"); t=setTimeout(reset,3000); return; }
        reset(); clr.textContent="Clearing...";
        try{ const r=await (await fetch("/api/analysis-cache/clear",{method:"POST"})).json(); clr.textContent=(r&&r.ok)?("Cleared "+r.removed):"Failed"; }
        catch(e){ clr.textContent="Failed"; }
        setTimeout(()=>{ clr.textContent="Clear cache"; }, 1900);
      }; } }
  // "Do not load to a playing deck": persists, default OFF.
  const noLoad=document.getElementById("optNoLoadPlaying");
  if(noLoad){
    try{ noLoad.checked = uiPrefs.get("optNoLoadPlaying")==="1"; }catch{}
    noLoad.addEventListener("change", ()=>{ try{ uiPrefs.set("optNoLoadPlaying", noLoad.checked?"1":"0"); }catch{} });
  }
  const stReset=document.getElementById("optStemsReset");   // a server pref: the server applies it on the load
  if(stReset){
    fetch("/api/prefs", { cache:"no-store" }).then(r=>r.json()).then(p=>{ stReset.checked = p.stemsResetOnLoad!==false; }).catch(()=>{ stReset.checked=true; });
    stReset.addEventListener("change", ()=>{ fetch("/api/prefs", { method:"POST", headers:{ "content-type":"application/json" }, body: JSON.stringify({ stemsResetOnLoad: stReset.checked }) }).catch(()=>{}); });
  }
  const brToggle=document.getElementById("optBeatRepeat");   // "Show Beat Repeat and Looper" - DEFAULT ON; drawing only, the server listens either way
  if(brToggle){ brToggle.checked = brShow; brToggle.addEventListener("change", ()=>{ brShow = brToggle.checked; try{ uiPrefs.set("optBeatRepeat", brShow?"1":"0"); }catch{} requestFrame(); }); }
  // "Repeat short loops", default ON: blit/overlay geometry only (loopTiles() read per frame), so a repaint suffices.
  const tileToggle=document.getElementById("optTileLoops");
  if(tileToggle){
    tileToggle.checked = tileLoops;
    tileToggle.addEventListener("change", ()=>{
      tileLoops = tileToggle.checked;
      try{ uiPrefs.set("optTileLoops", tileLoops?"1":"0"); }catch{}
      requestFrame();
    });
  }
  // "Show status bar", default ON; applied before the first resize() so there's no flash.
  const sbToggle=document.getElementById("optShowStatusbar"), sbEl=document.getElementById("statusbar");
  if(sbToggle){
    let show=true; try{ show = uiPrefs.get("optShowStatusbar")!=="0"; }catch{}
    sbToggle.checked = show;
    if(sbEl) sbEl.classList.toggle("hidden", !show);
    sbToggle.addEventListener("change", ()=>{
      try{ uiPrefs.set("optShowStatusbar", sbToggle.checked?"1":"0"); }catch{}
      if(sbEl) sbEl.classList.toggle("hidden", !sbToggle.checked);
    });
  }
  // "Lock waveform lanes", default OFF: this switch, the strip's lock icon and the lane hint (setLanesLocked).
  const lockToggle=document.getElementById("optLockLanes");
  if(lockToggle){ lockToggle.checked = lanesLocked; lockToggle.addEventListener("change", ()=> setLanesLocked(lockToggle.checked)); }
  // "Show hints in status bar", default ON: gates hover hints only.
  const hintsToggle=document.getElementById("optShowHints");
  if(hintsToggle){
    hintsToggle.checked = hintsEnabled;
    hintsToggle.addEventListener("change", ()=>{
      hintsEnabled = hintsToggle.checked;
      try{ uiPrefs.set("optShowHints", hintsEnabled?"1":"0"); }catch{}
      if(!hintsEnabled) clearHoverHint();                       // drop any hint currently showing
    });
  }
  // "Render quality": Auto (the governor adapts), Full, or Reduced (cheapest level).
  const rq=document.getElementById("optRenderQuality");
  if(rq){
    rq.value=qMode;
    rq.addEventListener("change", ()=>{
      qMode=["auto","full","balanced","eco"].includes(rq.value)? rq.value : "auto";
      try{ uiPrefs.set("optRenderQuality", qMode); }catch{}
      if(qMode==="auto"){ perf.goodMs=0; perf.itvN=0; perf.itvI=0; }   // fresh measurement window when handed back to Auto
      applyQuality(); sendPerf(true);
    });
    updateQualityDesc();
  }
  // "Show performance overlay" - the on-canvas fps/timing HUD (see the performance HUD block near the governor).
  const hudToggle=document.getElementById("optPerfHud");
  if(hudToggle){
    hudToggle.checked = hudOn;
    hudToggle.addEventListener("change", ()=>setHud(hudToggle.checked));
  }
  const cueLoadToggle=document.getElementById("optLoadFromCue");
  if(cueLoadToggle){
    cueLoadToggle.checked = loadFromCue;
    cueLoadToggle.addEventListener("change", ()=>{
      loadFromCue = cueLoadToggle.checked;
      try{ uiPrefs.set("optLoadFromCue", loadFromCue?"1":"0"); }catch{}
    });
  }
  // SERVER prefs (Complex Pro, Analyze new tracks, Auto gain, Immediate CUE) round-trip /api/prefs; ONE fetch fills them.
  const warpProToggle=document.getElementById("optWarpPro");
  const autoAnalyzeToggle=document.getElementById("optAutoAnalyze");
  const autoGainToggle=document.getElementById("optAutoGain");
  const cueImmToggle=document.getElementById("optCueImmediate");
  // the analysis cache budget (Settings > General > Analysis cache size): a GB ladder, server pref analysisCacheGB
  const cacheGBSel=document.getElementById("optCacheGB");
  if(cacheGBSel){
    fetch("/api/prefs", { cache:"no-store" }).then(r=>r.json()).then(p=>{
      const v=Number(p.analysisCacheGB)>0 ? Number(p.analysisCacheGB) : 2;
      if(![...cacheGBSel.options].some(o=>Number(o.value)===v)){ const o=document.createElement("option"); o.value=String(v); o.textContent=v+" GB"; cacheGBSel.appendChild(o); }   // a hand-set value off the ladder still shows as itself
      cacheGBSel.value=String(v);
    }).catch(()=>{ cacheGBSel.value="2"; });
    cacheGBSel.addEventListener("change", ()=>{
      fetch("/api/prefs", { method:"POST", headers:{ "content-type":"application/json" }, body: JSON.stringify({ analysisCacheGB: Number(cacheGBSel.value) }) }).catch(()=>{});
    });
  }
  // Data folder (docs/library.md 7): a switch RESTARTS the server (refused while a deck plays); a folder with data asks Use / Replace inline;
  // after OK the page polls and reloads. Custom header = no cross-origin restart.
  const dfPath=document.getElementById("dataFolderPath"), dfChoose=document.getElementById("dataFolderChoose"), dfDefault=document.getElementById("dataFolderDefault"), dfAsk=document.getElementById("dataFolderAsk");
  if(dfPath&&dfChoose){
    let pendingDir=null;
    const showAsk=(on)=>{ dfAsk.hidden=!on; dfAsk.style.display=on?"flex":"none"; };
    const render=(i)=>{
      dfDefault.hidden=!i.custom;
      let t=i.custom ? i.dir : "Default - "+i.dir;
      const nm=(s)=>s.name.replace(/\.json$/,"");
      const ro=(i.stores||[]).filter(s=>s.readOnly&&s.why!=="unreadable").map(nm);
      const unread=(i.stores||[]).filter(s=>s.why==="unreadable").map(nm);   // there but unreadable: a cloud placeholder, kept rather than overwritten
      let bad=false;
      if(i.unreachable){ t="Not reachable: "+i.pointer+" - working from this computer's copy; your changes go to the folder when it is back"; bad=true; }
      else if(unread.length){ t+=" - "+unread.join(", ")+" did not read from the folder (still in the cloud?): working from this computer's copy and leaving the folder's file alone"; bad=true; }
      else if(ro.length){ t+=" - written by a newer version of DJ Waveforms ("+ro.join(", ")+"): changes to it are not saved until you update this computer"; bad=true; }
      else if(i.otherOwner&&i.otherOwner.machine){ t+=" - open on "+i.otherOwner.machine+" as well: edits merge track by track, but work on one computer at a time"; bad=true; if(!window.__ownerToasted){ window.__ownerToasted=true; setStatus("This data folder is open on "+i.otherOwner.machine+" as well - work on one computer at a time","warn"); } }
      else if(i.conflicted&&i.conflicted.length) t+=" - "+i.conflicted.length+" conflicted cop"+(i.conflicted.length===1?"y":"ies")+" in the folder (two computers wrote at once; the file itself is used)";
      dfPath.textContent=t; dfPath.style.color=bad?"#e0616d":"";
      dfPath.title=i.dir;
    };
    const refresh=()=>fetch("/api/data-folder",{cache:"no-store"}).then(r=>r.json()).then(render).catch(()=>{});
    refresh();
    window.djDataFolderPush=render;   // the server's poll pushes {t:"datafolder"} when the folder goes away or comes back
    const waitAndReload=()=>{
      dfPath.textContent="Restarting..."; showAsk(false);
      const t0=Date.now();
      const poll=()=>fetch("/api/data-folder",{cache:"no-store"}).then(r=>{ if(r.ok) location.reload(); else throw 0; }).catch(()=>{ if(Date.now()-t0<30000) setTimeout(poll,600); else dfPath.textContent="The server did not come back - relaunch the app"; });
      setTimeout(poll,1500);   // the old server answers for a moment: don't reload into it
    };
    const post=(dir,mode)=>fetch("/api/data-folder",{ method:"POST", headers:{ "content-type":"application/json", "x-djwf-app":"1" }, body: JSON.stringify({ dir, mode }) }).then(r=>r.json()).then(o=>{
      if(o.ok){ waitAndReload(); return; }
      if(o.existing){ pendingDir=dir; document.getElementById("dataFolderAskTxt").textContent=(dir?"That folder":"This computer's app folder")+" already holds app data."; showAsk(true); return; }
      showAsk(false); setStatus(o.error||"Could not change the data folder","error");
    }).catch(()=>{});
    dfChoose.addEventListener("click", async()=>{
      let dir=null;
      if(window.djDesktop&&window.djDesktop.pickFolder){ const r=await window.djDesktop.pickFolder({ single:true, title:"Choose the data folder" }).catch(()=>[]); dir=(r&&r[0])||null; }   // the picker answers with an array of paths
      else { dir=window.prompt("Data folder (an existing folder):",""); }
      if(dir&&String(dir).trim()) post(String(dir).trim(),null);
    });
    dfDefault.addEventListener("click", ()=>post(null,null));
    document.getElementById("dataFolderAdopt").addEventListener("click", ()=>post(pendingDir,"adopt"));
    document.getElementById("dataFolderReplace").addEventListener("click", ()=>post(pendingDir,"replace"));
    document.getElementById("dataFolderCancel").addEventListener("click", ()=>{ pendingDir=null; showAsk(false); });
    // BACK UP / RESTORE (docs/history/library.md 9): a folder picked for each; a restore names the backup it found and asks first
    const bkMsg=document.getElementById("dataBackupMsg"), rsAsk=document.getElementById("dataRestoreAsk");
    if(bkMsg&&rsAsk){
      let rsFile=null;
      const showRs=(on)=>{ rsAsk.hidden=!on; rsAsk.style.display=on?"flex":"none"; };
      // the native picker (folder for a backup, the zip for a restore); a browser tab types the path
      const pick=async(title,file)=>{ if(window.djDesktop&&window.djDesktop.pickFolder){ const r=await window.djDesktop.pickFolder(file?{ file:true, title, filters:[{ name:"DJ Waveforms backup", extensions:["zip"] }] }:{ single:true, title }).catch(()=>[]); return (r&&r[0])||null; } const d=window.prompt(title+(file?" (the backup file, or the folder holding it):":" (an existing folder):"),""); return (d&&String(d).trim())||null; };
      const appPost=(u,b)=>fetch(u,{ method:"POST", headers:{ "content-type":"application/json", "x-djwf-app":"1" }, body: JSON.stringify(b) }).then(r=>r.json());
      document.getElementById("dataBackup").addEventListener("click", async()=>{
        const dir=await pick("Choose where to save the backup"); if(!dir) return;
        const o=await appPost("/api/data-backup",{ dir }).catch(()=>({ error:"Could not write the backup" }));
        if(o.ok) bkMsg.textContent="Saved "+o.file; else setStatus(o.error||"Could not write the backup","error");
      });
      document.getElementById("dataRestore").addEventListener("click", async()=>{
        const file=await pick("Choose the backup to restore",true); if(!file) return;
        const o=await appPost("/api/data-restore",{ file, dry:true }).catch(()=>({ error:"Could not read the backup" }));
        if(!o.ok){ setStatus(o.error||"Could not read the backup","error"); return; }
        rsFile=o.file; document.getElementById("dataRestoreAskTxt").textContent="Restore "+o.file.split(/[\\/]/).pop()+"? Your current data is kept as .replaced.json and the app restarts."; showRs(true);
      });
      document.getElementById("dataRestoreYes").addEventListener("click", async()=>{
        const o=await appPost("/api/data-restore",{ file: rsFile }).catch(()=>({ error:"Could not restore the backup" }));
        showRs(false); if(o.ok) waitAndReload(); else setStatus(o.error||"Could not restore the backup","error");
      });
      document.getElementById("dataRestoreCancel").addEventListener("click", ()=>{ rsFile=null; showRs(false); });
    }
  }
  if(warpProToggle||autoAnalyzeToggle||autoGainToggle||cueImmToggle){
    fetch("/api/prefs", { cache:"no-store" }).then(r=>r.json()).then(p=>{
      if(warpProToggle) warpProToggle.checked = p.warpPro!==false;
      if(autoAnalyzeToggle) autoAnalyzeToggle.checked = p.autoAnalyze!==false;
      if(autoGainToggle) autoGainToggle.checked = p.autoGain!==false;
      if(cueImmToggle) cueImmToggle.checked = p.cueImmediate!==false;
    }).catch(()=>{ if(warpProToggle) warpProToggle.checked = true; if(autoAnalyzeToggle) autoAnalyzeToggle.checked = true; if(autoGainToggle) autoGainToggle.checked = true; if(cueImmToggle) cueImmToggle.checked = true; });
    if(cueImmToggle) cueImmToggle.addEventListener("change", ()=>{
      fetch("/api/prefs", { method:"POST", headers:{ "content-type":"application/json" }, body: JSON.stringify({ cueImmediate: cueImmToggle.checked }) }).catch(()=>{});
    });
    if(warpProToggle) warpProToggle.addEventListener("change", ()=>{
      fetch("/api/prefs", { method:"POST", headers:{ "content-type":"application/json" }, body: JSON.stringify({ warpPro: warpProToggle.checked }) }).catch(()=>{});
    });
    if(autoAnalyzeToggle) autoAnalyzeToggle.addEventListener("change", ()=>{
      fetch("/api/prefs", { method:"POST", headers:{ "content-type":"application/json" }, body: JSON.stringify({ autoAnalyze: autoAnalyzeToggle.checked }) }).catch(()=>{});
    });
    if(autoGainToggle) autoGainToggle.addEventListener("change", ()=>{
      fetch("/api/prefs", { method:"POST", headers:{ "content-type":"application/json" }, body: JSON.stringify({ autoGain: autoGainToggle.checked }) }).catch(()=>{});
    });
  }
  // No outside-click close: the panel is a sidebar (style tweaks audition against the waves).
  const edit=document.getElementById("editStyleBtn"), mount=document.getElementById("styleEditorMount");
  if(edit&&mount&&window.WaveColors){
    let built=false;
    edit.onclick=()=>{ if(!built){ WaveColors.mountEditor(mount); built=true; } const show=mount.hasAttribute("hidden"); if(show) mount.removeAttribute("hidden"); else mount.setAttribute("hidden",""); edit.classList.toggle("on", show); };
  }
  // "Reset all settings": confirm, then PREFERENCES only (UI settings + window files); cues and library are never touched. Reload last.
  const resetBtn=document.getElementById("resetAllBtn"), modal=document.getElementById("resetModal");
  if(resetBtn&&modal){
    const cancel=document.getElementById("resetCancel"), confirm=document.getElementById("resetConfirm");
    const closeModal=()=>{ modal.setAttribute("hidden",""); };
    const focusIn=window.djModalKeys(modal, closeModal, cancel);                      // Escape closes; focus starts on Cancel
    const openModal=()=>{ modal.removeAttribute("hidden"); focusIn(); };              // focus INTO the modal (safe Cancel) so Enter/Space can't hit a control behind the scrim
    resetBtn.onclick=openModal;
    cancel.onclick=closeModal;
    modal.addEventListener("mousedown", e=>{ if(e.target===modal) closeModal(); });   // click the dim backdrop to dismiss
    confirm.onclick=async ()=>{
      confirm.disabled=true; cancel.disabled=true; confirm.textContent="Resetting...";
      try{ await fetch("/api/reset-settings",{method:"POST"}); }catch{}   // the server empties ui.json / ui-local.json too (the client keeps nothing itself)
      if(window.djDesktop && djDesktop.resetWindow){ try{ djDesktop.resetWindow(); }catch{} }
      setTimeout(()=>{ try{ location.reload(); }catch{} }, 120);   // also the fallback if the Electron window-recreate is slow
    };
  }
})();

// ---------------- License + trial + update UI ----------------
// Renders the License section + TRIAL pill from licenseState (boot + every {t:license}). Never the full key.
function applyLicense(state){
  if(state && typeof state==="object") licenseState = state;
  const st = licenseState.status || "trial";
  const pill=document.getElementById("trialPill");
  if(pill){ pill.hidden = (st!=="trial");                                                   // pill shows in trial only (grace behaves as licensed)
    pill.setAttribute("data-hint", "Trial - the full app; playback pauses briefly after 15 minutes of continuous play. Click to enter a license key.");
  }
  const title=document.getElementById("licTitle"), desc=document.getElementById("licDesc"),
        trialBox=document.getElementById("licTrial"), manageBox=document.getElementById("licManage"),
        keyInput=document.getElementById("licKeyInput");
  if(!title||!desc) return;
  if(st==="licensed"){
    title.textContent="Licensed";
    desc.textContent = (licenseState.email ? ("Licensed to "+licenseState.email) : "Licensed on this computer") + (licenseState.maskedKey ? ("  -  key "+licenseState.maskedKey) : "");
  } else if(st==="grace"){
    title.textContent="Licensed";
    const d=licenseState.graceDaysLeft;
    desc.textContent = "Reactivation needed - the app keeps working and retries when it is online" + (d!=null ? (" ("+d+" day"+(d===1?"":"s")+" left)") : "") + ". Activate tries the key on this computer now.";
  } else if(licenseState.maskedKey){
    title.textContent="Trial";
    desc.textContent="The license on this computer (key "+licenseState.maskedKey+") is not active here. Activate tries it again, or enter another key. The full app keeps working; playback pauses briefly after 15 minutes of continuous play.";
  } else {
    title.textContent="Trial";
    desc.textContent="The full app. Playback pauses briefly after 15 minutes of continuous play.";
  }
  if(trialBox) trialBox.hidden = (st==="licensed");
  if(manageBox) manageBox.hidden = (st==="trial");
  // The kept key: an empty field means it, so Activate is the way back (the full key never reaches the page).
  if(keyInput) keyInput.placeholder = (st!=="licensed" && licenseState.maskedKey) ? ("Key on this computer "+licenseState.maskedKey+" - press Activate") : "Paste your license key";
}
// Settings > Updates + the status-bar link. The "Check for updates" toggle gates the status-bar link; with it off, "Check now" still reports here.
function applyUpdate(update){
  updateState = (update && update.version) ? { version:update.version, url:update.url } : null;
  const desc=document.getElementById("updDesc"), btn=document.getElementById("updDownloadBtn"),
        build=document.getElementById("status-build"), link=document.getElementById("updateLink"),
        toggle=document.getElementById("optCheckUpdates"), checkBtn=document.getElementById("updCheckBtn");
  const checkOn = toggle ? toggle.checked : true;
  const showBar = checkOn && !!updateState;                                 // status-bar link + build dot: toggle-gated only
  const show = !!updateState && (checkOn || updManualCheck==="done");       // the Settings row also honours a manual check's find
  if(desc){
    if(show) desc.textContent="Version "+updateState.version+" is available.";
    else if(updManualCheck==="failed") desc.textContent="Could not check for updates. Check your connection and try again.";
    else if(!checkOn && updManualCheck!=="done") desc.textContent="Automatic update checks are off.";
    else desc.textContent="Up to date.";
  }
  if(checkBtn) checkBtn.hidden = checkOn;                                   // manual check is offered only while automatic checks are off
  if(btn){ btn.hidden=!show; if(show) btn.href=updateState.url||BUY_URL; }
  if(link){ link.hidden=!showBar; if(showBar){ link.href=updateState.url||BUY_URL; link.dataset.hint="Version "+updateState.version+" is available - click to download"; } }
  if(build){ build.classList.toggle("upd", showBar); build.dataset.hint = showBar ? ("Update - version "+updateState.version+" is available. Click to open Settings.") : "Build - the app version; lights up when an update is ready"; }
}
// Settings sections = an ACCORDION: one open section (persisted), all-closed is valid. Idempotent; late-injected sections (mixer.js via window.djSetupSections) obey it.
var openSecMem;   // in-memory fallback (var: hoisted, callers above run at boot)
function getOpenSec(){ try{ const v=uiPrefs.get("setSecOpenV1"); return v==null ? (openSecMem!=null?openSecMem:"global") : v; }catch{ return openSecMem!=null?openSecMem:"global"; } }   // first run (nothing remembered) lands on Global
function setOpenSec(key){ openSecMem=key||""; try{ uiPrefs.set("setSecOpenV1", openSecMem); }catch{} applySecState(); }
function applySecState(){
  const panel=document.getElementById("settingsPanel"); if(!panel) return;
  const open=getOpenSec();
  panel.querySelectorAll(".set-sec").forEach(sec=>{ sec.toggleAttribute("data-collapsed", (sec.dataset.sec||"")!==open); });
}
function setupSettingsSections(){
  const panel=document.getElementById("settingsPanel"); if(!panel) return;
  panel.querySelectorAll(".set-sec").forEach(sec=>{
    const head=sec.querySelector(":scope > .set-head"); if(!head || head.dataset.collWired) return;
    head.dataset.collWired="1";
    head.setAttribute("role","button");   // not focusable: a focused head toggled again on Enter
    head.addEventListener("click", ()=>{ const key=sec.dataset.sec||""; setOpenSec(getOpenSec()===key ? "" : key); });
  });
  applySecState();
}
window.djSetupSections = setupSettingsSections;
// Open Settings at a section (TRIAL pill, trial overlay, build dot).
function openSettingsAt(id){
  if(window.djSettingsOpen) djSettingsOpen(true);   // the sidebar slide (defined above; runs before anything calls this)
  if(id){ const el=document.getElementById(id); if(el){ const sec=el.closest(".set-sec"); if(sec) setOpenSec(sec.dataset.sec);   // accordion-open the containing section
    setTimeout(()=>{ try{ el.scrollIntoView({block:"center",behavior:"smooth"}); }catch{}
      // brief gold pulse so the jump is VISIBLE when already open. WAAPI (the rail's recalcs reset CSS keyframes).
      const box=el.closest(".set-sec")||el;
      try{ box.animate([{backgroundColor:"rgba(242,205,123,.14)"},{backgroundColor:"rgba(242,205,123,0)"}],{duration:900,easing:"ease-out"}); }catch{}
    }, 340); } }   // wait for the slide-in before scrolling the target into view
}
// Trial gate events: a toast at 14:00, the pause overlay at 15:00 (no auto-resume).
function onTrialEvent(m){
  if(m.event==="warning"){ setStatus("Trial: playback pauses in "+(m.inSec||60)+" seconds","hint"); }
  else if(m.event==="interrupt"){ const modal=document.getElementById("trialModal"); if(modal){ modal.removeAttribute("hidden"); if(modal._focusIn) modal._focusIn(); } }
}
(function(){
  // Activate: POST the key; on success the {t:license} push + the returned state both flip the UI. Errors show inline.
  const input=document.getElementById("licKeyInput"), actBtn=document.getElementById("licActivateBtn"), err=document.getElementById("licErr");
  async function doActivate(){
    if(!input||!actBtn||actBtn.disabled) return;   // Enter while a press is in flight would use a second slot
    const key=(input.value||"").trim();
    if(err){ err.hidden=true; err.textContent=""; }
    if(!key && !licenseState.maskedKey){ if(err){ err.hidden=false; err.textContent="Paste your license key first."; } return; }
    actBtn.disabled=true; const old=actBtn.textContent; actBtn.textContent="Activating...";
    try{
      const r=await (await fetch("/api/license/activate",{method:"POST",headers:{"content-type":"application/json","x-djwf-app":"1"},body:JSON.stringify({key})})).json();
      if(r.ok){ input.value=""; applyLicense(r.state); setStatus("License activated. Thank you.","hint"); }
      else if(err){ err.hidden=false; err.textContent=r.error||"Could not activate this key."; }
    }catch(e){ if(err){ err.hidden=false; err.textContent="Could not reach the license server. Check your connection and try again."; } }
    finally{ actBtn.disabled=false; actBtn.textContent=old; }
  }
  if(actBtn) actBtn.onclick=doActivate;
  if(input) input.addEventListener("keydown", e=>{ if(e.key==="Enter"){ e.preventDefault(); doActivate(); } });
  // Right-click "Paste" on the key field (Electron draws no native input menu); styled like .cueMenu; this field only.
  if(input){
    let pasteMenu=null;
    const closePasteMenu=()=>{ if(pasteMenu){ if(pasteMenu.detach) pasteMenu.detach(); pasteMenu.el.remove(); pasteMenu=null; } };
    async function readClip(){
      try{ if(window.djDesktop && window.djDesktop.readClipboard) return (await window.djDesktop.readClipboard())||""; }catch(e){}
      try{ if(navigator.clipboard && navigator.clipboard.readText) return (await navigator.clipboard.readText())||""; }catch(e){}
      return "";
    }
    async function doPaste(){
      const text=await readClip(); closePasteMenu(); input.focus();
      if(!text) return;                                                  // clipboard empty/unreadable -> Ctrl+V still works
      const s=(input.selectionStart==null)?input.value.length:input.selectionStart;
      const en=(input.selectionEnd==null)?input.value.length:input.selectionEnd;
      if(input.setRangeText) input.setRangeText(text, s, en, "end");     // replace selection (or insert at caret), caret after
      else input.value=input.value.slice(0,s)+text+input.value.slice(en);
      input.dispatchEvent(new Event("input",{bubbles:true}));
    }
    input.addEventListener("contextmenu", e=>{
      e.preventDefault(); closePasteMenu();
      const el=document.createElement("div"); el.className="cueMenu pasteMenu";
      const it=document.createElement("div"); it.className="cueMenuItem"; it.textContent="Paste";
      it.onclick=doPaste; el.appendChild(it); document.body.appendChild(el);
      const mw=el.offsetWidth, mh=el.offsetHeight;                       // clamp on-screen, flip up near the bottom edge (same as the cue menu)
      el.style.left=Math.max(6, Math.min(e.clientX, window.innerWidth-mw-6))+"px";
      el.style.top=((e.clientY+mh+6>window.innerHeight) ? Math.max(6, e.clientY-mh-6) : e.clientY+6)+"px";
      const detach=window.djPopoverDismiss(el, closePasteMenu, { scrollEl: document.getElementById("settingsPanel") });
      pasteMenu={ el, detach };
    });
  }
  const buy=document.getElementById("licBuyLink"); if(buy) buy.href=BUY_URL;
  // Deactivate: two-tap confirm, then back to trial.
  const deBtn=document.getElementById("licDeactivateBtn");
  if(deBtn){ let armed=false,t=null; const reset=()=>{ armed=false; deBtn.textContent="Deactivate"; deBtn.classList.remove("danger-armed"); if(t){clearTimeout(t);t=null;} };
    deBtn.onclick=async()=>{
      if(!armed){ armed=true; deBtn.textContent="Click to confirm"; deBtn.classList.add("danger-armed"); t=setTimeout(reset,3000); return; }
      reset(); deBtn.disabled=true; deBtn.textContent="Deactivating...";
      try{ const r=await (await fetch("/api/license/deactivate",{method:"POST",headers:{"x-djwf-app":"1"}})).json(); if(r&&r.state) applyLicense(r.state); if(r&&r.ok===false){ setStatus(r.error||"Could not deactivate - please try again.","error"); return; } setStatus(r&&r.freed===false ? "Deactivated here, but the license server could not be reached, so its slot is still taken. Contact support if you run out of computers." : "This computer has been deactivated - it no longer uses the license.", r&&r.freed===false ? "warn" : "hint"); }
      catch(e){ setStatus("Could not deactivate - please try again.","error"); }
      finally{ deBtn.disabled=false; deBtn.textContent="Deactivate"; }
    }; }
  // TRIAL pill -> Settings at License. stopPropagation on pointerdown so the panel's outside-closer doesn't fight it.
  const pill=document.getElementById("trialPill");
  if(pill){ pill.addEventListener("pointerdown", e=>e.stopPropagation()); pill.onclick=()=>openSettingsAt("licBlock"); }
  // Build dot -> the release's download page, the SAME destination as the status-bar "Update Available" link.
  const build=document.getElementById("status-build");
  if(build) build.addEventListener("click", ()=>{ if(build.classList.contains("upd") && updateState && updateState.url) window.open(updateState.url, "_blank", "noopener"); });
  // Trial pause overlay (reuses the modal scrim): Continue dismisses, Open Settings jumps to License.
  const modal=document.getElementById("trialModal");
  if(modal){ const cont=document.getElementById("trialContinueBtn"), open=document.getElementById("trialSettingsBtn"); const close=()=>modal.setAttribute("hidden","");
    if(cont) cont.onclick=close;
    if(open) open.onclick=()=>{ close(); openSettingsAt("licBlock"); };
    modal.addEventListener("mousedown", e=>{ if(e.target===modal) close(); });
    // ...and the Reset dialog's keyboard lifecycle; raised by the SERVER, so the focus half hangs off the element.
    modal._focusIn = window.djModalKeys(modal, close, cont);
  }
  // "Check for updates" (client pref, default on): gates the status-bar link + notice; re-renders from the last updateState.
  const updToggle=document.getElementById("optCheckUpdates");
  if(updToggle){
    let on=true; try{ on = uiPrefs.get("optCheckUpdates")!=="0"; }catch{}
    updToggle.checked=on;
    updToggle.addEventListener("change", ()=>{ try{ uiPrefs.set("optCheckUpdates", updToggle.checked?"1":"0"); }catch{} updManualCheck=null; applyUpdate(updateState); });   // flipping the toggle starts fresh - forget the last manual result
  }
  const manualDesc=document.getElementById("manualDesc");
  if(manualDesc && /Mac/i.test(navigator.platform)) manualDesc.textContent=manualDesc.textContent.replace("Ctrl+F","Cmd+F");
  // "Check now" (toggle off): one manual check; the result shows in Status, the status-bar link stays off.
  const updCheckBtn=document.getElementById("updCheckBtn");
  if(updCheckBtn) updCheckBtn.onclick=async()=>{
    updCheckBtn.disabled=true; const old=updCheckBtn.textContent; updCheckBtn.textContent="Checking...";
    try{
      const r=await (await fetch("/api/update/check",{method:"POST"})).json();
      updManualCheck=(r&&r.ok)?"done":"failed";
      applyUpdate((r&&r.ok)?r.update:updateState);
    }catch(e){ updManualCheck="failed"; applyUpdate(updateState); }
    finally{ updCheckBtn.disabled=false; updCheckBtn.textContent=old; }
  };
  // paint the initial (head-injected) state
  applyLicense(licenseState); applyUpdate(updateState);
})();

// Load guard for the Library ("Do not load tracks to a playing deck"): {ok} or {ok:false,msg}. An EMPTY deck is never protected
// (playing[] lags an unload by a tick, and a refused deck reads as not free to the picker).
window.djLoadGuard = function(deckIdx){
  const opt=document.getElementById("optNoLoadPlaying"); const d=decks[deckIdx];
  if(opt && opt.checked && playing[deckIdx] && d && !d.empty) return { ok:false, msg:`“${deckLabel(deckIdx)}” is playing - load blocked (Settings)` };
  return { ok:true };
};
// "Warp + load" landed -> pulse the deck's Grid button. WAAPI, not CSS keyframes: the rail's ~5 Hz style recalcs reset CSS animations.
window.djGridAttract = function(deckIdx){
  const rec=panels[deckIdx]; const b=rec && rec.gridBtn; if(!b) return;
  try{
    b.animate([ { color:"#b9c3d7", borderColor:"#35415a" },
                { color:"#f2cd7b", borderColor:"#8a6d2f", offset:.5 },
                { color:"#b9c3d7", borderColor:"#35415a" } ],
              { duration:900, iterations:3, easing:"ease-in-out" });
  }catch{}
};
// Library "Edit grid" -> open the grid editor once the deck holds the file (waits for the deck message; forgotten after 2 min).
let gridEditWant=null;
window.djGridEdit = function(deckIdx, file){
  gridEditWant={ i:deckIdx, file, at:Date.now() };
  tryGridEditWant();
};
function tryGridEditWant(){
  const w=gridEditWant; if(!w) return;
  if(Date.now()-w.at>120000){ gridEditWant=null; return; }
  const d=decks[w.i];
  if(!d || d.empty || d.file!==w.file) return;   // not bound yet
  gridEditWant=null;
  if(panels[w.i] && panels[w.i].padMode==="grid"){ requestFrame(); return; }   // this deck is already in the editor
  setGridMode(w.i, true);
  if(window.djGridAttract) window.djGridAttract(w.i);
}

// ---------------- header BPM / SNAP / DECKS / SIZE scrub: drag on BOTH axes (right/up = more; axes sum) ----------------
// Values update OPTIMISTICALLY and stream to the server throttled; scrub-locks keep ticks from fighting the value until Live echoes.
let tempoScrubbing=false, snapScrubbing=false;
const BPM_PER_PX = 0.015;            // ~4.5 BPM over a 300px drag
const BPM_FINE   = 0.2;              // Shift = fine scrub (×0.2)
const SNAP_STEP_PX = 24;             // px of travel per quantization step
const QUANT_ORDER=["q_no_q","q_8_bars","q_4_bars","q_2_bars","q_bar","q_half","q_half_triplet",
  "q_quarter","q_quarter_triplet","q_eight","q_eight_triplet","q_sixtenth","q_sixtenth_triplet","q_thirtytwoth"];  // Live's menu order (coarse->fine; drag right/up = finer)
function sendSetTempo(bpm){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"settempo", bpm })); }
function sendSetQuant(q){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setquant", q })); }
function sendSetRecord(on){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"setrecord", on: !!on })); }
// REC light: `.on` = Arrangement Record armed, `.rolling` = armed and playing (pulse). State rides every tick.
let recOn=false;
function setRecUI(on, rolling){
  recOn=!!on;
  const el=document.getElementById("recStat"); if(!el) return;
  el.classList.toggle("on", recOn);
  el.classList.toggle("rolling", recOn && !!rolling);
}
(function(){
  // BPM: continuous scrub; down gives the whole window of travel for slowing (the stat sits top-left).
  const el=document.getElementById("bpmStat");
  let startX=0, startY=0, startTempo=120, lastSent=0, lastT=0;
  const onMove=e=>{
    const sens=BPM_PER_PX*(e.shiftKey?BPM_FINE:1);
    let v=startTempo+((e.clientX-startX)+(startY-e.clientY))*sens;
    v=Math.max(20, Math.min(999, Math.round(v*100)/100));      // 2-decimal, clamp to Live's range
    live.tempo=v;
    document.getElementById("bpm").textContent=v.toFixed(2);   // immediate feedback (don't wait for the 5Hz HUD tick)
    const now=performance.now();
    if(v!==lastSent && now-lastT>=40){ sendSetTempo(v); lastSent=v; lastT=now; }   // throttle the wire; final value sent on release
  };
  const onUp=e=>{
    tempoScrubbing=false; el.classList.remove("scrubbing");
    window.removeEventListener("pointermove",onMove); window.removeEventListener("pointerup",onUp);
    if(live.tempo!==lastSent) sendSetTempo(live.tempo);        // make sure the resting value lands
  };
  el.addEventListener("pointerdown",e=>{
    if(document.body.classList.contains("midi-learn")) return;   // MIDI map mode: this readout is a learn target, a click must not scrub the tempo
    e.preventDefault();
    tempoScrubbing=true; el.classList.add("scrubbing");
    startX=e.clientX; startY=e.clientY; startTempo=live.tempo||120; lastSent=startTempo; lastT=0;
    window.addEventListener("pointermove",onMove); window.addEventListener("pointerup",onUp);
  });
})();
(function(){
  // DECKS: stepped scrub for the shown deck count (default 3, clamped by shownDecks()); same path as the Settings stepper.
  const el=document.getElementById("decksStat"); if(!el) return;
  let startX=0, startY=0, startN=3, lastN=-1;
  const onMove=e=>{
    // capped at the set's audio-track count so the readout tracks the drag 1:1
    const cap = decks.length ? Math.min(MAX_TRACKS, decks.length) : MAX_TRACKS;
    let n=startN+Math.round(((e.clientX-startX)+(startY-e.clientY))/DECKS_STEP_PX);
    n=Math.max(1, Math.min(cap, n));
    if(n===lastN) return; lastN=n;
    setDeckCount(n);
  };
  const onUp=e=>{
    el.classList.remove("scrubbing");
    window.removeEventListener("pointermove",onMove); window.removeEventListener("pointerup",onUp);
  };
  el.addEventListener("pointerdown",e=>{
    if(document.body.classList.contains("midi-learn")) return;
    e.preventDefault();
    el.classList.add("scrubbing");
    startX=e.clientX; startY=e.clientY; startN=shownDecks()||displayCount; lastN=-1;
    window.addEventListener("pointermove",onMove); window.addEventListener("pointerup",onUp);
  });
})();
(function(){
  // SIZE: stepped scrub S / M / L / XL through setDeckPref (the grip's path), anchored at the DISPLAYED size. Reads DECK_SIZES/deckSize only
  // inside handlers (they are consts declared further down: a load-time read is a TDZ error).
  const el=document.getElementById("sizeStat"); if(!el) return;
  const SIZE_STEP_PX=32;
  let startX=0, startY=0, startIdx=0, lastIdx=-1;
  const onMove=e=>{
    let idx=startIdx+Math.round(((e.clientX-startX)+(startY-e.clientY))/SIZE_STEP_PX);
    idx=Math.max(0, Math.min(DECK_SIZES.length-1, idx));
    if(idx===lastIdx) return; lastIdx=idx;
    if(DECK_SIZES[idx]!==deckSizePref || DECK_SIZES[idx]!==deckSize) setDeckPref(DECK_SIZES[idx]);
  };
  const onUp=e=>{
    el.classList.remove("scrubbing");
    window.removeEventListener("pointermove",onMove); window.removeEventListener("pointerup",onUp);
  };
  el.addEventListener("pointerdown",e=>{
    if(document.body.classList.contains("midi-learn")) return;   // in map mode this readout is a learn target (ui.decksize)
    e.preventDefault();
    el.classList.add("scrubbing");
    startX=e.clientX; startY=e.clientY; startIdx=lastIdx=Math.max(0, DECK_SIZES.indexOf(deckSize));
    window.addEventListener("pointermove",onMove); window.addEventListener("pointerup",onUp);
  });
})();
(function(){
  // SNAP: stepped scrub through the quantization menu (right/up = finer).
  const el=document.getElementById("snapStat");
  let startX=0, startY=0, startIdx=4;
  const onMove=e=>{
    let idx=startIdx+Math.round(((e.clientX-startX)+(startY-e.clientY))/SNAP_STEP_PX);
    idx=Math.max(0, Math.min(QUANT_ORDER.length-1, idx));
    const q=QUANT_ORDER[idx];
    if(q!==liveQuant){ liveQuant=q; document.getElementById("snapv").textContent=QUANT_LABEL[q]||"1 Bar"; sendSetQuant(q); }
  };
  const onUp=e=>{
    snapScrubbing=false; el.classList.remove("scrubbing");
    window.removeEventListener("pointermove",onMove); window.removeEventListener("pointerup",onUp);
  };
  el.addEventListener("pointerdown",e=>{
    if(document.body.classList.contains("midi-learn")) return;   // map mode: a click maps quant.knob, never scrubs
    e.preventDefault();
    snapScrubbing=true; el.classList.add("scrubbing");
    startX=e.clientX; startY=e.clientY; startIdx=Math.max(0,QUANT_ORDER.indexOf(liveQuant));
    window.addEventListener("pointermove",onMove); window.addEventListener("pointerup",onUp);
  });
})();
(function(){
  // REC: arm/disarm Arrangement recording (the server also turns Automation Arm on).
  const el=document.getElementById("recStat"); if(!el) return;
  el.addEventListener("click",e=>{
    if(document.body.classList.contains("midi-learn")) return;   // map mode: a click maps transport.record, never toggles recording
    e.preventDefault();
    el.classList.toggle("on", !recOn);                           // optimistic flip; the next tick confirms from Live
    sendSetRecord(!recOn);
  });
})();
// ============================ per-deck control rail (DOM, beside the canvas) ============================
// One panel per shown deck. Static bits refresh on data change; the minimap playhead is a CSS transform per painted frame, counters a few times/s.
const rail = document.getElementById("rail");
const ICONS = {   // verbatim Lucide vector paths (play/pause/square/skip-back/skip-forward)
  play:'<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>',
  pause:'<rect x="14" y="3" width="5" height="18" rx="1"/><rect x="5" y="3" width="5" height="18" rx="1"/>',
  stop:'<rect width="18" height="18" x="3" y="3" rx="2"/>',
  prev:'<path d="M17.971 4.285A2 2 0 0 1 21 6v12a2 2 0 0 1-3.029 1.715l-9.997-5.998a2 2 0 0 1-.003-3.432z"/><path d="M3 20V4"/>',
  next:'<path d="M21 4v16"/><path d="M6.029 4.285A2 2 0 0 0 3 6v12a2 2 0 0 0 3.029 1.715l9.997-5.998a2 2 0 0 0 .003-3.432z"/>',
  cue:'<path d="M12 1a9 9 0 0 0-9 9v7a3 3 0 0 0 3 3h2v-8H5v-2a7 7 0 0 1 14 0v2h-3v8h2a3 3 0 0 0 3-3v-7a9 9 0 0 0-9-9z"/>',   // SOLID headphones = cue/PFL
  unload:'<path d="M6 13.5a1 1 0 0 1-.78-1.62l6-7.4a1 1 0 0 1 1.56 0l6 7.4A1 1 0 0 1 18 13.5z"/><path d="M6 17.5h12"/>',   // EJECT = unload the deck (filled triangle + a stroked bar line, like prev/next)
  check:'<path d="M20 6 9 17l-5-5"/>',   // confirm tick (the unload button's armed state)
};
const ICON_FILLED = { play:1, pause:1, stop:1, prev:1, next:1, cue:1, unload:1 };   // all transport icons solid (the transport CUE is a TEXT button)
const FILL_ONLY = { cue:1 };   // fill-only: a 2px stroke clogs its inner arch at 15px
// Filled icons keep the stroke: prev/next are a triangle + an open bar line, and a line has no area to fill.
function icon(name){ const f=ICON_FILLED[name], st=FILL_ONLY[name]?'none':'currentColor';
  return `<svg viewBox="0 0 24 24" width="15" height="15" fill="${f?'currentColor':'none'}" stroke="${st}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`; }

let panels = [], railCount = -1, railHandle = null;
const RMINI_W = 320, RMINI_H = 48;                 // fixed internal minimap resolution (CSS-scaled into the panel box)
// Performance controls fire on PRESS (pointerdown), left button only; mode toggles stay on click.
function onPress(el, handler){ el.addEventListener("pointerdown", e => { if(e.button!==0) return; e.preventDefault(); handler(e); }); }
// A ResizeObserver keeps rec.miniW right on any relayout, so the scrub needle tracks the cursor.
const miniRO = (typeof ResizeObserver!=="undefined") ? new ResizeObserver(entries => {
  for(const en of entries){ const w = en.contentRect && en.contentRect.width; if(!(w>0)) continue;
    for(let i=0;i<panels.length;i++){ const rec=panels[i]; if(!rec || rec.mini!==en.target) continue;
      const changed = Math.abs(w-(rec.miniW||0))>0.5; rec.miniW = w;
      if(changed && decks[i] && !decks[i].empty) renderMini(rec, decks[i]);   // cue line widths are in CSS px, so a new box width redraws them
      break; } }
}) : null;
// rebuild panels only when the shown-deck COUNT changes; else refresh the minimap widths
function syncRail(){
  const n = shownDecks();
  if(n !== railCount){ railCount = n; buildRail(n); }
  for(const rec of panels) if(rec) rec.miniW = rec.mini.clientWidth || rec.miniW || 200;
  updateDecksStat();                                 // the header DECKS readout tracks the shown count
}
function buildRail(n){
  rail.innerHTML = ""; panels = []; railMetrics = null; if(miniRO) miniRO.disconnect();   // fresh panels -> re-measure section heights on the next sizeRailPanels
  for(let i=0;i<n;i++){
    const p = document.createElement("div"); p.className = "deckPanel";
    p.innerHTML =
      '<div class="dp-head"><span class="dp-name"></span><span class="dp-bpm"><b>-</b></span></div>'+
      '<div class="dp-times"><span class="len"><span class="lbl">len</span><b>-</b></span><span class="rem"><span class="lbl">rem</span><b>-</b></span><span class="cue"><span class="lbl">next cue</span><b>-</b></span><span class="lp" hidden><span class="lbl">loop</span><b class="dp-lp">-</b></span><span class="wm" hidden><span class="lbl">warp</span><b class="dp-wm">-</b></span><span class="key" hidden><b class="dp-key"><span class="dp-keyv">-</span><span class="dp-keysh"></span></b></span></div>'+
      '<div class="dp-mini" data-hint="Overview - drag to scrub, Shift for fine; right-click for the colour-map (flat) overview"><canvas></canvas><div class="ph"></div></div>'+
      '<div class="dp-tr" data-hint="Transport - right-click for which controls the decks show">'+
        '<button data-a="cuep" data-hint="CUE - playing: tap stops back to the cue point, hold plays from it while held. Parked: hold to preview. Release over Play to keep playing"></button>'+
        '<button data-a="play" data-hint="Play - play or pause this deck"></button>'+
        '<button data-a="stop" data-hint="Stop - stop and return to the start marker"></button>'+
        '<button data-a="cue" data-hint="Headphone Cue - send this deck to the headphone output"></button>'+
        '<button data-a="prev" data-hint="Previous - load the previous track"></button>'+
        '<button data-a="next" data-hint="Next - load the next track"></button>'+
        '<button data-a="unload" data-hint="Unload - clear this deck"></button>'+
        '<button class="dp-slipbtn" data-hint="Slip - a loop exit lands where the track would be had it never looped">Slip</button>'+   // M and up: SLIP LOOP on/off for this deck (gold while on)
        '<button class="dp-gridbtn">Grid</button>'+   // L + XL, gridwrite-gated (CSS): toggles the grid editor
        '<button class="dp-snapbtn">Perf</button>'+   // L only (CSS): swaps the pad section for the snapshot pads + MORPH; lit while shown
      '</div>'+
      '<div class="dp-pad">'+
        '<div class="dp-pad-grid"></div>'+
        '<div class="dp-pad-mode">'+
          '<button data-m="cue"  data-hint="Cue pads - jump to cue points; shift-click to reset to Serato cues">Cue</button>'+
          '<button data-m="jump" data-hint="Jump pads - jump forward or back by bars">Jump</button>'+
          '<button data-m="loop" data-hint="Loop pads - set a loop of N bars">Loop</button>'+
        '</div>'+
      '</div>'+
      '<div class="dp-snap"></div>'+   // knob SNAPSHOTS row (XL; filled by the mixer via window.djSnapRow)
      '<div class="dp-msg"></div>'+
      '<div class="dp-stems" hidden></div>';
    rail.appendChild(p);
    const Q = s => p.querySelector(s);
    const rec = { el:p, name:Q(".dp-name"), bpm:Q(".dp-bpm b"), key:Q(".dp-key"), keyV:Q(".dp-keyv"), keySh:Q(".dp-keysh"), keyWrap:Q(".key"), wm:Q(".dp-wm"), wmWrap:Q(".wm"), lp:Q(".dp-lp"), lpWrap:Q(".lp"), len:Q(".len b"), rem:Q(".rem b"), cue:Q(".cue b"),
      mini:Q(".dp-mini"), miniCv:Q(".dp-mini canvas"), ph:Q(".ph"), grid:Q(".dp-pad-grid"), modeEl:Q(".dp-pad-mode"), msg:Q(".dp-msg"),
      timesEl:Q(".dp-times"), trEl:Q(".dp-tr"), stemsEl:Q(".dp-stems"), stemSig:"",
      btns:{}, playState:null, miniW:200, padMode:"cue" };
    p.querySelectorAll(".dp-tr button[data-a]").forEach(b => { rec.btns[b.dataset.a]=b;
      b.hidden = !ctrlShown(b.dataset.a);                                                  // which controls show is the transport row's right-click menu (DECK_CTRLS)
      if(b.dataset.a==="cuep"){ b.textContent="CUE"; b.classList.add("cue-txt"); wireCue(i, b); }   // TEXT button; press AND release wired (hold-to-preview)
      else { b.innerHTML=icon(b.dataset.a);
        if(b.dataset.a==="unload") wireUnload(rec, i, b);
        else onPress(b, ()=>onTransport(i,b.dataset.a)); } });
    // Right-click the NAME -> which Live track this deck follows (a swap if another deck holds it).
    rec.name.addEventListener("contextmenu", e => { e.preventDefault(); e.stopPropagation(); openDeckTrackMenu(i, e.clientX, e.clientY); });
    wireKeyChip(i, rec);
    // ONE delegated right-click menu for the row; the overview keeps its own when the S preset inlines it here.
    rec.trEl.addEventListener("contextmenu", e => { e.preventDefault();
      if(e.target.closest && e.target.closest(".dp-mini")) return;
      openDeckCtrlMenu(e.clientX, e.clientY); });
    // SNAP toggle (L only): the pad section <-> snapshot pads + MORPH; lit while shown.
    rec.slipBtn = Q(".dp-slipbtn");
    rec.slipBtn.setAttribute("data-midi", `deck${i+1}.slip`);
    rec.slipBtn.onclick = () => { const d=decks[i]; const on=!(d && d.slip); if(d) d.slip=on; updateSlipBtn(i); if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"slip", index:i, on })); };
    updateSlipBtn(i);
    rec.snapBtn = Q(".dp-snapbtn");
    rec.snapBtn.onclick = () => { if(rec.padMode==="grid") setGridMode(i, false); rec.padMode = rec.padMode==="snap" ? "cue" : "snap"; buildPad(rec, i, decks[i]); };
    // GRID toggle: open/close the grid editor. Closing any way keeps the edits; only the editor's Cancel restores.
    rec.gridBtn = Q(".dp-gridbtn");
    rec.gridBtn.onclick = () => {
      if(rec.padMode==="grid"){ setGridMode(i, false); setStatus("Grid editor closed - edits are saved with the track.", "hint"); }
      else setGridMode(i, true);
    };
    // inert MIDI-learn targets (read by the optional MIDI module's learn overlay; harmless without it)
    { const MM={ cuep:"cue", play:"play", stop:"stop", cue:"pfl", prev:"nav.prev", next:"nav.next", unload:"unload" };
      for(const [a,act] of Object.entries(MM)){ const b=rec.btns[a]; if(b) b.setAttribute("data-midi", `deck${i+1}.${act}`); } }
    rec.modeEl.querySelectorAll("button").forEach(b => { b.onclick=(ev)=>{   // switch what the 8 pads do; shift-click Cue = RESET cues
      if(rec.padMode==="grid") setGridMode(i, false);                        // leaving the grid editor via a mode button keeps the edits
      if(ev.shiftKey && b.dataset.m==="cue"){ sendResetCues(i); rec.padMode="cue"; buildPad(rec,i,decks[i]); return; }
      const dU=decks[i];                                                     // beat jumps + loops need a beatgrid (unwarped clips have none)
      if((b.dataset.m==="jump"||b.dataset.m==="loop") && dU && dU.warping===false){ setStatus(gridErrText("unwarped"), "error"); return; }
      rec.padMode=b.dataset.m; buildPad(rec,i,decks[i]); }; });
    rec.mini.addEventListener("mousedown", e => { if(e.button!==0) return; startMiniDrag(i, rec, e); });   // left = scrub; right-click handled on contextmenu (flat-overview toggle), never a scrub or resize
    rec.mini.addEventListener("contextmenu", e => { e.preventDefault(); toggleMiniFlat(); });   // right-click = flip ALL overviews to the flat look; no browser menu
    if(miniRO) miniRO.observe(rec.mini);
    panels.push(rec);
    updateRailStatic(i);
  }
  for(const rec of panels) rec.miniW = rec.mini.clientWidth || 200;
  applyDeckFlex(); stemGeomSync(true);
  if(window.djSnapRow) window.djSnapRow();        // fresh panels -> the mixer module refills the snapshot rows
  requestAnimationFrame(sizeRailPanels);          // measure the fresh panels once laid out
}
// Measure the CONSTANT section heights once per panel rebuild (the minimap height is read live from cfg). Briefly un-hiding rows is invisible (no paint mid-function).
let railMetrics = null;
function measureRailMetrics(){
  let ref = null;
  for(const rec of panels){ if(rec && rec.el && !rec.el.classList.contains("empty")){ ref = rec; break; } }
  if(!ref) return null;                                  // nothing populated yet -> caller falls back to constants, retries next call
  const el = ref.el;
  const wasCompact = !!ref.compact;
  if(wasCompact) layoutCompact(ref, false);              // measure the NATURAL rows (the compact S transport would corrupt m.tr for M/L)
  const hidden = ["no-tr","no-times","no-mini","no-pad","snapmode"].filter(c=>el.classList.contains(c));   // snapmode hides .dp-pad (the snapshot row sits in its place) - un-swap for the measure
  if(hidden.length) el.classList.remove(...hidden);      // un-hide so each section reports its natural height
  const oh = sel => { const e = el.querySelector(sel); return e ? e.offsetHeight : 0; };
  const lh = sel => { const e = el.querySelector(sel); return e ? Math.round(parseFloat(getComputedStyle(e).lineHeight) || 0) : 0; };
  const m = { head: Math.max(oh(".dp-head"), lh(".dp-name")), times: oh(".dp-times"), tr: oh(".dp-tr"), pad: Math.max(oh(".dp-pad"), 48) };   // a panel measured before its name and pads fill reads short (head 14, pad 45): the pad is two 22 px rows + 4

  if(hidden.length) el.classList.add(...hidden);         // restore (no paint happened in between)
  if(wasCompact) layoutCompact(ref, true);
  const cs = getComputedStyle(el);
  m.gap = parseFloat(cs.rowGap || cs.gap) || 7;
  m.padV = (parseFloat(cs.paddingTop)||0) + (parseFloat(cs.paddingBottom)||0);
  m.padB = (parseFloat(cs.paddingBottom)||0) + 1;                       // + railFitFor's 1px border allowance
  return m;
}
// S = the COMPACT panel: play/stop, the overview between them, the key; the minimap + key ELEMENTS move into the row and back (.ctr).
function layoutCompact(rec, on){
  if(!rec || !rec.el || rec.compact === !!on) return;
  rec.compact = !!on;
  rec.el.classList.toggle("ctr", rec.compact);
  if(rec.compact){
    rec.trEl.insertBefore(rec.mini, rec.btns.cue || null);   // [play][stop][overview]...
    rec.trEl.appendChild(rec.keyWrap);                       // ...[key] at the right end
  } else {
    rec.el.insertBefore(rec.mini, rec.trEl);                 // back between the times row and the transport
    rec.timesEl.appendChild(rec.keyWrap);                    // back to the right end of len/rem/cue
  }
}
// Show/hide rows by REAL height: each threshold is the cumulative measured height for one more section (name+BPM > transport > times > minimap > pad).
// ---- deck-size preset (S / M / L / XL) ----
// #main is always the decks' natural height; the WINDOW is fitted to the content (fitWindow). With the library OPEN it flexes to fill.
// deckSizePref = the user's choice (persisted); deckSize = the EFFECTIVE size, stepped down when the window can't also hold the library floor, back up as it grows.
let deckSizePref = (()=>{ try { const v = uiPrefs.get("deckSizePref") || uiPrefs.get("deckSize"); return (v==="s"||v==="m"||v==="l"||v==="xl") ? v : "l"; } catch { return "l"; } })();
let deckSize = deckSizePref;                                  // EFFECTIVE size; recomputed by fitDeckSizeToSpace
function setDeckSize(sz){ if(!/^(s|m|l|xl)$/.test(sz) || sz===deckSize) return; deckSize = sz; applyDeckSize(); }   // effective setter (transient, not persisted)
function setDeckPref(sz){                                     // the divider sets the PREFERRED size, growing the window only when the library would drop below its floor
  if(!/^(s|m|l|xl)$/.test(sz)) return;
  // Not `sz===deckSizePref return`: the effective size may be stepped down, and dragging back to the pref must re-fit.
  if(sz===deckSizePref && sz===deckSize) return;
  if(sz!==deckSizePref){ deckSizePref = sz; try { uiPrefs.set("deckSizePref", sz); } catch {} }
  const hasWin = !!(window.djDesktop && window.djDesktop.setWindowHeight);
  const libOpen = !!(window.djLibOpen && window.djLibOpen());
  if(!hasWin) fitDeckSizeToSpace(true);                                         // browser tab: cap the decks to the (unresizable) window
  else if(!libOpen){ fitDeckSizeToSpace(false); fitWindow(); }                  // library closed: decks become pref, the window hugs them
  else { fitDeckSizeToSpace(false);                                             // library open: decks become pref; the library flexes to ABSORB the change (window unchanged) ...
         fitWindowFloorOnly(); }                                                // ... unless the library would fall below its floor: grow the window just enough
  syncDeckSizeUI();
}
// The SIZE readout shows the EFFECTIVE size, never an unreachable pref (called from setDeckPref and applyDeckSize).
function syncDeckSizeUI(){
  const sv = document.getElementById("sizev");
  if(sv){ const t = String(deckSize || "").toUpperCase(); if(sv.textContent !== t) sv.textContent = t; }
}
// MIDI/keyboard "Deck size": two detents per step and a 180 ms floor (one message can carry 5 ticks at 111 msg/s; a held key repeats).
// A button or key press steps at once; travel blocked by the floor is kept.
const SIZE_NAV_TICKS = 2, SIZE_NAV_MS = 180, SIZE_NAV_IDLE_MS = 250;
let sizeNavAcc = 0, sizeNavAt = 0, sizeNavTickAt = 0, sizeNavDir = 0;
window.djDeckSizeStep = (delta, ticks) => {
  const enc = isFinite(+ticks) && +ticks !== 0;
  const now = performance.now();
  let step;
  if(enc){
    // THE CARRY IS DROPPED ON A FRESH GESTURE (idle SIZE_NAV_IDLE_MS or a direction change), else a banked half step lets one stray tick flip the size.
    // Keep the seed at zero while SIZE_NAV_TICKS is 2: one tick must never be enough.
    const t = +ticks;
    if(now - sizeNavTickAt > SIZE_NAV_IDLE_MS || (sizeNavDir && (t > 0) !== (sizeNavDir > 0))) sizeNavAcc = 0;
    sizeNavTickAt = now; sizeNavDir = t > 0 ? 1 : -1;
    sizeNavAcc += t;
    if(Math.abs(sizeNavAcc) < SIZE_NAV_TICKS) return;                           // not enough travel yet (the accumulator is kept)
    step = sizeNavAcc > 0 ? 1 : -1;
  } else step = (+delta < 0) ? -1 : (+delta > 0 ? 1 : 0);
  if(!step) return;
  if(now - sizeNavAt < SIZE_NAV_MS) return;                                     // before the accumulator is spent, so blocked travel lands once the floor passes
  const i = Math.max(0, DECK_SIZES.indexOf(deckSize));                          // anchor on what is DISPLAYED (a pref anchor above a stepped-down size makes the first step dead)
  const j = Math.max(0, Math.min(DECK_SIZES.length - 1, i + step));
  if(enc) sizeNavAcc = 0;                                                       // travel is spent either way: a knob held against a stop must not wind up a debt
  if(j === i) return;                                                           // at the end stop: no relayout, floor unpaid so the first step back is immediate
  sizeNavAt = now;
  setDeckPref(DECK_SIZES[j]);
};
function applyDeckSize(){
  document.body.classList.remove("decks-s","decks-m","decks-l","decks-xl");
  document.body.classList.add("decks-"+deckSize);
  // ORDER MATTERS: size the lanes to the new preset FIRST, then render the mixer (its degrade() on a still-short lane drops the knobs for a frame).
  sizeRailPanels();                                                              // recompute the fixed deck height + relayout + refit
  for(let i=0;i<panels.length;i++) syncStemStrip(i);                             // a stem deck's tool row exists at M and up only: the strip follows the size
  if(window.Mixer && window.Mixer.setPreset) window.Mixer.setPreset(deckSize);   // mixer re-renders at the correct lane height
  syncDeckSizeUI();                                                              // the EFFECTIVE size moved - the Settings picker's line follows it
}

// Per-deck row height a preset needs (>= the mixer controls and a waveform floor). Pure: also PREDICTS other presets.
function railFitFor(size){
  if(!railMetrics && !wavesOnly) railMetrics = measureRailMetrics();   // never CACHE a measurement taken with the deck controls hidden (it reads 0)
  const m = railMetrics, mh = (window.WaveColors && WaveColors.cfg.miniHeight) || 46;
  let railFit;
  if(m){ const g = m.gap;
    if(size==="s")      railFit = m.padV + m.head + g + S_TR_H;                               // S: name/BPM + the compact transport row (height = the CSS .ctr button height)
    else if(size==="m") railFit = m.padV + m.head + g + m.times + g + mh + g + m.tr;          // M: + minimap + transport (no cue/jump/loop pad)
    else                railFit = m.padV + m.head + g + m.times + g + mh + g + m.tr + g + m.pad + 2;   // L/XL: + the pad + its 2px margin
  } else { railFit = size==="s" ? 64 : size==="m" ? 150 : 190; }
  if(size==="xl" && window.Mixer && Mixer.snapRowH) railFit += (railMetrics ? railMetrics.gap : 7) + Mixer.snapRowH();   // XL adds the snapshot row (a constant - see Mixer.snapRowH)
  return Math.ceil(railFit) + 1;                                                 // + the 1px panel border
}
function deckRowHFor(size){
  const railFit = railFitFor(size);
  const mixerFit = (window.Mixer && window.Mixer.deckMinH) ? (window.Mixer.deckMinH(size) | 0) : 0;
  const waveFloor = size==="s" ? 60 : size==="m" ? 96 : size==="l" ? 150 : 210;  // a sensible waveform minimum; XL stays taller than L even without the mixer
  return Math.max(railFit, mixerFit, waveFloor);
}
let deckRowH = 0;   // the per-deck row height for the CURRENT preset
const S_TR_H = 20;  // MUST match the .deckPanel.ctr .dp-tr button/.dp-mini height in app.css
function sizeRailPanels(){
  if(!railMetrics) railMetrics = measureRailMetrics();
  // rows per preset (mirrors the mixer's L/M/S): M drops the pad; S swaps the times row for the compact transport row.
  for(let i=0;i<panels.length;i++){
    const rec = panels[i]; const el = rec && rec.el; if(!el) continue;
    el.classList.toggle("no-times", deckSize==="s");   // S: the compact transport row replaces len/rem/cue
    el.classList.remove("no-mini","no-tr");            // every preset keeps the overview + transport now (S shows them compact)
    el.classList.toggle("no-pad",   deckSize!=="l" && deckSize!=="xl");   // only L/XL keep the cue/jump/loop pad
    if(deckSize!=="l" && rec.padMode==="snap"){ rec.padMode="cue"; buildPad(rec, i, decks[i]); }   // SNAP mode is an L-only swap
    if(deckSize!=="l" && deckSize!=="xl" && rec.padMode==="grid") setGridMode(i, false);           // no pad section in S/M -> the grid editor has no home (edits are saved)
    layoutCompact(rec, deckSize==="s");
  }
  deckRowH = deckRowHFor(deckSize);
  applyDeckHeight();
}
// Library OPEN: the library fills the leftover; a too-short window steps the decks DOWN, never crops the library.
// Library CLOSED: the window hugs the decks; margin-bottom:auto parks master/status at the bottom in a browser tab.
let lastMainH = -1, mainEl = null;
function applyDeckHeight(){
  mainEl = mainEl || document.getElementById("main"); if(!mainEl) return;
  const libOpen = !!(window.djLibOpen && window.djLibOpen());
  // BOTH modes FIX #main so toggling the mixer never resizes the lanes. Closed: #main = max(natural height, leftover), so no dead gap.
  let h = rowsFor(deckSize, stemLanePx());
  if(!libOpen){
    const appEl = document.getElementById("app");
    const avail = appEl ? appEl.clientHeight - sumVH("header","masterBar","statusbar") : 0;
    if(avail > h) h = avail;
  }
  if(h !== lastMainH || mainEl.style.flex !== "0 0 auto" || mainEl.style.marginBottom !== "0px"){
    lastMainH = h; mainEl.style.height = h + "px"; mainEl.style.flex = "0 0 auto"; mainEl.style.marginBottom = "0px";
  }
  applyDeckFlex();
}
const LIB_MIN = 120;   // matches #libPanel.open min-height
let fittingDeck = false;
const sumVH = (...ids) => ids.reduce((s,id)=>{ const el = id==="header" ? document.querySelector("header") : document.getElementById(id); return s + ((el && el.offsetParent !== null) ? Math.round(el.getBoundingClientRect().height) : 0); }, 0);
const dividerH = () => (deckDivider && deckDivider.offsetParent !== null) ? Math.round(deckDivider.getBoundingClientRect().height) : 0;
// The CONTENT height the desktop window should be (header + decks + open library + master + status). No-op in a browser tab.
function desiredContentH(){
  const libOpen = !!(window.djLibOpen && window.djLibOpen());
  const lib = libOpen ? Math.max(LIB_MIN, (window.djLibHeight ? (window.djLibHeight()|0) : LIB_MIN)) : 0;
  return sumVH("header") + rowsFor(deckSize, stemLanePx()) + (libOpen ? dividerH() : 0) + lib + sumVH("masterBar","statusbar");
}
// The SMALLEST window that still honours the current decks (library at its floor).
function contentFloorH(){
  return sumVH("header") + rowsFor(deckSize, stemLanePx()) + dividerH() + LIB_MIN + sumVH("masterBar","statusbar");
}
// The OS height floor + target for the window (main.js enforces the min). max is ALWAYS 0: a setMaximumSize broke maximize and zoom.
//  - library CLOSED: resizable; decks live-step during the drag and the window snaps to the DISPLAYED stop at gesture end.
//  - library OPEN: min = header + decks at their current size + divider + library floor + master + status; the edge sizes the LIBRARY only.
function windowHeightBounds(){
  const libOpen = !!(window.djLibOpen && window.djLibOpen());
  if(!libOpen){
    const chrome = sumVH("header") + sumVH("masterBar","statusbar");
    const hug = (sz) => chrome + rowsFor(sz, sz===deckSize ? stemLanePx() : null), cur = hug(deckSize);
    if(!decksResizable()) return { min: cur, max: 0, target: cur };                // empty (Waiting for Live): hug the placeholder, still free to grow
    return { min: chrome + rowsFor("s", STEM_LANE_MIN), max: 0, target: cur };      // resizable S..up; onWindowResizeEnd snaps to the displayed stop
  }
  const floor = sumVH("header") + rowsFor(deckSize, stemLanePx()) + dividerH() + LIB_MIN + sumVH("masterBar","statusbar");
  return { min: floor, max: 0, target: Math.max(desiredContentH(), floor) };
}
function fitWindow(){ const d = window.djDesktop; if(!d || !d.setWindowHeight || wavesOnly) return; if(!(shownDecks()>0)) return;   // decks not loaded yet: never size the window for 0 decks
  const b = windowHeightBounds();
  try { d.setWindowHeight(b.min, b.max, b.target); } catch {} }
// Library OPEN, non-structural change: the library ABSORBS it; the window grows only to the content FLOOR (a full fit ratcheted it taller).
// Re-arm the OS floor without moving the window (the Waveforms-only exit: main restored bounds that already fit).
function fitWindowKeep(){
  const d = window.djDesktop; if(!d || !d.setWindowHeight || wavesOnly) return; if(!(shownDecks()>0)) return;
  const appEl = document.getElementById("app"); if(!appEl) return;
  const b = windowHeightBounds();
  try { d.setWindowHeight(b.min, 0, Math.max(b.min, appEl.clientHeight)); } catch {}
}
function fitWindowFloorOnly(){
  const d = window.djDesktop; if(!d || !d.setWindowHeight || wavesOnly) return; if(!(shownDecks()>0)) return;
  const appEl = document.getElementById("app"); if(!appEl) return;
  const floor = contentFloorH();
  try { d.setWindowHeight(floor, 0, Math.max(floor, appEl.clientHeight)); } catch {}
}
// The largest CONTENT height the window can grow to: the work area minus the frame.
function screenContentH(){
  const avail = (window.screen && window.screen.availHeight) || window.innerHeight || 0;
  const frame = Math.max(0, (window.outerHeight||0) - (window.innerHeight||0));
  return Math.max(LIB_MIN, avail - frame);
}
// Pick the EFFECTIVE size: never above the pref, down when space can't hold pref + library floor, back up as it grows.
// useWindow = the current window, else the SCREEN. Re-entrancy guarded (setDeckSize -> sizeRailPanels).
function fitDeckSizeToSpace(useWindow){
  if(fittingDeck) return;
  const appEl = document.getElementById("app"); if(!appEl) return;
  if(!railMetrics && !wavesOnly) railMetrics = measureRailMetrics();
  // No clips yet (Waiting for Live): hold the PREFERRED size so the central message never moves.
  if(!decksResizable()){
    if(deckSize !== deckSizePref){ fittingDeck = true; try { setDeckSize(deckSizePref); } finally { fittingDeck = false; } }
    else applyDeckHeight();
    return;
  }
  const chromeBase = sumVH("header","masterBar","statusbar");
  const total = useWindow ? appEl.clientHeight : screenContentH(); if(!total) return;
  const libOpen = !!(window.djLibOpen && window.djLibOpen());
  let idx = DECK_SIZES.indexOf(deckSizePref); if(idx < 0) idx = DECK_SIZES.length - 1;     // start at the PREF, only ever step down
  let room;
  if(libOpen){
    const avail = total - chromeBase - dividerH();
    while(idx > 0 && (avail - rowsFor(DECK_SIZES[idx], STEM_LANE_MIN)) < LIB_MIN) idx--;    // keep the library >= its floor -> shrink the decks
    room = avail - LIB_MIN;
  } else {
    const avail = total - chromeBase;
    while(idx > 0 && rowsFor(DECK_SIZES[idx], STEM_LANE_MIN) > avail) idx--;                // the decks themselves must fit
    room = avail;
  }
  const target = DECK_SIZES[idx];
  resolveStemLane(target, room);
  if(target !== deckSize){ fittingDeck = true; try { setDeckSize(target); } finally { fittingDeck = false; } }
  else applyDeckHeight();
}
// ONE entry point for app-driven CONTENT changes: fit the decks to the SCREEN and size the window to the content. A user edge drag never comes here.
// `structural` (library open/close, deck count) re-sizes the window; otherwise an open library absorbs the delta and the window stays put.
function relayoutNow(structural){
  if(wavesOnly) return;                                                          // Waveforms only: the lanes fill whatever window the user gives them; the model re-arms on exit
  const hasWin = !!(window.djDesktop && window.djDesktop.setWindowHeight);
  fitDeckSizeToSpace(!hasWin);   // Electron: decks fit the SCREEN; a browser tab fits the current window
  if(!hasWin) return;
  const libOpen = !!(window.djLibOpen && window.djLibOpen());
  if(structural || !libOpen) fitWindow();
  else fitWindowFloorOnly();
}
// Order the bottom panels at the END of #appCol: the deck-size divider first, then master bar + library in the chosen order.
function orderBottomPanels(){
  const col = document.getElementById("appCol");
  if(!col) return;
  let under = true; try { under = uiPrefs.get("mxMasterUnderLib") !== "0"; } catch {}
  const divider = ensureDeckDivider(), master = document.getElementById("masterBar"), masterRz = document.getElementById("masterResize"), lib = document.getElementById("libPanel");
  const panelsOrder = under ? [lib, masterRz, master] : [masterRz, master, lib];   // the master-bar resize handle always sits immediately above the master bar
  // Re-seat ONLY when not already in order: appendChild of a seated node wipes descendants' scroll (the Library jumped to the top on every load).
  const want = [divider, ...panelsOrder].filter(Boolean);
  const tail = [...col.children].slice(-want.length);
  if(tail.length !== want.length || want.some((n, i) => tail[i] !== n)) for(const node of want) col.appendChild(node);
  const libOpen = !!(window.djLibOpen && window.djLibOpen());
  const g = boundaryGrips({ resizable: decksResizable(), nDecks: shownDecks(), libOpen, masterOn: !!(masterRz && !masterRz.hidden), masterUnderLib: under });
  if(divider) divider.hidden = !g.deck;
  if(masterRz) masterRz.classList.toggle("yield", g.masterYields);   // the master handle would share the line: drop its grab zone (its Settings switch keeps the flip)
}
// PURE policy for the two horizontal grips in #appCol (testable). The line under the DECKS is always the deck-size grip's when
// deck lanes exist (a maximized window has no draggable edge). The master-bar grip YIELDS that line when nothing with height separates them.
function boundaryGrips({ resizable, nDecks, libOpen, masterOn, masterUnderLib }){
  const deck = !!resizable && nDecks > 0;                                  // Live up (or a clip loaded) AND lanes on screen
  const masterYields = deck && !!masterOn && !(libOpen && masterUnderLib);
  return { deck, masterYields };
}
function decksHaveContent(){ return decks.some(d=>d && !d.empty); }   // a real clip is loaded on at least one deck
// The deck-resize lock protects only the "Waiting for Live" message: it releases when Live is connected or a clip is loaded. updateHint applies both.
function decksResizable(){ return liveConnected || decksHaveContent(); }
// The deck-size divider below the decks: up shrinks, down grows, in preset jumps. Created once, placed by orderBottomPanels().
const DECK_SIZES = ["s","m","l","xl"];            // index 0..3 = smallest..largest
const DECK_STEP_PX = 64;                           // drag distance per preset jump (feels like dragging the boundary)
let deckDivider = null;
function ensureDeckDivider(){
  if(deckDivider) return deckDivider;
  const el = document.createElement("div");
  el.id = "deckResize"; el.hidden = true;
  el.dataset.hint = "Deck size - drag up/down to step the decks between S, M, L and XL";
  // Pointer events + CAPTURE: a release outside the window still ends the drag; e.buttons covers a lost capture.
  let startY = 0, startIdx = 0, lastIdx = -1, dragging = false;
  const endDrag = ()=>{
    if(!dragging) return;
    dragging = false; el.classList.remove("dragging"); document.body.style.cursor = ""; document.body.style.userSelect = "";
  };
  el.addEventListener("pointerdown", (e)=>{
    if(e.button !== 0) return;
    dragging = true; startY = e.clientY; startIdx = lastIdx = DECK_SIZES.indexOf(deckSize);   // anchor at the DISPLAYED size: the drag moves what the user SEES
    try { el.setPointerCapture(e.pointerId); } catch {}
    el.classList.add("dragging"); document.body.style.cursor = "ns-resize"; document.body.style.userSelect = "none";
    e.preventDefault();
  });
  el.addEventListener("pointermove", (e)=>{
    if(!dragging) return;
    if(!(e.buttons & 1)) { endDrag(); return; }
    const dy = e.clientY - startY;                 // down = positive = bigger decks
    const idx = Math.max(0, Math.min(DECK_SIZES.length-1, startIdx + Math.round(dy / DECK_STEP_PX)));
    if(idx === lastIdx) return;                    // one fit attempt per stop per gesture
    lastIdx = idx;
    if(DECK_SIZES[idx] !== deckSizePref || DECK_SIZES[idx] !== deckSize) setDeckPref(DECK_SIZES[idx]);   // set the PREFERRED size (also when only the effective size differs, to re-attempt the fit)
  });
  el.addEventListener("pointerup", endDrag);
  el.addEventListener("pointercancel", endDrag);
  deckDivider = el;
  return el;
}
window.djRelayout = sizeRailPanels;          // recompute the deck-row height + relayout (deck-height-affecting changes)
window.djFit = (structural)=> relayoutNow(structural);   // a content change: structural=true sizes the window to the content; falsy lets an open library absorb it
// A sliding column (the mixer) calls this so loop() re-syncs the canvas width each frame of the slide.
window.djAnimSlide = (ms)=>{ railAnimUntil = Math.max(railAnimUntil, performance.now() + (ms||380)); };
// Library CLOSED, during an edge drag: live-step the decks to the largest size that fits. Effective size only; the snap is on gesture end.
function fitDeckPrefToWindow(){
  if(fittingDeck) return;
  const appEl = document.getElementById("app"); if(!appEl) return;
  if(!railMetrics && !wavesOnly) railMetrics = measureRailMetrics();
  if(!decksResizable()) return;
  const avail = appEl.clientHeight - sumVH("header","masterBar","statusbar");
  let idx = DECK_SIZES.length - 1;
  while(idx > 0 && rowsFor(DECK_SIZES[idx], STEM_LANE_MIN) > avail) idx--;
  const sz = DECK_SIZES[idx];
  resolveStemLane(sz, avail);
  if(sz !== deckSize){ fittingDeck = true; try { setDeckSize(sz); } finally { fittingDeck = false; } }
  else applyDeckHeight();                                              // same preset -> still refresh the lane stretch to the new window height
}
// OS resize gesture ENDED, library closed: snap to the DISPLAYED size (not the nearest), persist it, hug the window to it.
function onWindowResizeEnd(){
  const libOpen = !!(window.djLibOpen && window.djLibOpen());
  if(libOpen || !decksResizable() || wavesOnly) return;                // open: the library flexes; empty: locked; waveforms only: free
  fitDeckPrefToWindow();                                               // make the displayed (largest-fit) size match the final dragged height
  if(deckSize !== deckSizePref){ deckSizePref = deckSize; try { uiPrefs.set("deckSizePref", deckSize); } catch {} }
  fitWindow();                                                         // hug the window to the DISPLAYED size (what you see is what you get)
}
if(window.djDesktop && window.djDesktop.onResizeEnd) window.djDesktop.onResizeEnd(onWindowResizeEnd);
// Window being resized: library OPEN sizes the library only; CLOSED live-steps the decks (snapped at gesture end); a browser tab caps the decks. rAF-coalesced.
let fitRaf = 0;
window.addEventListener("resize", ()=>{
  cancelAnimationFrame(fitRaf);
  fitRaf = requestAnimationFrame(()=>{
    if(wavesOnly) return;                                                                  // the lanes just fill the window (resize() already re-fit the canvas)
    const hasWin = !!(window.djDesktop && window.djDesktop.setWindowHeight);
    const libOpen = !!(window.djLibOpen && window.djLibOpen());
    if(!hasWin) fitDeckSizeToSpace(true);
    else if(!libOpen) fitDeckPrefToWindow();
  });
});
// F11 = native fullscreen (packaged app only).
if(window.djDesktop && window.djDesktop.toggleFullScreen)
  window.addEventListener("keydown", (e)=>{ if(e.key==="F11"){ e.preventDefault(); window.djDesktop.toggleFullScreen(); } });
window.djOrderBottom = orderBottomPanels;
applyDeckSize();                             // initial body.decks-* class (sizeRailPanels re-runs on build)
orderBottomPanels();                         // create + place the deck-size divider (also re-run by the library/mixer toggles)
syncDeckSizeUI();                            // the header SIZE readout shows the effective size from the first frame
// ---- STEM DECK controls (docs/stems.md 1b): the stem strip / stem rows, presets, view toggles, lane chips ----
const STEM_ICONS = {                                                 // the view button draws the layout it will show NEXT
  mix:'<rect width="18" height="18" x="3" y="3" rx="2"/>',
  split:'<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 13h18M3 17h18"/>',
  stems:'<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 7.5h18M3 12h18M3 16.5h18"/>',
  palette:'<circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>',   // Lucide "palette"
};
function stemIcon(n){ return `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${STEM_ICONS[n]}</svg>`; }
const STEM_VIEW_HINT = { mix:"View - one lane, the stems summed. Press for a lane per stem under it, with its knobs and level beside it", split:"View - a lane per stem under the deck. Press for the stems alone, large, in the deck's own lane", stems:"View - the stems alone in the deck's lane. Press for one lane, the stems summed" };
function sendStem(i, k, o){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"stem", index:i, k, ...o })); }
function stemLocal(i, k, o){
  if(!stemLive(i)) return; const d=decks[i], s=d.stems[k]; if(!s) return;
  if(typeof o.mute==="boolean") s.userMute=o.mute;
  if(typeof o.solo==="boolean") s.solo=o.solo;
  if(Number.isFinite(o.vol)) s.vol=o.vol;
  const eff=stemEffMutes(d.stems); d.stems.forEach((x,j)=>{ x.mute=eff[j]; });
  paintStemStrip(i); paintLaneChips(); if(window.Mixer && Mixer.stemsChanged) Mixer.stemsChanged(i); requestFrame();
}
function stemToggle(i, k, what){
  if(!stemLive(i)) return; const s=decks[i].stems[k]; if(!s || s.empty) return;
  const st=decks[i].stems, eff=stemEffMutes(st), bySolo=!s.userMute && !s.solo && !!eff[k] && st.some(x=>x.solo);   // dark only because another stem is soloed: a press joins the solo, so the pad comes back
  const o = what==="solo" ? { solo:!s.solo } : bySolo ? { solo:true } : { mute:!s.userMute };
  stemLocal(i, k, o); sendStem(i, k, o);
}
function onStemsState(i, list){
  if(!stemLive(i)) return; const d=decks[i];
  for(const x of list||[]){ const s=d.stems[x.k]; if(!s) continue;
    s.mute=!!x.mute; if(x.userMute!=null) s.userMute=!!x.userMute; s.solo=!!x.solo;
    if(x.vol!=null) s.vol=x.vol; }
  paintStemStrip(i); paintLaneChips(); if(window.Mixer && Mixer.stemsChanged) Mixer.stemsChanged(i); requestFrame();
}
// the server's rule (stem-deck.js stemPresetState / stemPresetPlan): a track with no stem in this song is left alone
function stemPresetState(i){
  if(!stemLive(i)) return null; const st=decks[i].stems, voc=st.map(isVocalStem), eff=stemEffMutes(st), ks=st.map((s,k)=>s.empty ? -1 : k).filter(k=>k>=0);
  if(!ks.some(k=>voc[k]) || ks.every(k=>voc[k])) return null;
  if(ks.every(k=>eff[k]===!voc[k])) return "acap";
  if(ks.every(k=>eff[k]===voc[k])) return "inst";
  return null;
}
function stemPreset(i, which){
  if(!stemLive(i)) return; const st=decks[i].stems, voc=st.map(isVocalStem);
  if(!voc.some(Boolean)){ const m="No Vocals stem on this deck"; if(!deckNote(i, m, "hint")) setStatus(m, "hint"); return; }
  const back = stemPresetState(i)===which;
  st.forEach((s,k)=>{ if(s.empty) return; const m = back ? false : (which==="acap" ? !voc[k] : voc[k]), o={};
    if(s.userMute!==m) o.mute=m; if(s.solo) o.solo=false;
    if(Object.keys(o).length) stemLocal(i, k, o); });
  if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"stem", index:i, preset:which }));
}
const STEM_ROLES = ["Vocals","Drums","Bass","Other","Instrumental"];
function stemTrack(i, k){ const lt=stemDeckOf(i); return lt ? lt.stems[k] || null : null; }
// what a pad says: the song's stem; a track with no stem in this song (or no song) shows its role, else its name
function stemPadLabel(i, k){ const s=stemList(i)[k], t=stemTrack(i, k); if(!s) return ""; return (s.empty || s.idle) ? ((t && (t.role || t.name)) || s.name) : s.name; }
function stemStripSig(i){ return [stemCount(i), stemView(i), stemToolH(deckSize), stemLive(i)?"l":"e", stemList(i).map((s,k)=>stemPadLabel(i,k)+(s.empty?"~":"")).join(",")].join("|"); }
function syncStemStrip(i){
  const rec=panels[i]; if(!rec || !rec.stemsEl) return;
  const n=stemCount(i), el=rec.stemsEl;
  rec.el.classList.toggle("stemdeck", !!n);
  if(!n){ if(!el.hidden){ el.hidden=true; el.innerHTML=""; rec.stemSig=""; } return; }
  const sig=stemStripSig(i);
  if(sig!==rec.stemSig){ rec.stemSig=sig; buildStemStrip(rec, i); }
  el.hidden=false;
  paintStemStrip(i); sizeStemRows(i);
}
// The strip: the tool row, then one PAD per stem (solid in the stem colour while audible, dark while muted). Shift+press = solo.
function buildStemStrip(rec, i){
  const el=rec.stemsEl, st=stemList(i), x=stemExpanded(i), live=stemLive(i), tool=stemToolH(deckSize)>0;
  el.className="dp-stems"+(x?" x":"")+(live?"":" off");
  el.innerHTML=(tool ? '<div class="dps-tools"><button class="dps-p" data-p="acap">Acapella</button><button class="dps-p" data-p="inst">Instrumental</button><button class="dps-v dps-tint">'+stemIcon("palette")+'</button><button class="dps-v dps-view"></button></div>' : '')+'<div class="dps-pads"></div>';
  el.querySelectorAll(".dps-p").forEach(b=>{ onPress(b, ()=>stemPreset(i, b.dataset.p)); b.setAttribute("data-midi", `deck${i+1}.${b.dataset.p==="acap"?"acapella":"instrumental"}`); });
  const v=el.querySelector(".dps-view"); if(v){ v.setAttribute("data-midi", `deck${i+1}.stems.lanes`); v.addEventListener("click", ()=>cycleStemView(i)); }
  const c=el.querySelector(".dps-tint"); if(c){ c.setAttribute("data-midi", `deck${i+1}.stems.colour`); c.addEventListener("click", ()=>setStemTint(i, !stemTinted(i))); }
  const pads=el.querySelector(".dps-pads");
  st.forEach((s,k)=>{
    const r=document.createElement("div"); r.className="dps-row"; r.dataset.k=String(k);
    r.innerHTML='<button class="dps-pad"></button><button class="dps-s">Solo</button>';
    const pad=r.firstChild, so=r.lastChild;
    pad.textContent=stemPadLabel(i, k);
    onPress(pad, (e)=>stemToggle(i, k, e.shiftKey ? "solo" : "mute")); onPress(so, ()=>stemToggle(i, k, "solo"));
    pad.setAttribute("data-midi", `deck${i+1}.stem${k+1}.mute`); so.setAttribute("data-midi", `deck${i+1}.stem${k+1}.solo`);
    pad.addEventListener("contextmenu", e=>{ e.preventDefault(); e.stopPropagation(); openStemRoleMenu(i, k, e.clientX, e.clientY); });
    pads.appendChild(r);
  });
}
function paintStemStrip(i){
  const rec=panels[i]; if(!rec || !rec.stemsEl || rec.stemsEl.hidden) return;
  const el=rec.stemsEl, st=stemList(i), live=stemLive(i), eff=live ? stemEffMutes(st) : st.map(()=>false);
  el.querySelectorAll(".dps-row").forEach(r=>{ const k=+r.dataset.k, s=st[k]; if(!s) return;
    const pad=r.firstChild, so=r.lastChild, none=!!(s.empty || s.idle), t=stemTrack(i, k), lbl=stemPadLabel(i, k);
    const col=live && decks[i].stemViews[k] ? decks[i].stemViews[k].color : stemRoleColor(lbl, k);
    if(r.dataset.col!==col){ r.dataset.col=col; r.style.setProperty("--stem", col); }
    const silent=!none && typeof s.vol==="number" && s.vol<=0;               // the track's own fader at -inf: the stem plays and nobody hears it
    r.classList.toggle("none", none); r.classList.toggle("muted", !none && !!eff[k]); r.classList.toggle("solo", !!s.solo); r.classList.toggle("silent", silent); so.classList.toggle("on", !!s.solo);
    const trk=t && t.name ? ` (Live track "${t.name}")` : "";
    pad.dataset.hint = s.empty ? `No ${lbl} stem in this song - its track plays silence${trk}; right-click for the track's role`
      : s.idle ? `${lbl}${trk} - right-click for the track's role: a new song sends each stem to the track of its role`
      : `${lbl} - ${silent ? "its track's fader is at -inf in Live: nothing is heard until you raise it; " : ""}${eff[k] ? "muted, press to hear it" : "press to mute"}, Shift+press to solo${trk}; ${t && t.role && t.role!==s.name ? `the track is for ${t.role} from the next song, ` : ""}right-click for the track's role`;
    so.dataset.hint = `Solo ${lbl} - hear only the soloed stems; the others stay muted until it is off`; });
  const ps=stemPresetState(i);
  el.querySelectorAll(".dps-p").forEach(b=>{ const on=ps===b.dataset.p; b.classList.toggle("on", on);
    b.dataset.hint = b.dataset.p==="acap" ? (on ? "Acapella - press again for every stem" : "Acapella - only the vocals play (press again for every stem)")
                                         : (on ? "Instrumental - press again for every stem" : "Instrumental - everything but the vocals (press again for every stem)"); });
  const v=el.querySelector(".dps-view"), view=stemView(i);
  if(v && v.dataset.v!==view){ v.dataset.v=view; v.innerHTML=stemIcon(view); v.classList.toggle("on", view!=="mix"); v.dataset.hint=STEM_VIEW_HINT[view]; }
  const c=el.querySelector(".dps-tint");
  if(c){ const on=stemTinted(i); c.classList.toggle("on", on); c.dataset.hint = on ? "Colour by stem - press for your waveform style" : "Colour by stem - each stem in its own colour, the sum a blend of them"; }
}
// lanes open: each pad row sits beside its lane (laneRects); closed, rows flow in the panel
function sizeStemRows(i){
  const rec=panels[i]; if(!rec || !rec.stemsEl || rec.stemsEl.hidden) return;
  const R=laneRects()[i], x=!!(R && R.split), ph=stemPadH(deckSize);
  rec.stemsEl.querySelectorAll(".dps-row").forEach((r,k)=>{ const S=x && R.stems[k];
    const top=S ? (S.y-R.y+Math.round((S.h-ph)/2))+"px" : "";
    if(r.style.top!==top) r.style.top=top; });
}
// right-click a stem pad: what the TRACK is for - the next song sends each stem to the track of its role
function openStemRoleMenu(i, k, x, y){
  closeDpMenu();
  const t=stemTrack(i, k); if(!t) return;
  const el=document.createElement("div"); el.className="dpMenu";
  const tn=`Track "${t.name || k+1}"`, s=stemLive(i) ? decks[i].stems[k] : null, now=s && !s.empty ? s.name : null;   // what it plays in the loaded song
  const head=document.createElement("div"); head.className="dpMenuItem header"; head.textContent=`${tn} is for`; el.appendChild(head);
  const item=(label, on, note, hint, fn)=>{ const it=document.createElement("div"); it.className="dpMenuItem"+(on?" cur":"");
    it.innerHTML='<span class="dpMenuChk"></span><span class="dpMenuLbl"></span><span class="dpMenuNote"></span>';
    it.querySelector(".dpMenuLbl").textContent=label; it.querySelector(".dpMenuNote").textContent=note||"";
    if(on) it.querySelector(".dpMenuChk").innerHTML=ICON_CHECK; it.dataset.hint=hint;
    it.addEventListener("click", ()=>{ closeDpMenu(); fn(); }); el.appendChild(it); };
  const send=(role)=>{ if(!(sock && sock.readyState===1)) return;
    sock.send(JSON.stringify({ t:"stemrole", index:i, k, role }));
    const what = role ? `is now for ${role} - a song loaded on this deck sends its ${role.toLowerCase()} stem here` : `now matches by position - a song loaded on this deck fills it in the song's stem order`;
    setStatus(`${tn} ${what}${now && now!==role ? `. The loaded song keeps ${now} on it until the next load` : ""}`, "hint"); };
  for(const r of (t.role && !STEM_ROLES.includes(t.role) ? [...STEM_ROLES, t.role] : STEM_ROLES)) item(r, t.role===r, t.role===r && t.roleSrc==="name" ? "track name" : r===now ? "playing" : "",
    `${r} - a new song sends its ${r.toLowerCase()} stem to this track`, ()=>send(r));
  item("Match by position", !t.role, "", "No role - the track takes the song's stem in its position (its name decides when it names a role)", ()=>send(null));
  document.body.appendChild(el);
  const mw=el.offsetWidth, mh=el.offsetHeight;
  el.style.left=Math.max(6, Math.min(x, window.innerWidth-mw-6))+"px";
  el.style.top=((y+mh+6>window.innerHeight) ? Math.max(6, y-mh-6) : y+6)+"px";
  dpMenu={ el, detach:window.djPopoverDismiss(el, closeDpMenu) };
}
function onStemRoles(i, roles){
  const lt=stemDeckOf(i); if(!lt || !Array.isArray(roles)) return;
  roles.forEach((r,k)=>{ if(lt.stems[k] && r){ lt.stems[k].role=r.role || null; lt.stems[k].roleSrc=r.roleSrc || null; } });
  syncStemStrip(i); placeLaneChips(); if(window.Mixer && Mixer.stemsChanged) Mixer.stemsChanged(i);
}
// flex-basis = the row's px: with a 0 basis a taller row came out 11 px short of its lane
function deckFlexCss(i){ const f=deckRowPx(i); return `${f} 1 ${f}px`; }
function setDeckFlex(el, i){ const f=deckFlexCss(i); if(el.dataset.flex!==f){ el.dataset.flex=f; el.style.flex=f; } }
function applyDeckFlex(){
  for(let i=0;i<panels.length;i++){ const rec=panels[i]; if(rec) setDeckFlex(rec.el, i); }
  document.querySelectorAll("#mixer .mxStrip").forEach((s,i)=>setDeckFlex(s, i));
}
// Stem names on their lanes (deck controls hidden, or the Stems view). A chip is a pad: press = mute, Shift+press = solo.
function laneChipLayer(){ let l=document.getElementById("stemChipLayer"); if(!l){ l=document.createElement("div"); l.id="stemChipLayer"; stage.appendChild(l); } return l; }
function placeLaneChips(){
  const layer=laneChipLayer(), hidden=wavesOnly || railHidden, rs=laneRects(), n=shownDecks();
  layer.innerHTML=""; let any=false;
  const chip=(i,k)=>{ const b=document.createElement("span"); b.className="slc"; b.dataset.i=String(i); b.dataset.k=String(k);
    b.style.setProperty("--stem", decks[i].stemViews[k].color); b.textContent=stemPadLabel(i, k)+(decks[i].stems[k].empty ? " - no stem" : "");
    if(!decks[i].stems[k].empty) onPress(b, (e)=>stemToggle(i, k, e.shiftKey ? "solo" : "mute")); return b; };
  for(let i=0;i<n;i++){ const R=rs[i]; if(!R || !stemLive(i) || !(hidden || R.mixHidden)) continue; const st=decks[i].stems; any=true;
    if(R.stems) st.forEach((s,k)=>{ const S=R.stems[k]; if(!S || S.h<14) return; const b=chip(i,k); b.style.top=Math.round(S.h>=40 ? S.y+4 : S.y+(S.h-16)/2)+"px"; layer.appendChild(b); });   // top left of its lane; a thin lane centres it
    else { const row=document.createElement("div"); row.className="slcRow"; row.style.top=(R.main.y+R.main.h-22)+"px"; st.forEach((s,k)=>{ if(!s.empty) row.appendChild(chip(i,k)); }); layer.appendChild(row); }
  }
  layer.hidden=!any;
  paintLaneChips();
}
function paintLaneChips(){
  const layer=document.getElementById("stemChipLayer"); if(!layer || layer.hidden) return;
  layer.querySelectorAll(".slc").forEach(b=>{ const d=decks[+b.dataset.i], s=d && d.stems && d.stems[+b.dataset.k]; if(s) b.classList.toggle("muted", !!(s.mute || s.empty)); });
}
var stemGeomKey = "";
function stemGeomSync(force){
  const rs=laneRects(), key=laneRectCache.key+(railHidden?"|r":"")+"|"+decks.map((d,i)=>stemLive(i)?i:"").join("");
  if(!force && key===stemGeomKey) return;
  stemGeomKey=key;
  for(let i=0;i<panels.length;i++) sizeStemRows(i);
  placeLaneChips();
  if(window.Mixer && Mixer.stemGeom) Mixer.stemGeom();
  const sig=laneSig(); if(rs.length && sig!==lastLaneH){ lastLaneH=sig; markAllDirty(); requestFrame(); }
}
// the mixer's stem rows: where each stem lane of deck i sits inside its row (null = lanes closed or hidden)
window.djStemRows = (i)=>{ const R=laneRects()[i]; return R && R.split && !wavesOnly ? R.stems.map(S=>({ y:S.y-R.y, h:S.h })) : null; };
window.djStemEmpty = (i, k)=>{ const s=stemList(i)[k]; return !!(s && (s.empty || s.idle)); };
function stemLayoutChanged(i){
  syncStemStrip(i);
  if(wavesOnly) resize(); else relayoutNow(false);
  applyDeckFlex(); stemGeomSync(true); requestFrame();
}
// the faders (a group, or a bus the tracks send to) that hold this deck's track(s): each is one stem deck to pick
function stemFadersFor(i, faders){
  const lt=decks[i] && decks[i].liveTrack; if(!lt) return [];
  const mine=new Set(lt.stems ? lt.stems.map(s=>s.idx) : [lt.idx]);
  return (faders||[]).filter(f=>Array.isArray(f.members) && f.members.some(m=>mine.has(m)) && f.deck>=0);
}
function setStemView(i, v){ if(!stemCount(i) || !STEM_VIEWS.includes(v) || v===stemView(i)) return; setStemPref(i, { v, x:v==="split" ? 1 : 0 }); stemLayoutChanged(i); }
function cycleStemView(i){ setStemView(i, STEM_VIEWS[(STEM_VIEWS.indexOf(stemView(i))+1)%STEM_VIEWS.length]); }
function setStemTint(i, on){ if(!stemCount(i)) return; setStemPref(i, { c:on ? 1 : 0 }); applyStemTint(i); paintStemStrip(i); requestFrame(); }
function sendStemDeck(i, n, parent, first, make){
  if(!sock || sock.readyState!==1) return;
  sock.send(JSON.stringify({ t:"stemdeck", index:i, n, ...(parent ? { parent } : {}), ...(Number.isInteger(first) ? { first } : {}), ...(make ? { make:true } : {}) }));
  setStatus(make ? (stemDeckOf(i) ? `Deck ${i+1} changes to ${n} stem tracks...` : `Deck ${i+1} becomes a stem deck: ${n} stem tracks are added and routed into its track...`) : n ? `Deck ${i+1} becomes a stem deck of ${n} tracks${parent ? ` under "${parent}"` : ""}...` : `Deck ${i+1} becomes a plain deck again...`, "hint");
}
// refresh a panel's STATIC content (new clip / colour / cue edit): name, original BPM, accent, minimap, cue buttons
function updateRailStatic(i){
  const rec = panels[i]; if(!rec) return; const d = decks[i];
  syncStemStrip(i);
  if(rec.disarmUnload) rec.disarmUnload();              // a state change (load/unload) resets any in-flight unload confirm
  if(window.Mixer && window.Mixer.setDeckEmpty) window.Mixer.setDeckEmpty(i, !d || d.empty);   // grey the matching mixer strip when this deck has no clip (controls stay live)
  if(!d || d.empty){
    rec.el.classList.add("empty"); rec.el.classList.remove("playing","paused","stopped"); rec.el.style.removeProperty("--accent"); updateSlipBtn(i);
    rec.playState = null;                                  // force the play/state classes to refresh when a clip reloads
    // Empty deck: the full interface, greyed and inert via CSS; stale values from an unloaded clip reset.
    rec.name.textContent = d ? (d.name || `Deck ${i+1}`) : `Deck ${i+1}`; rec.name.title = ""; rec.name.dataset.hint = deckNameHint(d);
    rec.bpm.textContent = "";                              // no BPM shown on an empty deck (cleaner without a gold "0")
    rec.len.textContent = fmtTime(0); rec.rem.textContent = fmtTime(0); rec.rem.classList.remove("rem-warn","rem-crit"); rec.cue.textContent = fmtTime(0);   // zeroed time placeholders in the SAME format a loaded track uses (not dashes)
    if(rec.keyWrap) rec.keyWrap.hidden = true;
    if(rec.wmWrap) rec.wmWrap.hidden = true;
    rec.miniCv.width = rec.miniCv.width;                   // clear the overview canvas (the CSS gives the box a subtle grey fill)
    rec.padMode = "cue";                                   // back to cue so the mode toggle and the placeholders agree
    buildPad(rec, i, d);                                   // renders the 8 dashed cue placeholders (the pad is inert via CSS)
    if(rec.btns.prev) rec.btns.prev.classList.remove("disabled");
    if(rec.btns.next) rec.btns.next.classList.remove("disabled");
    return;
  }
  rec.el.classList.remove("empty");
  rec.el.style.setProperty("--accent", d.color || "#39d0d8");
  rec.el.classList.toggle("unwarped", d.warping===false);    // CSS hook (dim the beat-only controls); also forces the pads off beat modes below
  rec.name.textContent = d.name || `Deck ${i+1}`; rec.name.title = d.name || "";
  rec.name.dataset.hint = d.noAudio ? `No waveform - ${d.reason}${d.hint ? ". " + d.hint : ""}` : deckNameHint(d);   // hover re-surfaces the reason after the status message has gone; else the Live track + the right-click
  if(d.warping===false){                                     // UNWARPED readout where the tempo would be, persistent
    rec.bpm.textContent = "UNWARPED";
    rec.bpm.dataset.hint = "Unwarped track - plays at its natural tempo. Grid, then WARP puts the app's beatgrid on it and makes it mixable.";
    if(rec.padMode==="jump"||rec.padMode==="loop") rec.padMode="cue";
  } else {
    if(d.gainDb!=null && isFinite(d.gainDb)) rec.bpm.dataset.hint = `Auto gain ${d.gainDb>0?"+":""}${d.gainDb} dB - this copy is levelled to the app's target loudness`;
    else delete rec.bpm.dataset.hint;
    if(d.origBpm!=null && isFinite(d.origBpm)){ const s = d.origBpm.toFixed(1); rec.bpm.textContent = s.endsWith(".0") ? s.slice(0,-2) : s; }
    else rec.bpm.textContent = "-";                          // 120.0 -> "120", 120.5 -> "120.5"
  }
  if(rec.wm){                                               // live WARP MODE, only on a track using per-cue modes
    const uses = Object.values(d.hotCues||{}).some(c=>c && c.mode!=null);
    rec.wm.textContent = warpModeName(d.warpMode) || "-"; rec.wmWrap.hidden = !uses;
  }
  if(rec.key) updateKeyChip(i);                             // the key chip: sounding key + shift (KEY SHIFT)
  // LOOP SWITCH readout: only for a brace covering the WHOLE file (nothing is drawn and the track never ends). Sits beside REM.
  if(rec.lpWrap){
    const lp = d.looping!==false && d.lengthBeats>0;
    rec.lpWrap.hidden = !lp;
    if(lp){
      const sig=d.sigNum||4, bars=d.lengthBeats/sig;
      rec.lp.textContent = isShortLoop(d) ? `${bars<1?bars.toFixed(2):Math.round(bars*100)/100} bar${bars===1?"":"s"}` : "whole track";
      rec.lpWrap.dataset.hint = isShortLoop(d)
        ? "Loop is on for this clip in Live: it repeats this region instead of playing on. Hold Shift over the Loop pads and press CLEAR to turn it off."
        : "Loop is on for this clip in Live, over the whole file - it restarts instead of ending, so REM never runs out. Hold Shift over the Loop pads and press CLEAR to play it straight through.";
    } else delete rec.lpWrap.dataset.hint;
  }
  renderMini(rec, d);
  buildPad(rec, i, d);
  if(rec.btns.prev) rec.btns.prev.classList.toggle("disabled", d.hasPrev===false);   // dim prev/next when there's no
  if(rec.btns.next) rec.btns.next.classList.toggle("disabled", d.hasNext===false);   // adjacent clip to load on this track
  updateCueBtn(i);                                                                   // light the headphones if this deck is cued
  updateSlipBtn(i);
}
// cueMode (inferred server-side): "solo" hides the headphone buttons via body.solomode. updateCueBtn lights one deck's button.
let cueMode = "cue";
function applyCueMode(m){ cueMode = m || "cue"; document.body.classList.toggle("solomode", cueMode==="solo"); }
function updateCueBtn(i){ const rec=panels[i], d=decks[i]; if(!rec || !rec.btns.cue) return; rec.btns.cue.classList.toggle("on", !!(d && d.cue)); }
function updateSlipBtn(i){ const rec=panels[i], d=decks[i]; if(rec && rec.slipBtn) rec.slipBtn.classList.toggle("on", !!(d && d.slip)); }
// spectral minimap (same 3-band engine as the main waveform) + faint cue ticks, drawn into the panel's canvas
// Right-click the overview: every minimap flips to the flat colour-map look, independent of the main style. Persisted.
function toggleMiniFlat(){
  miniFlat = !miniFlat;
  try{ uiPrefs.set("miniFlat", miniFlat?"1":"0"); }catch{}
  for(let i=0;i<panels.length;i++) if(panels[i]&&decks[i]&&!decks[i].empty) renderMini(panels[i], decks[i]);
  setStatus(miniFlat ? "Overview: colour-map (flat) - cue sections" : "Overview: matches the waveform style", "hint");
}
function renderMini(rec, d){
  const cv = rec.miniCv, w = RMINI_W, h = Math.round((WaveColors.cfg.miniHeight)||RMINI_H), mid = h/2, amp = (h/2)*0.92;   // canvas height follows the "Overview height" knob; width stays fixed
  cv.width = w*DPR; cv.height = h*DPR; const g = cv.getContext("2d"); g.setTransform(DPR,0,0,DPR,0,0);
  g.clearRect(0,0,w,h);
  const beat0=d.beat0||0, len=d.lengthBeats||1;
  const flat = miniFlat || WaveColors.cfg.colorMode==="track";   // the FLAT colour-map look, from the main style or the right-click override
  if(overviewBands && !flat) for(const b of filledBands(d.hotCues, beat0, len)){   // cue-section tint under the bars, only off the flat look (as on the main wave)
    const x0=Math.max(0,Math.min(1,(b.beat-beat0)/len))*(w-1), x1=Math.max(0,Math.min(1,(b.end-beat0)/len))*(w-1);
    if(x1>x0){ g.fillStyle=hexToRgba(cueColor(b, b.slot), OVERVIEW_BAND_ALPHA); g.fillRect(x0,0,x1-x0,h); }
  }
  const min=d.min, max=d.max, bL=d.bL, bM=d.bM, bH=d.bH, hasBand=!!(bL&&bM&&bH), base=hexToRgb(d.color);
  if(max){ const nb=max.length, C=WaveColors.cfg;
    // Overview DYNAMICS: min/max saturates every column, so aggregate by RMS blended with peak and re-normalize to the loudest column.
    const dyn=C.miniDyn==null?0.82:C.miniDyn, gma=C.miniGamma==null?1:C.miniGamma;
    const disp=new Float32Array(w), aL=new Float32Array(w), aM=new Float32Array(w), aH=new Float32Array(w);
    let mx=1e-6;
    for(let x=0;x<w;x++){
      let i0=Math.floor(x/w*nb), i1=Math.floor((x+1)/w*nb); if(i1<=i0)i1=i0+1; if(i1>nb)i1=nb;
      let peak=0,sumsq=0,n=0,sl=0,sm=0,sh=0;
      for(let k=i0;k<i1;k++){ const a=min[k]/127,bb=max[k]/127,m=Math.max(bb,-a); if(m>peak)peak=m; sumsq+=m*m; n++; if(hasBand){ sl+=bL[k]; sm+=bM[k]; sh+=bH[k]; } }
      const rms=Math.sqrt(sumsq/(n||1)); let v=dyn*rms+(1-dyn)*peak; v=Math.pow(v<0?0:v,gma);
      disp[x]=v; if(v>mx)mx=v; const cnt=n||1; aL[x]=sl/(cnt*255); aM[x]=sm/(cnt*255); aH[x]=sh/(cnt*255);
    }
    const k=1/mx; g.globalAlpha=0.95;
    const ink=flat ? sectionInkBands(d) : null;              // flat overview -> section ink, regardless of the main style
    for(let x=0;x<w;x++){ const a01=disp[x]*k, hh=Math.max(0.5,a01*amp), cb=0.82+0.18*a01;   // HEIGHT shows dynamics; colour brightness stays high (never dims to brown)
      g.fillStyle = flat ? trackColor(ink?inkBaseAt(ink, beat0+(x+0.5)/w*len, base):base, cb) : (hasBand ? freqColor(aL[x],aM[x],aH[x],cb) : energyColor(base, cb));
      g.fillRect(x,mid-hh,1,hh*2); }
    g.globalAlpha=1;
  } else { g.fillStyle="rgba(255,255,255,0.08)"; g.fillRect(2,mid,w-4,1); }
  if(d.loop && !d.loop.exit){ const xi=Math.max(0,Math.min(1,(d.loop.inBeat-beat0)/len))*(w-1), xo=Math.max(0,Math.min(1,(d.loop.inBeat+d.loop.beats-beat0)/len))*(w-1);
    g.fillStyle=LOOP_COL; g.globalAlpha=0.24; g.fillRect(xi,0,Math.max(1,xo-xi),h); g.globalAlpha=1;     // amber loop band on the overview
    g.fillRect(Math.round(xi),0,1,h); g.fillRect(Math.round(xo),0,1,h); }
  if(d.warpBeats && ((panels[d.index] && panels[d.index].padMode==="grid") || WaveColors.cfg.liveMarkers)){   // Live's marker ticks: grid mode / Style toggle only, same rule as the main wave
    g.fillStyle="rgba(210,220,236,0.32)";
    for(const b of d.warpBeats){ const f=(b-beat0)/len; if(f<-1e-6||f>1+1e-6) continue; g.fillRect(Math.round(Math.max(0,Math.min(1,f))*(w-1)),1,1,h-2); } }
  // HOT CUES on the overview: a 2px line in the cue colour CASED IN BLACK (the casing makes it findable on saturated bars). Lines only.
  // Widths are CSS px scaled through box<->canvas (the canvas is 320 wide squeezed into ~250px).
  if(d.hotCues){
    // the box is measured HERE: the cached miniW starts at 200 and a load draws before the observer fills it
    const sx = Math.max(0.5, Math.min(3, w/(rec.mini.clientWidth || rec.miniW || RMINI_W))), core = 2.5*sx, edge = sx;
    for(const slot in d.hotCues){ const e=d.hotCues[slot]; if(!e||!Number.isFinite(e.beat)) continue;
      const f=(e.beat-beat0)/len; if(f<-1e-6||f>1+1e-6) continue;
      const x=Math.max(0,Math.min(1,f))*(w-1);
      g.fillStyle="rgba(0,0,0,0.7)"; g.fillRect(x-core/2-edge, 0, core+2*edge, h);   // dark casing = the contrast the bare tick never had
      g.fillStyle=cueColor(e, slot); g.fillRect(x-core/2, 0, core, h);
    }
  }
}
// The performance pad: 8 slots per rec.padMode. CUE = jump to a hot cue; JUMP = signed BARS (mirrored rows), always quantized;
// LOOP = beat-loop N BARS, instant (tap the active size to exit, another to resize; on a stopped deck an intro loop).
const JUMP_VALUES = [-16,-8,-4,-2,2,4,8,16];                   // signed BARS (back row biggest->smallest, then forward row)
const JUMP_LABELS = ["-16","-8","-4","-2","2","4","8","16"];
const LOOP_BARS   = [0.25,0.5,1,2,4,8,16,32];                  // loop length in BARS
const LOOP_LABELS = ["1/4","1/2","1","2","4","8","16","32"];
const MAX_CUES = 8;
// Shift relabels the LOOP pads CLEAR: a press clears any loop, the clip's own switch included. Tracked on window; blur releases it.
var shiftHeld = false;
function syncLoopClearLabels(){
  for(let i=0;i<panels.length;i++){ const rec=panels[i]; if(!rec || rec.padMode!=="loop" || !rec.grid) continue;
    const kids=rec.grid.children;
    for(let k=0;k<kids.length;k++){ const b=kids[k]; if(b.dataset.label) b.textContent = shiftHeld ? "CLEAR" : b.dataset.label; }
  }
}
window.addEventListener("keydown", e=>{ if(e.key==="Shift" && !shiftHeld){ shiftHeld=true; syncLoopClearLabels(); } });
window.addEventListener("keyup",   e=>{ if(e.key==="Shift" && shiftHeld){ shiftHeld=false; syncLoopClearLabels(); } });
window.addEventListener("blur",    ()=>{ if(shiftHeld){ shiftHeld=false; syncLoopClearLabels(); } });
function buildPad(rec, i, d){
  rec.modeEl.querySelectorAll("button").forEach(b => b.classList.toggle("active", b.dataset.m===rec.padMode));
  // SNAP mode (L preset): .snapmode swaps the pad section for the .dp-snap row (snapshot pads + MORPH, from the mixer module).
  rec.el.classList.toggle("snapmode", rec.padMode==="snap");
  rec.el.classList.toggle("padloop", rec.padMode==="loop");   // the Slip button shows only with the loop pads
  if(rec.snapBtn){
    rec.snapBtn.classList.toggle("on", rec.padMode==="snap");
    rec.snapBtn.dataset.hint = rec.padMode==="snap" ? "Performance snapshots - back to the cue, jump and loop pads"
                                                    : "Performance snapshots - swap the pads for the knob-snapshot pads and the MORPH knob";
  }
  if(rec.gridBtn){
    rec.gridBtn.classList.toggle("on", rec.padMode==="grid");
    rec.gridBtn.dataset.hint = rec.padMode==="grid"
      ? "Grid - close the grid editor. Edits are already saved; Cancel (in the pads) restores instead"
      : "Grid - fix this track's beatgrid. Drag the wave to put a kick under the playhead, tap 1.1.1, set the BPM";
  }
  const grid=rec.grid; grid.innerHTML="";
  if(rec.padMode==="snap") return;                            // the pad grid is hidden; the snapshot row owns the space
  if(!d || d.empty){                                          // empty deck: 8 dashed placeholder slots (inert via CSS)
    for(let k=0;k<MAX_CUES;k++){ const btn=document.createElement("button"); btn.textContent=String(k+1); btn.classList.add("slot-empty"); btn.setAttribute("data-midi", `deck${i+1}.hotcue${k+1}`); grid.appendChild(btn); }
    return;
  }
  if(rec.padMode==="cue"){
    const hc=d.hotCues||{};                                      // 8 FIXED slots: USER cues jump + shift-delete; SERATO cues jump, never removable; empty slots capture the playhead
    for(let k=0;k<MAX_CUES;k++){ const slot=k+1, e=hc[slot];
      const btn=document.createElement("button"); btn.textContent=String(slot);
      btn.setAttribute("data-midi", `deck${i+1}.hotcue${slot}`);   // MIDI-learn target (inert without the MIDI module)
      if(e && Number.isFinite(e.beat)){
        const beat=e.beat, col=cueColor(e, slot);
        btn.classList.add("cue"); btn.style.background=col; btn.style.color="#0a0410";     // solid fill; cue pads always read BLACK (snapshots read white)
        if(e.mode!=null) btn.dataset.mode=warpModeCode(e.mode);   // per-cue WARP MODE badge (CSS ::after); the hint carries the full name
        if(e.loop) btn.dataset.loop=loopLabel(e.loop);            // per-cue LOOP badge (CSS ::before)
        if(e.auto) btn.dataset.auto="";
        if(e.fill) btn.classList.add("band-on");                                                  // section tint is on -> left half shows a filled square
        const nm = e.name ? ` “${e.name}”` : "";   // the name (set by double-clicking the on-wave chip) surfaces in the tooltip; the pad stays just a number
        const del = e.src==="serato" ? "hide (file untouched)" : "delete";
        btn.dataset.hint = `Cue ${slot}${nm}${e.loop?" - loops "+loopLabel(e.loop)+" bar"+(e.loop===1?"":"s")+(e.auto?", also when reached":""):""}${e.mode!=null?" - "+warpModeName(e.mode):""} - click to jump; shift-click left half to ${e.fill?"clear":"colour"} the section, right half to ${del}`;
        // Shift splits the pad: LEFT half toggles the section tint, RIGHT half deletes/hides the cue.
        onPress(btn, (ev)=>{ if(ev.shiftKey){ if(ev.offsetX < btn.clientWidth/2) sendSetCueFill(i,slot,!e.fill); else sendClearCue(i,slot); } else onCueDown(i,slot,beat,btn,ev); });
        btn.oncontextmenu=(ev)=>{ ev.preventDefault(); const r=btn.getBoundingClientRect(); openCueMenu({ i, slot, x:r.left, y:r.bottom }); };   // right-click = the full cue editor (colour / rename / fill / delete)
      } else { btn.classList.add("slot-empty"); btn.dataset.hint=`Cue ${slot} - click to set at the playhead`;
        onPress(btn, ()=>setCueAtPlayhead(i,slot)); }
      grid.appendChild(btn); }
  } else if(rec.padMode==="jump"){
    for(let k=0;k<JUMP_VALUES.length;k++){ const bars=JUMP_VALUES[k], btn=document.createElement("button");
      btn.textContent=JUMP_LABELS[k]; btn.dataset.hint=`Jump - ${bars>0?"forward":"back"} ${Math.abs(bars)} bar${Math.abs(bars)===1?"":"s"}`;
      btn.setAttribute("data-midi", `deck${i+1}.jump.${bars>0?"fwd":"back"}`); btn.setAttribute("data-midi-opts", JSON.stringify({bars:Math.abs(bars)}));   // MIDI-learn target + its size
      onPress(btn, ()=>onJump(i, bars, btn)); grid.appendChild(btn); }
  } else if(rec.padMode==="grid"){
    buildGridPad(rec, i, d, grid);
  } else { // loop
    for(let k=0;k<LOOP_BARS.length;k++){ const bars=LOOP_BARS[k], btn=document.createElement("button");
      btn.dataset.label=LOOP_LABELS[k];                        // the resting label; syncLoopClearLabels swaps CLEAR in while Shift is down
      btn.textContent=shiftHeld ? "CLEAR" : LOOP_LABELS[k];
      btn.classList.add("loop");
      btn.dataset.hint=`Loop - ${LOOP_LABELS[k]} bar${bars===1?"":"s"}, tap again to exit. While it runs, its ends move the loop a beat back or forward (the music plays on). Hold Shift: CLEAR - exit and turn the track's own loop off too`;
      if(d.loop && Math.abs(d.loop.bars-bars)<1e-6) btn.classList.add("on");
      btn.setAttribute("data-midi", `deck${i+1}.loop.set`); btn.setAttribute("data-midi-opts", JSON.stringify({bars}));   // MIDI-learn target + its size
      onPress(btn, (ev)=>{ if(ev && ev.shiftKey){ sendLoop(i, 0, true); return; }
        const z=loopTrimZone(btn, ev, i); if(z){ sendLoopMove(i, z); flashBtn(btn); return; }   // the lit pad's ends: the loop a beat back / forward
        onLoop(i, bars, btn); }); grid.appendChild(btn); }
  }
}
// GRID pads, the beatgrid editor (edits save as they happen):
//   [ 1.1.1 ] [ BPM ] [ Align ]  [ OK ]      BPM drags whole BPM (Shift = 0.01), double-click types one. ALIGN = the
//   [ x2 ]    [ /2 ]  [ UNWARP ] [ CANCEL ]  second grid point. The warp pad says what it DOES. Undo = Cmd/Ctrl+Z.
// CANCEL restores the grid the editor opened with. Every change previews on the overlay at once; the write lands ~1 s later.
function buildGridPad(rec, i, d, grid){
  const st = d.grid && d.grid.st;                              // stored-grid status: ok / differs / proposed / null
  const unw = d.warping===false;                               // UNWARPED: only WARP (and OK) stay live
  const mk = (label, hint, cls, live) => { const b=document.createElement("button"); b.innerHTML=label; b.dataset.hint=hint; if(cls) b.className=cls; if(unw && !live){ b.disabled=true; b.dataset.hint="Unwarped track - press WARP first. " + hint; } grid.appendChild(b); return b; };
  const bpmNow = () => (decks[i] && decks[i].origBpm) || 0;
  const refusePlaying = () => { if(!playing[i]) return false; setStatus(gridErrText("playing"), "error"); return true; };   // parked-only ops: say so BEFORE a preview can show and then snap back
  const sendBpm = (from, to) => { if(refusePlaying()) return; setGridPreviewBpm(i, from, to); sendGrid({ t:"grid.bpm", index:i, bpm:Math.round(to*100)/100 }); };
  const b111 = mk("1.1.1", "Make the playhead the downbeat - drag the wave so a kick sits under the red line first, then tap. Bars renumber from here", "gridPad");
  onPress(b111, ()=>{ if(refusePlaying()) return;
    const p=deckCur(i, performance.now()); setGridPreviewShift(i, -p);   // preview from the local playhead; the SERVER resolves the real position
    sendGrid({ t:"grid.origin", index:i }); });
  // BPM scrub: whole-BPM detents, Shift = 0.01; previews live, commits on release. Pivot = beat 0.
  const bBpm = mk(bpmNow() ? bpmNow().toFixed(2) : "-", "Grid BPM - drag in whole BPM (Shift = 0.01 steps), double-click to type one. The grid pivots around the 1.1.1 downbeat", "gridPad gridBpm" + (st ? " grid-" + st : ""));
  bBpm.addEventListener("pointerdown", (e) => {
    if(document.body.classList.contains("midi-learn")) return;
    e.preventDefault(); e.stopPropagation();
    if(refusePlaying()) return;
    const base=bpmNow(); if(!base) return;
    const PX_PER_BPM=7;                                        // whole-BPM detent travel
    let prevX=e.clientX, prevY=e.clientY, acc=0, v=base;
    const move=(ev)=>{
      const dpx=(ev.clientX-prevX)+(prevY-ev.clientY); prevX=ev.clientX; prevY=ev.clientY;   // 2-axis: right and up both raise
      if(ev.shiftKey){ v+=dpx*0.01; }                          // fine: 0.01 BPM per px
      else { acc+=dpx; const steps=Math.trunc(acc/PX_PER_BPM); if(steps){ acc-=steps*PX_PER_BPM; v=Math.round(v)+steps; } }   // detents: land ON integers
      v=Math.max(40, Math.min(300, Math.round(v*100)/100));
      bBpm.textContent=v.toFixed(2);
      setGridPreviewBpm(i, base, v);                           // the lines re-space NOW; the write follows on release
    };
    const up=()=>{ window.removeEventListener("pointermove",move); window.removeEventListener("pointerup",up);
      if(Math.abs(v-base)>1e-9) sendGrid({ t:"grid.bpm", index:i, bpm:v }); else clearGridPreview(i); };
    window.addEventListener("pointermove",move); window.addEventListener("pointerup",up);
  });
  // double-click = type a BPM; Enter or click-away sets it, Escape keeps the grid
  bBpm.addEventListener("dblclick", () => {
    if(refusePlaying()) return;
    const base=bpmNow(); if(!base || !bBpm.isConnected) return;
    const inp=document.createElement("input"); inp.type="text"; inp.inputMode="decimal"; inp.className="gridBpmEdit"; inp.value=base.toFixed(2);
    inp.style.width=bBpm.offsetWidth+"px"; inp.style.height=bBpm.offsetHeight+"px";
    bBpm.replaceWith(inp); inp.focus(); inp.select();
    let done=false;
    const finish=(commit)=>{ if(done) return; done=true;
      const v=Math.round(parseFloat(inp.value.replace(",","."))*100)/100;
      if(inp.isConnected) inp.replaceWith(bBpm);
      if(!commit || !isFinite(v) || Math.abs(v-base)<1e-9) return;
      if(v<40 || v>300){ setStatus("BPM must be between 40 and 300", "error"); return; }
      bBpm.textContent=v.toFixed(2); sendBpm(base, v); };
    inp.addEventListener("keydown", (e)=>{ e.stopPropagation(); if(e.key==="Enter") finish(true); else if(e.key==="Escape") finish(false); });
    inp.maxLength=6;
    inp.addEventListener("input", ()=>{ const s=inp.value.replace(/,/g,".").replace(/[^0-9.]/g,"").replace(/(\..*)\./g,"$1"); if(s!==inp.value) inp.value=s; });   // digits and one decimal point
    inp.addEventListener("pointerdown", (e)=>e.stopPropagation());
    inp.addEventListener("blur", ()=>finish(true));
  });
  // ALIGN: park on a clear beat far from the downbeat and tap; the server re-derives the BPM (grid.align). No preview.
  const bAlign = mk("Align", "Align - the second grid point: park on a clear beat far from 1.1.1 and tap; the exact BPM derives from the distance (the downbeat stays put). If the tempo started far off, align once mid-track, then again at the end", "gridPad");
  onPress(bAlign, ()=>{ if(refusePlaying()) return;
    sendGrid({ t:"grid.align", index:i });
    setStatus("Aligning - deriving the exact BPM from the downbeat to this beat...", "hint"); });
  const bOk = mk("OK", "OK - close the grid editor (every edit is already saved for this track)", "gridPad gridOk", true);
  onPress(bOk, ()=>{ setGridMode(i, false); setStatus("Grid kept - it re-applies whenever this track comes back.", "hint"); });
  const bX2 = mk("x2", "Grid BPM x2 - fix a half-time detection", "gridPad");
  onPress(bX2, ()=>{ const b=bpmNow(); if(b && b*2<=300) sendBpm(b, b*2); });
  const bH = mk("/2", "Grid BPM /2 - fix a double-time detection", "gridPad");
  onPress(bH, ()=>{ const b=bpmNow(); if(b && b/2>=40) sendBpm(b, b/2); });
  // The pad says WHAT IT DOES, not the clip's state; an unwarped deck shows UNWARPED in the tempo slot.
  const bWarp = mk(unw ? "WARP" : "UNWARP", unw ? "Warp - put the app's beatgrid on this track (the saved grid, else a fresh detection) and make it mixable; the Never auto-warp mark on its Library row is cleared"
                             : "Unwarp - play the file at its natural tempo with no beatgrid; the Library row is marked Never auto-warp so every later load plays it as it is. Press WARP again to put the grid back. Right-click: use the saved grid. Undo a grid change with Cmd/Ctrl+Z",
                    "gridPad gridWarp", true);
  onPress(bWarp, ()=>{ if(refusePlaying()) return; sendGrid({ t:"deck.warp", index:i, on: unw }); setStatus(unw ? "Warping - putting the beatgrid on this deck's copy..." : "Unwarping this deck's copy...", "hint"); });
  bWarp.addEventListener("contextmenu", (e)=>{ e.preventDefault(); e.stopPropagation(); if(unw) return;
    openPadMenu(e.clientX, e.clientY, [{ label:"Use saved grid", hint:"Use saved grid - re-apply the grid saved for this file (this copy differs from it)", disabled: !(st==="differs" || st==="ok"), onClick: ()=>{ if(refusePlaying()) return; sendGrid({ t:"grid.usestored", index:i }); } }]); });
  const bCancel = mk("CANCEL", "Cancel - restore the grid this editor opened with and close", "gridPad gridCancel");   // directly UNDER the green OK; dimmed on an unwarped deck
  onPress(bCancel, ()=>{ if(refusePlaying()) return; sendGrid({ t:"grid.cancel", index:i }); setGridMode(i, false); setStatus("Grid restored to where this session started.", "hint"); });
}
// LOOP TRIM: the lit loop pad's end zones (CSS: .loop.on::before / ::after, the same width) move the running loop a beat; the head plays on.
// -1 / +1 beat, or 0 when the press is not on a zone (pad not lit, deck parked, or the middle = exit as ever).
const LOOP_TRIM_ZONE = (w) => Math.min(w*0.2, 22);
function loopTrimZone(btn, ev, i){
  const d=decks[i]; if(!btn.classList.contains("on") || !d || !d.loop || !playing[i] || !ev) return 0;
  const w=btn.clientWidth, x=ev.clientX-btn.getBoundingClientRect().left, z=LOOP_TRIM_ZONE(w);
  return x<z ? -1 : x>w-z ? 1 : 0;
}
function sendLoopMove(i, beats){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"loopmove", index:i, delta:beats })); }   // the running loop's brace by `beats`; the head plays on
function sendLoop(i, bars, clear){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"loop", index:i, bars, ...(clear ? { clear:true } : {}) })); }   // clear = CLEAR (Shift): also turns the clip's own Loop switch off, and it sticks
function flashBtn(b){ if(b && b.animate) try{ b.animate([{opacity:.4},{opacity:1}],{duration:170,easing:"ease-out"}); }catch(e){} }
// BEAT JUMP, signed BARS: playing -> server relocate; not playing -> move pausedBeat by bars, quantized.
function onJump(i, bars, btn){
  const d=decks[i]; if(!d || d.empty) return;
  const sig=d.sigNum||4, beats=bars*sig, now=performance.now();
  if(playing[i] && d.loop){
    // SLIDE the active loop +-bars: the server moves it on a launch line; the playhead and bracket follow its {t:"loop"}. Same clamp as the server.
    const loopBeats=d.loop.beats||(d.loop.bars*sig), b0=d.beat0||0, len=d.lengthBeats||1, oldIn=d.loop.inBeat||0;
    const slid=Math.max(Math.min(0,b0), Math.min(b0+len-loopBeats, oldIn+beats)) - oldIn;   // clip can start before 1.1.1 (negative b0): same clamp as the server's slideLoop
    if(Math.abs(slid)>1e-6) sendJump(i, slid);
    flashBtn(btn);
  } else if(playing[i]){
    // Relative move by whole bars from the LIVE position (keeps the in-bar phase), clamped to the clip ends.
    const cur=deckCur(i,now), b0=d.beat0||0, len=d.lengthBeats||1;
    const delta=Math.max(b0, Math.min(b0+len, cur+beats)) - cur;
    if(Math.abs(delta)>1e-6) sendJump(i, delta);                           // the server arms the fill to the line (or, SNAP None, echoes the move as a nudge)
    flashBtn(btn);
  } else {
    const old=(d.pausedBeat!=null?d.pausedBeat:(d.startBeat!=null?d.startBeat:0));
    const nb=targetForDrag(d, old+beats, true);                            // quantize + clamp/wrap into the clip
    if(Math.abs(nb-old)>1e-6){ d.pausedBeat=nb; sendSetPause(i, nb); glide[i]={delta:old-nb, t0:now}; }  // glide the parked needle to the new cue (transient, no Live write)
    flashBtn(btn);
  }
  requestFrame();
}
// LOOP, instant, N BARS: the active size exits, a new size sets/resizes. Bracket + pad state come from the server's {t:"loop"}.
function onLoop(i, bars, btn){
  const d=decks[i]; if(!d || d.empty) return;
  if(d.loop && Math.abs(d.loop.bars-bars)<1e-6){ const leaving=!!d.loop.exit; sendLoop(i, 0); if(!leaving) armTxn(i, btn, "loop"); }   // tap the active size again -> exit, the pad pulses until the loop ends; tapped while it waits -> the server keeps the loop
  else sendLoop(i, bars);                                                  // set / resize (instant; a resize while a slip exit waits drops the exit)
}
// keep the loop pad's .on in sync (updateRail per frame + {t:"loop"}); class toggle only.
function syncLoopButtons(i){
  const rec=panels[i], d=decks[i]; if(!rec || !d || rec.padMode!=="loop") return;
  const grid=rec.grid;
  for(let k=0;k<grid.childElementCount && k<LOOP_BARS.length;k++)
    grid.children[k].classList.toggle("on", !!(d.loop && Math.abs(d.loop.bars-LOOP_BARS[k])<1e-6));   // lit until the loop has ended (an exit waiting pulses)
}
// per-frame (painted frames only): minimap playhead via CSS transform + play/pause icon + panel playing/stopped state
function updateRail(t){
  if(railHidden) return;                                     // sidebar slid away -> skip (canvas still renders full-width)
  for(let i=0;i<panels.length;i++){
    const rec=panels[i], d=decks[i]; if(!rec || !d || d.empty) continue;
    const cur=deckCur(i,t), beat0=d.beat0||0, len=d.lengthBeats||1;
    let frac = d.looping!==false ? ((((cur-beat0)%len)+len)%len)/len : (cur-beat0)/len; if(frac<0)frac=0; if(frac>1)frac=1;
    const mw = (drag && drag.type==="mini" && drag.i===i && drag.miniRect) ? drag.miniRect.width : rec.miniW;  // during a mini drag use the drag's own measured width so the needle exactly tracks the cursor
    rec.ph.style.transform = `translateX(${(frac*mw).toFixed(1)}px)`;
    const pl=!!playing[i], paused=!pl && d.pausedBeat!=null;   // playing / paused (frozen mid-clip) / stopped (at start)
    const prev = pl && deckPreviewing(i) && previewVisible(i);   // an UN-LATCHED cue preview parks on release: keep showing Play. Age-gated, or a tap flickers the glyph
    const st = prev ? "previewing" : (pl ? "playing" : (paused ? "paused" : "stopped"));
    if(rec.playState!==st){ rec.playState=st; rec.btns.play.innerHTML=icon(pl && !prev ? "pause" : "play");
      rec.el.classList.toggle("playing",pl); rec.el.classList.toggle("paused",paused); rec.el.classList.toggle("stopped",!pl&&!paused); }
    if(rec.padMode==="loop") syncLoopButtons(i);                            // keep the active-loop pad solid in sync with the live loop state
  }
}
// few-Hz: time counters (len total / rem to clip end / next cue) + highlight the upcoming cue button
function updateRailText(){
  if(railHidden) return;                                     // sidebar hidden -> skip the per-deck time counters
  const t=performance.now(), tempo=live.tempo||120;
  const setT=(el,s)=>{ if(el.textContent!==s) el.textContent=s; };   // gate on change: skip the DOM write when nothing moved
  for(let i=0;i<panels.length;i++){
    const rec=panels[i], d=decks[i]; if(!rec || !d || d.empty) continue;
    const cur=deckCur(i,t), beat0=d.beat0||0, len=d.lengthBeats||1;
    const spbEff = d.warping===false ? 1 : 60/tempo;         // UNWARPED "beats" ARE seconds: never scale by tempo
    setT(rec.len, fmtTime(len*spbEff));
    const pos = d.looping!==false ? ((((cur-beat0)%len)+len)%len) : (cur-beat0);
    const remSec = Math.max(0,len-pos)*spbEff;
    setT(rec.rem, fmtTime(remSec));
    // A deck CYCLING a region under 32 bars is not running out: keep REM default-coloured.
    const sig=d.sigNum||4, loopBars = d.loop ? d.loop.bars : (d.looping!==false ? len/sig : null);
    const shortLoop = loopBars!=null && loopBars < 32;
    const lit = !!playing[i] && !shortLoop;                      // only warn while PLAYING toward a real end (not parked, not cycling a short loop)
    rec.rem.classList.toggle("rem-crit", lit && remSec < 30);    // < 30s left -> red
    rec.rem.classList.toggle("rem-warn", lit && remSec >= 30 && remSec < 60);   // < 1 min left -> yellow
    const cb = beatsToNextMarker(d, cur); setT(rec.cue, cb==null ? "-" : fmtTime(cb*spbEff));
  }
}
// ---- rail actions -> server ----
function onTransport(i, a){
  if(!sock || sock.readyState!==1) return;
  const rec=panels[i], send=o=>sock.send(JSON.stringify(o));
  if(a==="play"){                                          // the play button is a play/pause toggle
    if(playing[i] && deckPreviewing(i)){ send({t:"play",index:i}); }                         // Play during a cue preview = the CUP latch
    else if(playing[i]){ send({t:"pause",index:i}); armTxn(i, rec&&rec.btns.play, "stop"); } // playing -> PAUSE (plays to quant, then freezes)
    else { send({t:"play",index:i}); armTxn(i, rec&&rec.btns.play, "launch"); }              // stopped/paused -> PLAY / RESUME (waits for launch quant)
  } else if(a==="stop"){
    send({t:"stop",index:i});
    if(playing[i]) armTxn(i, rec&&rec.btns.stop, "stop");                                     // playing -> STOP (plays to quant, then jumps to start)
    else { const d=decks[i]; if(d) d.pausedBeat=null; clearTxn(i); glide[i]=null; requestFrame(); }  // already stopped/paused -> jump to start now
  } else if(a==="prev" || a==="next"){
    send({t:"nav",index:i,dir:a==="prev"?-1:1});
    if(playing[i]) armTxn(i, rec&&rec.btns[a], "launch");                                     // playing -> launches the next/prev track (pulse); stopped -> instant load
  } else if(a==="cue"){                                       // headphones: toggle this deck's cue/PFL send (Live's per-track Solo)
    const d=decks[i]; if(!d || d.empty) return;
    const on=!d.cue; d.cue=on; send({t:"cue",index:i,on}); updateCueBtn(i);                   // optimistic; the server echoes the confirmed state via {t:"cue"}
  }
}
// Transport CUE (the server decides): TAP playing = quantized stop back to the cue; HOLD playing = play from the cue while held;
// HOLD parked = preview. Releasing over Play keeps it playing. Release tracking as the cue pads.
function wireCue(i, btn){
  onPress(btn, (ev)=>{
    const d=decks[i]; if(!d || d.empty) return;
    if(!sock || sock.readyState!==1) return;
    sock.send(JSON.stringify({ t:"cuedown", index:i }));
    // ARMED: parked -> a launch; playing -> a "seek" back to the cue. Never a stop here (releaseCueHold arms that), or the button pulses to its failsafe.
    armTxn(i, btn, playing[i] ? "seek" : "launch");
    trackCueHold(i, ev, btn, true);                   // every CUE hold previews (parked preview / playing relaunch) -> Play is the latch drop target
    requestFrame();
  });
}
// Right-click a transport control: which controls the deck panels show (the Library's column menu). Show/hide only, app-wide, live.
let dpMenu=null;
function closeDpMenu(){ if(!dpMenu) return; dpMenu.el.remove(); if(dpMenu.detach) dpMenu.detach(); dpMenu=null; }
function openDeckCtrlMenu(x, y){
  closeDpMenu();
  const el=document.createElement("div"); el.className="dpMenu";
  const head=document.createElement("div"); head.className="dpMenuItem header"; head.textContent="Show on every deck"; el.appendChild(head);
  for(const c of DECK_CTRLS){
    const on=ctrlShown(c.a);
    // Headphone Cue exists only in Live's Cue mode: the row says so, and the toggle stays live.
    const na = c.needsCueMode && cueMode==="solo";
    const it=document.createElement("div");
    it.className="dpMenuItem"+(c.pinned?" disabled":"");
    it.innerHTML='<span class="dpMenuChk"></span><span class="dpMenuLbl"></span>';
    it.querySelector(".dpMenuLbl").textContent = c.label + (na ? "  (not available)" : "");
    const chk=it.querySelector(".dpMenuChk"); if(on) chk.innerHTML=ICON_CHECK;
    it.dataset.hint = na ? "Live's mixer is in Solo mode - switch it to Cue mode and this button appears." : c.hint;
    if(!c.pinned) it.addEventListener("click", ()=>{ setCtrlShown(c.a, !on); closeDpMenu(); });
    el.appendChild(it);
  }
  document.body.appendChild(el);
  const mw=el.offsetWidth, mh=el.offsetHeight;                          // clamp on-screen; flip up if it would overflow the bottom
  el.style.left=Math.max(6, Math.min(x, window.innerWidth-mw-6))+"px";
  el.style.top=((y+mh+6>window.innerHeight) ? Math.max(6, y-mh-6) : y+6)+"px";
  dpMenu={ el, detach:window.djPopoverDismiss(el, closeDpMenu) };       // outside-press + Escape + blur/resize dismiss (shared helper)
}
// ---- KEY SHIFT: the key chip (docs/key-shift.md 5) ----
// The chip shows the sounding key (file key + clip pitch + shift). Click (sync) / drag / Shift-drag / right-click.
const KEY_STEP_PX=22, KEY_CENT_PX=2;
let keyScrub=null;                                            // { i, cents } while a key chip drag is held
function sendKeyMsg(o){ if(sock && sock.readyState===1) sock.send(JSON.stringify(o)); }
function keyShiftOf(i){ const d=decks[i]; return (keyScrub && keyScrub.i===i) ? keyScrub.cents : ((d && d.shiftCents) || 0); }
function keyRefusalHint(why){
  if(why==="unwarped") return "Key shift is off - this track is unwarped, so Live would resample it and change its speed. Grid, then WARP makes it shiftable";
  if(why==="repitch") return "Key shift is paused - this section plays in Re-Pitch, where Live ignores the transpose. A shift already set sounds again when the playhead leaves it";
  return "";
}
function keyChipHint(d, why){
  const KS=window.KeyShift, base=d.baseCents||0, parts=[];
  if(why) parts.push(keyRefusalHint(why));
  else {
    parts.push("Key - click to sync with another deck (click again to undo), drag up or down to shift by semitones, Shift+drag for cents; right-click for the choices");
    if(!d.key) parts.push("No key is known for this track, so sync has nothing to work from");
    const mode=warpModeName(d.warpMode);
    if(d.warpMode!=null && d.warpMode!==6 && mode) parts.push(`This clip plays in ${mode} - Complex Pro keeps a shifted track cleanest`);
  }
  if(base) parts.push(`The clip itself is transposed ${KS.shiftLabel(base)} in Live - right-click for the file's own pitch`);
  if(Object.values(d.hotCues||{}).some(c=>c && c.mode===KS.REPITCH)) parts.push("A shift does not sound in this track's Re-Pitch sections");
  return parts.join(". ");
}
function updateKeyChip(i){
  const rec=panels[i], d=decks[i]; if(!rec || !rec.key || !rec.keyV) return;
  if(!d || d.empty || (d.noAudio && !d.key)){ rec.keyWrap.hidden=true; return; }
  const KS=window.KeyShift, shift=keyShiftOf(i), base=d.baseCents||0;
  const snd=d.key ? KS.soundingKey(d.key, base+shift) : null;
  rec.keyV.textContent=snd || "--";
  rec.keyV.style.color=snd ? KS.camelotColor(snd) : "";
  rec.keySh.textContent=KS.shiftLabel(base+shift);           // the clip's TOTAL transpose, so a track pitched in Live reads "+2" on load
  const why=d.noAudio ? "empty" : KS.shiftRefusal(d);
  rec.key.classList.toggle("off", !!why); rec.key.classList.toggle("nokey", !snd);
  rec.key.classList.toggle("insync", !!((base+shift) && snd && decks.some((o,j)=> j!==i && o && !o.empty && o.key && playing[j] && KS.keyCompatible(snd, KS.soundingKey(o.key, (o.baseCents||0)+(o.shiftCents||0))))));   // the suffix lights while the shift lands compatible with a playing deck
  if(d.noAudio) delete rec.key.dataset.hint; else rec.key.dataset.hint=keyChipHint(d, why);
  rec.keyWrap.hidden=false;
}
function wireKeyChip(i, rec){
  const el=rec.key; if(!el) return;
  let sx=0, sy=0, anchor=0, fine=false, lastSent=0, lastT=0, trail=null, moved=false;
  const send=c=>{ sendKeyMsg({ t:"keyshift", index:i, cents:c }); lastSent=c; lastT=performance.now(); };
  const onMove=e=>{
    if(!keyScrub || keyScrub.i!==i) return;
    if(e.shiftKey!==fine){ anchor=keyScrub.cents; sx=e.clientX; sy=e.clientY; fine=e.shiftKey; }   // re-anchor on a Shift change
    const px=(e.clientX-sx)+(sy-e.clientY);
    if(!moved && Math.abs(e.clientX-sx)<4 && Math.abs(e.clientY-sy)<4) return;   // under the click threshold: a release here is a CLICK (sync)
    moved=true;
    const c=window.KeyShift.clampShift(fine ? anchor+Math.round(px/KEY_CENT_PX) : anchor+Math.round(px/KEY_STEP_PX)*100);
    if(c===keyScrub.cents) return;
    keyScrub.cents=c; updateKeyChip(i);
    clearTimeout(trail);
    if(performance.now()-lastT>=40) send(c);
    else trail=setTimeout(()=>{ if(keyScrub && keyScrub.i===i && keyScrub.cents!==lastSent) send(keyScrub.cents); }, 40);
  };
  const onUp=()=>{
    window.removeEventListener("pointermove",onMove); window.removeEventListener("pointerup",onUp); window.removeEventListener("pointercancel",onUp);
    el.classList.remove("scrubbing"); clearTimeout(trail);
    if(!keyScrub || keyScrub.i!==i) return;
    const c=keyScrub.cents, d=decks[i]; keyScrub=null;
    if(!moved){ sendKeyMsg({ t:"keysync", index:i, toggle:true }); updateKeyChip(i); return; }   // a click: sync, or undo the sync it sits on
    if(c!==lastSent) send(c);
    if(d) d.shiftCents=c;
    updateKeyChip(i);
  };
  el.addEventListener("pointerdown", e=>{
    if(e.button!==0) return;
    if(document.body.classList.contains("midi-learn")) return;                                  // in MIDI map mode a click maps, never shifts
    const d=decks[i]; if(!d || d.empty || d.noAudio) return;
    const why=window.KeyShift.shiftRefusal(d); if(why){ setStatus(keyRefusalHint(why), "hint"); return; }
    e.preventDefault();
    keyScrub={ i, cents:d.shiftCents||0 }; anchor=lastSent=keyScrub.cents; lastT=0; sx=e.clientX; sy=e.clientY; fine=e.shiftKey; moved=false;
    el.classList.add("scrubbing");
    window.addEventListener("pointermove",onMove); window.addEventListener("pointerup",onUp); window.addEventListener("pointercancel",onUp);
  });
  el.addEventListener("contextmenu", e=>{
    e.preventDefault(); e.stopPropagation();
    if(document.body.classList.contains("midi-learn")) return;
    openKeyMenu(i, e.clientX, e.clientY);
  });
}
function openKeyMenu(i, x, y){
  const d=decks[i]; if(!d || d.empty || d.noAudio) return;
  const KS=window.KeyShift, why=KS.shiftRefusal(d), shift=d.shiftCents||0, base=d.baseCents||0, items=[];
  const sg=n=>(n>0 ? "+"+n : String(n));
  const own=d.key ? KS.soundingKey(d.key, base) : null, shown=Math.min(decks.length, shownDecks()||decks.length);
  if(own) for(let j=0;j<shown;j++){
    const o=decks[j]; if(j===i || !o || o.empty || o.noAudio || !o.key) continue;
    const ref=KS.soundingKey(o.key, (o.baseCents||0)+(o.shiftCents||0));
    for(const c of KS.syncCandidates(own, ref)){
      const on=shift===c.semis*100;
      items.push({ label:`Match deck ${j+1} (${ref}): ${sg(c.semis)} -> ${c.key}, ${c.rel}${on?" (now)":""}`,
        hint:`Shift this deck ${sg(c.semis)} semitone${Math.abs(c.semis)===1?"":"s"} so it plays in ${c.key}, ${c.rel==="same key" ? "the same key as" : "the "+c.rel+" of"} deck ${j+1}`,
        disabled: on || (!!why && c.semis!==0), onClick:()=>sendKeyMsg({ t:"keyshift", index:i, cents:c.semis*100 }) });
    }
  }
  items.push({ label:"Reset", hint:"Reset - back to the clip's own pitch", disabled:!shift, onClick:()=>sendKeyMsg({ t:"keyreset", index:i }) });
  if(base) items.push({ label:`File's own pitch (the clip is ${KS.shiftLabel(base)})`, hint:"File's own pitch - cancel the transpose set on this clip in Live, for this session",
    disabled: !!why || shift===-base || Math.abs(base)>KS.SEMI_CAP*100, onClick:()=>sendKeyMsg({ t:"keyshift", index:i, cents:-base }) });
  if(d.warping!==false && d.file && d.warpMode!=null && d.warpMode!==6)
    items.push({ label:"Warp in Complex Pro", hint:"Warp in Complex Pro - the warp mode that keeps a shifted track cleanest (the Library's same action)", onClick:()=>sendKeyMsg({ t:"grid.promode", files:[d.file] }) });
  openPadMenu(x, y, items);
}
// Right-click menu on a pad (the WARP pad's "Use saved grid"), in the deck menu's look.
function openPadMenu(x, y, items){
  closeDpMenu();
  const el=document.createElement("div"); el.className="dpMenu";
  for(const it of items){
    const d=document.createElement("div"); d.className="dpMenuItem" + (it.disabled ? " disabled" : "");
    d.innerHTML='<span class="dpMenuChk"></span><span class="dpMenuLbl"></span>'; d.querySelector(".dpMenuLbl").textContent=it.label; d.dataset.hint=it.hint||"";
    if(!it.disabled) d.addEventListener("click", ()=>{ closeDpMenu(); it.onClick(); });
    el.appendChild(d);
  }
  document.body.appendChild(el);
  const mw=el.offsetWidth, mh=el.offsetHeight;
  el.style.left=Math.max(6, Math.min(x, window.innerWidth-mw-6))+"px";
  el.style.top=((y+mh+6>window.innerHeight) ? Math.max(6, y-mh-6) : y+6)+"px";
  dpMenu={ el, detach:window.djPopoverDismiss(el, closeDpMenu) };
}
// grid.undo: step the OPEN grid editor back one change; only this window knows whose editor is open.
function gridUndoOpen(){
  const i = panels.findIndex(p => p && p.padMode==="grid");
  if(i < 0){ setStatus("Open a deck's grid editor first (Grid) - Undo steps back its last grid change.", "error"); return; }
  if(playing[i]){ setStatus(gridErrText("playing"), "error"); return; }
  if(decks[i] && decks[i].warping===false){ setStatus(gridErrText("unwarped"), "error"); return; }
  sendGrid({ t:"grid.revert", index:i });
}
// The deck NAME's hover hint: which Live track the deck follows, and that right-click changes it.
function deckNameHint(d){
  const lt = d && d.liveTrack;
  return (lt && lt.name ? `Live track: ${lt.name} - ` : "") + "right-click to choose which Live track this deck follows";
}
// Right-click the deck name: pick the Live AUDIO track this slot follows. A track another deck holds SWAPS. Live's audio is never touched.
function sendDeckTrack(i, track){ if(sock && sock.readyState===1) sock.send(JSON.stringify({ t:"decktrack", index:i, track })); }
async function openDeckTrackMenu(i, x, y){
  closeDpMenu();
  let tracks=[], faders=[];
  try { const j=await (await fetch("/api/tracks",{cache:"no-store"})).json(); tracks=j.tracks || []; faders=j.faders || []; } catch { tracks=[]; }
  if(dpMenu) return;                                                     // another menu opened while we fetched
  const el=document.createElement("div"); el.className="dpMenu";
  const item=(label, note, hint, on, click)=>{ const it=document.createElement("div"); it.className="dpMenuItem"+(on?" cur":"");
    it.innerHTML='<span class="dpMenuChk"></span><span class="dpMenuLbl"></span><span class="dpMenuNote"></span>';
    it.querySelector(".dpMenuLbl").textContent=label; it.querySelector(".dpMenuNote").textContent=note||"";
    if(on) it.querySelector(".dpMenuChk").innerHTML=ICON_CHECK; it.dataset.hint=hint;
    if(click) it.addEventListener("click", ()=>{ closeDpMenu(); click(); }); el.appendChild(it); return it; };
  const header=(t)=>{ const h=document.createElement("div"); h.className="dpMenuItem header"; h.textContent=t; el.appendChild(h); };
  header(`Live track for deck ${i+1}`);
  if(!tracks.length){ const it=document.createElement("div"); it.className="dpMenuItem disabled"; it.textContent="No audio tracks in this set"; el.appendChild(it); }
  // a stem deck goes by its fader's name (the bus or group its stems play through), not its first stem's; a template's stems are often all named "1"
  const rows=tracks.map(t=>{ const f=t.stems ? faders.find(f=>f.on && f.first===t.idx && f.deck===t.deck) : null; return { t, label:(f && f.name) || t.name || `Track ${t.idx+1}`, stems:f ? f.n : 0 }; });
  const nameN={}; for(const r of rows){ nameN[r.label]=(nameN[r.label]||0)+1; }
  for(const { t, label, stems } of rows){
    const cur = t.deck===i, held = t.deck>=0 && t.deck!==i, dup = nameN[label]>1;
    const note=[stems ? `${stems} stems` : "", dup ? `track ${t.idx+1}` : "", held ? `deck ${t.deck+1}` : ""].filter(Boolean).join(", ");   // two tracks named "1": their positions tell them apart
    item(label, note, cur ? (stems ? `Deck ${i+1} plays the ${stems} stem tracks of "${label}" now` : "This deck follows this Live track now")
      : held ? `Swap: deck ${i+1} takes ${stems ? `the stem deck "${label}"` : "this track"} and deck ${t.deck+1} takes deck ${i+1}'s current one. Nothing stops playing.`
      : "Point this deck at this Live track (it is on no deck yet)", cur,
      cur ? null : ()=>{ sendDeckTrack(i, t.idx); setStatus(`Deck ${i+1} -> ${stems ? "stem deck" : "Live track"} "${label}"${held ? ` (swapping with deck ${t.deck+1})` : ""}...`, "hint"); });
  }
  // STEM DECK: a fader holding these tracks (group or bus) is one stem deck; else N tracks from here
  {
    const lt=stemDeckOf(i), fs=stemFadersFor(i, faders), p=tracks.findIndex(t=>t.deck===i);
    let room=0; if(p>=0) for(let q=p+1; q<tracks.length && !tracks[q].stems; q++) room++;
    const cur=lt ? lt.stems.length : 1, maxN=Math.min(8, Math.max(cur, 1+room));
    {
      header("Stem deck");
      const busy = playing[i] ? `Deck ${i+1} is playing - stop it first to change its stem deck` : null;   // the server refuses too; the menu says so before the click
      const dimIf = (it)=>{ if(busy) it.classList.add("dim"); return it; };
      for(const f of fs){ const on=!!(f.on && f.deck===i);
        dimIf(item(`${f.name} - ${f.n} tracks`, "", on ? `Deck ${i+1} plays the ${f.n} tracks of "${f.name}" as one deck now` : busy
          || `Stem deck - the ${f.n} tracks ${f.kind==="group" ? "in the group" : "sent to"} "${f.name}" play as deck ${f.deck+1}, one song in lock-step, "${f.name}" as its mixer strip`, on, on || busy ? null : ()=>sendStemDeck(f.deck, f.n, f.name, f.first))); }
      if(!lt || lt.made){                                                   // MAKE: new stem tracks routed into this deck's track, which becomes the deck's fader (docs/stems.md 1g); on a made deck the same chips RESIZE it
        const nm=lt ? (lt.parent || "its fader") : (decks[i] && decks[i].liveTrack ? decks[i].liveTrack.name : "this track"), cur=lt ? lt.stems.length : 0;
        const it=item(lt ? "Stem tracks" : "Make this deck a stem deck", "", busy || (lt ? `How many stem tracks deck ${i+1} has: a higher count adds tracks after its stems, routed into "${nm}"; a lower one removes the last tracks (refused while they hold clips or devices of yours). A song on the deck is ejected` : `Adds stem tracks (Vocals, Drums, Bass, Other, ...) right after "${nm}" and routes them into it: "${nm}" becomes the deck's fader, so its rack, level and mappings shape the stem mix; its own clips are silent while it is a stem deck. Pick how many stems. Loading a stem song onto a plain deck asks this too`), false, null);
        it.classList.add("dim");
        const row=document.createElement("div"); row.className="dpMenuChips";
        for(let n=2;n<=8;n++){ const b=document.createElement("button"); b.textContent=String(n); if(busy) b.disabled=true; if(n===cur) b.classList.add("cur");
          b.dataset.hint = busy || (n===cur ? `Deck ${i+1} has ${n} stem tracks now` : `${n} stem tracks: ${["Vocals","Drums","Bass","Other","Piano","Guitar","Keys","Synth"].slice(0,n).join(", ")}, routed into "${nm}"`);
          b.addEventListener("click", ()=>{ if(busy || n===cur) return; closeDpMenu(); sendStemDeck(i, n, null, null, true); }); row.appendChild(b); }
        el.appendChild(row);
      }
      if(lt) dimIf(item("Plain deck", "", busy || (lt.made ? `Plain deck - removes the ${lt.stems.length} stem tracks the app added (refused while one holds clips or devices of yours) and "${lt.parent || "the track"}" plays its own clips again`
        : `Plain deck - deck ${i+1} follows "${lt.stems[0].name}" alone again; the other tracks become decks of their own`), false, busy ? null : ()=>sendStemDeck(i, 0)));
    }
    if(lt){                                                            // the view, also reachable here at the S size (no tool row there)
      header("Stem view");
      const cv=stemView(i), names={ mix:"Mix", split:"Mix + stems", stems:"Stems" }, hints={ mix:"One lane, the whole song", split:"The song, then one lane per stem under it", stems:"The deck's lane split into one lane per stem" };
      for(const v of STEM_VIEWS) item(names[v], "", cv===v ? `Deck ${i+1} shows this view now` : hints[v], cv===v, cv===v ? null : ()=>setStemView(i, v));
    }
  }
  // Add the deck's track to a crate (both halves exported by ui/library.js); absent without a file, crates or Library.
  const dCr = decks[i], crFile = dCr && !dCr.empty ? dCr.file : null;
  const crates = crFile && window.djLibCrates ? (window.djLibCrates() || []) : [];
  if(crates.length && window.djLibAddToCrate){
    const h=document.createElement("div"); h.className="dpMenuItem header"; h.textContent="Add to crate"; el.appendChild(h);
    for(const c of crates){
      const it=document.createElement("div"); it.className="dpMenuItem";
      it.innerHTML='<span class="dpMenuChk"></span><span class="dpMenuLbl"></span>';
      it.querySelector(".dpMenuLbl").textContent = c.name;
      it.dataset.hint = `Add this deck's track to the crate "${c.name}"`;
      it.addEventListener("click", ()=>{ closeDpMenu(); window.djLibAddToCrate(crFile, c.id); });
      el.appendChild(it);
    }
  }
  document.body.appendChild(el);
  const mw=el.offsetWidth, mh=el.offsetHeight;
  el.style.left=Math.max(6, Math.min(x, window.innerWidth-mw-6))+"px";
  el.style.top=((y+mh+6>window.innerHeight) ? Math.max(6, y-mh-6) : y+6)+"px";
  dpMenu={ el, detach:window.djPopoverDismiss(el, closeDpMenu) };
}
// UNLOAD: inline confirm, first tap ARMS (red, check glyph), a second within ~3 s unloads; anything else cancels. Inert on an empty deck.
function wireUnload(rec, i, btn){
  let armed=false, timer=0, offDoc=null;
  const disarm=()=>{ if(!armed) return; armed=false; btn.classList.remove("confirm"); btn.innerHTML=icon("unload");
    btn.dataset.hint="Unload - clear this deck"; setStatus(""); clearTimeout(timer);
    if(offDoc){ document.removeEventListener("pointerdown", offDoc, true); offDoc=null; } };
  const arm=()=>{ armed=true; btn.classList.add("confirm"); btn.innerHTML=icon("check");
    btn.dataset.hint="Click again to unload this deck"; setStatus("Click again to unload this deck", "hint");
    timer=setTimeout(disarm, 3000);
    offDoc=(e)=>{ if(!btn.contains(e.target)) disarm(); };                         // any press outside the button cancels
    setTimeout(()=>{ if(offDoc) document.addEventListener("pointerdown", offDoc, true); }, 0); };   // deferred so the arming press itself doesn't immediately cancel
  rec.disarmUnload=disarm;                                                         // let updateRailStatic reset it if the deck reloads mid-confirm
  onPress(btn, ()=>{ const d=decks[i]; if(!d || d.empty) return;                   // nothing loaded -> ignore
    if(armed){ disarm(); if(sock && sock.readyState===1) sock.send(JSON.stringify({t:"unload",index:i})); }
    else arm(); });
}
// HOT CUE press (the SERVER owns the state machine, cue-hold.js). Playing: a quantized jump. Parked: hold-to-play; the RELEASE
// (tracked per pointer at window level, surviving a pad-grid rebuild) snaps back unless Play latched.
function onCueDown(i, slot, beat, btnEl, ev){
  const d=decks[i]; if(!d || d.empty) return;
  const uq=d.warping===false;                       // unwarped: cues are exact seconds, no grid to snap to
  if(playing[i]){                                   // playing -> arm a quantized MOVE to the cue (same scroll-into + water-fill path as a grab-drop)
    armMove(i, targetForDrag(d, beat, !uq), deckCur(i, performance.now()), uq, true);   // ease from the current display to the cue; noSend (cuedown is the command)
    armTxn(i, btnEl, "seek");                        // pad pulses while the quantized scrub waits for the grid (landArmed clears it)
  } else { const now=performance.now(), cur=deckCur(i, now); d.pausedBeat=beat; glide[i] = Math.abs(cur-beat)>1e-3 ? {delta:cur-beat, t0:now} : null;   // optimistic park at the cue (a TAP is exactly this)
    armTxn(i, btnEl, "launch"); }                    // pad pulses while held (the commit waits for the grid)
  sendCueDown(i, slot);
  trackCueHold(i, ev, btnEl, !playing[i]);           // a parked press is a PREVIEW hold -> Play becomes the latch drop target
  requestFrame();
}
// Release tracking for cue pads and the CUE button, window-level by pointerId (an element-level up can be lost when the grid rebuilds);
// pointer capture best-effort, `blur` flushes. A preview hold makes Play a DROP TARGET (the CUP latch): cup-ready / cup-over.
const cueHeld = new Map();   // pointerId -> { i, el, preview, over }
// Cue hints never overwrite the sticky "press ESC to abort"; they follow the hints toggle and clear only their own text.
let cueHintUp=false;
function cueHint(msg){
  if(!hintsEnabled) return;
  if(stopHintDeck!==-1) return;                        // something more important owns the bar
  if(!msg){ if(cueHintUp){ cueHintUp=false; setStatus(""); } return; }
  cueHintUp=true; setStatus(msg, "hint");
}
// The SERVER's view of the hold ({t:"cuehold"}): previewOn = a hold is alive, previewLatched = Play latched it.
const previewOn = [], previewLatched = [], previewVia = [];
const previewSince = [];
function notePreview(i){                              // stamp when a preview first appears on this deck; cleared when nothing holds it any more
  const live = !!previewOn[i] || deckPreviewHeld(i);
  if(live){ if(!previewSince[i]) previewSince[i]=performance.now(); }
  else previewSince[i]=0;
}
function previewVisible(i){ return !!previewSince[i] && performance.now()-previewSince[i] >= HOLD_VIS_MS; }   // a TAP releases before this - it must not flash the Play button or flip its glyph
function holdIsPreview(r){ return r.preview || !!previewOn[r.i]; }   // the client guesses at press time; the server's word wins once it lands
function deckPreviewHeld(i){ for(const r of cueHeld.values()) if(r.i===i && holdIsPreview(r)) return true; return false; }
function deckPreviewing(i){ return deckPreviewHeld(i) || (!!previewOn[i] && !previewLatched[i]); }   // an UNLATCHED preview parks on release: never dress up as "playing"
function setPreviewState(i, on, latched, via){
  previewOn[i]=!!on; previewLatched[i]=!!latched; previewVia[i]=via||null;
  notePreview(i);
  if(on) setTimeout(()=>{ notePreview(i); cupSync(i); }, HOLD_VIS_MS+10);   // MIDI/keyboard holds have no pointer event to hang the gate on
  if(!on){ for(const r of cueHeld.values()) if(r.i===i){ r.preview=false; if(r.el) r.el.classList.remove("held"); clearTimeout(r.hintT); } }   // the server dropped the hold: drop the affordance but KEEP the record (the pointer is still down)
  cupSync(i); syncCueBtnHeld(i);
}
// A reconnect invalidates every known hold; the server's hello re-asserts the truth.
function resetPreviewState(){
  for(const r of cueHeld.values()){ if(r.el) r.el.classList.remove("held"); clearTimeout(r.hintT); }
  cueHeld.clear();
  previewOn.length=0; previewLatched.length=0; previewVia.length=0; previewSince.length=0;
  for(let i=0;i<panels.length;i++){ cupSync(i); syncCueBtnHeld(i); }
}
function trackCueHold(i, ev, el, preview){
  if(!ev || ev.pointerId==null) return;
  cueHeld.set(ev.pointerId, { i, el, preview:!!preview, over:false });
  if(el) el.classList.add("held");                   // the pressed pad / CUE button reads as PRESSED for as long as it is down
  try{ if(el && el.setPointerCapture) el.setPointerCapture(ev.pointerId); }catch{}
  if(!preview) return;
  notePreview(i); cupSync(i);
  setTimeout(()=>{ notePreview(i); cupSync(i); }, HOLD_VIS_MS+10);   // the press proved itself a hold -> the affordance appears now
  const r=cueHeld.get(ev.pointerId);                 // teach drag-to-Play only once the press is a real HOLD
  if(r && hintsEnabled) r.hintT=setTimeout(()=>{ if(cueHeld.get(ev.pointerId)===r && !r.over && r.preview) cueHint("Drag onto Play and release to keep it going"); }, 350);
}
// Play as the CUP drop target: cup-ready = dashed amber + pulse, cup-over = solid amber. Driven by hold state (the pad holds capture, no :hover).
const cupAnim = [];
function cupSync(i){
  const b=panels[i]&&panels[i].btns&&panels[i].btns.play;
  if(!b){ if(cupAnim[i]){ try{ cupAnim[i].cancel(); }catch{} cupAnim[i]=null; } return; }   // rail rebuilt: cancel FIRST (an infinite animation on a detached button never stops)
  let held=false, over=false;
  if(!previewLatched[i] && previewVisible(i)){        // latched = playing for real, a drop target would be a lie; not visible yet = still just a tap
    if(previewOn[i]) held=true;                       // a preview from ANY source (MIDI / keyboard / another window): the mouse is free to click Play, so still advertise it
    for(const r of cueHeld.values()) if(r.i===i && holdIsPreview(r)){ held=true; if(r.over) over=true; }
  }
  b.classList.toggle("cup-ready", held && !over);
  b.classList.toggle("cup-over", held && over);
  const want = held && !over;                        // pulse only while it is WAITING for the drop; over = settled, steady
  if(want && !cupAnim[i]) cupAnim[i] = b.animate ? b.animate([{opacity:1},{opacity:.5},{opacity:1}], {duration:850, iterations:Infinity, easing:"ease-in-out"}) : null;
  else if(!want && cupAnim[i]){ try{ cupAnim[i].cancel(); }catch{} cupAnim[i]=null; }
}
function syncCueBtnHeld(i){                          // MIDI / keyboard CUE holds have no pointer: mirror the server's hold onto the CUE button so it still reads pressed
  const b=panels[i]&&panels[i].btns&&panels[i].btns.cuep; if(!b) return;
  let ptr=false; for(const r of cueHeld.values()) if(r.i===i && r.el===b) ptr=true;
  b.classList.toggle("held", ptr || (!!previewOn[i] && previewVia[i]==="cue"));   // only a CUE-button hold lights the CUE button (not a pad hold)
}
function cueHoldMove(e){
  const r=cueHeld.get(e.pointerId); if(!r || !holdIsPreview(r)) return;
  const b=panels[r.i]&&panels[r.i].btns&&panels[r.i].btns.play; if(!b) return;
  const rc=b.getBoundingClientRect();
  const over=e.clientX>=rc.left && e.clientX<=rc.right && e.clientY>=rc.top && e.clientY<=rc.bottom;
  if(over!==r.over){ r.over=over; cupSync(r.i); cueHint(over ? "Release to keep playing" : "Drag onto Play and release to keep it going"); }
}
window.addEventListener("pointermove", cueHoldMove, true);
function releaseCueHold(e){
  const r=cueHeld.get(e.pointerId); if(r==null) return;
  cueHeld.delete(e.pointerId);
  notePreview(r.i);
  if(r.el) r.el.classList.remove("held");
  const preview=holdIsPreview(r);
  const latch=!!(preview && r.over && e.type==="pointerup");   // released ON Play (a real up, not a cancel) -> the deck keeps playing
  clearTimeout(r.hintT);
  sendCueUp(r.i, latch);
  cupSync(r.i); if(r.over) cueHint("");
  // The button pulse after release: a plain jump's "seek" lands itself; an unlaunched preview has nothing coming (drop it); a preview off a PLAYING deck has a return stop coming (pulse until it lands).
  let others=false; for(const o of cueHeld.values()) if(o.i===r.i) others=true;   // finger drumming: another pad still down -> this release lands nothing at all
  if(!preview || others) return;
  // A LATCHED hold lands nothing; the server's {t:"noact"} covers routes the client can't see.
  if(!playing[r.i] || latch || previewLatched[r.i]) clearTxn(r.i);
  else if(r.el && r.el.isConnected) armTxn(r.i, r.el, "stop");   // isConnected: animating a detached node shows nothing
}
window.addEventListener("pointerup", releaseCueHold, true);
window.addEventListener("pointercancel", releaseCueHold, true);
window.addEventListener("blur", ()=>{ for(const r of cueHeld.values()){ sendCueUp(r.i); if(r.el) r.el.classList.remove("held"); if(!playing[r.i]) clearTxn(r.i); } cueHeld.clear(); for(let i=0;i<panels.length;i++){ cupSync(i); syncCueBtnHeld(i); } });
// minimap scrub: drag the overview to scrub/seek the deck
function startMiniDrag(i, rec, e){
  if(e.button!==0) return; const d=decks[i]; if(!d || d.empty) return;
  const r=rec.mini.getBoundingClientRect();
  const f0=(e.clientX-r.left)/r.width;
  drag={ i, type:"mini", vFrac:f0, curFrac:Math.max(0,Math.min(1,f0)), prevX:e.clientX, miniRect:r, nudge:false, fine:false };   // vFrac = UNCLAMPED scrub accumulator (Shift fine-tunes mid-drag with no jump)
  requestFrame(); e.preventDefault();
}

// "Overview height" (cfg.miniHeight) -> --mini-h; a change re-gates the panels.
let lastMiniH = -1;
function applyMiniHeight(){
  const h=(window.WaveColors&&WaveColors.cfg.miniHeight)||46;
  document.documentElement.style.setProperty("--mini-h", h+"px");
  if(h!==lastMiniH){ lastMiniH=h; if(typeof sizeRailPanels==="function" && panels.length) sizeRailPanels(); }
}
// Style change: mark deck textures dirty (rebuilt 1/frame on the budget) and refresh the minimaps on a trailing debounce (renderMini walks every bin).
let miniRefreshT=null;
function scheduleMiniRefresh(){
  if(miniRefreshT) return;
  miniRefreshT=setTimeout(()=>{ miniRefreshT=null; for(let i=0;i<panels.length;i++) if(panels[i]&&decks[i]&&!decks[i].empty) renderMini(panels[i],decks[i]); }, 90);
}
if(window.WaveColors) WaveColors.onApply = (k)=>{
  applyMiniHeight();
  for(const d of decks){ if(!d || d.empty) continue;
    if(k==="ampFrac"){ d.dirty=true; if(d.mixView) d.mixView.dirty=true; }        // each height redraws only its own lanes
    else if(k==="stemAmpFrac"){ if(d.stemViews) for(const v of d.stemViews) v.dirty=true; }
    else deckDirty(d); }
  texFlush=true; scheduleMiniRefresh(); requestFrame(); };
applyMiniHeight();   // initial layout (before any knob change)
// ---- Sidebar (rail): resizable width + show/hide slide ----
(function(){
  const railEl=document.getElementById("rail"), btn=document.getElementById("sidebarBtn");

  // resizable WIDTH: a px override of --rail-w
  const RW_MIN=170;
  const railMax=()=> Math.max(RW_MIN+60, Math.min(640, Math.round(window.innerWidth*0.6)));   // never let the rail crowd out the stage
  const setRailW=(px)=>{ const w=Math.max(RW_MIN, Math.min(railMax(), Math.round(px))); document.documentElement.style.setProperty("--rail-w", w+"px"); return w; };
  try{ const saved=parseInt(uiPrefs.get("railWidth"),10); if(saved>0) setRailW(saved); }catch{}   // apply BEFORE the first buildRail
  railHandle=document.createElement("div"); railHandle.id="railResize"; railHandle.dataset.hint="Resize - drag to resize the deck controls";
  document.getElementById("main").appendChild(railHandle);   // lives in #main (not #rail) so it can straddle the divider unclipped
  let rwDrag=false, rwW=0, rwGrabDX=0;
  railHandle.addEventListener("mousedown", e=>{ if(e.button!==0) return; rwDrag=true; railHandle.classList.add("dragging");
    rwGrabDX = e.clientX - railEl.getBoundingClientRect().right;   // constant cursor->divider gap: no snap on grab
    document.body.style.cursor="ew-resize"; document.body.style.userSelect="none"; e.preventDefault(); });
  window.addEventListener("mousemove", e=>{ if(!rwDrag) return; rwW=setRailW(e.clientX - rwGrabDX - railEl.getBoundingClientRect().left); resize(); });   // resize() re-blits every frame (no black flash)
  window.addEventListener("mouseup", ()=>{ if(!rwDrag) return; rwDrag=false; railHandle.classList.remove("dragging");
    document.body.style.cursor=""; document.body.style.userSelect=""; try{ uiPrefs.set("railWidth", String(rwW||Math.round(railEl.getBoundingClientRect().width))); }catch{} });

  // show / hide SLIDE
  let hidden=false; try{ hidden = uiPrefs.get("sidebarHidden")==="1"; }catch{}
  function apply(animate){
    railHidden = hidden;
    railEl.classList.toggle("hidden", hidden);
    if(railHandle) railHandle.classList.toggle("hidden", hidden);   // no divider to grab when the rail is slid off-screen
    btn.classList.toggle("on", !hidden);                       // button lit = sidebar visible
    if(animate) railAnimUntil = performance.now()+380;         // loop() re-syncs the canvas width during the slide
    else resize();                                             // initial: size the canvas to match right away
  }
  btn.onclick = ()=>{ hidden=!hidden; try{ uiPrefs.set("sidebarHidden", hidden?"1":"0"); }catch{} apply(true); };
  apply(false);
  requestAnimationFrame(()=> railEl.classList.add("anim"));    // enable the slide transition AFTER first layout (no load flash)
})();
// ---- remember the app window's bounds. Only the chromeless --app window saves; dev.mjs restores them. ----
(function(){
  if(window.djDesktop) return;                                 // the Electron build persists window bounds in its main process
  if(window.toolbar && window.toolbar.visible) return;         // not the app window -> don't persist its geometry
  let last="";
  function save(){
    try{ const b={x:window.screenX,y:window.screenY,w:window.outerWidth,h:window.outerHeight};
      if(!(b.w>200 && b.h>200)) return;
      const k=[b.x,b.y,b.w,b.h].join(","); if(k===last) return; last=k;
      uiPrefs.set("winBounds", JSON.stringify(b));
      fetch("/api/winbounds",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b),keepalive:true}).catch(()=>{});
    }catch{}
  }
  setInterval(save, 1500);                                     // poll: catches window MOVES (no event fires) as well as resizes
  window.addEventListener("pagehide", save);
})();
// Cancel the browser default for any external file drag, or a drop anywhere NAVIGATES away from the app.
(function(){
  const isFileDrag = (e)=>{ const t=e.dataTransfer&&e.dataTransfer.types; return !!(t && [].some.call(t, x=>x==="Files"||x==="public.file-url"||x==="text/uri-list")); };
  window.addEventListener("dragover", e=>{ if(isFileDrag(e)) e.preventDefault(); }, false);
  window.addEventListener("drop",     e=>{ if(isFileDrag(e)) e.preventDefault(); }, false);
})();
resize(); loadDecks(); connectWS(); requestAnimationFrame(loop);

// ---- "Waveforms only": body.waves-only hides every panel but the lanes (app.css), each keeping its state. The desktop build
// reshapes the WINDOW (main.js) and the body class follows main's push. The way back is the hover cap (drag region, lock, pin, exit). ----
// `var`, not const: launching in the view, the first resize() calls sizeCap before this line (a const TDZ aborted the whole script).
var wavesBtn = document.getElementById("wavesBtn"), capEl = document.getElementById("wavesCap");
var CAP_H = 32, CV_HINT = cv.dataset.hint;
var capShown = false, capHoldTimer = 0, capLastY = -1;
function showCap(on){ if(capShown===on) return; capShown=on; if(capEl) capEl.classList.toggle("show", on); if(!on) stopCapWatch(); }
// The strip is a drag region: the page gets no mouse events over it. While up and unobservable, poll main's cursor (djDesktop.cursorPos)
// every CAP_WATCH_MS and hide only when it is outside the window. A browser tab hides at once.
var capWatch = 0; const CAP_WATCH_MS = 120;
function stopCapWatch(){ if(capWatch){ clearInterval(capWatch); capWatch=0; } }
function startCapWatch(){
  const d = window.djDesktop; if(!d || !d.cursorPos || capWatch) return;
  capWatch = setInterval(async ()=>{
    if(!wavesOnly || !capShown){ stopCapWatch(); return; }
    let c = null; try{ c = await d.cursorPos(); }catch{}
    if(c && !c.inside && !capHoldTimer) showCap(false);
  }, CAP_WATCH_MS);
}
function sizeCap(stageH){ if(!capEl) return; capEl.style.height = Math.min(CAP_H, Math.max(22, stageH)) + "px"; }   // in a window shorter than the strip it covers the lanes while shown; never taller than CAP_H
const capBand = () => (capEl && capEl.offsetHeight) || CAP_H;   // the reveal band IS the strip's own height
// The switch veil hides the page from the toggle until the first resize after the flip (lanes stretched across the wrong window otherwise). Timeout backstop.
let veilTimer = 0;
function wavesVeil(on){
  clearTimeout(veilTimer); veilTimer = 0;
  document.body.classList.toggle("waves-switching", on);
  if(on) veilTimer = setTimeout(()=>wavesVeil(false), 400);
}
function settleVeil(){ if(!document.body.classList.contains("waves-switching")) return; requestAnimationFrame(()=>requestAnimationFrame(()=>wavesVeil(false))); }
window.addEventListener("resize", settleVeil);
function setLanesLocked(on){
  lanesLocked = !!on; try{ uiPrefs.set("lanesLocked", lanesLocked?"1":"0"); }catch{}
  document.body.classList.toggle("lanes-locked", lanesLocked);
  const sw=document.getElementById("optLockLanes"); if(sw && sw.checked!==lanesLocked) sw.checked=lanesLocked;
  const b=document.getElementById("capLockBtn");
  if(b){ b.innerHTML=hicon(lanesLocked?"lock":"lockOpen"); b.classList.toggle("on", lanesLocked);
    b.dataset.hint = lanesLocked ? "Unlock the waveform lanes - let the mouse grab and nudge them again" : "Lock the waveform lanes - the mouse cannot grab or nudge them (controls, MIDI and keyboard still can)"; }
  cv.dataset.hint = lanesLocked ? "Waveform - locked: the mouse cannot grab or nudge it (Settings > Lock waveform lanes); right-drag up/down to resize height" : CV_HINT;
}
function applyWavesOnly(on){
  on = !!on; if(on===wavesOnly) return;
  wavesOnly = on;
  document.body.classList.toggle("waves-only", on);
  if(capEl) capEl.hidden = !on;
  if(wavesBtn) wavesBtn.classList.toggle("on", on);
  if(on) for(let i=0;i<panels.length;i++) if(panels[i] && panels[i].padMode==="grid") setGridMode(i, false);   // the grid editor's pad is gone with the deck controls (edits already saved)
  if(window.Mixer && window.Mixer.suspend) window.Mixer.suspend(on);   // a hidden mixer must not keep Live's meters streaming
  clearTimeout(capHoldTimer); capHoldTimer=0;
  if(on){ showCap(true); capHoldTimer=setTimeout(()=>{ capHoldTimer=0; if(!(capLastY>=0 && capLastY<=capBand())) showCap(false); else startCapWatch(); }, 2000); }   // learn the exit once: the strip shows for two seconds on entry; a pointer already up in the band keeps it, watched
  else showCap(false);
  resize();
  // Back in the full app: re-measure the deck controls, fit the decks, re-arm the OS floor. Two frames later (setBounds lands first).
  if(!on){ railMetrics = null; requestAnimationFrame(()=>requestAnimationFrame(()=>{ if(wavesOnly) return; applyDeckSize(); fitDeckSizeToSpace(true); fitWindowKeep(); })); }
}
function setWavesOnly(on){
  on = !!on; if(on===wavesOnly) return;
  const d = window.djDesktop;
  if(d && d.setWavesOnly){ wavesVeil(true); const r = stage.getBoundingClientRect(); d.setWavesOnly(on, { left:r.left, top:r.top, width:r.width, height:r.height }).catch(()=>wavesVeil(false)); }   // the class flips from main's push (onWavesOnly below), never here; the veil lifts on the resize that follows
  else applyWavesOnly(on);                                             // browser tab: the view is the CSS alone (no window to reshape)
}
(function wavesCap(){
  if(!capEl) return;
  capEl.querySelectorAll(".ico").forEach(b=>{ b.innerHTML=hicon(b.dataset.icon); });
  const exit=document.getElementById("capExitBtn"), lock=document.getElementById("capLockBtn");
  if(exit){ exit.classList.add("on"); exit.addEventListener("click", ()=>setWavesOnly(false)); }
  if(lock) lock.addEventListener("click", ()=>setLanesLocked(!lanesLocked));
  document.addEventListener("mousemove", e=>{ if(!wavesOnly) return; stopCapWatch(); capLastY=e.clientY; if(!capHoldTimer) showCap(capLastY<=capBand()); });
  // The pointer went unobservable (left, or into the drag-region strip): desktop watches the real cursor; a browser tab hides.
  document.addEventListener("mouseout", e=>{
    if(!wavesOnly || e.relatedTarget || !capShown) return;
    if(window.djDesktop && window.djDesktop.cursorPos) startCapWatch(); else if(!capHoldTimer) showCap(false);
  });
  window.addEventListener("blur", ()=>{ if(!capHoldTimer) showCap(false); });
})();
if(wavesBtn) wavesBtn.addEventListener("click", ()=>setWavesOnly(!wavesOnly));
window.djWavesToggle = ()=>setWavesOnly(!wavesOnly);
setLanesLocked(lanesLocked);
if(wavesOnly){ wavesOnly=false; applyWavesOnly(true); }               // launched in the view (desktop): finish the pre-paint class with the strip + button state

// ---- Desktop app (Electron): no-op in a browser tab (window.djDesktop comes from the preload). ----
(function desktopChrome(){
  const d = window.djDesktop; if(!d) return;
  const body=document.body, c=d.config||{};
  body.classList.add("is-electron", "is-"+(d.platform==="darwin"?"mac":d.platform==="win32"?"win":"linux"));
  const chrome=c.chrome||"borderless";
  body.classList.add("chrome-"+chrome);
  // Borderless keeps native controls: macOS traffic lights top-left, Windows/Linux titleBarOverlay top-right (pad the header).
  if(chrome==="borderless") body.classList.add(d.platform==="darwin" ? "mac-traffic" : "win-overlay");

  // Always-on-top: the header pin, packaged build only.
  const aot=document.getElementById("aotBtn"), capAot=document.getElementById("capAotBtn");
  if(aot){
    let on=!!c.alwaysOnTop;
    const sync=()=>{ aot.classList.toggle("on", on); if(capAot) capAot.classList.toggle("on", on); };
    aot.hidden=false; sync();
    aot.addEventListener("click", ()=>{ on=!on; sync(); try{ d.setAlwaysOnTop(on); }catch{} });
    if(capAot){ capAot.hidden=false; capAot.addEventListener("click", ()=>aot.click()); }   // the Waveforms only strip's pin IS the header pin: one state, two surfaces
  }
  // Square / rounded lanes-window corners (macOS only; Windows is square either way): a creation-time option, so the click rebuilds the window.
  const corners=document.getElementById("capCornersBtn");
  if(corners && d.setWavesSquare && d.platform!=="win32"){
    let square=!!c.wavesSquare;
    const sync=()=>{ corners.innerHTML=hicon(square?"cornersSquare":"cornersRound");   // the glyph alone says which shape; never lit - square is not an "active" state
      corners.dataset.hint = square ? "Square corners - click for rounded window corners" : "Rounded corners - click for square window corners"; };
    corners.hidden=false; sync();
    corners.addEventListener("click", ()=>{ square=!square; sync(); wavesVeil(true); try{ d.setWavesSquare(square); }catch{} });
  }
  // "Waveforms only" truth comes from main (Windows recreates the window).
  if(d.onWavesOnly) d.onWavesOnly(on=>applyWavesOnly(on));

  // Fullscreen button (Windows only: no OS affordance on a borderless window); mirrors F11.
  const fs=document.getElementById("fullscreenBtn");
  if(fs && d.platform==="win32" && d.toggleFullScreen){
    fs.hidden=false;
    fs.addEventListener("click", ()=>{ try{ d.toggleFullScreen(); }catch{} });
  }
  // Fullscreen STATE comes from main-process events only (F11, green button, OS gestures can change it). body.is-fullscreen drives the Windows slide.
  if(d.onFullScreen) d.onFullScreen(on=>{
    body.classList.toggle("is-fullscreen", on);
    if(fs){ fs.classList.toggle("on", on); fs.dataset.hint = on ? "Fullscreen - back to a window (F11)" : "Fullscreen - fill the screen (F11)"; }
  });
})();

// ---- Live connection / Remote Script checker: polls only while disconnected; the server short-circuits when Live is live. ----
(function liveSetup(){
  const $=id=>document.getElementById(id);
  let poll=null;
  // Startup grace: stay quiet while the bridge connects, instead of flashing "Remote Script not installed".
  const GRACE_MS=4500, startedAt=performance.now();
  let everInstalled=false;                                     // sticky: once seen installed, never flash the Install CTA again
  // Drive the #hint overlay and the Settings "Live connection" block from the verified state.
  function render(s){
    const connected=!!s.connected;
    liveConnected=connected; updateHint();                     // connected -> no central overlay and the deck-resize lock releases (updateHint owns both)
    if(connected || s.installed) everInstalled=true;
    const installed = everInstalled || !!s.installed;          // sticky
    const inGrace = performance.now()-startedAt < GRACE_MS;
    const h2=document.querySelector("#hint h2"), msg=document.querySelector("#hint .hint-msg");
    const sec=$("liveSetup"), hint=$("rsHint");
    const title=$("rsTitle"), desc=$("rsDesc"), btn=$("rsInstallBtn"), hmsg=$("rsHintMsg"), hbtn=$("rsHintBtn");
    if(connected){
      // Bridge up: no overlay; hide the inline Install hint + Settings block.
      if(hint) hint.hidden=true; if(sec) sec.hidden=true;
      return;
    }
    if(installed && s.legacy){
      // Live still runs the previous (UDP) bridge script: only a Live restart loads the installed one.
      if(h2) h2.textContent="Restart Live";
      if(msg) msg.textContent="Live is still running the previous bridge. Quit and reopen Live to load the updated one.";
      if(hint) hint.hidden=true;
      if(sec) sec.hidden=false;
      if(title){ title.textContent="Restart Live"; title.className="set-title warn"; }
      if(desc) desc.textContent="The AbletonJS bridge was updated. Live loads a Control Surface script only when it starts: quit and reopen Live.";
      if(btn) btn.hidden=true;
      if(hbtn) hbtn.hidden=true;
      return;
    }
    if(installed){
      // Installed but Live not connected: wait for / open the set. No CTA.
      if(h2) h2.textContent="Waiting for Live";
      if(msg) msg.textContent=inGrace ? "Connecting to Live…" : "Open your Live set - the app connects automatically.";
      if(hint) hint.hidden=true;                                // never show the central Install button when it's installed
      if(sec) sec.hidden=inGrace;                               // Settings still offers Reinstall/status (out of the way) once past grace
      if(title){ title.textContent="Waiting for Live"; title.className="set-title warn"; }
      if(desc) desc.textContent="Installed. In Live: Preferences > Link/Tempo/MIDI, set a Control Surface to 'AbletonJS' (Input/Output: None), then restart Live.";
      if(btn){ btn.hidden=false; btn.textContent="Reinstall"; }
      if(hbtn) hbtn.hidden=true;
      return;
    }
    // Not installed (this session): the Install CTA after the startup grace.
    if(h2) h2.textContent="Waiting for Live";
    if(msg) msg.textContent="The Live bridge isn't installed yet.";
    if(hint) hint.hidden=inGrace; if(sec) sec.hidden=inGrace;
    if(title){ title.textContent="Remote Script not installed"; title.className="set-title bad"; }
    // The server reads the User Library location from Live's prefs and says when that folder is missing.
    const where = s.remoteScriptsDir ? " It goes to "+s.remoteScriptsDir+(s.source==="live" ? " (from "+(s.liveVersion||"Live")+"'s preferences)." : ".") : "";
    if(desc) desc.textContent = s.unreachable
      ? "Live's User Library is at "+s.userLibrary+" but that folder is not reachable right now. Mount the drive or restore the folder, then Install."
      : "Install the AbletonJS bridge into Live's Remote Scripts, then enable it in Live."+where;
    if(btn){ btn.hidden=false; btn.textContent="Install"; }
    if(hmsg) hmsg.textContent = s.unreachable
      ? "The Live bridge isn't installed yet, and Live's User Library ("+s.userLibrary+") is not reachable right now."
      : "The Live bridge isn't installed yet. This copies it into Live's Remote Scripts folder.";
    if(hbtn){ hbtn.hidden=false; hbtn.textContent="Install Remote Script"; }
  }
  async function refresh(){
    try{
      const s=await fetch("/api/remote-script/status",{cache:"no-store"}).then(r=>r.json());
      render(s);
      if(s.connected) stop(); else start();
    }catch{}
  }
  function start(){ if(!poll) poll=setInterval(refresh, 2500); }
  function stop(){ if(poll){ clearInterval(poll); poll=null; } }
  async function install(){
    const a=$("rsInstallBtn"), b=$("rsHintBtn");
    [a,b].forEach(x=>{ if(x){ x.disabled=true; x.dataset.t=x.textContent; x.textContent="Installing..."; } });
    let ok=false;
    try{
      const r=await fetch("/api/remote-script/install",{method:"POST"}).then(r=>r.json());
      ok = !!(r && r.ok);
      if(ok){
        const where = r.dest ? " (installed to "+r.dest+")" : "";
        const t=$("rsTitle"); if(t){ t.textContent="Installed - now enable it in Live"; t.className="set-title ok"; }
        const d=$("rsDesc"); if(d) d.textContent="In Live: Preferences > Link/Tempo/MIDI, set a Control Surface to 'AbletonJS', then restart Live."+where;
        const hm=$("rsHintMsg"); if(hm) hm.textContent="Installed"+where+". Now enable 'AbletonJS' as a Control Surface in Live's Preferences, then restart Live.";
        const hb=$("rsHintBtn"); if(hb) hb.hidden=true;
      } else {
        const t=$("rsTitle"); if(t){ t.textContent="Install failed"; t.className="set-title bad"; }
        const d=$("rsDesc"); if(d) d.textContent=String((r && r.error) || "Could not copy the Remote Script.");
      }
    }catch(e){
      const t=$("rsTitle"); if(t){ t.textContent="Install failed"; t.className="set-title bad"; }
    }finally{
      if(a){ a.disabled=false; a.textContent = ok ? "Reinstall" : "Try again"; }
      if(b){ b.disabled=false; b.textContent = b.dataset.t || "Install Remote Script"; }   // hidden on success; restored on failure
    }
  }
  $("rsInstallBtn")?.addEventListener("click", install);
  $("rsHintBtn")?.addEventListener("click", install);
  window.__rsRefresh=refresh;
  refresh();
})();

