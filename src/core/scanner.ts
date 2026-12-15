import { basename } from 'node:path'
import { listAgents, resolveClaudeBin, type AgentEntry } from './claudeCli.ts'
import {
  discoverLiveSessions,
  readAllRegistry,
  readRegistry,
  type RegistryEntry,
} from './registry.ts'
import { readJobState, type JobState } from './jobs.ts'
import { buildTranscriptIndex, readTranscriptMeta, pruneTranscriptCache } from './transcripts.ts'
import { buildHistoryIndex } from './history.ts'
import {
  buildProcIndex,
  isClaudeProcess,
  isForeground,
  isSuspended,
  terminalOf,
  type ProcInfo,
} from './ps.ts'
import { resolveActivity } from './activity.ts'
import { readTerminalTitles } from './terminal.ts'
import { readHookStatus } from './hooks.ts'
import { compareVersions, toMs } from './util.ts'
import { TERMINAL_STATUS, NEEDS_ATTENTION, DEFAULT_CONFIG } from './types.ts'
import type { BoardSession, ScanResult, Status, Where } from './types.ts'

/** The CLI appends this to a session's name to mark it as forked. */
const FORK_MARK = '⑂'

function stripFork(name: string): string {
  // Removing the mark from the middle of a name leaves a double space behind.
  return name.replace(FORK_MARK, '').replace(/\s+/g, ' ').trim()
}

/**
 * Live sessions carry `status`, background jobs carry `state`, and a background
 * job whose worker is still alive carries both. Claude Desktop sessions publish
 * neither.
 *
 * The subtle case is a background job whose run has finished while you are sat
 * in it: `state` stays "done" describing that last batch run, but you have
 * attached a terminal and are prompting it again. Reporting "done" there is
 * wrong twice over - it mislabels a session you are using, and it files it
 * under finished, hiding it behind the toggle. So when a terminal is attached
 * and alive, its own live status wins.
 *
 * The other way round: a job reopened with `claude attach` and left with
 * `/exit` keeps its worker, sat at the prompt. `state` says "working" for as
 * long as the worker lives, but the worker's own `status` says "idle", and
 * that is the truth - nothing is running and nothing is being spent.
 */
function deriveStatus(entry: AgentEntry, live: boolean, attached: RegistryEntry | null): Status {
  if (entry.kind === 'background' && entry.state) {
    if (TERMINAL_STATUS.has(entry.state) && attached?.status) return attached.status
    if (entry.state === 'working' && entry.status === 'idle') return 'idle'
    return entry.state
  }
  if (entry.status) return entry.status
  if (!live) return 'exited'
  // The process is there, which is knowable; what it is doing is not. Since
  // 2.1.28x nothing publishes idle/busy/waiting for interactive sessions, and
  // the desktop and VS Code hosts never did.
  return 'active'
}

/** Shares `terminalOf` with `stopSession`, so the two agree on what a tty is. */
export function ttyOf(proc: ProcInfo | undefined): string | null {
  return isClaudeProcess(proc) ? terminalOf(proc) : null
}

/**
 * Where you would actually go to look at this session.
 *
 * A background job's own worker never has a terminal, but if an interactive
 * session is parked on that job then the job IS on screen, in that session's
 * terminal - so the attached tty is checked before falling back to calling it
 * "background". Getting this wrong labels a session you are staring at in iTerm
 * as a headless background job.
 */
function deriveWhere(
  kind: string,
  proc: ProcInfo | undefined,
  entrypoint: string | undefined,
  attached: ProcInfo | undefined,
): Where {
  const own = ttyOf(proc)
  if (own) return { type: 'tty', label: own }

  const viaAttached = ttyOf(attached)
  if (viaAttached) return { type: 'tty', label: viaAttached }

  if (kind === 'background') return { type: 'background', label: 'background' }

  /*
   * Anything hosting a session that is not a terminal identifies itself as
   * `claude-<host>`: `claude-desktop`, `claude-vscode`, and presumably more to
   * come. Deriving the label from the suffix means a new front end shows up
   * named rather than as an anonymous dash.
   */
  if (entrypoint === 'sdk-cli') return { type: 'headless', label: 'headless' }

  const host = /^claude-(.+)$/.exec(entrypoint ?? '')
  if (host) return { type: 'host', label: host[1] }

  return { type: 'none', label: '—' }
}

