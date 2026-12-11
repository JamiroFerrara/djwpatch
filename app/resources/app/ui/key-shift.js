// key-shift.js - KEY SHIFT math (docs/key-shift.md). Pure. Loads as a classic script (window.KeyShift) AND as an ES module
// (server key-shift.js re-exports it), so the server, the deck and the Library's Match run one copy.
// One semitone up = +7 Camelot steps; transposition never changes the letter.
(function (root) {
  "use strict";
  const SEMI_CAP = 12;       // the shift cap in semitones (Live allows +/-48)
  const SYNC_CAP = 3;        // the solver's cap; the 6-key rule never needs more than 2
  const FINE_MAX = 49;       // Live flips BOTH +/-50 edges of pitch_fine (50 reads -50, -50 reads 50)
  const COARSE_MAX = 48;     // pitch_coarse range (out of range is refused)

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const z = (v) => (v === 0 ? 0 : v);                                  // no -0 leaks into a comparison or a label
  const wrap12 = (n) => ((((n - 1) % 12) + 12) % 12) + 1;

  // "8A" -> { n: 8, l: "A" }; anything that is not a Camelot key -> null.
  function camParse(k) {
    const m = /^(\d{1,2})\s*([ab])$/i.exec(String(k == null ? "" : k).trim());
    if (!m) return null;
    const n = +m[1];
    return n >= 1 && n <= 12 ? { n, l: m[2].toUpperCase() } : null;
  }
  // The smallest signed representative of a semitone count mod 12, in -5..+6.
  function foldSemis(x) { const s = ((Math.round(x) % 12) + 12) % 12; return z(s > 6 ? s - 12 : s); }
  // A Camelot key moved by whole semitones. The letter never changes.
  function shiftCam(cam, semis) {
    const p = camParse(cam);
    if (!p || !Number.isFinite(semis)) return null;
    return wrap12(p.n + 7 * Math.round(semis)) + p.l;
  }
  // THE 6-KEY RULE: within one step on the circle of fifths, either letter. Match and the deck solver both read it.
  function keyCompatible(a, b) {
    const A = camParse(a), B = camParse(b);
    if (!A || !B) return false;
    const d = (((A.n - B.n) % 12) + 12) % 12;
    return d === 0 || d === 1 || d === 11;
  }
  // How a landing key relates to the reference, strongest first. null = not compatible.
  function relation(landing, ref) {
    const A = camParse(landing), B = camParse(ref);
    if (!A || !B) return null;
    const d = (((A.n - B.n) % 12) + 12) % 12;
    if (d === 0) return A.l === B.l ? "same key" : "relative";
    if (d === 1 || d === 11) return A.l === B.l ? "neighbour" : "diagonal";
    return null;
  }
  // The three compatible landings (reference number and its neighbours, deck's letter): smallest shift, then centre, then up.
  function syncCandidates(deckCam, refCam) {
    const p = camParse(deckCam), r = camParse(refCam);
    if (!p || !r) return [];
    const out = [r.n, wrap12(r.n - 1), wrap12(r.n + 1)].map((t) => {
      const semis = foldSemis(7 * (t - p.n)), key = t + p.l;
      return { semis, key, rel: relation(key, refCam), centre: t === r.n };
    });
    return out.sort((a, b) => (Math.abs(a.semis) - Math.abs(b.semis)) || (Number(b.centre) - Number(a.centre)) || (b.semis - a.semis));
  }
  // THE SOLVER: the smallest shift that makes the deck compatible, or null (unknown key, or past the cap).
  function syncSolve(deckCam, refCam) {
    const c = syncCandidates(deckCam, refCam)[0];
    return c && Math.abs(c.semis) <= SYNC_CAP ? c : null;
  }
  // The double-click: sync, or reset when the deck already sits exactly on the sync result.
  function syncAction(shiftCents, solved, toggle) {
    if (!solved) return { action: "none" };
    const want = solved.semis * 100;
    if (toggle && Math.round(shiftCents || 0) === want) return { action: "reset", shiftCents: 0 };
    return { action: "set", shiftCents: z(want) };
  }
  // THE SOUNDING KEY: the folded file key moved by the clip's TOTAL transpose (base + shift), to the nearest semitone.
  function soundingKey(fileCam, totalCents) { return shiftCam(fileCam, Math.round((totalCents || 0) / 100)); }
  // THE SPLIT. NEAREST semitone: toward zero, 175 = 1 + 75, which Live wraps to -25 (a semitone wrong). The remainder is clamped
  // to +/-49 because Live flips BOTH +/-50 edges of Detune (measured; costs at most 1 cent).
  function split(total) {
    const t = Math.round(Number(total) || 0);
    const coarse = Math.round(t / 100);
    return { coarse: z(coarse), fine: z(clamp(t - 100 * coarse, -FINE_MAX, FINE_MAX)) };
  }
  const pairCents = (pair) => (pair ? (pair.coarse || 0) * 100 + (pair.fine || 0) : 0);
  // split(base + shift), except that a whole-semitone shift moves Transpose alone, so a Detune reading +/-50 is never rewritten.
  function pitchTarget(base, shiftCents) {
    const b = { coarse: (base && base.coarse) || 0, fine: (base && base.fine) || 0 };
    const s = Math.round(shiftCents || 0);
    const t = s % 100 === 0 ? { coarse: b.coarse + s / 100, fine: b.fine } : split(pairCents(b) + s);
    return { coarse: z(clamp(t.coarse, -COARSE_MAX, COARSE_MAX)), fine: z(t.fine) };
  }
  // Live flips both edges: a Detune reading -50 is restored by writing 50, and vice versa (measured).
  function fineWriteValue(f) { return f === 50 ? -50 : f === -50 ? 50 : f; }
  // WRITE ONLY WHAT CHANGED: the property sets that take the clip from `cur` to `target`, coarse first.
  function pitchWrites(cur, target) {
    const w = [];
    if (!cur || cur.coarse !== target.coarse) w.push(["pitch_coarse", target.coarse]);
    if (!cur || Math.abs((cur.fine || 0) - target.fine) > 1e-6) w.push(["pitch_fine", fineWriteValue(target.fine)]);
    return w;
  }
  // A shift request clamped to the cap, in whole cents.
  function clampShift(cents) { return z(clamp(Math.round(Number(cents) || 0), -SEMI_CAP * 100, SEMI_CAP * 100)); }
  // The dim suffix: "" at 0, "+2", "-1", or "+2 -15" when cents are set ("+0 +15" for cents alone).
  function shiftLabel(shiftCents) {
    const s = Math.round(shiftCents || 0);
    if (!s) return "";
    const semis = z(Math.round(s / 100)), cents = z(s - 100 * semis);
    const sg = (v) => (v > 0 ? "+" + v : String(v));
    return cents ? `${semis ? sg(semis) : "+0"} ${sg(cents)}` : sg(semis);
  }
  // Unwarped: Live resamples (+12 measured at 2.011x). Re-Pitch: Live stores the value but IGNORES it and does not refuse the write.
  const REPITCH = 3;
  function shiftRefusal(deck) {
    if (!deck) return "empty";
    if (deck.warping === false) return "unwarped";
    if (deck.warpMode === REPITCH) return "repitch";
    return null;
  }
  // THE Camelot wheel colour (musical-key.js re-exports it): each number one hue, B brighter, A deeper.
  function hslToHex(h, s, l) {
    const a = s * Math.min(l, 1 - l);
    const f = (n) => { const k = (n + h / 30) % 12; const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
      return Math.round(255 * c).toString(16).padStart(2, "0"); };
    return "#" + f(0) + f(8) + f(4);
  }
  function camelotColor(cam) {
    const m = /^(\d+)([AB])$/.exec(cam || "");
    if (!m) return "#8a93a6";
    const hue = (290 + (+m[1] - 1) * 30) % 360;
    const major = m[2] === "B";
    return hslToHex(hue, major ? 0.62 : 0.66, major ? 0.66 : 0.61);
  }

  root.KeyShift = Object.freeze({
    SEMI_CAP, SYNC_CAP, FINE_MAX, COARSE_MAX, REPITCH,
    camParse, foldSemis, shiftCam, keyCompatible, relation, syncCandidates, syncSolve, syncAction,
    soundingKey, split, pitchTarget, pairCents, fineWriteValue, pitchWrites, clampShift, shiftLabel, shiftRefusal, camelotColor,
  });
})(typeof window !== "undefined" ? window : globalThis);
