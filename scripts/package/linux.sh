#!/bin/bash
# Makes hyperfactory_<version>_<arch>.deb from what is committed (HEAD). Run it on Ubuntu 24.04, the oldest system the
# package is for: a program built there runs with the newer C library of Debian 13, not the other way round.
#   scripts/package/linux.sh [output folder; default desktop/target/linux-deb]
# Needs cargo with the window's build libraries, gpg's gpgv and dpkg-dev. Checking it is check-linux.sh.
set -euo pipefail
umask 022

NODE_VERSION=26.15.1
NODE_SHA256_amd64=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae
NODE_SHA256_arm64=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420
# The Node release team's keys, at a commit of theirs.
KEYS_URL=https://raw.githubusercontent.com/nodejs/release-keys/aa9c60e03ede6da1e133786ee621a6083b3a5e71/gpg-only-active-keys/pubring.kbx

ROOT=$(cd "$(dirname "$0")/../.." && pwd -P)
TARGET=$ROOT/desktop/target
OUT=${1:-$TARGET/linux-deb}
WORK=$TARGET/linux-package
SRC=$WORK/src
PKG=$WORK/pkg
LIB=$PKG/usr/lib/hyperfactory

ARCH=$(dpkg --print-architecture)
case $ARCH in
  amd64) NODE_ARCH=x64 TRIPLE=x86_64-unknown-linux-gnu NODE_SHA256=$NODE_SHA256_amd64 ;;
  arm64) NODE_ARCH=arm64 TRIPLE=aarch64-unknown-linux-gnu NODE_SHA256=$NODE_SHA256_arm64 ;;
  *) echo "linux.sh: no package for $ARCH" >&2; exit 1 ;;
esac
rm -rf "$WORK"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$SRC" "$WORK/download" "$WORK/node" "$WORK/shlibs/debian"

changed=$(git -C "$ROOT" status --porcelain --untracked-files=no)
[ -z "$changed" ] || { printf 'linux.sh: commit or undo these first, only HEAD is built:\n%s\n' "$changed" >&2; exit 1; }
COMMIT=$(git -C "$ROOT" rev-parse HEAD)
git -C "$ROOT" archive "$COMMIT" | tar -x -m -C "$SRC"

# Node: the list of checksums must carry a release key's signature, and the archive must match it and our own note.
NODE_NAME=node-v$NODE_VERSION-linux-$NODE_ARCH
D=$WORK/download
for file in "$NODE_NAME.tar.xz" SHASUMS256.txt SHASUMS256.txt.sig; do
  curl -fsS --retry 3 --proto '=https' -o "$D/$file" "https://nodejs.org/dist/v$NODE_VERSION/$file"
done
curl -fsS --retry 3 --proto '=https' -o "$D/release-keys.kbx" "$KEYS_URL"
gpgv --keyring "$D/release-keys.kbx" "$D/SHASUMS256.txt.sig" "$D/SHASUMS256.txt"
grep -qx "$NODE_SHA256  $NODE_NAME.tar.xz" "$D/SHASUMS256.txt" || { echo "linux.sh: the signed list has another checksum" >&2; exit 1; }
echo "$NODE_SHA256  $D/$NODE_NAME.tar.xz" | sha256sum -c --quiet -
tar -xJf "$D/$NODE_NAME.tar.xz" -C "$WORK/node" --no-same-owner
NODE=$WORK/node/$NODE_NAME

# Rust and C put source paths into programs: give them neutral names. Later rules win.
CARGO_DIR=${CARGO_HOME:-$HOME/.cargo}
FLAGS="--remap-path-prefix=$CARGO_DIR=/cargo"$'\x1f'"--remap-path-prefix=$TARGET=/target"$'\x1f'"--remap-path-prefix=$SRC=/src"
CMAP="-ffile-prefix-map=$CARGO_DIR=/cargo -ffile-prefix-map=$TARGET=/target -ffile-prefix-map=$SRC=/src"
cargo fetch --locked --manifest-path "$SRC/desktop/Cargo.toml"
env CARGO_ENCODED_RUSTFLAGS="$FLAGS" CFLAGS="$CMAP" CXXFLAGS="$CMAP" CARGO_PROFILE_RELEASE_STRIP=symbols CARGO_TARGET_DIR="$TARGET" \
  cargo build --release --locked --manifest-path "$SRC/desktop/Cargo.toml" --bin hyperfactory

brand() { sed -n "s/^pub const $1: &str = \"\(.*\)\";$/\1/p" "$SRC/desktop/ui/src/brand.rs"; }
NAME=$(brand NAME)
ID=$(brand BUNDLE_ID)
VERSION=$(sed -n '/^\[workspace.package\]/,/^$/s/^version = "\(.*\)"$/\1/p' "$SRC/desktop/Cargo.toml")
[ -n "$NAME" ] && [ -n "$ID" ] && [ -n "$VERSION" ] || { echo "linux.sh: name, id or version not found" >&2; exit 1; }

DOC=$PKG/usr/share/doc/hyperfactory
ICONS=$PKG/usr/share/icons/hicolor/512x512/apps
mkdir -p "$PKG/DEBIAN" "$PKG/usr/bin" "$PKG/usr/share/applications" "$DOC" "$ICONS" \
  "$LIB/service" "$LIB/licenses" "$LIB/node/bin" "$LIB/node/lib/node_modules"
