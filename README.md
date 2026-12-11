# djwpatch

Patch for DJ Waveforms 1.47.34 that adds a `DJWCues` virtual MIDI device, so a Max for Live device in Ableton Live can drive DJ Waveforms cues.

## What is here

- `app/resources/app/`: the four files this patch changes or adds.
- `patch/patched-files.txt`: manifest with the original SHA-256 of each changed file.
- `patch/install-djw-patch.sh`: installer for macOS and Linux.
- `patch/Install-DJWPatch.ps1`: installer for Windows.
- `AGENTS.md`: rules for changing this repo.

The DJ Waveforms app itself is not in this repo. You need your own copy of DJ Waveforms 1.47.34.

## Install

macOS / Linux:

    patch/install-djw-patch.sh --dry-run
    patch/install-djw-patch.sh
    patch/install-djw-patch.sh --restore

Windows (PowerShell):

    .\patch\Install-DJWPatch.ps1 -DryRun
    .\patch\Install-DJWPatch.ps1
    .\patch\Install-DJWPatch.ps1 -Restore

Quit DJ Waveforms before installing. The installer refuses if the version is not 1.47.34, if any file differs from the original, or if the app is running. Backups go to `~/djw-patch-backup/`.

## Status

Not tested in Live, Max, DJ Waveforms, or a virtual MIDI setup. The macOS install path is assumed, not checked on a real install.
