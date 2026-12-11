// beat-detect.js - constant-tempo BPM + downbeat estimation (pure DSP, runs in the analysis worker). Bench: tools/grid-bench.mjs. docs/beatgrid.md 5
// TEMPO: bass onset autocorrelation with a harmonic comb + range prior + tag nudge. PRECISION: onset ATTACK times (~1 ms), kickness-weighted phase,
// a robust weighted fit, tempo finalized by lowest residual among {fit, tag, integer snap}, a 2x/0.5x level check. DOWNBEAT: four voters on the lines.
// Returns { bpm, conf, anchorSec (decoder time; the caller adds the MP3 shift), downConf, fit { level, cov, madMs, matched, beats, ratio, ramp?, ... } }.

// Bump when detection changes materially: grids the APP set under an older version re-classify (human grids exempt).
export const DETECT_VER = 2;

const TARGET_FS = 11025;
const HOP = 128;                       // ~11.6 ms at 11025
const MAX_ANALYZE_SEC = 180;           // tempo/phase from the first 3 minutes (plenty; keeps it ~fast)

function envelopes(ch0, ch1, sr) {
  const factor = Math.max(1, Math.round(sr / TARGET_FS));
  const fs = sr / factor;
  const nIn = Math.min(ch0.length, Math.floor(MAX_ANALYZE_SEC * sr));
  const n = Math.floor(nIn / factor);
  const mono = new Float32Array(n);
  for (let i = 0, s = 0; i < n; i++, s += factor) {
    let acc = 0;
    for (let k = 0; k < factor; k++) { const j = s + k; acc += ch1 ? (ch0[j] + ch1[j]) * 0.5 : ch0[j]; }
    mono[i] = acc / factor;
  }
  const aBass = 1 - Math.exp(-2 * Math.PI * 150 / fs);     // one-pole low-pass ~150 Hz = the kick band
  const aSub = 1 - Math.exp(-2 * Math.PI * 80 / fs);       // CASCADED (12 dB/oct) ~80 Hz sub: true kicks live here;
  const aMidL = 1 - Math.exp(-2 * Math.PI * 3000 / fs);    //   clap bodies (~190 Hz) and 110+ Hz pad stacks mostly don't
  const relB = Math.exp(-1 / (0.050 * fs));                // attack-instant / release-50ms follower: rises the sample
  const relM = Math.exp(-1 / (0.030 * fs));                //   the hit starts, so the ATTACK time survives in fine time
  const relF = Math.exp(-1 / (0.008 * fs));                // FAST-release sub follower: tracks the actual sub level;
  const frames = Math.max(0, Math.floor((n - HOP) / HOP)); //   the slow one bled a rolling-bass note into the pre-beat
  const eBass = new Float32Array(frames), eFull = new Float32Array(frames), eMid = new Float32Array(frames), eHi = new Float32Array(frames);
  const fineB = new Float32Array(frames * HOP), fineM = new Float32Array(frames * HOP),
        fineS = new Float32Array(frames * HOP), fineSF = new Float32Array(frames * HOP);
  let lp = 0, sub1 = 0, sub2 = 0, midlp = 0, fb = 0, fm = 0, fsv = 0, fsf = 0;
  for (let f = 0; f < frames; f++) {
    let sb = 0, sf = 0, sm = 0, sh = 0;
    const off = f * HOP;
    for (let i = 0; i < HOP; i++) {
      const x = mono[off + i];
      lp += aBass * (x - lp);
      sub1 += aSub * (x - sub1); sub2 += aSub * (sub1 - sub2);
      const hi = x - lp;                                   // >150 Hz
      midlp += aMidL * (hi - midlp);                       // 150..3000 Hz
      const hiRes = hi - midlp;                            // >3000 Hz (hats/air) - a REAL band, not energy algebra
      sb += lp * lp; sf += x * x; sm += midlp * midlp; sh += hiRes * hiRes;
      const ab = Math.abs(lp), am = Math.abs(midlp), as = Math.abs(sub2);
      fb = ab > fb ? ab : fb * relB; fineB[off + i] = fb;
      fm = am > fm ? am : fm * relM; fineM[off + i] = fm;
      fsv = as > fsv ? as : fsv * relB; fineS[off + i] = fsv;
      fsf = as > fsf ? as : fsf * relF; fineSF[off + i] = fsf;
    }
    eBass[f] = sb / HOP; eFull[f] = sf / HOP; eMid[f] = sm / HOP; eHi[f] = sh / HOP;
  }
  return { eBass, eFull, eMid, eHi, fineB, fineM, fineS, fineSF, hopSec: HOP / fs, fs };
}

function onsets(e) {
  // log-energy flux with a floor 40 dB under the TRACK's peak (a leak from silence fabricated half-beat periodicity).
  let maxE = 0; for (let i = 0; i < e.length; i++) if (e[i] > maxE) maxE = e[i];
  const floor = Math.max(1e-10, 1e-4 * maxE);
  const o = new Float32Array(e.length);
  for (let i = 1; i < e.length; i++) {
    const d = Math.log10(Math.max(e[i], floor)) - Math.log10(Math.max(e[i - 1], floor));
    o[i] = d > 0 ? d : 0;
  }
  return o;
}

// ---- PRECISION stage helpers ----

