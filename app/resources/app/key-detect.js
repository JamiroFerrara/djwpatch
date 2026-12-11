// key-detect.js - musical key detection for DJ material (pure DSP; no app state, no I/O).
// Runs in the analysis worker off the decode LRU (decode-analyze); also imported by tools/key-bench.mjs and tests.
// Clean-room implementation from PUBLISHED research only (Krumhansl-Kessler probe-tone profiles; Temperley's
// modified profiles; Sha'ath's 2011 thesis design of a low-rate high-resolution FFT chromagram; Faraldo's 2016
// EDM-tuned profiles). No GPL/AGPL source consulted - the numbers below come from the papers.
//
// Model: ONE global key per track (DJ singles rarely modulate; a modulation just lowers the margin/confidence).
//   1. mono downmix -> 4th-order Butterworth low-pass ~1.9 kHz -> decimate to ~4.4 kHz. The low rate makes a
//      16384-point FFT resolve 0.27 Hz per bin, which separates SEMITONES DOWN TO A0 (27.5 Hz) - bass carries
//      the key in this genre space, exactly like the kick carries the grid in beat-detect.js.
//   2. 16384-pt Blackman-windowed FFT frames (~3.7 s window, ~1 s hop) over up to 6 central minutes.
//   3. cosine-kernel mapping onto 60 note bands (A0..G#6) x 3 sub-bins per semitone (tuning resolution).
//   4. median filter over TIME per band (a kick/hat is broadband and brief - the median keeps sustained harmony),
//      log compression, average over non-silent frames.
//   5. tuning: circular mean of the 3-fold sub-bin phase -> fractional re-fold 36 -> 12 chroma bins (a track
//      mastered 30 cents flat still folds onto its true pitch classes).
//   6. Pearson correlation against 24 rotations of a major+minor key profile; best-vs-runner-up margin -> conf.
// Returns { camelot, name, minor, tonicPc, conf 0..1, tuningCents, r, margin }.

import { keyToCamelot } from "./musical-key.js";

const TARGET_FS = 4410;                // decimation target; FFT bin = effFs/16384 ~ 0.27 Hz
const FFT_N = 16384;
const HOP_SEC = 1.0;
const MAX_ANALYZE_SEC = 360;           // long files: the CENTRAL 6 minutes (intros/outros are the sparse parts)
const LO_MIDI = 21;                    // A0 = 27.5 Hz
const N_NOTES = 60;                    // 5 octaves, A0..G#6 (1661 Hz) - whole octaves so the fold is unbiased
const SUBS = 3;                        // sub-bins per semitone (tuning estimation)
const N_BINS = N_NOTES * SUBS;