async function buildSession(
  entry: AgentEntry,
  ctx: {
    transcripts: Map<string, string>
    history: Map<string, number>
    procs: Map<number, ProcInfo>
    /** Interactive sessions parked on a background job, keyed by job id. */
    parked: Map<string, RegistryEntry>
    /** Live session names from the terminal, keyed by tty. */
    ttyTitles: Map<string, string>
    /** Version of the installed binary, for the restart-needed check. */
    installed: string
    contextWindow: number
    /** Filled in: when each background job's own state last changed, by card key. */
    jobChangedAt: Map<string, number>
  },
): Promise<BoardSession> {
  const sessionId = entry.sessionId ?? ''
  const pid = entry.pid
  const proc = pid === undefined ? undefined : ctx.procs.get(pid)
  const live = pid !== undefined && isClaudeProcess(proc)

  const [registry, job] = await Promise.all([
    pid === undefined ? Promise.resolve(null) : readRegistry(pid),
    entry.id ? readJobState(entry.id) : Promise.resolve<JobState | null>(null),
  ])

  // The terminal a parked interactive session is showing this job in.
  const parked = entry.id ? ctx.parked.get(entry.id) : undefined
  const attachedProc = parked?.pid === undefined ? undefined : ctx.procs.get(parked.pid)
  // Only trust a parked entry whose process is genuinely still a live claude.
  const attached = isClaudeProcess(attachedProc) ? (parked ?? null) : null

  const transcriptPath = sessionId ? ctx.transcripts.get(sessionId) : undefined
  const meta = transcriptPath ? await readTranscriptMeta(transcriptPath) : null

  const entrypoint = registry?.entrypoint ?? meta?.entrypoint
  const where = deriveWhere(entry.kind ?? 'interactive', proc, entrypoint, attachedProc)
  // Since 2.1.28x a freshly started session has no transcript, so a /rename
  // exists nowhere on disk. Claude does keep the terminal title in step with
  // it, which is the only live source left.
  //
  // The title belongs to whatever is on screen in that tab. A session hidden
  // behind another one - suspended with Ctrl+Z, say - would otherwise take
  // its neighbour's name.
  const onScreen = ttyOf(proc) ? proc : attachedProc
  const ttyTitle =
    where.type === 'tty' && isForeground(onScreen) ? ctx.ttyTitles.get(where.label) : undefined

  /*
   * Title precedence, matching what Claude's own front ends show.
   *
   * A /rename wins: it is written into the transcript as a custom-title, and
   * unlike the registry entry it survives the process. Next comes a name that
   * was actually chosen - `nameSource: "derived"` marks the ones Claude
   * generated from the directory, like "hive-mono-26", which are worse than
   * useless on a board full of sessions from the same repo. Then the model's
   * own title: that is what the VS Code session list displays, so preferring it
   * over a derived name keeps the two in agreement.
   */
  const rawName = entry.name || registry?.name || job?.name || ''
  const reported = stripFork(rawName)
  const derived = (registry?.nameSource ?? job?.nameSource) === 'derived'
  const title =
    stripFork(meta?.customTitle ?? '') ||
    (derived ? '' : reported) ||
    meta?.aiTitle ||
    ttyTitle ||
    reported ||
    basename(entry.cwd ?? '') ||
    'untitled'

  const activity = resolveActivity({
    registryUpdatedAt: Math.max(registry?.statusUpdatedAt ?? 0, registry?.updatedAt ?? 0),
    jobUpdatedAt: toMs(job?.updatedAt),
    transcriptAt: meta?.lastMessageAt,
    historyAt: ctx.history.get(sessionId),
    startedAt: entry.startedAt,
    transcriptMtime: meta?.mtimeMs,
  })

  /*
   * The board's own hook, when installed, outranks everything above: it is
   * event-driven where the rest is polled, and it is the one source that does
   * not depend on Claude's private files. Background jobs keep their job
   * state, which says more than a turn ending.
   */
  const hook = live && entry.kind !== 'background'
    ? await readHookStatus(sessionId, meta?.lastMessageAt)
    : null
  const status = hook?.status ?? deriveStatus(entry, live, attached)

  // A running process keeps executing the build it started with, so an update
  // installed underneath it does nothing until it restarts. Only flag sessions
  // strictly behind the installed build - a newer one means we resolved a
  // different install than the session was launched from.
  const version = registry?.version
  // A finished background job whose worker is still alive is not something you
  // restart, so terminal states are excluded even though they have a process.
  const needsRestart =
    live &&
    !TERMINAL_STATUS.has(status) &&
    !!version &&
    !!ctx.installed &&
    compareVersions(version, ctx.installed) < 0

  const key = `${entry.kind ?? 'interactive'}:${entry.id ?? pid ?? sessionId}`
  const changedAt = toMs(job?.updatedAt)
  if (entry.kind === 'background' && changedAt) ctx.jobChangedAt.set(key, changedAt)
  const forkParent = job?.forkParentSessionId || meta?.copyOf

  return {
    key,
    sessionId,
    resumeSessionId: job?.resumeSessionId || sessionId,
    jobId: entry.id,
    pid,
    kind: entry.kind === 'background' ? 'background' : 'interactive',
    cwd: entry.cwd ?? job?.cwd ?? '?',
    where,
    attachedPid: attached?.pid,
    entrypoint,
    headless: entrypoint === 'sdk-cli',
    command: meta?.command,
    title,
    nameSource: registry?.nameSource ?? job?.nameSource,
    isFork: rawName.includes(FORK_MARK) || !!forkParent,
    forkParentSessionId: forkParent,
    status,
    // Preserved separately: the job's own last outcome is still worth showing
    // even when the attached terminal's live status is what the badge reports.
    jobState: entry.state,
    isolated: !!job?.bgIsolation && job.bgIsolation !== 'none',
    waitingFor:
      hook?.waitingFor ?? entry.waitingFor ?? registry?.waitingFor ?? attached?.waitingFor,
    live,
    suspended: live && isSuspended(proc),
    // `claude attach` opens a background job, transcript or not.
    resumable: !!transcriptPath || (entry.kind === 'background' && !!entry.id),
    ...contextUsage(meta?.contextTokens, contextWindowOf(meta?.contextModel, ctx.contextWindow)),
    startedAt: entry.startedAt ?? 0,
    lastActivity: Math.max(activity.at, hook?.at ?? 0),
    lastActivitySource: activity.source,
    lastPrompt: meta?.lastPrompt,
    detail: job?.detail,
    needs: NEEDS_ATTENTION.has(status) ? job?.needs : undefined,
    suggestedReply: job?.suggestedReply,
    // state.json stores an explicit null when a job has no linked children.
    children: job?.children ?? undefined,
    tokens: job?.tokens,
    transcriptPath,
    version,
    needsRestart,
  }
}

