# AGENTS.md

This repo holds the DJ Waveforms 1.47.34 app tree plus the DJWCues patch.

## Layout
- `app/resources/app/`: the app source. Edit files here.
- `patch/patched-files.txt`: the list of app files changed from the baseline. One path per line, relative to `app/resources/app/`.
- `patch/BASELINE`: the commit with the untouched app (`e56fb63`).
- `patch/Install-DJWPatch.ps1`: copies the listed files into an installed DJ Waveforms. It backs up originals first and supports `-DryRun` and `-Restore`.

## Rules for every change to the app
1. Edit only under `app/resources/app/`.
2. If you add, remove, or rename an app file that differs from the baseline, update `patch/patched-files.txt`. Regenerate it with:
   `git diff --name-only $(cat patch/BASELINE) HEAD -- app/resources/app | sed 's#^app/resources/app/##'`
   Run this after committing, then commit the manifest.
3. If you delete a file the baseline has, remove it from the manifest and from the target install. The script does not handle deletions yet, so tell the user.
4. Do not change `Install-DJWPatch.ps1` unless the install logic itself changes. Keep its version guard (`1.47.34`).
5. Never overwrite `patch/BASELINE`. It marks the untouched app. Move it only when DJ Waveforms itself is upgraded, and say so in the commit.
6. Commit app changes and manifest changes in separate commits.

## Checks before handing off
- `node --check` on every changed `.js` file under `app/resources/app/`.
- Run the installer with `-DryRun` against an install folder:
  `powershell -ExecutionPolicy Bypass -File patch/Install-DJWPatch.ps1 -InstallDir "<path>" -DryRun`
- Report what the dry run printed. Do not claim the patch works in Live or DJ Waveforms unless you ran them.

## Not verified here
- Live, Max, and DJ Waveforms are not installed in this environment. Anything that needs them stays marked as unverified.
