import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Toolbar, { type SortKey } from './components/Toolbar.tsx'
import BoardGrid from './components/BoardGrid.tsx'
import CommandModal, { type CommandBlock, type ModalKind } from './components/CommandModal.tsx'
import { canFocusTty } from './components/SessionCard.tsx'
import SettingsModal from './components/SettingsModal.tsx'
import { api, errorMessage as remoteMessage } from './lib/api.ts'
import { projectName } from './lib/format.ts'
import { columnCount, isTypingTarget, step, type Direction } from './lib/navigation.ts'
import {
  DEFAULT_CONFIG,
  TERMINAL_STATUS,
  type BoardConfig,
  type BoardSession,
  type NoteMap,
  type ScanResult,
  type Status,
} from '../core/types.ts'
import { isDormant } from '../core/attention.ts'

interface Command {
  kind: ModalKind
  title: string
  blocks: CommandBlock[]
  warnings?: string[]
}


/** What a tab shows before its host's first scan has landed. */
function notYet(host: string): ScanResult {
  return { sessions: [], scannedAt: 0, host: host || undefined }
}

export default function App() {
  /*
   * Every host's latest board, keyed by host ('' is this machine), and the tab
   * in front. Main scans every host all the time and tags each scan with its
   * host, so switching tabs is only a change of which board is drawn - and
   * one host's sessions can never land under another host's name.
   */
  const [boards, setBoards] = useState<Record<string, ScanResult>>({})
  const [host, setHostState] = useState('')
  const [notes, setNotes] = useState<NoteMap>({})
  const [config, setConfig] = useState<BoardConfig>(DEFAULT_CONFIG)
  const [refreshing, setRefreshing] = useState(false)

  // Per tab, the filter text and the project: each machine has its own
  // sessions, so what narrows one board down means nothing on the next.
  const [queryByHost, setQueryByHost] = useState<Record<string, string>>({})
  const [projectByHost, setProjectByHost] = useState<Record<string, string>>({})
  const [showFinished, setShowFinished] = useState(false)
  const [sort, setSort] = useState<SortKey>('activity')

  const [command, setCommand] = useState<Command | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [checkedKeys, setCheckedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [headlessOnly, setHeadlessOnly] = useState(false)
  const [dormantOnly, setDormantOnly] = useState(false)
  const [focusError, setFocusError] = useState<{ key: string; message: string } | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)

  const scan = boards[host] ?? notYet(host)
  const query = queryByHost[host] ?? ''
  const setQuery = useCallback(
    (q: string) => setQueryByHost((prev) => ({ ...prev, [host]: q })),
    [host],
  )
  const project = projectByHost[host] ?? 'all'
  const setProject = useCallback(
    (p: string) => setProjectByHost((prev) => ({ ...prev, [host]: p })),
    [host],
  )

  const land = useCallback((result: ScanResult) => {
    setBoards((prev) => ({ ...prev, [result.host ?? '']: result }))
  }, [])

  // Initial load, then sit on the push channel - the renderer never polls.
  useEffect(() => {
    void Promise.all([api.loadNotes(), api.loadConfig(), api.boards(), api.activeHost()]).then(
      ([loadedNotes, loadedConfig, scanned, active]) => {
        setNotes(loadedNotes)
        setConfig(loadedConfig)
        for (const board of scanned) land(board)
        setHostState(active)
      },
    )
    return api.onSessions(land)
  }, [land])

  // Re-render on a timer so the "4m ago" labels stay honest between scans.
  const [, setTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30_000)
    return () => clearInterval(t)
  }, [])

  /*
   * Every callback handed to a card is stable, so that a scan push cannot
   * invalidate the memo on cards whose own data did not change.
   */
  const onNoteSaved = useCallback((sessionId: string, text: string) => {
    setNotes((prev) => {
      if (!text.trim()) {
        const { [sessionId]: _dropped, ...rest } = prev
        return rest
      }
      return { ...prev, [sessionId]: { ...prev[sessionId], text, updatedAt: Date.now() } }
    })
  }, [])

  const onResume = useCallback((s: BoardSession) => {
    // A background job is attached to, not resumed: the same session opens,
    // rather than a second Claude on its conversation (see buildResumeCommand).
    const attach = s.kind === 'background' && !!s.jobId
    void api.resumeCommand(s).then((cmd) =>
      setCommand({
        kind: 'resume',
        title: `Resume · ${s.title}`,
        blocks: [
          {
            title: attach
              ? `Open this background session${s.host ? ` on ${s.host}` : ''}`
              : s.host
                ? `Resume this session on ${s.host}`
                : 'Resume this session',
            note:
              [
                s.live &&
                  !attach &&
                  `Still running${s.where.type === 'tty' ? ` on ${s.where.label}` : ''}: ` +
                    'this starts a second Claude on the same conversation. Quit that one ' +
                    'first, or switch to its terminal instead.',
                s.continuedIn &&
                  (s.continuedIn.sessionId === s.sessionId
                    ? `Its conversation is open right now in “${s.continuedIn.title}”, under the ` +
                      'same id: this starts a second Claude on it. Switch to that session instead.'
                    : `Its conversation carried on in “${s.continuedIn.title}” ` +
                      `(${s.continuedIn.sessionId.slice(0, 8)}). This opens the job as it was left.`),
                s.needsRestart &&
                  (attach
                    ? `Running ${s.version}. \`claude respawn ${s.jobId}\` restarts it on the ` +
                      'installed build, which is what "Restart to update" is asking for.'
                    : `Running ${s.version}. Resuming starts a new process on the installed ` +
                      'build, which is what "Restart to update" is asking for.'),
              ]
                .filter(Boolean)
                .join(' ') || undefined,
            command: cmd,
          },
        ],
      }),
    )
  }, [])

  const onDelete = useCallback((s: BoardSession) => {
    void api.deletePanel(s).then((panel) =>
      setCommand({
        kind: 'delete',
        title: `Delete · ${s.title}`,
        blocks: panel.blocks,
        warnings: panel.warnings,
      }),
    )
  }, [])

  const onSelect = useCallback((key: string) => setSelectedKey(key), [])

  const onToggleChecked = useCallback((key: string) => {
    setCheckedKeys((prev) => {
      const next = new Set(prev)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }, [])

  const onClearChecked = useCallback(() => setCheckedKeys(new Set()), [])

  /** A short message on one card, cleared after a few seconds. */
  const flash = useCallback((key: string, message: string) => {
    setFocusError({ key, message })
    setTimeout(() => setFocusError((prev) => (prev?.key === key ? null : prev)), 4000)
  }, [])

  /**
   * Jump to the terminal a session is running in. Shared by the tty chip and
   * the Enter key, so both behave identically - including doing nothing at all
   * for a session that has no terminal to jump to.
   */
  const onFocusTty = useCallback(
    (s: BoardSession) => {
      if (!canFocusTty(s)) return
      setFocusError(null)
      // Remote: a best effort at the local tab ssh'd into it. Finding none is
      // expected, so it fails quietly - the chip's hover says as much.
      if (s.host) void api.focusRemote(s).catch(() => {})
      else void api.focusTty(s.where.label).catch((err) => flash(s.key, remoteMessage(err)))
    },
    [flash],
  )

  const onOpenRemote = useCallback(
    (s: BoardSession) => {
      setFocusError(null)
      void api.openRemote(s).catch((err) => flash(s.key, remoteMessage(err)))
    },
    [flash],
  )

  const onStop = useCallback(
    async (key: string, pid: number, tty: string | null, host?: string) => {
      try {
        const stopped = await api.stopSession(pid, tty, host)
        if (!stopped) {
          flash(
            key,
            `Still shutting down. If it stays stuck, run kill -9 ${pid} in a terminal` +
              (host ? ` on ${host}.` : '.'),
          )
        }
      } catch (err) {
        flash(key, remoteMessage(err))
      }
    },
    [flash],
  )

  const onRefresh = useCallback(() => {
    setRefreshing(true)
    void api
      .scan(host)
      .then(land)
      .catch(() => {})
      .finally(() => setRefreshing(false))
  }, [host, land])

  const onSaveConfig = useCallback((patch: Partial<BoardConfig>) => {
    void api.saveConfig(patch).then(setConfig)
  }, [])

  /*
   * Bring a tab to the front. Its board is already there from the background
   * scans; main rescans it now as well. Selection and ticks are per machine -
   * a bulk delete cannot mix hosts - so they are cleared.
   */
  const onHost = useCallback((next: string) => {
    setHostState(next)
    setSelectedKey(null)
    setCheckedKeys(new Set())
    void api.setHost(next).catch((err) =>
      land({ ...notYet(next), scannedAt: Date.now(), error: remoteMessage(err) }),
    )
  }, [land])

  // A notification was clicked: show the tab its session is on.
  useEffect(() => api.onShowHost(onHost), [onHost])

  // The tab in front was taken out of Settings: back to this machine.
  useEffect(() => {
    if (host && !config.remoteHosts.includes(host)) onHost('')
  }, [host, config.remoteHosts, onHost])

  const projects = useMemo(
    () => [...new Set(scan.sessions.map((s) => projectName(s.cwd)))].sort(),
    [scan.sessions],
  )

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const filtered = scan.sessions.filter((s) => {
      if (headlessOnly && !s.headless) return false
      if (dormantOnly && !isDormant(s, config.dormantHours)) return false
      if (!showFinished && TERMINAL_STATUS.has(s.status)) return false
      if (project !== 'all' && projectName(s.cwd) !== project) return false
      if (!needle) return true
      return (
        s.title.toLowerCase().includes(needle) ||
        s.cwd.toLowerCase().includes(needle) ||
        s.sessionId.toLowerCase().includes(needle) ||
        (notes[s.sessionId]?.text ?? '').toLowerCase().includes(needle)
      )
    })

    // The scanner already returns attention-first, activity-desc order; only
    // re-sort when a different key is chosen.
    if (sort === 'title') return [...filtered].sort((a, b) => a.title.localeCompare(b.title))
    if (sort === 'project') {
      return [...filtered].sort(
        (a, b) =>
          projectName(a.cwd).localeCompare(projectName(b.cwd)) || b.lastActivity - a.lastActivity,
      )
    }
    return filtered
  }, [
    scan.sessions,
    query,
    project,
    showFinished,
    headlessOnly,
    dormantOnly,
    config.dormantHours,
    sort,
    notes,
  ])

  const headlessCount = useMemo(
    () => scan.sessions.filter((s) => s.headless).length,
    [scan.sessions],
  )

  const dormantCount = useMemo(
    () => scan.sessions.filter((s) => isDormant(s, config.dormantHours)).length,
    [scan.sessions, config.dormantHours],
  )

  const staleCount = useMemo(
    () => scan.sessions.filter((s) => s.needsRestart).length,
    [scan.sessions],
  )

  /*
   * Keep the selection pointing at a card that still exists. Scans land about
   * once a second and can retire a session out from under the cursor.
   */
  useEffect(() => {
    if (selectedKey && !visible.some((s) => s.key === selectedKey)) setSelectedKey(null)
  }, [visible, selectedKey])

  // Keep the selected card on screen as the arrow keys walk the grid.
  useEffect(() => {
    if (!selectedKey) return
    gridRef.current
      ?.querySelector(`[data-card="${CSS.escape(selectedKey)}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [selectedKey])

  const move = useCallback(
    (direction: Direction) => {
      if (visible.length === 0) return
      const cols = columnCount(gridRef.current)
      const current = visible.findIndex((s) => s.key === selectedKey)
      // Nothing selected yet: any arrow key enters the grid at the first card.
      setSelectedKey(
        current === -1
          ? visible[0].key
          : visible[step(current, direction, cols, visible.length)].key,
      )
    },
    [visible, selectedKey],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A modal owns the keyboard while it is open.
      if (command || settingsOpen) return

      const tabs = ['', ...config.remoteHosts]

      // Cmd+1-9 (Ctrl on Linux) for the tabs, in order, as in a browser.
      if (/^[1-9]$/.test(e.key) && (api.platform === 'darwin' ? e.metaKey : e.ctrlKey)) {
        const next = tabs[Number(e.key) - 1]
        if (next !== undefined) {
          e.preventDefault()
          if (next !== host) onHost(next)
        }
        return
      }

      /*
       * Cmd+Shift+[ and Cmd+Shift+] for the tab to the left and to the right,
       * wrapping round at the ends, as in Chrome on macOS. Matched on the key
       * as well as the character: with Shift held it types { and }, and on
       * other layouts the brackets sit elsewhere.
       */
      const bracket =
        e.code === 'BracketLeft' || e.key === '[' || e.key === '{'
          ? -1
          : e.code === 'BracketRight' || e.key === ']' || e.key === '}'
            ? 1
            : 0
      if (api.platform === 'darwin' && bracket && e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        const at = Math.max(0, tabs.indexOf(host))
        const next = tabs[(at + bracket + tabs.length) % tabs.length]
        if (next !== host) onHost(next)
        return
      }

      if (e.key === 'f' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
        return
      }

      const typing = isTypingTarget(e.target)
      const inSearch = e.target === searchRef.current

      if (e.key === 'Escape') {
        if (typing) (e.target as HTMLElement).blur()
        else setSelectedKey(null)
        return
      }

      // Enter or Down in the search box hands off to the grid, so you can go
      // from typing a filter to walking the results without touching the mouse.
      if (inSearch) {
        if (e.key === 'Enter' || e.key === 'ArrowDown') {
          e.preventDefault()
          if (visible.length === 0) return
          searchRef.current?.blur()
          setSelectedKey(visible[0].key)
        }
        return
      }

      // Arrow keys belong to the note being edited, not to the board.
      if (typing) return

      // `e` drops into the selected card's note. Enter there hands control
      // straight back, so a note can be written without touching the mouse.
      if (e.key === 'e' && !e.metaKey && !e.ctrlKey && !e.altKey && selectedKey) {
        const note = gridRef.current?.querySelector<HTMLTextAreaElement>(
          `[data-card="${CSS.escape(selectedKey)}"] textarea`,
        )
        if (note) {
          e.preventDefault()
          note.focus()
          note.setSelectionRange(note.value.length, note.value.length)
        }
        return
      }

      const directions: Record<string, Direction> = {
        ArrowLeft: 'left',
        ArrowRight: 'right',
        ArrowUp: 'up',
        ArrowDown: 'down',
      }
      if (directions[e.key]) {
        e.preventDefault()
        move(directions[e.key])
        return
      }

      if (e.key === ' ' && selectedKey) {
        e.preventDefault()
        onToggleChecked(selectedKey)
        return
      }

      if (e.key === 'Enter' && selectedKey) {
        e.preventDefault()
        const session = visible.find((s) => s.key === selectedKey)
        // A no-op for sessions with no terminal to jump to, by design.
        if (session) onFocusTty(session)
      }
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    visible,
    selectedKey,
    move,
    onFocusTty,
    onToggleChecked,
    command,
    settingsOpen,
    config.remoteHosts,
    host,
    onHost,
  ])

  const onSelectAllShown = useCallback(() => {
    setCheckedKeys(new Set(visible.map((s) => s.key)))
  }, [visible])

  const onDeleteChecked = useCallback(() => {
    const chosen = scan.sessions.filter((s) => checkedKeys.has(s.key))
    if (chosen.length === 0) return
    void api.bulkDeletePanel(chosen).then((panel) =>
      setCommand({
        kind: 'delete',
        title: `Delete · ${chosen.length} session${chosen.length === 1 ? '' : 's'}`,
        blocks: panel.blocks,
        warnings: panel.warnings,
      }),
    )
  }, [scan.sessions, checkedKeys])

  /* Drop ticks for sessions that have since disappeared from the board. */
  useEffect(() => {
    setCheckedKeys((prev) => {
      if (prev.size === 0) return prev
      const alive = new Set(scan.sessions.map((s) => s.key))
      const next = new Set([...prev].filter((k) => alive.has(k)))
      return next.size === prev.size ? prev : next
    })
  }, [scan.sessions])

  const counts = useMemo(() => {
    const out: Partial<Record<Status, number>> = {}
    for (const s of scan.sessions) out[s.status] = (out[s.status] ?? 0) + 1
    return out
  }, [scan.sessions])

  return (
    <div className="flex h-full flex-col">
      <Toolbar
        searchRef={searchRef}
        query={query}
        onQuery={setQuery}
        projects={projects}
        activeProject={project}
        onProject={setProject}
        showFinished={showFinished}
        onShowFinished={setShowFinished}
        sort={sort}
        onSort={setSort}
        counts={counts}
        staleCount={staleCount}
        headlessOnly={headlessOnly}
        onHeadlessOnly={setHeadlessOnly}
        headlessCount={headlessCount}
        dormantOnly={dormantOnly}
        onDormantOnly={setDormantOnly}
        dormantCount={dormantCount}
        checkedCount={checkedKeys.size}
        onSelectAllShown={onSelectAllShown}
        onClearChecked={onClearChecked}
        onDeleteChecked={onDeleteChecked}
        total={scan.sessions.length}
        shown={visible.length}
        onRefresh={onRefresh}
        onSettings={() => setSettingsOpen(true)}
        scanning={refreshing || scan.scannedAt === 0}
        host={host}
        hosts={config.remoteHosts}
        boards={boards}
        onHost={onHost}
      />

      {scan.error && (
        <div className="shrink-0 border-b border-clot/50 bg-clot/15 px-4 py-2 text-[12px] text-artery">
          {scan.error}
        </div>
      )}

      <main className="min-h-0 flex-1 overflow-y-auto">
        {scan.scannedAt === 0 ? (
          <div className="flex h-full items-center justify-center text-[13px] text-ash">
            {host ? `Connecting to ${host}…` : 'Scanning sessions…'}
          </div>
        ) : (
          <BoardGrid
            sessions={visible}
            notes={notes}
            selectedKey={selectedKey}
            checkedKeys={checkedKeys as Set<string>}
            focusError={focusError}
            gridRef={gridRef}
            onNoteSaved={onNoteSaved}
            onResume={onResume}
            onDelete={onDelete}
            onSelect={onSelect}
            onToggleChecked={onToggleChecked}
            onFocusTty={onFocusTty}
            onStop={onStop}
            onOpenRemote={onOpenRemote}
          />
        )}
      </main>

      {command && <CommandModal {...command} onClose={() => setCommand(null)} />}
      {settingsOpen && (
        <SettingsModal
          config={config}
          onSave={onSaveConfig}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  )
}
