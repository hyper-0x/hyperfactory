#!/bin/bash
# Makes Hyperfactory.app for Apple chips in a .dmg, from what is committed (HEAD), and checks it.
#   scripts/package/mac.sh [output folder; default ../run/mac-app beside the repository]
# FACTORY_BUILD_LOCK: the lock that keeps heavy builds on this Mac from running together.
set -euo pipefail
umask 022

NODE_VERSION=26.15.1
NODE_SHA256=61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515
NODE_TEAM=HX7739G8FX # Node.js Foundation

ROOT=$(cd "$(dirname "$0")/../.." && pwd -P)
OUT=${1:-$ROOT/../run/mac-app}
TARGET=$ROOT/desktop/target
# Always the same folder: it ends up (remapped) in the program, and cargo keys its cache on it.
WORK=$TARGET/mac-package
SRC=$WORK/src
export FACTORY_BUILD_LOCK=${FACTORY_BUILD_LOCK:-$TARGET/.heavy-build.lock}

[ "$(uname -sm)" = "Darwin arm64" ] || { echo "mac.sh: needs a Mac with an Apple chip" >&2; exit 1; }
rm -rf "$WORK"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$SRC" "$WORK/download" "$WORK/node" "$WORK/image"
[ "$(df -k "$WORK" | awk 'NR==2 {print $4}')" -ge $((15 * 1024 * 1024)) ] || { echo "mac.sh: less than 15 GB free" >&2; exit 1; }

# The committed state only, so uncommitted changes would silently be left out. -m: cargo sees the files as new.
changed=$(git -C "$ROOT" status --porcelain --untracked-files=no)
[ -z "$changed" ] || { printf 'mac.sh: commit or undo these first, only HEAD is built:\n%s\n' "$changed" >&2; exit 1; }
new=$(git -C "$ROOT" status --porcelain)
[ -z "$new" ] || printf 'mac.sh: warning, not in git and so not in the app:\n%s\n' "$new" >&2
COMMIT=$(git -C "$ROOT" rev-parse HEAD)
git -C "$ROOT" archive "$COMMIT" | tar -x -m -C "$SRC"

NODE_NAME=node-v$NODE_VERSION-darwin-arm64
curl -fsS --proto '=https' -o "$WORK/download/$NODE_NAME.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/$NODE_NAME.tar.gz"
echo "$NODE_SHA256  $WORK/download/$NODE_NAME.tar.gz" | shasum -a 256 -c - >/dev/null
tar -xzf "$WORK/download/$NODE_NAME.tar.gz" -C "$WORK/node"
NODE=$WORK/node/$NODE_NAME
codesign --verify --strict -R="anchor apple generic and certificate leaf[subject.OU] = \"$NODE_TEAM\"" "$NODE/bin/node"

# Rust and C put source paths into programs: give them neutral names. Later rules win.
CARGO_DIR=${CARGO_HOME:-$HOME/.cargo}
FLAGS="--remap-path-prefix=$CARGO_DIR=/cargo"$'\x1f'"--remap-path-prefix=$TARGET=/target"$'\x1f'"--remap-path-prefix=$SRC=/src"
CMAP="-ffile-prefix-map=$CARGO_DIR=/cargo -ffile-prefix-map=$TARGET=/target -ffile-prefix-map=$SRC=/src"
env CARGO_ENCODED_RUSTFLAGS="$FLAGS" CFLAGS="$CMAP" CXXFLAGS="$CMAP" CARGO_PROFILE_RELEASE_STRIP=symbols \
  CARGO_TARGET_DIR="$TARGET" "$ROOT/scripts/ci/locked.pl" 45 \
  cargo build --release --locked --offline -j4 --manifest-path "$SRC/desktop/Cargo.toml" --bin hyperfactory

brand() { sed -n "s/^pub const $1: &str = \"\(.*\)\";$/\1/p" "$SRC/desktop/ui/src/brand.rs"; }
NAME=$(brand NAME)
BUNDLE_ID=$(brand BUNDLE_ID)
VERSION=$(sed -n '/^\[workspace.package\]/,/^$/s/^version = "\(.*\)"$/\1/p' "$SRC/desktop/Cargo.toml")
[ -n "$NAME" ] && [ -n "$BUNDLE_ID" ] && [ -n "$VERSION" ] || { echo "mac.sh: name, id or version not found" >&2; exit 1; }

APP=$WORK/image/$NAME.app
RES=$APP/Contents/Resources
mkdir -p "$APP/Contents/MacOS" "$RES/service" "$RES/licenses" "$RES/node/bin" "$RES/node/lib/node_modules"
cp "$TARGET/release/hyperfactory" "$APP/Contents/MacOS/hyperfactory"
cp -R "$SRC/package.json" "$SRC/src" "$RES/service/"
cp -R "$NODE/bin/node" "$NODE/bin/npm" "$NODE/bin/npx" "$RES/node/bin/"
cp -R "$NODE/lib/node_modules/npm" "$RES/node/lib/node_modules/"
cp "$NODE/LICENSE" "$RES/node/"
cp "$SRC/desktop/ui/assets/brand/icon.icns" "$RES/icon.icns"
"$NODE/bin/node" "$ROOT/scripts/package/notices.mjs" "$SRC" "$NODE" "$(rustc --print sysroot)" "$RES/licenses/THIRD-PARTY-NOTICES.txt"

# The newest of the oldest systems that any program in the app was built for.
MIN_MACOS=$(for f in "$APP/Contents/MacOS/hyperfactory" "$RES/node/bin/node"; do
  otool -l "$f" | awk '$1 == "minos" {print $2}'; done | sort -V | tail -1)
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundleExecutable</key><string>hyperfactory</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>HFSourceCommit</key><string>$COMMIT</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key><string>$MIN_MACOS</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

# Ad hoc, inside out. Node keeps its maker's signature, with the rights its JIT needs.
codesign --force --sign - --timestamp=none "$APP"
codesign --verify --strict --deep "$APP"

ln -s /Applications "$WORK/image/Applications"
DMG=$NAME-$VERSION-arm64.dmg
hdiutil create -quiet -volname "$NAME" -srcfolder "$WORK/image" -fs HFS+ -format ULMO "$WORK/$DMG"
"$ROOT/scripts/package/check-mac.sh" "$WORK/$DMG" "$COMMIT"

mkdir -p "$OUT"
mv "$WORK/$DMG" "$OUT/$DMG"
(cd "$OUT" && shasum -a 256 "$DMG" | tee "$DMG.sha256")
echo "mac.sh: $(cd "$OUT" && pwd)/$DMG"
