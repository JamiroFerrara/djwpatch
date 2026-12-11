// serato-cues.js - read-only import of Serato hot cues from an audio file tags. Extracted from server.js.
// Returns [{ index, ms, color, name }] from the file Serato Markers2 tag; never writes the file. computeSeratoSlots (warp-grid mapping) stays in server.js.

import fs from "node:fs";
import { parseFile as parseAudioTags } from "music-metadata";

// ---------- Serato cue IMPORT (read-only) ----------
// Serato embeds hot cues in the audio file as a "Serato Markers2" tag (ID3 GEOB on MP3/AIFF/WAV, a SERATO_MARKERS_V2
// Vorbis comment on FLAC/Ogg, a freeform atom on MP4). The payload is base64 -> a versioned (0x01 0x01) list of tagged
// entries; we read the CUE entries (1-byte index, 4-byte big-endian position in MILLISECONDS, 3-byte RGB colour, then a
// NUL-terminated utf8 name — Serato's own labels and Mixed In Key's exported cues both carry one). We only READ — never
// write the file. Cached per path+mtime (a Serato/MIK re-tag refreshes on next load); converted to beats per build with the warp map.
const seratoCache = new Map();   // filePath -> { mtime, cues: [{ index, ms, color, name }] }
function rgb2hex(r, g, b) { return (r | g | b) === 0 ? null : "#" + [r, g, b].map((v) => (v & 255).toString(16).padStart(2, "0")).join(""); }  // black/unset -> null (UI falls back to a visible colour)
function findSeratoBlob(md) {
  if (!md || !md.native) return null;
  for (const frames of Object.values(md.native)) {
    for (const f of frames) {
      const id = (f.id || "").toString();
      if (/GEOB/i.test(id) && f.value && /Serato Markers2/i.test(f.value.description || "")) return f.value.data;  // ID3 (Uint8Array)
      if (/^SERATO_MARKERS_?V?2$/i.test(id)) return f.value;                                                       // Vorbis/FLAC (string)
      if (/com\.serato\.dj:markersv2/i.test(id)) return f.value;                                                   // MP4 (Uint8Array)
    }
  }
  return null;
}
// Decode the base64 text Serato wraps its data in (newlines/padding stripped). Empty Buffer on failure.
function seratoB64(buf) { try { return Buffer.from(buf.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, ""), "base64"); } catch { return Buffer.alloc(0); } }
// Position a buffer at the OUTER Serato payload (`0x01 0x01` + base64(inner)): directly (ID3 GEOB) or just past the
// `application/octet-stream\0\0Serato Markers2\0` envelope that FLAC/MP4 carry. null if neither marker is present.
function seratoOuter(b) {
  const mk = b.indexOf("Serato Markers2");
  if (mk >= 0) { let off = mk + "Serato Markers2".length; if (b[off] === 0) off++; return b.subarray(off); }
  if (b[0] === 1 && b[1] === 1) return b;
  return null;
}
// Parse CUE entries from the DECODED inner payload. Entries: `<name>\0 <len:uint32be> <body>`.
// CUE body: field(1) index(1) position-ms(4 BE) field(1) RGB(3) field(2) name\0.
function seratoEntries(p) {
  let off = (p[0] === 1 && p[1] === 1) ? 2 : 0;                     // skip the inner 0x01 0x01 version
  const out = [];
  while (off < p.length) {
    const nameEnd = p.indexOf(0, off);
    if (nameEnd < 0 || nameEnd === off) break;                      // empty name => terminator
    const name = p.toString("latin1", off, nameEnd); off = nameEnd + 1;
    if (off + 4 > p.length) break;
    const len = p.readUInt32BE(off); off += 4;
    if (off + len > p.length) break;
    if (name === "CUE" && len >= 12) {
      const body = p.subarray(off, off + len);
      const nul = body.indexOf(0, 12);                              // bytes 12.. = the cue's own NUL-terminated utf8 label ("" on unnamed cues)
      const label = body.toString("utf8", 12, nul < 0 ? body.length : nul).trim();
      out.push({ index: body.readUInt8(1), ms: body.readUInt32BE(2), color: rgb2hex(body[7], body[8], body[9]), name: label || null });
    }
    off += len;
  }
  return out;
}
// "Serato Markers2" is DOUBLE-encoded: the stored value is `0x01 0x01` + base64(inner), and the inner is `0x01 0x01` + the
// COLOR/CUE entries. music-metadata returns the value as a base64 STRING (Vorbis/FLAC) or a raw Uint8Array (ID3 GEOB, MP4) —
// never a Node Buffer, so the old String(blob) path corrupted MP3/AIFF/WAV. Normalize -> Buffer, reach the outer payload
// (directly, or after one base64 decode for the enveloped forms), base64-decode the inner, then parse the entries.
// Verified against real Serato-cued FLAC (4 cues) + MP3 (2 cues) files.
export function parseSeratoMarkers2(blob) {   // exported for unit tests (pure: bytes -> cue list)
  let b;
  if (typeof blob === "string") b = Buffer.from(blob, "latin1");
  else if (Buffer.isBuffer(blob)) b = blob;
  else if (blob) b = Buffer.from(blob);                             // Uint8Array -> Buffer (copies bytes; NEVER String())
  else return [];
  const outer = seratoOuter(b) || seratoOuter(seratoB64(b));        // direct (ID3) or after the base64 envelope (FLAC/MP4)
  if (!outer || !(outer[0] === 1 && outer[1] === 1)) return [];
  return seratoEntries(seratoB64(outer.subarray(2)));
}
export async function readSeratoMarkers(filePath) {
  if (!filePath) return [];
  let mtime = 0; try { mtime = (await fs.promises.stat(filePath)).mtimeMs; } catch {}
  const hit = seratoCache.get(filePath);
  if (hit && hit.mtime === mtime) return hit.cues;
  let cues = [];
  try { const md = await parseAudioTags(filePath, { duration: false, skipCovers: true }); const blob = findSeratoBlob(md); if (blob) cues = parseSeratoMarkers2(blob); }
  catch { /* unreadable / no Serato tag -> no import */ }
  seratoCache.set(filePath, { mtime, cues });
  return cues;
}
