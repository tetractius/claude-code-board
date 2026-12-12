import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * A GUI app on macOS inherits launchd's PATH, `/usr/bin:/bin:/usr/sbin:/sbin`,
 * not the one the user's terminal has. Everything the board spawns inherits
 * that in turn, so ssh's ProxyCommands do too. A ProxyCommand that runs a
 * helper from /usr/local/bin or /opt/homebrew/bin (an SSM or IAP tunnel, a
 * cloud CLI) then fails inside the board while `ssh host` works in a terminal.
 *
 * So before anything is spawned, take PATH from the user's login shell, the
 * same way a terminal would get it, and keep what was inherited after it.
 */

const MARK = '__CLAUDE_BOARD_PATH__'

/** Where tools usually live, for when the shell could not be asked. */
function fallbackDirs(): string[] {
  return ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')]
}

/** Join PATH lists, keeping the first occurrence of each directory. */
export function mergePath(...lists: (string | string[] | undefined)[]): string {
  const seen = new Set<string>()
  for (const list of lists) {
    const dirs = Array.isArray(list) ? list : (list ?? '').split(':')
    for (const dir of dirs) if (dir) seen.add(dir)
  }
  return [...seen].join(':')
}

/** The PATH an interactive login shell ends up with, or '' if it would not say. */
export function loginShellPath(shell = process.env.SHELL || '/bin/sh', timeoutMs = 5_000): Promise<string> {
  // Markers, because an interactive shell's rc files may print anything.
  const command = `printf '%s%s%s' '${MARK}' "$PATH" '${MARK}'`
  return new Promise((resolve) => {
    execFile(shell, ['-ilc', command], { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout) => {
      const found = !err && stdout.split(MARK)
      resolve(found && found.length >= 3 ? found[1].trim() : '')
    })
  })
}

let adopted: Promise<void> | undefined

/**
 * Put the login shell's PATH into process.env, ahead of the inherited one.
 * Asks the shell once: every later call waits on that same answer, so
 * anything about to start ssh can await it and never run before it lands.
 * Never throws: at worst the board keeps what it was started with, plus the
 * usual install locations.
 */
export function adoptLoginShellPath(): Promise<void> {
  adopted ??= (async () => {
    if (process.platform === 'win32') return
    const shellPath = await loginShellPath()
    process.env.PATH = mergePath(shellPath, process.env.PATH, fallbackDirs())
  })()
  return adopted
}
