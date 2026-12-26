set +e
uname -r; command -v bwrap || echo "bwrap: not on the image"; sysctl kernel.apparmor_restrict_unprivileged_userns kernel.unprivileged_userns_clone user.max_user_namespaces 2>&1; cat /sys/kernel/security/lsm; echo
ls /etc/apparmor.d | grep -iE 'bwrap|userns|flatpak'
command -v bwrap >/dev/null || { sudo apt-get install -y -q bubblewrap 2>&1 | tail -2; }
bwrap --version; ls -l "$(command -v bwrap)"
echo "== as it comes"; bwrap --ro-bind / / --unshare-all true; echo "exit $?"
echo "== with only bwrap allowed by a small AppArmor profile"
printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap-probe >/dev/null; sudo apparmor_parser -r /etc/apparmor.d/bwrap-probe; echo "profile $?"
bwrap --ro-bind / / --unshare-all true; echo "exit $?"
W=$HOME/work-copy; mkdir -p $W $HOME/.ssh; echo secret > $HOME/.ssh/id; echo tok > $HOME/.netrc; cd $W; git init -q; echo '{"scripts":{"test":"node --test"}}' > package.json; echo "require('node:test')('a',()=>{require('node:assert').equal(String(require('child_process').execFileSync('git',['rev-parse','--is-inside-work-tree'])).trim(),'true')})" > a.test.js
python3 - <<'P' & 
import socket,os,time
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind(('127.0.0.1',4555)); s.listen()
u=socket.socket(socket.AF_UNIX); p=os.path.expanduser('~/own.sock'); u.bind(p); u.listen(); a=socket.socket(socket.AF_UNIX); a.bind('\0probe'); a.listen(); time.sleep(100)
P
sleep 1
B="bwrap --unshare-all --die-with-parent --new-session --ro-bind / / --dev /dev --proc /proc --tmpfs /run --tmpfs /tmp --tmpfs $HOME/.ssh --ro-bind /dev/null $HOME/.netrc --bind $W $W --chdir $W --"
t(){ echo "-- $1"; shift; $B "$@" 2>&1 | tail -4; echo "   exit ${PIPESTATUS[0]}"; }
t "npm test" npm test
t "write outside" sh -c "echo x > $HOME/x"
t "write inside" sh -c "echo x > in && cat in"
t "secret folder" sh -c "ls -A $HOME/.ssh | wc -l"
t "secret file" sh -c "wc -c < $HOME/.netrc"
t "loopback tcp" python3 -c "import socket;socket.create_connection(('127.0.0.1',4555),2)"
t "internet" python3 -c "import socket;socket.create_connection(('1.1.1.1',443),2)"
t "unix socket by path (expected reachable without seccomp)" python3 -c "import socket,os;s=socket.socket(socket.AF_UNIX);s.connect(os.path.expanduser('~/own.sock'));print('REACHED')"
t "abstract unix socket" python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('\0probe');print('REACHED')"
t "processes seen" sh -c "ls /proc | grep -c '^[0-9]'"
t "move the copy" sh -c "mv $W $W-2"
t "hard link out" sh -c "ln $HOME/.bashrc ./link"
t "keyring" sh -c "cat /proc/keys | wc -l"
echo "-- a detached process is gone afterwards"; $B sh -c 'setsid sleep 77 >/dev/null 2>&1 & sleep 0.3; echo started'; sleep 0.5; pgrep -af 'sleep 77' || echo gone
echo "-- killed from outside"; $B sh -c 'setsid sleep 78 & sleep 78' & P=$!; sleep 1; kill -9 $P; sleep 0.5; pgrep -af 'sleep 78' || echo gone