// Onset ATTACK times: flux maxima pick hits, each refined to the earliest crossing of floor + 0.22*(peak - floor) within +-30 ms. Salience = the log rise.
// `fineSub` adds `sub` = the rise in the <= 90 Hz band (~2+ for a kick, ~0 for claps/pad pumps).
function extractOnsets(flux, fine, hopSec, fs, minGapSec, fineSub = null) {
  const nF = flux.length, win = Math.round(0.030 * fs), out = [];
  let maxFx = 0; for (let i = 0; i < nF; i++) if (flux[i] > maxFx) maxFx = flux[i];
  if (maxFx <= 0) return out;
  const thr = 0.06 * maxFx, minGapF = Math.max(1, Math.round(minGapSec / hopSec));
  for (let f = 1; f < nF - 1; f++) {
    if (flux[f] < thr || flux[f] < flux[f - 1] || flux[f] < flux[f + 1]) continue;
    let isMax = true;                                      // local max over the min-gap neighbourhood
    for (let g = Math.max(0, f - minGapF); g <= Math.min(nF - 1, f + minGapF); g++) if (flux[g] > flux[f]) { isMax = false; break; }
    if (!isMax) continue;
    const c = Math.round((f + 0.5) * hopSec * fs);         // centre of the flux frame, in fine samples
    const a = Math.max(1, c - win), b = Math.min(fine.length - 1, c + win);
    if (b <= a) continue;
    let pk = 0, pkI = a;
    for (let i = a; i <= b; i++) if (fine[i] > pk) { pk = fine[i]; pkI = i; }
    if (pk <= 0) continue;
    let fl = pk;                                           // floor = the quietest fine sample in the 40 ms before the window
    for (let i = Math.max(0, a - Math.round(0.040 * fs)); i < a; i++) if (fine[i] < fl) fl = fine[i];
    const target = fl + 0.22 * (pk - fl);
    let t = pkI;
    for (let i = pkI; i > a; i--) if (fine[i - 1] < target && fine[i] >= target) {
      const frac = (target - fine[i - 1]) / Math.max(1e-12, fine[i] - fine[i - 1]);
      t = i - 1 + frac; break;
    }
    const sal = Math.log10(Math.max(pk, 1e-9)) - Math.log10(Math.max(fl, 0.02 * pk, 1e-9));
    const o = { t: t / fs, sal: Math.max(0.05, sal) * flux[f], atk: Math.max(0, pkI / fs - t / fs) };
    if (fineSub) {
      let pkS = 0;                                         // ABSOLUTE sub peak (normalized by the caller against the
      for (let i = a; i <= b; i++) if (fineSub[i] > pkS) pkS = fineSub[i];   // track's sub scale) - a log rise from
      o.subPk = pkS;                                       // near-silence saturates and made claps look like kicks
    }
    out.push(o);
  }
  return out;
}

// Circular phase density at period `spb` over weighted onsets -> the dominant phase (2 ms bins, +-1-bin smear).
function phaseDensity(ons, spb) {
  const bins = Math.max(8, Math.round(spb / 0.002)), h = new Float64Array(bins);
  for (const o of ons) {
    const x = ((o.t % spb) + spb) % spb;
    const b = Math.floor(x / spb * bins);
    h[b] += o.sal; h[(b + 1) % bins] += o.sal * 0.5; h[(b + bins - 1) % bins] += o.sal * 0.5;
  }
  let best = 0, bi = 0;
  for (let b = 0; b < bins; b++) if (h[b] > best) { best = h[b]; bi = b; }
  return (bi + 0.5) / bins * spb;
}

// Robust weighted fit of onset time ~ phi + k*spb (Tukey cut at 3*MAD); null when too few survive; cov = matched share.
function fitGrid(ons, spb0, phi0, audible) {
  let spb = spb0, phi = phi0;
  let inl = null, madMs = 25;
  for (let round = 0; round < 3; round++) {
    const tol = Math.min(0.045, Math.max(0.012, 3 * madMs / 1000)) + (round === 0 ? 0.010 : 0);
    inl = [];
    for (const o of ons) {
      const k = Math.round((o.t - phi) / spb);
      const r = o.t - (phi + k * spb);
      if (Math.abs(r) <= tol && k >= 0) inl.push({ k, t: o.t, sal: o.sal, r });
    }
    if (inl.length < 8) return null;
    const devs = inl.map((p) => Math.abs(p.r)).sort((a, b) => a - b);
    madMs = Math.max(1, devs[Math.floor(devs.length / 2)] * 1000);
    let sw = 0, sk = 0, st = 0, skk = 0, skt = 0;
    for (const p of inl) {
      const w = p.sal / (1 + Math.pow(Math.abs(p.r) * 1000 / (3 * madMs), 2));
      sw += w; sk += w * p.k; st += w * p.t; skk += w * p.k * p.k; skt += w * p.k * p.t;
    }
    const den = sw * skk - sk * sk;
    if (Math.abs(den) < 1e-9 || inl[inl.length - 1].k === inl[0].k) {           // no beat-index spread -> phase only
      phi = st / sw - spb * (sk / sw);
    } else {
      const slope = (sw * skt - sk * st) / den;
      if (slope > 0.2 && slope < 1.2) spb = slope;                              // sanity: never walk off the octave
      phi = (st - spb * sk) / sw;
    }
  }
  const matched = new Set(inl.map((p) => p.k));
  let audCount = 0, hit = 0;
  for (const k of audible) { audCount++; if (matched.has(Math.round((k - phi) / spb))) hit++; }
  const cov = audCount ? hit / audCount : 0;
  return { spb, phi, madMs, matched: inl.length, cov };
}

// Re-fit ONLY the phase with a fixed period (trimmed weighted mean of residuals). Used to score tempo candidates.
function refitPhase(ons, spb, phi0) {
  let phi = phi0;
  for (let round = 0; round < 2; round++) {
    const res = [];
    for (const o of ons) {
      const k = Math.round((o.t - phi) / spb);
      const r = o.t - (phi + k * spb);
      if (Math.abs(r) <= 0.030) res.push({ r, sal: o.sal });
    }
    if (res.length < 6) return null;
    const devs = res.map((p) => Math.abs(p.r)).sort((a, b) => a - b);
    const mad = Math.max(0.001, devs[Math.floor(devs.length / 2)]);
    let sw = 0, sr = 0, n = 0;
    for (const p of res) {
      if (Math.abs(p.r) > 3.5 * mad + 0.002) continue;
      sw += p.sal; sr += p.sal * p.r; n++;
    }
    if (!sw) return null;
    phi += sr / sw;
    if (round === 1) {
      const madMs = mad * 1000;
      return { phi, madMs, matched: n };
    }
  }
  return null;
}