/**
 * Sessions the CLI no longer reports at all: finished interactive ones whose
 * transcript is still on disk waiting to be collected. Recovered the same way
 * `claude-sessions` does it - everything in the transcript index that the
 * agents listing did not account for.
 */
async function recoverFinished(
  transcripts: Map<string, string>,
  seen: Set<string>,
  history: Map<string, number>,
  contextWindow: number,
): Promise<BoardSession[]> {
  const out: BoardSession[] = []
  for (const [sessionId, path] of transcripts) {
    if (seen.has(sessionId)) continue
    const meta = await readTranscriptMeta(path, { wantCwd: true })
    if (!meta) continue
    const cwd = meta.cwd ?? '?'
    const activity = resolveActivity({
      transcriptAt: meta.lastMessageAt,
      historyAt: history.get(sessionId),
      transcriptMtime: meta.mtimeMs,
    })
    out.push({
      key: `interactive:${sessionId}`,
      sessionId,
      resumeSessionId: sessionId,
      kind: 'interactive',
      cwd,
      where: deriveWhere('interactive', undefined, meta.entrypoint, undefined),
      entrypoint: meta.entrypoint,
      headless: meta.entrypoint === 'sdk-cli',
      command: meta.command,
      // Same order as a live session: the rename outlives the process.
      title: stripFork(meta.customTitle ?? '') || meta.aiTitle || basename(cwd) || 'untitled',
      isFork: !!meta.copyOf,
      forkParentSessionId: meta.copyOf,
      status: 'exited',
      live: false,
      suspended: false,
      resumable: true,
      ...contextUsage(meta.contextTokens, contextWindowOf(meta.contextModel, contextWindow)),
      startedAt: 0,
      lastActivity: activity.at,
      lastActivitySource: activity.source,
      lastPrompt: meta.lastPrompt,
      transcriptPath: path,
      needsRestart: false,
    })
  }
  return out
}

/**
 * A background job whose conversation has carried on in a copy since the job
 * last changed. Claude still lists the job as blocked (or working), so it sat
 * on the board as needing you, beside the copy you are actually using under
 * the same name.
 *
 * Such a copy is what Claude makes by itself when `claude --resume` finds the
 * conversation running in the background, or cannot tell whether it is - with
 * its daemon stopped, say, which also ends every background worker. Copies of
 * copies count, and only a copy used after the job last changed: an answer
 * given to the job itself, through `claude attach`, makes it current again.
 *
 * From 2.1.347 `claude --resume` on a job whose worker is gone reopens the
 * conversation under its own id, not in a copy: a live interactive session
 * then holds the job's session id, and Claude lists both. That counts too.
 *
 * A job that is still working, with its worker alive, is left alone. It is
 * doing something, whatever was copied from it.
 */
