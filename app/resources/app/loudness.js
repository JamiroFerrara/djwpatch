// loudness.js - integrated loudness (ITU-R BS.1770-4) + sample peak, pure DSP, for AUTO GAIN.
// K-weighting -> 400 ms blocks, 75% overlap -> two-stage gate (-70 LUFS absolute, -10 LU relative) -> integrated. The gate ignores silence.
// Filters: ffmpeg ebur128's bilinear parametrization (matches the 48 kHz reference tables, works at any rate); NOT the RBJ shelf (~0.26 dB low).
// MONO RULE: a mono clip plays dual mono in Live (+3 dB), so ch1 == null measures as channel power x2.

const BLOCK_S = 0.4;                 // gating block length (BS.1770-4)
const HOPS_PER_BLOCK = 4;            // 75% overlap -> hop = 100 ms
const ABS_GATE = -70;                // absolute gate (LUFS)
const REL_GATE = -10;                // relative gate (LU below ungated-above-abs mean)

// Stage 1: the +4 dB high shelf; the Vb exponent is the spec's own.
function specShelf(sr) {
  const f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  const K = Math.tan((Math.PI * f0) / sr);
  const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  const a0 = 1 + K / Q + K * K;
  return {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
}
// Stage 2: the RLB high-pass (revised low-frequency B-curve). b = [1, -2, 1] exactly, per the spec table.
function specHighPass(sr) {
  const f0 = 38.13547087602444, Q = 0.5003270373238773;
  const K = Math.tan((Math.PI * f0) / sr);
  const d = 1 + K / Q + K * K;
  return { b0: 1, b1: -2, b2: 1, a1: (2 * (K * K - 1)) / d, a2: (1 - K / Q + K * K) / d };
}

// The K-weighting pre-filter pair for an arbitrary sample rate.
export function kWeightCoeffs(sr) {
  return { shelf: specShelf(sr), hp: specHighPass(sr) };
}

// One channel: K-weight and accumulate energy per 100 ms hop + the raw peak (Direct Form I state across the channel).
function channelHopEnergies(x, hop, co) {
  const nHops = Math.floor(x.length / hop);
  const e = new Float64Array(nHops);
  let s = co.shelf, h = co.hp;
  let sx1 = 0, sx2 = 0, sy1 = 0, sy2 = 0;   // shelf state
  let hx1 = 0, hx2 = 0, hy1 = 0, hy2 = 0;   // high-pass state
  let peak = 0;
  for (let j = 0; j < nHops; j++) {
    let acc = 0;
    const end = (j + 1) * hop;
    for (let i = j * hop; i < end; i++) {
      const v = x[i];
      const av = v < 0 ? -v : v; if (av > peak) peak = av;
      const ys = s.b0 * v + s.b1 * sx1 + s.b2 * sx2 - s.a1 * sy1 - s.a2 * sy2;
      sx2 = sx1; sx1 = v; sy2 = sy1; sy1 = ys;
      const yh = h.b0 * ys + h.b1 * hx1 + h.b2 * hx2 - h.a1 * hy1 - h.a2 * hy2;
      hx2 = hx1; hx1 = ys; hy2 = hy1; hy1 = yh;
      acc += yh * yh;
    }
    e[j] = acc;
  }
  return { e, peak, nHops };
}

// Returns { lufs (null = unmeasurable, stored too), peak (dBFS, null for silence; informational: Live's clip stage can't clip), dur }.
export function measureLoudness({ ch0, ch1, sr }) {
  if (!ch0 || !sr || ch0.length < Math.round(BLOCK_S * sr)) return { lufs: null, peak: null, dur: ch0 && sr ? +(ch0.length / sr).toFixed(1) : 0 };
  const hop = Math.round((BLOCK_S / HOPS_PER_BLOCK) * sr);
  const co = kWeightCoeffs(sr);
  const c0 = channelHopEnergies(ch0, hop, co);
  const c1 = ch1 ? channelHopEnergies(ch1, hop, co) : null;
  const nHops = c1 ? Math.min(c0.nHops, c1.nHops) : c0.nHops;
  const peakLin = Math.max(c0.peak, c1 ? c1.peak : 0);
  // Block mean squares: HOPS_PER_BLOCK hop energies per channel, channel powers summed; mono -> x2.
  const blockN = hop * HOPS_PER_BLOCK;
  const nBlocks = nHops - (HOPS_PER_BLOCK - 1);
  if (nBlocks < 1) return { lufs: null, peak: peakLin > 0 ? +(20 * Math.log10(peakLin)).toFixed(1) : null, dur: +(ch0.length / sr).toFixed(1) };
  const power = new Float64Array(nBlocks);
  for (let j = 0; j < nBlocks; j++) {
    let p = 0;
    for (let k = 0; k < HOPS_PER_BLOCK; k++) p += c0.e[j + k] + (c1 ? c1.e[j + k] : c0.e[j + k]);
    power[j] = p / blockN;
  }
  const toL = (p) => -0.691 + 10 * Math.log10(p);
  const absLin = Math.pow(10, (ABS_GATE + 0.691) / 10);
  // Stage 1: absolute gate.
  let sum = 0, n = 0;
  for (let j = 0; j < nBlocks; j++) if (power[j] > absLin) { sum += power[j]; n++; }
  if (!n) return { lufs: null, peak: peakLin > 0 ? +(20 * Math.log10(peakLin)).toFixed(1) : null, dur: +(ch0.length / sr).toFixed(1) };
  // Stage 2: relative gate REL_GATE under the stage-1 mean.
  const relLin = Math.pow(10, (toL(sum / n) + REL_GATE + 0.691) / 10);
  let sum2 = 0, n2 = 0;
  for (let j = 0; j < nBlocks; j++) if (power[j] > absLin && power[j] > relLin) { sum2 += power[j]; n2++; }
  const lufs = n2 ? +toL(sum2 / n2).toFixed(1) : null;
  return { lufs, peak: peakLin > 0 ? +(20 * Math.log10(peakLin)).toFixed(1) : null, dur: +(ch0.length / sr).toFixed(1) };
}

// Live's Clip.gain taper, MEASURED (Live 12): 0.4 = 0 dB; above, linear 40 dB per unit (1.0 = +24 dB); below, db = -(42u + 200u^2), u = 0.4 - f.
// Reproduces Live's display exactly at every probed point. Locked by tests; never replace with a guess.
export function dbToClipGain(db) {
  if (!Number.isFinite(db)) return null;
  if (db >= 0) return Math.min(1, 0.4 + db / 40);
  return Math.max(0, 0.4 - (-42 + Math.sqrt(1764 - 800 * db)) / 400);
}
// The inverse (a clip's own gain in dB): a stem deck levels N stems by ONE delta on top of each stem's own gain.
export function clipGainToDb(f) {
  if (!Number.isFinite(f)) return null;
  if (f >= 0.4) return (f - 0.4) * 40;
  if (f <= 0) return -Infinity;
  const u = 0.4 - f;
  return -(42 * u + 200 * u * u);
}
