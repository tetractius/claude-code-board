/**
 * Shared types for the board. This file must stay free of any imports so that
 * it can be pulled into the renderer (browser) as well as the main process.
 */

export type Kind = 'interactive' | 'background'

/**
 * Live sessions report `status` (idle/busy/waiting); background jobs report
 * `state` (working/blocked/done/failed/stopped). Claude Desktop sessions
 * publish no status heartbeat at all, hence `unknown`. `exited` is ours: a
 * transcript on disk with no process behind it. So is `continued`: a
 * background job whose conversation has since carried on in a copy of it.
 */
export type Status =
  | 'busy'
  | 'waiting'
  | 'idle'
  | 'active'
  | 'working'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'stopped'
  | 'exited'
  | 'continued'
  | 'unknown'

/**
 * `host` covers every non-terminal front end - the desktop app, the VS Code
 * extension, and anything Claude adds later. The specific one is in the label.
 */
export type WhereType = 'tty' | 'host' | 'headless' | 'background' | 'none'

export interface Where {
  type: WhereType
  label: string
}

/** Which source the `lastActivity` timestamp came from, weakest last. */
export type ActivitySource = 'status' | 'job' | 'transcript' | 'history' | 'started' | 'mtime'

export interface JobChild {
  id: string
  href: string
  kind: string
}

export interface BoardSession {
  /** `sessionId` is NOT unique across processes - always key on this instead. */
  key: string
  sessionId: string
  /** What to pass to `claude --resume`; differs from sessionId after a fork. */
  resumeSessionId: string
  jobId?: string
  pid?: number
  kind: Kind
  cwd: string
  where: Where
  entrypoint?: string
  /**
   * The pid of an interactive session parked on this background job - i.e. the
   * terminal the job is actually visible in, if there is one.
   */
  attachedPid?: number
  title: string
  nameSource?: string
  isFork: boolean
  forkParentSessionId?: string
  status: Status
  /** A background job's own last outcome, kept even when `status` is live. */
  jobState?: string
  /**
   * The copy this background job's conversation carried on in, after the job
   * last changed. Claude still lists the job, as blocked or working, but it is
   * the copy that is in use - so the job is shown as `continued`.
   */
  continuedIn?: { sessionId: string; title: string }
  /** The job created its own git worktree, which a plain `rm` would strand. */
  isolated?: boolean
  /**
   * Started by `claude -p` - a scripted or scheduled run that printed its
   * answer and exited. Claude marks these with `entrypoint: "sdk-cli"`.
   */
  headless: boolean
  /** The slash command it was launched with, e.g. `/daily-standup`. */
  command?: string
  waitingFor?: string
  live: boolean
  /**
   * The process is stopped (Ctrl+Z) rather than running. It keeps its status
   * and its tty, so without this it looks like any other open session.
   */
  suspended: boolean
  /**
   * Claude saved a conversation for it, so `claude --resume` can open it.
   * A session that never got a prompt has none, and resuming it fails with
   * "No conversation found". So does one that ran with transcript persistence
   * off (see AGENTS.md), which exists on disk only as `projects/<slug>/<uuid>/`.
   */
  resumable: boolean
  /**
   * Tokens in the context window as of the last reply: the prompt side of the
   * last assistant message's usage, cache reads and writes included.
   */
  contextTokens?: number
  /** `contextTokens` as a share of `contextWindow`, 0-100. */
  contextPercent?: number
  /** The window it is measured against, from the model that wrote the last reply. */
  contextWindow?: number
  startedAt: number
  lastActivity: number
  lastActivitySource: ActivitySource
  lastPrompt?: string
  detail?: string
  needs?: string
  suggestedReply?: string
  children?: JobChild[]
  tokens?: number
  transcriptPath?: string
  /** The Claude version this process is actually running. */
  version?: string
  /**
   * The SSH host this session was scanned on, as configured in Settings; unset
   * for this machine. Set by the board after the remote scan, never by the
   * remote side, so a card always says where it came from.
   */
  host?: string
  /**
   * The client port of the SSH connection the session was started over, from
   * its `SSH_CONNECTION`. It names the local `ssh` process - and so the local
   * terminal tab - the session is sitting in. Remote Linux hosts only.
   */
  sshClientPort?: number
  /**
   * The process is running an older build than the one now installed, so it
   * will keep running the old code until it is restarted. This is the same
   * condition the CLI reports in-session as "Restart to update".
   */
  needsRestart: boolean
}

export interface ScanResult {
  sessions: BoardSession[]
  scannedAt: number
  /** The SSH host these sessions are on; unset for this machine. */
  host?: string
  /** Set when the claude binary could not be run; sessions will be empty. */
  error?: string
  claudeBin?: string
  claudeVersion?: string
}

export interface Note {
  text: string
  updatedAt: number
  /** Denormalised so a note still reads sensibly after the session is collected. */
  cwd?: string
  title?: string
}

export type NoteMap = Record<string, Note>

export interface BoardConfig {
  /** Override for the claude binary; empty means auto-detect. */
  claudeBin: string
  /** Safety-net rescan interval in ms (fs.watch is the primary trigger). */
  pollIntervalMs: number
  /** Max finished sessions to surface; 0 means no limit. */
  finishedLimit: number
  /** Linux terminal emulator used by "Open in Terminal". */
  terminalExec: string
  /**
   * Argument template for the Linux terminal. `{cmd}` is replaced with the
   * shell command to run. Most emulators accept the default.
   */
  terminalArgs: string[]
  /** Desktop notification when a session starts waiting or becomes blocked. */
  notify: boolean
  /** Desktop notification when a busy session finishes its turn. */
  notifyDone: boolean
  /**
   * Context window for a model the board does not recognise, in tokens. Claude's
   * own models are measured against their real window (see `contextWindowOf`),
   * and a session already past this one is assumed to be on a 1M-token window.
   */
  contextWindow: number
  /** A live session idle for longer than this many hours counts as dormant. */
  dormantHours: number
  /**
   * SSH hosts the board can show instead of this machine. Host names only, as
   * typed after `ssh`: user, port, keys and jump hosts belong in ~/.ssh/config.
   */
  remoteHosts: string[]
}

export const DEFAULT_CONFIG: BoardConfig = {
  claudeBin: '',
  pollIntervalMs: 5000,
  finishedLimit: 30,
  terminalExec: 'x-terminal-emulator',
  terminalArgs: ['-e', 'bash', '-lc', '{cmd}'],
  notify: true,
  notifyDone: true,
  contextWindow: 200_000,
  dormantHours: 24,
  remoteHosts: [],
}

/** Statuses that mean a human needs to do something. */
export const NEEDS_ATTENTION: ReadonlySet<Status> = new Set<Status>(['waiting', 'blocked'])

/** Statuses that mean the session is over. */
export const TERMINAL_STATUS: ReadonlySet<Status> = new Set<Status>([
  'done',
  'failed',
  'stopped',
  'exited',
  'continued',
])
