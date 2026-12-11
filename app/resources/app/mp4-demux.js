// mp4-demux.js - pure MP4 / M4A / MOV box parser for the audio track. No decoding, no I/O, no Live.
//
// An ".m4a" is a CONTAINER (ISO base media / QuickTime), not a codec: it carries AAC-LC, HE-AAC or Apple Lossless
// (ALAC), and the same boxes wrap the audio of .mp4/.m4v/.mov video files. This module walks the box tree and returns
// everything the decoders and the alignment rule need:
//   - the sound track's codec (`aac` | `alac` | the raw stsd type when unsupported), sample rate, channels, bit depth,
//     the decoder cookie (AAC AudioSpecificConfig bytes from `esds`, or the 24-byte ALAC config from `alac`);
//   - every packet's byte range in file order (stsc x stsz x stco/co64);
//   - the TIMING the CoreAudio alignment rule in mp4-decode.js reads: the media timescale, the movie timescale, the
//     first non-empty `elst` edit, the iTunes `iTunSMPB` gapless tag, the `stts` total, and the `ftyp` brand.
// The AAC config is parsed just far enough to know the core sample rate and whether SBR (HE-AAC) is signalled.
//
// Everything is little more than the ISO 14496-12 / QuickTime box layout; the values that matter for alignment are
// documented where they are read. Measured facts live in docs/audio-formats.md.

// Box types that can legally open a file at offset 4. `ftyp` is the norm; QuickTime allows a bare `moov`/`mdat`/`wide`.
const HEAD_TYPES = new Set(["ftyp", "moov", "mdat", "free", "skip", "wide", "pnot", "junk"]);

export function isMp4(buf) {
  if (!buf || buf.length < 12) return false;
  return HEAD_TYPES.has(buf.toString("latin1", 4, 8));
}

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "udta", "ilst", "----", "wave"]);

// AudioSpecificConfig sampling-frequency table (ISO 14496-3 1.6.3.4)
const ASC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function readBox(b, off, end) {
  if (off + 8 > end) return null;
  let size = b.readUInt32BE(off), hdr = 8;
  const type = b.toString("latin1", off + 4, off + 8);
  if (size === 1) { if (off + 16 > end) return null; size = Number(b.readBigUInt64BE(off + 8)); hdr = 16; }
  else if (size === 0) size = end - off;
  if (size < hdr || off + size > end) return null;     // truncated / corrupt: stop walking this level
  return { type, body: off + hdr, end: off + size };
}

// Iterate the boxes of [off, end). `meta` is a FullBox (4 bytes of version/flags before its children) - callers pass
// `skip` for that.
function* boxes(b, off, end) {
  while (off + 8 <= end) {
    const bx = readBox(b, off, end);
    if (!bx) return;
    yield bx;
    off = bx.end;
  }
}

// ---- esds -> AudioSpecificConfig ----------------------------------------------------------------------------------
// MPEG-4 descriptors: tag byte, then a size in 1-4 bytes of 7 bits each with the high bit as "more follows".
function descSize(b, p) {
  let size = 0, n = 0, byte;
  do { byte = b[p + n]; n++; size = (size << 7) | (byte & 0x7f); } while ((byte & 0x80) && n < 4);
  return { size, len: n };
}

function parseEsds(b, body, end) {
  let p = body + 4;                                  // FullBox version/flags
  let objectType = 0, asc = null;
  while (p < end) {
    const tag = b[p]; const { size, len } = descSize(b, p + 1); const dbody = p + 1 + len, dend = Math.min(end, dbody + size);
    if (tag === 0x03) {                              // ES_Descriptor: ES_ID(2) flags(1) [+ optional fields], then nested descriptors
      const flags = b[dbody + 2]; let q = dbody + 3;
      if (flags & 0x80) q += 2;                      // streamDependenceFlag -> dependsOn_ES_ID
      if (flags & 0x40) q += 1 + b[q];               // URL_Flag -> URLlength + URLstring
      if (flags & 0x20) q += 2;                      // OCRstreamFlag
      p = q; continue;                               // descend
    }
    if (tag === 0x04) {                              // DecoderConfigDescriptor: objectTypeIndication(1) streamType(1) bufferSizeDB(3) maxBitrate(4) avgBitrate(4), then DecoderSpecificInfo
      objectType = b[dbody]; p = dbody + 13; continue;
    }
    if (tag === 0x05) { asc = b.subarray(dbody, dend); break; }   // DecoderSpecificInfo = the AudioSpecificConfig
    p = dend;
  }
  return { objectType, asc };
}

