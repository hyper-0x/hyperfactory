#!/bin/bash
# Checks a package made by linux.sh. It installs and removes it, so run it only as root on a machine that is thrown
# away afterwards: FACTORY_TEST_THROWAWAY=1 check-linux.sh <deb> [commit it must be built from]
# A screenshot of the window goes to /srv/check/window.png. demo-run.mjs lies beside this script.
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
[ "${FACTORY_TEST_THROWAWAY:-}" = 1 ] && [ "$(id -u)" = 0 ] || { echo "check-linux: only as root on a throwaway machine" >&2; exit 2; }
[ $# -ge 1 ] && [ $# -le 2 ] && [ -f "$1" ] || { echo "usage: check-linux.sh <deb> [commit]" >&2; exit 2; }
DEB=$(readlink -f "$1")
HERE=$(cd "$(dirname "$0")" && pwd -P)
LIB=/usr/lib/hyperfactory
S=/srv/check
fail() { echo "check-linux: $*" >&2; exit 1; }
ok() { echo "check-linux: ok: $*"; }
apt() { apt-get -o DPkg::Lock::Timeout=300 -o Acquire::Retries=3 -q -y "$@" > "$S/apt.log" 2>&1 || { tail -30 "$S/apt.log" >&2; fail "apt-get $*"; }; }

install -d -m 755 "$S" "$S/fake"
cd "$S" # the ordinary user cannot be in root's folder
. /etc/os-release
echo "check-linux: on $PRETTY_NAME, kernel $(uname -r), $(dpkg --print-architecture)"
restricted=$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo none)
# In pipes, nothing that stops reading early (head, grep -q): the writer would die of it and fail the pipe.
profiles() { cut -d' ' -f1 /sys/kernel/security/apparmor/profiles 2>/dev/null | sort; }
! command -v node > /dev/null || echo "check-linux: note: this system has a Node in PATH already"

[ "$(dpkg-deb -c "$DEB" | awk '$2 != "root/root"' | wc -l)" = 0 ] || fail "files not owned by root in the package"
apt update
apt install "$DEB"
ok "installed with apt from the file"

[ "$(dpkg-query -W -f '${Status}' hyperfactory)" = "install ok installed" ] || fail "not installed"
[ "$(readlink -f /usr/bin/hyperfactory)" = "$LIB/hyperfactory" ] || fail "/usr/bin/hyperfactory"
BUILT=$(cat "$LIB/source-commit")
[[ $BUILT == "${2:-}"* ]] || fail "built from $BUILT, not from $2"
ok "built from commit $BUILT"
for program in "$LIB/hyperfactory" "$LIB/node/bin/node"; do
  ! ldd "$program" | grep 'not found' || fail "$program lacks libraries"
done
if [ "$restricted" = 1 ]; then
  [ -f /etc/apparmor.d/hyperfactory-bwrap ] && profiles | grep -x bwrap > /dev/null || fail "Ubuntu's profile for bubblewrap is not switched on"
  ok "Ubuntu restricts user namespaces here; its profile for bubblewrap is loaded"
else
  [ ! -e /etc/apparmor.d/hyperfactory-bwrap ] || fail "a profile was added where nothing restricts user namespaces"
  ok "no restriction on user namespaces here; no profile added"
fi

# Libraries the window names and loads while it runs: each one that is here must come with the package's dependencies.
closure=$(apt-cache depends --recurse --installed --no-recommends --no-suggests --no-conflicts --no-breaks --no-replaces --no-enhances hyperfactory | grep -oE '^[a-z0-9][a-z0-9.+-]+' | sort -u)
for so in $(grep -aoE 'lib[A-Za-z0-9_+-]+\.so\.[0-9]+' "$LIB/hyperfactory" | sort -u); do
  path=$(ldconfig -p | awk -v so="$so" '$1 == so && !found {found = $NF} END {print found}')
  if [ -z "$path" ]; then echo "check-linux: loaded if there: $so is not installed"; continue; fi
  owner=$({ dpkg -S "$(readlink -f "$path")" 2>/dev/null || dpkg -S "*/$so"; } | sed -n '1s/:.*//p')
  if grep -qx "$owner" <<< "$closure"; then echo "check-linux: loaded if there: $so from $owner, a dependency"
  else fail "the window loads $so from $owner, which is not among the dependencies"; fi
