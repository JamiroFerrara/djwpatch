// decode-analyze.js - the audio pipeline (read -> decode -> fingerprint -> peaks/bands), run inside analysis-worker.js OFF the main loop
// (FLAC/AIFF decode is synchronous and blocked the loop ~0.8 s). The PCM never leaves this module; the decode LRU lives here.
// The fingerprint keys every saved hot cue and grid: never change what it hashes. analyzeFile() is the entry point.

import fs from "node:fs";
import crypto from "node:crypto";
import audioDecode from "audio-decode";
// audio-decode reads buf.buffer from byte 0, so a Buffer sliced from a shared pool (Node 24.20 readFileSync) decodes junk: copy only then.
const decodeAudio = (buf) => audioDecode(buf.byteOffset === 0 && buf.buffer.byteLength === buf.length ? buf : Uint8Array.prototype.slice.call(buf));
import { computePeaksAndBands, filterDiag } from "./peaks-bands.js";
import { isMp4, parseMp4 } from "./mp4-demux.js";
import { decodeMp4Js, AAC_DEFAULT_PRIMING, mp4Trim, narrowTo16 } from "./mp4-decode.js";
import { decodeViaPlatform, platformDecoderName } from "./platform-decode.js";

const DECODE_CACHE_MAX_BYTES = 500 * 1024 * 1024;  // ~500 MB/worker of decoded PCM, evicted oldest-first by BYTES (a count cap pinned GBs on hour-long WAVs); the newest always stays
const decodeCache = new Map();  // filePath -> { sr, ch0, ch1 }   (insertion order = LRU; most-recent is last)
const entryBytes = (d) => (d && d.ch0 ? d.ch0.byteLength : 0) + (d && d.ch1 ? d.ch1.byteLength : 0);   // resident PCM size of one entry (Float32 channels)
const decodeInflight = new Map(); // filePath -> Promise: concurrent decodes of one file share ONE decode

// AIFF / AIFC fallback (audio-decode has none): COMM + SSND -> the decodeFile shape. NONE/twos (BE), sowt (LE), fl32 at 8/16/24/32-bit.
function readExtendedFloat80(b, o) {                                  // 80-bit IEEE-754 extended (AIFF sample-rate encoding)
  const sign = (b[o] & 0x80) ? -1 : 1, expon = ((b[o] & 0x7f) << 8) | b[o + 1];
  const hi = b.readUInt32BE(o + 2), lo = b.readUInt32BE(o + 6);
  if (!expon && !hi && !lo) return 0;
  const e = expon - 16383 - 31;
  return sign * (hi * Math.pow(2, e) + lo * Math.pow(2, e - 32));
}
function decodeAiff(buf) {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "FORM") throw new Error("not AIFF");
  const form = buf.toString("latin1", 8, 12);
  if (form !== "AIFF" && form !== "AIFC") throw new Error("not AIFF");
  let comm = null, ssndOff = -1, ssndDataOff = 0, compression = "NONE";
  for (let p = 12; p + 8 <= buf.length;) {
    const id = buf.toString("latin1", p, p + 4); let size = buf.readUInt32BE(p + 4); const body = p + 8;
    if (id === "COMM") {
      comm = { channels: buf.readUInt16BE(body), frames: buf.readUInt32BE(body + 2), bits: buf.readUInt16BE(body + 6), rate: readExtendedFloat80(buf, body + 8) };
      if (form === "AIFC" && size >= 22) compression = buf.toString("latin1", body + 18, body + 22);
    } else if (id === "SSND") { ssndOff = body; ssndDataOff = body + 8 + buf.readUInt32BE(body); }   // skip offset+blockSize, +offset
    p = body + size + (size & 1);                                    // chunks are word-aligned (pad odd sizes)
  }
  if (!comm || ssndOff < 0) throw new Error("AIFF missing COMM/SSND");
  const { channels, frames: declFrames, bits, rate } = comm;
  const le = (compression === "sowt" || compression === "SOWT");     // sowt = little-endian PCM (the rest are big-endian)
  const isFloat = (compression === "fl32" || compression === "FL32" || compression === "fl64" || compression === "FL64");
  // WHITELIST the compression: an unknown AIFC codec would read as PCM garbage that LOOKS decoded; anything else throws.
  if (!le && !isFloat && compression !== "NONE" && compression !== "twos" && compression !== "TWOS") throw new Error("unsupported AIFF compression: " + compression);
  const bytes = bits >> 3, data = buf, base = ssndDataOff;
  if (!(channels > 0) || !(bytes > 0) || !(rate > 0)) throw new Error("bad AIFF COMM (channels/bits/rate)");
  // CLAMP the declared frame count to what SSND holds (a corrupt count over-allocates and spins).
  const frames = Math.min(declFrames >>> 0, Math.max(0, Math.floor((data.length - base) / (channels * bytes))));
  const out = []; for (let c = 0; c < channels; c++) out.push(new Float32Array(frames));
  const norm = bits >= 32 ? 2147483648 : (1 << (bits - 1));
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      const o = base + (f * channels + c) * bytes; if (o + bytes > data.length) break;
      let v;
      if (isFloat) v = bytes === 8 ? data.readDoubleBE(o) : (le ? data.readFloatLE(o) : data.readFloatBE(o));
      else if (bytes === 1) v = ((data[o] << 24) >> 24) / 128;       // 8-bit AIFF is SIGNED: sign-extend
      else if (bytes === 2) v = (le ? data.readInt16LE(o) : data.readInt16BE(o)) / norm;
      else if (bytes === 3) { const x = le ? (data[o] | (data[o+1]<<8) | (data[o+2]<<16)) : ((data[o]<<16) | (data[o+1]<<8) | data[o+2]); v = (x >= 0x800000 ? x - 0x1000000 : x) / norm; }
      else v = (le ? data.readInt32LE(o) : data.readInt32BE(o)) / norm;
      out[c][f] = v;
    }
  }
  return { sampleRate: rate, numberOfChannels: channels, getChannelData: (c) => out[c] };
}

