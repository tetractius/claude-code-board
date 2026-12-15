import { basename, dirname, join } from 'node:path'
import { HOME, REGISTRY_DIR } from './paths.ts'
import { shellQuote } from './util.ts'
import { isValidHost } from './hostname.ts'
import type { BoardSession } from './types.ts'

/**
 * How to open a session again, after the `claude` to run it with.
 *
 * A background job is opened with `claude attach`. `claude --resume` on its
 * conversation either refuses, saying the session is running in the
 * background, or - from a terminal, or when it cannot reach Claude's daemon -
 * starts a copy of it under a new id, which left the job behind on the board,
 * still blocked, beside a second card with the same name.
 */
function reopenArgs(s: BoardSession): string {
  return s.kind === 'background' && s.jobId
    ? `attach ${shellQuote(s.jobId)}`
    : `--resume ${shellQuote(s.resumeSessionId)}`
}

/** The command to drop back into a session, ready to paste into any shell. */
export function buildResumeCommand(s: BoardSession): string {
  return `cd ${shellQuote(s.cwd)} && claude ${reopenArgs(s)}`
}

/**
 * Resume a session that lives on another host: ssh there with a terminal, and
 * resume it in its own directory. The remote command is one quoted argument,
 * which the remote login shell runs.
 *
 * It runs in an interactive login shell, as `ssh host` gives you. A command
 * ssh runs itself gets a shell that reads no profile, and a ~/.bashrc that
 * returns early when not interactive, which is where a provider's variables
 * (CLAUDE_CODE_USE_BEDROCK, ANTHROPIC_BASE_URL) usually are. Without them a
 * background job crashes on attach with "No LLM gateway", and is left failed.
 * `"$SHELL"` reads the same in sh, bash, zsh and fish, whichever runs it.
 *
 * `claudeBin` is the binary the remote scan found, in case the profile does
 * not put it on PATH either.
 */
export function buildRemoteResumeCommand(s: BoardSession, host: string, claudeBin?: string): string {
  // Interpolated unquoted below, so it must be a bare host name and nothing more.
  if (!isValidHost(host)) throw new Error(`Not a host name: ${host}`)
  const reopen = `cd ${shellQuote(s.cwd)} && ${shellQuote(claudeBin || 'claude')} ${reopenArgs(s)}`
  const remote = `exec "$SHELL" -ilc ${shellQuote(reopen)}`
  return `ssh -t ${host} ${shellQuote(remote)}`
}

/**
 * Render a path for the generated script, shortened to "$HOME/..." where it
 * helps. These paths are long enough to wrap the panel and make the command
 * hard to read, and everything the board deletes lives under ~/.claude.
 *
 * Only safe path remainders get the treatment: inside double quotes a `$`,
 * backtick, backslash or quote would be interpreted, so anything unusual falls
 * back to a fully single-quoted literal.
 */
function homePath(absolute: string, home: string): string {
  const rest = home && absolute.startsWith(home + '/') ? absolute.slice(home.length + 1) : null
  if (rest && /^[\w.\-/ ]+$/.test(rest)) return `"$HOME/${rest}"`
  return shellQuote(absolute)
}

/**
 * The home directory a session's paths hang off. A remote session's paths are
 * the remote's, and its home is not this machine's: everything the board
 * deletes is under `<home>/.claude`, so it is whatever comes before that.
 * Where that cannot be told, '' leaves the path whole.
 */
function homeOf(s: BoardSession): string {
  if (!s.host) return HOME
  const at = s.transcriptPath?.indexOf('/.claude/projects/') ?? -1
  return at > 0 ? s.transcriptPath!.slice(0, at) : ''
}

/**
 * The shell variables both delete blocks are built on. Each block repeats them,
 * because the two are copied independently - a block that referred to variables
 * defined in the other one would run with them empty.
 */
function declarations(s: BoardSession): string[] {
  const lines: string[] = []
  if (s.jobId) lines.push(`JOB=${shellQuote(s.jobId)}`)
  if (s.sessionId) lines.push(`SESSION=${shellQuote(s.sessionId)}`)
  // Taken when this panel was opened. Since 2.1.28x nothing on disk maps a
  // session id back to its process, so the board passes the pid through and
  // the script re-checks that it is still a live claude.
  lines.push(`PID=${s.live && s.pid ? s.pid : '-'}`)
  if (s.transcriptPath) {
    // The project directory gets its own line: the full path is ~110
    // characters and would wrap, which is what makes a command hard to read.
    lines.push(`PROJECT=${homePath(dirname(s.transcriptPath), homeOf(s))}`)
    lines.push(`TRANSCRIPT="$PROJECT/${basename(s.transcriptPath)}"`)
  }
  return lines
}

