import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RemoteError, RemoteHost, isValidHost, tagRemote } from '../core/remote.ts'
import { NODE_RELEASE, PRIVATE_NODE_DIR, installNode, planNodeInstall } from '../core/remoteNode.ts'
import { adoptLoginShellPath } from '../core/shellPath.ts'
import type { ScanResult } from '../core/types.ts'

/**
 * The SSH connections behind the board's host tabs, and which tab is in front.
 *
 * Every host in Settings gets one long-lived connection (see core/remote.ts),
 * opened on its first scan and kept while the board runs, so switching tabs
 * never connects and uploads all over again - over a proxy that takes a
 * while. A host taken out of Settings is hung up on, which ends its remote
 * scanner; quitting the board ends them all.
 */

/** Built by scripts/build-remote.mjs into out/remote, next to this file's out/main. */
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../remote/board-remote.mjs')

let script: Promise<Buffer> | null = null
function loadScript(): Promise<Buffer> {
  script ??= readFile(SCRIPT).catch(() => {
    script = null
    throw new Error(`The remote scanner is missing (${SCRIPT}). Run \`npm run build:remote\`.`)
  })
  return script
}

let active = ''
let configured: readonly string[] = []
const remotes = new Map<string, RemoteHost>()
/** The claude binary each host's scan found, for resume commands run there. */
const claudeBins = new Map<string, string>()

/** The tab in front; '' is this machine. It is retried soonest when it fails. */
export function activeHost(): string {
  return active
}

export function setActiveHost(host: string): void {
  if (host && !configured.includes(host)) throw new Error(`${host} is not one of the hosts in Settings.`)
  active = host
}

/** The hosts in Settings, which are the only ones that ever reach ssh. */
export function configuredHosts(): readonly string[] {
  return configured
}

/** Follow Settings: hang up on any host no longer in it. */
export function setConfiguredHosts(hosts: readonly string[]): void {
  configured = hosts.filter(isValidHost)
  for (const [host, remote] of remotes) {
    if (configured.includes(host)) continue
    remote.close()
    remotes.delete(host)
    claudeBins.delete(host)
  }
  if (active && !configured.includes(active)) active = ''
}

/*
 * Every ssh waits for the login shell's PATH: ssh hands its PATH to the
 * host's ProxyCommand, and the bare one launchd gives an app opened from the
 * Dock lacks the helpers those run. The first scans start as the window
 * opens, which can be before the shell has answered; without this, a host
 * behind a ProxyCommand failed its first scan and waited out a retry.
 */
async function remoteFor(host: string): Promise<RemoteHost> {
  if (!configured.includes(host)) throw new Error(`${host} is not one of the hosts in Settings.`)
  await adoptLoginShellPath()
  let remote = remotes.get(host)
  if (!remote) {
    remote = new RemoteHost(host, { script: await loadScript() })
    remotes.set(host, remote)
  }
  return remote
}

/**
 * A scan of `host`, tagged with it. Never throws: an unreachable host is a
 * board with an error banner saying why, like a local scan that failed.
 */
export async function scanHost(
  host: string,
  opts: { finishedLimit: number; contextWindow: number },
): Promise<ScanResult> {
  try {
    const result = await (await remoteFor(host)).scan(opts)
    if (result.claudeBin) claudeBins.set(host, result.claudeBin)
    return tagRemote(result, host)
  } catch (err) {
    return { sessions: [], scannedAt: Date.now(), host, error: (err as Error).message }
  }
}

export function remoteClaudeBin(host: string): string | undefined {
  return claudeBins.get(host)
}

/** Stop a session on a host; the identity check runs over there. */
export async function stopRemote(host: string, pid: number, tty: string | null): Promise<boolean> {
  return (await remoteFor(host)).stop(pid, tty)
}

export interface HostTest {
  ok: boolean
  text: string
  /** It failed only for want of Node, and the board can install its own. */
  canInstall?: boolean
}

/**
 * The Settings test, which a host must pass to be added: connect, scan once,
 * and say what is there. Uses its own connection, so it never disturbs the
 * board. A host with no usable Node is asked what it is, so the answer can
 * say whether the board can install its own and which build that would be.
 */
export async function testHost(host: string): Promise<HostTest> {
  if (!isValidHost(host)) return { ok: false, text: `Not a host name: ${host}` }
  await adoptLoginShellPath()
  const remote = new RemoteHost(host, { script: await loadScript() })
  try {
    const hello = await remote.connect()
    const result = await remote.scan({ finishedLimit: 1 })
    const claude = result.claudeVersion ? `, Claude ${result.claudeVersion.split(' ')[0]}` : ''
    const live = result.sessions.filter((s) => s.live).length
    const summary = `Connected: Node ${hello.node} on ${hello.platform}${claude}, ${live} live session${live === 1 ? '' : 's'}.`
    return result.error ? { ok: false, text: `${summary} But: ${result.error}` } : { ok: true, text: summary }
  } catch (err) {
    const reason = err instanceof RemoteError ? err.reason : undefined
    if (reason !== 'no-node' && reason !== 'old-node') return { ok: false, text: (err as Error).message }
    const missing = reason === 'old-node' ? 'Its Node is older than 18.' : 'It has no Node.js 18 or newer.'
    try {
      const plan = await planNodeInstall(host)
      if ('unsupported' in plan) return { ok: false, text: `${host}: ${missing} ${plan.unsupported}` }
      return {
        ok: false,
        canInstall: true,
        text:
          `${host}: ${missing} The board can install its own: Node ${NODE_RELEASE.version} for ` +
          `${plan.platform} (about 55 MB), kept in ~/${PRIVATE_NODE_DIR} and used only by the ` +
          'board - never put on PATH, nothing else on the host touched.',
      }
    } catch (probeErr) {
      return { ok: false, text: (probeErr as Error).message }
    }
  } finally {
    remote.close()
  }
}

/** Install the board's own Node on a host; resolves with what was done. */
export async function installRemoteNode(host: string): Promise<string> {
  if (!isValidHost(host)) throw new Error(`Not a host name: ${host}`)
  await adoptLoginShellPath()
  const summary = await installNode(host)
  // A connection that failed for want of Node retries with the new one.
  remotes.get(host)?.close()
  remotes.delete(host)
  return summary
}

export function closeAll(): void {
  for (const remote of remotes.values()) remote.close()
  remotes.clear()
}
