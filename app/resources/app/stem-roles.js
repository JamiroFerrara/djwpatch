// stem-roles.js - STEM ROLES (docs/stems.md 1e): the ONE recogniser of what a stem is (Vocals, Drums, ...) and where a
// song's stems go on a stem deck's tracks. Pure. stem-deck.js (the deck's labels) and stem-songs.js (the Library's
// songs) both read it, so a stem never has two names.

export const ROLES = [
  [/^(vocals?|vox|voice|acapella|acappella)$/i, "Vocals"],
  [/^(drums?|percussion)$/i, "Drums"],
  [/^bass$/i, "Bass"],
  [/^(others?|melody)$/i, "Other"],
  [/^(instrumental|inst|instr)$/i, "Instrumental"],
  [/^piano$/i, "Piano"], [/^guitars?$/i, "Guitar"], [/^keys$/i, "Keys"], [/^synths?$/i, "Synth"],
];
export const ROLE_ORDER = ["Vocals", "Drums", "Bass", "Other", "Instrumental", "Piano", "Guitar", "Keys", "Synth"];   // Live's Separate Stems order first
const NO_VOCALS = /(^|[^a-z])no[ _-]?vocals?([^a-z]|$)/i;
const wordRole = (w) => { const r = ROLES.find(([re]) => re.test(w)); return r ? r[1] : null; };
export const isRole = (r) => ROLE_ORDER.includes(r);

// The role a name carries: the LAST stem word in it (MVSEP names carry the model's stem first: "_drums_model_mt_6_vocals_").
export function roleWord(s) {
  const t = String(s || "");
  if (NO_VOCALS.test(t)) return "Instrumental";
  let hit = null;
  for (const w of t.split(/[^A-Za-z]+/)) hit = wordRole(w) || hit;
  return hit;
}
// A TRACK's role: the FIRST stem word of its name ("Vocals Maoh - Caiman Ritual" is Live's Separate Stems naming; "1-Vox").
export function trackRole(name) {
  const t = String(name || "");
  if (NO_VOCALS.test(t)) return "Instrumental";
  for (const w of t.split(/[^A-Za-z]+/)) { const r = wordRole(w); if (r) return r; }
  return null;
}
// A file on disk is a STEM only where a separation tool puts the word: "(Vocals)" (Live, UVR), "_vocals" / "-vocals" /
// " vocals" at the end (MVSEP, after its "[mvsep.com]" tag), or the whole name (Demucs' <song>/vocals.wav).
export function fileRole(base) {
  const b = String(base || "").replace(/\[[^\]]*\]/g, " ").replace(/[\s_.-]+$/, "").trim();
  if (NO_VOCALS.test(b) && /no[ _-]?vocals?\)?$/i.test(b)) return "Instrumental";
  const m = /(?:^|[\s_.-])\(?([A-Za-z]+)\)?$/.exec(b);
  return m ? wordRole(m[1]) : null;
}
const baseOf = (file) => String(file || "").split(/[\\/]/).pop().replace(/\.[^.]+$/, "");
// THE stem label, everywhere: a separation tool's word at the end of the file name, else a stem word in the clip's name,
// the track's name or anywhere in the file name, else the clip's own name, else the track's.
export function stemRole(clipName, trackName, file) {
  const b = baseOf(file);
  return fileRole(b) || roleWord(clipName) || trackRole(trackName) || roleWord(b) ||
    String(clipName || "").trim() || String(trackName || "").trim() || "Stem";
}

// WHERE A SONG'S STEMS GO on a stem deck (a track's role: the DJ's pick, else its name, else none):
// 1. a stem goes to the track of its role; 2. a track of role Other takes a stem whose role no track has (Piano, Instrumental);
// 3. the tracks with no role take the rest in the song's order (no track has a role = by position, as Live's own drag);
// 4. anything left goes to a free track of another role and says so. More stems than tracks = refused.
// -> { perm: [song stem index per track, -1 = no stem], empty: [track k], misplaced: [{ k, role, trackRole }] } or { refused }
export function routeStems(trackRoles, songRoles) {
  const tr = (trackRoles || []).map((r) => (isRole(r) ? r : null)), sr = songRoles || [];
  const N = tr.length, M = sr.length;
  if (M > N) return { refused: `${M} stems, ${N} tracks` };
  const perm = new Array(N).fill(-1), used = new Set();
  const take = (k, j) => { perm[k] = j; used.add(j); };
  tr.forEach((r, k) => { if (!r) return; const j = sr.findIndex((x, q) => !used.has(q) && x === r); if (j >= 0) take(k, j); });
  const had = new Set(tr.filter(Boolean));
  tr.forEach((r, k) => { if (r !== "Other" || perm[k] >= 0) return; const j = sr.findIndex((x, q) => !used.has(q) && !had.has(x)); if (j >= 0) take(k, j); });
  tr.forEach((r, k) => { if (r || perm[k] >= 0) return; const j = sr.findIndex((x, q) => !used.has(q)); if (j >= 0) take(k, j); });
  const misplaced = [];
  tr.forEach((r, k) => { if (perm[k] >= 0) return; const j = sr.findIndex((x, q) => !used.has(q)); if (j >= 0) { take(k, j); misplaced.push({ k, role: sr[j], trackRole: r }); } });
  return { perm, empty: perm.map((j, k) => (j < 0 ? k : -1)).filter((k) => k >= 0), misplaced };
}

// THE DJ'S ROLE PICKS belong to the TRACK: [{ t: track name, k: position when picked, r: role }], matched by name (the
// position breaks a tie between two tracks of one name), else by position when that track was renamed. A plain array of
// roles (by position) is read too.
export function rolePick(picks, k, name, names = []) {
  if (!Array.isArray(picks)) return null;
  if (picks.some((p) => typeof p === "string" || p === null)) return isRole(picks[k]) ? picks[k] : null;
  const same = picks.filter((p) => p && p.t === name);
  const hit = same.length > 1 ? same.find((p) => p.k === k) || same[0] : same[0] || picks.find((p) => p && p.k === k && !names.includes(p.t));
  return hit && isRole(hit.r) ? hit.r : null;
}
export function setRolePick(picks, k, name, role, names = []) {
  const cur = Array.isArray(picks) && !picks.some((p) => typeof p === "string" || p === null) ? picks : (Array.isArray(picks) ? picks.map((r, q) => (isRole(r) ? { t: names[q], k: q, r } : null)).filter(Boolean) : []);
  const dup = names.filter((n) => n === name).length > 1;            // two tracks of one name keep a pick each, told apart by position
  const out = cur.filter((p) => p && !(p.t === name && (!dup || p.k === k)) && !(p.k === k && !names.includes(p.t)));
  if (isRole(role)) out.push({ t: name, k, r: role });
  return out;
}
