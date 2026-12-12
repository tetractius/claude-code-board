import { app, BrowserWindow, ipcMain, Notification, shell } from 'electron'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scan } from '../core/scanner.ts'
import { loadNotes, setNote, flushNotes } from '../core/notes.ts'
import { loadConfig, saveConfig } from '../core/config.ts'
import {
  buildResumeCommand,
  buildRemoteResumeCommand,
  buildDeletePanel,
  buildBulkDeletePanel,
} from '../core/commands.ts'
import { focusRemoteSession } from '../core/sshTerminal.ts'
import { openInTerminal, focusTty } from '../core/terminal.ts'
import { stopSession } from '../core/stop.ts'
import { resetClaudeBin } from '../core/claudeCli.ts'
import { adoptLoginShellPath } from '../core/shellPath.ts'
import { setSshLauncher } from '../core/remote.ts'
import {
  attentionSummary,
  newlyFinished,
  settleFinished,
  type PendingFinishes,
  newlyNeedingAttention,
  snapshot,
  type StatusSnapshot,
} from '../core/attention.ts'
import { hooksInstalled, installHooks, uninstallHooks } from '../core/hooks.ts'
import { NEEDS_ATTENTION, type BoardConfig, type BoardSession, type ScanResult } from '../core/types.ts'
import { CHANNELS } from './ipc.ts'
import { watchClaudeState } from './watcher.ts'
import {
  activeHost,
  closeAll,
  configuredHosts,
  remoteClaudeBin,
  scanHost,
  setActiveHost,
  setConfiguredHosts,
  stopRemote,
  testHost,
  installRemoteNode,
} from './hosts.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * Must run before `ready`. In a packaged build the name also comes from the
 * bundle, but this is what fixes the menu bar and the app switcher when
 * running from source, where the host binary is Electron's own.
 */
app.setName('Claude Code Board')

/**
 * The helper every ssh is started through on macOS, so that macOS's local
 * network privacy judges ssh on its own and not as the board (see
 * native/disclaim.c). Packaged, it sits next to the app's executable; from
 * source, `npm run build` puts it in out/native. Without it ssh still runs,
 * as before, and a host on a private address can fail with "No route to host".
 */
function sshLauncher(): string | undefined {
  if (process.platform !== 'darwin') return undefined
  const path = app.isPackaged
    ? join(dirname(process.execPath), 'claude-board-disclaim')
    : join(__dirname, '../native/disclaim')
  if (existsSync(path)) return path
  console.warn(`[board] ${path} is missing: ssh runs as the board, which macOS may keep off the local network.`)
  return undefined
}

/** Bundled next to the built output in production, at the repo root in dev. */
const ICON_PNG = app.isPackaged
  ? join(process.resourcesPath, 'icon.png')
  : join(__dirname, '../../build/icon.png')

let win: BrowserWindow | null = null
let pollTimer: NodeJS.Timeout | null = null
let stopWatching: (() => void) | null = null
/** Held until dismissed: a garbage-collected Notification drops its click handler. */
const shown = new Set<Notification>()

/*
 * One board per host, '' being this machine. Every host in Settings is scanned
 * all the time, not just the tab in front, so switching tabs shows a board at
 * once instead of reconnecting - and a session on another machine that starts
 * waiting on you still says so.
 */
const boards = new Map<string, ScanResult>()

/**
 * Per host: statuses at its last pushed scan, to notify on transitions only,
 * and finished sessions held until they have stayed idle (`settleFinished`).
 * Kept apart so that one host's scan never reads as another's changes.
 */
const attention = new Map<string, { last: StatusSnapshot | null; pending: PendingFinishes }>()

/**
 * A host in the background that cannot be reached is retried less and less
 * often, up to every five minutes, rather than an ssh every few seconds. The
 * tab in front is retried at every poll, since someone is looking at it.
 */
const backoff = new Map<string, { failures: number; until: number }>()
const RETRY_BASE_MS = 10_000
const RETRY_MAX_MS = 5 * 60_000

