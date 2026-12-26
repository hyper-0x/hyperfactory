# The trial's work inside the Linux system, one word per job. Runs as the ordinary user "factory".
set -u
trial=$HOME/trial
mkdir -p "$trial"
run() { env SERVICE=/opt/service node --disable-warning=ExperimentalWarning /opt/inside/trial.ts "$@"; }
commit() { git -c user.name=trial -c user.email=trial@example.invalid "$@"; }

case $1 in
  self-test | acts | work | sleep-check | crash) run "$@" ;;

  wake) touch "$(cat "$trial/sleep-stop-file")" ;;

  # How many mounts there are of a Windows drive, and of the Windows share with graphics drivers.
  settings)
    echo "Windows drives mounted: $(grep -cE ' /mnt/[a-z] ' /proc/mounts)"
    echo "Windows graphics share mounted: $(grep -c /usr/lib/wsl /proc/mounts)" ;;

  # As root, after the forced crash.
  crash-files)
    echo "new crash files inside the trial system: $(find /var /tmp /home /srv /opt -xdev -type f -newer /etc/wsl.conf \( -name core -o -name 'core.*' -o -path '*/crash/*' -o -path '*/coredump/*' \) | wc -l)" ;;

  # The project comes in as a git bundle on standard input.
  project-in)
    cat > "$trial/in.bundle"
    git bundle verify -q "$trial/in.bundle" >&2 && rm -rf "$trial/repo" && git clone -q "$trial/in.bundle" "$trial/repo" && echo ok ;;

  # Without git on Windows, the project is made here instead.
  project-make)
    rm -rf "$trial/repo"
    git init -q -b main "$trial/repo" && cp /opt/inside/project/* "$trial/repo/" && cd "$trial/repo" && git add -A && commit commit -qm first && echo ok ;;

  # A finished branch goes out on standard output: nothing else may be printed there.
  branch-out)
    cd "$trial/repo" && git checkout -q -B hf-result && echo done > result.txt && git add result.txt && commit commit -qm result >&2 && git bundle create -q - hf-result ;;
  tip) git -C "$trial/repo" rev-parse hf-result ;;

  # The bytes that came out are sent back and checked.
  verify)
    cat > "$trial/back.bundle"
    git -C "$trial/repo" bundle verify -q "$trial/back.bundle" >&2 && sha256sum "$trial/back.bundle" | cut -d' ' -f1 ;;

  # Our sandbox tests. Left out: the three whose comparison outside the sandbox uses the network or makes a
  # link-to-Windows socket. Those broke or hung WSL in earlier trials, or could.
  tests)
    cd /opt/service
    TMPDIR=/srv/factory-tests timeout -k 10 700 node --test --test-reporter=tap \
      --test-skip-pattern='network: no datagram' --test-skip-pattern='sockets of every kind' --test-skip-pattern="cannot reach the factory's own server" \
      test/sandbox-linux.test.ts test/hostile-check.test.ts test/sandbox.test.ts test/attacks-linux.test.ts test/hostile-worker.test.ts \
      test/engine.test.ts test/engine-steps.test.ts test/main.test.ts test/process.test.ts test/server.test.ts > "$trial/tests.log" 2>&1
    echo "exit $?"
    grep -E '^# (tests|pass|fail|cancelled|skipped) |^ *not ok ' "$trial/tests.log" | head -40 ;;

  *) echo "unknown job $1"; exit 2 ;;
esac
