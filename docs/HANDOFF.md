# Handoff: DJWCues (Push Hacker 2 / Live / DJ Waveforms)

Repo copy also at `unpacked/docs/HANDOFF.md` and `unpacked/device/`.

## Goal
Max for Live device `DJWCues` (16 parameters, CC0–CC15) mapped in Push Hacker 2 controls DJ Waveforms cues directly. DJW app-side latch, no MIDI loopback. The patch is a Windows- and macOS-installable update to DJ Waveforms 1.47.34.

## Status
- Repo `djwpatch` pushed (`master`, 11 files): README, `.gitignore`, `AGENTS.md`, `patch/` (manifest, bash installer, PowerShell installer, BASELINE), four patched app files (`server.js`, `server-midi.js`, `djw-device.js`, `midi-maps/djw-device.json`).
- `device/` (added this session): `DJWCues.maxpat`, `DJWCues.amxd` (built, never loaded in Live), `build_djwcues_amxd.py`, `test-latch.mjs`.
- Installers verified on fake installs built from `git archive ddfa15b app/resources/app`: dry run, patch, refuse on second run, restore, both platforms (Windows via `powershell.exe`).
- Verified: `node --check` on the three JS files; latch unit test passes against a fake Live client.
- NOT verified: Live, Max, DJ Waveforms, virtual MIDI, CC arrival, DJW mapping pickup, 1.5 s track rescan (`tracks` listener unconfirmed in ableton-js), macOS `Contents/Resources/app` path, signed `.app` behaviour, whether patched `server-midi.js` runs in real DJW.

## Files outside the repo (not committed)
- `AbletonJS/`: vendored Live remote script (proprietary Ableton code; private use only). Changes: `AbletonJS/DJWCues.py` deleted, its import/construct/release removed from `AbletonJS.py`, `jump_to_cue` removed from `Namespaces/Song.py`. Export that diff privately if needed; do not put in the public repo.
- `DJ Waveforms Setup 1.47.34-isotonik.exe` (installer) and `tmp/app/` (extracted app). Keep locally; they are the originals.
- `tmp/test-latch.mjs` imports `midi-actions.js` and `djw-device.js` from `tmp/app/resources/app/` by absolute WSL path. The copy in `device/` keeps that path. Fix or point it at a local copy of the DJW app's `resources/app` before running at home.
- `full-history` branch (local to `unpacked/`): old history with the binaries, commit `ddfa15b` is the pristine app baseline the installers check against. Never push it.
- `git-filter` rewrite: finished. Old objects were pruned in `unpacked/.git`.

## Decisions
- Option B: direct app-side latch (DJW does the latching), not a MIDI loop.
- One virtual port `DJWDevice`; each device sends with `evt.deck`; mapping id `deckN.` is rewritten to the device's deck at dispatch.
- Python latch removed to avoid double-firing with DJW's registry.
- New parameters go at the end (Push 2 mappings depend on index).
- LED writes are guarded by an `expect` echo check so they are not re-dispatched as presses.
- Backups in `~/djw-patch-backup/` (home folder), not inside the app bundle.
- Installers refuse on: wrong version, any file not matching its original SHA-256, DJW running.
- Public repo contains patched DJW source files. Decide whether that is acceptable before more is pushed.

## Known risks
1. The `.amxd` may not load or may map differently in Live; `.maxpat` was hand-written, `.amxd` built with m4l-builder, output matched on the parameter list only.
2. Patching a signed macOS `.app` may break its signature; DJW may refuse to launch.
3. Rescan every 1.5 s depends on the unconfirmed `tracks` listener.
4. Hardcoded absolute paths in `device/test-latch.mjs`.

## Suggested skills
- `diagnosing-bugs`: first real run fails (no CCs, no cue jump, DJW crash). Use the feedback loop there.
- `tdd`: any fix to `djw-device.js` should start with a failing case in `test-latch.mjs`.
- `code-review`: before pushing app changes to the public repo.
- `writing-for-agents`: when editing `AGENTS.md`.
- `worktree`: if running the Windows install test in a separate checkout.
- `domain-modeling`: if the Live/DJW terms (deck, cue, latch) need a glossary.

## Next steps at home
1. Keep `DJ Waveforms 1.47.34` installed on Windows. Quit it.
2. `unpacked/patch/Install-DJWPatch.ps1 -DryRun`, then without `-DryRun`.
3. Install `device/DJWCues.amxd` in Live as a MIDI effect. Confirm 16 `CC n` parameters.
4. Start DJ Waveforms; check the `DJWDevice` port appears; send CC0 from the device; check the cue fires.
5. Map Push 2 controls to the device parameters; check LED feedback.
6. Report results against the "NOT verified" list above.
