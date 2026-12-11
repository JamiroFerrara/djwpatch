// peaks-bands.js - the waveform analysis math, PURE: the same (decoded, warpMarkers, beat0, totalBeats, opts) always gives byte-identical peaks/bands
// (the analysis cache and the cue fingerprint rely on it). Runs in analysis-worker.js or inline. opts = { binsPerBeat, bandLoHz, bandMidHz, bandHiHz, normPct, tempo }.

import { makeBeatToSec } from "./warp-grid.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// --- WASM biquad kernel (peaks-bands.wasm from tools/peaks-bands.wat): machine code from the first sample on any V8 (the JS loop ran interpreted ~36 s
// for a first track). Compile failure -> the byte-identical JS runFilterBin, so WASM can never break analysis (peaks-bands-wasm.test.js).
// MEMORY IS ALLOCATED, NEVER GROWN: Memory.grow() throws on Windows/Electron-31.
let wasmModule = null;
try {
  const bytes = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "peaks-bands.wasm"));
  wasmModule = new WebAssembly.Module(bytes);
} catch { wasmModule = null; }

let wasmMemory = null, wasmRun = null, wasmMemPages = 0;
function ensureWasm(neededBytes) {                         // (re)allocate the memory + instance only when a bigger track appears
  const need = Math.ceil(neededBytes / 65536) + 1;         // pages (+1 slack); reused for same-or-smaller tracks
  if (need > wasmMemPages) {
    // maximum === initial (FIXED memory): a growable one reserves GBs of address space, ~60 s on Windows. A bigger track gets a fresh bounded alloc.
    wasmMemory = new WebAssembly.Memory({ initial: need, maximum: need });
    wasmRun = new WebAssembly.Instance(wasmModule, { env: { memory: wasmMemory } }).exports.runFilterChunk;
    wasmMemPages = need;
  }
}
let filterImpl = "wasm";                                    // reflects the LAST filterBin() call; surfaced in the diagnostics analysis line
export function filterDiag() { return filterImpl; }

// Biquad COEFFICIENTS (b0,b1,b2,A1,A2) for one band; the difference equation is inlined with flat locals (a per-sample closure never got optimized).
function biquadCoefs(type, sr, fc, Q = 0.707) {
  const w = 2 * Math.PI * fc / sr, cs = Math.cos(w), sn = Math.sin(w), al = sn / (2 * Q);
  let b0, b1, b2;
  if (type === "lp") { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = b0; }
  else if (type === "hp") { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = b0; }
  else { b0 = al; b1 = 0; b2 = -al; }                 // bandpass (0 dB peak, constant skirt)
  const a0 = 1 + al, a1 = -2 * cs, a2 = 1 - al;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, A1: a1 / a0, A2: a2 / a0 };
}

// The per-sample hot loop as a top-level function of typed arrays + numbers only (never deopts on the caller's object shapes), so warmupFilterPath()
// pre-JITs the SAME function. 3 biquads per sample; cf = 15 coefficients [L b0,b1,b2,A1,A2 | M ... | H ...].
function runFilterBin(ch0, ch1, stereo, nSamp, sStart, sEnd, binStart, nbins, cf, sumL, sumM, sumH, cnt, pkMin, pkMax) {
  const Lb0 = cf[0], Lb1 = cf[1], Lb2 = cf[2], LA1 = cf[3], LA2 = cf[4];
  const Mb0 = cf[5], Mb1 = cf[6], Mb2 = cf[7], MA1 = cf[8], MA2 = cf[9];
  const Hb0 = cf[10], Hb1 = cf[11], Hb2 = cf[12], HA1 = cf[13], HA2 = cf[14];
  let Lx1 = 0, Lx2 = 0, Ly1 = 0, Ly2 = 0, Mx1 = 0, Mx2 = 0, My1 = 0, My2 = 0, Hx1 = 0, Hx2 = 0, Hy1 = 0, Hy2 = 0, bin = 0;
  for (let s = 0; s < nSamp; s++) {
    const v = stereo ? (ch0[s] + ch1[s]) * 0.5 : ch0[s];
    const l = Lb0 * v + Lb1 * Lx1 + Lb2 * Lx2 - LA1 * Ly1 - LA2 * Ly2; Lx2 = Lx1; Lx1 = v; Ly2 = Ly1; Ly1 = l;
    const m = Mb0 * v + Mb1 * Mx1 + Mb2 * Mx2 - MA1 * My1 - MA2 * My2; Mx2 = Mx1; Mx1 = v; My2 = My1; My1 = m;
    const h = Hb0 * v + Hb1 * Hx1 + Hb2 * Hx2 - HA1 * Hy1 - HA2 * Hy2; Hx2 = Hx1; Hx1 = v; Hy2 = Hy1; Hy1 = h;
    if (s < sStart || s >= sEnd) continue;
    while (bin < nbins - 1 && s >= binStart[bin + 1]) bin++;
    if (v < pkMin[bin]) pkMin[bin] = v; if (v > pkMax[bin]) pkMax[bin] = v;
    sumL[bin] += l * l; sumM[bin] += m * m; sumH[bin] += h * h; cnt[bin]++;
  }
}

