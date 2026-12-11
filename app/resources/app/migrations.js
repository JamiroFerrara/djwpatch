// migrations.js - EVERY one-way store migration, in one module, so it is deleted as ONE UNIT and never rots in place.
//
// SUNSET: delete this module (and its two call sites: store.js `lift`, server.js the localStorage import) after
// 2026-12-31. By then every build that wrote the pre-envelope files (1.4x, the beta) is three months out of the update
// window. After the deletion a store file without `schemaVersion` is refused READ-ONLY by store.js with the message
// "written by an older version - open it once with a build before 2027 first"; a user's data is never wiped.
//
// What each lift is FOR (docs/library.md 7):
//   - liftLegacy: a pre-envelope file. A flat fingerprint map (cues, grids, loud, proignore) becomes
//     { entries }; a doc store carried `schemaVer` (mixer, midi) or nothing (prefs, cuemode) and is version 0.
//   - migrateLibrary3to4: the Place root becomes a per-machine binding plus hints (server-library.js keeps the 1 -> 3
//     chain, whose shapes it still owns).

// A raw file with no `schemaVersion`. Returns { version: 0, data } where data is the store body in the ENVELOPE shape
// store.js expects for that kind (a map store's body is { entries }).
export function liftLegacy(raw, kind) {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return { version: 0, data: kind === "map" ? { entries: {} } : {} };
  if (kind === "map") return { version: 0, data: { entries: { ...raw } } };
  const data = { ...raw };
  delete data.schemaVer;                                                 // mixer.json / midi.json's own pre-envelope tag
  delete data.updatedAt;
  return { version: typeof raw.schemaVersion === "number" ? raw.schemaVersion : 0, data };
}

// library.json schema 3 -> 4 (2026-09-08): the Place's absolute `root` becomes THIS machine's binding (place-roots.json,
// local) plus the shared hints (`roots` per platform, the cloud `hint`); the track and crate keys move onto Place keys
// by the standing rekey rule at boot (track-key.js rekeyMap / rekeyList), not here.
// The stored root was written by whichever computer ran schema 3, so it is filed under the platform its SHAPE names (a
// drive letter or a UNC share is Windows), and bound here only when this computer is that platform and has the folder:
// binding a Mac path on Windows left the Place unmounted with no way to find it, and gave the Mac no root at all.
export function migrateLibrary3to4(body, { platform, bind, hintFor, mounted = () => true }) {
  for (const pl of body.places || []) {
    if (!pl || typeof pl !== "object" || !pl.root) continue;
    const shape = /^[a-z]:[\\/]|^\\\\/i.test(pl.root) ? "win32" : platform === "win32" ? "darwin" : platform;
    if (shape === platform && !pl.removed && mounted(pl.root)) bind(pl.id, pl.root);
    pl.roots = { [shape]: pl.root };
    pl.hint = shape === platform ? hintFor(pl.root) : null;
    delete pl.root;
  }
  return body;
}
