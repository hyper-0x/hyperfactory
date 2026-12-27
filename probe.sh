#!/bin/bash
# Temporary: what secret-tool says in each state of the key store.
export HOME=$(mktemp -d) XDG_DATA_HOME= XDG_RUNTIME_DIR=$(mktemp -d)
unset XDG_DATA_HOME
a="application probe provider openai"
t() { local name=$1; shift; out=$(timeout 40 "$@" 2>/tmp/err); echo "== $name: exit $? out=[${out}] err=[$(cat /tmp/err)]"; }
dpkg -l libsecret-tools libsecret-1-0 gnome-keyring 2>/dev/null | awk '/^ii/{print $2, $3}'
echo "== no bus"
DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent t lookup secret-tool lookup $a
DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent t search secret-tool search $a
env -u DBUS_SESSION_BUS_ADDRESS -u DISPLAY bash -c 'out=$(timeout 40 secret-tool lookup application probe 2>&1); echo "== no variable: exit $? [$out]"'
dbus-run-session -- bash -c "$(declare -f t); a='$a'
  echo '== bus, no key store'; t lookup secret-tool lookup \$a; t search secret-tool search \$a; t store sh -c 'printf KEY0 | secret-tool store --label=x '\"\$a\"; t clear secret-tool clear \$a"
rm -rf $HOME/.local
dbus-run-session -- bash -c "$(declare -f t); a='$a'
  printf pw | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  echo '== unlocked, empty'; t lookup secret-tool lookup \$a; t search secret-tool search \$a; t clear secret-tool clear \$a
  t store sh -c 'printf KEY0123456 | secret-tool store --label=x '\"\$a\"
  echo '== unlocked, saved'; t lookup secret-tool lookup \$a; t search secret-tool search \$a; t search-all secret-tool search --all \$a
  t lock gdbus call --session -d org.freedesktop.secrets -o /org/freedesktop/secrets -m org.freedesktop.Secret.Service.Lock \"['/org/freedesktop/secrets/collection/login']\"
  t locked-prop gdbus call --session -d org.freedesktop.secrets -o /org/freedesktop/secrets/aliases/default -m org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked
  echo '== locked'; t search secret-tool search \$a; t search-all secret-tool search --all \$a; t lookup secret-tool lookup \$a; t clear secret-tool clear \$a; t search-after secret-tool search \$a
  t store sh -c 'printf KEY9 | secret-tool store --label=x '\"\$a\"
  echo '== locked, nothing saved'; t lookup secret-tool lookup application probe provider anthropic; t search secret-tool search application probe provider anthropic; t clear secret-tool clear application probe provider anthropic"