// runFilterBinWasm: same contract, the PCM streamed through a fixed CHUNK window (never a ~155 MB WASM alloc: 7-60 s on Windows); filter state
// carries across chunks, so output is byte-identical.
const align8 = (x) => (x + 7) & ~7;
const CHUNK = 1 << 19;   // 524288 samples/chunk = a 4 MB stereo window
function runFilterBinWasm(ch0, ch1, stereo, nSamp, sStart, sEnd, binStart, nbins, cf, sumL, sumM, sumH, cnt, pkMin, pkMax) {
  let off = 0;
  const binOff = off; off = align8(off + (nbins + 1) * 4);
  const cfOff = off; off = align8(off + 15 * 8);
  const stateOff = off; off = align8(off + 13 * 8);           // 12 f64 filter state + bin cursor (i32 at +96), carried across chunks
  const sumLOff = off; off = align8(off + nbins * 8);
  const sumMOff = off; off = align8(off + nbins * 8);
  const sumHOff = off; off = align8(off + nbins * 8);
  const cntOff = off; off = align8(off + nbins * 8);
  const pkMinOff = off; off = align8(off + nbins * 4);
  const pkMaxOff = off; off = align8(off + nbins * 4);
  const ch0Off = off; off = align8(off + CHUNK * 4);
  const ch1Off = off; off = align8(off + CHUNK * 4);
  ensureWasm(off);                                             // a few MB, bounded -> fast to allocate on every OS (incl. Windows)
  const buf = wasmMemory.buffer;
  new Int32Array(buf, binOff, nbins + 1).set(binStart);
  new Float64Array(buf, cfOff, 15).set(cf);
  new Float64Array(buf, stateOff, 13).fill(0);               // filter state + bin cursor start at 0
  new Float64Array(buf, sumLOff, nbins).fill(0);
  new Float64Array(buf, sumMOff, nbins).fill(0);
  new Float64Array(buf, sumHOff, nbins).fill(0);
  new Float64Array(buf, cntOff, nbins).fill(0);
  new Float32Array(buf, pkMinOff, nbins).fill(0);
  new Float32Array(buf, pkMaxOff, nbins).fill(0);
  const dst0 = new Float32Array(buf, ch0Off, CHUNK);
  const dst1 = stereo ? new Float32Array(buf, ch1Off, CHUNK) : null;
  for (let start = 0; start < nSamp; start += CHUNK) {
    const len = Math.min(CHUNK, nSamp - start);
    dst0.set(ch0.subarray(start, start + len));               // copy just this chunk into the fixed window (kernel reads only [0,len))
    if (stereo) dst1.set(ch1.subarray(start, start + len));
    wasmRun(ch0Off, ch1Off, stereo ? 1 : 0, len, start, sStart, sEnd, binOff, nbins, cfOff, stateOff, sumLOff, sumMOff, sumHOff, cntOff, pkMinOff, pkMaxOff);
  }
  sumL.set(new Float64Array(buf, sumLOff, nbins));
  sumM.set(new Float64Array(buf, sumMOff, nbins));
  sumH.set(new Float64Array(buf, sumHOff, nbins));
  cnt.set(new Float64Array(buf, cntOff, nbins));
  pkMin.set(new Float32Array(buf, pkMinOff, nbins));
  pkMax.set(new Float32Array(buf, pkMaxOff, nbins));
}