export function markContinued(sessions: BoardSession[], jobChangedAt: Map<string, number>): void {
  const copies = new Map<string, BoardSession[]>()
  const resumed = new Map<string, BoardSession[]>()
  const add = (map: Map<string, BoardSession[]>, id: string, s: BoardSession) => {
    const list = map.get(id) ?? []
    list.push(s)
    map.set(id, list)
  }
  for (const s of sessions) {
    if (s.forkParentSessionId) add(copies, s.forkParentSessionId, s)
    if (s.kind === 'interactive' && s.live && s.sessionId) add(resumed, s.sessionId, s)
  }
  if (copies.size === 0 && resumed.size === 0) return

  for (const job of sessions) {
    if (job.kind !== 'background' || TERMINAL_STATUS.has(job.status)) continue
    if (job.live && !NEEDS_ATTENTION.has(job.status)) continue
    const since = jobChangedAt.get(job.key)
    if (!since) continue

    // Every session carrying the job on - reopened as itself, or a copy
    // descended from it - newest use first.
    const seen = new Set<string>()
    const queue = [job.sessionId, job.resumeSessionId].filter(Boolean)
    let latest: BoardSession | undefined
    const consider = (s: BoardSession) => {
      if (s.key === job.key) return
      if (s.lastActivity > since && s.lastActivity > (latest?.lastActivity ?? 0)) latest = s
    }
    while (queue.length) {
      const id = queue.shift()!
      if (seen.has(id)) continue
      seen.add(id)
      for (const same of resumed.get(id) ?? []) consider(same)
      for (const copy of copies.get(id) ?? []) {
        if (copy.key === job.key) continue
        queue.push(copy.sessionId)
        consider(copy)
      }
    }
    if (!latest) continue

    job.status = 'continued'
    job.continuedIn = { sessionId: latest.sessionId, title: latest.title }
    // What it was asking has been seen: the copy was used after it asked.
    job.needs = undefined
    job.waitingFor = undefined
    job.needsRestart = false
  }
}

/**
 * The context window a model runs with, from the id its replies carry - which
 * may come with a platform's prefix or suffix (`anthropic.`, `@20251101`).
 *
 * Every current model has 1M tokens: Opus and Sonnet from 4.6, Haiku from 5,
 * and Fable and Mythos. Older ones have 200K. Measuring a 1M session against
 * 200K showed it at 80-99% from 160K tokens up, then at 20% once it passed
 * 200K. A model the board cannot place - a gateway's own name, say - gets the
 * configured window.
 */
export function contextWindowOf(model: string | undefined, fallback: number): number {
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model ?? '')
  // `claude-3-5-sonnet-...` and the like: the generations before 4.
  if (!m) return /claude-\d/.test(model ?? '') ? 200_000 : fallback
  const [family, major, minor] = [m[1], Number(m[2]), Number(m[3] ?? 0)]
  const atLeast = (x: number, y: number) => major > x || (major === x && minor >= y)
  if (family === 'fable' || family === 'mythos') return 1_000_000
  if (family === 'haiku') return atLeast(5, 0) ? 1_000_000 : 200_000
  return atLeast(4, 6) ? 1_000_000 : 200_000
}

/**
 * A session already past the window cannot be on it - an older model on its
 * 1M beta, say - so it must be on the 1M-token one rather than at 140%.
 */
export function contextUsage(
  tokens: number | undefined,
  window: number,
): Pick<BoardSession, 'contextTokens' | 'contextPercent' | 'contextWindow'> {
  if (!tokens || window <= 0) return {}
  const size = tokens > window ? Math.max(window, 1_000_000) : window
  return {
    contextTokens: tokens,
    contextPercent: Math.min(100, Math.round((tokens / size) * 100)),
    contextWindow: size,
  }
}

/**
 * Sessions that need a human come first, then everything still running, then
 * the dead - each group most-recently-active first.
 */
function rank(s: BoardSession): number {
  if (NEEDS_ATTENTION.has(s.status)) return 0
  if (!TERMINAL_STATUS.has(s.status)) return 1
  return 2
}