/**
 * A job whose conversation was reopened under its own id (see markContinued):
 * the transcript is the live session's now, and only the job record is the
 * job's to lose.
 */
function sharesConversation(s: BoardSession): boolean {
  return !!s.jobId && !!s.sessionId && s.continuedIn?.sessionId === s.sessionId
}

/** What each block would remove, in the order it should happen. */
function removals(s: BoardSession): string[] {
  const out: string[] = []
  if (s.jobId) out.push('rm -rf "$HOME/.claude/jobs/${JOB:?}"')
  if (sharesConversation(s)) return out
  if (s.transcriptPath) out.push('rm -f "${TRANSCRIPT:?}"')
  /*
   * The session directory holds subagent transcripts and tool results. Since
   * 2.1.28x it appears while the session runs even though the transcript does
   * not, so for a freshly started session it is the only thing on disk - and
   * without this the panel would claim there was nothing to remove.
   *
   * Globbed by id rather than by a known path: the directory may exist under a
   * project slug we never resolved a transcript for.
   */
  if (s.sessionId) out.push('rm -rf "$HOME"/.claude/projects/*/"${SESSION:?}"')
  return out
}

/**
 * A single guarded command that deletes the session, or refuses and says why.
 *
 * There is no `claude` subcommand for this - deletion lives only in the
 * interactive agents TUI - so this reproduces the guard that TUI applies and
 * leaves everything else alone. In particular it never touches the working
 * directory: unless a job made its own worktree (see `isolated`), the cwd is
 * your own checkout and none of Claude's git guards are in play.
 */
export function buildGuardedDelete(s: BoardSession): string {
  const drop = removals(s)
  if (drop.length === 0) return '# Nothing on disk to remove for this session.'

  // -E so the two-key alternation stays readable; inside double quotes the
  // parentheses and pipe are literal to the shell and alternation to grep.
  //
  // A job's conversation can be held under its session id by a process that
  // never heard of the job - `claude --resume` on it - so that counts as in
  // use too, unless only the job record is going (see sharesConversation).
  const jobKeys = '\\"(jobId|parkedJobId)\\":\\"$JOB\\"'
  const sessionKey = '\\"sessionId\\":\\"$SESSION\\"'
  const grepArgs = !s.jobId
    ? `-l "${sessionKey}"`
    : s.sessionId && !sharesConversation(s)
      ? `-lE "${jobKeys}|${sessionKey}"`
      : `-lE "${jobKeys}"`
  const what = s.jobId ? 'job $JOB' : `session ${s.sessionId.slice(0, 8)}`

  return [
    ...declarations(s),
    '',
    'BUSY=$(',
    '  [ "$PID" != "-" ] && ps -p "$PID" -o comm= 2>/dev/null | grep -qi claude \\',
    '    && printf \'%s \' "$PID"',
    '',
    `  grep ${grepArgs} "$HOME"/.claude/sessions/*.json 2>/dev/null \\`,
    "    | sed 's#.*/##; s#\\.json$##' \\",
    '    | while read -r pid; do',
    '        ps -p "$pid" -o comm= 2>/dev/null | grep -qi claude \\',
    "          && printf '%s ' \"$pid\"",
    '      done',
    ')',
    '',
    'if [ -n "$BUSY" ]; then',
    `  echo "refusing: ${what} is still in use by pid(s): $BUSY"`,
    'else',
    ...drop.map((r) => `  ${r}`),
    `  echo "deleted ${what}"`,
    'fi',
  ].join('\n')
}

/** The same removals with no guard at all, for when you mean it. */
export function buildUnguardedDelete(s: BoardSession): string {
  const drop = removals(s)
  if (drop.length === 0) return '# Nothing on disk to remove for this session.'

  const lines = [...declarations(s), '']
  // No trailing comment to say why: zsh, the macOS default, does not read `#`
  // as one at an interactive prompt, so it would become arguments to kill.
  if (s.live && s.pid) {
    lines.push(`kill ${s.pid}`)
    lines.push('')
  }
  // The :? guards abort rather than deleting the wrong thing if a variable
  // above was edited away - without JOB, the job removal would take every job.
  lines.push(...drop)
  return lines.join('\n')
}

export interface DeleteBlock {
  title: string
  note: string
  command: string
}

export interface DeletePanel {
  /** Shown once, above both blocks. */
  warnings: string[]
  blocks: DeleteBlock[]
}