// Minimal AudioSpecificConfig reader: object type, core sample rate, channel config, and SBR signalling (explicit
// hierarchical = AOT 5/29 up front; explicit backward-compatible = the 0x2b7 sync extension after the GA config). Implicit
// SBR (nothing in the config, SBR only in the bitstream) is undetectable here - the decoder path notes that.
class Bits { constructor(b) { this.b = b; this.pos = 0; } left() { return this.b.length * 8 - this.pos; } read(n) { let v = 0; for (let i = 0; i < n; i++) { const byte = this.b[this.pos >> 3]; const bit = (byte >> (7 - (this.pos & 7))) & 1; v = (v * 2) + bit; this.pos++; } return v; } }
export function parseAudioSpecificConfig(asc) {
  if (!asc || asc.length < 2) return null;
  const s = new Bits(asc);
  const aot = () => { let t = s.read(5); if (t === 31) t = 32 + s.read(6); return t; };
  const rate = () => { const idx = s.read(4); return idx === 15 ? s.read(24) : (ASC_RATES[idx] || 0); };
  let objectType = aot(); const sampleRate = rate(); const channelConfig = s.read(4);
  let sbr = false, extSampleRate = 0;
  if (objectType === 5 || objectType === 29) { sbr = true; extSampleRate = rate(); objectType = aot(); }   // explicit hierarchical signalling
  // GASpecificConfig (LC/Main/SSR/LTP): frameLengthFlag(1) dependsOnCoreCoder(1)[+14] extensionFlag(1)
  if (objectType === 1 || objectType === 2 || objectType === 3 || objectType === 4) {
    s.read(1); if (s.read(1)) s.read(14); s.read(1);
    if (!sbr && s.left() >= 16 && s.read(11) === 0x2b7) {            // explicit backward-compatible signalling
      const ext = aot();
      if (ext === 5) { sbr = !!s.read(1); if (sbr) extSampleRate = rate(); }
    }
  }
  return { objectType, sampleRate, channelConfig, sbr, extSampleRate: sbr ? (extSampleRate || sampleRate * 2) : 0 };
}

// ---- the sample description (stsd) ---------------------------------------------------------------------------------
function parseStsd(b, body, end, track) {
  const count = b.readUInt32BE(body + 4); let p = body + 8;
  for (let i = 0; i < count && p + 8 <= end; i++) {
    const entry = readBox(b, p, end); if (!entry) break;
    if (!track.stsdType) {
      track.stsdType = entry.type;
      // AudioSampleEntry: reserved(6) data_reference_index(2), then the QuickTime sound description v0/v1/v2
      const q = entry.body + 8;
      const version = b.readUInt16BE(q);
      let childOff;
      if (version === 2) {                                                    // v2 (QuickTime, >16-bit / >2ch): float64 rate, uint32 channels, uint32 bits
        track.sampleRate = Math.round(b.readDoubleBE(q + 24));
        track.channels = b.readUInt32BE(q + 32);
        track.bitDepth = b.readUInt32BE(q + 40);
        childOff = q + 56;
      } else {
        track.channels = b.readUInt16BE(q + 8);
        track.bitDepth = b.readUInt16BE(q + 10);
        track.sampleRate = b.readUInt32BE(q + 16) >>> 16;                        // 16.16 fixed
        childOff = q + 20 + (version === 1 ? 16 : 0);                             // v0 body = version(2) revision(2) vendor(4) channels(2) bits(2) compression(2) packetSize(2) rate(4) = 20; v1 adds samplesPerPacket/bytesPerPacket/bytesPerFrame/bytesPerSample
      }
      // children: esds (mp4a), alac (the cookie), wave (QuickTime wrapper that holds esds/alac), and others we ignore
      const scan = (from, to) => {
        for (const c of boxes(b, from, to)) {
          if (c.type === "esds") { const e = parseEsds(b, c.body, c.end); track.esdsObjectType = e.objectType; track.asc = e.asc; }
          else if (c.type === "alac" && c.end - c.body >= 28) track.alacCookie = b.subarray(c.body + 4, c.body + 28);   // FullBox(4) + 24-byte ALACSpecificConfig
          else if (c.type === "wave") scan(c.body, c.end);
        }
      };
      scan(childOff, entry.end);
    }
    p = entry.end;
  }
}