function allHosts(): string[] {
  return ['', ...configuredHosts()]
}

async function runScan(host: string): Promise<ScanResult> {
  const config = await loadConfig()
  if (host) {
    return scanHost(host, {
      finishedLimit: config.finishedLimit,
      contextWindow: config.contextWindow,
    })
  }
  return scan({
    claudeBin: config.claudeBin,
    finishedLimit: config.finishedLimit,
    contextWindow: config.contextWindow,
  })
}

async function scanOnce(host: string): Promise<void> {
  try {
    const result = await runScan(host)
    // Taken out of Settings while this ran.
    if (!allHosts().includes(host)) return
    if (host && result.error && result.sessions.length === 0) {
      const failures = (backoff.get(host)?.failures ?? 0) + 1
      const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1))
      backoff.set(host, { failures, until: Date.now() + wait })
    } else {
      backoff.delete(host)
    }
    boards.set(host, result)
    win?.webContents.send(CHANNELS.sessionsPushed, result)
    await notifyAttention(host, result)
  } catch (err) {
    console.error(`[board] scan of ${host || 'this machine'} failed:`, err)
  }
}

/*
 * At most one scan per host at a time, and at most one more queued behind it:
 * watch events arrive in bursts, and a slow host can take longer than the poll
 * interval. The promise settles once a scan that started after the call has
 * landed, so a refresh can wait for fresh data rather than the one in flight.
 */
const inflight = new Map<string, Promise<void>>()
const queued = new Map<string, Promise<void>>()

function startScan(host: string): Promise<void> {
  const run = scanOnce(host).finally(() => inflight.delete(host))
  inflight.set(host, run)
  return run
}

function pushScan(host: string): Promise<void> {
  const running = inflight.get(host)
  if (!running) return startScan(host)
  let next = queued.get(host)
  if (!next) {
    next = running.then(() => {
      queued.delete(host)
      return startScan(host)
    })
    queued.set(host, next)
  }
  return next
}

/** A poll: every host that is due. */
function pollAll(): void {
  const now = Date.now()
  for (const host of allHosts()) {
    const wait = backoff.get(host)
    if (wait && host !== activeHost() && now < wait.until) continue
    void pushScan(host)
  }
}

/** Forget a host taken out of Settings, and close its connection. */
function followSettings(hosts: readonly string[]): void {
  setConfiguredHosts(hosts)
  for (const host of [...boards.keys(), ...attention.keys(), ...backoff.keys()]) {
    if (allHosts().includes(host)) continue
    boards.delete(host)
    attention.delete(host)
    backoff.delete(host)
  }
  updateBadge()
}

