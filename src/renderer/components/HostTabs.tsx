import { api } from '../lib/api.ts'
import { hostColor } from '../lib/hosts.ts'
import { NEEDS_ATTENTION, type ScanResult } from '../../core/types.ts'

interface Props {
  /** The tab in front; '' is this machine. */
  host: string
  hosts: readonly string[]
  /** Each host's latest board, keyed by host; '' is this machine. */
  boards: Readonly<Record<string, ScanResult>>
  onHost: (host: string) => void
  onManage: () => void
}

const LOCAL = 'localhost'
const shortcut = api.platform === 'darwin' ? '⌘' : 'Ctrl+'

/**
 * One tab per machine. Every host is scanned all the time, so a tab switches
 * at once to a board already there, and says from the back what is waiting
 * on you - or that it cannot be reached. The colour is the host's own, as on
 * the title bar's rule; this machine has none.
 */
export default function HostTabs({ host, hosts, boards, onHost, onManage }: Props) {
  return (
    <nav role="tablist" className="no-drag flex items-end gap-1 overflow-x-auto px-4">
      {['', ...hosts].map((h, i) => {
        const board = boards[h]
        const color = hostColor(h, hosts)
        const active = h === host
        const waiting = board?.sessions.filter((s) => NEEDS_ATTENTION.has(s.status)).length ?? 0
        const connecting = !board || board.scannedAt === 0
        const down = !!board?.error && board.sessions.length === 0
        const name = h || LOCAL
        return (
          <button
            key={name}
            role="tab"
            aria-selected={active}
            onClick={() => !active && onHost(h)}
            title={[
              h ? `${h}, over SSH` : 'This machine',
              waiting > 0 && `${waiting} waiting on you`,
              connecting && (h ? 'connecting…' : 'scanning…'),
              down && board?.error,
              i < 9 && `${shortcut}${i + 1}`,
            ]
              .filter(Boolean)
              .join('\n')}
            style={{
              borderBottomColor: active ? (color ?? 'var(--color-bone)') : 'transparent',
              ...(color && { color: active ? color : undefined }),
            }}
            className={`flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-1.5
                        font-mono text-[12px] transition-colors ${
                          active ? 'text-bone' : 'text-ash hover:text-bone'
                        }`}
          >
            <span
              className={`size-1.5 shrink-0 rounded-full ${connecting ? 'animate-pulse' : ''}`}
              style={{ background: color ?? (active ? 'var(--color-bone)' : 'var(--color-ash)') }}
            />
            {name}
            {waiting > 0 && (
              <span className="rounded-full bg-artery px-1.5 text-[10px] leading-4 text-bone">
                {waiting}
              </span>
            )}
            {down && <span className="text-artery">!</span>}
          </button>
        )
      })}
      <button
        onClick={onManage}
        title={hosts.length ? 'Add or remove hosts (Settings → Remote hosts)' : 'Add a remote host'}
        className="shrink-0 cursor-pointer px-2 pt-1 pb-1.5 text-[12px] text-ash hover:text-bone"
      >
        {hosts.length ? '+' : '+ remote host'}
      </button>
    </nav>
  )
}