// ---- the packet table ------------------------------------------------------------------------------------------------
function buildPackets(t) {
  const { stsc, stsz, chunkOffsets } = t;
  if (!stsc || !stsz || !chunkOffsets) return [];
  const packets = [];
  let sampleIdx = 0;
  for (let run = 0; run < stsc.length; run++) {
    const first = stsc[run].firstChunk, per = stsc[run].perChunk;
    const last = run + 1 < stsc.length ? stsc[run + 1].firstChunk - 1 : chunkOffsets.length;
    for (let c = first; c <= last && c <= chunkOffsets.length; c++) {
      let off = chunkOffsets[c - 1];
      for (let s = 0; s < per && sampleIdx < stsz.count; s++) {
        const len = stsz.fixed || stsz.sizes[sampleIdx];
        packets.push({ off, len });
        off += len; sampleIdx++;
      }
    }
  }
  return packets;
}

function parseTrack(b, trak, movieTimescale) {
  const t = { handler: null, timescale: 0, duration: 0, elst: null, stsdType: null, sttsTotal: 0, sttsLast: 0, stsc: null, stsz: null, chunkOffsets: null };
  const walk = (off, end) => {
    for (const bx of boxes(b, off, end)) {
      const { type, body } = bx;
      if (type === "mdhd") {
        const v = b[body];
        if (v === 1) { t.timescale = b.readUInt32BE(body + 20); t.duration = Number(b.readBigUInt64BE(body + 24)); }
        else { t.timescale = b.readUInt32BE(body + 12); t.duration = b.readUInt32BE(body + 16); }
      } else if (type === "hdlr") {
        // mdia/hdlr names the media ("soun"/"vide"); QuickTime files also put a DATA handler (subtype "url "/"alis") under
        // minf, which must not overwrite the media type.
        const sub = b.toString("latin1", body + 8, body + 12);
        if (!t.handler || sub === "soun" || sub === "vide") t.handler = sub;
      } else if (type === "elst") {
        // Edit list: the first NON-EMPTY edit says where the presentation starts in media time (= the encoder priming,
        // in media-timescale units) and how long it runs (in MOVIE timescale). An entry with media_time -1 is an empty
        // edit (a leading gap) and is skipped.
        const v = b[body], n = b.readUInt32BE(body + 4); let p = body + 8;
        for (let i = 0; i < n; i++) {
          const segDur = v === 1 ? Number(b.readBigUInt64BE(p)) : b.readUInt32BE(p);
          const mediaTime = v === 1 ? Number(b.readBigInt64BE(p + 8)) : b.readInt32BE(p + 4);
          p += v === 1 ? 20 : 12;
          if (mediaTime >= 0 && !t.elst) t.elst = { segmentDuration: segDur, mediaTime };
        }
      } else if (type === "stsd") {
        parseStsd(b, body, bx.end, t);
      } else if (type === "stts") {
        const n = b.readUInt32BE(body + 4); let tot = 0, last = 0;
        for (let i = 0; i < n; i++) { const c = b.readUInt32BE(body + 8 + i * 8), d = b.readUInt32BE(body + 12 + i * 8); tot += c * d; last = d; }
        t.sttsTotal = tot; t.sttsLast = last;
      } else if (type === "stsc") {
        const n = b.readUInt32BE(body + 4); t.stsc = [];
        for (let i = 0; i < n; i++) t.stsc.push({ firstChunk: b.readUInt32BE(body + 8 + i * 12), perChunk: b.readUInt32BE(body + 12 + i * 12) });
      } else if (type === "stsz") {
        const fixed = b.readUInt32BE(body + 4), count = b.readUInt32BE(body + 8);
        const sizes = fixed ? null : new Uint32Array(count);
        if (!fixed) for (let i = 0; i < count; i++) sizes[i] = b.readUInt32BE(body + 12 + i * 4);
        t.stsz = { fixed, count, sizes };
      } else if (type === "stco" || type === "co64") {
        const n = b.readUInt32BE(body + 4); t.chunkOffsets = new Array(n);
        for (let i = 0; i < n; i++) t.chunkOffsets[i] = type === "co64" ? Number(b.readBigUInt64BE(body + 8 + i * 8)) : b.readUInt32BE(body + 8 + i * 4);
      } else if (CONTAINERS.has(type)) {
        walk(body, bx.end);
      }
    }
  };
  walk(trak.body, trak.end);
  t.movieTimescale = movieTimescale;
  return t;
}