// WAV fallback for WAVE_FORMAT_EXTENSIBLE (0xFFFE), which node-wav rejects: the real format is the SubFormat GUID's first 2 bytes.
// Same int/float layouts as node-wav, WHITELISTED; keyed off the RIFF magic, not the error text.
export function decodeWav(buf) {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") throw new Error("not WAV");
  let fmt = null, dataOff = -1, dataLen = 0;
  for (let p = 12; p + 8 <= buf.length;) {
    const id = buf.toString("latin1", p, p + 4); const size = buf.readUInt32LE(p + 4); const body = p + 8;
    if (id === "fmt ") {
      let tag = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2), rate = buf.readUInt32LE(body + 4), bits = buf.readUInt16LE(body + 14);
      if (tag === 0xfffe && size >= 40) tag = buf.readUInt16LE(body + 24);   // real format = first 2 bytes of the SubFormat GUID (after fmt 16 + cbSize 2 + validBits 2 + channelMask 4)
      fmt = { tag, channels, rate, bits };
    } else if (id === "data") { dataOff = body; dataLen = size; }
    p = body + size + (size & 1);                                            // chunks are word-aligned (pad odd sizes)
  }
  if (!fmt || dataOff < 0) throw new Error("WAV missing fmt/data");
  const { tag, channels, rate, bits } = fmt;
  const isFloat = tag === 0x0003;
  if (tag !== 0x0001 && !isFloat) throw new Error("unsupported WAV sub-format: 0x" + tag.toString(16));
  const bytes = bits >> 3;
  if (!(channels > 0) || !(bytes > 0) || !(rate > 0)) throw new Error("bad WAV fmt (channels/bits/rate)");
  // CLAMP the declared data size to the bytes present.
  const avail = Math.max(0, Math.min(dataLen >>> 0, buf.length - dataOff));
  const frames = Math.floor(avail / (channels * bytes));
  const out = []; for (let c = 0; c < channels; c++) out.push(new Float32Array(frames));
  const norm = bits >= 32 ? 2147483648 : (1 << (bits - 1));
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      const o = dataOff + (f * channels + c) * bytes;
      let v;
      if (isFloat) v = bytes === 8 ? buf.readDoubleLE(o) : buf.readFloatLE(o);
      else if (bytes === 1) v = (buf[o] - 128) / 128;                        // 8-bit WAV is UNSIGNED (0..255, midpoint 128) - unlike AIFF's signed 8-bit
      else if (bytes === 2) v = buf.readInt16LE(o) / norm;
      else if (bytes === 3) { const x = buf[o] | (buf[o+1]<<8) | (buf[o+2]<<16); v = (x >= 0x800000 ? x - 0x1000000 : x) / norm; }
      else v = buf.readInt32LE(o) / norm;
      out[c][f] = v;
    }
  }
  return { sampleRate: rate, numberOfChannels: channels, getChannelData: (c) => out[c] };
}

