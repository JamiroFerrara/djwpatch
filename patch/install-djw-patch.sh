#!/usr/bin/env bash
# Applies the DJWCues patch to an installed DJ Waveforms 1.47.34.
# Usage:
#   install-djw-patch.sh [--app PATH] [--dry-run] [--restore]
# PATH is the .app bundle (macOS) or the install folder containing the app's resources/app.
set -euo pipefail

EXPECTED_VERSION="1.47.34"
HERE="$(cd "$(dirname "$0")" && pwd)"
SOURCE="$HERE/../app/resources/app"
MANIFEST="$HERE/patched-files.txt"
DRY=0; RESTORE=0; APP=""

while [ $# -gt 0 ]; do
  case "$1" in
    --app) APP="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --restore) RESTORE=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

find_app() {
  for c in "/Applications/DJ Waveforms.app/Contents/Resources/app" \
           "$HOME/Applications/DJ Waveforms.app/Contents/Resources/app"; do
    [ -f "$c/package.json" ] && { echo "$c"; return; }
  done
  echo "DJ Waveforms not found; pass --app PATH" >&2; exit 1
}

[ -n "$APP" ] || APP="$(find_app)"
case "$APP" in
  *.app) APP="$APP/Contents/Resources/app" ;;
esac
[ -f "$APP/package.json" ] || { echo "no package.json in $APP" >&2; exit 1; }
BACKUP_ROOT="$HOME/djw-patch-backup"

if [ "$RESTORE" -eq 0 ]; then
  grep -q "\"version\": \"$EXPECTED_VERSION\"" "$APP/package.json" \
    || { echo "installed version is not $EXPECTED_VERSION" >&2; exit 1; }
  if pgrep -x "DJ Waveforms" >/dev/null 2>&1; then
    echo "DJ Waveforms is running; quit it first" >&2; exit 1
  fi

  # Check every file against the original hash before changing anything.
  while read -r want rel; do
    case "$want" in ""|\#*) continue ;; esac
    dest="$APP/$rel"
    if [ "$want" = "NEW" ]; then
      [ -e "$dest" ] && { echo "unexpected existing file: $rel" >&2; exit 1; }
    else
      [ -f "$dest" ] || { echo "missing file: $rel" >&2; exit 1; }
      [ "$(sha "$dest")" = "$want" ] || { echo "file differs from original: $rel" >&2; exit 1; }
    fi
  done < "$MANIFEST"

  STAMP="$(date +%Y%m%d-%H%M%S)"
  BACKUP="$BACKUP_ROOT/$STAMP"
  mkdir -p "$BACKUP_ROOT"; : > "$BACKUP.created"
  count=0
  while read -r want rel; do
    case "$want" in ""|\#*) continue ;; esac
    src="$SOURCE/$rel"; dest="$APP/$rel"
    [ -f "$src" ] || { echo "repo missing: $rel" >&2; exit 1; }
    if [ "$want" = "NEW" ]; then
      echo "add    $rel"
      [ "$DRY" -eq 1 ] || { mkdir -p "$(dirname "$dest")"; cp "$src" "$dest"; echo "$rel" >> "$BACKUP.created"; }
    else
      echo "update $rel"
      if [ "$DRY" -eq 0 ]; then
        mkdir -p "$BACKUP/$(dirname "$rel")"; cp "$dest" "$BACKUP/$rel"
        cp "$src" "$dest"
      fi
    fi
    count=$((count+1))
  done < "$MANIFEST"
  [ "$DRY" -eq 1 ] && echo "dry run: $count files, nothing changed" || echo "patched $count files; backup: $BACKUP"
  exit 0
fi

# Restore: put back originals from the latest backup and remove added files.
LAST="$(ls -1 "$BACKUP_ROOT" 2>/dev/null | grep -v '\.created$' | sort | tail -1)"
[ -n "$LAST" ] || { echo "no backup in $BACKUP_ROOT" >&2; exit 1; }
BACKUP="$BACKUP_ROOT/$LAST"
( cd "$BACKUP" && find . -type f ) | sed 's#^\./##' | while read -r rel; do
  echo "restore $rel"
  if [ "$DRY" -eq 0 ]; then mkdir -p "$(dirname "$APP/$rel")"; cp "$BACKUP/$rel" "$APP/$rel"; fi
done
if [ -f "$BACKUP.created" ]; then
  while read -r rel; do
    echo "remove $rel"
    [ "$DRY" -eq 1 ] || rm -f "$APP/$rel"
  done < "$BACKUP.created"
fi
echo "restored from $LAST"
