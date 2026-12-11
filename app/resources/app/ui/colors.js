/* ============================================================================
 * colors.js — Waveform COLOUR ENGINE + per-STYLE customizer.
 *
 * The styles (each is an "execution" of a colour model — the model is an
 * implementation detail, the user just picks a style and tweaks it):
 *   - "additive" (DEFAULT): the three bands drive RGB channels INDEPENDENTLY and SUM,
 *     so a single column can show MULTIPLE bands at once (bass+mid -> orange,
 *     bass+treble -> magenta, all three -> white). The full-spectrum look.
 *   - "rainbow2" (label "Rainbow"): the PRISM model - the spectral centroid samples
 *     a SIX-stop DESIGNED gradient in Oklch (red->orange->bright gold->emerald->
 *     azure->violet), stop positions matched to real music's centroid distribution;
 *     bass-dominant columns pull to pure red; loud broadband glows toward white.
 *     (Supersedes the old "classic" HSL centroid engine, deleted 2026-07-06.)
 *   - "flat"    : the per-deck track colour drives the whole waveform (no spectral
 *     bands), with a slight lighten-toward-white on peaks.
 *
 * Each style owns its OWN full config + its OWN reset-to-defaults. The Style
 * button (header) CYCLES styles; the editor (in Settings) tweaks the CURRENT one.
 *
 * index.html depends on exactly: WaveColors.color(L,M,H,amp01), WaveColors.cfg
 *   (reads .colorMode/.smooth/.symmetric/.envSmooth/.ampFrac/.ampGamma/.bars/.barW/
 *    .barGap/.barRound/.markerColor/.markerWidth/.miniDyn/.miniGamma), and it sets
 *   WaveColors.onApply.  cfg is a STABLE object (mutated in place on style switch,
 *   never replaced) so those reads + the colour-fn closures never go stale.
 * Public API for the header/Settings: cycleStyle(), currentStyle(), currentStyleLabel(),
 *   styleLabels(), mountEditor(el), refreshEditor(), resetStyle(), onStyleChange.
 * ==========================================================================*/