// MP3 -> Live ALIGNMENT shift (docs/beatgrid.md 3): Live's buffer leads ours by (frameSamples + 529 + encoder_delay):
//   (1) the Info/Xing header frame: mpg123 skips it, Live decodes it as audio (1152 mpeg1 / 576 mpeg2);
//   (2) mpg123's gapless trim of encDelay + 529 off the HEAD.
// (2) is triggered by the Info/Xing frame, NOT a "LAME" magic: no frame -> no trim; encoder string NUL -> 529 only; any string -> encDelay + 529.
// A tag-less CBR MP3 = 0. Changing this needs a cache FORMAT bump.
const MP3_DECODER_DELAY = 529;   // mpg123/LAME gapless decoder-delay constant (ISO filterbank delay 528, LAME rounds to 529)
const V1_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const V2_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };   // by version bits
// MP3 header facts: null = not an MP3; `tagged` = a header frame; `named` = a usable LAME extension (mpg123's trigger); delay / padding 12-bit (0 unnamed).
function mp3HeaderInfo(buf) {
  try {
    if (!buf || buf.length < 64) return null;
    let i = 0;
    const head4 = buf.toString("latin1", 0, 4);
    if (head4 === "RIFF" || head4 === "fLaC" || head4 === "OggS" || head4 === "FORM") return null;   // wav/flac/ogg/aiff -> not MP3
    if (isMp4(buf)) return null;                                                                   // m4a/mp4/mov -> not MP3 (an ALAC payload can hold a false sync)
    if (buf.toString("latin1", 0, 3) === "ID3") {                                                 // skip ID3v2 to reach the audio
      const sz = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
      i = 10 + sz;
    }
    const lim = Math.min(buf.length - 4, i + 200000);
    for (; i < lim; i++) if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0) break;               // first MPEG frame sync
    if (i >= lim) return null;
    const verBits = (buf[i + 1] >> 3) & 3;                                                         // 3=MPEG1, 2=MPEG2, 0=MPEG2.5, 1=reserved
    if (verBits === 1) return null;
    const mpeg1 = verBits === 3;
    const mono = ((buf[i + 3] >> 6) & 3) === 3;
    const frameSamples = mpeg1 ? 1152 : 576;                                                       // samples in one MPEG frame = the Xing header frame Ableton decodes but mpg123 skips
    const sideInfo = mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17);                                   // Xing/Info tag sits past the side-info block
    const off = i + 4 + sideInfo;
    const magic = buf.toString("latin1", off, off + 4);
    const info = { frameSamples, tagged: false, named: false, encDelay: 0, encPadding: 0 };
    if (magic !== "Xing" && magic !== "Info") return info;                                         // no header frame -> Ableton has no extra lead-in, mpg123 no trim
    info.tagged = true;
    const flags = buf.readUInt32BE(off + 4);
    let p = off + 8;
    if (flags & 1) p += 4;                                                                         // frames field
    if (flags & 2) p += 4;                                                                         // bytes field
    if (flags & 4) p += 100;                                                                       // TOC
    if (flags & 8) p += 4;                                                                         // quality
    // The LAME extension counts when its 9-byte version string is NON-EMPTY (whoever wrote it) and it fits inside this frame.
    const brIdx = (buf[i + 2] >> 4) & 0xf, srIdx = (buf[i + 2] >> 2) & 3, padBit = (buf[i + 2] >> 1) & 1;
    const sr = SAMPLE_RATES[verBits][srIdx], br = (mpeg1 ? V1_BITRATES : V2_BITRATES)[brIdx] * 1000;
    const frameLen = sr && br ? Math.floor((frameSamples / 8) * br / sr) + padBit : 0;
    let named = false;
    for (let k = p; k < p + 9 && k < buf.length; k++) if (buf[k]) { named = true; break; }
    if (named && p + 24 <= buf.length && frameLen && p + 36 <= i + frameLen) {
      const d = p + 21;                                                                            // encoder delay = 12 bits at LAME+21, padding = the next 12
      info.named = true;
      info.encDelay = (buf[d] << 4) | (buf[d + 1] >> 4);
      info.encPadding = ((buf[d + 1] & 0xf) << 8) | buf[d + 2];
    }
    return info;
  } catch { return null; }
}
export function mp3AlignShift(buf) {
  const h = mp3HeaderInfo(buf);
  if (!h || !h.tagged) return 0;
  let shift = h.frameSamples + MP3_DECODER_DELAY;                                                  // (1) the header frame Live decodes + (2) the delay mpg123 strips off any tagged file
  if (h.named && h.encDelay > 0 && h.encDelay < 4000) shift += h.encDelay;                          // (sanity-bounded)
  return shift;
}

