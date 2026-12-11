// mp4-decode.js - in-process (pure JS) MP4-family decode + THE ALIGNMENT RULE for the container (docs/audio-formats.md).
//   1. `mp4Trim`: which decoded frames are the music, per CoreAudio (Live decodes M4A through it), measured sample-exact:
//        edit list (`elst`)       priming = media_time, length = segment_duration
//        `iTunSMPB` tag           priming + valid from the tag
//        neither, AAC             priming = 2112, the rest kept
//        neither, ALAC            priming = 0, length = the stts total
//        QuickTime brand (`qt  `) nothing trimmed, edit list ignored
//      Priming is in the MEDIA TIMESCALE (HE-AAC at 22050: 2112 there = 4224 at 44100). Wrong = 48 ms off Live's grid.
//   2. `decodeMp4Js`: the vendored aac.js / alac.js (third_party/aurora) + that trim. ALAC is bit-exact; aac.js is rough and has no SBR
//      (HE-AAC at the core rate), so the platform codec goes first and this is the fallback.
// > 16-bit ALAC is narrowed ROUND HALF UP, no dither (CoreAudio's rule: 0 mismatches), so the hot-cue fingerprint matches the platform path to the LSB.
import { createRequire } from "node:module";
import { parseMp4 } from "./mp4-demux.js";

const require = createRequire(import.meta.url);
const AV = require("./third_party/aurora/index.js");
require("./third_party/aurora/aac/decoder.js");     // registers 'mp4a'
require("./third_party/aurora/alac/decoder.js");    // registers 'alac'

export const AAC_DEFAULT_PRIMING = 2112;            // what CoreAudio assumes for an AAC track that carries no elst and no iTunSMPB (measured)

// The trim, in OUTPUT samples. `decodedFrames` = frames the decoder produced at `outRate`.
export function mp4Trim({ brand, smpb, track, movieTimescale }, decodedFrames, outRate) {
  const ts = track.timescale > 0 ? track.timescale : outRate;
  const ratio = outRate / ts;
  const toOut = (v) => Math.round(v * ratio);
  const total = decodedFrames / ratio;                                     // decoded length in timescale units
  let primingTs, validTs, source;
  if (brand === "qt  ") { primingTs = 0; validTs = total; source = "qt-untrimmed"; }
  else if (track.elst) {
    primingTs = Math.max(0, track.elst.mediaTime);
    const seg = track.elst.segmentDuration;
    validTs = seg > 0 && movieTimescale > 0 ? Math.round(seg * ts / movieTimescale) : total - primingTs;
    source = "elst";
  } else if (smpb && smpb.valid > 0) { primingTs = Math.max(0, smpb.priming); validTs = smpb.valid; source = "iTunSMPB"; }
  else if (track.codec === "aac") { primingTs = AAC_DEFAULT_PRIMING; validTs = total - AAC_DEFAULT_PRIMING; source = "aac-default"; }
  else { primingTs = 0; validTs = track.sttsTotal > 0 ? track.sttsTotal : total; source = "stts"; }
  const head = Math.max(0, Math.min(decodedFrames, toOut(primingTs)));
  const count = Math.max(0, Math.min(decodedFrames - head, toOut(validTs)));
  return { head, count, source, primingTs, validTs };
}

// CoreAudio's integer narrowing: round half UP, no dither (measured sample-exact against Live's cache - header comment).
export function narrowTo16(v, bitDepth) {
  const q = Math.floor(v / (1 << (bitDepth - 16)) + 0.5);
  return Math.max(-32768, Math.min(32767, q));
}

