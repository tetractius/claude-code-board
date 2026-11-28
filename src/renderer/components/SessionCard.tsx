import { memo } from 'react'
import StatusBadge from './StatusBadge.tsx'
import StopButton from './StopButton.tsx'
import NotesPanel from './NotesPanel.tsx'
import { api } from '../lib/api.ts'
import {
  ACTIVITY_SOURCE_HINT,
  formatTokens,
  relativeTime,
  shortId,
  statusStyle,
  tildify,
} from '../lib/format.ts'
import { TERMINAL_STATUS, type BoardSession } from '../../core/types.ts'

interface Props {
  session: BoardSession
  noteText: string
  selected: boolean
  /** Ticked for bulk delete - independent of the keyboard selection. */
  checked: boolean
  onToggleChecked: (key: string) => void
  /** Set when a focus attempt for this card failed, so it can say why. */
  focusError?: string
  onNoteSaved: (sessionId: string, text: string) => void
  onResume: (s: BoardSession) => void
  onDelete: (s: BoardSession) => void
  onSelect: (key: string) => void
  onFocusTty: (s: BoardSession) => void
  onStop: (key: string, pid: number, tty: string | null, host?: string) => Promise<void>
  /** A remote session's Open: a new terminal, ssh to its host, resume it there. */
  onOpenRemote: (s: BoardSession) => void
}

/**
 * Whether this session can be jumped to - macOS, and running in a terminal.
 * For a remote session that is a best effort: the local tab ssh'd into it,
 * if one can be found.
 */
export function canFocusTty(s: BoardSession): boolean {
  return s.where.type === 'tty' && api.platform === 'darwin'
}

const NOT_RESUMABLE =
  'Nothing saved to resume: Claude kept no conversation for this session. ' +
  'Either it never got a prompt, or it ran with transcript saving off.'

/** Resume and the split button's caret: the same control, so the same look. */
const RESUME_CLASS =
  'cursor-pointer border border-suture bg-slab py-1 text-[11px] text-bone ' +
  'hover:border-verdigris/60 hover:bg-verdigris/10 disabled:cursor-not-allowed ' +
  'disabled:text-ash/50 disabled:hover:border-suture disabled:hover:bg-slab'

/**
 * Filled red from 80%: time to /compact. Red and filled, so it cannot be
 * mistaken for the outlined amber "restart to update" chip beside it.
 */
function contextStyle(percent: number): string {
  if (percent >= 80) return 'border-artery bg-artery/40 text-bone'
  return 'border-suture bg-slab text-ash'
}

function Chip({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className="rounded border border-suture bg-slab px-1.5 py-0.5 font-mono text-[10px] text-ash"
    >
      {children}
    </span>
  )
}