// FLAC STREAMINFO total_samples (36 bits at byte 13); 0 when absent.
export function flacTotalSamples(buf) {
  try {
    if (!buf || buf.length < 42 || buf.toString("latin1", 0, 4) !== "fLaC" || (buf[4] & 0x7f) !== 0) return 0;
    const b = 8;                                                                                   // block header (1 type + 3 length bytes) then STREAMINFO
    return (buf[b + 13] & 0x0f) * 4294967296 + buf.readUInt32BE(b + 14);
  } catch { return 0; }
}

// LIVE'S SAMPLE LENGTH for a file (docs/library.md 5), keying the analysis of a clip that doesn't exist yet:
//   WAV / AIFF: n.  FLAC: STREAMINFO total_samples (0 falls through to n).
//   MP3 tagged + LAME ext: n + 2*frameSamples + 529 + encoderPadding.  MP3 untagged: n + frameSamples + 529.
//   M4A: n, unless the track carries an EDIT LIST (liveMp4Length).
export function liveSampleLength(buf, n, sr = 0) {
  const flac = flacTotalSamples(buf);
  if (flac > 0) return flac;
  if (isMp4(buf)) return liveMp4Length(buf, n, sr);
  const h = mp3HeaderInfo(buf);
  if (!h) return n;
  if (!h.tagged) return n + h.frameSamples + MP3_DECODER_DELAY;
  return n + 2 * h.frameSamples + MP3_DECODER_DELAY + (h.named && h.encPadding > 0 && h.encPadding < 4000 ? h.encPadding : 0);
}

// M4A/MP4 (docs/audio-formats.md): without an edit list Live's length = n. WITH one Live reads the EDIT's duration and trims its own codec priming
// (2112 AAC, 0 lossless), not the edit's media_time. A misread container falls back to n (a miss only costs the peaks math).
function liveMp4Length(buf, n, sr) {
  try {
    const { brand, movieTimescale, track } = parseMp4(buf);
    const el = track.elst;
    if (brand === "qt  " || !el || !(el.segmentDuration > 0) || !(movieTimescale > 0) || !(track.timescale > 0)) return n;
    const livePriming = track.codec === "aac" ? AAC_DEFAULT_PRIMING : 0;   // in the MEDIA timescale, as mp4-decode.js records
    const validTs = Math.floor(el.segmentDuration * track.timescale / movieTimescale) - (livePriming - Math.max(0, el.mediaTime));
    const out = Math.round(validTs * ((sr > 0 ? sr : track.sampleRate) / track.timescale));
    return out > 0 && Math.abs(out - n) < n * 0.1 ? out : n;
  } catch { return n; }
}

// FLAC: audio-decode never flushes, so the final partial block was missing; we drive the decoder and flush. THE FINGERPRINT STAYS ON THE
// PRE-FLUSH LENGTH (`fpFrames`): it keys every saved cue and grid. One instance per worker, reset between files.
// ONE SHARED-WASM DECODE AT A TIME: @wasm-audio-decoders reset() FREES the instance between two awaits, so an interleaved caller crashes the
// worker ("null function or function signature mismatch"). The file read stays outside the gate.
let decGate = Promise.resolve();
function gateDecode(fn) {
  const run = decGate.then(fn, fn);
  decGate = run.then(() => {}, () => {});   // the gate never rejects, or one bad file would wedge every later decode
  return run;
}
let flacDec = null;
// SERIALIZED per process and it must stay so (see above); parallelism is across WORKERS.
const decodeFlac = (buf) => gateDecode(() => decodeFlacOne(buf));
async function decodeFlacOne(buf) {
  try { return await flacDrive(buf); }
  catch (e) {
    // Fallback to audio-decode's flac path, INSIDE the gate (its own shared instance crashes the same way). fpFrames 0 = hash the whole decode.
    const audio = await decodeAudio(buf);
    return { audio, fpFrames: 0 };
  }
}
// A trailing ID3v1 tag (128 bytes "TAG") makes the frame parser drop the LAST frame silently; trimming it decodes exactly.
const hasTrailingId3v1 = (buf) =>
  buf.length > 170 && buf[buf.length - 128] === 0x54 && buf[buf.length - 127] === 0x41 && buf[buf.length - 126] === 0x47;

