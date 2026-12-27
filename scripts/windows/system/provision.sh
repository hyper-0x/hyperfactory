# Runs as root inside the system being built on a GitHub machine, never on a person's computer. The packages are
# the newest Debian has on that day, with its security fixes; their signatures are checked as always.
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=5 -o APT::Update::Error-Mode=any update -q
apt-get -o Acquire::Retries=5 dist-upgrade -y -q
apt-get -o Acquire::Retries=5 install -y -q --no-install-recommends bubblewrap git python3-minimal xz-utils ca-certificates libatomic1
useradd -m -s /bin/bash factory
mkdir -p /opt/hyperfactory
# Nothing of the build machine goes along: no downloaded lists or packages, no logs, no identity of its own.
apt-get clean
find /var/lib/apt/lists /var/log -type f -delete
: > /etc/machine-id