// ---- TEMPO RAMP: does the tempo HOLD? The phase of one tempogram bin per window at the FITTED period, unwrapped window to window, then a robust quadratic
// (linear = period error, quadratic = drift). Never unwrap per onset (an offbeat at +-pi walks 128 to 150). null = NO VERDICT, not "constant". ----
const RAMP_WIN_SEC = 3, RAMP_MIN_R = 0.55, RAMP_MIN_COV = 0.5;
// The verdict gate in PERCENT across the span, calibrated between true positives and constant-tempo readings (docs/beatgrid.md).
export const RAMP_OK_PCT = 0.10;
// ...and the step-ness (J) above which the reading is an EDIT, not a ramp: ramp ~0.18, edit 0.71, flat ~0.91.
export const RAMP_STEP_J = 0.50;
function tempoRamp(ons, phi, spb) {
  if (!ons || ons.length < 24 || !(spb > 0)) return null;
  let t0 = Infinity, t1 = -Infinity;
  for (const o of ons) { if (o.t < t0) t0 = o.t; if (o.t > t1) t1 = o.t; }
  const span = t1 - t0;
  if (!(span > 8 * RAMP_WIN_SEC)) return null;
  const nW = Math.floor(span / RAMP_WIN_SEC);
  // bucket once; every harmonic reads the same buckets
  const buck = Array.from({ length: nW }, () => []);
  for (const o of ons) { const w = Math.floor((o.t - t0) / RAMP_WIN_SEC); if (w >= 0 && w < nW) buck[w].push(o); }
  // HARMONIC PICK: some patterns cancel the first harmonic; score {1,2,4} by concentration and take the clearest.
  let best = null;
  for (const m of [1, 2, 4]) {
    let re = 0, im = 0, sw = 0;
    for (const o of ons) { const a = 2 * Math.PI * m * (o.t - phi) / spb; re += o.sal * Math.cos(a); im += o.sal * Math.sin(a); sw += o.sal; }
    const R = sw > 0 ? Math.hypot(re, im) / sw : 0;
    if (!best || R > best.R) best = { m, R };
  }
  const m = best.m;
  // one phasor per window
  const pts = [];
  for (let w = 0; w < nW; w++) {
    const list = buck[w];
    if (list.length < 3) continue;
    let re = 0, im = 0, sw = 0;
    for (const o of list) { const a = 2 * Math.PI * m * (o.t - phi) / spb; re += o.sal * Math.cos(a); im += o.sal * Math.sin(a); sw += o.sal; }
    if (!(sw > 0)) continue;
    const R = Math.hypot(re, im) / sw;
    if (R < RAMP_MIN_R) continue;
    pts.push({ t: t0 + (w + 0.5) * RAMP_WIN_SEC, th: Math.atan2(im, re) / (2 * Math.PI * m), R });   // th = phase offset in BEATS
  }
  if (pts.length < 8 || pts.length / nW < RAMP_MIN_COV) return null;
  // unwrap: the ambiguity is one beat / m
  const per = 1 / m;
  for (let i = 1; i < pts.length; i++) {
    const d = pts[i].th - pts[i - 1].th;
    pts[i].th -= Math.round(d / per) * per;
  }
  // robust quadratic th(t) = a + b*(t-tc) + c*(t-tc)^2, Tukey reweighted
  const tc = (pts[0].t + pts[pts.length - 1].t) / 2;
  let W = pts.map((p) => p.R), coef = null;
  for (let round = 0; round < 3; round++) {
    coef = wlsQuad(pts, tc, W);
    if (!coef) return null;
    if (round === 2) break;
    const res = pts.map((p, i) => Math.abs(p.th - quadAt(coef, p.t - tc)));
    const srt = res.slice().sort((a, b) => a - b);
    const mad = Math.max(1e-4, srt[Math.floor(srt.length / 2)]);
    W = pts.map((p, i) => { const u = res[i] / (4 * mad); return p.R * (u >= 1 ? 0 : (1 - u * u) * (1 - u * u)); });
  }
  const fitSpan = pts[pts.length - 1].t - pts[0].t;
  // RAMP vs STEP: a splice moves the curve in one hop (a quadratic through steps reads as drift); judge the shape on the LINEAR-detrended curve.
  const det = pts.map((p) => p.th - (coef[0] + coef[1] * (p.t - tc)));
  let maxJump = 0;
  for (let i = 1; i < det.length; i++) maxJump = Math.max(maxJump, Math.abs(det[i] - det[i - 1]));
  const ds = det.slice().sort((a, b) => a - b);
  const travel = ds[Math.floor(ds.length * 0.97)] - ds[Math.floor(ds.length * 0.03)];
  // b = beats of slip per second = a fractional PERIOD error; c = half the slip acceleration.
  const offsetPct = -coef[1] * spb * 100;                     // the reported BPM is off by this much
  const rampPct = -2 * coef[2] * spb * fitSpan * 100;         // relative tempo change ACROSS the analyzed span
  const rs = pts.map((p) => p.R).sort((a, b) => a - b);
  return { rampPct, offsetPct, medR: rs[Math.floor(rs.length / 2)], wins: pts.length, cov: pts.length / nW, harm: m,
           jump: travel > 1e-6 ? maxJump / travel : 0, travel };
}
function quadAt(c, x) { return c[0] + c[1] * x + c[2] * x * x; }
function wlsQuad(pts, tc, W) {                                  // 3x3 normal equations, Cramer
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, y0 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const w = W[i]; if (!(w > 0)) continue;
    const x = pts[i].t - tc, y = pts[i].th, x2 = x * x;
    s0 += w; s1 += w * x; s2 += w * x2; s3 += w * x2 * x; s4 += w * x2 * x2;
    y0 += w * y; y1 += w * x * y; y2 += w * x2 * y;
  }
  const M = [[s0, s1, s2], [s1, s2, s3], [s2, s3, s4]], V = [y0, y1, y2];
  const det = (a) => a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  const D = det(M);
  if (!isFinite(D) || Math.abs(D) < 1e-12) return null;
  const out = [];
  for (let k = 0; k < 3; k++) { const A = M.map((r) => r.slice()); for (let r = 0; r < 3; r++) A[r][k] = V[r]; out.push(det(A) / D); }
  return out;
}