async function flacDrive(buf) {
  let r = await flacRunOnce(buf);
  // THE FINGERPRINT LENGTH IS THE FIRST DECODE'S; keep it separate from the retry's assembly lengths.
  const fpFrames = r.nHead;
  // Retry ONLY a decode that came up short (a false "TAG" can't touch a correct file; a truncated download has no tag).
  const total = flacTotalSamples(buf);
  if (total > 0 && r.nHead + r.nTail < total && hasTrailingId3v1(buf)) {
    const retry = await flacRunOnce(buf.subarray(0, buf.length - 128));
    if (retry.nHead + retry.nTail > r.nHead + r.nTail) r = retry;   // assembled from the retry's OWN arrays and lengths
  }
  return assembleFlac(r, fpFrames);
}

async function flacRunOnce(buf) {
  let head, tail;
  try {
    if (!flacDec) {
      const { FLACDecoder } = await import("@wasm-audio-decoders/flac");
      flacDec = new FLACDecoder();
      await flacDec.ready;
    } else await flacDec.reset();   // INSIDE the try: a reset that throws means the instance is spent
    head = await flacDec.decode(buf);
    tail = await flacDec.flush();
  } catch (e) {
    try { flacDec && flacDec.free(); } catch {}   // an errored instance is not reusable - the next file gets a fresh one
    flacDec = null;
    throw e;
  }
  return { head, tail, nHead: head.channelData[0] ? head.channelData[0].length : 0, nTail: tail.channelData[0] ? tail.channelData[0].length : 0 };
}

function assembleFlac({ head, tail, nHead, nTail }, fpFrames) {
  // A FLAC SHORTER THAN ONE BLOCK comes out entirely on the flush: take the shape from whichever half has it.
  const nch = head.channelData.length || tail.channelData.length;
  const sr = head.sampleRate || tail.sampleRate;
  if (!nch || !(nHead + nTail)) throw new Error("flac: no audio decoded");   // explicit, so the caller's "no audio" path runs instead of a TypeError downstream
  const chans = [];
  for (let c = 0; c < nch; c++) {
    if (!nTail) { chans.push(head.channelData[c]); continue; }
    if (!nHead) { chans.push(tail.channelData[c]); continue; }
    const out = new Float32Array(nHead + nTail);
    out.set(head.channelData[c], 0);
    if (tail.channelData[c]) out.set(tail.channelData[c], nHead);
    chans.push(out);
  }
  return {
    audio: { sampleRate: sr, numberOfChannels: nch, getChannelData: (i) => chans[i] },
    fpFrames,   // 0 for a sub-block file: nothing was ever stored under its old identity
  };
}

// Which codec + engine decoded the file (diagnostics `decode=`), from the container magic.
function decoderTag(buf, aiffFallback, mp4Tag) {
  if (mp4Tag) return mp4Tag;                             // "alac/coreaudio" | "aac/mediafoundation" | "aac/js" ... (decodeMp4Family)
  if (aiffFallback) return "aiff/js";
  const h = buf.toString("latin1", 0, 4);
  if (h === "fLaC") return "flac/wasm";
  if (h === "OggS") return "ogg/wasm";
  if (h === "RIFF") return "wav/js";
  if (h === "FORM") return "aiff/js";
  return "mp3/wasm";                                     // ID3 tag or MPEG frame sync -> mpg123 (WASM)
}

