// For check-linux.sh: says whether it can make a user namespace and use rights in it. As a program, and, built
// with -DPRELOAD -shared, as a library that does the same inside whatever it is loaded into.
#define _GNU_SOURCE
#include <sched.h>
#include <stdio.h>
#include <sys/mount.h>

static void probe(void) {
  int got = unshare(CLONE_NEWUSER | CLONE_NEWNS) == 0 && mount("x", "/tmp", "tmpfs", 0, NULL) == 0;
  puts(got ? "GOT-RIGHTS" : "REFUSED");
  fflush(stdout);
}

#ifdef PRELOAD
__attribute__((constructor)) static void loaded(void) { probe(); }
#else
int main(void) { probe(); return 0; }
#endif
