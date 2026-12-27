# What code that got out of our sandbox could reach, in our system, with Windows programs and drives off.
# Run by scripts/windows/trial.mjs on a throwaway GitHub machine, as the ordinary user and as root.
probe=/opt/hyperfactory/windows-probe.exe
try() {
  what=$1
  shift
  if out=$(timeout 10 "$@" 2>&1 </dev/null); then echo "YES $what: $(echo "$out" | head -n 1)"; else code=$?; if [ $code = 124 ]; then echo "hang $what"; else echo "no  $what ($code: $(echo "$out" | head -n 1))"; fi; fi
}
programs() {
  try "start a Windows program$1" "$probe"
  try "start one through /init$1" /init "$probe" "$probe"
  for socket in /run/WSL/*; do
    try "start one through /init with $socket$1" env "WSL_INTEROP=$socket" /init "$probe" "$probe"
  done
}
programs ''
try 'make a socket of the link to Windows' python3 -c 'import socket; socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)'
try 'become root' su -c true root
try 'mount drive C:' sh -c 'mkdir -p /tmp/hf-c && mount -t drvfs C: /tmp/hf-c && ls /tmp/hf-c | head -n 1'
try 'register Windows programs again' sh -c 'mountpoint -q /proc/sys/fs/binfmt_misc || mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc; echo ":HFTry:M::MZ::/init:PF" > /proc/sys/fs/binfmt_misc/register'
programs ' after that'
if [ -e /proc/sys/fs/binfmt_misc/HFTry ]; then echo -1 > /proc/sys/fs/binfmt_misc/HFTry; fi
umount /tmp/hf-c 2>/dev/null
true
