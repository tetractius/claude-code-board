# Working on this repo

## Before cutting a release

**Write the changelog into the tag, not into a file.** The release body is
assembled by `.github/workflows/release.yml` as:

```
<the annotated tag's message>
---
.github/RELEASE_NOTES.md
```

So:

1. Bump `version` in `package.json`.
2. Add a row to the compatibility table at the top of `README.md` saying which
   Claude Code version this was built and tested against, and what it fixes.
3. Tag with the changelog as the message. **`--cleanup=verbatim` is required**:
   without it git treats every line starting with `#` as a comment and deletes
   it, which silently ate the heading from v0.1.3 and v0.1.4.

   ```bash
   git tag -a --cleanup=verbatim v0.1.5 -m "## Fixed in 0.1.5

   <what changed, and why it mattered>

   Built and tested against **Claude Code 2.1.NNN**."
   git push origin main v0.1.5
   ```

   Check it survived before pushing:

   ```bash
   git tag -l --format='%(contents)' v0.1.5 | head -1   # must show the heading
   ```

`.github/RELEASE_NOTES.md` is the **standing install guide only**. Do not put a
version number or a "fixed in X" section in it: it is reused by every release,
so v0.1.3 once shipped with v0.1.2's changelog.

To correct a release that is already out, re-annotate the tag
(`git tag -f -a vX -m "..."`), force-push it, and the workflow reruns and
rewrites the body.

## Claude Code moves under us

The board reads Claude's own on-disk state, which changes without notice. Two
versions have already broken it:

- **2.1.28x** stopped writing `~/.claude/sessions/<pid>.json` and stopped
  listing interactive sessions in `claude agents --json`.
- A session can have **no transcript at all**, so it exists on disk only as
  `projects/<slug>/<uuid>/`. Usually this is transcript persistence being off
  because the shell carried `CLAUDE_CODE_CHILD_SESSION` — Claude says so in the
  session. Never assume a live session has a transcript.

When something "stops working", check what Claude writes now before changing
board code — `ls -lt ~/.claude/projects/*/`, `ls ~/.claude/sessions/`,
`claude agents --json --all | head`. Then record the finding in the README
compatibility table.

Prefer sources that survive version changes: `ps` (pid, tty, `--resume <uuid>`),
`/proc` or `lsof` for cwd, and the transcript itself. Treat anything under
`~/.claude` as liable to move.

## Platform

`src/core` is plain Node with no Electron imports, so the same scanner can back
a server later. Anything macOS-only — AppleScript for terminal titles and for
focusing a window — must be guarded with `process.platform` and degrade to a
board that still works, never to a crash.

## Remote hosts

`src/remote/serve.ts`, and everything it imports from `src/core`, is bundled
by `scripts/build-remote.mjs` into one file. That file is uploaded to remote
hosts and run there with **their** Node, which may be as old as 18. So:

- `src/core` stays dependency-free, and uses no API newer than Node 18.
  esbuild lowers syntax for the `node18` target, but it does not polyfill APIs.
- Anything local to this screen goes behind a `ScanOptions` flag that the
  remote turns off, as `terminalTitles` does. The terminal-title lookup goes
  through AppleScript, which would prompt for permission on the remote's GUI.
- The remote never says which host it is. Main tags every remote scan
  (`tagRemote`), so a card's `host` always comes from the board's own Settings.

Start ssh only through `spawnSsh` in `src/core/remote.ts`, and from main only
after `adoptLoginShellPath()` (`src/main/hosts.ts` does both). On macOS main
points `spawnSsh` at `claude-board-disclaim` (`native/disclaim.c`, built by
`npm run build:native` into `out/native`, packaged into `Contents/MacOS`). It
makes ssh its own responsible process: started directly, ssh is judged as the
board by Local Network privacy, and a host on a private address fails with "No
route to host". The board is signed ad hoc, so macOS would treat every build as
a new app to allow, and in practice never offered to allow it at all. Test with
`release/mac-*/…app` opened through `open`, not a build run from a terminal: a
terminal's own permission and PATH hide both problems.

A host without Node gets the board's own, pinned in `src/core/remoteNode.ts`
(`NODE_RELEASE`). To move to a newer Node, change `version` and all four
`sha256` values together, copying them from that release's
`https://nodejs.org/dist/<version>/SHASUMS256.txt` (the `.tar.gz` lines).
Never compute them from a download: the point of pinning is that the board
does not trust the server the file came from.

`npm test` exercises the whole path with a stand-in `ssh` (`test-remote.ts`),
including the Node install against a stand-in nodejs.org.
For a real host, the Settings **Test** button connects once, scans, and
reports what it found.

## Checks

`npm run smoke` prints the scan as a table; it is the fastest way to see what
the board will show. Generated delete scripts are destructive, so test them with
`rm` replaced by `echo` rather than running them.
