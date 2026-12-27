#!/bin/bash
# Runs check-linux.sh in a new virtual machine, started from the system's own cloud image once that matches its
# published checksum. For a runner with KVM.
#   check-linux-vm.sh ubuntu-24.04|debian-13 <deb> <commit> <folder for the screenshot>
set -euo pipefail
[ $# = 4 ] || { echo "usage: check-linux-vm.sh ubuntu-24.04|debian-13 <deb> <commit> <output folder>" >&2; exit 2; }
SYSTEM=$1 DEB=$2 COMMIT=$3 OUT=$4
HERE=$(cd "$(dirname "$0")" && pwd -P)
case $SYSTEM in
  ubuntu-24.04) BASE=https://cloud-images.ubuntu.com/releases/noble/release IMAGE=ubuntu-24.04-server-cloudimg-amd64.img SUMS=SHA256SUMS SUM=sha256sum ;;
  debian-13) BASE=https://cloud.debian.org/images/cloud/trixie/latest IMAGE=debian-13-genericcloud-amd64.qcow2 SUMS=SHA512SUMS SUM=sha512sum ;;
  *) echo "check-linux-vm: unknown system $SYSTEM" >&2; exit 2 ;;
esac
W=$(mktemp -d)
mkdir -p "$OUT"
trap '[ ! -f "$W/pid" ] || kill "$(cat "$W/pid")" 2>/dev/null || true; rm -rf "$W"' EXIT
curl -fsSL --retry 3 --proto '=https' -o "$W/$IMAGE" "$BASE/$IMAGE"
curl -fsSL --retry 3 --proto '=https' -o "$W/$SUMS" "$BASE/$SUMS"
(cd "$W" && grep -E "^[0-9a-f]+ [ *]$IMAGE\$" "$SUMS" | "$SUM" -c -)
qemu-img create -q -f qcow2 -F qcow2 -b "$W/$IMAGE" "$W/disk.qcow2" 20G
ssh-keygen -q -t ed25519 -N '' -f "$W/key" # for this machine only, gone with it
printf '#cloud-config\nssh_authorized_keys: ["%s"]\ndisable_root: false\n' "$(cat "$W/key.pub")" > "$W/user-data"
cloud-localds "$W/seed.img" "$W/user-data"
qemu-system-x86_64 -enable-kvm -cpu host -smp 2 -m 6144 -display none -daemonize -pidfile "$W/pid" -serial "file:$W/console.log" \
  -drive "file=$W/disk.qcow2,if=virtio" -drive "file=$W/seed.img,if=virtio,format=raw" \
  -netdev user,id=net,hostfwd=tcp:127.0.0.1:2222-:22 -device virtio-net-pci,netdev=net
opts=(-i "$W/key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5)
vm() { ssh "${opts[@]}" -p 2222 root@127.0.0.1 "$@"; }
for _ in $(seq 90); do vm true 2>/dev/null && break; sleep 4; done
vm true || { tail -40 "$W/console.log" >&2; echo "check-linux-vm: the machine did not come up" >&2; exit 1; }
vm 'cloud-init status --wait > /dev/null || true; mkdir -p /root/check'
scp "${opts[@]}" -P 2222 "$DEB" "$HERE/check-linux.sh" "$HERE/demo-run.mjs" "$HERE/installed-app.mjs" "$HERE/stand-in-pi" "$HERE/probe.c" "$HERE/routes.sh" root@127.0.0.1:/root/check/
run="FACTORY_TEST_THROWAWAY=1 FACTORY_LEAVE_INSTALLED=1 bash /root/check/check-linux.sh /root/check/$(basename "$DEB")"
code=0
vm "$run $COMMIT" || code=$?
for shot in window first-run; do
  scp "${opts[@]}" -P 2222 "root@127.0.0.1:/srv/check/$shot.png" "$OUT/$shot-$SYSTEM.png" 2>/dev/null || true
done
[ $code = 0 ] || exit $code
# A real restart of the machine, then once more.
boot=$(vm cat /proc/sys/kernel/random/boot_id)
vm systemctl reboot || true
for _ in $(seq 90); do
  sleep 4
  now=$(vm cat /proc/sys/kernel/random/boot_id 2>/dev/null) && [ "$now" != "$boot" ] && break
done
[ -n "${now:-}" ] && [ "$now" != "$boot" ] || { tail -40 "$W/console.log" >&2; echo "check-linux-vm: the machine did not come up again" >&2; exit 1; }
vm 'cloud-init status --wait > /dev/null || true'
vm "$run --after-reboot"