// MP4 family: THE PLATFORM CODEC FIRST (Live converts through CoreAudio / Media Foundation, so our PCM is Live's); mp4-decode.js is the fallback.
// Returns { audio, tag, note }. MEDIA FOUNDATION (docs/audio-formats.md 2) needs: AAC priming/padding trimmed (mp4Trim), HE-AAC's extra
// 481-sample SBR delay at core rate, ALAC requested at 24-bit and narrowed round-half-up (identical PCM and fingerprint to macOS).
export const MF_SBR_DELAY_CORE = 481;
export function platformTrim(audio, info, which) {
  if (which !== "mediafoundation" || !info || !info.track) return audio;
  const tr = info.track, sr = audio.sampleRate, n = audio.getChannelData(0).length;
  const t = mp4Trim(info, n, sr);
  let head = t.head;
  if (tr.codec === "aac" && tr.ascInfo && tr.ascInfo.sbr) head += Math.round(MF_SBR_DELAY_CORE * sr / (tr.ascInfo.sampleRate > 0 ? tr.ascInfo.sampleRate : sr / 2));
  head = Math.min(head, n);
  const count = Math.max(0, Math.min(n - head, t.count));
  const chans = [];
  for (let c = 0; c < audio.numberOfChannels; c++) chans.push(audio.getChannelData(c).subarray(head, head + count));
  return { sampleRate: sr, numberOfChannels: audio.numberOfChannels, getChannelData: (c) => chans[c] };
}
function narrow24InPlace(audio) {   // 24-bit PCM floats (int / 2^23, exact in float32) -> CoreAudio's 16-bit
  for (let c = 0; c < audio.numberOfChannels; c++) { const a = audio.getChannelData(c); for (let i = 0; i < a.length; i++) a[i] = narrowTo16(Math.round(a[i] * 8388608), 24) / 32768; }
  return audio;
}
// The platform decode as the app runs it (HE-AAC at the SBR rate; 24-bit ALAC under MF; then trim + narrowing). null = no codec path.
export async function decodeMp4Platform(filePath, info) {
  const which = platformDecoderName();
  if (!which) return null;
  const tr = info && info.track;
  const sbr = tr && tr.ascInfo && tr.ascInfo.sbr ? tr.ascInfo.extSampleRate : 0;
  const bits = which === "mediafoundation" && tr && tr.codec === "alac" ? 24 : 16;
  const wav = await decodeViaPlatform(filePath, { sampleRate: sbr || (tr && tr.sampleRate) || 0, channels: (tr && tr.channels) || 0, bitsPerSample: bits });
  if (!wav) return null;
  let audio = decodeWav(wav);
  if (which === "mediafoundation" && info) { audio = platformTrim(audio, info, which); if (bits === 24) narrow24InPlace(audio); }
  return audio;
}

async function decodeMp4Family(filePath, buf) {
  let info = null, parseErr = null;
  try { info = parseMp4(buf); } catch (e) { parseErr = e; }
  const codec = info ? info.track.codec : "?";
  const platform = platformDecoderName();
  let platformErr = null;
  if (platform) {
    try {
      const audio = await decodeMp4Platform(filePath, info);
      if (audio) return { audio, tag: `${codec}/${platform}`, note: null };
    } catch (e) { platformErr = e; }
  }
  if (!info) throw parseErr;                            // the container itself is unreadable: say what is wrong with it, not that afconvert also declined
  const js = decodeMp4Js(buf, info);
  const notes = [];
  if (platformErr) notes.push(`${platform} failed (${platformErr.message}); used the JS decoder`);
  if (js.note) notes.push(js.note);
  if (js.bad) notes.push(`${js.bad} undecodable packet(s) left silent (${js.badError})`);
  return { audio: js, tag: `${codec}/js`, note: notes.join("; ") || null };
}