/** Ends the script `onHost` hands to the remote shell. */
const REMOTE_END = 'ON_REMOTE'

/**
 * A script wrapped to run on `host`: pasted into a terminal on this machine,
 * ssh logs in there and the remote `sh` reads the script from stdin. The
 * delimiter is quoted, so nothing in the script is expanded here - `$HOME`
 * is the remote's.
 *
 * The wrapper says nothing about itself in a `#` comment: zsh, the macOS
 * default, does not read one as a comment at an interactive prompt.
 */
export function onHost(host: string, script: string): string {
  // Interpolated unquoted, so it must be a bare host name and nothing more.
  if (!isValidHost(host)) throw new Error(`Not a host name: ${host}`)
  if (script.split('\n').includes(REMOTE_END)) throw new Error(`Script contains ${REMOTE_END}`)
  return [`ssh -T ${host} sh -s <<'${REMOTE_END}'`, script, REMOTE_END].join('\n')
}

/**
 * A remote session's panel: the same blocks, each wrapped to run on its host,
 * and a line at the top saying so - the one way this goes wrong is running it
 * in the wrong place.
 */
function remotePanel(panel: DeletePanel, host: string): DeletePanel {
  return {
    warnings: [
      `These run on ${host}, not on this machine. Each one is an ssh command: paste it ` +
        `into a terminal here, and it logs in to ${host} and runs there. In a shell that ` +
        `is already on ${host}, copy only the lines between \`ssh …\` and \`${REMOTE_END}\`.`,
      ...panel.warnings,
    ],
    blocks: panel.blocks.map((b) => ({
      ...b,
      title: `${b.title} · on ${host}`,
      command: b.command.startsWith('#') ? b.command : onHost(host, b.command),
    })),
  }
}

/** The one host every session is on: '' for this machine. Mixed is refused. */
function hostOf(sessions: BoardSession[]): string {
  const hosts = new Set(sessions.map((s) => s.host ?? ''))
  if (hosts.size > 1) throw new Error('Cannot delete sessions from different machines at once.')
  return [...hosts][0] ?? ''
}

/**
 * The delete panel: two independent options, each copied on its own. Nothing
 * here is ever executed by the board.
 */
export function buildDeletePanel(s: BoardSession): DeletePanel {
  const panel = localDeletePanel(s)
  return s.host ? remotePanel(panel, s.host) : panel
}

function localDeletePanel(s: BoardSession): DeletePanel {
  const warnings: string[] = []

  if (s.needs) {
    warnings.push(
      `This job is blocked waiting on you - "${s.needs}" - but nothing is ` +
        'running, so the guard will not stop you.',
    )
  }
  if (s.isolated) {
    warnings.push(
      'This job made its own git worktree. Neither option removes it, and ' +
        'Claude will not notice it is orphaned. Use `claude agents` -> select ' +
        '-> ctrl+x instead, which removes the worktree and refuses if it holds ' +
        'uncommitted or unpushed work.',
    )
  }
  if (sharesConversation(s)) {
    warnings.push(
      `Its conversation is open in ${s.continuedIn!.title} (${s.sessionId.slice(0, 8)}), under ` +
        'the same id. Only the job record is removed; the conversation stays.',
    )
  }
  if (s.attachedPid) {
    warnings.push(
      `A terminal on ${s.where.label} (pid ${s.attachedPid}) is still attached ` +
        'to this job.',
    )
  }

  return {
    warnings,
    blocks: [
      {
        title: 'Guarded',
        note: 'Refuses while any live Claude process still holds this session - the same guard the agents view applies.',
        command: buildGuardedDelete(s),
      },
      {
        title: 'Unguarded',
        note: 'Removes it regardless. Use when you know nothing is running.',
        command: buildUnguardedDelete(s),
      },
    ],
  }
}

/**
 * One line per session for the bulk scripts:
 * `<session-uuid> <job-id or -> <pid or ->`.
 *
 * The pid is a snapshot from when the panel was opened - since 2.1.28x nothing
 * on disk maps a session id back to its process, so the script re-checks that
 * pid rather than looking one up.
 *
 * Transcripts are matched by uuid glob rather than by full path - every
 * transcript is `projects/<slug>/<uuid>.jsonl`, and a uuid cannot glob onto
 * anything else, so this keeps the script short and readable where a list of
 * absolute paths would not be.
 */
function targetLines(sessions: BoardSession[]): string[] {
  return sessions
    .filter((s) => s.sessionId)
    .map(
      (s) =>
        `${s.sessionId} ${s.jobId ?? '-'} ${s.live && s.pid ? s.pid : '-'} ${sharesConversation(s) ? 'keep' : 'drop'}`,
    )
}

