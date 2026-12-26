set -e; export DEBIAN_FRONTEND=noninteractive; cd "$1"
apt-get update -qq; apt-get install -y -qq --no-install-recommends bubblewrap git python3-minimal xz-utils ca-certificates libatomic1 >/dev/null 2>&1; bwrap --version
tar -xJf node.tar.xz -C /usr/local --strip-components=1; node --version
useradd -m -s /bin/bash factory; cp -r probe/service /opt/service; cp probe/wsl-trial.ts /opt/; cp probe/wsl-acts.js brought.exe /home/factory/
chown -R factory: /opt/service /home/factory; du -sxm / 2>/dev/null | cut -f1 | sed 's/$/ MB installed/'
printf '[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n[boot]\nsystemd=false\n[user]\ndefault=factory\n' > /etc/wsl.conf