// WASM when loaded, else JS; a WASM throw re-zeroes the accumulators and reruns the JS loop.
function filterBin(ch0, ch1, stereo, nSamp, sStart, sEnd, binStart, nbins, cf, sumL, sumM, sumH, cnt, pkMin, pkMax) {
  if (wasmModule) {
    try {
      runFilterBinWasm(ch0, ch1, stereo, nSamp, sStart, sEnd, binStart, nbins, cf, sumL, sumM, sumH, cnt, pkMin, pkMax);
      filterImpl = "wasm";
      return;
    } catch (e) {
      // Record WHY it fell back (diagnostics line; worker console.error doesn't reach server.log on Windows), re-zero, rerun JS.
      filterImpl = `js-fallback(${(e && e.name) || "err"}: ${String((e && e.message) || e).slice(0, 60)})`;
      sumL.fill(0); sumM.fill(0); sumH.fill(0); cnt.fill(0); pkMin.fill(0); pkMax.fill(0);
    }
  } else {
    filterImpl = "js-nowasm";
  }
  runFilterBin(ch0, ch1, stereo, nSamp, sStart, sEnd, binStart, nbins, cf, sumL, sumM, sumH, cnt, pkMin, pkMax);
}

// Pre-JIT runFilterBin at worker startup (stereo + mono). Returns its ms (small = JIT engaged).
export function warmupFilterPath() {
  if (wasmModule) return 0;   // WASM is machine-code cold: skip the JS pre-JIT
  const t0 = (typeof performance !== "undefined" ? performance.now() : 0);
  const n = 44100 * 8, ch0 = new Float32Array(n), ch1 = new Float32Array(n);
  for (let i = 0; i < n; i++) { ch0[i] = Math.sin(i * 0.04) * 0.4; ch1[i] = Math.sin(i * 0.043) * 0.35; }
  const nbins = 1600, binStart = new Int32Array(nbins + 1);
  for (let i = 0; i <= nbins; i++) binStart[i] = Math.min(n, Math.round(i * n / nbins));
  const cf = Float64Array.of(0.02, 0.04, 0.02, -1.9, 0.9, 0.03, 0, -0.03, -1.8, 0.85, 0.5, -1, 0.5, -1.7, 0.8);
  const sumL = new Float64Array(nbins), sumM = new Float64Array(nbins), sumH = new Float64Array(nbins), cnt = new Float64Array(nbins);
  const pkMin = new Float32Array(nbins), pkMax = new Float32Array(nbins);
  for (let k = 0; k < 3; k++) runFilterBin(ch0, ch1, true, n, 0, n, binStart, nbins, cf, sumL, sumM, sumH, cnt, pkMin, pkMax);
  runFilterBin(ch0, null, false, n, 0, n, binStart, nbins, cf, sumL, sumM, sumH, cnt, pkMin, pkMax);   // also warm the mono path
  return Math.round((typeof performance !== "undefined" ? performance.now() : 0) - t0);
}

// Normalise ONE band to 0..255 by its OWN percentile (a shared scale lets bass crush mids/highs).
function normBand(rms, normPct) {
  const n = rms.length;
  const sorted = Float64Array.from(rms).sort();         // typed-array sort is numeric
  const p = sorted[Math.min(n - 1, Math.floor(n * normPct))] || 1e-9;   // percentile -> ignore a few loud transients
  const out = new Uint8Array(n), k = 255 / p;
  for (let i = 0; i < n; i++) { const v = rms[i] * k; out[i] = v > 255 ? 255 : v; }
  return out;
}

export const MAX_RENDER_BEATS = 1000000;