export async function decodeFile(filePath) {
  const hit = decodeCache.get(filePath);
  if (hit) { decodeCache.delete(filePath); decodeCache.set(filePath, hit); return hit; } // touch -> most-recent
  if (decodeInflight.has(filePath)) return decodeInflight.get(filePath);                 // a decode for this file is already running -> share it (don't decode twice)
  const p = (async () => {
    const _tA = performance.now();
    const buf = await fs.promises.readFile(filePath);   // async I/O: don't block the event loop (= playhead ticks) on a big file read
    const _tB = performance.now();                       // read done -> split read (I/O: cloud/AV/disk) from decode (WASM) for the diagnostics
    let audio, aiffFallback = false, mp4Tag = null, mp4Note = null, fpFrames = 0;
    if (isMp4(buf)) {                                    // m4a/mp4/mov: audio-decode has no MP4 demuxer or AAC/ALAC decoder at all - its own path
      const r = await decodeMp4Family(filePath, buf);
      audio = r.audio; mp4Tag = r.tag; mp4Note = r.note;
    } else if (buf.toString("latin1", 0, 4) === "fLaC") {
      const r = await decodeFlac(buf); audio = r.audio; fpFrames = r.fpFrames;
    } else {
      try { audio = await gateDecode(() => decodeAudio(buf)); }   // ogg rides the same gate as flac; wav/aiff below are pure JS with no shared state
      catch (e) {                                        // audio-decode gaps -> our own PCM fallbacks before giving up
        const magic = buf.toString("latin1", 0, 4);
        if (/aiff/i.test(e.message) || magic === "FORM") { audio = decodeAiff(buf); aiffFallback = true; }   // audio-decode ships no AIFF decoder
        else if (magic === "RIFF") audio = decodeWav(buf);  // WAVE_FORMAT_EXTENSIBLE and friends: our own decoder (still "wav/js")
        else throw e;
      }
    }
    const _tC = performance.now();
    const data = {
      sr: audio.sampleRate,
      ch0: audio.getChannelData(0),
      ch1: audio.numberOfChannels > 1 ? audio.getChannelData(1) : null,
      readMs: +(_tB - _tA).toFixed(1),                  // captured once, at first decode (an LRU re-use doesn't re-incur these)
      decodeMs: +(_tC - _tB).toFixed(1),
      decoder: decoderTag(buf, aiffFallback, mp4Tag),   // the diagnostics `decode=` tag, e.g. "flac/wasm" | "alac/coreaudio"
      note: mp4Note,                                     // what the MP4 path wants the deck log to say
    };
    data.fp = fingerprintPCM(data, fpFrames);           // hot-cue identity: hash of the decoded audio; fpFrames = FLAC's pre-flush length
    if (fpFrames && fpFrames < data.ch0.length) data.fpFrames = fpFrames;   // recorded so a future full-length fingerprint could migrate; nothing reads it today
    data.alignShift = mp3AlignShift(buf);
    data.liveFrames = liveSampleLength(buf, data.ch0.length, data.sr);   // Live's sample_length (the rule above)   // mp3 leading-sample gap vs Live (0 for lossless / untagged); computed off `buf`, so the fingerprint is unchanged
    decodeCache.set(filePath, data);
    // evict oldest-first to the byte budget, never the just-decoded entry
    let _tot = 0; for (const v of decodeCache.values()) _tot += entryBytes(v);
    while (_tot > DECODE_CACHE_MAX_BYTES && decodeCache.size > 1) { const k = decodeCache.keys().next().value; _tot -= entryBytes(decodeCache.get(k)); decodeCache.delete(k); }
    return data;
  })();
  decodeInflight.set(filePath, p);
  try { return await p; } finally { decodeInflight.delete(filePath); }
}

// Strided amplitude fingerprint (rate + length + channels + ~4096 probes): warp- and tag-independent. `len` hashes the first `len` frames (FLAC pre-flush).
function fingerprintPCM({ sr, ch0, ch1 }, len) {
  const n = len > 0 && len < ch0.length ? len : ch0.length, h = crypto.createHash("sha1");
  h.update(`${sr}:${n}:${ch1 ? 2 : 1}`);
  const step = Math.max(1, Math.floor(n / 4096)), arr = new Int16Array(Math.floor((n - 1) / step) + 1);
  let k = 0; for (let s = 0; s < n; s += step) arr[k++] = Math.max(-32768, Math.min(32767, Math.round(ch0[s] * 32767)));
  h.update(Buffer.from(arr.buffer, 0, k * 2));
  return h.digest("hex");
}

// BEATGRID DETECTION entry: decode (LRU) + the pure estimator; anchorSec on LIVE's timeline (liveSec = decoderSec + shift/sr). fp rides along.
export async function detectFileGrid({ filePath, tagBpm }) {
  const { detectGrid } = await import("./beat-detect.js");
  const decoded = await decodeFile(filePath);
  const r = detectGrid(decoded, { tagBpm });
  if (r.anchorSec != null && decoded.alignShift) r.anchorSec = +(r.anchorSec + decoded.alignShift / decoded.sr).toFixed(4);
  return { ...r, fp: decoded.fp, sr: decoded.sr, durSec: decoded.ch0 ? +(decoded.ch0.length / decoded.sr).toFixed(1) : null, frames: decoded.ch0 ? decoded.ch0.length : null, liveFrames: decoded.liveFrames || null };   // frames / liveFrames feed predictCreatedClipGeometry (the audio end at full precision - durSec is display-rounded)
}

// KEY DETECTION entry: decode (LRU) + the pure estimator (key-detect.js DEFAULT_OPTS). fp rides along.
export async function detectFileKey({ filePath }) {
  const { detectKey } = await import("./key-detect.js");
  const decoded = await decodeFile(filePath);
  return { ...detectKey(decoded), fp: decoded.fp };
}