done

OURS=("$LIB/hyperfactory" "$LIB/service" "$LIB/licenses" "$LIB/source-commit" /usr/share/doc/hyperfactory /usr/share/applications/*hyperfactory*.desktop)
! grep -rlaF -e /home/ -e /Users/ -e /__w/ "${OURS[@]}" || fail "a path of a person or a build machine in the files above"
! grep -rlaE -e 'sk-(ant|proj|or)-[A-Za-z0-9_-]{24,}' -e 'gh[pousr]_[A-Za-z0-9]{36}' -e 'github_pat_[A-Za-z0-9_]{60}' -e 'AKIA[0-9A-Z]{16}' \
  -e '-----BEGIN [A-Z ]*PRIVATE KEY-----$' "${OURS[@]}" || fail "something like a key or token in the files above"
ok "no private paths, keys or tokens"
NOTICES=$LIB/licenses/THIRD-PARTY-NOTICES.txt
for heading in 'Code and files taken from other projects' 'Node.js (' 'npm and the packages' 'Rust standard library' 'Rust crates built' 'SIL OPEN FONT LICENSE' 'Lucide'; do
  grep -qiF "$heading" "$NOTICES" || fail "notices lack: $heading"
done
[ -f "$LIB/node/LICENSE" ] && [ -f "$LIB/service/src/main.ts" ] && [ -z "$(find "$LIB/service" -name node_modules)" ] || fail "service or licence files"
ok "notices and licence files"

# An ordinary person with a new, empty home.
useradd --create-home --shell /bin/bash checker
H=/home/checker
as() { runuser -u checker -- env -i HOME=$H USER=checker LOGNAME=checker SHELL=/bin/bash PATH="$S/fake:/usr/bin:/bin" "$@"; }
# A Node of someone else's, first in PATH: the app must not touch it.
printf '#!/bin/sh\ntouch /tmp/another-node-was-run\nexit 1\n' > "$S/fake/node"
chmod 755 "$S/fake/node"
[ -z "$(dpkg -L hyperfactory | while read -r f; do [ -d "$f" ] || [ -L "$f" ] || [ "$(stat -c %U "$f")" = root ] || echo "$f"; done)" ] || fail "installed files not owned by root"
[ -z "$(as find "$LIB" /usr/bin/hyperfactory -writable ! -type l)" ] || fail "the user can write installed files"
ok "files owned by root, not writable by the user"
manifest() { find "$LIB" -type f -exec sha256sum {} + | sort -k2; }
manifest > "$S/before"
cp "$HERE/demo-run.mjs" "$S/demo-run.mjs"
chmod 644 "$S/demo-run.mjs"
[ -n "$(as PATH="$LIB/node/bin:/usr/bin:/bin" "$LIB/node/bin/npm" --version)" ] || fail "bundled npm"
demo() {
  as mkdir "$H/$1"
  as "$LIB/node/bin/node" "$S/demo-run.mjs" "$LIB" "$H/$1"
}
demo work
ok "as an ordinary user: service started, its sandbox self-test passed, demo run approved, one branch in the project"
look=$(cd "$LIB/service" && as FACTORY_APP_DATA="$H/app data" "$LIB/node/bin/node" src/project.ts look "$H/work/a small project")
[[ $look == *'"ok":true'* ]] || fail "looking at a project folder: $look"
ok "the service looks at a project folder"

# The window, on a screen that is not there, drawn by the processor. Tools for that are no part of the package.
apt install --no-install-recommends xvfb openbox xdotool imagemagick x11-utils
left() { pgrep -u checker -a || true; }
[ -z "$(left)" ] || fail "processes of the demo run are still running: $(left)"
export DISPLAY=:99
Xvfb $DISPLAY -screen 0 1400x900x24 -ac -nolisten tcp > "$S/xvfb.log" 2>&1 &
XVFB=$!
for _ in $(seq 50); do xdpyinfo > /dev/null 2>&1 && break; sleep 0.2; done
openbox > "$S/openbox.log" 2>&1 &
WM=$!
trap 'pkill -KILL -u checker 2>/dev/null || true; kill $WM $XVFB 2>/dev/null || true' EXIT
install -d -m 700 -o checker "$S/runtime"
as DISPLAY=$DISPLAY XDG_RUNTIME_DIR="$S/runtime" FACTORY_CONFIG="$H/work/factory.json" FACTORY_DATA="$H/work/data" \
  /usr/bin/hyperfactory > "$S/window.log" 2>&1 &
APP=$!
window() { xdotool search --onlyvisible --name '^Hyperfactory$' 2>/dev/null | sed -n 1p; }
seen() { [ -n "$(window)" ] && pgrep -u checker -f "^$LIB/node/bin/node .*src/main.ts" > /dev/null; }
for _ in $(seq 120); do seen && break; kill -0 $APP 2>/dev/null || break; sleep 0.5; done
seen || {
  import -window root "$S/window.png" || true
  { cat "$S/window.log" "$S/openbox.log" "$S/xvfb.log"; xwininfo -root -tree || true; left; } >&2
  fail "the window did not open with its service"
}
sleep 8
import -window root "$S/window.png"
[ "$(convert "$S/window.png" -format %k info:)" -gt 16 ] || fail "the screenshot shows nothing"
ok "the window opened, and started the package's service with the package's Node"
# As a person would: the window manager's own key for closing a window.
xdotool windowactivate --sync "$(window)" key alt+F4
for _ in $(seq 60); do kill -0 $APP 2>/dev/null || break; sleep 0.5; done
! kill -0 $APP 2>/dev/null || fail "the window did not close"
wait $APP || { cat "$S/window.log" >&2; fail "the window ended with an error"; }
for _ in $(seq 20); do [ -z "$(left)" ] && break; sleep 0.5; done
[ -z "$(left)" ] || fail "still running: $(left)"
[ ! -e /tmp/another-node-was-run ] || fail "a Node from PATH was run"
ok "the window closed cleanly, nothing left running, no Node from PATH used"
manifest > "$S/after"
diff "$S/before" "$S/after" || fail "installed files changed while it ran"
ok "installed files unchanged by running"

apt install --reinstall "$DEB"
demo again
[ "$restricted" != 1 ] || profiles | grep -x bwrap > /dev/null || fail "the profile is gone after installing over itself"
ok "installed over itself; a demo run still works"

files=$(dpkg -L hyperfactory)
snapshot() {
  dpkg-query -W -f '${Package} ${Version}\n'
  find /etc /usr /opt /srv/check/fake /var/cache/apparmor -xdev \( -name '*.cache' -o -name ld.so.cache \) -prune -o -print 2>/dev/null | sort
  profiles
}
# Where the window keeps the person's settings and projects, beside what the runs above left in the home.
as mkdir -p "$H/.config/dev.hyperox.hyperfactory"
as sh -c 'echo "{}" > "$HOME/.config/dev.hyperox.hyperfactory/settings.json"'
userfiles() { find "$H" -type f -exec sha256sum {} + | sort -k2; }
userfiles > "$S/user-before"
apt purge hyperfactory
for f in $files; do
  if [ -e "$f" ] && ! dpkg -S "$f" > /dev/null 2>&1 && [[ $f == *hyperfactory* ]]; then fail "left after removal: $f"; fi
done
[ ! -e /etc/apparmor.d/hyperfactory-bwrap ] && [ ! -e "$LIB" ] || fail "left after removal"
[ "$restricted" != 1 ] || ! profiles | grep -x bwrap > /dev/null || fail "the profile is still loaded after removal"
userfiles > "$S/user-after"
diff "$S/user-before" "$S/user-after" || fail "the user's data changed at removal"
[ -s "$S/user-after" ] || fail "no user data to compare"
ok "removed: nothing of ours is left, the user's data is as it was"
# With the dependencies now there, one more round must end exactly where it began.
snapshot > "$S/system-before"
apt install "$DEB"
apt purge hyperfactory
snapshot > "$S/system-after"
diff "$S/system-before" "$S/system-after" || fail "installing and removing left the system changed"
ok "installing and removing again leaves packages, files and AppArmor profiles as they were"
echo "check-linux: PASSED $(basename "$DEB") on $PRETTY_NAME"