// One aurora decoder over the packets, each fed ALONE (a bad frame comes out silent and realigns). LOOKAHEAD PAD: both decoders peek up to 32 bits
// past a frame, so each packet gets a few zero bytes and whatever isn't consumed is drained.
const LOOKAHEAD_PAD = new Uint8Array(16);
function runDecoder(DecoderClass, cookie, buf, packets, framesPerPacket, channels) {
  const dec = new DecoderClass(new AV.EventEmitter(), {});
  dec.setCookie(new AV.Buffer(new Uint8Array(cookie.buffer, cookie.byteOffset, cookie.length)));
  const nCh = Math.max(1, channels | 0);
  const cap = packets.length * framesPerPacket;
  const chans = [new Float32Array(cap), nCh > 1 ? new Float32Array(cap) : null];
  let frames = 0, bad = 0, firstErr = null;
  for (const p of packets) {
    if (p.len <= 0 || p.off + p.len > buf.length) { bad++; frames += framesPerPacket; continue; }
    dec.stream.list.append(new AV.Buffer(new Uint8Array(buf.buffer, buf.byteOffset + p.off, p.len)));
    dec.stream.list.append(new AV.Buffer(LOOKAHEAD_PAD));
    let out = null;
    try { out = dec.readChunk(); } catch (e) { bad++; if (!firstErr) firstErr = e; }
    try { dec.bitstream.align(); const rem = dec.stream.remainingBytes(); if (rem > 0) dec.stream.advance(rem); } catch {}
    if (!out || !out.length) { frames += framesPerPacket; continue; }
    const outCh = dec.config && dec.config.numChannels ? dec.config.numChannels : (dec.config && dec.config.chanConfig) || nCh;
    const n = Math.min(Math.floor(out.length / outCh), cap - frames);
    if (out instanceof Float32Array) {                                   // aac.js: floats already /32768
      for (let i = 0, j = 0; i < n; i++, j += outCh) { chans[0][frames + i] = out[j]; if (chans[1]) chans[1][frames + i] = outCh > 1 ? out[j + 1] : out[j]; }
    } else if (out instanceof Int16Array) {                              // alac.js 16-bit: exact integers
      for (let i = 0, j = 0; i < n; i++, j += outCh) { chans[0][frames + i] = out[j] / 32768; if (chans[1]) chans[1][frames + i] = (outCh > 1 ? out[j + 1] : out[j]) / 32768; }
    } else {                                                             // alac.js 20/24/32-bit: Int32 at native depth -> CoreAudio's 16-bit narrowing
      const bd = dec.config.bitDepth;
      for (let i = 0, j = 0; i < n; i++, j += outCh) { chans[0][frames + i] = narrowTo16(out[j], bd) / 32768; if (chans[1]) chans[1][frames + i] = narrowTo16(outCh > 1 ? out[j + 1] : out[j], bd) / 32768; }
    }
    frames += n;
  }
  return { chans, frames, bad, firstErr, outChannels: (dec.config && (dec.config.numChannels || dec.config.chanConfig)) || nCh };
}

// Decode an MP4-family buffer: { sampleRate, numberOfChannels, getChannelData, codec, trim, note, bad }.
export function decodeMp4Js(buf, info = null) {
  const parsed = info || parseMp4(buf);
  const t = parsed.track;
  if (!t.packets.length) throw new Error("MP4 sound track has no packets");
  let res, outRate, codec = t.codec, note = null;
  if (codec === "alac") {
    const Dec = AV.Decoder.find("alac");
    const frameLength = t.alacCookie.readUInt32BE(0), bitDepth = t.alacCookie[5], ch = t.alacCookie[9], rate = t.alacCookie.readUInt32BE(20);
    outRate = rate || t.sampleRate;
    res = runDecoder(Dec, t.alacCookie, buf, t.packets, frameLength || 4096, ch || t.channels);
    if (bitDepth > 16) note = `${bitDepth}-bit ALAC narrowed to 16-bit (CoreAudio rounding) for fingerprint parity`;
  } else if (codec === "aac") {
    const Dec = AV.Decoder.find("mp4a");
    const a = t.ascInfo;
    if (!a) throw new Error("AAC track has no AudioSpecificConfig");
    if (a.objectType !== 2) throw new Error(`AAC object type ${a.objectType} is not supported by the JS decoder (only AAC-LC)`);
    outRate = a.sampleRate || t.sampleRate;                                // the CORE rate: aac.js has no SBR, so HE-AAC comes out here at the core rate
    res = runDecoder(Dec, t.asc, buf, t.packets, 1024, a.channelConfig || t.channels);
    if (a.sbr) note = `HE-AAC decoded at its ${outRate} Hz core rate (the JS decoder has no SBR; the top octave is absent)`;
  } else {
    throw new Error(`unsupported MP4 audio codec: ${t.stsdType || "?"}`);
  }
  if (res.frames === 0 || (res.bad && res.bad === t.packets.length)) throw new Error(`MP4 ${codec} decode failed: ${res.firstErr ? res.firstErr.message : "no frames"}`);
  const trim = mp4Trim(parsed, res.frames, outRate);
  const ch0 = res.chans[0].slice(trim.head, trim.head + trim.count);
  const ch1 = res.chans[1] ? res.chans[1].slice(trim.head, trim.head + trim.count) : null;
  const nCh = res.outChannels > 1 && ch1 ? 2 : 1;
  return {
    sampleRate: outRate, numberOfChannels: nCh, getChannelData: (c) => (c === 0 ? ch0 : ch1),
    codec, trim, note, bad: res.bad, badError: res.firstErr ? res.firstErr.message : null,
  };
}