// LOUDNESS entry (auto gain): decode (LRU) + the BS.1770 meter.
export async function measureFileLoudness({ filePath }) {
  const { measureLoudness } = await import("./loudness.js");
  const decoded = await decodeFile(filePath);
  return { ...measureLoudness(decoded), fp: decoded.fp };
}

// PREFETCH WARM-UP: pull the file into THIS worker's LRU, return a tiny ack (never the PCM).
export async function warmFileDecode({ filePath }) {
  const decoded = await decodeFile(filePath);
  return { warmed: true, fp: decoded.fp, sr: decoded.sr, frames: decoded.ch0 ? decoded.ch0.length : null, liveFrames: decoded.liveFrames || null };
}

// STEM SONG entry (docs/stems.md 1): mix waveform, loudness and key from the SUM of the N stems on LIVE's timeline (alignShift). want = { pab, loud, key }.
export async function analyzeSum({ filePaths, warpMarkers, beat0, totalBeats, opts, want = {} }) {
  const t0 = performance.now();
  // Add each stem as it decodes and let it go (holding all N peaked at ~900 MB for 8 stems).
  let s0 = null, s1 = null, len = 0, sr = null;
  const fps = [];
  const grow = (a, n) => { if (!a) return a; const b = new Float32Array(n); b.set(a); return b; };
  for (const f of filePaths || []) {
    const d = await decodeFile(f);
    if (sr == null) sr = d.sr;
    else if (d.sr !== sr) throw Object.assign(new Error("stems differ in sample rate"), { code: "SRMIX" });
    const sh = d.alignShift || 0, need = d.ch0.length + sh;
    if (need > len) { s0 = s0 ? grow(s0, need) : new Float32Array(need); s1 = grow(s1, need); len = need; }
    if (d.ch1 && !s1) s1 = Float32Array.from(s0);                 // the mono stems added so far sound in both channels
    const a = d.ch0, b = d.ch1 || d.ch0, n = a.length;
    for (let j = 0; j < n; j++) s0[j + sh] += a[j];
    if (s1) for (let j = 0; j < n; j++) s1[j + sh] += b[j];
    fps.push(d.fp);
  }
  if (!fps.length) throw Object.assign(new Error("no stems"), { code: "NOSTEMS" });
  const mix = { sr, ch0: s0, ch1: s1, alignShift: 0 };
  const out = { fps, sr };
  if (want.pab) out.pab = computePeaksAndBands(mix, warpMarkers, beat0, totalBeats, opts);
  if (want.loud) { const { measureLoudness } = await import("./loudness.js"); const l = measureLoudness(mix); out.lufs = l.lufs; out.peak = l.peak; }
  if (want.key) { const { detectKey } = await import("./key-detect.js"); out.key = detectKey(mix); }
  out.ms = +(performance.now() - t0).toFixed(0);
  return out;
}

// THE entry point (worker and main-thread fallback): decode (LRU) + compute, return only the small result; decode errors keep their .code.
export async function analyzeFile({ filePath, warpMarkers, beat0, totalBeats, opts }) {
  const t0 = performance.now();
  const decoded = await decodeFile(filePath);
  const tDec = performance.now();
  const pab = computePeaksAndBands(decoded, warpMarkers, beat0, totalBeats, opts);
  const tEnd = performance.now();
  const cachedDecode = (tDec - t0) < 20;   // < 20 ms = the PCM came from the LRU
  const t = {
    readMs: cachedDecode ? 0 : (decoded.readMs || 0),
    decodeMs: cachedDecode ? 0 : (decoded.decodeMs || 0),
    computeMs: +(tEnd - tDec).toFixed(1),
    totalMs: +(tEnd - t0).toFixed(1),
    cachedDecode,
    wasm: filterDiag(),   // compute path: "wasm" | "js-fallback(<err>)" | "js-nowasm"
    decode: decoded.decoder || null,   // decode path "<codec>/<engine>" (distinct from the compute stage)
    sr: decoded.sr,
    durSec: decoded.ch0 && decoded.sr ? +(decoded.ch0.length / decoded.sr).toFixed(1) : null,
  };
  return { pab, fp: decoded.fp, alignShift: decoded.alignShift || 0, sr: decoded.sr, t, decode: decoded.decoder || null, note: decoded.note || null };
}
