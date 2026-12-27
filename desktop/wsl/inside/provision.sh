# Sets up our Linux system on Windows: packages, its user and folders.
# Runs once, as root, inside our own new system only.
set -e
export DEBIAN_FRONTEND=noninteractive
# Debian's own archive as it was on one day, so that every set-up gets the same packages. Signatures are
# checked as always; "check-valid-until=no" only accepts that the day is in the past.
day=20261220T000000Z
from="[check-valid-until=no] http://snapshot.debian.org/archive"
rm -rf /etc/apt/sources.list /etc/apt/sources.list.d/*
printf '%s\n' "deb $from/debian/$day trixie main" "deb $from/debian/$day trixie-updates main" \
  "deb $from/debian-security/$day trixie-security main" > /etc/apt/sources.list
apt-get -o Acquire::Retries=5 -o APT::Update::Error-Mode=any update -q
apt-get -o Acquire::Retries=5 install -y -q --no-install-recommends bubblewrap git python3-minimal xz-utils ca-certificates libatomic1
id factory >/dev/null 2>&1 || useradd -m -s /bin/bash factory
mkdir -p /opt/hyperfactory