function SessionCard({
  session: s,
  noteText,
  selected,
  checked,
  onToggleChecked,
  focusError,
  onNoteSaved,
  onResume,
  onDelete,
  onSelect,
  onFocusTty,
  onStop,
  onOpenRemote,
}: Props) {
  const dead = TERMINAL_STATUS.has(s.status)
  const canFocus = canFocusTty(s)
  const remote = !!s.host
  const stoppablePid = s.live && s.kind === 'interactive' ? s.pid : undefined
  const annotated = noteText.trim().length > 0
  const style = statusStyle(s.status)

  return (
    <article
      data-card={s.key}
      onMouseDown={() => onSelect(s.key)}
      className={`relative flex flex-col gap-2.5 overflow-hidden rounded-lg border bg-crypt
                  p-3 pl-4 transition-colors ${
                    selected ? 'outline-2 outline-offset-1 outline-bone/45' : ''
                  } ${
                    s.status === 'waiting' || s.status === 'blocked'
                      ? 'border-artery/50'
                      : 'border-suture hover:border-mortis'
                  } ${dead ? 'opacity-65 hover:opacity-100' : ''}`}
    >
      {/*
        A painted bar rather than border-left: the hover state restyles the
        border on all four sides, which would silently wipe out a left-edge
        accent built from border utilities.
      */}
      <span className={`absolute inset-y-0 left-0 w-[5px] ${style.dot}`} aria-hidden />
      <header className="flex items-center justify-between gap-2">
        <input
          type="checkbox"
          checked={checked}
          onChange={() => onToggleChecked(s.key)}
          onClick={(e) => e.stopPropagation()}
          title="Select for bulk delete"
          className="size-3 shrink-0 cursor-pointer accent-artery"
        />
        <StatusBadge
          status={s.status}
          waitingFor={s.waitingFor}
          hint={
            s.status === 'active'
              ? 'Running. Claude no longer publishes idle/busy/waiting for ' +
                'interactive sessions, so the board can tell it is alive but not ' +
                'what it is doing.'
              : s.status === 'continued'
                ? `Claude still lists this background job as ${s.jobState ?? 'open'}, ` +
                  'but its conversation has carried on in a copy since.'
                : undefined
          }
        />
        <span
          className="shrink-0 text-[11px] text-ash"
          title={ACTIVITY_SOURCE_HINT[s.lastActivitySource]}
        >
          {relativeTime(s.lastActivity)}
          {s.lastActivitySource === 'mtime' && '*'}
        </span>
      </header>

      <div className="min-w-0">
        <h2 className="truncate text-[14px] font-medium text-bone" title={s.title}>
          {s.title}
        </h2>
        <p className="truncate font-mono text-[11px] text-ash" title={s.cwd}>
          {tildify(s.cwd)}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {canFocus ? (
          <button
            onClick={() => onFocusTty(s)}
            title={
              remote
                ? `${s.where.label} on ${s.host}. Brings the local terminal tab connected to it ` +
                  'to the front - if one can be found; otherwise nothing happens.'
                : `Bring the ${s.where.label} window to the front`
            }
            className="cursor-pointer rounded border border-suture bg-slab px-1.5 py-0.5
                       font-mono text-[10px] text-ash transition-colors hover:border-verdigris/60
                       hover:bg-verdigris/10 hover:text-bone"
          >
            ↗ {s.where.label}
          </button>
        ) : (
          <Chip
            title={
              s.where.type === 'host'
                ? `Running inside ${s.where.label}, not a terminal`
                : s.where.type
            }
          >
            {s.where.label}
          </Chip>
        )}
        {s.kind === 'background' && <Chip title="Started with --bg">bg</Chip>}
        {/*
          A `claude -p` run: started by a script or a cron job, printed its
          answer and exited. Claude marks these `entrypoint: "sdk-cli"`.
        */}
        {s.headless && (
          <span
            title={
              `Headless run (claude -p)${s.command ? `, started with ${s.command}` : ''} — ` +
              'a script or scheduled job, not something you opened'
            }
            className="rounded border border-ichor/50 bg-ichor/10 px-1.5 py-0.5 font-mono
                       text-[10px] text-ichor"
          >
            ⚡ -p{s.command ? ` ${s.command}` : ''}
          </span>
        )}
        {/*
          The job's run has finished but you are attached and prompting it
          again, so the badge shows your live status - this keeps the run's
          outcome visible rather than silently dropping it.
        */}
        {s.jobState && TERMINAL_STATUS.has(s.jobState as never) && !dead && (
          <span
            title={`The background job's last run ended "${s.jobState}"; the session is still open`}
            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
              s.jobState === 'failed'
                ? 'border-clot/60 bg-clot/10 text-artery'
                : 'border-mortis bg-slab text-ash'
            }`}
          >
            job {s.jobState}
          </span>
        )}
        {s.isFork && (
          <Chip title={s.forkParentSessionId ? `Forked from ${s.forkParentSessionId}` : 'Forked'}>
            ⑂ fork
          </Chip>
        )}
        {s.pid && <Chip title="Process id">pid {s.pid}</Chip>}
        {/*
          Stopped with Ctrl+Z. It still holds its tty, so it looks open, but it
          does nothing until resumed - and is usually hidden behind whatever
          was started in that tab afterwards.
        */}
        {s.suspended && (
          <span
            title={
              `Suspended (Ctrl+Z) on ${s.where.label}. Run \`fg\` in that terminal to resume ` +
              `it, or \`kill -CONT ${s.pid}; kill ${s.pid}\` to end it.`
            }
            className="rounded border border-bile/50 bg-bile/10 px-1.5 py-0.5 font-mono
                       text-[10px] text-bile"
          >
            ⏸ suspended
          </span>
        )}
        {s.needsRestart && (
          <span
            title={`Running ${s.version}, but a newer Claude is installed. This session keeps the old build until you restart it.`}
            className="rounded border border-bile/50 bg-bile/10 px-1.5 py-0.5 font-mono
                       text-[10px] text-bile"
          >
            ↻ restart to update
          </span>
        )}
        {s.tokens !== undefined && <Chip title="Tokens used">{formatTokens(s.tokens)} tok</Chip>}
        {s.contextPercent !== undefined && !dead && (
          <span
            title={
              `${formatTokens(s.contextTokens ?? 0)} of ${formatTokens(s.contextWindow ?? 0)} ` +
              'tokens in context as of the last reply. ' +
              'Past ~80%, /compact or a fresh session keeps it sharp.'
            }
            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${contextStyle(
              s.contextPercent,
            )}`}
          >
            ctx {s.contextPercent}%
          </span>
        )}
      </div>

      {focusError && <p className="text-[11px] text-artery">{focusError}</p>}

      {s.detail && <p className="line-clamp-2 text-[12px] text-ash italic">{s.detail}</p>}

      {/*
        The job Claude still lists beside the copy you are using, under the
        same name: say which card is the live one, and that this one can go.
      */}
      {s.continuedIn && (
        <p className="text-[11px] text-ash" title={s.continuedIn.sessionId}>
          Continued in <span className="text-bone">{s.continuedIn.title}</span> (
          {shortId(s.continuedIn.sessionId)}). Claude still lists this job
          {s.jobState ? ` as ${s.jobState}` : ''}; Delete removes it.
        </p>
      )}

      {s.needs && (
        <div className="rounded border border-artery/40 bg-artery/10 px-2 py-1.5">
          <div className="mb-0.5 text-[10px] tracking-wider text-artery uppercase">needs you</div>
          <p className="text-[12px] leading-snug text-bone">{s.needs}</p>
        </div>
      )}

      {s.children && s.children.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {s.children.map((c) => (
            <button
              key={c.href}
              onClick={() => void api.openExternal(c.href)}
              title={c.href}
              className="cursor-pointer text-[11px] text-verdigris hover:underline"
            >
              ↗ {c.kind} #{c.id}
            </button>
          ))}
        </div>
      )}

      <NotesPanel
        sessionId={s.sessionId}
        initialText={noteText}
        cwd={s.cwd}
        title={s.title}
        annotated={annotated}
        selected={selected}
        onSaved={onNoteSaved}
      />

      <footer className="flex items-center justify-between gap-2 border-t border-suture pt-2">
        <button
          onClick={() => void navigator.clipboard.writeText(s.sessionId)}
          title={`${s.sessionId}\n(click to copy)`}
          className="cursor-pointer truncate font-mono text-[10px] text-ash hover:text-bone"
        >
          {shortId(s.sessionId)}… ⧉
        </button>
        <div className="flex shrink-0 gap-2">
          {/*
            A running session already has a terminal: going to it is the useful
            action, and resuming would start a second Claude on the same
            conversation. So Open is the primary half of a split button.

            The caret keeps the resume command one click away. focusTty only
            drives iTerm and Terminal.app, so in Ghostty, kitty, WezTerm,
            Alacritty or tmux Open cannot find the window, and the command is
            the only way back into the session from the board.
          */}
          {/*
            On a remote host there is no local window to bring forward, so Open
            reconnects instead: a new terminal, ssh to the host, and the session
            resumed there.
          */}
          {s.live && (canFocus || remote) ? (
            <div className="flex">
              <button
                onClick={() => (remote ? onOpenRemote(s) : onFocusTty(s))}
                disabled={remote && !s.resumable}
                title={
                  remote
                    ? s.resumable
                      ? `Open a new terminal, ssh to ${s.host} and resume this session there. ` +
                        'If it is still running, that is a second Claude on the same conversation.'
                      : NOT_RESUMABLE
                    : `Bring the ${s.where.label} window to the front`
                }
                className={`${RESUME_CLASS} relative rounded-l px-2.5 hover:z-10`}
              >
                Open
              </button>
              <button
                onClick={() => onResume(s)}
                disabled={!s.resumable}
                aria-label="Resume command"
                title={s.resumable ? 'Resume command, to copy or open in a new terminal' : NOT_RESUMABLE}
                className={`${RESUME_CLASS} relative -ml-px rounded-r px-1.5 hover:z-10`}
              >
                ▾
              </button>
            </div>
          ) : (
            <button
              onClick={() => onResume(s)}
              disabled={!s.resumable}
              title={s.resumable ? undefined : NOT_RESUMABLE}
              className={`${RESUME_CLASS} rounded px-2.5`}
            >
              Resume
            </button>
          )}
          {stoppablePid && (
            <StopButton
              suspended={s.suspended}
              onStop={() =>
                onStop(s.key, stoppablePid, s.where.type === 'tty' ? s.where.label : null, s.host)
              }
            />
          )}
          <button
            onClick={() => onDelete(s)}
            title={remote ? `A script to delete it, run on ${s.host} over ssh` : undefined}
            className="cursor-pointer rounded border border-suture bg-slab px-2.5 py-1 text-[11px]
                       text-ash hover:border-clot hover:bg-clot/15 hover:text-artery"
          >
            Delete
          </button>
        </div>
      </footer>
    </article>
  )
}

/**
 * Memoised on the fields the card actually renders. Without this, every scan
 * push (about one a second) re-renders every card in the grid, which is what
 * makes typing in a note drop characters.
 */
export default memo(SessionCard, (a, b) => {
  const x = a.session
  const y = b.session
  return (
    a.noteText === b.noteText &&
    a.selected === b.selected &&
    a.checked === b.checked &&
    a.focusError === b.focusError &&
    x.key === y.key &&
    x.status === y.status &&
    x.waitingFor === y.waitingFor &&
    x.title === y.title &&
    x.cwd === y.cwd &&
    x.lastActivity === y.lastActivity &&
    x.detail === y.detail &&
    x.needs === y.needs &&
    x.tokens === y.tokens &&
    x.pid === y.pid &&
    x.live === y.live &&
    x.kind === y.kind &&
    x.where.label === y.where.label &&
    x.isFork === y.isFork &&
    x.forkParentSessionId === y.forkParentSessionId &&
    x.continuedIn?.sessionId === y.continuedIn?.sessionId &&
    x.continuedIn?.title === y.continuedIn?.title &&
    x.children === y.children &&
    x.needsRestart === y.needsRestart &&
    x.suspended === y.suspended &&
    x.resumable === y.resumable &&
    x.contextPercent === y.contextPercent &&
    x.contextTokens === y.contextTokens &&
    x.contextWindow === y.contextWindow &&
    x.host === y.host &&
    x.jobState === y.jobState &&
    x.headless === y.headless &&
    x.command === y.command
  )
})
