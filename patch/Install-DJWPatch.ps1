# Applies the DJWCues patch to an installed DJ Waveforms 1.47.34 (Windows).
# Same logic as install-djw-patch.sh: checks every file against its original hash first.
[CmdletBinding()]
param(
  [string]$InstallDir,
  [switch]$DryRun,
  [switch]$Restore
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
  throw 'DJ Waveforms not found in the default locations. Pass -InstallDir.'
}

if (-not $InstallDir) { $InstallDir = Find-Install }
$InstallDir = (Resolve-Path -LiteralPath $InstallDir).Path
$TargetApp = Join-Path $InstallDir 'resources\app'
$BackupRoot = Join-Path $env:USERPROFILE 'djw-patch-backup'

if (-not (Test-Path -LiteralPath (Join-Path $TargetApp 'package.json'))) {
  throw "No resources\app\package.json under $InstallDir"
}

$entries = Get-Content -LiteralPath $Manifest |
  Where-Object { $_ -and -not $_.StartsWith('#') } |
  ForEach-Object { $p = $_ -split '\s+', 2; [pscustomobject]@{ Hash = $p[0]; Rel = $p[1] } }

if (-not $Restore) {
  $pkg = Get-Content -LiteralPath (Join-Path $TargetApp 'package.json') -Raw | ConvertFrom-Json
  if ($pkg.version -ne $ExpectedVersion) { throw "Installed version is $($pkg.version), need $ExpectedVersion." }
  if (Get-Process -Name 'DJ Waveforms' -ErrorAction SilentlyContinue) { throw 'DJ Waveforms is running. Quit it first.' }

  foreach ($e in $entries) {
    $dest = Join-Path $TargetApp $e.Rel
    if ($e.Hash -eq 'NEW') {
      if (Test-Path -LiteralPath $dest) { throw "Unexpected existing file: $($e.Rel)" }
    } else {
      if (-not (Test-Path -LiteralPath $dest)) { throw "Missing file: $($e.Rel)" }
      $h = (Get-FileHash -Algorithm SHA256 -LiteralPath $dest).Hash.ToLower()
      if ($h -ne $e.Hash) { throw "File differs from original: $($e.Rel)" }
    }
  }

  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backup = Join-Path $BackupRoot $stamp
  $created = New-Object System.Collections.Generic.List[string]
  foreach ($e in $entries) {
    $src = Join-Path $SourceApp $e.Rel
    $dest = Join-Path $TargetApp $e.Rel
    if (-not (Test-Path -LiteralPath $src)) { throw "Repo missing: $($e.Rel)" }
    if ($e.Hash -eq 'NEW') {
      Write-Host "add    $($e.Rel)"; $created.Add($e.Rel)
    } else {
      Write-Host "update $($e.Rel)"
      if (-not $DryRun) {
        $bk = Join-Path $backup $e.Rel
        New-Item -ItemType Directory -Force -Path (Split-Path $bk) | Out-Null
        Copy-Item -LiteralPath $dest -Destination $bk -Force
      }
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
  Write-Host "$(if ($DryRun) { 'dry run: ' })$($entries.Count) files; backup: $backup"
  return
}

$last = Get-ChildItem -LiteralPath $BackupRoot -Directory -ErrorAction Stop | Sort-Object Name | Select-Object -Last 1
$files = Get-ChildItem -LiteralPath $last.FullName -Recurse -File | Where-Object { $_.Name -ne 'created.txt' }
foreach ($f in $files) {
  $rel = $f.FullName.Substring($last.FullName.Length + 1)
  Write-Host "restore $rel"
  if (-not $DryRun) { Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $TargetApp $rel) -Force }
}
$createdList = Join-Path $last.FullName 'created.txt'
if (Test-Path -LiteralPath $createdList) {
  foreach ($rel in (Get-Content -LiteralPath $createdList)) {
    Write-Host "remove $rel"
    if (-not $DryRun) { Remove-Item -LiteralPath (Join-Path $TargetApp $rel) -Force -ErrorAction SilentlyContinue }
  }
}
Write-Host "restored from $($last.Name)"