// Min/max peaks + 3-band energy for one clip from decoded PCM. Pure (re-run when crossovers change).
export function computePeaksAndBands(decoded, warpMarkers, beat0, totalBeats, opts) {
  const { sr, ch0, ch1 } = decoded;
  const { binsPerBeat, bandLoHz, bandMidHz, bandHiHz, normPct, tempo, warping } = opts;
  // UNWARPED: "beats" are seconds and Live's reported markers are a dormant grid: IDENTITY map.
  const beatToSec = warping === false ? ((b) => b) : makeBeatToSec(warpMarkers, 60 / (tempo || 120));
  // A clip Live is still recording reports 63,072,000 beats; at ~126 bytes per bin the process reached 331 GB and macOS killed it.
  if (totalBeats > MAX_RENDER_BEATS) throw Object.assign(new Error(`clip range of ${Math.round(totalBeats)} beats is too long to draw`), { code: "RANGE" });
  const nbins = Math.max(1, Math.round(totalBeats * binsPerBeat));

  // bin -> sample-start boundaries (warp map, clamped, non-decreasing), ONE partition shared by peaks and colour.
  // `shift` (mp3AlignShift) re-aligns MP3s to Live: subtract it; 0 for lossless / untagged.
  const shift = decoded.alignShift || 0;
  const binStart = new Int32Array(nbins + 1);
  { let prev = 0; for (let i = 0; i <= nbins; i++) { let s = Math.round(beatToSec(beat0 + i / binsPerBeat) * sr) - shift; if (s < 0) s = 0; if (s < prev) s = prev; if (s > ch0.length) s = ch0.length; binStart[i] = s; prev = s; } }

  // --- single pass: peaks AND per-bin 3-band energy in one walk (the biquads need every sample anyway); the hot loop is runFilterBin ---
  const L = biquadCoefs("lp", sr, bandLoHz), M = biquadCoefs("bp", sr, bandMidHz, 0.7), H = biquadCoefs("hp", sr, bandHiHz);
  const cf = Float64Array.of(L.b0, L.b1, L.b2, L.A1, L.A2, M.b0, M.b1, M.b2, M.A1, M.A2, H.b0, H.b1, H.b2, H.A1, H.A2);
  const sumL = new Float64Array(nbins), sumM = new Float64Array(nbins), sumH = new Float64Array(nbins), cnt = new Float64Array(nbins);
  const pkMin = new Float32Array(nbins), pkMax = new Float32Array(nbins);
  filterBin(ch0, ch1, !!ch1, ch0.length, binStart[0], binStart[nbins], binStart, nbins, cf, sumL, sumM, sumH, cnt, pkMin, pkMax);
  // PER-TRACK NORMALIZE: scale the strongest peak toward full scale (capped at 8x), then signed bytes. Colour is separate.
  let pkAbs = 0; for (let i = 0; i < nbins; i++) { const a = Math.max(pkMax[i], -pkMin[i]); if (a > pkAbs) pkAbs = a; }
  const norm = pkAbs > 1e-3 ? Math.min(8, 1 / pkAbs) : 1;
  const peaksMin = new Int8Array(nbins), peaksMax = new Int8Array(nbins);
  for (let i = 0; i < nbins; i++) {
    const lo = Math.round(pkMin[i] * norm * 127), hi = Math.round(pkMax[i] * norm * 127);
    peaksMin[i] = lo < -127 ? -127 : lo; peaksMax[i] = hi > 127 ? 127 : hi;
  }
  // per-bin RMS per band, each band normalised independently (colour = spectral BALANCE)
  const rmsL = new Float64Array(nbins), rmsM = new Float64Array(nbins), rmsH = new Float64Array(nbins);
  for (let i = 0; i < nbins; i++) {
    const c = cnt[i] || 1;
    rmsL[i] = Math.sqrt(sumL[i] / c); rmsM[i] = Math.sqrt(sumM[i] / c); rmsH[i] = Math.sqrt(sumH[i] / c);
  }
  const bandLow = normBand(rmsL, normPct), bandMid = normBand(rmsM, normPct), bandHigh = normBand(rmsH, normPct);

  return {
    peaksMin: Buffer.from(peaksMin.buffer).toString("base64"),
    peaksMax: Buffer.from(peaksMax.buffer).toString("base64"),
    bandLow: Buffer.from(bandLow.buffer).toString("base64"),
    bandMid: Buffer.from(bandMid.buffer).toString("base64"),
    bandHigh: Buffer.from(bandHigh.buffer).toString("base64"),
  };
}

// Test seam (peaks-bands-wasm.test.js): both kernels + whether WASM loaded. Not used by the app.
export const __test = { runFilterBin, runFilterBinWasm, hasWasm: () => !!wasmModule };
