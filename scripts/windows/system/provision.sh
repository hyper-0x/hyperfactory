# Runs as root inside the system being built on a GitHub machine, never on a person's computer. The packages are
# the newest Debian has on that day, with its security fixes; their signatures are checked as always.
set -e
export DEBIAN_FRONTEND=noninteractive
# A mirror that stalls is given up on and asked again, not waited for.
printf '%s\n' 'Acquire::http::Timeout "30";' 'Acquire::https::Timeout "30";' 'Acquire::Retries "5";' > /etc/apt/apt.conf.d/99build
apt-get -o APT::Update::Error-Mode=any update -q
apt-get dist-upgrade -y -q
apt-get install -y -q --no-install-recommends bubblewrap git python3-minimal xz-utils ca-certificates libatomic1
useradd -m -s /bin/bash factory
mkdir -p /opt/hyperfactory
# Nothing of the build machine goes along: no downloaded lists or packages, no logs, no identity of its own.
rm /etc/apt/apt.conf.d/99build
apt-get clean
find /var/lib/apt/lists /var/log -type f -delete
: > /etc/machine-id