function showBoard(): void {
  if (!win) createWindow()
  else {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
}

/**
 * Clicking goes where the session is: its terminal when it has one, the board
 * otherwise - or when the terminal can no longer be found.
 */
function notify(s: BoardSession, body: string): void {
  // Name and what happened, nothing else: the path and the prompt are on the
  // card, one click away.
  // A remote session says where it is: the same title can be open on two machines.
  const n = new Notification({ title: s.host ? `${s.title} · ${s.host}` : s.title, body })
  shown.add(n)
  n.on('close', () => shown.delete(n))
  n.on('click', () => {
    shown.delete(n)
    // Back on the board, on the tab the session is on.
    const onBoard = () => {
      showBoard()
      win?.webContents.send(CHANNELS.showHost, s.host ?? '')
    }
    if (s.host) {
      void focusRemoteSession(s).then((app) => app || onBoard())
    } else if (s.where.type === 'tty' && process.platform === 'darwin') {
      focusTty(s.where.label).catch(onBoard)
    } else {
      onBoard()
    }
  })
  n.show()
}

/**
 * The Dock badge counts what is waiting on you right now, on every host,
 * whatever the notification settings - it is the glance that replaces opening
 * the board. It only shows on macOS, and on Linux under a Unity launcher: on
 * GNOME and KDE `setBadgeCount` does nothing and returns false. Nothing
 * depends on it, so there is no guard - the notifications still work there.
 */
function updateBadge(): void {
  let waiting = 0
  for (const board of boards.values()) {
    waiting += board.sessions.filter((s) => NEEDS_ATTENTION.has(s.status)).length
  }
  app.setBadgeCount(waiting)
}

async function notifyAttention(host: string, result: ScanResult): Promise<void> {
  // A failed scan returns no sessions; diffing against it would announce every
  // waiting session again once the next scan succeeds.
  if (result.sessions.length === 0 && result.error) return
  updateBadge()

  let state = attention.get(host)
  if (!state) attention.set(host, (state = { last: null, pending: new Map() }))
  const needing = newlyNeedingAttention(state.last, result.sessions)
  const finished = settleFinished(
    state.pending,
    newlyFinished(state.last, result.sessions),
    result.sessions,
    Date.now(),
  )
  state.last = snapshot(result.sessions)
  if (!Notification.isSupported()) return

  const config = await loadConfig()
  if (config.notify) for (const s of needing) notify(s, attentionSummary(s))
  if (config.notifyDone) {
    for (const s of finished) {
      notify(s, 'Finished')
    }
  }
}

function resumeCommandFor(s: BoardSession): string {
  return s.host
    ? buildRemoteResumeCommand(s, s.host, remoteClaudeBin(s.host))
    : buildResumeCommand(s)
}

async function startPolling(): Promise<void> {
  const { pollIntervalMs } = await loadConfig()
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = setInterval(pollAll, Math.max(1000, pollIntervalMs))
}

function registerIpc(): void {
  // A rescan of one host, resolving with its board once fresh data is in.
  ipcMain.handle(CHANNELS.scan, async (_e, host: string = activeHost()) => {
    if (!allHosts().includes(host)) throw new Error(`${host} is not one of the hosts in Settings.`)
    backoff.delete(host)
    await pushScan(host)
    return boards.get(host) ?? { sessions: [], scannedAt: 0, host: host || undefined }
  })
  // Every board scanned so far, for a window that opens after the scans began.
  ipcMain.handle(CHANNELS.boards, () => [...boards.values()])
  ipcMain.handle(CHANNELS.notesLoad, () => loadNotes())
  ipcMain.handle(CHANNELS.notesSet, (_e, sessionId: string, text: string, ctx) =>
    setNote(sessionId, text, ctx ?? {}),
  )
  ipcMain.handle(CHANNELS.configLoad, () => loadConfig())
  ipcMain.handle(CHANNELS.configSave, async (_e, patch: Partial<BoardConfig>) => {
    const next = await saveConfig(patch)
    // A changed binary path invalidates the cached lookup, and a changed
    // interval needs the timer rebuilt.
    resetClaudeBin()
    followSettings(next.remoteHosts)
    await startPolling()
    pollAll()
    return next
  })
  ipcMain.handle(CHANNELS.hostGet, () => activeHost())
  // The tab in front: rescanned now, and retried first if it cannot be reached.
  ipcMain.handle(CHANNELS.hostSet, (_e, host: string) => {
    setActiveHost(host)
    backoff.delete(host)
    void pushScan(host)
    return activeHost()
  })
  ipcMain.handle(CHANNELS.hostTest, (_e, host: string) => testHost(host))
  ipcMain.handle(CHANNELS.hostInstallNode, async (_e, host: string) => {
    const summary = await installRemoteNode(host)
    if (allHosts().includes(host)) {
      backoff.delete(host)
      void pushScan(host)
    }
    return summary
  })
  ipcMain.handle(CHANNELS.focusRemote, (_e, session: BoardSession) => focusRemoteSession(session))
  ipcMain.handle(CHANNELS.openRemote, (_e, session: BoardSession) => {
    if (!session.host) throw new Error('Not a remote session.')
    return openInTerminal(resumeCommandFor(session))
  })
  ipcMain.handle(CHANNELS.resumeCommand, (_e, session: BoardSession) => resumeCommandFor(session))
  // A remote session's panel is wrapped to run on its host over ssh.
  ipcMain.handle(CHANNELS.deletePanel, (_e, session: BoardSession) => buildDeletePanel(session))
  ipcMain.handle(CHANNELS.bulkDeletePanel, (_e, sessions: BoardSession[]) =>
    buildBulkDeletePanel(sessions),
  )
  ipcMain.handle(CHANNELS.openTerminal, (_e, command: string) => openInTerminal(command))
  ipcMain.handle(CHANNELS.focusTty, (_e, tty: string) => focusTty(tty))
  ipcMain.handle(CHANNELS.hooksStatus, () => hooksInstalled())
  ipcMain.handle(CHANNELS.hooksInstall, async () => {
    await installHooks()
    void pushScan('')
  })
  ipcMain.handle(CHANNELS.hooksUninstall, async () => {
    await uninstallHooks()
    void pushScan('')
  })
  ipcMain.handle(CHANNELS.stopSession, async (_e, pid: number, tty: string | null, host?: string) => {
    if (!Number.isInteger(pid) || pid <= 1) throw new Error(`not a pid: ${pid}`)
    const stopped = host ? await stopRemote(host, pid, tty) : await stopSession(pid, tty)
    void pushScan(host ?? '')
    return stopped
  })
  ipcMain.handle(CHANNELS.openExternal, (_e, url: string) => {
    // Only ever hand http(s) links to the OS.
    if (!/^https?:\/\//i.test(url)) throw new Error('refusing to open a non-http url')
    return shell.openExternal(url)
  })
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 420,
    minHeight: 400,
    show: false,
    backgroundColor: '#08080a',
    title: 'Claude Code Board',
    icon: ICON_PNG,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // ESM preload scripts require the sandbox to be off; context isolation
      // still keeps the renderer off Node.
      sandbox: false,
    },
  })

  // Without this, a crash in the renderer just shows an empty window and says
  // nothing at all on the terminal.
  win.webContents.on('console-message', (...args: unknown[]) => {
    const first = args[0] as { message?: string; level?: string; lineNumber?: number }
    const message = typeof first === 'object' && first?.message ? first.message : args[1]
    console.log(`[renderer] ${message}`)
  })
  win.webContents.on('did-fail-load', (_e, code, description) => {
    console.error(`[renderer] failed to load (${code}): ${description}`)
  })
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[renderer] process gone:', details.reason)
  })

  win.once('ready-to-show', () => {
    win?.show()
    pollAll()
  })

  win.on('closed', () => {
    win = null
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

void app.whenReady().then(async () => {
  // Running from source, the Dock would otherwise show Electron's own icon.
  if (process.platform === 'darwin' && !app.isPackaged) {
    try {
      app.dock?.setIcon(ICON_PNG)
    } catch (err) {
      console.warn('[board] could not set dock icon:', (err as Error).message)
    }
  }

  // Before anything is spawned: launched from the Dock, the board has
  // launchd's bare PATH, which ssh would hand to every ProxyCommand. Every
  // ssh waits for this (main/hosts.ts); the local scan needs none of it.
  const pathReady = adoptLoginShellPath()
  setSshLauncher(sshLauncher())
  registerIpc()
  setConfiguredHosts((await loadConfig()).remoteHosts)
  createWindow()
  await pathReady
  // Local files changing say nothing about a remote host, which is polled.
  stopWatching = watchClaudeState(() => void pushScan(''))
  await startPolling()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', async (event) => {
  if (pollTimer) clearInterval(pollTimer)
  stopWatching?.()
  stopWatching = null
  closeAll()
  // Make sure a note typed a moment ago is not lost to the write debounce.
  event.preventDefault()
  await flushNotes()
  app.exit(0)
})
