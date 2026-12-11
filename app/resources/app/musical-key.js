// musical-key.js - normalise a key tag string to Camelot + its wheel colour (pure; no app state, no I/O). Extracted from server.js.

// Camelot number for each pitch class (C=0..B=11). Major = B suffix, minor = A suffix. e.g. C major = 8B, A minor = 8A.
const MAJOR_CAMELOT = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const MINOR_CAMELOT = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];
const NOTE_PC = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

// Normalise whatever notation the tag uses -> Camelot ("8A","5B"). Handles Camelot ("8A"), Open Key ("1m"/"1d"),
// and note names ("Am","A minor","F#m","Gbmaj","C#", bare lowercase "a" = minor). Returns null if unparseable.
export function keyToCamelot(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  let m = s.match(/^0?(1[0-2]|[1-9])\s*([ABab])$/);             // already Camelot (also Mixed In Key's format)
  if (m) return m[1] + m[2].toUpperCase();
  m = s.match(/^0?(1[0-2]|[1-9])\s*([dmDM])$/);                 // Open Key: Nd = major, Nm = minor
  if (m) { const cam = ((+m[1] + 6) % 12) + 1; return cam + (m[2].toLowerCase() === "m" ? "A" : "B"); }
  m = s.match(/^([A-Ga-g])\s*([#b♯♭]?)\s*(.*)$/);               // note name + accidental + mode words
  if (!m) return null;
  let pc = NOTE_PC[m[1].toLowerCase()];
  if (pc == null) return null;
  if (m[2] === "#" || m[2] === "♯") pc = (pc + 1) % 12;
  else if (m[2] === "b" || m[2] === "♭") pc = (pc + 11) % 12;
  const r = (m[3] || "").replace(/[\s._-]/g, "").toLowerCase();
  let minor;
  if (r.startsWith("min") || r === "m" || r.startsWith("moll")) minor = true;   // "m","min","minor","moll"
  else if (r.startsWith("maj")) minor = false;                                   // "maj","major"
  else if (r === "") minor = (m[1] === m[1].toLowerCase());                      // bare letter: lowercase = minor
  else minor = false;                                                            // unknown suffix -> assume major
  const num = minor ? MINOR_CAMELOT[pc] : MAJOR_CAMELOT[pc];
  return num + (minor ? "A" : "B");
}

// The Camelot wheel colour has ONE copy, shared with the deck key chip: ui/key-shift.js.
export { camelotColor } from "./key-shift.js";
