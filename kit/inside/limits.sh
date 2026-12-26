# For a disposable machine only. Runs as root. Do limits that Linux itself has hold in here?
# It uses at most 600 MB of memory and 200 MB of disk, and removes what it made.
set -u
eat='import sys; x = b"x" * (600 << 20); print("got it all")'

if mkdir /sys/fs/cgroup/hf-trial 2>/dev/null; then
  echo +memory > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null
  if echo 256M > /sys/fs/cgroup/hf-trial/memory.max 2>/dev/null; then
    echo 0 > /sys/fs/cgroup/hf-trial/memory.swap.max 2>/dev/null
    sh -c 'echo $$ > /sys/fs/cgroup/hf-trial/cgroup.procs && exec python3 -c "$0"' "$eat" >/dev/null 2>&1
    echo "memory, group limit of 256 MB, a program asking 600 MB: exit $? ($(grep -m1 '^oom_kill ' /sys/fs/cgroup/hf-trial/memory.events))"
  else
    echo 'memory, group limit: not available'
  fi
  sleep 1; rmdir /sys/fs/cgroup/hf-trial
else
  echo 'memory, group limit: not available'
fi
prlimit --as=268435456 python3 -c "$eat" >/dev/null 2>&1
echo "memory, limit per program of 256 MB, asking 600 MB: exit $?"

cd /var/tmp
mkdir -p hf-small
truncate -s 100M hf-small.img
if mkfs.ext4 -q -F hf-small.img && mount -o loop hf-small.img hf-small; then
  dd if=/dev/zero of=hf-small/x bs=1M count=200 2>/dev/null
  echo "disk, a space of 100 MB given 200 MB: exit $?, holds $(du -m hf-small/x | cut -f1) MB"
  umount hf-small
else
  echo 'disk, a space of fixed size: not available'
fi
rm -rf hf-small hf-small.img
