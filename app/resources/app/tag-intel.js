// tag-intel.js - extract DJ metadata (energy level, musical key) from the tags library tools write. Mixed In Key
// is the main writer, verified against real MIK-tagged files: display key in INITIALKEY ("F#m"), a machine blob in
// bare KEY (base64 of {"algorithm":94,"key":"8A","source":"mixedinkey"}), energy in ENERGYLEVEL ("6") + an ENERGY
// blob ({"energyLevel":6,...}) + the comment ("8A - Energy 7", or compact "8A - 6"), optional "Energy 7" in the
// grouping tag. Serato/rekordbox users carry similar strings. Everything here is pure (parsed music-metadata
// object or string in, value out); no I/O, no app state. Tested in test/tag-intel.test.js.

import { keyToCamelot } from "./musical-key.js";

// All comment texts of a music-metadata parse, junk frames dropped. music-metadata's common.comment is an array of
// { descriptor, text } objects (plain strings in older versions - both shapes handled); iTunes stashes machine data
// (iTunNORM/iTunSMPB) in comment frames with an iTun* descriptor, which would pollute key/energy scanning.
export function commentTexts(md) {
  const c = md && md.common && md.common.comment;
  if (!Array.isArray(c)) return [];
  const out = [];
  for (const e of c) {
    if (e == null) continue;
    if (typeof e === "string") { const t = e.trim(); if (t) out.push(t); continue; }
    if (/^itun/i.test(e.descriptor || "")) continue;
    const t = (e.text != null ? String(e.text) : "").trim();
    if (t) out.push(t);
  }
  return out;
}

// The grouping tag ("content group"). music-metadata maps TIT1 / GROUPING / (c)grp to common.grouping, but
// iTunes-convention writers use the GRP1 frame in mp3s, which not every mapping covers - scan native frames too.
export function groupingText(md) {
  let g = md && md.common && md.common.grouping;
  if (Array.isArray(g)) g = g[0];
  if (g != null && String(g).trim()) return String(g).trim();
  return nativeTexts(md, /^(GRP1|TIT1)$/i)[0] || "";
}

// Every native frame whose id matches, as trimmed text. Ids differ per container for the "same" field - vorbis
// "INITIALKEY", id3 "TKEY" or "TXXX:INITIALKEY", mp4 "----:com.apple.iTunes:initialkey" - so callers match with a
// trailing-anchored pattern like /(?:^|:)initialkey$/i.
function nativeTexts(md, re) {
  const out = [];
  for (const frames of Object.values((md && md.native) || {})) {
    for (const f of frames || []) {
      if (!f || f.value == null || !re.test(f.id || "")) continue;
      const v = typeof f.value === "string" ? f.value : f.value.text ?? f.value.data;
      if (v != null && String(v).trim()) out.push(String(v).trim());
    }
  }
  return out;
}

// Mixed In Key parks machine-readable results in bare KEY/ENERGY fields as base64 JSON (seen in the wild:
// {"algorithm":94,"key":"8A","source":"mixedinkey"}). Decode it - without this, the lenient note-name parser
// reads the base64 text itself as a key ("eyJ..." parses as E major). null when it isn't such a blob.
function b64json(s) {
  if (typeof s !== "string") return null;
  const t = s.trim();
  if (t.length < 16 || !/^[A-Za-z0-9+/]+=*$/.test(t)) return null;
  try { const o = JSON.parse(Buffer.from(t, "base64").toString("utf8")); return o && typeof o === "object" ? o : null; }
  catch { return null; }
}

// Energy level 1-10, from wherever the file carries one - in trust order: Mixed In Key's dedicated fields
// (ENERGYLEVEL bare number, ENERGY base64 blob), then "Energy 7" text in grouping/comment (any dash/colon
// separator), a grouping that IS a bare level, and finally MIK's compact comment template "8A - 6" (key + bare
// level; the prefix must parse as a key). Integers only; "Energy 7.5" is nobody's writer and is rejected.
const ENERGY_RE = /energy\s*[-–—:]?\s*(10|[1-9])(?!\d|\.\d)/i;
const LEVEL_RE = /^0?(10|[1-9])$/;   // bare level, zero-padding tolerated ("06")
export function energyFromTags(md) {
  for (const v of nativeTexts(md, /(?:^|:)energylevel$/i)) if (LEVEL_RE.test(v)) return +v;
  for (const v of nativeTexts(md, /(?:^|:)energy$/i)) {
    const o = b64json(v);
    if (o && Number.isInteger(o.energyLevel) && o.energyLevel >= 1 && o.energyLevel <= 10) return o.energyLevel;
  }
  const g = groupingText(md);
  for (const s of [g, ...commentTexts(md)]) {
    const m = s && s.match(ENERGY_RE);
    if (m) return +m[1];
  }
  if (LEVEL_RE.test(g)) return +g;
  for (const s of commentTexts(md)) {
    const m = s.match(/^(.+?)\s*[-–—]\s*(10|[1-9])\s*$/);
    if (m && keyFromText(m[1])) return +m[2];
  }
  return null;
}

// Key from free-ish text ("8A - Energy 7", "Energy 7 - Am", "F#m (2A)"): each delimiter-separated token, STRICTLY
// validated before keyToCamelot sees it. keyToCamelot alone is too lenient for prose - it reads any unknown mode
// suffix as major, so "Energy 7" would parse as E major. A token qualifies only when it is unambiguous on its own:
// Camelot/Open Key ("8A"/"8m"), or a note with an accidental ("F#") or an explicit mode ("Am", "A minor"); a bare
// letter ("A great mix") never does.
const KEY_TOKEN = /^(?:0?(?:1[0-2]|[1-9])\s*[abdm]|[a-g](?:\s*[#b♯♭]\s*(?:m|min|minor|maj|major|moll)?|\s*(?:m|min|minor|maj|major|moll)))$/i;
export function keyFromText(text) {
  if (!text) return null;
  for (const part of String(text).split(/[-–—|/(),;]/)) {
    const tok = part.trim();
    if (tok && KEY_TOKEN.test(tok)) { const cam = keyToCamelot(tok); if (cam) return cam; }
  }
  return null;
}

// First key found across a file's comment texts (the last-resort fallback when no key field yields one).
export function keyFromComments(md) {
  for (const t of commentTexts(md)) { const cam = keyFromText(t); if (cam) return cam; }
  return null;
}

// The file's key as Camelot, in trust order: the dedicated display fields (INITIALKEY/TKEY - what every DJ tool
// reads AND writes, so it reflects the newest analysis), whatever music-metadata mapped to common.key (vorbis
// KEY / mp4 atoms), bare KEY fields, then the comment. Each candidate may be a MIK blob (decoded), a plain key, or
// loose text ("8A - Am" combined notations); values longer than a plausible key only count when they decode as a
// blob, so base64 never reaches the lenient parser.
export function keyFromTags(md) {
  const cands = [
    ...nativeTexts(md, /(?:^|:)(initialkey|tkey)$/i),
    (md && md.common && md.common.key) || null,
    ...nativeTexts(md, /(?:^|:)key$/i),
  ];
  for (const raw of cands) {
    if (raw == null) continue;
    const mik = b64json(raw);
    const cam = keyToCamelot(mik && mik.key)
      || (String(raw).trim().length <= 16 ? (keyToCamelot(raw) || keyFromText(raw)) : null);
    if (cam) return cam;
  }
  return keyFromComments(md);
}