// ---- key profiles (major/minor, index 0 = tonic) --------------------------------------------------------------
// krumhansl: Krumhansl & Kessler 1982 probe-tone ratings. temperley: Temperley's modified Kostka-Payne weights.
// shaath: Sha'ath 2011 (KeyFinder thesis) hand-tuned variant of K-K. edma/edmm: Faraldo et al. 2016, profiles
// DERIVED FROM electronic dance music corpora (edmm biases further toward the minor-heavy reality of the genre).
export const PROFILES = {
  krumhansl: {
    major: [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
    minor: [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
  },
  temperley: {
    major: [5.0, 2.0, 3.5, 2.0, 4.5, 4.0, 2.0, 4.5, 2.0, 3.5, 1.5, 4.0],
    minor: [5.0, 2.0, 3.5, 4.5, 2.0, 4.0, 2.0, 4.5, 3.5, 2.0, 1.5, 4.0],
  },
  shaath: {
    major: [6.6, 2.0, 3.5, 2.3, 4.6, 4.0, 2.5, 5.2, 2.4, 3.7, 2.3, 3.4],
    minor: [6.5, 2.7, 3.5, 5.4, 2.6, 3.5, 2.5, 5.2, 4.0, 2.7, 4.3, 3.2],
  },
  edma: {
    major: [1.00, 0.29, 0.50, 0.40, 0.60, 0.56, 0.32, 0.80, 0.31, 0.45, 0.42, 0.39],
    minor: [1.00, 0.31, 0.44, 0.58, 0.33, 0.49, 0.29, 0.78, 0.43, 0.29, 0.53, 0.32],
  },
  // edmm: Faraldo's hand-tweaked variant - the major profile is DELIBERATELY flat (suppresses major predictions;
  // EDM is overwhelmingly minor and major calls are where template matchers bleed accuracy).
  edmm: {
    major: [0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083],
    minor: [0.17235, 0.04, 0.0761, 0.12, 0.05621, 0.08528, 0.04979, 0.13451, 0.07459, 0.05003, 0.09188, 0.05545],
  },
  // hybrid: edmm's tuned minor + edma's REAL major - keeps edmm's minor accuracy but a clearly major track can
  // still be called major (a flat profile correlates 0 with everything, so pure edmm can never predict major).
  hybrid: {
    major: [1.00, 0.29, 0.50, 0.40, 0.60, 0.56, 0.32, 0.80, 0.31, 0.45, 0.42, 0.39],
    minor: [0.17235, 0.04, 0.0761, 0.12, 0.05621, 0.08528, 0.04979, 0.13451, 0.07459, 0.05003, 0.09188, 0.05545],
  },
};
export const DEFAULT_PROFILE = "edmm";
// Shipped configuration - benchmarked on the GiantSteps key dataset (604 expert-annotated EDM tracks) AND a
// real Serato-tagged DJ corpus (full-length techno/psy): 62.4% exact / 70.1 MIREX on GiantSteps = MIREX parity
// with the published Essentia edmm reference (63.7 / 70.1), the best non-neural published system. Deliberate
// exclusions, each measured: NO winSel (tonal-window selection is neutral on 2-min previews but HURTS
// full-length tracks - a 90 s window can land on a misleading section), NO hpcp front-end (spectral-peak +
// harmonic re-attribution scored ~4 pts BELOW the kernel chromagram here), modeFlip at 1.4 not 1.2 (with hpss
// a looser flip over-calls parallel majors on full-length tracks).
export const DEFAULT_OPTS = { whiten: true, loNote: 12, hpss: true, bassBonus: 0.06, modeFlip: 1.4 };

const MAJOR_NAMES = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
const MINOR_NAMES = ["Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm"];

// ---- FFT (iterative radix-2, in-place) ------------------------------------------------------------------------
const twiddleCache = new Map();        // n -> {cos, sin}
function twiddles(n) {
  let t = twiddleCache.get(n);
  if (!t) {
    const c = new Float64Array(n / 2), s = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { c[i] = Math.cos((2 * Math.PI * i) / n); s[i] = Math.sin((2 * Math.PI * i) / n); }
    t = { c, s }; twiddleCache.set(n, t);
  }
  return t;
}
function fftInPlace(re, im) {
  const n = re.length, { c, s } = twiddles(n);
  for (let i = 1, j = 0; i < n; i++) {           // bit-reversal permutation
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j |= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const tw = k * step, wr = c[tw], wi = -s[tw];
        const a = i + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

// ---- note-band kernels (per effective sample rate) ------------------------------------------------------------
// Bin j = note floor(j/3) (midi 21+note), sub j%3 at cents offset (sub-1)*33.3. Each kernel is a raised cosine
// over +-1 sub-bin spacing in log-frequency, weights normalised to sum 1 so low notes (few FFT bins) and high
// notes (many) read on the same scale.
const kernelCache = new Map();         // "effFs:nBins" -> [{b0, w:Float32Array}]
function kernels(effFs, nBins) {
  const key = effFs.toFixed(4) + ":" + nBins;
  let k = kernelCache.get(key);
  if (k) return k;
  const binHz = effFs / FFT_N;
  k = [];
  for (let j = 0; j < nBins; j++) {
    const midi = LO_MIDI + Math.floor(j / SUBS);
    const fc = 440 * Math.pow(2, (midi - 69) / 12 + ((j % SUBS) - 1) / (12 * SUBS));
    const fLo = fc * Math.pow(2, -1 / (12 * SUBS)), fHi = fc * Math.pow(2, 1 / (12 * SUBS));
    const b0 = Math.max(1, Math.floor(fLo / binHz)), b1 = Math.min(FFT_N / 2 - 1, Math.ceil(fHi / binHz));
    const w = new Float32Array(b1 - b0 + 1);
    let sum = 0;
    for (let b = b0; b <= b1; b++) {
      const x = Math.log2((b * binHz) / fc) * 12 * SUBS;      // distance in sub-bin units
      const v = Math.abs(x) >= 1 ? 0 : 0.5 * (1 + Math.cos(Math.PI * x));
      w[b - b0] = v; sum += v;
    }
    if (sum > 0) for (let i = 0; i < w.length; i++) w[i] /= sum;
    k.push({ b0, w });
  }
  kernelCache.set(key, k);
  return k;
}

// ---- stage 1: note-band spectrogram ---------------------------------------------------------------------------
export function computeNoteSpectrogram({ ch0, ch1, sr }, opts = {}) {
  if (!ch0 || !sr || ch0.length < sr * (opts.minSec ?? 10)) return null;
  // hpcp mode: HPCP-style spectral-peak picking + harmonic re-attribution (Gomez 2006 lineage, as tuned for EDM
  // by Faraldo): a peak's energy is credited to the fundamentals it could be a harmonic of, so a note's 3rd
  // partial stops inflating the fifth. Wider range (to ~A7) at a higher decimated rate.
  const hpcp = opts.mode === "hpcp";
  const targetFs = opts.targetFs ?? (hpcp ? 7350 : TARGET_FS);
  const nNotes = opts.nNotes ?? (hpcp ? 84 : N_NOTES);
  const nBins = nNotes * SUBS;
  const factor = Math.max(1, Math.round(sr / targetFs));
  const effFs = sr / factor;
  const durSec = ch0.length / sr;
  const span = Math.min(durSec, opts.maxSec ?? MAX_ANALYZE_SEC);
  const t0 = Math.max(0, (durSec - span) / 2);
  const pre = Math.min(t0, 0.5);                              // filter warm-up preroll
  const s0 = Math.floor((t0 - pre) * sr), s1 = Math.min(ch0.length, Math.ceil((t0 + span) * sr));
  // mono downmix + 4th-order Butterworth LP (fc below the decimated Nyquist) + decimate, in one pass
  const fc = Math.min(hpcp ? 3400 : 1900, 0.43 * effFs), w0 = (2 * Math.PI * fc) / sr, cw = Math.cos(w0), sw = Math.sin(w0);
  const stages = [0.54119610, 1.30656296].map((Q) => {
    const al = sw / (2 * Q), a0 = 1 + al;
    return { b0: (1 - cw) / 2 / a0, b1: (1 - cw) / a0, b2: (1 - cw) / 2 / a0, a1: (-2 * cw) / a0, a2: (1 - al) / a0, x1: 0, x2: 0, y1: 0, y2: 0 };
  });
  const preOut = Math.floor(pre * effFs);
  const nDec = Math.floor((s1 - s0) / factor);
  const x = new Float32Array(Math.max(0, nDec - preOut));
  const side = opts.channel === "side";                       // side = (L-R)/2: kick/sub are centre-panned in this
  if (side && !ch1) return null;                              // genre space, pads/leads are wide - a kick-free view
  for (let i = 0, oi = 0; i < s1 - s0; i++) {
    const j = s0 + i;
    let v = side ? (ch0[j] - ch1[j]) * 0.5 : ch1 ? (ch0[j] + ch1[j]) * 0.5 : ch0[j];
    for (const st of stages) {
      const y = st.b0 * v + st.b1 * st.x1 + st.b2 * st.x2 - st.a1 * st.y1 - st.a2 * st.y2;
      st.x2 = st.x1; st.x1 = v; st.y2 = st.y1; st.y1 = y; v = y;
    }
    if (i % factor === 0) { const d = i / factor; if (d >= preOut && oi < x.length) x[oi++] = v; }
  }
  const hop = Math.max(1, Math.round(effFs * (opts.hopSec ?? HOP_SEC)));
  const nFrames = x.length >= FFT_N ? Math.floor((x.length - FFT_N) / hop) + 1 : 1;
  const win = new Float64Array(FFT_N);                        // Blackman: low sidelobes so a loud neighbour semitone doesn't leak
  for (let i = 0; i < FFT_N; i++) win[i] = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_N - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (FFT_N - 1));
  const ks = hpcp ? null : kernels(effFs, nBins);
  const mat = new Float32Array(nFrames * nBins);
  const re = new Float64Array(FFT_N), im = new Float64Array(FFT_N), mag = new Float64Array(FFT_N / 2);
  const binHz = effFs / FFT_N;
  const fTopNote = 440 * Math.pow(2, (LO_MIDI + nNotes - 1 - 69) / 12);       // highest note centre
  const NH = opts.harmonics ?? 8, HDECAY = opts.hdecay ?? 0.6;
  const peaks = hpcp ? [] : null;
  for (let f = 0; f < nFrames; f++) {
    const off = f * hop;
    for (let i = 0; i < FFT_N; i++) { const v = off + i < x.length ? x[off + i] : 0; re[i] = v * win[i]; im[i] = 0; }
    fftInPlace(re, im);
    for (let b = 0; b < FFT_N / 2; b++) mag[b] = Math.hypot(re[b], im[b]);
    const row = f * nBins;
    if (!hpcp) {
      for (let j = 0; j < nBins; j++) {
        const { b0, w } = ks[j];
        let s = 0;
        for (let i = 0; i < w.length; i++) s += w[i] * mag[b0 + i];
        mat[row + j] = s;
      }
      continue;
    }
    // hpcp: local-maxima peaks (parabolic-interpolated), each credited to the fundamentals it may be a harmonic of
    peaks.length = 0;
    let fmax = 0;
    for (let b = 1; b < FFT_N / 2 - 1; b++) if (mag[b] > fmax) fmax = mag[b];
    const floor = 1e-4 * fmax;
    const bLo = Math.max(2, Math.floor((27.5 * 0.97) / binHz)), bHi = Math.min(FFT_N / 2 - 2, Math.ceil((fTopNote * 1.03) / binHz));
    for (let b = bLo; b <= bHi; b++) {
      const m = mag[b];
      if (m <= floor || m < mag[b - 1] || m <= mag[b + 1]) continue;
      const den = mag[b - 1] - 2 * m + mag[b + 1];
      const db = den !== 0 ? (0.5 * (mag[b - 1] - mag[b + 1])) / den : 0;
      peaks.push({ fr: (b + db) * binHz, m: m - 0.25 * (mag[b - 1] - mag[b + 1]) * db });
    }
    if (peaks.length > 100) { peaks.sort((a, b) => b.m - a.m); peaks.length = 100; }
    for (const p of peaks) {
      for (let h = 1, wH = 1; h <= NH; h++, wH *= HDECAY) {
        const f0 = p.fr / h;
        if (f0 > fTopNote * 1.02) continue;
        if (f0 < 26.7) break;
        const q = Math.log2(f0 / 27.5) * 12 * SUBS + 1;       // sub-bin position (note*3+1 = exact pitch centre)
        const i0 = Math.floor(q), frac = q - i0;
        if (i0 >= 0 && i0 < nBins) mat[row + i0] += p.m * wH * (1 - frac);
        if (i0 + 1 >= 0 && i0 + 1 < nBins) mat[row + i0 + 1] += p.m * wH * frac;
      }
    }
  }
  return { mat, nFrames, nBins, subs: SUBS, loMidi: LO_MIDI, effFs, hopSec: hop / effFs };
}

// ---- stage 2: chroma + tuning from the spectrogram (cheap - the bench re-runs this part when sweeping) --------
export function chromaFromSpectrogram(spect, opts = {}) {
  if (!spect || !spect.nFrames) return null;
  const { mat, nFrames, nBins } = spect;
  const medianWin = opts.medianWin ?? 5;
  const gamma = opts.gamma ?? 100;
  const loNote = opts.loNote ?? 0;                            // eval-time octave trim (bins below are ignored)
  const hiNote = opts.hiNote ?? nBins / SUBS;
  const octW = opts.octWeights || null;                       // per-octave weights
  // silence gate on raw frame mass
  const fMass = new Float64Array(nFrames);
  let maxMass = 0;
  for (let f = 0; f < nFrames; f++) {
    let s = 0; const row = f * nBins;
    for (let j = loNote * SUBS; j < hiNote * SUBS; j++) s += mat[row + j];
    fMass[f] = s; if (s > maxMass) maxMass = s;
  }
  if (!(maxMass > 0)) return null;
  const keep = fMass.map((m) => m > 1e-4 * maxMass);
  // optional spectral whitening on the note axis (Faraldo-style timbre flattening): divide each bin by a
  // +-6-semitone moving average of its frame, so EDM's compressed spectral slope stops swamping pitch content
  let src = mat;
  if (opts.whiten) {
    const W = 18;                                             // half-window in sub-bins (= 6 semitones)
    src = new Float32Array(mat.length);
    for (let f = 0; f < nFrames; f++) {
      const row = f * nBins;
      const fm = fMass[f] / Math.max(1, (hiNote - loNote) * SUBS);
      for (let j = loNote * SUBS; j < hiNote * SUBS; j++) {
        let s = 0, n = 0;
        for (let d = -W; d <= W; d++) { const g = j + d; if (g >= loNote * SUBS && g < hiNote * SUBS) { s += mat[row + g]; n++; } }
        src[row + j] = mat[row + j] / (s / n + 0.05 * fm + 1e-12);
      }
    }
  }
  // median over time per bin (transient suppression), then log compression, averaged over kept frames
  const pctl = opts.pctl ?? 0.5;                              // time-percentile; 0.5 = median. A 4-on-the-floor kick
  const half = medianWin >> 1, buf = new Float64Array(medianWin);   // occupies ~40% of the time so a LOW percentile
  const e = new Float64Array(nBins);                          // isolates truly sustained (harmonic) energy
  let ref = 0;
  const med = new Float64Array(nFrames * nBins);
  for (let j = loNote * SUBS; j < hiNote * SUBS; j++) {
    for (let f = 0; f < nFrames; f++) {
      let n = 0;
      for (let d = -half; d <= half; d++) {                   // insertion sort into buf (window <= 9; no allocs)
        const g = f + d; if (g < 0 || g >= nFrames) continue;
        const v = src[g * nBins + j];
        let k = n++;
        while (k > 0 && buf[k - 1] > v) { buf[k] = buf[k - 1]; k--; }
        buf[k] = v;
      }
      const v = buf[Math.min(n - 1, Math.round((n - 1) * pctl))];
      med[f * nBins + j] = v; if (v > ref) ref = v;
    }
  }
  if (!(ref > 0)) return null;
  if (opts.hpss) {                                            // Fitzgerald-style soft mask: harmonic = flat over TIME,
    const HW = 12;                                            // percussive = flat over FREQUENCY (a kick lights up
    const fb = new Float64Array(2 * HW + 1);                  // the whole column). Wiener-weight each cell.
    for (let f = 0; f < nFrames; f++) {
      if (!keep[f]) continue;
      const row = f * nBins;
      for (let j = loNote * SUBS; j < hiNote * SUBS; j++) {
        let n = 0;
        for (let d = -HW; d <= HW; d++) {
          const g = j + d; if (g < loNote * SUBS || g >= hiNote * SUBS) continue;
          const v = src[row + g];
          let k = n++;
          while (k > 0 && fb[k - 1] > v) { fb[k] = fb[k - 1]; k--; }
          fb[k] = v;
        }
        const medF = fb[n >> 1], medT = med[row + j];
        med[row + j] = medT * ((medT * medT) / (medT * medT + medF * medF + 1e-18));
      }
    }
    ref = 0; for (let i = 0; i < med.length; i++) if (med[i] > ref) ref = med[i];
    if (!(ref > 0)) return null;
  }
  // optional tonal-window selection: average only the most tonal contiguous stretch (breakdowns carry the
  // harmony; long percussion-only spans just dilute the chroma)
  let f0 = 0, f1 = nFrames;
  if (opts.winSel && nFrames > opts.winSel) {
    const H = new Float64Array(nFrames);
    const pcE = new Float64Array(12);
    for (let f = 0; f < nFrames; f++) {
      if (!keep[f]) { H[f] = Math.log(12); continue; }        // silence = maximally un-tonal
      pcE.fill(0);
      const row = f * nBins;
      for (let note = loNote; note < hiNote; note++) {
        const pc = (LO_MIDI + note) % 12;
        for (let s = 0; s < SUBS; s++) pcE[pc] += Math.log1p((gamma * med[row + note * SUBS + s]) / ref);
      }
      let sum = 0; for (let pc = 0; pc < 12; pc++) sum += pcE[pc];
      if (!(sum > 0)) { H[f] = Math.log(12); continue; }
      let h = 0;
      for (let pc = 0; pc < 12; pc++) { const p = pcE[pc] / sum; if (p > 0) h -= p * Math.log(p); }
      H[f] = h;
    }
    let acc = 0;
    for (let f = 0; f < opts.winSel; f++) acc += H[f];
    let bestAcc = acc, bestF = 0;
    for (let f = opts.winSel; f < nFrames; f++) {
      acc += H[f] - H[f - opts.winSel];
      if (acc < bestAcc) { bestAcc = acc; bestF = f - opts.winSel + 1; }
    }
    f0 = bestF; f1 = bestF + opts.winSel;
  }
  let kept = 0;
  for (let f = f0; f < f1; f++) {
    if (!keep[f]) continue;
    kept++;
    const row = f * nBins;
    for (let j = loNote * SUBS; j < hiNote * SUBS; j++) e[j] += Math.log1p((gamma * med[row + j]) / ref);
  }
  if (!kept) return null;
  for (let j = 0; j < nBins; j++) e[j] /= kept;
  // fold octaves -> 36 wrapped sub-bins (pc x sub), with optional per-octave weights
  const e36 = new Float64Array(12 * SUBS);
  for (let note = loNote; note < hiNote; note++) {
    const pc = (LO_MIDI + note) % 12, oct = Math.floor(note / 12);
    const w = octW ? (octW[oct] ?? 1) : 1;
    for (let s = 0; s < SUBS; s++) e36[pc * SUBS + s] += w * e[note * SUBS + s];
  }
  // tuning: circular mean of the sub-bin offsets (period = 1 semitone)
  let zr = 0, zi = 0;
  for (let j = 0; j < 12 * SUBS; j++) {
    const phi = (2 * Math.PI * ((j % SUBS) - 1)) / SUBS;
    zr += e36[j] * Math.cos(phi); zi += e36[j] * Math.sin(phi);
  }
  const tuning = Math.atan2(zi, zr) / (2 * Math.PI);          // semitones, [-0.5, 0.5)
  // re-fold at the tuning offset: sample the wrapped 36-bin ring at each pc's (shifted) centre
  const chroma = new Float64Array(12);
  for (let pc = 0; pc < 12; pc++) {
    const idx = pc * SUBS + 1 + tuning * SUBS;
    const i0 = Math.floor(idx), frac = idx - i0;
    const a = e36[((i0 % 36) + 36) % 36], b = e36[(((i0 + 1) % 36) + 36) % 36];
    chroma[pc] = a * (1 - frac) + b * frac;
  }
  if (opts.gate) {                                            // Faraldo-style: zero weak pitch classes pre-match
    let mx = 0; for (let pc = 0; pc < 12; pc++) if (chroma[pc] > mx) mx = chroma[pc];
    for (let pc = 0; pc < 12; pc++) if (chroma[pc] < opts.gate * mx) chroma[pc] = 0;
  }
  // bass-tonic evidence: the dominant pitch class of the LOW octaves (A0..G#2, raw energy - basslines centre on
  // the tonic in this genre space). Sampled on the same tuning ring as the chroma. Used as a scoring prior.
  const bass36 = new Float64Array(12 * SUBS);
  const bassHi = Math.min(hiNote, 24);
  for (let f = f0; f < f1; f++) {
    if (!keep[f]) continue;
    const row = f * nBins;
    for (let note = loNote; note < bassHi; note++) {
      const pc = (LO_MIDI + note) % 12;
      for (let s = 0; s < SUBS; s++) bass36[pc * SUBS + s] += mat[row + note * SUBS + s];
    }
  }
  const bass = new Float64Array(12);
  let bassTot = 0;
  for (let pc = 0; pc < 12; pc++) {
    const idx = pc * SUBS + 1 + tuning * SUBS;
    const i0 = Math.floor(idx), frac = idx - i0;
    bass[pc] = bass36[((i0 % 36) + 36) % 36] * (1 - frac) + bass36[(((i0 + 1) % 36) + 36) % 36] * frac;
    bassTot += bass[pc];
  }
  let bassPc = -1, bassMax = 0;
  for (let pc = 0; pc < 12; pc++) if (bass[pc] > bassMax) { bassMax = bass[pc]; bassPc = pc; }
  const bassStrength = bassTot > 0 ? bassMax / bassTot : 0;   // 1/12 = flat .. 1 = single-note bass
  return { chroma, e36, tuningCents: Math.round(tuning * 100), framesUsed: kept, bassPc, bassStrength };
}

// ---- stage 3: template matching -------------------------------------------------------------------------------
function pearson(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; sab += x * y; saa += x * x; sbb += y * y; }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}
export function scoreProfiles(chroma, profile = DEFAULT_PROFILE) {
  const p = typeof profile === "string" ? PROFILES[profile] : profile;
  const out = [];
  for (const minor of [false, true]) {
    const prof = minor ? p.minor : p.major;
    for (let t = 0; t < 12; t++) {
      const rot = new Float64Array(12);
      for (let i = 0; i < 12; i++) rot[(t + i) % 12] = prof[i];
      out.push({ tonicPc: t, minor, r: pearson(chroma, rot) });
    }
  }
  out.sort((a, b) => b.r - a.r);
  return out;
}

// ---- entry ----------------------------------------------------------------------------------------------------
export function detectKey(decoded, opts = {}) {
  const o = { ...DEFAULT_OPTS, ...opts };
  const none = { camelot: null, name: null, minor: null, tonicPc: null, conf: 0, tuningCents: 0, r: 0, margin: 0 };
  const spect = computeNoteSpectrogram(decoded, o);
  if (!spect) return none;
  const c = chromaFromSpectrogram(spect, o);
  if (!c) return none;
  let scored = scoreProfiles(c.chroma, o.profile || DEFAULT_PROFILE);
  // bass-tonic prior: candidates whose tonic IS the dominant bass pitch class get a nudge (basslines centre on
  // the tonic in this genre space; also the recovery path for true majors - see modeFlip below)
  if (o.bassBonus && c.bassPc >= 0) {
    scored = scored.map((s) => ({ ...s, r: s.r + (s.tonicPc === c.bassPc ? o.bassBonus * (c.bassStrength ?? 1) : 0) })).sort((a, b) => b.r - a.r);
  }
  let best = scored[0];
  const margin = best.r - (scored[1] ? scored[1].r : 0);
  // parallel-major flip: edmm's flat major profile can never WIN a correlation, so a clearly major third on the
  // winning tonic flips the mode (the only route to a major call, and it measurably helps on both corpora)
  if (o.modeFlip && best.minor && c.chroma[(best.tonicPc + 4) % 12] > o.modeFlip * c.chroma[(best.tonicPc + 3) % 12]) {
    best = { tonicPc: best.tonicPc, minor: false, r: best.r };
  }
  const name = best.minor ? MINOR_NAMES[best.tonicPc] : MAJOR_NAMES[best.tonicPc];
  // margin -> confidence, calibrated on GiantSteps under the shipped config (margin quintiles hit 36/52/63/80/81%
  // exact; exact-or-Camelot-adjacent 64-87%): ~0.07 -> 0.3, ~0.23 -> 0.63, >=0.41 -> capped 1. Camelot-adjacent
  // misses dominate the residual, so even low-conf keys are usually still mix-usable.
  const conf = Math.max(0, Math.min(1, 0.15 + 2.1 * margin));
  return {
    camelot: keyToCamelot(name), name, minor: best.minor, tonicPc: best.tonicPc,
    conf: +conf.toFixed(3), tuningCents: c.tuningCents, r: +best.r.toFixed(4), margin: +margin.toFixed(4),
  };
}