function heredoc(lines: string[]): string[] {
  return ['done <<\'TARGETS\'', ...lines, 'TARGETS']
}

/**
 * Delete several sessions with one command, skipping any that are still in use.
 *
 * Same guard as the single-session version, applied per session: a bulk delete
 * is exactly where you least want to take out the session you happen to be
 * sitting in.
 */
export function buildBulkGuardedDelete(sessions: BoardSession[]): string {
  const targets = targetLines(sessions)
  if (targets.length === 0) return '# Nothing selected.'

  return [
    'while read -r SESSION JOB PID CONVO; do',
    '  [ -n "$SESSION" ] || continue',
    '  HELD="\\"(jobId|parkedJobId)\\":\\"$JOB\\""',
    '  [ "$CONVO" = keep ] || HELD="$HELD|\\"sessionId\\":\\"$SESSION\\""',
    '',
    '  BUSY=$(',
    '    [ "$PID" != "-" ] && ps -p "$PID" -o comm= 2>/dev/null | grep -qi claude \\',
    '      && printf \'%s \' "$PID"',
    '',
    '    grep -lE "$HELD" "$HOME"/.claude/sessions/*.json 2>/dev/null \\',
    "      | sed 's#.*/##; s#\\.json$##' \\",
    '      | while read -r pid; do',
    '          ps -p "$pid" -o comm= 2>/dev/null | grep -qi claude \\',
    "            && printf '%s ' \"$pid\"",
    '        done',
    '  )',
    '',
    '  if [ -n "$BUSY" ]; then',
    '    echo "skipped  $SESSION - in use by pid(s): $BUSY"',
    '    continue',
    '  fi',
    '',
    '  [ "$CONVO" = keep ] || rm -f "$HOME"/.claude/projects/*/"$SESSION".jsonl',
    '  [ "$JOB" = "-" ] || rm -rf "$HOME/.claude/jobs/$JOB"',
    '  echo "deleted  $SESSION"',
    ...heredoc(targets),
  ].join('\n')
}

/** The same removals with no guard at all, for when you mean it. */
export function buildBulkUnguardedDelete(sessions: BoardSession[]): string {
  const targets = targetLines(sessions)
  if (targets.length === 0) return '# Nothing selected.'

  return [
    'while read -r SESSION JOB PID CONVO; do',
    '  [ -n "$SESSION" ] || continue',
    '  [ "$CONVO" = keep ] || rm -f "$HOME"/.claude/projects/*/"$SESSION".jsonl',
    '  [ "$JOB" = "-" ] || rm -rf "$HOME/.claude/jobs/$JOB"',
    '  echo "deleted  $SESSION"',
    ...heredoc(targets),
  ].join('\n')
}

/** The delete panel for a multi-session selection, all on one machine. */
export function buildBulkDeletePanel(sessions: BoardSession[]): DeletePanel {
  const host = hostOf(sessions)
  const panel = localBulkDeletePanel(sessions)
  return host ? remotePanel(panel, host) : panel
}

function localBulkDeletePanel(sessions: BoardSession[]): DeletePanel {
  const warnings: string[] = []

  const live = sessions.filter((s) => s.live)
  if (live.length > 0) {
    warnings.push(
      `${live.length} of these ${live.length === 1 ? 'is' : 'are'} still running ` +
        `(${live.map((s) => s.title).slice(0, 3).join(', ')}` +
        `${live.length > 3 ? ', …' : ''}). The guarded option skips those; the ` +
        'unguarded one will delete them out from under you.',
    )
  }

  const isolated = sessions.filter((s) => s.isolated)
  if (isolated.length > 0) {
    warnings.push(
      `${isolated.length} made their own git worktree. Neither option removes ` +
        'those worktrees, and Claude will not notice they are orphaned.',
    )
  }

  const noun = `${sessions.length} session${sessions.length === 1 ? '' : 's'}`
  return {
    warnings,
    blocks: [
      {
        title: `Guarded · ${noun}`,
        note: 'Skips any session a live Claude process still holds, and says which.',
        command: buildBulkGuardedDelete(sessions),
      },
      {
        title: `Unguarded · ${noun}`,
        note: 'Removes all of them regardless.',
        command: buildBulkUnguardedDelete(sessions),
      },
    ],
  }
}

/** Exposed for tests: where the guard looks for live holders. */
export const REGISTRY_GLOB = join(REGISTRY_DIR, '*.json')