export interface ScanOptions {
  claudeBin?: string
  /** Max finished sessions to return; 0 means no limit. */
  finishedLimit?: number
  /** Context window in tokens, for `contextPercent`. */
  contextWindow?: number
  /**
   * Read session names from the terminal app's tab titles (macOS). Off for a
   * remote scan: the remote has no window on this screen, and asking its GUI
   * session over SSH would only prompt for automation permission there.
   */
  terminalTitles?: boolean
}

/** The single entry point. Safe to call from Electron's main process or a server. */
export async function scan(opts: ScanOptions = {}): Promise<ScanResult> {
  const scannedAt = Date.now()

  let bin
  try {
    bin = await resolveClaudeBin(opts.claudeBin ?? '')
  } catch (err) {
    return { sessions: [], scannedAt, error: (err as Error).message }
  }

  /*
   * Not fatal. Interactive sessions are discovered from live pids below and
   * finished ones from transcripts, so a broken listing costs only background
   * jobs - where an empty board costs everything, and Claude has changed this
   * command's behaviour twice already.
   */
  let entries: AgentEntry[] = []
  let error: string | undefined
  try {
    entries = await listAgents(bin.path)
  } catch (err) {
    error = `\`claude agents --json --all\` failed, so background jobs are missing: ${
      (err as Error).message
    }`
  }

  const [transcripts, history, procs, registry] = await Promise.all([
    buildTranscriptIndex(),
    buildHistoryIndex(),
    buildProcIndex(),
    readAllRegistry(),
  ])
  const ttyTitles =
    opts.terminalTitles === false ? new Map<string, string>() : await readTerminalTitles()
  const contextWindow = opts.contextWindow ?? DEFAULT_CONFIG.contextWindow

  // Only registry entries backed by a live claude process count; the directory
  // accumulates records for pids that exited long ago.
  const alive = registry.filter((e) => isClaudeProcess(procs.get(e.pid!)))
  const parked = new Map<string, RegistryEntry>()
  for (const e of alive) if (e.parkedJobId) parked.set(e.parkedJobId, e)
  const liveSessionIds = new Set(alive.map((e) => e.sessionId).filter(Boolean) as string[])
  pruneTranscriptCache(new Set(transcripts.values()))

  /*
   * `claude agents --json` stopped listing interactive sessions, so they are
   * discovered from the live pids instead and appended as if it had. Skip any
   * session the listing already covers, or a background job with a terminal
   * attached would be listed twice.
   */
  const discovered = await discoverLiveSessions(procs, transcripts)
  for (const d of discovered) {
    // An empty id means "unidentified", so it must not collapse every such
    // session onto one card - match on pid instead.
    const dup = d.sessionId
      ? entries.some((e) => e.sessionId === d.sessionId || e.pid === d.pid)
      : entries.some((e) => e.pid === d.pid)
    if (dup) continue
    entries.push({ pid: d.pid, cwd: d.cwd, sessionId: d.sessionId, kind: 'interactive' })
    liveSessionIds.add(d.sessionId)
  }

  const jobChangedAt = new Map<string, number>()
  const sessions = await Promise.all(
    entries.map((entry) =>
      buildSession(entry, {
        transcripts,
        history,
        procs,
        parked,
        ttyTitles,
        installed: bin.semver,
        contextWindow,
        jobChangedAt,
      }),
    ),
  )

  /*
   * Recovery is for sessions with no process left. Session ids the registry
   * still holds a live process for must be excluded, or a session the CLI
   * deliberately hid - a parked terminal, a background worker - gets raised
   * from its transcript and shown as "exited" while it is running.
   */
  const seen = new Set([
    ...sessions.map((s) => s.sessionId).filter(Boolean),
    ...liveSessionIds,
  ])
  sessions.push(...(await recoverFinished(transcripts, seen, history, contextWindow)))
  markContinued(sessions, jobChangedAt)

  sessions.sort((a, b) => rank(a) - rank(b) || b.lastActivity - a.lastActivity)

  // Trim finished sessions only, and only after sorting, so the ones kept are
  // always the most recent.
  const limit = opts.finishedLimit ?? 0
  if (limit > 0) {
    let dropped = 0
    const kept = sessions.filter((s) => {
      if (!TERMINAL_STATUS.has(s.status)) return true
      return ++dropped <= limit
    })
    return { sessions: kept, scannedAt, claudeBin: bin.path, claudeVersion: bin.version, error }
  }

  return { sessions, scannedAt, claudeBin: bin.path, claudeVersion: bin.version, error }
}