export function detectGrid({ ch0, ch1, sr }, { tagBpm = null, debug = false, dumpOns = false, scanDump = false } = {}) {
  if (!ch0 || !sr || ch0.length < sr * 15) return { bpm: null, conf: 0, anchorSec: null, downConf: 0 };
  const { eBass, eFull, eMid, eHi, fineB, fineM, fineS, fineSF, hopSec, fs } = envelopes(ch0, ch1, sr);
  const oBass = onsets(eBass), oMid = onsets(eMid);
  const n = oBass.length;
  // TEMPO autocorrelation on BASS onsets only (offbeat hats put periodicity at half the beat); range up to 16x the slowest period.
  const maxLag = Math.min(n - 1, Math.ceil((60 / 60 / hopSec) * 16));
  const ac = new Float32Array(maxLag + 1);
  let e0 = 0; for (let i = 0; i < n; i++) e0 += oBass[i] * oBass[i];
  if (e0 <= 0) return { bpm: null, conf: 0, anchorSec: null, downConf: 0 };
  for (let l = 1; l <= maxLag; l++) {
    let s = 0;
    for (let i = l; i < n; i++) s += oBass[i] * oBass[i - l];
    ac[l] = s / e0;
  }
  const acAt = (x) => {                                    // quadratic interp at a fractional lag (linear biased the comb peak ~0.1 BPM)
    if (x >= maxLag - 1 || x < 1) return 0;
    const i = Math.round(x), t = x - i;
    const a = ac[i - 1], b = ac[i], c = ac[i + 1];
    return b + t * (c - a) / 2 + t * t * (a - 2 * b + c) / 2;
  };
  const W = [1, 0.75, 0.5, 0.35], WSUM = W.reduce((a, b) => a + b, 0);
  const score = (bpm) => {
    const lag = 60 / bpm / hopSec;
    let s = 0; for (let k = 1; k <= 4; k++) s += W[k - 1] * acAt(k * lag);
    s /= WSUM;
    s *= Math.exp(-Math.pow((bpm - 135) / 95, 2));         // mild DJ-range prior
    if (tagBpm > 0) for (const x of [tagBpm, tagBpm / 2, tagBpm * 2])
      if (Math.abs(bpm - x) / x < 0.02) { s *= 1.2; break; }
    return s;
  };
  let best = 0, bestBpm = 0; const scores = [];
  for (let b = 60; b <= 200; b += 0.25) { const s = score(b); scores.push(s); if (s > best) { best = s; bestBpm = b; } }
  if (!bestBpm) return { bpm: null, conf: 0, anchorSec: null, downConf: 0 };
  // refine on the 8th/16th harmonic of the lag (kills ~0.2 BPM quantization bias)
  {
    let rBest = -1, rBpm = bestBpm;
    for (let b = bestBpm - 0.5; b <= bestBpm + 0.5; b += 0.005) {
      const lag = 60 / b / hopSec;
      const s = acAt(8 * lag) + acAt(16 * lag);
      if (s > rBest) { rBest = s; rBpm = b; }
    }
    bestBpm = rBpm;
  }
  const sorted = scores.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  const conf0 = Math.max(0, Math.min(1, (best - median) / (best + 1e-9)));

  // ---- PRECISION stage: onset attack times -> phase density -> robust (bpm, phase) fit ----
  const spbGuess = 60 / bestBpm;
  const bassOns = extractOnsets(oBass, fineB, hopSec, fs, Math.min(0.12, spbGuess / 4), fineS);
  const midOnsRaw = extractOnsets(oMid, fineM, hopSec, fs, Math.min(0.12, spbGuess / 4));
  // kickness = salience x sub content x attack speed (< 35 ms); sub against the track's own p95 scale.
  let subRef = 0;
  { const smp = []; for (let i = 0; i < fineS.length; i += 97) smp.push(fineS[i]);
    smp.sort((a, b) => a - b); subRef = smp.length ? smp[Math.floor(smp.length * 0.95)] : 0; }
  const kickness = (o) => o.sal * (0.2 + 0.8 * Math.min(1, ((o.subPk || 0) / Math.max(1e-9, subRef)) / 0.35)) * (o.atk <= 0.035 ? 1 : 0.2);
  // PHASE evidence is kickness-weighted; snare-band onsets vote at reduced weight
  const kickOns = bassOns.map((o) => ({ t: o.t, sal: kickness(o) }));
  const midOns = midOnsRaw.map((o) => ({ t: o.t, sal: o.sal * 0.45 }));         // snares vote, kicks decide
  const allOns = kickOns.concat(midOns);
  // audible beat indices (for coverage): lines where the full-band energy isn't track-silence
  let maxE = 0; for (let i = 0; i < eFull.length; i++) if (eFull[i] > maxE) maxE = eFull[i];
  const audibleAt = (sec) => { const f = Math.round(sec / hopSec); return (eFull[f] || 0) > 0.01 * maxE; };
  const audibleBeats = (spb, phi) => {
    const list = [];
    for (let t = phi; t < n * hopSec; t += spb) if (audibleAt(t)) list.push(t);
    return list;
  };
  // on-line share of beat-evidence mass (kicks lead, mid counts: on conga/roller tracks the mid pins the beat)
  const massParts = (spb, phi) => {
    const p = { kickOn: 0, kickOff: 0, midOn: 0, midOff: 0 };
    const tally = (ons, onKey, offKey) => {
      for (const o of ons) {
        const r = Math.abs((((o.t - phi) % spb) + spb) % spb);
        const d = Math.min(r, spb - r);
        if (d <= 0.025) p[onKey] += o.sal; else p[offKey] += o.sal;
      }
    };
    tally(kickOns, "kickOn", "kickOff"); tally(midOns, "midOn", "midOff");
    return p;
  };
  const massOn = (spb, phi) => {
    const p = massParts(spb, phi);                         // midOns already carry the 0.45 vote scale -> net ~0.6
    return (p.kickOn + 1.3 * p.midOn) / Math.max(1e-9, p.kickOn + p.kickOff + 1.3 * (p.midOn + p.midOff));
  };
  // sub-band ATTACK asymmetry at the lines: only at a KICK does the sub RISE at the line. Per line: log rise + an absolute sub-peak term.
  // Aggregate = mean of the TOP 30% of lines; consistency=true also multiplies by the share of lines that rise (the final phase scan).
  const subRiseAt = (spb, phi, consistency = false, tMax = Infinity) => {
    const scores = [];
    const total = Math.floor((Math.min(n * hopSec, tMax) - phi) / spb);
    const step = Math.max(1, Math.floor(total / 64));
    for (let k = 0; k < total; k += step) {
      const t = phi + k * spb;
      if (!audibleAt(t)) continue;
      const a0 = Math.round((t - 0.080) * fs), a1 = Math.round((t - 0.020) * fs);
      const b0 = Math.round(t * fs), b1 = Math.round((t + 0.060) * fs);
      if (a0 < 0 || b1 >= fineSF.length) continue;
      let pre = 0, post = 0;
      for (let i = a0; i < a1; i++) if (fineSF[i] > pre) pre = fineSF[i];
      for (let i = b0; i < b1; i++) if (fineSF[i] > post) post = fineSF[i];
      const rise = Math.log10(Math.max(post, 1e-7)) - Math.log10(Math.max(pre, 1e-7));
      scores.push(rise + 0.4 * Math.min(1, post / Math.max(1e-9, subRef)));
    }
    if (!scores.length) return -1;
    const risers = scores.filter((v) => v > 0.15).length / scores.length;
    scores.sort((x, y) => y - x);
    const k = Math.max(1, Math.ceil(scores.length * 0.3));
    let s = 0; for (let i = 0; i < k; i++) s += scores[i];
    return (s / k) * (consistency ? 0.5 + 0.5 * risers : 1);
  };
  // FINAL phase check: scan every phase by sub-attack + MID on-line share (not kick mass). Adopted only when it beats the fit's basin DECISIVELY.
  const scanScore = (spb, phi, tMax = Infinity) => {
    const p = massParts(spb, phi);
    const midShare = p.midOn / Math.max(1e-9, p.midOn + p.midOff);
    return subRiseAt(spb, phi, true, tMax) + 0.2 * midShare;
  };
  // best phase + whether a RIVAL basin exists (>= 80 ms away, >= 80% score): kick-vs-bassline ambiguity -> dampen conf toward review
  const phaseScan = (spb, tMax = Infinity) => {
    const STEPS = 128;
    const land = new Float64Array(STEPS);
    let bi = 0;
    for (let i = 0; i < STEPS; i++) {
      land[i] = scanScore(spb, (i + 0.5) / STEPS * spb, tMax);
      if (land[i] > land[bi]) bi = i;
    }
    const minGap = Math.max(2, Math.round(0.080 / spb * STEPS));
    let rival = -Infinity, ri = -1;
    for (let i = 0; i < STEPS; i++) {
      const d = Math.min((i - bi + STEPS) % STEPS, (bi - i + STEPS) % STEPS);
      if (d >= minGap && land[i] > rival) { rival = land[i]; ri = i; }
    }
    const lo = Math.min(...land);
    const ratio = land[bi] > lo ? (rival - lo) / (land[bi] - lo) : 0;
    return { phi: (bi + 0.5) / STEPS * spb, ambiguous: ratio > 0.8, ratio, best: land[bi],
             rivalPhi: ri >= 0 ? (ri + 0.5) / STEPS * spb : null };
  };
  // fit a candidate tempo at FOUR quarter-shifted phase starts; arbiter = sub attack asymmetry, then on-line mass and coverage
  const runFit = (bpm) => {
    if (!(bpm > 30) || allOns.length < 8) return null;
    const spb = 60 / bpm;
    const phi0 = phaseDensity(allOns, spb);
    let bestF = null, bestS = -1;
    const hyp = [];
    for (const sh of [0, 0.25, 0.5, 0.75]) {
      const fit = fitGrid(allOns, spb, phi0 + sh * spb, audibleBeats(spb, phi0 + sh * spb));
      if (!fit) continue;
      const m = massOn(fit.spb, fit.phi);
      const rise = subRiseAt(fit.spb, fit.phi);
      const s = rise + 0.35 * m + 0.15 * fit.cov;
      if (debug) hyp.push({ sh, phi: +fit.phi.toFixed(4), rise: +rise.toFixed(3), mass: +m.toFixed(3), cov: +fit.cov.toFixed(3), s: +s.toFixed(3) });
      if (s > bestS) { bestS = s; bestF = { ...fit, bpm: 60 / fit.spb, mass: m, ...(debug ? { hyp } : {}) }; }
    }
    return bestF;
  };
  // metrical-level check: the pick AND its double; prefer the level whose lines hold the onsets (range prior + tag break ties). A tag endorses only its own value.
  const cands = new Map();
  const addCand = (bpm) => { if (bpm > 55 && bpm <= 220 && ![...cands.keys()].some((k) => Math.abs(k - bpm) < 0.02)) cands.set(bpm, runFit(bpm)); };
  addCand(bestBpm);
  addCand(bestBpm * 2);
  if (bestBpm > 160) addCand(bestBpm / 2);
  if (tagBpm > 0 && Math.abs(bestBpm - tagBpm) / tagBpm > 0.02) { addCand(tagBpm); addCand(tagBpm * 2); }
  let pick = null, pickScore = -1, tagPick = null, tagPickScore = -1;
  const levelDbg = [];
  for (const [, fit] of cands) {
    if (!fit) continue;
    const range = Math.exp(-Math.pow((fit.bpm - 135) / 110, 2));
    const tagExact = tagBpm > 0 && Math.abs(fit.bpm - tagBpm) / tagBpm < 0.012;
    const tagFit = tagBpm > 0 ? (tagExact ? 1.35
      : [tagBpm * 2, tagBpm / 2].some((x) => Math.abs(fit.bpm - x) / x < 0.012) ? 0.9 : 1) : 1;
    // kick and snare on-line mass counted SEPARATELY, snares up-weighted (the backbeat pins dnb/halftime)
    const p = massParts(60 / fit.bpm, fit.phi);
    const lm = (p.kickOn + 2.2 * p.midOn) / Math.max(1e-9, p.kickOn + p.kickOff + 2.2 * (p.midOn + p.midOff));
    const s = lm * Math.pow(fit.cov, 0.6) * Math.pow(range, 0.35) * tagFit;
    if (debug) levelDbg.push({ bpm: +fit.bpm.toFixed(2), lm: +lm.toFixed(3), cov: +fit.cov.toFixed(3), s: +s.toFixed(4) });
    if (s > pickScore) { pickScore = s; pick = fit; }
    if (tagExact && s > tagPickScore) { tagPickScore = s; tagPick = fit; }
  }
  // a tag-exact candidate that holds its own wins the level
  if (tagPick && tagPick !== pick && tagPickScore >= 0.55 * pickScore) pick = tagPick;

  let finalBpm = bestBpm, finalPhi = null, fitInfo = null;
  if (pick) {
    // FINAL PHASE: the scan's basin replaces the fit's only on a decisive win; the regression polishes inside it.
    const fold = (x, p) => { let d = x % p; if (d > p / 2) d -= p; if (d < -p / 2) d += p; return d; };
    const scan = phaseScan(pick.spb);
    const phiStar = scan.phi, ambiguous = scan.ambiguous;
    // (An early-window "drum-led intro" tiebreak was net negative and removed; rival-ridge tracks get the conf damp below.)
    const sFit = scanScore(pick.spb, pick.phi);
    const adopt = Math.abs(fold(phiStar - pick.phi, pick.spb)) > 0.03 * pick.spb
      && scanScore(pick.spb, phiStar) - sFit >= Math.max(0.12, 0.15 * Math.abs(sFit));
    if (adopt) {
      const scanFit = fitGrid(allOns, pick.spb, phiStar, audibleBeats(pick.spb, phiStar));
      if (scanFit && Math.abs(fold(scanFit.phi - phiStar, pick.spb)) < Math.min(0.036, 0.08 * pick.spb)) {
        pick = { ...pick, spb: scanFit.spb, phi: scanFit.phi, cov: scanFit.cov, madMs: scanFit.madMs, matched: scanFit.matched, mass: massOn(scanFit.spb, scanFit.phi) };
      } else {
        pick = { ...pick, phi: phiStar };                  // keep the scan's basin; period stays from the level fit
      }
    }
    pick = { ...pick, ambiguous, ratio: scan.ratio };
    // tempo finalize: fit vs EXACT tag vs integer/half snap, each refit at fixed period; lowest residual wins (a true 129.88 tagged "130" keeps 129.88).
    const beats = audibleBeats(pick.spb, pick.phi).length || 1;
    const span = pick.matched * pick.spb;                  // seconds of onset evidence the fit rests on
    const cand = [{ bpm: 60 / pick.spb, kind: "fit" }];
    const rounded = Math.round(60 / pick.spb), half = Math.round(120 / pick.spb) / 2;
    if (Math.abs(60 / pick.spb - rounded) < 0.35) cand.push({ bpm: rounded, kind: "int" });
    if (half !== rounded && Math.abs(60 / pick.spb - half) < 0.2) cand.push({ bpm: half, kind: "half" });
    if (tagBpm > 0) for (const x of [tagBpm, tagBpm * 2, tagBpm / 2])
      if (Math.abs(60 / pick.spb - x) / x < 0.015) { cand.push({ bpm: x, kind: "tag" }); break; }
    let bestC = null;
    for (const c of cand) {
      const rp = refitPhase(allOns, 60 / c.bpm, pick.phi);
      if (!rp) continue;
      // drift cost in ms: how far a period error walks the grid over the evidence span
      const driftMs = Math.abs(60 / c.bpm - pick.spb) / pick.spb * span * 1000;
      const niceness = c.kind === "fit" ? 1.0 : 0.82;      // a snap must EARN its keep by not costing residual
      const cost = (rp.madMs + 0.4 * driftMs) * niceness;
      if (!bestC || cost < bestC.cost) bestC = { ...c, phi: rp.phi, madMs: rp.madMs, cost };
    }
    if (bestC) {
      finalBpm = bestC.bpm; finalPhi = bestC.phi;
      // constant-tempo sanity - see tempoRamp. Absent `ramp` = NO VERDICT, which is not the same as "constant".
      const spbF = 60 / finalBpm;
      const rmp = tempoRamp(allOns, finalPhi, spbF);
      fitInfo = { level: +(finalBpm / bestBpm).toFixed(3), cov: +pick.cov.toFixed(3), madMs: +bestC.madMs.toFixed(2),
                  matched: pick.matched, beats, ratio: +(pick.ratio ?? 0).toFixed(3),
                  ...(rmp ? { ramp: +rmp.rampPct.toFixed(3), bpmOff: +rmp.offsetPct.toFixed(3),
                              rampR: +rmp.medR.toFixed(2), rampW: rmp.wins,
                              rampJ: +rmp.jump.toFixed(2), rampT: +rmp.travel.toFixed(4) } : {}),
                  ...(pick.ambiguous ? { ambig: true } : {}) };
    }
  }
  if (finalPhi == null) {
    // precision stage found nothing usable (too few onsets) - legacy comb phase at frame resolution, low conf
    const P = 60 / finalBpm / hopSec;
    const phaseN = Math.min(n, Math.floor(90 / hopSec));
    const onv = new Float32Array(n);
    for (let i = 0; i < n; i++) onv[i] = 2 * oBass[i] + (eMid[i] ? oMid[i] : 0);
    let bestPhi = 0, bestPhiS = -1;
    for (let phi = 0; phi < P; phi += 0.25) {
      let s = 0; for (let x = phi; x < phaseN; x += P) s += onv[Math.round(x)] || 0;
      if (s > bestPhiS) { bestPhiS = s; bestPhi = phi; }
    }
    finalPhi = bestPhi * hopSec;
  }
  const spbF = 60 / finalBpm;

  // ---- DOWNBEAT: four voters over the fitted lines. Onsets are frequency-DISCRIMINATED first (`sub` separates kicks from claps/pad pumps). ----
  const nLines = Math.max(0, Math.floor((n * hopSec - finalPhi) / spbF));
  const kickSal = new Float64Array(nLines), midSal = new Float64Array(nLines);
  const nearLine = (t) => { const k = Math.round((t - finalPhi) / spbF); return k >= 0 && k < nLines && Math.abs(t - (finalPhi + k * spbF)) <= 0.025 ? k : -1; };
  const kickAt = [];                                        // strong-kick times, for the snare gate below
  let kickCut = 0;
  { const ks = bassOns.map(kickness).sort((a, b) => a - b); kickCut = ks.length ? 0.4 * ks[Math.floor(ks.length * 0.5)] : 0; }
  for (const o of bassOns) { const k = nearLine(o.t); const kn = kickness(o); if (k >= 0) kickSal[k] += kn; if (kn > kickCut) kickAt.push(o.t); }
  for (const o of midOnsRaw) {
    const k = nearLine(o.t); if (k < 0) continue;
    let nearKick = false;                                   // kick click in the mid band? (kickAt is time-sorted)
    for (const t of kickAt) { if (t > o.t + 0.03) break; if (Math.abs(t - o.t) <= 0.03) { nearKick = true; break; } }
    if (!nearKick) midSal[k] += o.sal;
  }
  // per-line audibility + per-band log energies, each band floored to the TRACK's scale
  const prefF = new Float64Array(eFull.length + 1), prefB = new Float64Array(eFull.length + 1),
        prefM = new Float64Array(eFull.length + 1), prefH = new Float64Array(eFull.length + 1);
  for (let i = 0; i < eFull.length; i++) {
    prefF[i + 1] = prefF[i] + eFull[i]; prefB[i + 1] = prefB[i] + eBass[i];
    prefM[i + 1] = prefM[i] + eMid[i]; prefH[i + 1] = prefH[i] + eHi[i];
  }
  const eFloor = 1e-5 * maxE;
  const lineAud = new Uint8Array(nLines);
  const lineB = new Float64Array(nLines), lineM = new Float64Array(nLines), lineH = new Float64Array(nLines);
  for (let k = 0; k < nLines; k++) {
    const a = Math.round((finalPhi + k * spbF) / hopSec), b = Math.min(eFull.length, Math.round((finalPhi + (k + 1) * spbF) / hopSec));
    const len = Math.max(1, b - a);
    const mF = (prefF[b] - prefF[a]) / len, mB = (prefB[b] - prefB[a]) / len,
          mM = (prefM[b] - prefM[a]) / len, mH = (prefH[b] - prefH[a]) / len;
    lineAud[k] = mF > 0.005 * maxE ? 1 : 0;
    lineB[k] = Math.log10(Math.max(eFloor, mB)); lineM[k] = Math.log10(Math.max(eFloor, mM));
    lineH[k] = Math.log10(Math.max(eFloor, mH));
  }
  const votes = [0, 0, 0, 0];
  let kickMed = 0;
  { const nz = [...kickSal].filter((v) => v > 0).sort((a, b) => a - b); kickMed = nz.length ? nz[Math.floor(nz.length / 2)] : 0; }
  for (let k = 0; k < nLines; k++) votes[k & 3] += kickSal[k];                  // accent: downbeat kicks hit harder
  // snare voter: snares at m+1 and m+3; each snare line votes for both consistent downbeats
  const votesSn = [0, 0, 0, 0];
  for (let k = 0; k < nLines; k++) if (midSal[k] > 0) { votesSn[(k + 3) & 3] += midSal[k]; votesSn[(k + 1) & 3] += midSal[k]; }
  // kick-after-gap (2+ kickless lines before it) = a drop, lands on 1
  const votesGap = [0, 0, 0, 0];
  for (let k = 2; k < nLines; k++)
    if (kickSal[k] > 0.5 * kickMed && kickSal[k - 1] < 0.15 * kickMed && kickSal[k - 2] < 0.15 * kickMed)
      votesGap[k & 3] += kickSal[k];
  // band-wise bar novelty between fully audible bars, each band's step capped
  const votesNov = [0, 0, 0, 0];
  for (let k = 4; k + 4 <= nLines; k++) {
    let aud = true;
    for (let j = k - 4; j < k + 4; j++) if (!lineAud[j]) { aud = false; break; }
    if (!aud) continue;
    let nov = 0;
    for (const arr of [lineB, lineM, lineH]) {
      const prev = (arr[k - 4] + arr[k - 3] + arr[k - 2] + arr[k - 1]) / 4;
      const next = (arr[k] + arr[k + 1] + arr[k + 2] + arr[k + 3]) / 4;
      nov += Math.min(0.8, Math.abs(next - prev));
    }
    votesNov[k & 3] += nov;
  }
  // convention voters: the first audible line and the first kick line each vote modestly for their phase
  const votesFirst = [0, 0, 0, 0];
  for (let k = 0; k < nLines; k++) if (lineAud[k]) { votesFirst[k & 3] += 0.4; break; }
  for (let k = 0; k < nLines; k++) if (kickSal[k] > 0.5 * kickMed) { votesFirst[k & 3] += 0.6; break; }
  const norm = (v) => { const s = v.reduce((a, b) => a + b, 0); return s > 0 ? v.map((x) => x / s) : [0.25, 0.25, 0.25, 0.25]; };
  const vA = norm(votes), vS = norm(votesSn), vG = norm(votesGap), vN = norm(votesNov), vF = norm(votesFirst);
  const total = [0, 1, 2, 3].map((m) => 1.0 * vA[m] + 0.7 * vS[m] + 1.6 * vG[m] + 1.2 * vN[m] + 0.5 * vF[m]);
  let down = 0; for (let m = 1; m < 4; m++) if (total[m] > total[down]) down = m;
  const sortedV = total.slice().sort((a, b) => b - a);
  const downConf = Math.max(0, Math.min(1, (sortedV[0] - sortedV[1]) / (sortedV[0] || 1)));

  // ---- anchor: the first fitted DOWNBEAT line inside real audio, exactly ON the grid ----
  let anchorSec = finalPhi + down * spbF;
  for (let g = 0; g < 96 && anchorSec < n * hopSec; g++) {
    if (audibleAt(anchorSec) || audibleAt(anchorSec + hopSec)) break;
    anchorSec += 4 * spbF;
  }
  while (anchorSec < 0) anchorSec += 4 * spbF;             // a phase fit can sit a hair before t=0

  // confidence: LED by the fit's quality (coverage, residual, drift, phase ambiguity); comb separation only a mild prior
  let conf = Math.min(conf0, 0.34);                        // no onset evidence to fit = never "confident"
  if (fitInfo) {
    const covF = Math.max(0.45, Math.min(1, fitInfo.cov * 1.6));
    const madF = fitInfo.madMs <= 6 ? 1 : Math.max(0.45, 1 - (fitInfo.madMs - 6) / 40);
    // a RAMPING tempo can't be one flat grid: cap the confidence
    const driftF = fitInfo.ramp == null ? 1 : Math.abs(fitInfo.ramp) <= RAMP_OK_PCT ? 1
                 : Math.max(0.3, 1 - (Math.abs(fitInfo.ramp) - RAMP_OK_PCT) / 0.5);
    const ambF = fitInfo.ambig ? 0.7 : 1;                  // rival sub ridge (kick vs bassline) -> lean review
    conf = Math.max(0, Math.min(1, 0.92 * covF * madF * driftF * ambF * (0.75 + 0.25 * conf0)));
  }
  // a tempo outside the tag's octave family is suspect: route toward review
  if (tagBpm > 0 && ![tagBpm, tagBpm * 2, tagBpm / 2, tagBpm * 1.5, tagBpm / 1.5].some((x) => Math.abs(finalBpm - x) / x < 0.02))
    conf = Math.min(conf, 0.45);
  const bpmOut = Math.abs(finalBpm - Math.round(finalBpm)) < 1e-6 ? Math.round(finalBpm) : +finalBpm.toFixed(3);
  let scanOut = null;
  if (scanDump && pick) {
    scanOut = [];
    for (let i = 0; i < 128; i++) { const phi = (i + 0.5) / 128 * spbF; scanOut.push({ phi: +phi.toFixed(4), s: +scanScore(spbF, phi).toFixed(4) }); }
  }
  return { bpm: bpmOut, conf: +conf.toFixed(3), anchorSec: +anchorSec.toFixed(4), downConf: +downConf.toFixed(3),
           fit: fitInfo, ...(scanOut ? { scan: scanOut } : {}),
           ...(dumpOns ? { ons: { kick: kickOns, bassRaw: bassOns, mid: midOnsRaw } } : {}),
           ...(debug ? { dbg: { phi: finalPhi, down, hyp: (pick && pick.hyp) || null, levels: levelDbg, vA: vA.map((v) => +v.toFixed(3)), vS: vS.map((v) => +v.toFixed(3)),
                                vG: vG.map((v) => +v.toFixed(3)), vN: vN.map((v) => +v.toFixed(3)), vF: vF.map((v) => +v.toFixed(3)),
                                total: total.map((v) => +v.toFixed(3)), nBassOns: bassOns.length, nMidOns: midOnsRaw.length,
                                kickLines: [...kickSal].filter((v) => v > 0).length, midLines: [...midSal].filter((v) => v > 0).length } } : {}) };
}