cp "$TARGET/release/hyperfactory" "$LIB/hyperfactory"
ln -s ../lib/hyperfactory/hyperfactory "$PKG/usr/bin/hyperfactory"
cp -R "$SRC/package.json" "$SRC/src" "$LIB/service/"
cp -R "$NODE/bin/node" "$NODE/bin/npm" "$NODE/bin/npx" "$LIB/node/bin/"
cp -R "$NODE/lib/node_modules/npm" "$LIB/node/lib/node_modules/"
cp "$NODE/LICENSE" "$LIB/node/"
echo "$COMMIT" > "$LIB/source-commit"
"$NODE/bin/node" "$ROOT/scripts/package/notices.mjs" "$SRC" "$NODE" "$(rustc --print sysroot)" "$LIB/licenses/THIRD-PARTY-NOTICES.txt" "$TRIPLE"
# The 512 pixel picture inside the Mac icon file ("ic09", a PNG).
"$NODE/bin/node" -e '
  const fs = require("node:fs"), [from, to] = process.argv.slice(1), icns = fs.readFileSync(from);
  let at = 8;
  while (at < icns.length && icns.toString("latin1", at, at + 4) !== "ic09") at += icns.readUInt32BE(at + 4);
  if (at >= icns.length) throw new Error("no 512 pixel picture in the icon file");
  fs.writeFileSync(to, icns.subarray(at + 8, at + icns.readUInt32BE(at + 4)));
' "$SRC/desktop/ui/assets/brand/icon.icns" "$ICONS/$ID.png"
cat > "$PKG/usr/share/applications/$ID.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=$NAME
Comment=Turn a task into a checked change to a git project
Exec=/usr/bin/hyperfactory
Icon=$ID
StartupWMClass=$ID
Categories=Development;
Terminal=false
DESKTOP
cat > "$DOC/copyright" <<COPYRIGHT
$NAME, https://github.com/hyper-0x/hyperfactory, Apache License 2.0 (/usr/share/common-licenses/Apache-2.0).

Everything of others that is in this package, with its licences:
/usr/lib/hyperfactory/licenses/THIRD-PARTY-NOTICES.txt
COPYRIGHT
chmod -R u+rwX,go+rX,go-w "$PKG"

# The libraries the two programs are linked with, with the versions Debian's tool reads from the symbols they use.
printf 'Source: hyperfactory\n\nPackage: hyperfactory\nArchitecture: any\n' > "$WORK/shlibs/debian/control"
LINKED=$(cd "$WORK/shlibs" && dpkg-shlibdeps -O "$LIB/hyperfactory" "$LIB/node/bin/node" | sed -n 's/^shlibs:Depends=//p')
[ -n "$LINKED" ] || { echo "linux.sh: no libraries found" >&2; exit 1; }
# What is not linked. git: src/engine/git.ts (2.40); bubblewrap, setpriv, prlimit, nice: src/engine/sandbox-linux.ts;
# bubblewrap, util-linux, coreutils: the sandbox; secret-tool: keys; Vulkan, EGL and Wayland: loaded by the window while it runs.
NEEDED="bubblewrap, util-linux, coreutils, git (>= 1:2.40), libsecret-tools, libvulkan1, mesa-vulkan-drivers | vulkan-icd, libegl1, libwayland-client0, libwayland-egl1"
cat > "$PKG/DEBIAN/control" <<CONTROL
Package: hyperfactory
Version: $VERSION
Architecture: $ARCH
Maintainer: Hyperfactory <hyper-0x@users.noreply.github.com>
Installed-Size: $(du -sk --exclude=DEBIAN "$PKG" | cut -f1)
Depends: $LINKED, $NEEDED
Recommends: xdg-desktop-portal, xdg-desktop-portal-gtk | xdg-desktop-portal-backend, gnome-keyring | kwallet6 | libkf5wallet-bin
Section: devel
Priority: optional
Homepage: https://github.com/hyper-0x/hyperfactory
Description: turns a task into a checked change to a git project
 Its window, its service, and its own copy of Node.js and npm.
 .
 Your data is not part of the package and stays when it is removed: the settings
 and projects in ~/.config/$ID (or \$XDG_CONFIG_HOME/$ID),
 saved API keys in your desktop's key store (service "factory-app"), and the
 branches it published in your own projects.
 .
 On Ubuntu, installing adds an AppArmor profile of its own for the sandbox it runs
 code in; other programs' use of bubblewrap stays as it was. Removing takes it away.
CONTROL
install -m 755 "$ROOT/scripts/package/bwrap" "$LIB/bwrap"
install -m 644 "$ROOT/scripts/package/apparmor" "$LIB/apparmor"
cp "$ROOT/scripts/package/postinst" "$ROOT/scripts/package/postrm" "$PKG/DEBIAN/"
chmod 755 "$PKG/DEBIAN/postinst" "$PKG/DEBIAN/postrm"
(cd "$PKG" && find usr -type f -print0 | sort -z | xargs -0 md5sum > DEBIAN/md5sums)

mkdir -p "$OUT"
DEB=hyperfactory_${VERSION}_$ARCH.deb
dpkg-deb --root-owner-group -Zxz --build "$PKG" "$OUT/$DEB"
(cd "$OUT" && sha256sum "$DEB" | tee "$DEB.sha256")
dpkg-deb -f "$OUT/$DEB" Depends Installed-Size
