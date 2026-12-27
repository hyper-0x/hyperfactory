#!/bin/bash
# Checks an installer image made by mac.sh: scripts/package/check-mac.sh <dmg> [commit it must be built from]
set -euo pipefail
[ $# -ge 1 ] && [ $# -le 2 ] && [ -f "$1" ] || { echo "usage: check-mac.sh <dmg> [commit]" >&2; exit 2; }
DMG=$1
export LC_ALL=C # search bytes, not characters: far faster through Node
ROOT=$(cd "$(dirname "$0")/../.." && pwd -P)
HERE=$ROOT/scripts/package

# A path with spaces on purpose.
T=$(mktemp -d "${TMPDIR:-/tmp}/check mac.XXXXXX")
T=$(cd "$T" && pwd -P)
MOUNT=$T/mounted
cleanup() {
  # Only what runs out of our own folder, which only we started.
  pkill -KILL -f "$T" 2>/dev/null || true
  if [ -d "$MOUNT/Applications" ] || [ -L "$MOUNT/Applications" ]; then hdiutil detach -quiet "$MOUNT" || hdiutil detach -quiet -force "$MOUNT"; fi
  rm -rf "$T"
}
trap cleanup EXIT
fail() { echo "check-mac: $*" >&2; exit 1; }
ok() { echo "check-mac: ok: $*"; }

mkdir -p "$MOUNT" "$T/put here" "$T/home" "$T/tmp" "$T/work"
hdiutil verify -quiet "$DMG"
hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$MOUNT" "$DMG"
[ "$(readlink "$MOUNT/Applications")" = /Applications ] || fail "no link to Applications"
FOUND=("$MOUNT"/*.app)
[ ${#FOUND[@]} = 1 ] && [ -d "${FOUND[0]}" ] || fail "not exactly one app in the image"
APP="$T/put here/$(basename "${FOUND[0]}")"
ditto "${FOUND[0]}" "$APP"
C=$APP/Contents
RES=$C/Resources
ok "image mounts read-only; app copied to a path with spaces"

codesign --verify --strict --deep "$APP" || fail "signature"
# Read whole before looking: grep -q would end codesign with a broken pipe.
[[ $(codesign -dv "$RES/node/bin/node" 2>&1) == *TeamIdentifier=HX7739G8FX* ]] || fail "Node lost its maker's signature"
ok "signature of the app (ad hoc) and of Node (Node.js Foundation)"

PROGRAMS=0
MIN=0
while IFS= read -r -d '' f; do
  file -b "$f" | grep -q 'Mach-O' || continue
  PROGRAMS=$((PROGRAMS + 1))
  [ "$(lipo -archs "$f")" = arm64 ] || fail "not arm64 only: $f"
  others=$( { otool -L "$f" | tail -n +2 | awk '{print $1}'; otool -l "$f" | awk '$1 == "path" {print $2}'; } | grep -vE '^(/usr/lib/|/System/Library/)' || true)
  [ -z "$others" ] || fail "$f uses libraries that are not part of macOS: $others"
  MIN=$(printf '%s\n%s\n' "$MIN" "$(otool -l "$f" | awk '$1 == "minos" {print $2}')" | sort -V | tail -1)
done < <(find "$APP" -type f -print0)
[ "$PROGRAMS" -ge 2 ] || fail "program or Node missing"
ok "$PROGRAMS programs, arm64, only macOS's own libraries, need macOS $MIN"

plutil -lint -s "$C/Info.plist" || fail "Info.plist"
plist() { plutil -extract "$1" raw -o - "$C/Info.plist"; }
brand() { sed -n "s/^pub const $1: &str = \"\(.*\)\";$/\1/p" "$ROOT/desktop/ui/src/brand.rs"; }
[ "$(plist CFBundleName)" = "$(brand NAME)" ] || fail "name in Info.plist"
[ "$(plist CFBundleIdentifier)" = "$(brand BUNDLE_ID)" ] || fail "bundle id in Info.plist"
[ "$(plist CFBundleShortVersionString)" = "$(sed -n '/^\[workspace.package\]/,/^$/s/^version = "\(.*\)"$/\1/p' "$ROOT/desktop/Cargo.toml")" ] || fail "version in Info.plist"
[ "$(plist LSMinimumSystemVersion)" = "$MIN" ] || fail "smallest macOS in Info.plist is not $MIN"
[ "$(plist NSHighResolutionCapable)" = true ] || fail "NSHighResolutionCapable"
[ -x "$C/MacOS/$(plist CFBundleExecutable)" ] || fail "program named in Info.plist"
iconutil -c iconset "$RES/$(plist CFBundleIconFile).icns" -o "$T/work/icon.iconset"
[ -f "$T/work/icon.iconset/icon_512x512@2x.png" ] || fail "icon has no 1024 pixel size"
! grep -qE 'UsageDescription|SUFeedURL' "$C/Info.plist" || fail "Info.plist asks for more than it needs"
ok "Info.plist and icon"
BUILT=$(plist HFSourceCommit) || fail "Info.plist does not say which commit the app was built from"
[[ $BUILT == "${2:-}"* ]] || fail "built from $BUILT, not from $2"
ok "built from commit $BUILT"

NOTICES=$RES/licenses/THIRD-PARTY-NOTICES.txt
for heading in 'Code and files taken from other projects' 'Node.js (' 'npm and the packages' 'Rust standard library' 'Rust crates built' 'SIL OPEN FONT LICENSE' 'Lucide'; do
  grep -qiF "$heading" "$NOTICES" || fail "notices lack: $heading"
done
[ -f "$RES/node/LICENSE" ] || fail "Node's LICENSE"
[ -f "$RES/service/package.json" ] && [ -f "$RES/service/src/main.ts" ] || fail "service"
[ -z "$(find "$RES/service" -name node_modules)" ] || fail "node_modules in the service"
ok "notices, licences and service files"

# Ours: no path into anyone's home at all. Node and npm hold their makers' own build paths, so only ours there.
OURS=("$C/MacOS" "$C/Info.plist" "$RES/service" "$RES/licenses")
! grep -rlaF '/Users/' "${OURS[@]}" || fail "a path below /Users/ in the files above"
! grep -rlaw -- "$(id -un)" "${OURS[@]}" || fail "the login name in the files above"
! grep -rlaF -e "$HOME/" -e "/Users/$(id -un)/" "$APP" || fail "this computer's home folder in the files above"
! grep -rlaE -e 'sk-(ant|proj|or)-[A-Za-z0-9_-]{24,}' -e 'gh[pousr]_[A-Za-z0-9]{36}' -e 'github_pat_[A-Za-z0-9_]{60}' -e 'AKIA[0-9A-Z]{16}' \
  -e '-----BEGIN [A-Z ]*PRIVATE KEY-----$' "${OURS[@]}" || fail "something like a key or token in the files above"
ok "no private paths, keys or tokens"

manifest() {
  (cd "$APP" && find . -type f -exec shasum -a 256 {} + | sort -k 2 && find . ! -type f -exec stat -f '%N %HT %Y' {} + | sort)
}
manifest > "$T/work/before"
# As from the Finder: nothing of this shell, the system's PATH, and a home and data folder of their own.
clean() {
  env -i HOME="$T/home" TMPDIR="$T/tmp" USER="$(id -un)" LOGNAME="$(id -un)" SHELL=/bin/zsh PATH=/usr/bin:/bin:/usr/sbin:/sbin "$@"
}
[ "$(clean PATH="$RES/node/bin:/usr/bin:/bin" "$RES/node/bin/npm" --version)" ] || fail "bundled npm"
[ "$(clean PATH="$RES/node/bin:/usr/bin:/bin" "$RES/node/bin/npx" --version)" ] || fail "bundled npx"
ok "bundled npm and npx run"
clean "$RES/node/bin/node" "$HERE/demo-run.mjs" "$RES" "$T/work"
ok "the bundled service did a demo run with the bundled Node"
# What the window runs when a person chooses a project folder.
look=$(cd "$RES/service" && clean FACTORY_APP_DATA="$T/app data" "$RES/node/bin/node" src/project.ts look "$T/work/a small project")
[[ $look == *'"ok":true'* ]] || fail "looking at a project folder: $look"
ok "the bundled service looks at a project folder"

for _ in 1 2 3 4 5 6 7 8 9 10; do pgrep -f "$T" >/dev/null || break; sleep 0.5; done
! pgrep -lf "$T" || fail "processes above are still running"
ok "nothing left running"
manifest > "$T/work/after"
diff "$T/work/before" "$T/work/after" || fail "the app changed while it ran"
codesign --verify --strict --deep "$APP" || fail "signature after the run"
ok "app unchanged and signature still valid after the run"
echo "check-mac: PASSED $(basename "$DMG")"
