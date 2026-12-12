/*
 * claude-board-disclaim: run a command as its own "responsible process".
 *
 *   claude-board-disclaim ssh -T devbox sh -s
 *
 * macOS (15 and later) asks before an app may reach the local network:
 * private addresses such as 10.x, 192.168.x, or a ZeroTier or Tailscale
 * interface. A process the board starts is judged as the board, so ssh to a
 * host on such an address failed with "No route to host" - while the same
 * ssh worked in a terminal, which has the permission. macOS did not even
 * list the board to be allowed. And the board is signed ad hoc, so each new
 * build would be a new app to allow again.
 *
 * Started through this, ssh is responsible for itself, as it is when run
 * from launchd, and needs no permission of the board's. The Claude desktop
 * app starts its ssh the same way.
 *
 * It starts the command with PATH searched, as `env` would, then waits,
 * passes on SIGTERM, SIGINT and SIGHUP, and exits as the command did -
 * signal included - so to whoever started it, it is the command.
 */
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

/* In libSystem since macOS 10.14; not in the public headers. */
extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attrs, int disclaim);

static pid_t child = 0;

static void pass_on(int sig) {
  if (child > 0) kill(child, sig);
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s command [argument ...]\n", argv[0]);
    return 64;
  }

  posix_spawnattr_t attrs;
  posix_spawnattr_init(&attrs);
  responsibility_spawnattrs_setdisclaim(&attrs, 1);

  /* Handlers first, so a signal that lands as the child starts is not lost. */
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = pass_on;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);

  int err = posix_spawnp(&child, argv[1], NULL, &attrs, &argv[1], environ);
  posix_spawnattr_destroy(&attrs);
  if (err != 0) {
    fprintf(stderr, "%s: %s\n", argv[1], strerror(err));
    return 127;
  }

  int status;
  while (waitpid(child, &status, 0) < 0) {
    /* EINTR from a signal passed on: keep waiting for the child. */
  }
  if (WIFSIGNALED(status)) {
    int sig = WTERMSIG(status);
    signal(sig, SIG_DFL);
    kill(getpid(), sig);
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
