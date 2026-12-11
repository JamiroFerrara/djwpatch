<#
.SYNOPSIS
  Applies the DJWCues patch to an installed DJ Waveforms 1.47.34 (default install).

.DESCRIPTION
  Copies only the files listed in patched-files.txt from this repo's app/resources/app
  into the installed app's resources/app. Before overwriting, it backs up the originals
  and records which files were new, so -Restore can undo it exactly.

  Refuses to run if the installed version is not 1.47.34 or DJ Waveforms is running.

.PARAMETER InstallDir
  Folder containing "DJ Waveforms.exe". Default: searched in the usual install locations.

.PARAMETER DryRun
  Print what would be copied; change nothing.

.PARAMETER Restore
  Undo the most recent patch from its backup folder.

.PARAMETER Force
  Proceed even if DJ Waveforms is running.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Install-DJWPatch.ps1 -DryRun
#>
[CmdletBinding()]
param(
  [string]$InstallDir,
  [switch]$DryRun,
  [switch]$Restore,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ExpectedVersion = '1.47.34'
$Here = $PSScriptRoot
$SourceApp = Join-Path $Here '..\app\resources\app'
$Manifest = Join-Path $Here 'patched-files.txt'

function Find-Install {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\DJ Waveforms'),
    (Join-Path $env:ProgramFiles 'DJ Waveforms'),
    (Join-Path ${env:ProgramFiles(x86)} 'DJ Waveforms')
  )
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath (Join-Path $c 'DJ Waveforms.exe')) { return $c }
  }
  throw "DJ Waveforms not found in the default locations. Pass -InstallDir."
}

if (-not $InstallDir) { $InstallDir = Find-Install }
$InstallDir = (Resolve-Path -LiteralPath $InstallDir).Path
$TargetApp = Join-Path $InstallDir 'resources\app'
$BackupRoot = Join-Path $InstallDir 'djw-patch-backup'

if (-not (Test-Path -LiteralPath (Join-Path $InstallDir 'DJ Waveforms.exe'))) {
  throw "No 'DJ Waveforms.exe' in $InstallDir"
}

if (-not $Restore) {
  $pkg = Get-Content -LiteralPath (Join-Path $TargetApp 'package.json') -Raw | ConvertFrom-Json
  if ($pkg.version -ne $ExpectedVersion) {
    throw "Installed version is $($pkg.version); this patch targets $ExpectedVersion."
  }
}

if (-not $Force -and (Get-Process -Name 'DJ Waveforms' -ErrorAction SilentlyContinue)) {
  throw 'DJ Waveforms is running. Close it, or pass -Force.'
}

if ($Restore) {
  $last = Get-ChildItem -LiteralPath $BackupRoot -Directory -ErrorAction Stop | Sort-Object Name | Select-Object -Last 1
  $newList = Join-Path $last.FullName 'created.txt'
  $created = @()
  if (Test-Path -LiteralPath $newList) { $created = Get-Content -LiteralPath $newList }
  $files = Get-ChildItem -LiteralPath $last.FullName -Recurse -File | Where-Object { $_.Name -ne 'created.txt' }
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($last.FullName.Length + 1)
    $dest = Join-Path $TargetApp $rel
    Write-Host "restore $rel"
    if (-not $DryRun) { New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null; Copy-Item -LiteralPath $f.FullName -Destination $dest -Force }
  }
  foreach ($rel in $created) {
    $dest = Join-Path $TargetApp $rel
    Write-Host "remove $rel"
    if (-not $DryRun -and (Test-Path -LiteralPath $dest)) { Remove-Item -LiteralPath $dest -Force }
  }
  Write-Host "restored from $($last.Name)$(if ($DryRun) { ' (dry run)' })"
  return
}

$files = Get-Content -LiteralPath $Manifest | Where-Object { $_ -and -not $_.StartsWith('#') }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $BackupRoot $stamp
$created = New-Object System.Collections.Generic.List[string]

foreach ($rel in $files) {
  $src = Join-Path $SourceApp $rel
  $dest = Join-Path $TargetApp $rel
  if (-not (Test-Path -LiteralPath $src)) { throw "Manifest entry missing from repo: $rel" }
  if (Test-Path -LiteralPath $dest) {
    Write-Host "update $rel"
    if (-not $DryRun) {
      $bk = Join-Path $backup $rel
      New-Item -ItemType Directory -Force -Path (Split-Path $bk) | Out-Null
      Copy-Item -LiteralPath $dest -Destination $bk -Force
    }
  } else {
    Write-Host "add    $rel"
    $created.Add($rel)
  }
  if (-not $DryRun) {
    New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
    Copy-Item -LiteralPath $src -Destination $dest -Force
  }
}

if (-not $DryRun) {
  New-Item -ItemType Directory -Force -Path $backup | Out-Null
  $created | Set-Content -LiteralPath (Join-Path $backup 'created.txt')
}
Write-Host "patched $($files.Count) files$(if ($DryRun) { ' (dry run)' }); backup: $backup"
