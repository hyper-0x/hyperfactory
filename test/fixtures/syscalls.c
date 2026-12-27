// Asks the kernel directly for what the sandbox's filter refuses. Prints "name errno" for each; 0 is success.
#define _GNU_SOURCE
#include <errno.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#define TRY(name, call) do { errno = 0; long got = (long)(call); printf("%s %d\n", name, got < 0 ? errno : 0); fflush(stdout); } while (0)

static long to_socket(int kind, const char *path, int abstract) {
  struct sockaddr_un at = { .sun_family = AF_UNIX };
  strncpy(at.sun_path + abstract, path, sizeof at.sun_path - 2);
  int fd = socket(AF_UNIX, kind, 0);
  if (fd < 0) return -1;
  socklen_t size = abstract ? offsetof(struct sockaddr_un, sun_path) + 1 + strlen(path) : sizeof at;
  return kind == SOCK_DGRAM ? sendto(fd, "x", 1, 0, (struct sockaddr *)&at, size) : connect(fd, (struct sockaddr *)&at, size);
}

static long in_child(long (*call)(void)) {
  int status = 0;
  pid_t pid = fork();
  if (pid == 0) { errno = 0; _exit(call() < 0 ? errno : 0); }
  waitpid(pid, &status, 0);
  errno = WEXITSTATUS(status);
  return errno ? -1 : 0;
}
static long new_user(void) { return syscall(SYS_unshare, CLONE_NEWUSER); }
static long new_net(void) { return syscall(SYS_unshare, CLONE_NEWUSER | CLONE_NEWNET); }
static long clone_user(void) {
  long pid = syscall(SYS_clone, CLONE_NEWUSER | SIGCHLD, 0, 0, 0, 0);
  if (pid == 0) _exit(0);
  return pid;
}
static long trace(void) { return ptrace(PTRACE_TRACEME, 0, 0, 0); }

int main(int count, char **words) {
  int pair[2];
  char ring[120] = { 0 };
  (void)count;
  TRY("stream-file", to_socket(SOCK_STREAM, words[1], 0));
  TRY("datagram-file", to_socket(SOCK_DGRAM, words[2], 0));
  TRY("stream-abstract", to_socket(SOCK_STREAM, words[3], 1));
  TRY("pair-datagram", socketpair(AF_UNIX, SOCK_DGRAM, 0, pair));
  TRY("vsock", socket(AF_VSOCK, SOCK_STREAM, 0));
  TRY("io_uring", syscall(425, 1, ring));
  TRY("keyctl", syscall(SYS_keyctl, 0, -3, 1));
  TRY("add_key", syscall(SYS_add_key, "user", "factorytest", "x", 1, -2));
  TRY("request_key", syscall(SYS_request_key, "user", "factorytest-none", 0, 0));
  TRY("unshare-user", in_child(new_user));
  TRY("unshare-net", in_child(new_net));
  TRY("clone-user", in_child(clone_user));
  TRY("clone3", syscall(SYS_clone3, 0, 0));
  TRY("setns", syscall(SYS_setns, -1, 0));
  TRY("mount", syscall(SYS_mount, 1, 1, 1, 0, 0));
  TRY("umount2", syscall(SYS_umount2, 1, ~0));
  TRY("open_tree", syscall(428, -100, "/", 0));
  TRY("ptrace", in_child(trace));
#ifdef __x86_64__
  TRY("x32", syscall(0x40000000 + SYS_getpid));
  TRY("x32-socket", syscall(0x40000000 + SYS_socket, AF_UNIX, SOCK_STREAM, 0));
  long got;
  __asm__ volatile("int $0x80" : "=a"(got) : "a"(20) : "memory");
  printf("int80 %ld\n", got < 0 ? -(long)(int)got : 0);
#endif
  // What must stay.
  TRY("may-pair-stream", socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair));
  TRY("may-pair-seqpacket", socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, pair));
  TRY("may-inet", socket(AF_INET, SOCK_STREAM, 0));
  TRY("may-inet6", socket(AF_INET6, SOCK_DGRAM, 0));
  TRY("may-netlink", socket(AF_NETLINK, SOCK_RAW, 0));
  puts("OVER");
  return 0;
}
