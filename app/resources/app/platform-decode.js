// platform-decode.js - decode with THE OS CODEC LIVE USES (it has no AAC/ALAC decoder of its own), so our PCM is Live's PCM. docs/audio-formats.md
// Both paths write a temporary 16-bit WAV (Live's cache depth) the caller parses and deletes; runs in the analysis worker. JS decoders are the fallback.
//   macOS   /usr/bin/afconvert -f WAVE -d LEI16 in out
//   Windows PowerShell 5.1 + Windows.Media.Transcoding.MediaTranscoder at the CONTAINER's rate and channels (DJWF_SR / DJWF_CH). Measured needs:
//           Add-Type System.Runtime.WindowsRuntime first; the target via AudioEncodingProperties.CreatePcm(rate, channels, 16) ASSIGNED to
//           profile.Audio (mutating CreateWav's properties is refused); 16-bit only. HE-AAC must target the SBR rate (44100), not MF's 22050.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const TMP_PREFIX = "djwf-decode-";
const DEFAULT_TIMEOUT_MS = 180000;

export function platformDecoderName() {
  if (process.platform === "darwin") return "coreaudio";
  if (process.platform === "win32") return "mediafoundation";
  return null;
}

const AFCONVERT = "/usr/bin/afconvert";
function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  return path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");   // Windows PowerShell 5.1 (WinRT projection); pwsh 7 has none
}

// Everything via the environment (DJWF_IN / OUT / SR / CH) and -EncodedCommand, so no path meets PowerShell quoting or the shell.
const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$in = $env:DJWF_IN; $out = $env:DJWF_OUT
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
[void][Windows.Media.Transcoding.MediaTranscoder, Windows.Media, ContentType=WindowsRuntime]
[void][Windows.Media.MediaProperties.MediaEncodingProfile, Windows.Media, ContentType=WindowsRuntime]
[void][Windows.Media.MediaProperties.AudioEncodingProperties, Windows.Media, ContentType=WindowsRuntime]
$methods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$tick = [string][char]96
$asOp = ($methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + $tick + '1') })[0]
$asActP = ($methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncActionWithProgress' + $tick + '1') })[0]
function Await($op, $t) { $task = $asOp.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
function AwaitAction($op, $t) { $task = $asActP.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null }
$src = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($in)) ([Windows.Storage.StorageFile])
New-Item -ItemType File -Path $out -Force | Out-Null
$dst = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($out)) ([Windows.Storage.StorageFile])
$sr = 0; $ch = 0; $bits = 16
if ($env:DJWF_SR) { $sr = [int]$env:DJWF_SR }
if ($env:DJWF_CH) { $ch = [int]$env:DJWF_CH }
if ($env:DJWF_BITS) { $bits = [int]$env:DJWF_BITS }
if ($sr -le 0 -or $ch -le 0) {
  $srcProfile = Await ([Windows.Media.MediaProperties.MediaEncodingProfile]::CreateFromFileAsync($src)) ([Windows.Media.MediaProperties.MediaEncodingProfile])
  if ($sr -le 0) { $sr = [int]$srcProfile.Audio.SampleRate }
  if ($ch -le 0) { $ch = [int]$srcProfile.Audio.ChannelCount }
}
$profile = [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateWav([Windows.Media.MediaProperties.AudioEncodingQuality]::High)
$profile.Audio = [Windows.Media.MediaProperties.AudioEncodingProperties]::CreatePcm($sr, $ch, $bits)
$tc = New-Object Windows.Media.Transcoding.MediaTranscoder
$prep = Await ($tc.PrepareFileTranscodeAsync($src, $dst, $profile)) ([Windows.Media.Transcoding.PrepareTranscodeResult])
if (-not $prep.CanTranscode) { throw "MediaTranscoder cannot transcode to PCM $sr Hz x$ch $bits-bit: $($prep.FailureReason)" }
AwaitAction ($prep.TranscodeAsync()) ([double])
`;

let sweptOnce = false;
// A crash between spawn and unlink would strand a temp WAV; sweep stale ones (ours, older than an hour) once per process.
function sweepStale() {
  if (sweptOnce) return; sweptOnce = true;
  try {
    const dir = os.tmpdir(), cutoff = Date.now() - 3600 * 1000;
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(TMP_PREFIX)) continue;
      const p = path.join(dir, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch {}
    }
  } catch {}
}

function run(cmd, args, { env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env: { ...process.env, ...(env || {}) }, timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) { const msg = String(stderr || stdout || err.message).trim().split("\n").slice(-3).join(" | "); reject(new Error(`${path.basename(cmd)} failed: ${msg}`)); }
      else resolve();
    });
  });
}

// Decode with the platform codec -> WAV bytes, or null (no codec path / binary missing); throws when the codec fails (caller falls back).
// `sampleRate` / `channels` = the container's (MF needs them). `bitsPerSample` (MF): 16, or 24 for ALAC so the caller narrows round-half-up (matches CoreAudio).
export async function decodeViaPlatform(filePath, { timeoutMs = DEFAULT_TIMEOUT_MS, sampleRate = 0, channels = 0, bitsPerSample = 16 } = {}) {
  const which = platformDecoderName();
  if (!which) return null;
  sweepStale();
  const tmp = path.join(os.tmpdir(), `${TMP_PREFIX}${process.pid}-${crypto.randomBytes(6).toString("hex")}.wav`);
  try {
    if (which === "coreaudio") {
      if (!fs.existsSync(AFCONVERT)) return null;
      await run(AFCONVERT, ["-f", "WAVE", "-d", "LEI16", filePath, tmp], { timeoutMs });
    } else {
      const ps = powershellPath();
      if (!fs.existsSync(ps)) return null;
      const encoded = Buffer.from(PS_SCRIPT, "utf16le").toString("base64");
      const env = { DJWF_IN: filePath, DJWF_OUT: tmp, DJWF_SR: sampleRate > 0 ? String(sampleRate | 0) : "", DJWF_CH: channels > 0 ? String(channels | 0) : "", DJWF_BITS: String(bitsPerSample === 24 ? 24 : 16) };
      await run(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { env, timeoutMs });
    }
    const wav = await fs.promises.readFile(tmp);
    if (wav.length < 44) throw new Error(`${which} produced an empty file`);
    return wav;
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}
