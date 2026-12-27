#!/bin/sh
# For check-linux.sh, as an ordinary user: ways to get a user namespace with rights through our script.
#   routes.sh <folder with probe and probe.so>
B=/usr/lib/hyperfactory/bwrap
echo "control: $("$1/probe")"
echo "preload: $(LD_PRELOAD="$1/probe.so" "$B" --version 2>/dev/null | grep -m1 -E 'GOT|REFUSED')"
echo "bound over: $("$B" --unshare-user --bind / / --bind "$1/probe" /usr/bin/bwrap -- /usr/bin/bwrap 2>&1 | tail -1)"
