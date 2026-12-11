# AGENTS.md

This repo is the DJWCues patch for DJ Waveforms 1.47.34. It holds only the patch files, not the app or the installer.

## Layout
- `app/resources/app/`: the four patched app files (`server-midi.js`, `server.js`, `djw-device.js`, `midi-maps/djw-device.json`). Edit them here.
- `patch/patched-files.txt`: the manifest. One line per file: `<original sha256 | NEW>  <path relative to resources/app>`.
- `patch/BASELINE`: the commit `ddfa15b` in the local `full-history` branch, which holds the untouched app. Nothing in the pushed repo depends on it.
- `patch/install-djw-patch.sh`: macOS and Linux installer.
- `patch/Install-DJWPatch.ps1`: Windows installer. Same logic as the shell script.

## Installers
Both installers do the same thing:
1. Check the installed `package.json` says `1.47.34`. Refuse otherwise.
2. Check that DJ Waveforms is not running. Refuse otherwise.
3. Check every manifest file against its original hash. A `NEW` file must not exist. Refuse on any mismatch, before changing anything.
4. Back up the originals to `~/djw-patch-backup/<timestamp>/`, then copy the patched files in.
5. `--restore` / `-Restore` puts the originals back and removes added files.

Default app locations:
- macOS: `/Applications/DJ Waveforms.app/Contents/Resources/app` (or pass `--app`).
- Windows: `%LOCALAPPDATA%\Programs\DJ Waveforms`, `Program Files`, or `Program Files (x86)`, each containing `DJ Waveforms.exe` (or pass `-InstallDir`).

## Rules for every change
1. Edit only under `app/resources/app/`.
2. If an app file changes from the original, update its hash line in the manifest. For a new file, add a `NEW` line. For a removed file, say so to the user (the installers do not handle deletions yet).
3. Get original hashes from the baseline: `git show ddfa15b:app/resources/app/<path> | sha256sum`. Do not take hashes from a patched file.
4. Keep both installers in sync. A change to one must be made in the other, with the same checks.
5. Commit app changes, manifest changes, and installer changes in separate commits.
6. Never push the `full-history` branch. It holds the DJW binaries.

## Checks before handing off
- `node --check` on every changed `.js` file.
- macOS/Linux: `patch/install-djw-patch.sh --app <copy of app> --dry-run`, then a real run and `--restore` on a copy of the baseline (`git archive ddfa15b app/resources/app`).
- Windows: the same with `-InstallDir` and `-DryRun`/`-Restore`, run through `powershell.exe -ExecutionPolicy Bypass -File`.
- Report what each run printed.

## Not verified
- Live, Max, and DJ Waveforms are not installed here. Nothing has been run in them.
- The macOS app layout (`Contents/Resources/app`) is assumed from standard Electron bundles. It has not been checked against a real macOS install.
- Modifying files inside a signed macOS `.app` may break its code signature, and macOS may refuse to launch it. Not tested.
