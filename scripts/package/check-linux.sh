#!/bin/bash
# Checks a package made by linux.sh. It installs and removes it, so run it only as root on a machine that is thrown
# away afterwards: FACTORY_TEST_THROWAWAY=1 check-linux.sh <deb> [commit it must be built from]
# With FACTORY_LEAVE_INSTALLED=1 it ends with the package installed; "check-linux.sh <deb> --after-reboot" then
# checks it once the machine has been started again. Screenshots go to /srv/check/*.png.
# demo-run.mjs, installed-app.mjs and stand-in-pi lie beside this script.
set -euo pipefail
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
[ "${FACTORY_TEST_THROWAWAY:-}" = 1 ] && [ "$(id -u)" = 0 ] || { echo "check-linux: only as root on a throwaway machine" >&2; exit 2; }
[ $# -ge 1 ] && [ $# -le 2 ] && [ -f "$1" ] || { echo "usage: check-linux.sh <deb> [commit|--after-reboot]" >&2; exit 2; }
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

# An ordinary person with a new, empty home.
id checker > /dev/null 2>&1 || useradd --create-home --shell /bin/bash checker
H=/home/checker
as() { runuser -u checker -- env -i HOME=$H USER=checker LOGNAME=checker SHELL=/bin/bash PATH="$S/fake:/usr/bin:/bin" "$@"; }
demo() {
  as mkdir "$H/$1"
  as "$LIB/node/bin/node" "$S/demo-run.mjs" "$LIB" "$H/$1"
}
# What another program gets from the system's own bubblewrap, word for word.
other() {
  local args
  for args in --unshare-user --unshare-all; do
    as /usr/bin/bwrap --ro-bind / / $args true 2>&1 && echo "$args: exit 0" || echo "$args: exit $?"
  done
}
same_for_others() { other > "$S/other-now"; diff "$S/$1" "$S/other-now" || fail "another program's bubblewrap behaves differently $2"; }
# An administrator's own profile for bubblewrap, under the name Ubuntu's would have.
ADMIN=/etc/apparmor.d/bwrap
admin_state() { sha256sum "$ADMIN"; grep '^bwrap ' /sys/kernel/security/apparmor/profiles; }
same_admin() { admin_state | diff "$S/admin" - || fail "the administrator's profile changed $1"; }
ours_loaded() { profiles | grep -x hyperfactory-launch > /dev/null && profiles | grep -x hyperfactory-bwrap > /dev/null && profiles | grep -x hyperfactory-sandboxed > /dev/null; }
added_right() {
  if [ "$restricted" = 1 ]; then
    cmp "$LIB/apparmor" /etc/apparmor.d/hyperfactory && ours_loaded || fail "our profile is not in place"
  else
    [ ! -e /etc/apparmor.d/hyperfactory ] || fail "a profile was added where nothing restricts user namespaces"
  fi
}

if [ "${2:-}" = --after-reboot ]; then
  added_right
  [ "$restricted" != 1 ] || same_admin "over a restart of the machine"
  same_for_others other-admin "after a restart of the machine"
  rm -rf "$H/rebooted"
  demo rebooted
  ok "after a restart of the machine: profiles loaded, a demo run works, others' bubblewrap as before"
  exit 0
fi
# Another program's bubblewrap is there before we are.
apt update
apt install bubblewrap
other > "$S/other-before"
sed 's/^/check-linux: another program, before installing: /' "$S/other-before"

[ "$(dpkg-deb -c "$DEB" | awk '$2 != "root/root"' | wc -l)" = 0 ] || fail "files not owned by root in the package"
apt update
apt install "$DEB"
ok "installed with apt from the file"

[ "$(dpkg-query -W -f '${Status}' hyperfactory)" = "install ok installed" ] || fail "not installed"
[ "$(readlink -f /usr/bin/hyperfactory)" = "$LIB/hyperfactory" ] || fail "/usr/bin/hyperfactory"
BUILT=$(cat "$LIB/source-commit")
[[ $BUILT == "${2:-}"* ]] || fail "built from $BUILT, not from $2"
ok "built from commit $BUILT"
# Codex's sign-in is renewed under this lock program, which the service looks for at exactly this path.
[ -x /usr/bin/flock ] && [ "$(dpkg -S /usr/bin/flock | cut -d: -f1)" = util-linux ] || fail "/usr/bin/flock is not util-linux's"
for program in "$LIB/hyperfactory" "$LIB/node/bin/node"; do
  ! ldd "$program" | grep 'not found' || fail "$program lacks libraries"
done
added_right
same_for_others other-before "after installing"
! dpkg -s apparmor-profiles > /dev/null 2>&1 || echo "check-linux: note: apparmor-profiles is installed on this system"
if [ "$restricted" = 1 ]; then
  ok "Ubuntu restricts user namespaces here; our own profile is loaded, others' bubblewrap is as before"
else
  ok "no restriction on user namespaces here; no profile added"
fi
echo "check-linux: the recommended key store: $(dpkg-query -W -f '${Package} ${Version} ${Status}' gnome-keyring 2>/dev/null || echo not installed)"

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
demo work
ok "as an ordinary user: service started, its sandbox self-test passed, demo run approved, one branch in the project"
look=$(cd "$LIB/service" && as FACTORY_APP_DATA="$H/app data" "$LIB/node/bin/node" src/project.ts look "$H/work/a small project")
[[ $look == *'"ok":true'* ]] || fail "looking at a project folder: $look"
ok "the service looks at a project folder"

# The window, on a screen that is not there, drawn by the processor. Tools for that are no part of the package.
apt install --no-install-recommends xvfb openbox xdotool imagemagick x11-utils tcpdump dbus gcc libc6-dev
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

# The first screen, for a person who has not used it yet.
useradd --create-home newcomer
install -d -m 700 -o newcomer "$S/newcomer"
runuser -u newcomer -- env -i HOME=/home/newcomer USER=newcomer PATH=/usr/bin:/bin DISPLAY=$DISPLAY XDG_RUNTIME_DIR="$S/newcomer" \
  /usr/bin/hyperfactory > "$S/newcomer.log" 2>&1 &
APP=$!
for _ in $(seq 120); do [ -n "$(window)" ] && break; sleep 0.5; done
[ -n "$(window)" ] || { cat "$S/newcomer.log" >&2; fail "no window for a new person"; }
sleep 8
import -window root "$S/first-run.png"
xdotool windowactivate --sync "$(window)" key alt+F4
wait $APP || fail "the window of a new person ended with an error"
for _ in $(seq 20); do pgrep -u newcomer > /dev/null || break; sleep 0.5; done
pkill -u newcomer || true
ok "the first screen of a new person"

# The application as a person has it, with a desktop's session bus. The window alone knows the address and token of
# the service it starts: they are read from its own requests on the loopback network.
cp "$LIB/node/bin/node" "$S/node" # still there when the package is not
cp "$HERE/installed-app.mjs" "$S/installed-app.mjs"
chmod 644 "$S/installed-app.mjs"
as mkdir -p "$H/.local/bin"
as sh -c 'cat > "$HOME/.local/bin/pi"' < "$HERE/stand-in-pi"
as chmod 755 "$H/.local/bin/pi"
as sh -c 'echo private > "$HOME/private.txt"'
start_bus() { # "unlock": with an unlocked key ring, made with an invented password
  rm -f "$S/runtime/bus-address"
  as XDG_RUNTIME_DIR="$S/runtime" dbus-run-session -- sh -c '
    [ "$1" != unlock ] || printf invented-password | gnome-keyring-daemon --unlock --components=secrets > /dev/null
    sleep 3
    echo "$DBUS_SESSION_BUS_ADDRESS" > "$XDG_RUNTIME_DIR/bus-address"
    exec sleep 3600' sh "$1" > "$S/bus.log" 2>&1 &
  BUS_PID=$!
  for _ in $(seq 100); do [ -s "$S/runtime/bus-address" ] && break; sleep 0.2; done
  BUS=$(cat "$S/runtime/bus-address")
}
stop_bus() {
  pkill -u checker -xf 'sleep 3600' || true
  wait $BUS_PID || true
  pkill -u checker -f gnome-keyring-daemon || true
}
ours() { pgrep -u checker -af "$LIB/|bwrap|\.local/bin/pi" || true; }
open_app() { # the folder in the home with the project's configuration and our data; without one, as a person has it
  local project=()
  [ -z "${1:-}" ] || project=(FACTORY_CONFIG="$H/$1/factory.json" FACTORY_DATA="$H/$1/data")
  tcpdump -i lo -n -l -U -A -s 0 tcp > "$S/loopback" 2> "$S/tcpdump.log" &
  local dump=$!
  sleep 2
  as DISPLAY=$DISPLAY XDG_RUNTIME_DIR="$S/runtime" DBUS_SESSION_BUS_ADDRESS="$BUS" "${project[@]}" \
    /usr/bin/hyperfactory > "$S/window.log" 2>&1 &
  APP=$!
  TOKEN= URL=
  for _ in $(seq 120); do
    TOKEN=$(sed -n 's/^.*Authorization: Bearer \([A-Za-z0-9_-]*\).*$/\1/p' "$S/loopback" | sed -n '$p')
    URL=$(sed -n 's/^.*Host: \(127\.0\.0\.1:[0-9]*\).*$/http:\/\/\1/p' "$S/loopback" | sed -n '$p')
    [ -n "$TOKEN" ] && [ -n "$URL" ] && [ -n "$(window)" ] && break
    kill -0 $APP 2>/dev/null || break
    sleep 0.5
  done
  kill $dump
  wait $dump || true
  [ -n "$TOKEN" ] && [ -n "$URL" ] || { cat "$S/window.log" "$S/tcpdump.log" >&2; fail "the window started no service that it talks to"; }
}
close_app() {
  xdotool windowactivate --sync "$(window)" key alt+F4
  wait $APP || { cat "$S/window.log" >&2; fail "the window ended with an error"; }
  for _ in $(seq 20); do [ -z "$(ours)" ] && break; sleep 0.5; done
  [ -z "$(ours)" ] || fail "still running: $(ours)"
}
api() { as "$S/node" "$S/installed-app.mjs" "$URL" "$TOKEN" "$@"; }

KEY=invented-key-for-the-check
demo agent
start_bus unlock
open_app agent
api key-save $KEY
close_app
stop_bus
start_bus unlock
open_app agent
api key-saved
ok "a key saved in the key store is found again after the application and the session are started again"
api use-pi
made=$(api start)
read -r id sha <<< "$made"
api approve "$id" "$sha"
[ "$(as git -C "$H/agent/a small project" show "factory/$id:factory-demo/by-stand-in.txt")" = "written in the sandbox" ] || fail "the agent's file is not in the branch"
ok "a stand-in agent built and reviewed in the sandbox, with its way out through the relay; approved and published"
api key-remove
close_app
stop_bus
ok "the key is removed"

# Paperclip, installed by the service that the window starts for the project that was open last: into the folder all
# projects share (the window names it only then), with the package's own npm and not the one first in PATH. It takes
# gigabytes from the npm registry.
printf '#!/bin/sh\ntouch /tmp/another-node-was-run\nexit 1\n' > "$S/fake/npm"
chmod 755 "$S/fake/npm"
APPDATA=$H/.config/dev.hyperox.hyperfactory
demo paperclip
as mkdir -p "$APPDATA/projects/check"
as cp "$H/paperclip/factory.json" "$APPDATA/projects/check/config.json"
printf '{"project":"%s"}\n' "$H/paperclip/a small project" | as tee "$APPDATA/settings.json" > /dev/null
start_bus unlock
open_app
version=$(api paperclip "$APPDATA/tools/paperclip")
close_app
stop_bus
[ -x "$APPDATA/tools/paperclip/node_modules/.bin/paperclipai" ] || fail "Paperclip is not in the shared folder"
[ -z "$(pgrep -u checker -af paperclip || true)" ] || fail "Paperclip still runs: $(pgrep -u checker -af paperclip)"
[ ! -e /tmp/another-node-was-run ] || fail "a Node or npm from PATH was run"
manifest > "$S/after"
diff "$S/before" "$S/after" || fail "installed files changed by Paperclip"
rm -rf "$S/fake/npm" "$APPDATA/tools" "$APPDATA/projects" "$APPDATA/settings.json"
ok "Paperclip $version installed with the package's npm into the shared folder, answered and stopped; installed files unchanged"

if [ "$restricted" = 1 ]; then
  # A caller of our script gets no rights: not by a library loaded into it, not by a program of its own put over
  # the system's bubblewrap. The control is the same program on its own.
  install -d -m 755 "$S/probes"
  cc -w -o "$S/probes/probe" "$HERE/probe.c"
  cc -w -DPRELOAD -shared -fPIC -o "$S/probes/probe.so" "$HERE/probe.c"
  install -m 644 "$HERE/routes.sh" "$S/probes/routes.sh"
  unconfined=/proc/sys/kernel/apparmor_restrict_unprivileged_unconfined
  was=$(cat $unconfined)
  for value in 0 1; do
    echo $value > $unconfined
    as sh "$S/probes/routes.sh" "$S/probes" > "$S/routes"
    printf 'control: REFUSED\npreload: REFUSED\nbound over: REFUSED\n' | diff - "$S/routes" || fail "rights through our script (unprivileged_unconfined=$value)"
  done
  echo "$was" > $unconfined
  ok "no rights through our script by a loaded library or a program bound over bubblewrap"
fi

apt install --reinstall "$DEB"
demo again
added_right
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
[ ! -e /etc/apparmor.d/hyperfactory ] && [ ! -e "$LIB" ] || fail "left after removal"
! profiles | grep hyperfactory || fail "a profile is still loaded after removal"
same_for_others other-before "after removal"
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
if [ "$restricted" = 1 ]; then
  # A profile that AppArmor does not load is a warning; the application then says what to do, and that works.
  install -d -m 755 "$S/broken"
  printf '#!/bin/sh\nexit 1\n' > "$S/broken/apparmor_parser"
  chmod 755 "$S/broken/apparmor_parser"
  apt -o DPkg::Path="$S/broken:/usr/sbin:/usr/bin:/sbin:/bin" install "$DEB" # apt gives dpkg a PATH of its own
  grep -q '^hyperfactory: warning: AppArmor did not load' "$S/apt.log" || fail "no warning when AppArmor does not load the profile"
  ! demo refused > "$S/refused.log" 2>&1 || fail "it ran without its profile"
  grep -o "Ubuntu does not let bubblewrap.*start again" "$S/refused.log" || { cat "$S/refused.log" >&2; fail "no sentence saying what to do"; }
  cp "$LIB/apparmor" /etc/apparmor.d/hyperfactory
  apparmor_parser -r /etc/apparmor.d/hyperfactory
  demo followed
  apt purge hyperfactory
  ok "a profile that does not load: installed with a warning, the refusal says what to do, and that works"
  sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=0
  apt install "$DEB"
  [ ! -e /etc/apparmor.d/hyperfactory ] && ! profiles | grep hyperfactory || fail "something added with the restriction switched off"
  demo unrestricted
  apt purge hyperfactory
  sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=1
  ok "with the restriction switched off nothing is added, and it works"
  printf 'abi <abi/4.0>,\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' > "$ADMIN"
  apparmor_parser -r "$ADMIN"
  admin_state > "$S/admin"
  sed 's/^/check-linux: the administrator'"'"'s own: /' "$S/admin"
fi
other > "$S/other-admin"

# An older version (the same files under a lower number), with data, a key and a run that waits; then this one.
dpkg-deb -R "$DEB" "$S/old"
sed -i 's/^Version: .*/Version: 0.0.0/' "$S/old/DEBIAN/control"
dpkg-deb --root-owner-group -b "$S/old" "$S/old.deb" > /dev/null
apt install "$S/old.deb"
demo upgrade
start_bus unlock
open_app upgrade
api key-save $KEY
made=$(api start)
read -r id sha <<< "$made"
apt install "$DEB" # with the window open
[ "$(dpkg-query -W -f '${Version}' hyperfactory)" != 0.0.0 ] || fail "not upgraded"
kill -0 $APP || fail "the window ended at the upgrade"
[ "$(api state "$id")" = AWAITING_APPROVAL ] || fail "the waiting run at the upgrade"
echo "check-linux: upgraded while open; a new run in the still running application ends: $(api try)"
close_app
open_app upgrade
[ "$(api state "$id")" = AWAITING_APPROVAL ] || fail "the waiting run after the upgrade"
api key-saved
api approve "$id" "$sha"
api key-remove
close_app
added_right
[ "$restricted" != 1 ] || same_admin "at the upgrade"
same_for_others other-admin "after the upgrade"
apt purge hyperfactory
[ "$restricted" != 1 ] || same_admin "at removal"
same_for_others other-admin "after removal"
ok "upgraded from an older version: data, key and waiting run are there, the profile is right, others' profiles untouched"

# Removed while the application is open.
[ "$restricted" != 1 ] || { apparmor_parser -R "$ADMIN"; rm "$ADMIN"; }
apt install "$DEB"
demo removed
open_app removed
made=$(api start)
read -r id sha <<< "$made"
apt purge hyperfactory
[ ! -e "$LIB" ] && [ ! -e /etc/apparmor.d/hyperfactory ] || fail "left after removal while open"
kill -0 $APP && echo "check-linux: removed while open: the window stays open"
echo "check-linux: the waiting run is $(api state "$id"); approving it: $(api approve "$id" "$sha" > "$S/approve.log" 2>&1 && echo DONE || tail -3 "$S/approve.log")"
echo "check-linux: a new run ends: $(api try 2>&1 | tail -3)"
close_app
stop_bus
ok "removed while open: nothing of ours left, and closing the window ends everything"

apt install "$DEB"
demo no-store
apt remove gnome-keyring
start_bus none
open_app no-store
api key-refused $KEY
close_app
stop_bus
apt purge hyperfactory
ok "without a key store, saving a key is refused with a sentence that says why"

if [ "${FACTORY_LEAVE_INSTALLED:-}" = 1 ]; then
  if [ "$restricted" = 1 ]; then
    printf 'abi <abi/4.0>,\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' > "$ADMIN"
    apparmor_parser -r "$ADMIN"
    admin_state > "$S/admin"
  fi
  other > "$S/other-admin"
  apt install "$DEB"
fi
echo "check-linux: PASSED $(basename "$DEB") on $PRETTY_NAME"
