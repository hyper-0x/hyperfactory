// /usr/lib/hyperfactory/bwrap: the path our AppArmor profile is attached to. It only starts the system's own
// bubblewrap, which keeps getting the system's security updates. Linked statically and dropping what steers the
// loader, so that whoever starts it cannot put code of theirs into a process that has the profile's rights.
#include <stdio.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

int main(int argc, char **argv) {
  (void)argc;
  char **to = environ;
  for (char **from = environ; *from; from++)
    if (strncmp(*from, "LD_", 3) != 0 && strncmp(*from, "GLIBC_TUNABLES=", 15) != 0) *to++ = *from;
  *to = NULL;
  execv("/usr/bin/bwrap", argv);
  perror("/usr/bin/bwrap");
  return 127;
}