// The iTunes gapless tag: "iTunSMPB" = 12 hex fields; [1] priming samples, [2] padding samples, [3] valid samples (64-bit).
function parseSmpb(text) {
  const f = String(text).trim().split(/\s+/);
  if (f.length < 4) return null;
  const priming = parseInt(f[1], 16), padding = parseInt(f[2], 16), valid = parseInt(f[3], 16);
  if (!Number.isFinite(priming) || !Number.isFinite(valid)) return null;
  return { priming, padding: Number.isFinite(padding) ? padding : 0, valid };
}

function findSmpb(b, off, end) {
  let found = null;
  const walk = (o, e) => {
    for (const bx of boxes(b, o, e)) {
      if (found) return;
      if (bx.type === "meta") walk(bx.body + 4, bx.end);                   // FullBox
      else if (bx.type === "----") {
        let name = null, data = null;
        for (const c of boxes(b, bx.body, bx.end)) {
          if (c.type === "name") name = b.toString("latin1", c.body + 4, c.end);
          else if (c.type === "data") data = b.toString("latin1", c.body + 8, c.end);   // type(4) + locale(4)
        }
        if (name === "iTunSMPB" && data) found = parseSmpb(data);
      }
      else if (CONTAINERS.has(bx.type) || bx.type === "moov") walk(bx.body, bx.end);
    }
  };
  walk(off, end);
  return found;
}

// Parse the whole file. Throws on a non-MP4 buffer or a file with no usable sound track.
export function parseMp4(buf) {
  if (!isMp4(buf)) throw new Error("not an MP4 container");
  let brand = "", movieTimescale = 0, moov = null;
  for (const bx of boxes(buf, 0, buf.length)) {
    if (bx.type === "ftyp") brand = buf.toString("latin1", bx.body, bx.body + 4);
    else if (bx.type === "moov") { moov = bx; break; }
    else if (bx.type === "moof") throw new Error("fragmented MP4 is not supported");
  }
  if (!moov) throw new Error("MP4 has no moov box (fragmented or truncated file)");
  const tracks = [];
  for (const bx of boxes(buf, moov.body, moov.end)) {
    if (bx.type === "mvhd") { const v = buf[bx.body]; movieTimescale = v === 1 ? buf.readUInt32BE(bx.body + 20) : buf.readUInt32BE(bx.body + 12); }
    else if (bx.type === "trak") tracks.push(parseTrack(buf, bx, movieTimescale));
  }
  for (const t of tracks) t.movieTimescale = movieTimescale;
  const sound = tracks.filter((t) => t.handler === "soun");
  if (!sound.length) throw new Error("MP4 has no sound track");
  // Prefer a track we can decode; otherwise report the first sound track's codec so the error names it.
  const track = sound.find((t) => t.stsdType === "alac" || (t.stsdType === "mp4a" && t.asc)) || sound[0];
  let codec = track.stsdType;
  if (track.stsdType === "alac" && track.alacCookie) codec = "alac";
  else if (track.stsdType === "mp4a" && track.asc) {
    // objectTypeIndication 0x40 = MPEG-4 audio (AAC of any profile), 0x66-0x68 = MPEG-2 AAC; 0x69/0x6B = MPEG-1/2 layer III in MP4 (not AAC)
    const ot = track.esdsObjectType;
    codec = (ot === 0x40 || (ot >= 0x66 && ot <= 0x68) || ot === 0) ? "aac" : `mp4a/0x${ot.toString(16)}`;
  }
  const asc = codec === "aac" ? parseAudioSpecificConfig(track.asc) : null;
  const packets = buildPackets(track);
  return {
    brand, movieTimescale,
    smpb: findSmpb(buf, moov.body, moov.end),
    track: {
      codec, stsdType: track.stsdType, sampleRate: track.sampleRate, channels: track.channels, bitDepth: track.bitDepth,
      timescale: track.timescale, duration: track.duration, elst: track.elst, sttsTotal: track.sttsTotal, sttsLast: track.sttsLast,
      alacCookie: track.alacCookie || null, asc: track.asc || null, ascInfo: asc, packets,
    },
  };
}