(function () {
  "use strict";

  // ---- the three styles -----------------------------------------------------
  const STYLE_ORDER = ["additive", "rainbow2", "flat", "barsAdditive"];
  const STYLE_LABEL = { additive: "Additive", rainbow2: "Rainbow", flat: "Flat", barsAdditive: "Additive Bars" };
  // colorMode each style renders with. The bars style is SPECIAL: its colorMode is user-chosen via a dropdown and
  // stored in its own config (so the nominal entry here is just the fall-back scheme).
  const STYLE_MODE  = { additive: "additive", rainbow2: "prism", flat: "track", barsAdditive: "additive" };

  // ---- base config: every tuning knob, with sane shared defaults ------------
  const DEFAULTS = {
    schemaVer: 3,
    colorMode: "prism",                                     // set per-style below; "prism" | "additive" | "track"

    // spectral bands — SERVER side (changing these recomputes the analysis).
    bandLoHz: 400, bandMidHz: 1200, bandHiHz: 5850, normPct: 92.5,

    // ADDITIVE model — CLIENT. 3-band RGB: bass=red, mid=yellow-green, treble=blue-violet, summed additively, so a column
    // shows ALL its bands at once -> bass+mid=orange/gold, bass+treble=MAGENTA, mid+treble=CYAN, mid alone=green, all=white.
    loColor: "#ff1a00", midColor: "#6abf16", hiColor: "#3a2cff",
    bandNorm: true, normStrength: 0.75,
    gainLo: 1.15, gainMid: 0.95, gainHi: 0.72,
    addContrast: 1.6, addSat: 1.0,
    addLightFloor: 0.30, addLightAmp: 1.05, brightCeil: 0.92,

    // PRISM model — CLIENT. The spectral centroid samples a SIX-stop DESIGNED gradient interpolated in Oklch
    // (perceptual, constant-chroma paths - no HSL/RGB mud): loColor -> pairLoMid (low mids) -> midColor ->
    // pairMidHi (high mids) -> hiColor -> topColor (air). Stop POSITIONS sit on measured centroid quintiles of
    // real music so every colour band gets real screen time. Loud broadband whitens via broadThresh/broadWhite.
    pairLoMid: "#ff7a00", pairMidHi: "#14c8b4", topColor: "#8a5cff",

    // PRISM centroid + white glow — CLIENT. midW = how hard the MID band pulls the centroid toward the cool end
    // (treble pulls with weight 1); broadThresh/broadWhite = the loud-broadband white glow.
    midW: 0.5,
    broadThresh: 0.65, broadWhite: 0.36,

    // colour smoothing passes — CLIENT
    smooth: 2,

    // shape — CLIENT (read by index.html's paintWave/computeEnvelope)
    ampFrac: 0.8, stemAmpFrac: 0.8, envSmooth: 1, symmetric: false,
    ampGamma: 1,                                            // FULLNESS: 1 = linear; <1 compresses displayed amplitude (lifts quiet content) -> dense/continuous, not gappy. (Legacy saves stored 0 for linear - migrated on load.)

    // MINIMAP dynamics — CLIENT (read by index.html's renderMini)
    miniDyn: 1, miniGamma: 1,
    miniHeight: 20,                                          // overview (minimap) display height in px — drives the --mini-h CSS var + renderMini's internal canvas height

    // rounded-bars mode — CLIENT
    bars: false, barW: 7, barGap: 1, barRound: 1,

    // Live warp-marker ticks — CLIENT (live overlay, no texture rebuild). liveMarkers = "always show" (default OFF;
    // grid mode always draws them regardless - they're diagnostic machinery there). Renamed from the old showMarkers
    // key on purpose: stored presets carrying showMarkers:true (the old default) fall back to the new clean default.
    liveMarkers: false, markerColor: "#ffffff", markerWidth: 1,

    // playhead — CLIENT (live overlay, no texture rebuild)
    playheadColor: "#ff3b30", playheadWidth: 1,
  };
  const SERVER_KEYS = ["bandLoHz", "bandMidHz", "bandHiHz", "normPct"];

  // ---- per-style overrides (merged onto DEFAULTS to make each style's full config) ----
  const STYLE_PRESETS = {
    additive: {                                            // the full 3-band spectrum (tuned bar-for-bar)
      colorMode: "additive", loColor: "#ff1a00", midColor: "#6abf16", hiColor: "#3a2cff", bandNorm: true, normStrength: 0.75,
      gainLo: 1.15, gainMid: 0.95, gainHi: 0.72, addContrast: 1.6, addSat: 1.0, addLightFloor: 0.30, addLightAmp: 1.05, brightCeil: 0.92,
      bandLoHz: 400, bandMidHz: 1200, bandHiHz: 5850, normPct: 92.5, smooth: 2, ampFrac: 0.8, envSmooth: 1, ampGamma: 1, miniDyn: 1, miniGamma: 1, symmetric: false,
    },
    rainbow2: {                                            // RAINBOW (the PRISM model): the full designed spectrum - red bass,
      // orange low mids, BRIGHT gold mids, emerald-teal high mids, azure treble, violet air; loud broadband glows
      // white. All the rainbow's colour variety, zero olive mud (yellow stays bright, green is a thin clean emerald).
      colorMode: "prism",
      loColor: "#ff2222", pairLoMid: "#ff7a00", midColor: "#ffd226",
      pairMidHi: "#14c8b4", hiColor: "#2f7dff", topColor: "#8a5cff",
      midW: 0.5, gainLo: 1.0, gainMid: 1.0, gainHi: 1.0, addContrast: 1.4, addSat: 1.05,
      addLightFloor: 0.3, addLightAmp: 1.15, brightCeil: 0.95,
      broadThresh: 0.6, broadWhite: 0.45,
      bandLoHz: 400, bandMidHz: 1200, bandHiHz: 5850, normPct: 92.5,
      smooth: 2, ampFrac: 0.8, envSmooth: 1, ampGamma: 1, symmetric: false, miniDyn: 1, miniGamma: 1,
    },
    flat: {                                                // the per-deck TRACK colour drives the whole waveform (no spectral bands)
      colorMode: "track", ampFrac: 0.8, envSmooth: 1, smooth: 2, symmetric: false, ampGamma: 1, miniDyn: 1, miniGamma: 1,
    },
    barsAdditive: {                                        // ROUNDED BARS coloured by the 3-band ADDITIVE spectrum (tight bars, warm/cool split)
      colorMode: "additive", bandLoHz: 400, bandMidHz: 1200, bandHiHz: 5850, normPct: 93.5,
      loColor: "#ff1a00", midColor: "#6abf16", hiColor: "#6a57ff", bandNorm: true, normStrength: 0.85,
      gainLo: 1.15, gainMid: 0.95, gainHi: 0.72, addContrast: 1.7, addSat: 1, addLightFloor: 0.4, addLightAmp: 1, brightCeil: 0.86,
      smooth: 0, ampFrac: 0.732, envSmooth: 0, symmetric: false, ampGamma: 1, miniDyn: 1, miniGamma: 1, miniHeight: 20,
      bars: true, barW: 6, barGap: 1, barRound: 0.5,
      markerColor: "#ffffff", markerWidth: 1, playheadColor: "#ff3b30", playheadWidth: 1,
    },
  };
  const styleDefaults = (s) => { const c = Object.assign({}, DEFAULTS, STYLE_PRESETS[s]); c.stemAmpFrac = c.ampFrac; return c; };   // stems start at the style's own height
  // a "bars style" renders rounded bars (its preset sets bars:true) -> it gets the colour-scheme dropdown + bar-geometry
  // editor groups and picks its effective colour model from its own cfg.colorMode (not the fixed STYLE_MODE).
  const isBarsStyle = (s) => !!(STYLE_PRESETS[s] && STYLE_PRESETS[s].bars);

  // ---- state: presets (built-in + user) + the active preset ----------------
  // A "preset" is a named bundle of knob values. Built-ins live in code (STYLE_ORDER/STYLE_PRESETS); user presets are
  // created with "Save as" and stored through uiPrefs (ui.json in the data folder, so they travel). `current` is the active id (a built-in key OR a user id). A
  // preset's look (filled wave vs bars, colour model) is derivable from its own cfg (cfg.bars + cfg.colorMode), so the
  // editor + renderer treat every preset alike.
  const STORE_KEY = "waveStyleV1";
  let current = "rainbow2";                                 // fresh-install default = Rainbow (a saved `current` overrides below)
  const styleCfgs = {};                                     // BUILT-IN id -> full config object
  for (const s of STYLE_ORDER) styleCfgs[s] = styleDefaults(s);
  let userPresets = [];                                     // [{ id, name, cfg }] in display order
  let uidCounter = 0;

  const isBuiltin = (id) => STYLE_ORDER.indexOf(id) >= 0;
  const findUser = (id) => userPresets.find((p) => p.id === id) || null;
  const cfgOf = (id) => { const u = findUser(id); return u ? u.cfg : styleCfgs[id]; };   // the LIVE cfg object for any preset id
  const nameOf = (id) => isBuiltin(id) ? STYLE_LABEL[id] : (findUser(id)?.name || "Preset");
  const presetOrder = () => STYLE_ORDER.concat(userPresets.map((p) => p.id));            // built-ins first, then user presets
  const presetList = () => presetOrder().map((id) => ({ id, name: nameOf(id), builtin: isBuiltin(id) }));
  const newUserId = () => "u" + Date.now().toString(36) + (++uidCounter).toString(36);
  // sanitize a stored cfg: fill missing keys from DEFAULTS, drop anything unknown, migrate retired values
  // (colorMode "classic" -> the prism engine that replaced it; ampGamma 0 was the legacy "linear" -> 1).
  const cleanCfg = (raw) => {
    const c = Object.assign({}, DEFAULTS, raw || {});
    for (const k in c) if (!(k in DEFAULTS)) delete c[k];
    if (c.colorMode === "classic") c.colorMode = "prism";
    if (!(c.ampGamma > 0)) c.ampGamma = 1;
    if (!raw || !(raw.stemAmpFrac > 0)) c.stemAmpFrac = c.ampFrac;   // a style saved before the stem height keeps its look
    return c;
  };

  // migrate the old single-config setting ("waveColors") into the matching style slot, so a tuned look survives.
  function migrateLegacy() {
    let old = null;
    try { old = JSON.parse(uiPrefs.get("waveColors") || "null"); } catch (e) {}
    if (!old || typeof old !== "object") return false;
    const mode = old.colorMode === "additive" ? "additive" : old.colorMode === "track" ? "flat" : "rainbow2";
    const merged = Object.assign(styleDefaults(mode), old);
    delete merged.cfgVer; delete merged.preset;            // drop legacy-only keys
    merged.colorMode = STYLE_MODE[mode];                   // force the style's own model
    merged.bars = false;                                   // legacy bars-toggle never carries to a non-bars style
    for (const k in merged) if (!(k in DEFAULTS)) delete merged[k];
    if (!(merged.ampGamma > 0)) merged.ampGamma = 1;
    styleCfgs[mode] = merged;
    current = mode;                                         // keep the user's last-active look ON
    return true;
  }

  // load persisted presets (preferred) or migrate legacy or fall back to fresh defaults
  (function load() {
    let saved = null;
    try { saved = JSON.parse(uiPrefs.get(STORE_KEY) || "null"); } catch (e) {}
    if (saved && saved.ver === DEFAULTS.schemaVer && saved.cfgs) {
      if (saved.current === "rainbow") saved.current = "rainbow2";   // the classic rainbow retired into the prism Rainbow
      if (saved.current === "bars") saved.current = "barsAdditive";  // Rounded Bars retired -> the surviving bars look
      for (const s of STYLE_ORDER) {
        const c = Object.assign(styleDefaults(s), saved.cfgs[s] || {});
        if (!isBarsStyle(s)) c.colorMode = STYLE_MODE[s];     // fixed model per non-bars style; bars styles keep their user-chosen scheme
        else if (c.colorMode === "classic") c.colorMode = "prism";   // retired scheme on a bars style -> its successor
        c.bars = isBarsStyle(s);                               // rounded-bars mode is exclusive to the bars styles
        for (const k in c) if (!(k in DEFAULTS)) delete c[k];
        if (!(c.ampGamma > 0)) c.ampGamma = 1;                 // legacy "0 = linear" -> the honest 1
        if (!(saved.cfgs[s] && saved.cfgs[s].stemAmpFrac > 0)) c.stemAmpFrac = c.ampFrac;
        styleCfgs[s] = c;
      }
      if (Array.isArray(saved.user)) {                        // user presets (absent on older saves -> none, no schema bump needed)
        for (const p of saved.user) {
          if (!p || typeof p !== "object" || !p.id || !p.cfg) continue;
          userPresets.push({ id: String(p.id), name: String(p.name || "Preset"), cfg: cleanCfg(p.cfg) });
        }
      }
      if (presetOrder().indexOf(saved.current) >= 0) current = saved.current;   // a built-in OR a user id
    } else {
      // A save from a DIFFERENT schema version. Built-in style cfgs are code-defined (they just reset to defaults), but
      // user-CREATED presets are precious data - carry saved.user forward across the bump instead of silently dropping it.
      // The old code fell straight through to migrateLegacy(), which reads a different key and loses saved.user entirely.
      let carried = false;
      if (saved && Array.isArray(saved.user)) {
        for (const p of saved.user) {
          if (!p || typeof p !== "object" || !p.id || !p.cfg) continue;
          userPresets.push({ id: String(p.id), name: String(p.name || "Preset"), cfg: cleanCfg(p.cfg) });
          carried = true;
        }
        if (carried && presetOrder().indexOf(saved.current) >= 0) current = saved.current;   // keep the active preset if it survived the carry-forward
      }
      if (!carried) migrateLegacy();                       // no salvageable user presets -> first run on the new schema: inherit the old single look
    }
  })();

  // the ONE live config object index.html reads every frame — mutated in place, never replaced (keeps refs/closures valid).
  const cfg = {};
  let cfgVer = 0;                                           // bumped on every cfg write path; the prism LUT keys off it
  // OVERVIEW HEIGHT IS LAYOUT, NOT LOOK. cfg.miniHeight sizes every deck's overview and, through it, the deck row - so a
  // per-preset value made the decks step a pixel or two when the style CYCLED (an edited Additive copy carried a different
  // height from the others). One value for all presets, stored on its own (waveLayoutV1) and laid over cfg on every
  // apply; the editor's "Overview height" knob and the overview's right-drag write it here. First run inherits the
  // active preset's value so nothing jumps. Presets keep whatever miniHeight they hold, ignored.
  const LAYOUT_KEY = "waveLayoutV1";
  let layout = null;
  try { layout = JSON.parse(uiPrefs.get(LAYOUT_KEY) || "null"); } catch (e) {}
  if (!layout || typeof layout !== "object" || !(layout.miniHeight >= 14 && layout.miniHeight <= 80)) {
    const c0 = cfgOf(current) || styleCfgs[STYLE_ORDER[0]];
    layout = { miniHeight: (c0 && c0.miniHeight >= 14 && c0.miniHeight <= 80) ? c0.miniHeight : DEFAULTS.miniHeight };
  }
  const saveLayout = () => { try { uiPrefs.set(LAYOUT_KEY, JSON.stringify(layout)); } catch (e) {} };
  const applyLayout = () => { cfg.miniHeight = layout.miniHeight; };
  Object.assign(cfg, cfgOf(current) || styleCfgs[STYLE_ORDER[0]]);
  applyLayout();

  const save = () => {
    try { uiPrefs.set(STORE_KEY, JSON.stringify({ ver: DEFAULTS.schemaVer, current, cfgs: styleCfgs, user: userPresets })); } catch (e) {}
  };

  // Keep the SERVER's band crossovers in sync with the ACTIVE style on load. The 3-band analysis is computed server-side; a
  // server restart reverts it to its OWN defaults, so push ours once. Cheap: the server's audio decode is cached.
  fetch("/api/colorbands?lo=" + cfg.bandLoHz + "&mid=" + cfg.bandMidHz + "&hi=" + cfg.bandHiHz + "&pct=" + cfg.normPct, { cache: "no-store" }).catch(() => {});

  // ==========================================================================
  // THE COLOUR MODEL  (unchanged engine — do not retune here)
  // ==========================================================================
  const _hc = {};
  const hexC = (hex) => _hc[hex] || (_hc[hex] = [
    parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255,
  ]);
  const clip255 = (v) => { v = v * 255; return v < 0 ? 0 : v > 255 ? 255 : v | 0; };

  // ADDITIVE: each band tints its own colour, weighted + gamma'd, then SUMMED and clipped.
  function colorAdditive(L, M, H, amp01) {
    const g = cfg.addContrast;
    let wl = Math.pow(L < 0 ? 0 : L, g) * cfg.gainLo;
    let wm = Math.pow(M < 0 ? 0 : M, g) * cfg.gainMid;
    let wh = Math.pow(H < 0 ? 0 : H, g) * cfg.gainHi;
    // BAND NORMALIZE (partial, by normStrength): blend the raw weighted bands toward the dominant=1 version, so the HUE
    // reflects spectral BALANCE and stays vivid even where bin-averaging diluted every band toward zero; brightness comes
    // from amp01 below, so quiet stays dim. Full (=1) purifies the dominant band; raw (=0) keeps balance but dark quiet.
    if (cfg.bandNorm) {
      const mxb = Math.max(wl, wm, wh, 1e-6), st = cfg.normStrength == null ? 1 : cfg.normStrength;
      if (st >= 1) { wl /= mxb; wm /= mxb; wh /= mxb; }
      else { wl = wl * (1 - st) + (wl / mxb) * st; wm = wm * (1 - st) + (wm / mxb) * st; wh = wh * (1 - st) + (wh / mxb) * st; }
    }
    const lo = hexC(cfg.loColor), md = hexC(cfg.midColor), hi = hexC(cfg.hiColor);
    let r = lo[0] * wl + md[0] * wm + hi[0] * wh;
    let gg = lo[1] * wl + md[1] * wm + hi[1] * wh;
    let b = lo[2] * wl + md[2] * wm + hi[2] * wh;
    const s = cfg.addSat;
    if (s !== 1) { const lum = 0.299 * r + 0.587 * gg + 0.114 * b; r = lum + (r - lum) * s; gg = lum + (gg - lum) * s; b = lum + (b - lum) * s; }
    const bright = (cfg.addLightFloor + (1 - cfg.addLightFloor) * Math.min(1, (amp01 < 0 ? 0 : amp01) * cfg.addLightAmp)) * (cfg.brightCeil == null ? 1 : cfg.brightCeil);
    r *= bright; gg *= bright; b *= bright;
    return "rgb(" + clip255(r) + "," + clip255(gg) + "," + clip255(b) + ")";
  }

  // ---- Oklab helpers (PRISM model) -----------------------------------------
  // Blending designer colours in Oklab keeps the in-betweens perceptually smooth (no RGB-sum mud). Anchors are
  // converted once per hex and cached; per-column cost is a weighted sum + one Oklab->sRGB conversion.
  const _ok = {};
  function okC(hex) {
    let v = _ok[hex]; if (v) return v;
    const c = hexC(hex);
    const ln = [0, 0, 0];
    for (let i = 0; i < 3; i++) { const x = c[i]; ln[i] = x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }
    const l = Math.cbrt(0.4122214708 * ln[0] + 0.5363325363 * ln[1] + 0.0514459929 * ln[2]);
    const m = Math.cbrt(0.2119034982 * ln[0] + 0.6806995451 * ln[1] + 0.1073969566 * ln[2]);
    const s = Math.cbrt(0.0883024619 * ln[0] + 0.2817188376 * ln[1] + 0.6299787005 * ln[2]);
    return (_ok[hex] = [
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ]);
  }
  const _gam = (x) => x <= 0 ? 0 : x >= 1 ? 1 : (x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055);
  function okToRgb(L, a, b) {
    const l = L + 0.3963377774 * a + 0.2158037573 * b;
    const m = L - 0.1055613458 * a - 0.0638541728 * b;
    const s = L - 0.0894841775 * a - 1.2914855480 * b;
    const l3 = l * l * l, m3 = m * m * m, s3 = s * s * s;
    return [
      _gam( 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3),
      _gam(-1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3),
      _gam(-0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3),
    ];
  }

  // PRISM: the spectral centroid samples a SIX-stop designed gradient interpolated in Oklch (L/C linear, hue on the
  // short arc - chroma never collapses, so there is no grey/olive dead zone anywhere on the path). Stop positions
  // sit on measured centroid quintiles of real music (exponent ~1.4), so each colour band gets real screen time.
  const PRISM_POS = [0, 0.23, 0.36, 0.54, 0.67, 1];
  let _lutVer = -1, _lut = null;                            // rebuilt only when cfgVer moves (any knob/preset change)
  function spectrumLUT() {
    if (_lutVer === cfgVer && _lut) return _lut;
    const lch = [cfg.loColor, cfg.pairLoMid, cfg.midColor, cfg.pairMidHi, cfg.hiColor, cfg.topColor].map((hx) => {
      const o = okC(hx);
      return [o[0], Math.hypot(o[1], o[2]) * cfg.addSat, Math.atan2(o[2], o[1])];
    });
    const N = 512, lut = new Array(N);
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1);
      let s = 0; while (s < PRISM_POS.length - 2 && t > PRISM_POS[s + 1]) s++;
      const u = (t - PRISM_POS[s]) / (PRISM_POS[s + 1] - PRISM_POS[s]);
      const a0 = lch[s], a1 = lch[s + 1];
      let dh = a1[2] - a0[2];
      if (dh > Math.PI) dh -= 2 * Math.PI; else if (dh < -Math.PI) dh += 2 * Math.PI;
      const L = a0[0] + (a1[0] - a0[0]) * u, C = a0[1] + (a1[1] - a0[1]) * u, h = a0[2] + dh * u;
      lut[i] = okToRgb(L, C * Math.cos(h), C * Math.sin(h));
    }
    _lutVer = cfgVer; _lut = lut;
    return lut;
  }
  function colorPrism(L, M, H, amp01) {
    const g = cfg.addContrast;
    const wl = Math.pow(L < 0 ? 0 : L, g) * cfg.gainLo;
    const wm = Math.pow(M < 0 ? 0 : M, g) * cfg.gainMid;
    const wh = Math.pow(H < 0 ? 0 : H, g) * cfg.gainHi;
    const ws = wl + wm + wh;
    if (ws < 1e-7) return "rgb(13,16,22)";
    // range-remap the centroid onto the gradient: real music never leaves ~0.08..0.92 (bin-averaged bands always
    // carry some of every band), so stretch that measured range across the FULL gradient - kicks actually reach
    // the red endpoint and airy tops reach the violet one.
    const c = ((wm * cfg.midW + wh) / ws - 0.08) / 0.84;
    const lut = spectrumLUT();
    const idx = c <= 0 ? 0 : c >= 1 ? lut.length - 1 : (c * (lut.length - 1)) | 0;
    const base = lut[idx];
    let r = base[0], gg = base[1], b = base[2];
    // KICK OVERRIDE: red is reserved for bass DOMINANCE (the DJ's #1 landmark). The 1-D centroid cannot separate
    // "bass-dominant" from "warm mix" (kick columns always carry mid bleed -> they'd render gold), so when the raw
    // bass band clearly leads both others, pull the colour toward pure loColor - band-truth where it matters most.
    const lead = L - (M > H ? M : H);
    if (lead > 0.02) {
      const pull = Math.min(1, lead / 0.35) * 0.85;
      const lo = hexC(cfg.loColor);
      r += (lo[0] - r) * pull; gg += (lo[1] - gg) * pull; b += (lo[2] - b) * pull;
    }
    // white glow: LOUD broadband only (amp-gated), so quiet noise/tails keep their colour while drops flash white.
    const mx = Math.max(L, M, H), mn = Math.min(L, M, H), flat = mx > 1e-6 ? mn / mx : 0;
    const broad = Math.max(0, flat - cfg.broadThresh) / Math.max(1e-6, 1 - cfg.broadThresh);
    const wgl = cfg.broadWhite * broad * Math.min(1, (amp01 < 0 ? 0 : amp01) * 1.3);
    if (wgl > 0) { r += (1 - r) * wgl; gg += (1 - gg) * wgl; b += (1 - b) * wgl; }
    const bright = (cfg.addLightFloor + (1 - cfg.addLightFloor) * Math.min(1, (amp01 < 0 ? 0 : amp01) * cfg.addLightAmp)) * (cfg.brightCeil == null ? 1 : cfg.brightCeil);
    return "rgb(" + clip255(r * bright) + "," + clip255(gg * bright) + "," + clip255(b * bright) + ")";
  }

  function color(L, M, H, amp01) {
    return cfg.colorMode === "additive" ? colorAdditive(L, M, H, amp01) : colorPrism(L, M, H, amp01);
  }

  // ==========================================================================
  // STYLE SWITCHING + server-band sync
  // ==========================================================================
  let bandTimer = null;
  function pushServerBands() {
    clearTimeout(bandTimer);
    bandTimer = setTimeout(() => {
      const q = "lo=" + cfg.bandLoHz + "&mid=" + cfg.bandMidHz + "&hi=" + cfg.bandHiHz + "&pct=" + cfg.normPct;
      fetch("/api/colorbands?" + q, { cache: "no-store" }).catch(() => {});
    }, 250);
  }

  // make `id` the active preset: copy its config into the live cfg (in place), re-render, push server bands if moved.
  function applyPreset(id, { rebuildEditor = true } = {}) {
    const src = cfgOf(id);
    if (!src) return;                                      // unknown id -> ignore
    const prevServer = SERVER_KEYS.map((k) => cfg[k]);
    current = id;
    Object.assign(cfg, src);                               // mutate in place — never replace cfg
    applyLayout();                                         // the overview height is global - a style switch never moves the deck row
    cfgVer++;
    save();
    if (rebuildEditor) { refreshEditor(); renderFooter(); }
    if (SERVER_KEYS.some((k, i) => cfg[k] !== prevServer[i])) pushServerBands();
    if (WaveColors.onApply) WaveColors.onApply();
    if (WaveColors.onStyleChange) WaveColors.onStyleChange(current, nameOf(current));
  }

  function cycleStyle() {
    const order = presetOrder();
    const i = order.indexOf(current);
    applyPreset(order[(i + 1) % order.length]);
    return nameOf(current);
  }

  // revert a BUILT-IN preset to its baked default (no-op for user presets — they have no factory default).
  function resetStyle() {
    if (!isBuiltin(current)) return;
    styleCfgs[current] = styleDefaults(current);
    const prevServer = SERVER_KEYS.map((k) => cfg[k]);
    Object.assign(cfg, styleCfgs[current]);
    applyLayout();
    cfgVer++;
    save(); refreshEditor();
    if (SERVER_KEYS.some((k, i) => cfg[k] !== prevServer[i])) pushServerBands();
    if (WaveColors.onApply) WaveColors.onApply();
  }

  // snapshot the current live cfg as a NEW user preset and make it active.
  function savePresetAs(name) {
    const id = newUserId();
    userPresets.push({ id, name: String(name || "My preset").slice(0, 40), cfg: cleanCfg(cfg) });
    save();
    applyPreset(id);                                       // activate + refresh editor/footer + notify (rebuilds the dropdown)
    return id;
  }

  // rename a user preset (built-ins keep their fixed labels).
  function renamePreset(id, name) {
    const u = findUser(id); if (!u) return;
    u.name = String(name || u.name).slice(0, 40);
    save();
    if (WaveColors.onStyleChange) WaveColors.onStyleChange(current, nameOf(current));   // refresh the dropdown labels
  }

  // delete a user preset; if it was active, fall back to the first built-in.
  function deletePreset(id) {
    const i = userPresets.findIndex((p) => p.id === id); if (i < 0) return current;
    userPresets.splice(i, 1);
    save();
    if (current === id) applyPreset(STYLE_ORDER[0]);      // re-applies + refreshes footer + notifies
    else if (WaveColors.onStyleChange) WaveColors.onStyleChange(current, nameOf(current));
    return current;
  }

  const WaveColors = {
    cfg, color, defaults: DEFAULTS,
    onApply: null, onStyleChange: null,
    cycleStyle, resetStyle,
    set: (k, v) => applyKnobValue(k, v),                    // programmatic knob change (e.g. right-drag gestures) — clamps, persists, re-renders, keeps the editor in sync
    // preset registry (built-in + user)
    presets: presetList,                                   // [{id,name,builtin}] in display order — for building the picker
    currentPresetId: () => current,
    isBuiltin,
    applyPreset,
    savePresetAs, renamePreset, deletePreset,
    currentStyle: () => current,
    currentStyleLabel: () => nameOf(current),
    styleLabels: () => presetList().map((p) => p.name),
    mountEditor, refreshEditor,
  };
  window.WaveColors = WaveColors;

  // ==========================================================================
  // EDITOR — the per-style knob panel (mounted inside the Settings panel)
  // ==========================================================================
  // Each group may carry mode:"additive"|"prism" (space-separated for several) -> shown only when the current style renders with that model.
  const KNOBS = [
    { sec: "Shape and Smoothing", items: [
      { k: "ampFrac",   label: "Waveform height",    min: 0.3, max: 1, step: 0.01 },                       // applies to both (bar height on bar looks)
      { k: "stemAmpFrac", label: "Stem waveform height", min: 0.3, max: 1, step: 0.01 },
      { k: "ampGamma",  label: "Fullness (lower=denser)", min: 0.3, max: 1.5, step: 0.05, tick: true, draw: "wave" },
      { k: "envSmooth", label: "Shape smoothing",    min: 0,   max: 4, step: 1, draw: "wave" },
      { k: "smooth",    label: "Colour smoothing",   min: 0,   max: 5, step: 1, mode: "spectral", draw: "wave" },
      { k: "symmetric", label: "Symmetric (mirror)", type: "check", draw: "wave" },                        // bars are inherently symmetric
    ] },
    { sec: "Colour scheme", mode: "barsonly", items: [
      { k: "colorMode", label: "Colour scheme", type: "scheme" },
    ] },
    { sec: "Band colours", mode: "additive prism", items: [
      { k: "loColor",  label: "Bass colour",   type: "color" },
      { k: "midColor", label: "Mid colour",    type: "color" },
      { k: "hiColor",  label: "Treble colour", type: "color" },
    ] },
    { sec: "Spectrum colours", note: "between the bands", mode: "prism", items: [
      { k: "pairLoMid", label: "Low mids",   type: "color" },
      { k: "pairMidHi", label: "High mids",  type: "color" },
      { k: "topColor",  label: "Air (top)",  type: "color" },
    ] },
    { sec: "Band balance", mode: "additive prism", items: [
      { k: "gainLo",        label: "Bass gain",    min: 0, max: 2,   step: 0.02 },
      { k: "gainMid",       label: "Mid gain",     min: 0, max: 2,   step: 0.02 },
      { k: "gainHi",        label: "Treble gain",  min: 0, max: 2,   step: 0.02 },
      { k: "bandNorm",      label: "Vivid (band-normalize)", type: "check", mode: "additive" },
      { k: "normStrength",  label: "Vivid strength", min: 0, max: 1, step: 0.05, mode: "additive" },
      { k: "addContrast",   label: "Separation",   min: 0.5, max: 3.5, step: 0.05 },
      { k: "midW",          label: "Mid weight",   min: 0, max: 1, step: 0.02, mode: "prism" },
      { k: "addSat",        label: "Saturation",   min: 0.5, max: 2, step: 0.05 },
      { k: "addLightFloor", label: "Brightness floor", min: 0, max: 1, step: 0.02 },
      { k: "addLightAmp",   label: "Brightness range", min: 0.5, max: 2.5, step: 0.05 },
      { k: "brightCeil",    label: "Brightness ceiling", min: 0.6, max: 1, step: 0.02 },
    ] },
    { sec: "Broadband → white", mode: "prism", items: [
      { k: "broadThresh", label: "Threshold",      min: 0, max: 1, step: 0.01 },
      { k: "broadWhite",  label: "Whiteness",      min: 0, max: 1, step: 0.02 },
    ] },
    { sec: "Spectral bands", note: "recomputes analysis", mode: "spectral", items: [
      { k: "bandLoHz",  label: "Low / Mid split",  min: 80,   max: 800,  step: 10 },
      { k: "bandMidHz", label: "Mid center",       min: 300,  max: 3000, step: 10 },
      { k: "bandHiHz",  label: "Mid / High split", min: 1500, max: 9000, step: 50 },
      { k: "normPct",   label: "Normalize pct",    min: 80,   max: 100,  step: 0.5 },
    ] },
    { sec: "Track Overview", items: [
      { k: "miniHeight", label: "Overview height",  min: 14, max: 80, step: 1 },
      { k: "miniDyn",   label: "Dynamic range",    min: 0, max: 1,   step: 0.02 },
      { k: "miniGamma", label: "Contrast",         min: 0.5, max: 2, step: 0.05 },
    ] },
    { sec: "Rounded bars", note: "bar geometry", mode: "barsonly", items: [
      { k: "barW",     label: "Bar width",         min: 1, max: 14, step: 1 },
      { k: "barGap",   label: "Bar gap (density)", min: 0, max: 10, step: 1 },
      { k: "barRound", label: "Bar rounding",      min: 0, max: 1,  step: 0.05 },
    ] },
    { sec: "Warp markers", items: [
      { k: "liveMarkers", label: "Show Live warp markers", type: "check", noRebuild: true },   // always-on ticks; grid mode shows them regardless
      { k: "markerColor", label: "Marker colour", type: "color", noRebuild: true },
      { k: "markerWidth", label: "Marker width",  min: 1, max: 6, step: 1, noRebuild: true },
    ] },
    { sec: "Playhead", items: [
      { k: "playheadColor", label: "Playhead colour", type: "color", noRebuild: true },
      { k: "playheadWidth", label: "Playhead width",  min: 1, max: 6, step: 1, noRebuild: true },
    ] },
  ];
  // flat lookup k -> knob metadata (min/max/step/type), for programmatic value changes (WaveColors.set)
  const KNOB_BY_KEY = {};
  KNOBS.forEach((g) => g.items.forEach((it) => { KNOB_BY_KEY[it.k] = it; }));
  // set a numeric knob to an absolute value (clamped to its range, rounded to integer steps), persist, and re-render +
  // keep the editor controls in sync. Used by the right-drag height gestures in app.js. No-op for non-numeric knobs.
  function applyKnobValue(k, v) {
    const it = KNOB_BY_KEY[k];
    if (!it || it.type || !isFinite(v)) return;
    v = Math.max(it.min, Math.min(it.max, v));
    if (it.step >= 1) v = Math.round(v);
    setKnob(k, v);
    refreshEditor();
    if (SERVER_KEYS.indexOf(k) >= 0) pushServerBands();
    else if (WaveColors.onApply) WaveColors.onApply(k);
  }

  // The active LOOK — both read straight from the live cfg, so built-in and user presets are treated identically.
  const drawMode = () => cfg.bars ? "bars" : "wave";        // filled wave vs rounded bars (decides bar-geometry + which shape knobs apply)
  const effectiveMode = () => cfg.colorMode;                // colour model: "prism" | "additive" | "track"
  // a group is shown when: no mode (shared) | "barsonly" only on a bars look | "spectral" for band-driven (non-track)
  // models | mode CONTAINS the effective model (space-separated list, e.g. "additive prism"). Track-coloured looks
  // hide band/hue/spectral groups.
  const groupVisible = (mode) => {
    if (!mode) return true;
    if (mode === "barsonly") return drawMode() === "bars";
    if (mode === "spectral") return effectiveMode() !== "track";
    return mode.split(" ").indexOf(effectiveMode()) >= 0;
  };
  // a row is shown when BOTH its colour-model gate (mode) and its draw-mode gate (draw) pass.
  const itemVisible = (it) => (!it.mode || groupVisible(it.mode)) && (!it.draw || it.draw === drawMode());

  const CSS = `
  .styleEditor{font:12.5px/1.45 -apple-system,system-ui,sans-serif;color:#cdd5e6;}
  .styleEditor .cpgroup[hidden]{display:none;}
  .styleEditor .cprow[hidden]{display:none !important;}
  /* section header — matches the Settings panel section heads (muted grey, uppercase) with a clean hairline filler */
  .styleEditor h4{display:flex;align-items:center;gap:10px;font-size:10px;text-transform:uppercase;letter-spacing:.9px;
    color:#7e879b;margin:17px 0 9px;font-weight:700;}
  .styleEditor h4::after{content:"";flex:1;height:1px;background:#1f2632;}
  .styleEditor .cpgroup:first-child h4{margin-top:2px;}
  .styleEditor h4 span{color:#5a6275;font-weight:500;text-transform:none;letter-spacing:0;}
  /* slider row: label + value on top, full-width slider below */
  .styleEditor .cprow{padding:8px 0;}
  .styleEditor .cprow .top{display:flex;justify-content:space-between;align-items:center;margin-bottom:7px;}
  .styleEditor .cprow .top label{color:#e7ecf5;font-weight:500;}
  .styleEditor .cprow .val{width:52px;background:#0b0e15;border:1px solid #283041;border-radius:7px;color:#e7ecf5;
    font:600 11px ui-monospace,monospace;text-align:center;padding:3px 2px;outline:none;}
  .styleEditor .cprow .val:focus{border-color:#3a4760;color:#fff;}
  .styleEditor .slider-wrap{position:relative;display:block;}
  .styleEditor .slider-wrap .tick{position:absolute;top:50%;transform:translate(-50%,-50%);width:2px;height:11px;border-radius:1px;
    background:#ffd24a;box-shadow:0 0 0 1px rgba(8,11,16,.65);pointer-events:none;}
  .styleEditor .cprow input[type=range]{width:100%;height:4px;-webkit-appearance:none;appearance:none;border-radius:3px;
    background:#283041;outline:none;cursor:pointer;margin:0;}
  .styleEditor .cprow input[type=range].hue{background:linear-gradient(90deg,
    hsl(0,75%,52%),hsl(60,75%,52%),hsl(120,75%,52%),hsl(180,75%,52%),hsl(240,75%,52%),hsl(300,75%,52%),hsl(360,75%,52%));}
  .styleEditor .cprow input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:14px;height:14px;border-radius:50%;
    background:#e7ecf5;border:2px solid #0b0d13;cursor:pointer;}
  /* toggle + colour rows: label left, control right */
  .styleEditor .cprow.check{display:flex;justify-content:space-between;align-items:center;}
  .styleEditor .cprow.check > label{color:#e7ecf5;font-weight:500;}
  /* colour swatch chip - a dark rounded frame around the colour (opens the app-styled picker; replaces the native
     input[type=color], whose OS popup can't be themed). Framed like the editor's other inputs. */
  .styleEditor button.cpSwatch{position:relative;width:36px;height:22px;padding:0;border:1px solid #283041;border-radius:7px;
    background:#0b0e15;cursor:pointer;transition:border-color .12s;}
  .styleEditor button.cpSwatch:hover{border-color:#3a4760;}
  .styleEditor button.cpSwatch::after{content:"";position:absolute;inset:3px;border-radius:4px;background:var(--sw,#888);}
  /* the picker popover - a dark app-styled card (fixed, body-level, beside the swatch): SV square, hue strip,
     preview + hex, then two rows of app-palette swatches. Same card language as the app's menus/modals. */
  .cpPicker{position:fixed;z-index:80;width:218px;background:#11141c;border:1px solid #2a3140;border-radius:12px;
    box-shadow:0 18px 50px rgba(0,0,0,.6);padding:12px;display:flex;flex-direction:column;gap:11px;
    font:12px -apple-system,system-ui,sans-serif;color:#cdd5e6;animation:cpPop .14s ease-out;user-select:none;}
  @keyframes cpPop{from{opacity:0;transform:translateY(4px) scale(.985);}to{opacity:1;transform:none;}}
  .cpPicker .cpSV{position:relative;height:132px;border-radius:9px;cursor:crosshair;touch-action:none;}
  .cpPicker .cpSV .dot{position:absolute;width:13px;height:13px;border-radius:50%;border:2px solid #fff;
    box-shadow:0 0 0 1px rgba(0,0,0,.55), inset 0 0 0 1px rgba(0,0,0,.35);transform:translate(-50%,-50%);pointer-events:none;}
  .cpPicker .cpHue{position:relative;height:12px;border-radius:6px;cursor:pointer;touch-action:none;background:linear-gradient(90deg,
    hsl(0,75%,52%),hsl(60,75%,52%),hsl(120,75%,52%),hsl(180,75%,52%),hsl(240,75%,52%),hsl(300,75%,52%),hsl(360,75%,52%));}
  .cpPicker .cpHue .dot{position:absolute;top:50%;width:15px;height:15px;border-radius:50%;border:2px solid #fff;
    box-shadow:0 0 0 1px rgba(0,0,0,.55);transform:translate(-50%,-50%);pointer-events:none;}
  .cpPicker .cpRow{display:flex;align-items:center;gap:8px;}
  .cpPicker .cpPrev{width:32px;height:25px;border-radius:7px;border:1px solid #2a3140;flex:0 0 auto;}
  .cpPicker input.cpHex{flex:1 1 auto;min-width:0;background:#0b0e15;border:1px solid #283041;border-radius:7px;
    color:#e7ecf5;font:600 12px ui-monospace,monospace;padding:5px 8px;outline:none;}
  .cpPicker input.cpHex:focus{border-color:#3a4760;color:#fff;}
  .cpPicker .cpPal{display:grid;grid-template-columns:repeat(8,1fr);gap:6px;}
  .cpPicker .cpPal button{aspect-ratio:1;border-radius:6px;border:1px solid rgba(255,255,255,.08);cursor:pointer;padding:0;transition:border-color .12s;}
  .cpPicker .cpPal button:hover{border-color:rgba(255,255,255,.45);}
  /* toggle switch — identical to the Settings panel switch */
  .styleEditor .switch{position:relative;display:inline-block;width:38px;height:20px;flex:0 0 auto;cursor:pointer;}
  .styleEditor .switch input{position:absolute;opacity:0;width:0;height:0;}
  .styleEditor .switch .track{position:absolute;inset:0;border-radius:10px;background:#2a3140;transition:background .16s;}
  .styleEditor .switch .track::after{content:"";position:absolute;top:3px;left:3px;width:14px;height:14px;border-radius:50%;
    background:#c2ccdd;transition:transform .16s,background .16s;box-shadow:0 1px 2px rgba(0,0,0,.4);}
  .styleEditor .switch input:checked + .track{background:#d6aa49;}
  .styleEditor .switch input:checked + .track::after{transform:translateX(18px);background:#fff;}
  /* select (bars colour scheme) */
  .styleEditor .cprow.sel{display:flex;justify-content:space-between;align-items:center;}
  .styleEditor .cprow.sel label{color:#e7ecf5;font-weight:500;}
  .styleEditor .cprow.sel select{background:#0b0e15;border:1px solid #283041;border-radius:7px;color:#e7ecf5;
    font:600 11px system-ui;padding:5px 9px;outline:none;cursor:pointer;}
  .styleEditor .cprow.sel select:focus{border-color:#3a4760;}
  /* footer = a primary preset-management row (Save as / Reset | Rename+Delete) + a subtle secondary Copy */
  .styleEditor .foot{display:flex;flex-direction:column;gap:9px;margin-top:16px;}
  .styleEditor .foot-main{display:flex;gap:8px;}
  .styleEditor .foot-main button{flex:1 1 0;background:#1a1f2b;color:#cdd5e6;border:1px solid #2a3140;border-radius:7px;
    padding:7px;font:600 11px system-ui;cursor:pointer;transition:background .12s,color .12s,border-color .12s;}
  .styleEditor .foot-main button:hover{background:#222838;color:#fff;}
  .styleEditor .foot-main button.danger{color:#e6909a;border-color:#48262e;background:#1c1418;}
  .styleEditor .foot-main button.danger:hover,.styleEditor .foot-main button.armed{background:#3a1620;color:#ffd9de;border-color:#7a3b46;}
  .styleEditor .foot button.copy{align-self:flex-end;background:none;border:0;color:#6b7488;padding:2px 2px;
    font:600 11px system-ui;cursor:pointer;transition:color .12s;}
  .styleEditor .foot button.copy:hover{color:#cdd5e6;}
  /* inline name entry (Save as / Rename) — replaces the footer with one row: input + Save + Cancel */
  .styleEditor .foot.naming{flex-direction:row;}
  .styleEditor .foot.naming button{flex:0 0 auto;background:#1a1f2b;color:#cdd5e6;border:1px solid #2a3140;border-radius:7px;
    padding:7px 12px;font:600 11px system-ui;cursor:pointer;transition:background .12s,color .12s,border-color .12s;}
  .styleEditor .foot.naming button:hover{background:#222838;color:#fff;}
  .styleEditor .foot-input{flex:1 1 auto;min-width:0;background:#0b0e15;border:1px solid #283041;border-radius:7px;
    color:#e7ecf5;font:600 11px system-ui;padding:6px 8px;outline:none;}
  .styleEditor .foot-input:focus{border-color:#3a4760;color:#fff;}
  `;

  const fmt = (v, step) => {
    const dec = step >= 1 ? 0 : String(step).split(".")[1].length;
    return Number(v).toFixed(dec);
  };

  // ---- custom colour picker (dark, rounded, app-styled) - replaces the native input[type=color], whose OS-drawn
  // popup can't be themed. One picker at a time, floated at body level beside the swatch that opened it; drags on
  // the SV pad / hue strip stream live through onPick, so the waveforms recolour as you move.
  const CP_PAL = [
    "#e85555","#ef8b3f","#f2c24c","#4cbf5e","#2ec4be","#4f9cf2","#a673ee","#ec63aa",   // the hot-cue palette (CUE_PALETTE in app.js) - the app's core accents
    "#ffffff","#c2ccdd","#7e879b","#3a4760","#d6aa49","#39d078","#5fd0ff","#ab87ec",   // app UI tones: whites/greys, warm-VU gold, live green, snap blue, decks purple
  ];
  function hexToHsv(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim()); if (!m) return null;
    const n = parseInt(m[1], 16), r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
    const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b); let h = 0;
    if (d) { h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h *= 60; if (h < 0) h += 360; }
    return { h, s: mx ? d / mx : 0, v: mx };
  }
  function hsvToHex(h, s, v) {
    const f = (n) => { const k = (n + h / 60) % 6; return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255); };   // HSV kernel (NOT the h/30 HSL one - that flips the channels)
    const to2 = (x) => x.toString(16).padStart(2, "0");
    return "#" + to2(f(5)) + to2(f(3)) + to2(f(1));
  }
  let pickerEl = null, pickerFor = null, pickerUnbind = null, pickerClosedFor = null, pickerClosedAt = 0;
  function closePicker() {
    if (!pickerEl) return;
    pickerClosedFor = pickerFor; pickerClosedAt = performance.now();   // lets the owning swatch's follow-up click TOGGLE closed instead of reopening
    if (pickerUnbind) pickerUnbind();
    pickerEl.remove(); pickerEl = null; pickerFor = null; pickerUnbind = null;
  }
  // pointer-drag helper: capture on the pad, report the press and every move as fn(clientX, clientY, rect).
  function dragPad(el, fn) {
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault(); try { el.setPointerCapture(e.pointerId); } catch {}   // capture keeps the drag alive past the pad's edge; a synthetic pointer (automation) can't be captured - the drag still works inside the pad
      const r = el.getBoundingClientRect();
      const mv = (ev) => fn(ev.clientX, ev.clientY, r);
      const up = () => { el.removeEventListener("pointermove", mv); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); };
      el.addEventListener("pointermove", mv); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
      mv(e);
    });
  }
  function openPicker(anchor, hex, onPick) {
    closePicker();
    const clamp01 = (x) => Math.max(0, Math.min(1, x));
    let hsv = hexToHsv(hex) || { h: 0, s: 0, v: 1 };
    const el = document.createElement("div"); el.className = "cpPicker";
    const sv = document.createElement("div"); sv.className = "cpSV";
    const svDot = document.createElement("div"); svDot.className = "dot"; sv.appendChild(svDot);
    const hue = document.createElement("div"); hue.className = "cpHue";
    const hueDot = document.createElement("div"); hueDot.className = "dot"; hue.appendChild(hueDot);
    const row = document.createElement("div"); row.className = "cpRow";
    const prev = document.createElement("div"); prev.className = "cpPrev";
    const hexIn = document.createElement("input"); hexIn.className = "cpHex"; hexIn.type = "text";
    hexIn.maxLength = 7; hexIn.spellcheck = false; hexIn.autocomplete = "off";
    row.appendChild(prev); row.appendChild(hexIn);
    const pal = document.createElement("div"); pal.className = "cpPal";
    CP_PAL.forEach((c) => {
      const b = document.createElement("button"); b.type = "button"; b.style.background = c;
      b.onclick = () => { hsv = hexToHsv(c); paint(); emit(); };
      pal.appendChild(b);
    });
    el.appendChild(sv); el.appendChild(hue); el.appendChild(row); el.appendChild(pal);
    const cur = () => hsvToHex(hsv.h, hsv.s, hsv.v);
    function paint(skipHex) {
      sv.style.background = `linear-gradient(to top,#000,rgba(0,0,0,0)),linear-gradient(to right,#fff,rgba(255,255,255,0)),hsl(${hsv.h},100%,50%)`;
      svDot.style.left = (hsv.s * 100) + "%"; svDot.style.top = ((1 - hsv.v) * 100) + "%"; svDot.style.background = cur();
      hueDot.style.left = (hsv.h / 360 * 100) + "%"; hueDot.style.background = `hsl(${hsv.h},75%,52%)`;
      prev.style.background = cur();
      if (!skipHex && document.activeElement !== hexIn) hexIn.value = cur();
    }
    const emit = () => onPick(cur());
    dragPad(sv, (x, y, r) => { hsv.s = clamp01((x - r.left) / r.width); hsv.v = clamp01(1 - (y - r.top) / r.height); paint(); emit(); });
    dragPad(hue, (x, _y, r) => { hsv.h = clamp01((x - r.left) / r.width) * 360; paint(); emit(); });
    hexIn.addEventListener("input", () => { const p = hexToHsv(hexIn.value); if (p) { hsv = p; paint(true); emit(); } });
    hexIn.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") hexIn.blur(); else if (e.key === "Escape") closePicker(); });
    hexIn.addEventListener("blur", () => { if (pickerEl === el) paint(); });   // normalize a half-typed value back to the current colour
    paint();
    document.body.appendChild(el);
    // beside the swatch, to its LEFT (the editor lives in the right-edge settings sidebar), clamped on-screen
    const w = el.offsetWidth, hgt = el.offsetHeight, r = anchor.getBoundingClientRect();
    let left = r.left - w - 10; if (left < 6) left = Math.min(window.innerWidth - w - 6, r.right + 10);
    el.style.left = Math.round(left) + "px";
    el.style.top = Math.round(Math.min(Math.max(6, r.top + r.height / 2 - hgt / 2), Math.max(6, window.innerHeight - hgt - 6))) + "px";
    // dismissal, app pattern (djPopoverDismiss in app.js): pointerdown capture + SWALLOW a true outside press so it
    // can't fall through and scrub the waveform / move a control. A press on ANY swatch is not swallowed: it closes
    // this picker and its own click opens (or toggle-guards) the next - swatch-to-swatch hopping stays one click.
    const onDown = (e) => {
      if (el.contains(e.target)) return;
      if (!(e.target.closest && e.target.closest(".cpSwatch"))) { e.preventDefault(); e.stopPropagation(); }
      closePicker();
    };
    const onKey = (e) => { if (e.key === "Escape") closePicker(); };
    const scrollEl = document.getElementById("settingsPanel");
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", closePicker); window.addEventListener("resize", closePicker);
    if (scrollEl) scrollEl.addEventListener("scroll", closePicker);
    pickerUnbind = () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", closePicker); window.removeEventListener("resize", closePicker);
      if (scrollEl) scrollEl.removeEventListener("scroll", closePicker);
    };
    pickerEl = el; pickerFor = anchor;
  }

  let editorEl = null, inputs = null, groupEls = null, footEl = null, cssAdded = false;

  // ---- editor footer: the preset-management bar (Save as / Reset|Rename+Delete / Copy), rebuilt to match the active preset ----
  const mkFootBtn = (label, cls) => { const b = document.createElement("button"); b.type = "button"; b.textContent = label; if (cls) b.className = cls; return b; };
  function copyValues(btn) {
    const txt = JSON.stringify(cfg, null, 2);
    navigator.clipboard && navigator.clipboard.writeText(txt).then(
      () => { const t = btn.textContent; btn.textContent = "Copied"; setTimeout(() => (btn.textContent = t), 1200); },
      () => {}
    );
  }
  function renderFooter() {
    if (!footEl) return;
    footEl.className = "foot"; footEl.textContent = "";
    const main = document.createElement("div"); main.className = "foot-main";    // the primary preset actions, one even row
    const saveAs = mkFootBtn("Save as");
    saveAs.onclick = () => promptName("New preset name", "", (n) => savePresetAs(n));
    main.appendChild(saveAs);
    if (isBuiltin(current)) {
      const reset = mkFootBtn("Reset"); reset.onclick = () => resetStyle(); main.appendChild(reset);
    } else {
      const rename = mkFootBtn("Rename");
      rename.onclick = () => promptName("Rename preset", nameOf(current), (n) => renamePreset(current, n));
      main.appendChild(rename);
      const del = mkFootBtn("Delete", "danger"); let armed = false, t = null;       // two-click confirm (no blocking dialog)
      del.onclick = () => {
        if (!armed) { armed = true; del.textContent = "Delete?"; del.classList.add("armed"); t = setTimeout(() => { armed = false; del.textContent = "Delete"; del.classList.remove("armed"); }, 2500); return; }
        clearTimeout(t); deletePreset(current);                                       // -> applyPreset(first built-in) -> renderFooter()
      };
      main.appendChild(del);
    }
    footEl.appendChild(main);
    const copy = mkFootBtn("Copy values", "copy");                                  // secondary (export JSON) — subtle, off to the side
    copy.onclick = () => copyValues(copy);
    footEl.appendChild(copy);
  }
  // inline name entry (Save as / Rename) — replaces the footer buttons; no blocking browser dialog.
  function promptName(placeholder, initial, onOk) {
    if (!footEl) return;
    footEl.className = "foot naming"; footEl.textContent = "";
    const input = document.createElement("input"); input.className = "foot-input"; input.type = "text"; input.maxLength = 40;
    input.value = initial || ""; input.placeholder = placeholder; input.spellcheck = false;
    const ok = mkFootBtn("Save"), cancel = mkFootBtn("Cancel");
    const done = () => { const v = input.value.trim(); if (!v) { renderFooter(); return; } onOk(v); renderFooter(); };
    ok.onclick = done; cancel.onclick = () => renderFooter();
    input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") done(); else if (e.key === "Escape") renderFooter(); });
    footEl.appendChild(input); footEl.appendChild(ok); footEl.appendChild(cancel);
    input.focus(); input.select();
  }

  function mountEditor(host) {
    if (!host) return;
    if (editorEl) { host.appendChild(editorEl); refreshEditor(); return; }   // already built -> just re-attach
    if (!cssAdded) { const st = document.createElement("style"); st.textContent = CSS; document.head.appendChild(st); cssAdded = true; }

    editorEl = document.createElement("div"); editorEl.className = "styleEditor";
    inputs = {}; groupEls = [];

    KNOBS.forEach((group) => {
      const gEl = document.createElement("div"); gEl.className = "cpgroup";
      const h = document.createElement("h4");
      h.innerHTML = group.sec + (group.note ? '<span>' + group.note + '</span>' : '');
      gEl.appendChild(h);
      groupEls.push({ el: gEl, mode: group.mode || null });

      group.items.forEach((item) => {
        if (item.type === "check") {
          const row = document.createElement("div"); row.className = "cprow check";
          const lab = document.createElement("label"); lab.textContent = item.label;
          const sw = document.createElement("label"); sw.className = "switch";
          const box = document.createElement("input"); box.type = "checkbox"; box.checked = !!cfg[item.k];
          const trk = document.createElement("span"); trk.className = "track";
          sw.appendChild(box); sw.appendChild(trk);
          row.appendChild(lab); row.appendChild(sw); gEl.appendChild(row);
          inputs[item.k] = { box, item, row };
          box.addEventListener("change", () => { setKnob(item.k, box.checked); if (!item.noRebuild && WaveColors.onApply) WaveColors.onApply(); });
          return;
        }
        if (item.type === "color") {
          const row = document.createElement("div"); row.className = "cprow check";
          const lab = document.createElement("label"); lab.textContent = item.label;
          const sw = document.createElement("button"); sw.type = "button"; sw.className = "cpSwatch";
          const setSw = (hx) => sw.style.setProperty("--sw", hx);
          setSw(cfg[item.k]);
          sw.addEventListener("click", () => {
            if (pickerClosedFor === sw && performance.now() - pickerClosedAt < 400) { pickerClosedFor = null; return; }   // this same press just closed our own picker - a toggle, not a reopen
            openPicker(sw, cfg[item.k], (hx) => { setSw(hx); setKnob(item.k, hx); if (!item.noRebuild && WaveColors.onApply) WaveColors.onApply(); });
          });
          row.appendChild(lab); row.appendChild(sw); gEl.appendChild(row);
          inputs[item.k] = { setSw, item, row };
          return;
        }
        if (item.type === "scheme") {                              // bars styles: pick which colour MODEL drives the bars
          const row = document.createElement("div"); row.className = "cprow sel";
          const lab = document.createElement("label"); lab.textContent = item.label;
          const sel = document.createElement("select");
          [["prism", "Rainbow"], ["additive", "Additive"], ["track", "Flat"]].forEach(([v, t]) => { const o = document.createElement("option"); o.value = v; o.textContent = t; sel.appendChild(o); });
          sel.value = cfg.colorMode;
          row.appendChild(lab); row.appendChild(sel); gEl.appendChild(row);
          inputs[item.k] = { sel, item, row };
          sel.addEventListener("change", () => { setKnob("colorMode", sel.value); refreshEditor(); if (WaveColors.onApply) WaveColors.onApply(); });   // new scheme -> reveal its option groups + recolour
          return;
        }
        const row = document.createElement("div"); row.className = "cprow";
        const top = document.createElement("div"); top.className = "top";
        const lab = document.createElement("label"); lab.textContent = item.label;
        const val = document.createElement("input"); val.className = "val"; val.type = "text"; val.value = fmt(cfg[item.k], item.step);
        top.appendChild(lab); top.appendChild(val);
        const range = document.createElement("input");
        range.type = "range"; range.min = item.min; range.max = item.max; range.step = item.step; range.value = cfg[item.k];
        if (item.hue) range.className = "hue";
        row.appendChild(top);
        let tick = null;
        if (item.tick) {                                       // a reference tick at the style's DEFAULT value (the "where it should sit" anchor)
          const wrap = document.createElement("div"); wrap.className = "slider-wrap";
          tick = document.createElement("div"); tick.className = "tick";
          wrap.appendChild(range); wrap.appendChild(tick); row.appendChild(wrap);
        } else { row.appendChild(range); }
        gEl.appendChild(row);
        inputs[item.k] = { range, val, item, row, tick };

        const apply = (raw, fromText) => {
          let v = parseFloat(raw);
          if (!isFinite(v)) return;
          v = Math.max(item.min, Math.min(item.max, v));
          range.value = v;
          if (!fromText || document.activeElement !== val) val.value = fmt(v, item.step);
          setKnob(item.k, v);
          if (SERVER_KEYS.indexOf(item.k) >= 0) pushServerBands();
          else if (!item.noRebuild && WaveColors.onApply) WaveColors.onApply(item.k);
        };
        range.addEventListener("input", () => apply(range.value, false));
        val.addEventListener("change", () => apply(val.value, true));
        val.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") val.blur(); });
      });

      editorEl.appendChild(gEl);
    });

    footEl = document.createElement("div"); footEl.className = "foot";
    editorEl.appendChild(footEl);
    renderFooter();

    host.appendChild(editorEl);
    refreshEditor();
  }

  // write a knob through to BOTH the live cfg and the active preset's stored config (built-in or user), then persist.
  function setKnob(k, v) {
    if (k === "miniHeight") { layout.miniHeight = v; saveLayout(); cfg[k] = v; cfgVer++; return; }   // layout, not look: shared by every preset (see LAYOUT_KEY)
    cfg[k] = v; cfgVer++; const c = cfgOf(current); if (c) c[k] = v; save();
  }

  // position a knob's reference tick at the current style's DEFAULT value (uses % + thumb-px so it's width-independent).
  function placeTick(it, r) {
    if (!r || !r.tick) return;
    const def = styleDefaults(current)[it.k];
    if (!isFinite(def)) { r.tick.style.display = "none"; return; }
    r.tick.style.display = "";
    const frac = Math.max(0, Math.min(1, (def - it.min) / (it.max - it.min)));
    r.tick.style.left = `calc(${(frac * 100).toFixed(3)}% + ${(6.5 - frac * 13).toFixed(3)}px)`;   // 13px = slider thumb width
    r.tick.title = "Default " + fmt(def, it.step);
  }

  // sync every control from cfg + re-evaluate group/row visibility for the current style (after cycle/reset/edit).
  function refreshEditor() {
    if (!editorEl) return;
    closePicker();   // the preset (and its colours) may have changed under an open picker - stale, drop it
    groupEls.forEach((g) => { g.el.hidden = !groupVisible(g.mode); });
    KNOBS.forEach((g) => g.items.forEach((it) => {
      const r = inputs[it.k]; if (!r) return;
      if (r.row && (it.mode || it.draw)) r.row.hidden = !itemVisible(it);   // per-item visibility (colour-model AND draw-mode gates; e.g. Colour smoothing only on band-driven WAVE looks)
      if (it.type === "check") r.box.checked = !!cfg[it.k];
      else if (it.type === "color") r.setSw(cfg[it.k]);
      else if (it.type === "scheme") r.sel.value = cfg.colorMode;
      else { r.range.value = cfg[it.k]; r.val.value = fmt(cfg[it.k], it.step); placeTick(it, r); }
    }));
  }

  // initial server-band push already done above; nothing else to mount until index.html calls mountEditor.
})();
